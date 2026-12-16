import express from 'express';
import { createRequire } from 'module';
import { pickBestMatch } from './pickBestMatch.mjs';
import { contextInfo, resolveOccurrence, sequenceIdsFor } from './resolveOccurrence.mjs';
import { createMatchCache } from './matchCache.mjs';

const _require = createRequire(import.meta.url);
const cache = _require('./caches/index.js');
const CACHE_CONFIG = _require('./caches/config.js').CACHE;

// Mirrors the selection in caches/index.js, which is what actually loads the
// module. Kept here so startup and health logging can name the active backend.
const CACHE_BACKEND = process.env.CACHE || 'dragonfly';

const int = (name, fallback) => {
  const n = parseInt(process.env[name]);
  return Number.isNaN(n) ? fallback : n;
};

const PORT = process.env.PORT || 3000;
const SHUTDOWN_TIMEOUT_MS = int('SHUTDOWN_TIMEOUT_MS', 15_000);

// The cache is the only source of matches: it is filled by the weekly Spark
// batch job, and this service reads from it and never searches.
const matchCache = createMatchCache({
  cache,
  namespace: CACHE_CONFIG.namespace,
  timeoutMs: int('CACHE_TIMEOUT_MS', 1000),
});

// A failed lookup is an error, never an empty result: answering "no match" on
// a cache outage would publish a wrong answer for every sequence in the
// request. 502/504 match what the previous upstream (vsearch) returned, so
// clients that retry those keep working.
const cacheError = (res, err) => {
  console.error('Cache lookup failed:', err.message);
  if (err.name === 'TimeoutError') {
    return res.status(504).json({ error: 'cache timed out' });
  }
  return res.status(502).json({ error: 'Could not reach the cache', details: err.message });
};

// ── Express server ───────────────────────────────────────────────────────────

const app = express();
app.use(express.json({ limit: '10mb' }));

// ── POST /sequence/matches ───────────────────────────────────────────────────
//
// Look up the ranked matches held for a list of nucleotideSequenceIDs. An
// inspection endpoint — the GBIF pipeline uses /occurrence/classify/batch.
//
// Request body: string[] of nucleotideSequenceIDs (application/json).
//
// Response (200): { [nucleotideSequenceID]: topMatches[] } — one key per
//   requested id, every stored match ranked, best first. [] both for a sequence
//   the cache does not hold and for one that matched nothing.
//
app.post('/sequence/matches', async (req, res) => {
  const ids = req.body;
  if (!Array.isArray(ids) || ids.some(id => typeof id !== 'string')) {
    return res.status(400).json({ error: 'Request body must be an array of nucleotideSequenceID strings' });
  }

  let found;
  try {
    found = await matchCache.lookup([...new Set(ids)]);
  } catch (err) {
    return cacheError(res, err);
  }

  res.json(Object.fromEntries(
    ids.map(id => [id, pickBestMatch(id, found[id] ?? [])])
  ));
});

// ── POST /sequence/entries ───────────────────────────────────────────────────
//
// The stored entries for a list of nucleotideSequenceIDs, verbatim — the batch
// version of GET /sequence/:id. Like that route it does no ranking, no tie
// demotion and no renaming, so what it shows is what pickBestMatch was given
// rather than what it concluded. Use /sequence/matches for the ranked view.
//
// Request body: string[] of nucleotideSequenceIDs (application/json).
//
// Response (200): { [nucleotideSequenceID]: entry | null } — one key per
//   requested id, in request order.
//
//   An entry is { nucleotideSequenceID, hitCount, udbVersion, vsearchVersion,
//   runTs, hits: [...] }, the same object GET /sequence/:id serves.
//
//   **null is the 404 of the single-id route, per id.** It means the cache
//   holds no entry, so the batch job has not covered that sequence — which is
//   NOT the same as a sequence that was searched and matched nothing. That one
//   is held, and comes back as an entry with `hits: []`. One HTTP status
//   cannot carry that distinction for a mixed list, which is why it is in the
//   body instead of being a 404 or a silent omission.
//
// Response (400): malformed request body.
//
app.post('/sequence/entries', async (req, res) => {
  const ids = req.body;
  if (!Array.isArray(ids) || ids.some(id => typeof id !== 'string')) {
    return res.status(400).json({ error: 'Request body must be an array of nucleotideSequenceID strings' });
  }

  let entries;
  try {
    entries = await matchCache.rawMany(ids);
  } catch (err) {
    return cacheError(res, err);
  }

  // The id is repeated inside each entry, as GET /sequence/:id has it, so a
  // client that takes Object.values() still knows which sequence each row is.
  res.json(Object.fromEntries(
    ids.map(id => [id, entries[id] === null ? null : { nucleotideSequenceID: id, ...entries[id] }])
  ));
});

// ── GET /sequence/:nucleotideSequenceID ──────────────────────────────────────
//
// One sequence's stored entry, verbatim — the hit list exactly as the batch
// job wrote it, plus the row's own metadata. An inspection endpoint: it does
// no ranking, no tie demotion and no renaming, so what it shows is what
// pickBestMatch was given rather than what it concluded. Use
// /sequence/matches for the ranked view.
//
// Response (200): { nucleotideSequenceID, hitCount, udbVersion,
//                   vsearchVersion, runTs, hits: [...] }
// Response (404): the cache does not hold this sequence — which means the
//   batch job has not covered it, and is NOT the same as a sequence that was
//   searched and matched nothing. That one is held, with hits: [].
//
app.get('/sequence/:id', async (req, res) => {
  const id = req.params.id;

  let entry;
  try {
    entry = await matchCache.raw(id);
  } catch (err) {
    return cacheError(res, err);
  }

  if (entry === null) {
    return res.status(404).json({
      error: 'No entry for this nucleotideSequenceID',
      nucleotideSequenceID: id,
    });
  }
  res.json({ nucleotideSequenceID: id, ...entry });
});

// ── GET /livez, GET /health ──────────────────────────────────────────────────

// Liveness: the process is up and serving. Deliberately checks nothing
// downstream, so a cache outage never gets pods restarted.
app.get('/livez', (req, res) => res.json({ status: 'ok' }));

// Readiness. The cache is the only dependency and classifying without it is
// impossible, so a cache outage takes the pod out of the load balancer.
//
// Probes are typically scraped every few seconds, so log on transition rather
// than on every poll: one line when the cache starts failing, one when it
// recovers. Null until the first probe, so the first result is always logged.
let lastHealthStatus = null;

app.get('/health', async (req, res) => {
  const cacheState = await Promise.race([
    cache.getMany(CACHE_CONFIG.namespace, ['__health_check__']),
    new Promise((_, reject) => setTimeout(() => reject(new Error('timed out')), 3000).unref()),
  ])
    .then(() => ({ ok: true }))
    .catch(err => ({ ok: false, reason: err instanceof Error ? err.message : String(err) }));

  const status = cacheState.ok ? 'ok' : 'unavailable';

  if (status !== lastHealthStatus) {
    if (status === 'ok') {
      console.log(`Health ok — cache ${CACHE_BACKEND}, namespace ${CACHE_CONFIG.namespace}`);
    } else {
      console.error(`Health unavailable — cache ${CACHE_BACKEND}: ${cacheState.reason}`);
    }
    lastHealthStatus = status;
  }

  res.status(cacheState.ok ? 200 : 503).json({
    status,
    cache: cacheState.ok ? 'ok' : 'error',
  });
});

// ── POST /occurrence/classify ─────────────────────────────────────────────────
//
// Accept a single GBIF occurrence object (JSON), look up the matches held for
// its nucleotide sequences, and return a DnaClassification that the GBIF
// pipeline can feed to the taxon-matching service.
//
// Request body: a GBIF occurrence object (Content-Type: application/json).
//
// Response (200):
//   { scientificName, taxonRank, identity, qcovs,
//     [kingdom, phylum, class, order, family, genus, species], remarks }
//
// Response (204): occurrence had no sequences, or none of them has matches in
//   the cache. A sequence published since the last batch run is not yet in the
//   cache and is indistinguishable here from one that matched nothing.
//
// Response (400): malformed request body.
//
app.post('/occurrence/classify', async (req, res) => {
  const occurrence = req.body;
  if (!occurrence || typeof occurrence !== 'object') {
    return res.status(400).json({ error: 'Request body must be a JSON occurrence object' });
  }

  let matchesById;
  try {
    matchesById = await matchCache.lookup(sequenceIdsFor(occurrence));
  } catch (err) {
    return cacheError(res, err);
  }

  // Not left to Express: this handler is async, so a throw becomes a rejected
  // promise that Express 4 does not route to the error middleware — it would
  // surface as an unhandled rejection and no response at all.
  let classification;
  try {
    ({ classification } = resolveOccurrence(occurrence, matchesById));
  } catch (err) {
    console.error(`Resolver failed for gbifID ${occurrence.gbifID ?? '(none)'}: ${err.message}`);
    return res.status(500).json({ error: 'Classification failed', details: err.message });
  }

  if (classification === null) {
    return res.status(204).end();
  }

  res.json(classification);
});

// ── POST /occurrence/classify/batch ──────────────────────────────────────────
//
// Accept an array of GBIF occurrence objects and classify all of them with a
// single cache lookup, by deduplicating sequence ids across occurrences before
// looking them up, then fanning the results back to each occurrence.
//
// Request body: occurrence[] (Content-Type: application/json).
//
// Response (200): array of result objects, one per input occurrence, in order:
//   { gbifID, classification }
//   classification is null if the occurrence had no sequences or no matches.
//
// Response (400): malformed request body.
//
app.post('/occurrence/classify/batch', async (req, res) => {
  const occurrences = req.body;
  if (!Array.isArray(occurrences)) {
    return res.status(400).json({ error: 'Request body must be an array of occurrence objects' });
  }

  // Every distinct sequence id in the batch, by the resolver's own rule for
  // which sequences it will consider.
  let matchesById;
  try {
    matchesById = await matchCache.lookup(sequenceIdsFor(occurrences));
  } catch (err) {
    return cacheError(res, err);
  }

  // Each occurrence resolves from the one lookup above rather than making its
  // own.
  const results = occurrences.map((occurrence) => {
    try {
      const { classification } = resolveOccurrence(occurrence, matchesById);
      return { gbifID: occurrence.gbifID ?? null, classification };
    } catch (err) {
      // A script failure is this occurrence's problem, not the batch's: the
      // rest still classify, and the caller is told which one broke and why.
      console.error(`Resolver failed for gbifID ${occurrence?.gbifID ?? '(none)'}: ${err.message}`);
      return { gbifID: occurrence.gbifID ?? null, classification: null, error: err.message };
    }
  });
  res.json(results);
});

// ── malformed-body errors ─────────────────────────────────────────────────────
// body-parser rejects a bad body before any route runs, and Express' default
// handler answers with an HTML error page and logs a full stack trace. Clients of
// this API parse JSON, so answer in JSON and log one line. Registered after the
// routes so it also catches anything they throw.
app.use((err, req, res, next) => {
  if (err instanceof SyntaxError && err.status === 400 && 'body' in err) {
    console.error(`Malformed JSON body on ${req.method} ${req.path}: ${err.message}`);
    return res.status(400).json({ error: 'Malformed JSON in request body' });
  }
  if (err?.type === 'entity.too.large') {
    console.error(`Body too large on ${req.method} ${req.path}: limit ${err.limit} bytes`);
    return res.status(413).json({ error: 'Request body too large', limit: err.limit });
  }
  return next(err);
});

// Give the cache a moment to connect so the first requests after startup can be
// answered. Not required: the readiness probe keeps the pod out of the load
// balancer until the cache responds.
const cacheReady = await Promise.race([
  cache.ready.then(() => true),
  new Promise(resolve => setTimeout(resolve, 5000, false)),
]);
if (!cacheReady) console.warn(`Cache ${CACHE_BACKEND} not connected after 5 s; starting anyway`);

const server = app.listen(PORT, () => {
  console.log(`sequence classifier listening on http://localhost:${PORT}`);
  console.log(`Cache backend: ${CACHE_BACKEND}, namespace ${CACHE_CONFIG.namespace}`);
  // Which rules and which reference manifest this process is serving. Both are
  // answers an identification depends on and neither is visible in the output,
  // so they are said once at startup rather than inferred from a classification.
  console.log(`Resolver: ${contextInfo.scriptPath} (selector ${contextInfo.selectorVersion}), `
    + `context ${contextInfo.contextPath} (${contextInfo.referenceDatasetCount} reference sources)`);
  if (CACHE_BACKEND === 'none') {
    console.warn('CACHE=none: there is no other source of matches, so every occurrence will come back unclassified');
  } else if (CACHE_CONFIG.referenceVersion === 'unversioned') {
    console.warn('REFERENCE_DB_VERSION is not set; the cache namespace will not change when the reference DB does');
  }
});

const shutdown = (signal) => {
  console.log(`${signal} received, shutting down gracefully`);
  server.close(async () => {
    try { await cache.disconnect?.(); } catch {}
    process.exit(0);
  });
  // Force exit if in-flight requests don't finish in time. Must stay below the
  // pod's terminationGracePeriodSeconds.
  setTimeout(() => {
    console.error('Shutdown timeout exceeded, forcing exit');
    process.exit(1);
  }, SHUTDOWN_TIMEOUT_MS).unref();
};

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT',  () => shutdown('SIGINT'));
