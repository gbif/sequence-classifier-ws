/**
 * matchCache.mjs
 *
 * Reads taxonomic matches out of the cache, keyed by nucleotideSequenceID.
 *
 * The cache is the only source of matches. It is filled by the weekly Spark
 * batch job that runs vsearch over the whole GBIF corpus; this service never
 * searches and never writes. A sequence the cache does not hold therefore has
 * no classification — there is no fallthrough and nothing to retry. It gets
 * annotated after the next batch run.
 *
 * ── Storage format: written by the batch job, read here ──────────────────────
 *
 * One entry per nucleotideSequenceID, holding the hit list whole:
 *
 *   { hits: [ …hit objects, best first… ],
 *     hitCount, runTs, udbVersion, vsearchVersion }
 *
 * A hit is one vsearch output row with the reference's 23-field FASTA header
 * already split into columns by the batch job:
 *
 *   hitRank, target, identity, alnLen, mismatches, gapOpens,
 *   qcov, tcov, qilo, qihi, tilo, tihi,
 *   ID, accessionNumber, scientificName, taxonRank, higherClassification,
 *   dataset, targetGene, domain, kingdom, phylum, class, order, family,
 *   genus, species
 *
 * `target` is the unsplit header, kept so a hit can be traced back to the
 * FASTA record it came from.
 *
 * **Fields the reference does not state are absent, not empty.** A MIDORI
 * header fills family, genus and species and omits kingdom, phylum, class and
 * order entirely. Everything downstream must treat an absent rank as "not
 * stated" rather than as disagreement — `distinct()` in pickBestMatch.mjs
 * filters on Boolean, so `undefined` and `''` already behave alike there.
 *
 * A sequence that was searched and matched nothing is stored with `hits: []`.
 * That and an absent key mean the same thing to a caller — no classification —
 * so lookup() does not distinguish them. raw() and rawMany() do: they exist to
 * show what the batch job wrote, and "not covered yet" is a different fact
 * from "covered, nothing matched" when you are asking why an answer is missing.
 *
 * Entries never expire: results are deterministic for a given reference
 * database, and the row records which one produced it in `udbVersion`.
 *
 * ── Failure ──────────────────────────────────────────────────────────────────
 *
 * A cache that errors or answers too slowly fails the lookup, and the caller
 * answers the request with an error. A failed lookup must never be reported as
 * "no match": that would publish "nothing matched" for every sequence in the
 * request on the strength of one cache outage.
 */

/**
 * Header fields in which an underscore stands for a space.
 *
 * The converters that built the reference FASTA wrote taxon names with
 * underscores, because a space would have been ambiguous in a pipe-separated
 * header — `Agaricus_bisporus` is the species *Agaricus bisporus*, and the
 * table stores it that way.
 *
 * Identifiers are NOT in this set and keep their underscores: `midori2_12s` is
 * a dataset name and `ssu_rrna_12s_mitochondrial` a target gene, and turning
 * those into `midori2 12s` and `ssu rrna 12s mitochondrial` breaks every join
 * and every gene-priority comparison that depends on them. The node proxy this
 * service replaced substituted across all 23 fields and had exactly that bug.
 */
const UNDERSCORE_IS_SPACE = new Set([
  'scientificName', 'typeStatus', 'catalogueNumber', 'identifiedBy',
  'country', 'locality', 'basisOfRecord', 'higherClassification',
  'domain', 'kingdom', 'phylum', 'class', 'order', 'family', 'genus', 'species',
]);

/**
 * A stored hit as the rest of the service expects it.
 *
 * Two renames, because the stored row follows vsearch's own `--userfields`
 * names while `pickBestMatch` follows blast6out's: `qcov` is what the tie
 * rule's coverage window reads and `gapOpens` counts towards its mismatch
 * window, so a hit left with the stored spelling would read as `undefined` in
 * both and silently widen every tie. Everything else passes through untouched,
 * `target` and the atomised ranks included.
 */
export function toMatch(hit) {
  const match = {};
  for (const [field, value] of Object.entries(hit)) {
    match[field] = typeof value === 'string' && UNDERSCORE_IS_SPACE.has(field)
      ? value.replace(/_/g, ' ')
      : value;
  }
  match.qcovs = hit.qcov;
  match.gapOpenings = hit.gapOpens;
  return match;
}

function withTimeout(promise, ms) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const err = new Error(`cache timed out after ${ms} ms`);
      err.name = 'TimeoutError';
      reject(err);
    }, ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * @param {object} opts
 * @param {object} opts.cache      backend with getMany(namespace, ids) → (entry|null)[]
 * @param {string} opts.namespace  identifies the stored results; see caches/config.js
 * @param {number} opts.timeoutMs  per cache round-trip
 */
export function createMatchCache({ cache, namespace, timeoutMs }) {
  /**
   * @param {string[]} ids  nucleotideSequenceIDs
   * @returns {Promise<Object<string,object[]>>} id → matches, best first. An id
   *   the cache does not hold is absent from the result.
   * @throws if the cache errors or does not answer within timeoutMs
   */
  async function lookup(ids) {
    if (ids.length === 0) return {};

    const entries = await withTimeout(cache.getMany(namespace, ids), timeoutMs);

    const found = {};
    ids.forEach((id, i) => {
      const hits = entries[i]?.hits;
      if (!Array.isArray(hits)) return;
      found[id] = hits.map(toMatch);
    });
    return found;
  }

  /**
   * Several sequences' entries exactly as stored, with no reshaping. One cache
   * round-trip for the whole list, as lookup() does.
   *
   * Unlike lookup(), this keeps the two no-match cases apart, which is the
   * reason the endpoint over it exists: a null value is a sequence the batch
   * job has not covered, and an entry with `hits: []` is one it searched and
   * found nothing for. Collapsing those is right for classification and wrong
   * for inspection — see the note on `hits: []` in the header above.
   *
   * @param {string[]} ids  nucleotideSequenceIDs
   * @returns {Promise<Object<string,object|null>>} id → stored entry, or null
   *   where the cache holds none. Every requested id is a key, including
   *   duplicates (they share one value).
   * @throws if the cache errors or does not answer within timeoutMs
   */
  async function rawMany(ids) {
    if (ids.length === 0) return {};

    // Deduplicated for the cache and re-expanded afterwards, so a repeated id
    // costs nothing but is still answered.
    const unique = [...new Set(ids)];
    const entries = await withTimeout(cache.getMany(namespace, unique), timeoutMs);

    const byId = new Map();
    unique.forEach((id, i) => byId.set(id, entries[i] ?? null));
    return Object.fromEntries(ids.map(id => [id, byId.get(id)]));
  }

  /**
   * One sequence's entry exactly as stored, with no reshaping: the hit list
   * and the row's own metadata. For inspecting what the batch job wrote — the
   * classification path uses lookup().
   *
   * @param {string} id  nucleotideSequenceID
   * @returns {Promise<object|null>} the stored entry, or null if there is none
   * @throws if the cache errors or does not answer within timeoutMs
   */
  async function raw(id) {
    const entries = await rawMany([id]);
    return entries[id];
  }

  return { lookup, raw, rawMany };
}
