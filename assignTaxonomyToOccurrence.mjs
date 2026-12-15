/**
 * assignTaxonomyToOccurrence.mjs
 *
 * Given an occurrence (which may carry one or more nucleotide sequences), look
 * up the matches already computed for each sequence, pick the best match per
 * sequence, then compile a single classification that the GBIF pipeline can
 * hand to the taxon-matching service against the default checklist.
 *
 * The returned classification is intentionally shallow — scientificName plus
 * whatever higher-rank fields can be determined — so the taxon-matching service
 * can resolve it to a backbone taxon key. The `remarks` field records enough
 * provenance for an auditor to understand why this classification was chosen.
 *
 * Consumer: GBIF indexing pipeline (_dna_assisted classification field).
 * See: https://github.com/gbif/gbif-dna/issues/2
 */

import { pickBestMatch } from './pickBestMatch.mjs';

/**
 * Main entry point.
 *
 * @param {object} occurrence - A GBIF occurrence object with a `nucleotideSequence`
 *   array (see extractSequenceIds for the expected shape).
 * @param {Function} lookupMatches - Async function that accepts an array of
 *   nucleotideSequenceIDs and returns a map of
 *   { nucleotideSequenceID → [match objects] }. An id with no entry means no
 *   matches are known for that sequence. Injected so the caller controls
 *   batching across occurrences.
 * @returns {Promise<DnaClassification|null>} Classification object, or null if
 *   no sequences are present or no matches were found.
 */
export async function assignTaxonomyToOccurrence(occurrence, lookupMatches) {
  // 1. Extract the ids of this occurrence's usable nucleotide sequences.
  const ids = extractSequenceIds(occurrence);

  if (ids.length === 0) {
    return null;
  }

  // 2. Look up the matches already computed for them.
  const allMatches = await lookupMatches(ids);
  // allMatches: { [nucleotideSequenceID]: [match, ...] }

  // 3. For each sequence, rank its matches (all of them — the stored set is
  //    already bounded by --maxhits and the batch job's identity window).
  //    Pass occurrence context (location etc.) so pickBestMatch can use it
  //    for geographic plausibility checks or other context-sensitive ranking.
  const occurrenceContext = extractContext(occurrence);

  const bestMatches = ids
    .map((nucleotideSequenceID) => {
      const matches = allMatches[nucleotideSequenceID] ?? [];
      const topMatches = pickBestMatch(nucleotideSequenceID, matches, occurrenceContext);
      return { nucleotideSequenceID, topMatches };
    })
    .filter(({ topMatches }) => topMatches.length > 0);

  if (bestMatches.length === 0) {
    return null;
  }

  // 4. Compile a single classification from all best matches.
  //    When the occurrence has multiple sequences (e.g. 16S + COI), they may
  //    agree or conflict. The selection logic lives in compileClassification().
  return compileClassification(bestMatches, occurrence);
}

// ── Helpers ───────────────────────────────────────────────────────────────────

/**
 * Extract the ids of an occurrence's usable nucleotide sequences.
 *
 * Reads from occurrence.nucleotideSequence (array). Each entry has:
 *   - nucleotideSequenceID {string}  MD5 hash identifying the exact sequence variant
 *   - sequence             {string}  the DNA sequence string
 *   - invalid              {boolean} true if the sequence failed QC — skip these
 *
 * Only entries with a non-empty sequence, a usable ID and invalid !== true are
 * included. The sequence itself is never used: matches are looked up by id, and
 * were computed by the batch job from the same sequence. An entry carrying no
 * sequence is not a sequence record, so it is dropped here rather than looked
 * up.
 *
 * @param {object} occurrence
 * @returns {string[]} nucleotideSequenceIDs, in the order they appear
 */
export function extractSequenceIds(occurrence) {
  const entries = occurrence?.nucleotideSequence;
  if (!Array.isArray(entries) || entries.length === 0) {
    return [];
  }
  return entries
    .filter(entry => entry?.sequence && !entry.invalid && isUsableSequenceId(entry.nucleotideSequenceID))
    .map(entry => entry.nucleotideSequenceID);
}

/**
 * The ID is the cache key, so it must be a non-empty string. A missing one
 * would become the string "undefined" and share a single cache entry with
 * every other missing ID.
 *
 * Whitespace and '>' are excluded because the batch job searches through FASTA,
 * where they would cut or split the header: an id containing either cannot have
 * a cache entry to find.
 *
 * @param {unknown} id
 * @returns {boolean}
 */
function isUsableSequenceId(id) {
  return typeof id === 'string' && /^[^\s>]+$/.test(id);
}

/**
 * Extract occurrence-level context fields to pass to pickBestMatch.
 *
 * These fields are not part of the sequence data but may inform match ranking —
 * for example, geographic coordinates can be used to check whether a proposed
 * species identification is plausible given the collection location.
 *
 * Add further fields here as pickBestMatch's ranking logic evolves.
 *
 * @param {object} occurrence
 * @returns {OccurrenceContext}
 */
function extractContext(occurrence) {
  return {
    decimalLatitude:  occurrence.decimalLatitude  ?? null,
    decimalLongitude: occurrence.decimalLongitude ?? null,
    gbifID:           occurrence.gbifID           ?? null,
  };
}

/**
 * Compile a single DnaClassification from one or more per-sequence top-match lists.
 *
 * When there is only one sequence, the classification is taken directly from its
 * top match. When there are multiple sequences, a reconciliation strategy is
 * needed — for example, prefer the match with the highest identity, or take the
 * lowest-common-ancestor across all matches.
 *
 * The `remarks` string should capture:
 *   - how many sequences were present and matched
 *   - the reference dataset, target gene, identity, and query coverage for each match
 *   - which reconciliation rule was applied when multiple sequences were present
 *
 * @param {{ nucleotideSequenceID: string, topMatches: object[] }[]} bestMatches
 * @param {object} occurrence - Original occurrence, for provenance context.
 * @returns {DnaClassification}
 */
function compileClassification(bestMatches, occurrence) {
  // Select the sequence whose top match has the highest identity.
  const { nucleotideSequenceID, topMatches } = bestMatches.reduce(
    (a, b) => (b.topMatches[0].identity > a.topMatches[0].identity ? b : a)
  );
  const best = topMatches[0];

  const cls = {
    scientificName: best.scientificName,
    taxonRank:      best.taxonRank,
    // Machine-readable match quality for the selected sequence. The same figures
    // appear in `remarks`, but only as prose, so a consumer that needs to
    // threshold on match quality (or index it) cannot reach them there.
    identity:       best.identity,
    // qcovs is -1 when the query length was unavailable; report that as unknown
    // rather than as very low coverage, which a numeric filter would accept.
    qcovs:          best.qcovs >= 0 ? best.qcovs : null,
  };

  for (const rank of ['kingdom', 'phylum', 'class', 'order', 'family', 'genus', 'species']) {
    if (best[rank]) cls[rank] = best[rank];
  }

  const seqCount = bestMatches.length;
  const remarksSeqs = bestMatches
    .map(({ nucleotideSequenceID: id, topMatches: ms }) =>
      `${id}: dataset=${ms[0].dataset} gene=${ms[0].targetGene} identity=${ms[0].identity} qcovs=${ms[0].qcovs}`)
    .join('; ');

  cls.remarks = `${seqCount} sequence(s) matched; selected highest identity (${best.identity}%) ` +
    `from ${best.dataset} (${best.targetGene}, seqID=${nucleotideSequenceID}); ` +
    `all matches: [${remarksSeqs}]`;

  return cls;
}

// ── Types (JSDoc) ─────────────────────────────────────────────────────────────

/**
 * @typedef {object} OccurrenceContext
 * @property {number|null} decimalLatitude
 * @property {number|null} decimalLongitude
 * @property {string|null} gbifID
 */

/**
 * @typedef {object} DnaClassification
 * @property {string}      scientificName  - Name at the identified rank, for taxon matching.
 * @property {string}      taxonRank       - Rank of scientificName, as the reference headers
 *                                           carry it (lowercase: "species", "genus").
 * @property {number}      identity        - Percent identity of the selected match, e.g. 99.4.
 * @property {number|null} qcovs           - Percent of the query covered by the selected
 *                                           alignment, e.g. 89.5; null when not determinable.
 * @property {string}      [kingdom]
 * @property {string}      [phylum]
 * @property {string}      [class]
 * @property {string}      [order]
 * @property {string}      [family]
 * @property {string}      [genus]
 * @property {string}      [species]
 * @property {string}      remarks         - Provenance: which sequences, references, identity scores,
 *                                           and reconciliation rules led to this classification.
 *
 * identity and qcovs describe the ALIGNMENT, not confidence in the name. When
 * pickBestMatch demotes a cross-species tie, scientificName and taxonRank carry
 * the consensus rank while identity and qcovs stay those of the best hit — so a
 * record can read taxonRank "genus" at identity 100. That is not a 100%
 * confident species call; it is a perfect alignment to several species at once.
 * Threshold on identity to judge match quality, never identification depth: for
 * that, read taxonRank (and tiedSpeciesCount on the match, where present).
 */
