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
 * Under `namespace`, one entry per nucleotideSequenceID: an array of hits, best
 * first, each hit a compact array whose first element is the reference id and
 * whose remaining elements are STAT_FIELDS in order:
 *
 *   [refId, identity, alignmentLength, mismatches, gapOpenings,
 *    qstart, qend, sstart, send, evalue, bitScore, qcovs]
 *
 * Under `${namespace}:ref`, one entry per reference: the 23-field
 * pipe-separated FASTA header, as a string, keyed by its first field (refId).
 * Headers are stored once per reference rather than once per hit, and are kept
 * here in a bounded in-process LRU.
 *
 * A sequence that was searched and matched nothing is stored as `[]`. That and
 * an absent key mean the same thing to a caller — no classification — and this
 * module does not distinguish them.
 *
 * Entries never expire: results are deterministic for a given reference
 * database, and the namespace carries its version (see caches/config.js).
 *
 * ── Failure ──────────────────────────────────────────────────────────────────
 *
 * A cache that errors or answers too slowly fails the lookup, and the caller
 * answers the request with an error. A failed lookup must never be reported as
 * "no match": that would publish "nothing matched" for every sequence in the
 * request on the strength of one cache outage.
 */

// Hit statistics, in the order they follow refId in a stored hit.
export const STAT_FIELDS = [
  'identity', 'alignmentLength', 'mismatches', 'gapOpenings',
  'qstart', 'qend', 'sstart', 'send', 'evalue', 'bitScore', 'qcovs',
];

// Field order of the 23-field pipe-separated reference FASTA header.
const HEADER_FIELDS = [
  'id', 'accessionNumber', 'scientificName',
  'decimalLatitude', 'decimalLongitude', 'typeStatus',
  'catalogueNumber', 'identifiedBy', 'taxonRank',
  'country', 'locality', 'basisOfRecord',
  'higherClassification', 'dataset', 'targetGene',
  'domain', 'kingdom', 'phylum', 'class', 'order', 'family', 'genus', 'species',
];

export function parseTargetHeader(header) {
  const parts = header.split('|');
  const obj = {};
  HEADER_FIELDS.forEach((field, i) => {
    obj[field] = (parts[i] || '').replace(/_/g, ' ');
  });
  return obj;
}

/** A stored hit plus its reference header, as one match object. */
export function decodeMatch(hit, header) {
  const match = parseTargetHeader(header);
  STAT_FIELDS.forEach((f, i) => { match[f] = hit[i + 1]; });
  return match;
}

// Insertion-ordered Map used as an LRU: a read re-inserts the key at the end,
// and the oldest key is evicted once the map is full.
function createLru(max) {
  const map = new Map();
  return {
    get(key) {
      const value = map.get(key);
      if (value !== undefined) { map.delete(key); map.set(key, value); }
      return value;
    },
    set(key, value) {
      map.delete(key);
      map.set(key, value);
      if (map.size > max) map.delete(map.keys().next().value);
    },
  };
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
 * @param {object} opts.cache        backend with getMany(namespace, ids) → (value|null)[]
 * @param {string} opts.namespace    includes the reference DB version
 * @param {number} opts.timeoutMs    per cache round-trip
 * @param {number} opts.refCacheSize reference headers kept in memory
 */
export function createMatchCache({ cache, namespace, timeoutMs, refCacheSize }) {
  const refNamespace = `${namespace}:ref`;
  const headers = createLru(refCacheSize);

  // Fetch the reference headers these entries need and are not in memory yet.
  async function loadHeaders(entries) {
    const missing = new Set();
    for (const entry of entries) {
      for (const hit of entry ?? []) {
        if (headers.get(hit[0]) === undefined) missing.add(hit[0]);
      }
    }
    if (missing.size === 0) return;
    const refIds = [...missing];
    const values = await withTimeout(cache.getMany(refNamespace, refIds), timeoutMs);
    refIds.forEach((id, i) => {
      if (typeof values[i] === 'string') headers.set(id, values[i]);
    });
  }

  /**
   * @param {string[]} ids  nucleotideSequenceIDs
   * @returns {Promise<Object<string,object[]>>} id → matches, best first. An id
   *   the cache does not hold is absent from the result.
   * @throws if the cache errors or does not answer within timeoutMs
   */
  async function lookup(ids) {
    if (ids.length === 0) return {};

    const entries = await withTimeout(cache.getMany(namespace, ids), timeoutMs);
    await loadHeaders(entries);

    const found = {};
    ids.forEach((id, i) => {
      const entry = entries[i];
      if (!Array.isArray(entry)) return;
      // A hit whose reference header is gone (evicted, or a partial write)
      // cannot be rebuilt, and a silently shortened hit list would change the
      // answer. Report the whole sequence as absent instead.
      const decoded = [];
      for (const hit of entry) {
        const header = headers.get(hit[0]);
        if (header === undefined) return;
        decoded.push(decodeMatch(hit, header));
      }
      found[id] = decoded;
    });
    return found;
  }

  return { lookup };
}
