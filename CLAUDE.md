# CLAUDE.md

Node.js web service that returns taxonomic classifications for the DNA sequences on a GBIF occurrence, reading matches that have already been computed. Part of the GBIF sequence taxonomy annotation pipeline.

## Where the matches come from

**This service does not run vsearch and never writes to the cache.** Searching is a weekly Spark batch job that runs vsearch over the whole GBIF corpus (13.4M sequences, ~492M hit rows) and writes the results to the cache. This service reads them.

Consequences that shape the code:

- **A cache miss is a final answer, not a fallthrough.** A sequence published since the last batch run has no classification yet, and the response cannot distinguish that from "searched and matched nothing". Annotation is eventually consistent by design; weekly is accepted.
- **A cache failure is an error, never an empty result.** Answering "no match" on an outage would publish a wrong answer for every sequence in the request. Lookups throw; the routes return 502 (or 504 on timeout).
- **The storage layout is an external contract.** The batch job writes it, `matchCache.mjs` reads it, and the two have to agree — see the format comment at the top of that file before changing anything about encoding.
- **The work that decides answer quality is the reference UDB and `pickBestMatch`.** Throughput, replica sizing and server tuning are off the critical path.

## Starting the service

```bash
npm install
npm start
# Listens on http://localhost:3000 by default
```

Needs a cache holding matches (Dragonfly or HBase). With `CACHE=none` the service runs but classifies nothing — there is no other source of matches.

Environment variables:
- `PORT` — listening port (default 3000)
- `CACHE` — cache backend: `dragonfly` (default), `hbase`, or `none`
- `REFERENCE_DB_VERSION` — part of every cache key; bump when the batch job reruns against a rebuilt `.udb` or changed vsearch flags
- `HBASE_URL`, `HBASE_PORT`, `HBASE_TABLE` — required when `CACHE=hbase`. The row-key salt modulus is not configured: it is derived from the table's region boundaries at connect and verified against real row keys, so a mismatch stops the service instead of quietly missing every row
- `CACHE_TIMEOUT_MS`, `SHUTDOWN_TIMEOUT_MS`
- Full list in README.md

## Endpoints

| Endpoint | Body | Response |
|---|---|---|
| `POST /occurrence/classify` | Single occurrence (JSON) | `DnaClassification` or 204 |
| `POST /occurrence/classify/batch` | `occurrence[]` (JSON) | `{ gbifID, classification }[]` |
| `POST /sequence/matches` | `string[]` of nucleotideSequenceIDs (JSON) | `{ [id]: topMatches[] }` — every stored match per id, ranked |
| `GET /sequence/:nucleotideSequenceID` | — | The stored entry verbatim, unranked and unrenamed; 404 when not held |
| `POST /sequence/entries` | `string[]` of nucleotideSequenceIDs (JSON) | `{ [id]: entry \| null }` — the batch form of the row above; `null` is its 404, per id |

`/occurrence/classify/batch` deduplicates sequence ids across all occurrences, does one batched cache lookup, and fans the results back to each `assignTaxonomyToOccurrence` call.

`/sequence/matches` is for inspection: it answers with `[]` both for an id the cache does not hold and for one stored as having no hits. The GBIF pipeline uses the occurrence endpoints.

The two `/sequence/entr*` routes deliberately keep what `/sequence/matches` collapses: `null` means the batch job has not covered the sequence, an entry with `hits: []` means it searched and found nothing. `matchCache.rawMany()` is the only lookup that preserves that difference across a list — `lookup()` must not, because both mean "no classification" to a classifier.

`GET /livez` is liveness (process only). `GET /health` is readiness: 503 when the cache is unreachable, since nothing can be classified without it.

## Match object fields

Each match carries these fields:

| Field | Notes |
|---|---|
| `identity` | % identity |
| `qcovs` | alignmentLength / queryLength × 100; `-1` when the query length was unavailable |
| `alignmentLength`, `mismatches`, `gapOpenings`, `qstart`, `qend`, `sstart`, `send`, `evalue`, `bitScore` | from the search |
| 23 FASTA header fields | parsed from the reference header |

The 23 FASTA header fields (in pipe order): `id`, `accessionNumber`, `scientificName`, `decimalLatitude`, `decimalLongitude`, `typeStatus`, `catalogueNumber`, `identifiedBy`, `taxonRank`, `country`, `locality`, `basisOfRecord`, `higherClassification`, `dataset`, `targetGene`, `domain`, `kingdom`, `phylum`, `class`, `order`, `family`, `genus`, `species`.

Underscores become spaces, and `taxonRank` is lowercase (`species`, `genus`) — that is how the reference headers carry it.

## pickBestMatch

`pickBestMatch.mjs` receives all hits for a single sequence and returns them all, ranked, best first. It applies no cap: the stored set is already bounded by `--maxhits` and by the batch job's 4-point identity window.

**Ranking rule**: sort by `identity` descending, then `qcovs` descending as tiebreaker.

**Consensus (tie-demotion) rule**: if the hits tied with the best one span more than one species, a synthesized consensus match is prepended, naming the deepest rank at which the tied hits agree. The real hits follow it, so nothing is lost. `TIE_MISMATCH_WINDOW` (0) is the primary tie test; `TIE_IDENTITY_WINDOW` (0.5) is the fallback when matches carry no mismatch counts, and `TIE_QCOV_WINDOW` (10) keeps a short partial alignment out of the tie.

Signature: `pickBestMatch(queryId, matches, context, topN = 5) → object[]`

`context` carries occurrence-level fields (`decimalLatitude`, `decimalLongitude`, `gbifID`) for future context-sensitive ranking (e.g. geographic plausibility).

**This file is kept byte-identical with `node-server/pickBestMatch.mjs` in the `seq-taxonomy` repo.** Port changes both ways. A selection step on the Spark side would be a second implementation of the same rule; `test/pickBestMatch.test.mjs` is the contract.

## assignTaxonomyToOccurrence

`assignTaxonomyToOccurrence(occurrence, lookupMatches)` takes an occurrence and an injected async `lookupMatches(ids) → { id: matches }`. It extracts the ids of the usable sequences, looks up their matches, calls `pickBestMatch` per sequence, and compiles a single `DnaClassification`.

The sequence string itself is never used: matches are keyed by `nucleotideSequenceID`, and the batch job computed them from the same sequence. An entry with no `sequence`, with `invalid: true`, or with an unusable id is dropped before the lookup.

**Current reconciliation rule**: when an occurrence has multiple sequences, the sequence whose top match has the highest identity wins.

Further reconciliation rules will be added here — for example, using multi-marker agreement to break ties (if ITS2 returns two equally-plausible species but rbcL independently supports one of them, the multi-marker-supported species wins).

## Cache abstraction

All cache calls route through `caches/index.js` — the single swap point. To change backend, edit that one file or set the `CACHE` env var at startup.

Backend contract, read-only: `getMany(namespace, ids) → (value|null)[]`, `disconnect()`, and `ready` (a promise resolved on first connection).

Available backends:
- `caches/dragonfly.js` — Redis-compatible, uses `redis` npm package, default host `127.0.0.1:6379`. Offline queue disabled so an outage fails fast.
- `caches/hbase.js` — Apache HBase via Thrift. One column family `h`, row key `<salt>:<nucleotideSequenceID>`; `saltOf()` ports `org.gbif.dna.core.hbase.ModulusSalt` — `(key.hashCode() & 0xfffffff) % modulus`, a 28-bit mask that is NOT `Math.abs`. Reconnects with backoff.
- `caches/none.js` — no-op: every lookup misses, so nothing is classified

Connection config: `caches/config.js`.
- `CACHE.namespace` — `DB_NAME:REFERENCE_DB_VERSION`, used for every key
- `DRAGONFLY` — host/port for Dragonfly
- `HBASE` — hosts, port, tableName for HBase

`matchCache.mjs` reads matches out of the backend. Per `nucleotideSequenceID` the entry holds the hit list whole (`{hits, hitCount, udbVersion, vsearchVersion, runTs}`), each hit a vsearch row with the 23-field reference header already split into columns. `toMatch()` renames `qcov`→`qcovs` and `gapOpens`→`gapOpenings` (the tie rule reads the latter) and expands underscores to spaces in taxon names only — never in `dataset` or `targetGene`. A rank the reference does not state is absent, not empty. A sequence stored with `hits: []` was searched and matched nothing.

A hit whose reference header is missing cannot be rebuilt, so the whole sequence is reported as absent rather than with a silently shortened hit list.

## Unit tests

Tests run without any live server — synthetic match objects and an in-memory cache backend only.

```bash
npm test
```

Tests live in `test/`. Each `test()` block covers exactly one rule. **Add a test for every new ranking rule before implementing it.**

Current rules under test:
- `pickBestMatch`: identity desc, qcovs desc tiebreaker; topN limit; the consensus rule and the mismatch tie window
- `assignTaxonomyToOccurrence`: null on empty/invalid sequences; highest-identity sequence wins across multiple sequences; invalid sequences, missing sequences and unusable ids excluded before the lookup; identity/qcovs returned as numbers
- `matchCache`: stored hits decoded into matches, header dictionary and its LRU, an absent sequence missing from the result, a missing reference header reported as absent, namespace isolation, and a failing or hanging cache failing the lookup rather than answering "no matches"

## Tests against a deployed service

`loadtest/` (Python): `pytest loadtest/ -v` checks a deployed classifier (`CLASSIFIER_URL`) — fixture match, unknown ids, repeatability. `locustfile.py` is a load test. Details: `loadtest/README.md`.
