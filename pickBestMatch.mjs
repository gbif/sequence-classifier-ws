/**
 * Rank order used for the consensus rule, shallowest first. These are the rank
 * fields carried by the 23-field reference FASTA header.
 */
const RANK_ORDER = [
  'domain', 'kingdom', 'phylum', 'class', 'order', 'family', 'genus', 'species',
];

/**
 * How close to the best hit a match must be to count as tied with it.
 *
 * Identity is a window rather than exact equality on purpose: a real query
 * carrying a single sequencing difference lands at 99.4% against one congener
 * and 100% against another, and treating that as a resolved identification is
 * what produces confidently wrong species. Coverage must also be comparable, so
 * a short partial alignment cannot join the tie and drag the consensus up.
 */
export const TIE_IDENTITY_WINDOW = 0.5;
export const TIE_QCOV_WINDOW = 10;

/**
 * How many more differences than the best hit a match may carry and still count
 * as tied with it.
 *
 * This is the primary tie test; TIE_IDENTITY_WINDOW is the fallback for matches
 * that carry no mismatch columns. Counting differences rather than comparing
 * percentages is the only way to be right at more than one query length: 0.5
 * percentage points is one mismatch at 195 bp, two at 390 bp and a third of a
 * mismatch at 80 bp, and this selector sees all three in the same run.
 *
 * Zero means a hit joins the tie only if it is no further from the query than
 * the best hit is. One extra discriminating position therefore resolves the
 * identification. Measured on the 263 real Wadden Sea ASVs the publisher called
 * Clupea harengus: 34 were demoted below species under the percentage window,
 * of which 23 had a rival exactly one mismatch further away. Counting
 * differences keeps those 23 at species and demotes only the 11 genuine
 * equal-mismatch ties. Raise it to 1 to reproduce the old behaviour.
 */
export const TIE_MISMATCH_WINDOW = 0;

/**
 * Select the top vsearch matches for a query sequence.
 *
 * Matches are ranked by identity, then query coverage. If the hits tied with
 * the best one span more than one species, a synthesized consensus match is
 * prepended, naming the deepest rank at which the tied hits agree (see
 * consensusOf). The real hits follow it, so the evidence stays available.
 *
 * "Tied" is decided by alignment differences where the matches carry mismatch
 * counts, and by percentage identity where they do not — see tiedWithBest.
 *
 * @param {string} queryId - The nucleotideSequenceID of the query.
 * @param {object[]} matches - Ranked list of vsearch match objects.
 * @param {import('./assignTaxonomyToOccurrence.mjs').OccurrenceContext} [context]
 *   Optional occurrence-level context (location, gbifID) for context-sensitive
 *   ranking — e.g. geographic plausibility of a proposed species identification.
 * @param {number} [topN=5] - Maximum number of matches to return.
 * @returns {object[]} Up to topN matches, best first. Empty array if no matches.
 */
export function pickBestMatch(queryId, matches, context, topN = 5) {
  const ranked = [...matches]
    .sort((a, b) => (b.identity - a.identity) || (b.qcovs - a.qcovs));

  if (ranked.length === 0) return [];

  const top = ranked.slice(0, topN);
  const tied = tiedWithBest(ranked);
  const species = distinct(tied, 'species');

  // One species among the tied hits: the identification is as deep as it looks.
  if (species.size <= 1) return top;

  const consensus = consensusOf(tied);

  // Nothing to demote to (no rank the tied hits agree on), or they already
  // agree at species level: leave the ranking alone.
  if (!consensus || consensus.rank === 'species') return top;

  return [consensusMatch(ranked[0], consensus, tied, species), ...top.slice(0, topN - 1)];
}

/**
 * The hits close enough to the best one to be treated as tied with it.
 *
 * Three independent gates, each of which may only ever narrow the tie:
 *
 * - identity, as a backstop and as the sole test when mismatch counts are absent
 * - coverage, so a short partial alignment cannot join the tie and drag the
 *   consensus up
 * - differences, the primary test: see TIE_MISMATCH_WINDOW
 *
 * A match with an unusable qcovs (missing, or the -1 the client reports when
 * the query length was unavailable) is not excluded on coverage — there is no
 * figure to compare, and dropping it would silently narrow the tie. That says
 * nothing about its differences, so the mismatch gate still applies to it.
 */
function tiedWithBest(ranked) {
  const best = ranked[0];
  const bestDiffs = differences(best);

  return ranked.filter((m) => {
    if ((best.identity - m.identity) > TIE_IDENTITY_WINDOW) return false;

    const b = Number(best.qcovs);
    const v = Number(m.qcovs);
    const comparableCoverage = Number.isFinite(b) && Number.isFinite(v) && b >= 0 && v >= 0;
    if (comparableCoverage && v < b - TIE_QCOV_WINDOW) return false;

    const diffs = differences(m);
    if (bestDiffs !== null && diffs !== null
        && (diffs - bestDiffs) > TIE_MISMATCH_WINDOW) return false;

    return true;
  });
}

/**
 * How far a match is from the query, in alignment differences.
 *
 * Mismatches plus gap openings, from blast6out columns 5 and 6. An indel is a
 * real difference between query and reference, so a hit carrying one is not
 * tied with a hit that aligns gap-free.
 *
 * @returns {number|null} null when the match carries no usable mismatch count,
 *   which puts the pair back on the identity window rather than guessing.
 */
function differences(m) {
  const mismatches = Number(m.mismatches);
  if (!Number.isFinite(mismatches) || mismatches < 0) return null;
  const gaps = Number(m.gapOpenings);
  return mismatches + (Number.isFinite(gaps) && gaps > 0 ? gaps : 0);
}

/**
 * The deepest rank at which every tied hit that *states* a value agrees.
 *
 * Absent ranks are skipped, not treated as disagreement. This matters: MIDORI
 * reference headers fill family/genus/species but leave kingdom, phylum, class
 * and order empty, while MitoFish fills all of them. A rule that stopped at the
 * first rank without a unanimous value would stop at domain for any MIDORI hit
 * and demote every tie to Eukaryota.
 *
 * @returns {{rank: string, name: string}|null} null if no rank is agreed.
 */
function consensusOf(tied) {
  let deepest = null;
  const agreed = {};                   // every rank down to the consensus
  for (const rank of RANK_ORDER) {
    const values = distinct(tied, rank);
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
      .map(m => (typeof m[rank] === 'string' ? m[rank].trim() : m[rank]))
      .filter(Boolean)
  );
}

/**
 * Build the consensus match that replaces an arbitrary tie-break.
 *
 * Shaped like a real match so existing consumers need no change:
 * `scientificName` and `taxonRank` carry the consensus, the ranks below it are
 * cleared so no species leaks through, and identity, coverage, dataset and
 * target gene are the best hit's — they describe the alignment that was found,
 * which is unchanged by naming it more cautiously. `higherClassification` is
 * cleared because the best hit's lineage string names its species and would
 * contradict the demoted rank.
 */
function consensusMatch(best, consensus, tied, species) {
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

  for (const rank of RANK_ORDER.slice(RANK_ORDER.indexOf(consensus.rank) + 1)) {
    out[rank] = '';
  }
  if ('higherClassification' in out) out.higherClassification = '';

  out.scientificName = consensus.name;
  out.taxonRank      = consensus.rank;

  // How much was given up, so a 2-species tie can be told from a 19-species one.
  out.tiedSpeciesCount   = species.size;
  out.tiedGeneraCount    = distinct(tied, 'genus').size;
  out.tiedReferenceCount = tied.length;
  out.demotedFrom        = (typeof best.species === 'string' && best.species.trim())
    || best.scientificName;

  return out;
}
