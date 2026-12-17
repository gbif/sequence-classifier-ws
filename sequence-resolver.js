// Resolves a DNA-derived identification for one occurrence from its vsearch hits.
//
// Pragma contract: `occurrence` (editable), `context` and `hits` (read-only).
// Returns { gbifID, classification, diagnostics }; `classification` is null when
// nothing could be identified. The returned object is authoritative — the copy
// written onto occurrence.dnaClassification is a convenience for the runner's
// "occurrence after script" view.
//
// `hits` is the Iceberg hits table for THIS occurrence's sequences: the columns of
// org.gbif.vsearch.Hit plus the 23 reference-header fields atomised into columns
// (gbif/gbif-spark-batch#21), with `target` kept whole. A sequence that was
// searched and matched nothing still gets one row, with a null target.
//
// Two layers, deliberately kept apart:
//   1. pickBestMatch — per sequence. Ported from node-server/pickBestMatch.mjs;
//      keep the block below in step with that file.
//   2. compileClassification — per occurrence. Combines the per-sequence results
//      using the target genes the publisher asserted. This is the new logic.

// ─── Layer 1: pickBestMatch ──────────────────────────────────────────────────
// Ported from node-server/pickBestMatch.mjs. Two intended changes: the three tie
// windows are read from context instead of being module constants, so they can be
// tuned without editing the script, and the five-match cap is gone, so the whole
// hit set is carried forward. Any other difference is a bug.

const DEFAULTS = {
  // Identity floors per rank. A match may only be asserted at a rank its
  // identity clears; below that it is capped at a shallower one. Empty here so
  // the script still runs against a context that predates them, in which case
  // nothing is capped.
  rankFloors: { default: {}, byGene: {} },
  // Reference-header kingdom string -> the kingdom key the byKingdom blocks are
  // written in. The `kingdom` column is whatever the source wrote: UNITE and
  // its2_global say Viridiplantae, PR2 says Archaeplastida, RefSeq says
  // Pseudomonadati. Without this a byKingdom key like Plantae matches nothing.
  // Empty here so the script still runs against a context that predates it.
  kingdomAliases: {},
  // Reference-source metadata, keyed by the hit's `dataset` column. Generated
  // from datasets.yaml by build/build_context.py; empty here so the script still
  // runs against a context that predates it.
  referenceDatasets: {},
  tieIdentityWindow: 0.5,
  tieQcovWindow: 10,
  tieMismatchWindow: 0,
  rankOrder: ['domain', 'kingdom', 'phylum', 'class', 'order', 'family', 'genus', 'species'],
};

/**
 * Rank every vsearch hit for one query sequence, best first.
 *
 * Matches are ranked by identity, then query coverage. If the hits tied with the
 * best one span more than one species, a synthesized consensus match is prepended
 * naming the deepest rank at which the tied hits agree. The real hits follow it,
 * so the evidence stays available.
 *
 * The whole hit set is returned, uncapped. node-server's copy keeps five because
 * there the list is an HTTP response body; here the hits arrive already bounded
 * by the batch job's --maxhits, run around 17 per sequence, and are the evidence
 * the tie rule and basedOn are built from.
 */
function pickBestMatch(queryId, matches, cfg) {
  const ranked = [...matches].sort((a, b) => (b.identity - a.identity) || (b.qcovs - a.qcovs));
  if (ranked.length === 0) return [];

  const tied = tiedWithBest(ranked, cfg);
  const species = distinct(tied, 'species');

  // One species among the tied hits: the identification is as deep as it looks.
  if (species.size <= 1) return ranked;

  const consensus = consensusOf(tied, cfg.rankOrder, cfg.kingdomAliases);
  if (!consensus || consensus.rank === 'species') return ranked;

  return [consensusMatch(ranked[0], consensus, tied, species, cfg), ...ranked];
}

/**
 * The hits close enough to the best one to count as tied with it.
 *
 * Three independent gates, each of which may only ever narrow the tie: identity
 * (a backstop, and the sole test when mismatch counts are absent), coverage (so a
 * short partial alignment cannot join the tie and drag the consensus up), and
 * differences (the primary test).
 *
 * Counting differences rather than comparing percentages is the only way to be
 * right at more than one query length: 0.5 percentage points is one mismatch at
 * 195 bp, two at 390 bp and a third of a mismatch at 80 bp, and this selector
 * sees all three in one run.
 */
function tiedWithBest(ranked, cfg) {
  const best = ranked[0];
  const bestDiffs = differences(best);

  return ranked.filter((m) => {
    if ((best.identity - m.identity) > cfg.tieIdentityWindow) return false;

    const b = Number(best.qcovs);
    const v = Number(m.qcovs);
    const comparableCoverage = Number.isFinite(b) && Number.isFinite(v) && b >= 0 && v >= 0;
    if (comparableCoverage && v < b - cfg.tieQcovWindow) return false;

    const diffs = differences(m);
    if (bestDiffs !== null && diffs !== null
        && (diffs - bestDiffs) > cfg.tieMismatchWindow) return false;

    return true;
  });
}

/**
 * How far a match is from the query, in alignment differences: mismatches plus
 * gap openings. An indel is a real difference, so a hit carrying one is not tied
 * with a hit that aligns gap-free.
 *
 * Returns null when the match carries no usable mismatch count, which puts the
 * pair back on the identity window rather than guessing.
 */
function differences(m) {
  const mismatches = Number(m.mismatches);
  if (!Number.isFinite(mismatches) || mismatches < 0) return null;
  const gaps = Number(m.gapOpenings);
  return mismatches + (Number.isFinite(gaps) && gaps > 0 ? gaps : 0);
}

/**
 * The deepest rank at which every member that *states* a value agrees.
 *
 * Absent ranks are skipped, not treated as disagreement. This is not a nicety:
 * MIDORI headers fill family/genus/species but leave kingdom, phylum, class and
 * order empty, while BOLD fills kingdom down to species but leaves domain empty.
 * A rule that stopped at the first rank without a unanimous value would stop at
 * the first of those gaps and demote everything to domain.
 *
 * `kingdom` is compared through kingdomAliases, because the sources use at least
 * four vocabularies for it and a difference of words is not a disagreement about
 * the taxon: UNITE writes Metazoa where BOLD writes Animalia, PR2 writes
 * Archaeplastida where others write Plantae. Without the translation the walk
 * breaks at kingdom and a call that every source agreed on down to genus is
 * published as its domain -- seven ranks given up over spelling. The floors and
 * the gene-priority lookup already translate; this did not, which is the whole
 * of the bug.
 *
 * Only comparison is translated, and only when the raw values disagree. Where
 * the sources already agree their own word is kept, so this cannot quietly
 * rewrite a kingdom that was never in dispute.
 *
 * It does NOT resolve a kingdom that has no single right answer. PR2's Obazoa
 * spans animals, fungi and protists and is deliberately absent from the map, so
 * Obazoa against Animalia still breaks here. That case needs a decision about
 * what to do when sources genuinely disagree above ranks they agree on, not
 * another alias.
 */
function consensusOf(members, rankOrder, kingdomAliases) {
  let deepest = null;
  const agreed = {};                   // every rank down to the consensus
  for (const rank of rankOrder) {
    let values = distinct(members, rank);
    if (values.size > 1 && rank === 'kingdom') {
      const canonical = new Set(
        [...values].map((v) => canonicalKingdom(v, kingdomAliases))
      );
      if (canonical.size === 1) values = canonical;
    }
    if (values.size === 1) {
      agreed[rank] = [...values][0];
      deepest = { rank, name: [...values][0] };
    } else if (values.size > 1) break; // size 0 = rank absent everywhere: skip
  }
  return deepest && { ...deepest, agreed };
}

/** Distinct non-empty values of one rank field across matches. */
function distinct(matches, rank) {
  return new Set(
    matches
      .map((m) => (typeof m[rank] === 'string' ? m[rank].trim() : m[rank]))
      .filter(Boolean)
  );
}

/**
 * Build the consensus match that replaces an arbitrary tie-break. Shaped like a
 * real match so consumers need no change: the ranks below the consensus are
 * cleared so no species leaks through, while identity, coverage, dataset and
 * target gene stay the best hit's — they describe the alignment that was found,
 * which is unchanged by naming it more cautiously.
 */
function consensusMatch(best, consensus, tied, species, cfg) {
  const out = { ...best };

  // Take the ranks above the consensus from what the tied references AGREED on,
  // not from whichever of them happened to sort first. Sources differ in which
  // ranks they fill -- a MIDORI header states family, genus and species and
  // leaves kingdom, phylum, class and order empty -- so inheriting them from
  // `best` can produce a match that names a phylum in `taxonRank` while its
  // `phylum` field is empty. Everything downstream reads `match[rank]` and skips
  // ranks the reference does not state, so such a match loses its rank cap to
  // `domain` and its gene-priority list to the default one.
  Object.assign(out, consensus.agreed);

  for (const rank of cfg.rankOrder.slice(cfg.rankOrder.indexOf(consensus.rank) + 1)) {
    out[rank] = '';
  }
  if ('higherClassification' in out) out.higherClassification = '';

  out.scientificName = consensus.name;
  out.taxonRank = consensus.rank;

  // How much was given up, so a 2-species tie can be told from a 19-species one.
  out.tiedSpeciesCount = species.size;
  out.tiedGeneraCount = distinct(tied, 'genus').size;
  out.tiedReferenceCount = tied.length;
  out.demotedFrom = (typeof best.species === 'string' && best.species.trim()) || best.scientificName;

  return out;
}

// ─── Adapter: Iceberg hit rows → match objects ───────────────────────────────

/**
 * The hits table and pickBestMatch disagree on two column names: the table
 * follows vsearch's userfields (`qcov`, `gapOpens`) and pickBestMatch follows
 * blast6out (`qcovs`, `gapOpenings`). Everything else passes through, including
 * the atomised rank columns.
 */
function toMatch(hit) {
  return Object.assign({}, hit, {
    qcovs: hit.qcov,
    gapOpenings: hit.gapOpens,
  });
}

/** Group hit rows by sequence, dropping the null-target "searched, no match" rows. */
function hitsBySequence(hits) {
  const bySeq = new Map();
  for (const hit of hits) {
    const id = hit.nucleotideSequenceID;
    if (!bySeq.has(id)) bySeq.set(id, []);
    if (hit.target != null) bySeq.get(id).push(toMatch(hit));
  }
  return bySeq;
}

// ─── Layer 2: per-occurrence synthesis ───────────────────────────────────────

/** Sequences worth looking up: a sequence id, and not flagged invalid. */
function usableSequences(occurrence) {
  const entries = occurrence.nucleotideSequence;
  if (!Array.isArray(entries)) return [];
  return entries.filter((e) => e.nucleotideSequenceID && e.invalid !== true);
}

/**
 * Which gene-priority list applies. Reference sources differ in which ranks they
 * fill — a MIDORI header states family, genus and species and leaves kingdom
 * empty — so the first reference that STATES a kingdom decides, searching the
 * matches within a sequence before moving to the next sequence, and the default
 * list is used when none of them does. The kingdom is translated through
 * kingdomAliases first, for the same reason the floors are: a hit from
 * its2_global says Viridiplantae, and an untranslated Plantae list would never
 * be reached.
 *
 * Stating a kingdom that has no list of its own is an answer, not a miss: PR2's
 * Obazoa spans animals, fungi and protists, and the honest response is the
 * default list rather than a hunt through weaker hits for a configured kingdom.
 * So a match that names one ends the search for its sequence either way; only a
 * match that names nothing falls through.
 */
function priorityListFor(perSequence, genePriority, kingdomAliases) {
  for (const entry of perSequence) {
    for (const match of entry.topMatches) {
      const stated = typeof match.kingdom === 'string' ? match.kingdom.trim() : match.kingdom;
      if (!stated) continue;           // this reference states none: ask the next
      const kingdom = canonicalKingdom(stated, kingdomAliases);
      if (kingdom && genePriority.byKingdom && genePriority.byKingdom[kingdom]) {
        return { group: kingdom, genes: genePriority.byKingdom[kingdom] };
      }
      break;                           // stated, but unconfigured: leave it alone
    }
  }
  return { group: null, genes: genePriority.default || [] };
}

/** Position of a gene in the priority list; unlisted and absent genes sort last. */
function priorityIndex(targetGene, genes) {
  if (!targetGene) return Number.MAX_SAFE_INTEGER;
  const want = String(targetGene).toLowerCase();
  // The occurrence carries the GBIF vocabulary concept (COI,
  // SSU_rRNA_12S_mitochondrial) while reference headers are lowercased, so gene
  // names are only ever compared case-insensitively.
  const i = genes.findIndex((g) => String(g).toLowerCase() === want);
  return i === -1 ? Number.MAX_SAFE_INTEGER : i;
}

/**
 * The kingdom key to look a byKingdom block up under.
 *
 * The `kingdom` column of a hit is the source's own word, not a GBIF kingdom,
 * and the 26 sources do not agree: UNITE writes Viridiplantae and Metazoa, PR2
 * writes Archaeplastida and TSAR, RefSeq writes Pseudomonadati, MIDORI and GTDB
 * leave it empty. The byKingdom blocks are written in one vocabulary, so the
 * header string is translated here rather than every block carrying every
 * synonym. Compared case-insensitively, as gene names are.
 *
 * The table is `kingdomAliases.map`; the sibling `note` says what is absent from
 * it and why, and is kept out of the map so it can never be looked up as one.
 *
 * An unmapped string is returned unchanged, so an exact match still works and
 * anything genuinely ambiguous -- PR2's Obazoa spans animals, fungi and
 * protists -- falls through to the default rather than being forced into a
 * kingdom it does not belong to.
 */
function canonicalKingdom(kingdom, aliases) {
  const map = aliases && aliases.map;
  if (!kingdom || !map) return kingdom;
  const want = String(kingdom).toLowerCase();
  const key = Object.keys(map).find((k) => k.toLowerCase() === want);
  return key ? map[key] : kingdom;
}

/**
 * The identity floors that apply to a match, most specific winning.
 *
 * Gene first, then taxon group within it, because the identity that supports a
 * species call is a property of the marker before it is one of the clade: 97%
 * means something different on COI than on 18S, where congeners are routinely
 * identical. Gene names are compared case-insensitively — the occurrence
 * carries the GBIF vocabulary concept while reference headers are lowercased.
 */
function rankFloorsFor(targetGene, kingdom, rankFloors, kingdomAliases) {
  const base = (rankFloors && rankFloors.default) || {};
  const byGene = (rankFloors && rankFloors.byGene) || {};
  const want = targetGene ? String(targetGene).toLowerCase() : null;
  const key = want ? Object.keys(byGene).find((g) => g.toLowerCase() === want) : null;
  if (!key) return base;
  const gene = byGene[key] || {};
  const groupKey = canonicalKingdom(kingdom, kingdomAliases);
  const group = groupKey && gene.byKingdom && gene.byKingdom[groupKey];
  return Object.assign({}, base, gene.default || {}, group || {});
}

/**
 * A floor of `"never"` forbids the rank outright, whatever the identity.
 *
 * Some markers should not assert a rank at any identity — a 12S fragment that
 * matches a reference perfectly still has not distinguished it from its
 * congeners. That is a policy about the marker, not a threshold the evidence
 * failed to clear, and writing it as an unreachable number (`species: 101`)
 * works but publishes the wrong reason: the record then says "below the 101%
 * floor" next to an identity of 100, which reads as weak evidence or as a
 * misconfiguration rather than as a decision someone made.
 */
const NEVER = 'never';

/**
 * The deepest rank this match's identity actually supports.
 *
 * Ranks the reference does not state are skipped, as everywhere else in this
 * file; a rank with no floor configured counts as supported, so an unconfigured
 * gene changes nothing. A rank floored at `"never"` is skipped too, so the walk
 * continues to the next rank the reference states.
 *
 * Returns null when no stated rank is supported, which leaves the match
 * uncapped — see capToSupportedRank. Unreachable on real references, since the
 * ranks above family carry no floors and every source states at least a domain;
 * flooring every rank at `"never"` would reach it.
 */
function supportedRank(match, floors, rankOrder) {
  const identity = Number(match.identity);
  for (let i = rankOrder.length - 1; i >= 0; i--) {
    const rank = rankOrder[i];
    if (!match[rank]) continue;
    const floor = floors[rank];
    if (floor === undefined || floor === null) return rank;
    if (floor === NEVER) continue;
    // Any other non-number would compare false against every identity and so
    // act as a silent `never` — a typo that quietly stops a rank from ever
    // being asserted. Refuse it instead: a config error should be loud.
    if (typeof floor !== 'number' || !Number.isFinite(floor)) {
      throw new Error(`rankFloors: the ${rank} floor must be a number or "${NEVER}", got `
        + `${JSON.stringify(floor)}`);
    }
    if (Number.isFinite(identity) && identity >= floor) return rank;
  }
  return null;
}

/**
 * Cap a match at the rank its identity supports, if that is shallower.
 *
 * This is separate from the tie rule and runs after it. A tie demotes because
 * several references are indistinguishable from each other; a cap applies
 * because the best reference is too far from the query for the rank it carries,
 * however unanimous its neighbours are. Only ever shallower — a floor cannot
 * promote a call.
 */
function capToSupportedRank(match, targetGene, cfg) {
  const floors = rankFloorsFor(targetGene, match.kingdom, cfg.rankFloors, cfg.kingdomAliases);
  const supported = supportedRank(match, floors, cfg.rankOrder);
  const from = cfg.rankOrder.indexOf(match.taxonRank);
  const to = cfg.rankOrder.indexOf(supported);
  if (!supported || from < 0 || to < 0 || to >= from) return match;

  const out = Object.assign({}, match);
  for (const rank of cfg.rankOrder.slice(to + 1)) out[rank] = '';
  if ('higherClassification' in out) out.higherClassification = '';
  out.scientificName = match[supported];
  out.taxonRank = supported;
  out.cappedFrom = {
    rank: match.taxonRank,
    name: match.scientificName,
    floor: floors[match.taxonRank] ?? null,
    identity: match.identity,
  };
  return out;
}

/**
 * The matches an identification rests on, best first.
 *
 * For each contributing sequence, the hits tied with its best one — which is
 * just that hit when nothing tied with it. Layer 1's tiedWithBest is called
 * rather than the tie being re-derived here, so the two can never disagree.
 * The sort is repeated because layer 1 is kept byte-identical to
 * node-server/pickBestMatch.mjs and so cannot be refactored to share it.
 */
function contributingMatches(entries, cfg) {
  const out = [];
  for (const e of entries) {
    const ranked = [...(e.matches || [])]
      .sort((a, b) => (b.identity - a.identity) || (b.qcovs - a.qcovs));
    if (ranked.length > 0) out.push(...tiedWithBest(ranked, cfg));
  }
  return out;
}

/**
 * The evidence the identification rests on, best first, one entry per source.
 *
 * Each entry names a reference source — the attribution fields the context
 * carries for it — and, under `hit`, the whole matching row from that source:
 * identity, coverage, the alignment columns, the accession and the atomised
 * reference taxonomy. That is why the classification itself carries no
 * identity or coverage field: a single pair of numbers at the root described
 * one of these hits and left the rest unaccounted for.
 *
 * The hit is nested rather than spread because the two sides collide on
 * `targetGene`: on the source it is the gene the whole database covers, on the
 * hit the gene of that one record.
 *
 * Always a list. It holds one entry for the ordinary case — one sequence, one
 * source — and more when the call rests on several, which is the case a single
 * field would under-credit: a tie whose members come from different databases,
 * or a demotion where two genes each contributed.
 *
 * Keyed on the hit's `dataset` column — the name the converter wrote into the
 * FASTA header. That is NOT always the source's short_name in datasets.yaml:
 * `boldistilled` writes `boldistilled_coi`, `mitofish` writes `mitofish_12s`,
 * and 7 of the 26 sources differ this way. An unrecognised dataset still
 * reports its raw name and its hit, so a context that has gone stale against a
 * rebuilt index degrades to less detail rather than to silence.
 *
 * One entry per source, not per reference: the matches arrive best first, so
 * the hit kept for a source is its best one. A nineteen-species flatfish tie
 * would otherwise carry dozens of near-identical rows from the same database
 * into every occurrence that hit it; the losing members of the tie are already
 * counted in `tiedReferenceCount` and present in full in the hits table.
 */
function basedOnFor(matches, referenceDatasets) {
  const byDataset = new Map();
  for (const m of matches) {
    const dataset = m && m.dataset;
    if (!dataset || byDataset.has(dataset)) continue;
    const source = referenceDatasets && referenceDatasets[dataset];
    byDataset.set(dataset, Object.assign({ dataset }, source || {}, { hit: m }));
  }
  return [...byDataset.values()];
}

/**
 * Compile one classification from the per-sequence results.
 *
 * Rule "priority-then-demote": order the sequences by the priority of the gene
 * the publisher asserted, then by identity; the first one proposes the
 * identification. If another sequence's winner contradicts it, the proposal is
 * demoted to the deepest rank on which all the sequences agree, rather than
 * picking a winner between two genes that disagree. Rule "priority" skips the
 * demotion and lets the highest-priority gene stand alone.
 */
function compileClassification(perSequence, cfg) {
  const { group, genes } = priorityListFor(
    perSequence, cfg.multiSequence.genePriority, cfg.kingdomAliases);

  const ordered = [...perSequence].sort((a, b) =>
    (priorityIndex(a.targetGene, genes) - priorityIndex(b.targetGene, genes))
    || (b.topMatches[0].identity - a.topMatches[0].identity));

  const winner = ordered[0];
  let best = winner.topMatches[0];
  let demotedTo = null;

  const winners = ordered.map((e) => e.topMatches[0]);
  const speciesAcross = distinct(winners, 'species');

  if (cfg.multiSequence.rule === 'priority-then-demote'
      && ordered.length > 1 && speciesAcross.size > 1) {
    const consensus = consensusOf(winners, cfg.rankOrder, cfg.kingdomAliases);
    if (consensus && consensus.rank !== 'species') {
      best = consensusMatch(best, consensus, winners, speciesAcross, cfg);
      demotedTo = consensus;
    }
  }

  // Every rank the selected reference states, `domain` included. The list is
  // cfg.rankOrder rather than a literal, so a rank added to the reference
  // header reaches the output by adding it there and nowhere else -- `domain`
  // was omitted here for no recorded reason, which left a classification able
  // to report `taxonRank: "domain"` while carrying no domain field.
  //
  // Ranks BELOW the asserted one are already empty by this point: a tie
  // demotion and an identity cap both clear them, so this loop skips them
  // without needing to know which happened.
  const cls = { scientificName: best.scientificName, taxonRank: best.taxonRank };
  for (const rank of cfg.rankOrder) {
    if (best[rank]) cls[rank] = best[rank];
  }

  // Credit what the call actually rests on: every sequence that agrees with
  // the rank finally asserted. That is all of them when they forced a demotion
  // and all of them when they simply agreed — two genes concurring at genus
  // both support it — but not one that was overruled by a higher-priority gene.
  const agreeing = ordered.filter((e) => {
    const m = e.topMatches[0];
    return m[cls.taxonRank]
      ? m[cls.taxonRank] === cls[cls.taxonRank]
      : m.scientificName === cls.scientificName;
  });
  const contributors = agreeing.length > 0 ? agreeing : [winner];
  // Real hits only — never the synthesized consensus match, which is a name
  // and not something any database holds.
  cls.basedOn = basedOnFor(contributingMatches(contributors, cfg), cfg.referenceDatasets);

  const perSeqRemarks = ordered
    .map((e) => {
      const m = e.topMatches[0];
      // Say which of the two kinds of cap this was. "below the 101% floor" next
      // to an identity of 100 is what this wording exists to avoid.
      const why = !m.cappedFrom || m.cappedFrom.floor === null ? ''
        : m.cappedFrom.floor === NEVER
          ? ` (${m.cappedFrom.rank} is not asserted for `
            + `${e.targetGene || 'this gene'})`
          : ` (below the ${m.cappedFrom.floor}% floor)`;
      const capped = m.cappedFrom
        ? `, capped from ${m.cappedFrom.rank} ${m.cappedFrom.name}${why}`
        : '';
      return `${e.nucleotideSequenceID} (${e.targetGene || 'gene not stated'}): `
        + `${m.scientificName} at ${m.identity}% identity, `
        + `${m.qcovs}% coverage, from ${m.dataset}${capped}`;
    })
    .join('; ');

  // The two kinds are counted apart for the same reason they are worded apart:
  // "capped at the rank its identity supports" is false of a policy cap, where
  // the identity was never consulted.
  const cappedAll = ordered.filter((e) => e.topMatches[0].cappedFrom);
  const byPolicy = cappedAll.filter((e) => e.topMatches[0].cappedFrom.floor === NEVER).length;
  const byIdentity = cappedAll.length - byPolicy;
  const of = (n) => `${n} of ${ordered.length} ${n === 1 ? 'was' : 'were'}`;
  const cappedNote =
    (byIdentity === 0 ? '' : ` ${of(byIdentity)} capped at the rank its identity supports.`)
    + (byPolicy === 0 ? '' : ` ${of(byPolicy)} capped at the deepest rank its marker is `
      + `allowed to assert.`);

  // Three different things can put the call above species, and saying which is
  // the point of the remark. A demotion means the sequences genuinely
  // contradicted each other. Agreement means they did not — reporting that as
  // disagreement, which an earlier version did, reads as a conflict that never
  // happened.
  if (demotedTo) {
    cls.remarks = `${ordered.length} sequences matched and disagreed below ${demotedTo.rank}; `
      + `demoted to ${demotedTo.rank} ${demotedTo.name}.${cappedNote}`
      + ` Matches: [${perSeqRemarks}]`;
  } else if (ordered.length > 1) {
    cls.remarks = `${ordered.length} sequences matched and agreed at `
      + `${cls.taxonRank} ${cls.scientificName}.${cappedNote}`
      + ` Matches: [${perSeqRemarks}]`;
  } else {
    cls.remarks = `${ordered.length} sequence(s) matched; `
      + `selected ${winner.targetGene || 'the only gene present'}`
      + `${group ? ` by ${group} gene priority` : ''}.${cappedNote}`
      + ` Matches: [${perSeqRemarks}]`;
  }

  return {
    classification: cls,
    diagnostics: {
      selectorVersion: cfg.selectorVersion,
      taxonGroup: group,
      genePriority: genes,
      selectedSequenceID: winner.nucleotideSequenceID,
      selectedTargetGene: winner.targetGene,
      demotedTo,
      perSequence: ordered.map((e) => ({
        nucleotideSequenceID: e.nucleotideSequenceID,
        targetGene: e.targetGene,
        scientificName: e.topMatches[0].scientificName,
        taxonRank: e.topMatches[0].taxonRank,
        identity: e.topMatches[0].identity,
        qcov: e.topMatches[0].qcovs,
        dataset: e.topMatches[0].dataset,
        hitCount: e.hitCount,
        tiedReferenceCount: e.topMatches[0].tiedReferenceCount ?? null,
        cappedFrom: e.topMatches[0].cappedFrom ?? null,
      })),
    },
  };
}

// ─── Entry point ─────────────────────────────────────────────────────────────

function run(occurrence, context, hits) {
  const cfg = Object.assign({}, DEFAULTS, (context && context.sequence) || {});
  cfg.multiSequence = Object.assign(
    { rule: 'priority-then-demote', genePriority: { default: [], byKingdom: {} } },
    cfg.multiSequence || {}
  );

  cfg.referenceDatasets = (context && context.referenceDatasets) || DEFAULTS.referenceDatasets;

  const sequences = usableSequences(occurrence);
  const bySeq = hitsBySequence(hits || []);

  const perSequence = [];
  for (const seq of sequences) {
    const matches = bySeq.get(seq.nucleotideSequenceID) || [];
    const topMatches = pickBestMatch(seq.nucleotideSequenceID, matches, cfg);
    if (topMatches.length > 0) {
      // After the tie rule, not instead of it: whichever is shallower wins.
      topMatches[0] = capToSupportedRank(topMatches[0], seq.targetGene, cfg);
      perSequence.push({
        nucleotideSequenceID: seq.nucleotideSequenceID,
        targetGene: seq.targetGene || null,
        hitCount: matches.length,
        matches,
        topMatches,
      });
    }
  }

  if (perSequence.length === 0) {
    occurrence.dnaClassification = null;
    return {
      gbifID: occurrence.gbifID ?? null,
      classification: null,
      diagnostics: {
        selectorVersion: cfg.selectorVersion,
        reason: sequences.length === 0 ? 'NO_USABLE_SEQUENCES' : 'NO_MATCHES',
        sequencesConsidered: sequences.length,
      },
    };
  }

  const { classification, diagnostics } = compileClassification(perSequence, cfg);
  occurrence.dnaClassification = classification;
  return { gbifID: occurrence.gbifID ?? null, classification, diagnostics };
}
