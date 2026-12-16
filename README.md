# sequence-classifier-ws

A Node.js web service that returns taxonomic classifications for the DNA sequences on a GBIF occurrence record, from matches that have already been computed against a curated reference database.

Given one or more DNA sequences from an occurrence, the service returns a ranked list of reference database matches and a compiled taxonomic classification — the best supported identification given all sequences in the occurrence.

## Where the matches come from

**This service does not run [vsearch](https://github.com/torognes/vsearch).** Searching
is a weekly Spark batch job that runs vsearch over the whole GBIF sequence corpus (13.4M
sequences, ~492M hit rows) and writes the results to the store this service reads. The
service never searches and never writes.

Three consequences worth knowing before using it:

- **A miss is a final answer.** A sequence published since the last batch run has no
  classification yet, and the response does not distinguish that from "searched and
  matched nothing". Annotation is eventually consistent by design.
- **A store failure is an error, not an empty result.** Answering "nothing matched" on an
  outage would publish a wrong answer for every sequence in the request, so a failed
  lookup returns `502` (or `504` on timeout) instead.
- **Nothing here is throughput-bound.** A request is a key-value read.

## Requirements

- Node.js >= 18
- A match store holding the batch job's output: [Dragonfly](https://www.dragonflydb.io/)
  (default) or Apache HBase

```bash
npm install
```

## Starting the service

```bash
npm start
# Listening on http://localhost:3000
```

Configuration via environment variables:

| Variable | Default | Description |
|---|---|---|
| `PORT` | `3000` | Listening port |
| `CACHE` | `dragonfly` | Store backend: `dragonfly`, `hbase`, or `none` (classifies nothing) |
| `HBASE_URL`, `HBASE_PORT`, `HBASE_TABLE` | — | HBase Thrift endpoint and table; required when `CACHE=hbase`. The row-key salt is **not** configured — it is read off the table at connect; see [The HBase table](#the-hbase-table) |
| `DB_NAME` | `vsearch_testing` | Store namespace |
| `REFERENCE_DB_VERSION` | `unversioned` | Version of the reference `.udb` and vsearch parameters the batch job ran with; part of every key |
| `CACHE_TIMEOUT_MS` | `1000` | Per store round-trip; exceeding it fails the request with `504` |
| `SHUTDOWN_TIMEOUT_MS` | `15000` | How long shutdown waits for in-flight requests |

`npm start` reads a `.env` file in the project root if one is present — copy
`.env.example` to `.env` and edit. Real environment variables take precedence over
anything in `.env`, so a value exported in your shell or injected by an orchestrator
wins. Running without a `.env` is fine; the file is optional.

`CACHE` is read once at startup and cannot be changed while the server runs. Connection
details for the `dragonfly` and `hbase` backends live in `caches/config.js`. With
`CACHE=none` the service runs but classifies nothing — there is no other source of
matches.

## Endpoints

### `POST /occurrence/classify`

**Body**: a single GBIF occurrence object (JSON)  
**Response**: `DnaClassification` object, or `204` if no sequences matched

### `POST /occurrence/classify/batch`

**Body**: `occurrence[]` (JSON array)  
**Response**: `{ gbifID, classification }[]` — one entry per input occurrence

Sequence ids are deduplicated across all occurrences, so one lookup serves the whole
batch however many occurrences share a sequence. Larger batches are cheaper per
occurrence.

### `POST /sequence/matches`

**Body**: `string[]` of `nucleotideSequenceID`s (JSON)  
**Response**: `{ [nucleotideSequenceID]: topMatches[] }` — one key per requested id,
every stored match ranked, best first

An inspection endpoint: it answers `[]` both for an id the store does not hold and for
one stored as having no hits. The GBIF pipeline uses the occurrence endpoints.

### `GET /sequence/:nucleotideSequenceID`

**Response**: the stored entry verbatim —

```json
{ "nucleotideSequenceID": "c0e3cf8ef1e50a3bf717dfdc860bff6c",
  "hitCount": 3,
  "udbVersion": "gbif_dna_taxonomy_annotation-20261202",
  "vsearchVersion": "2.32.0_linux_x86_64",
  "runTs": "2026-12-09T09:59:17.086Z",
  "hits": [ { "hitRank": 1, "identity": 100.0, "qcov": 92.7, "species": "Cystofilobasidium_macerans", "dataset": "midori2_16s", … } ] }
```

No ranking, no tie demotion, no renaming: the hits are exactly as the batch job wrote
them, underscores and vsearch column names included. So this shows what `pickBestMatch`
was *given*, where `/sequence/matches` shows what it concluded — which is what you want
when a classification looks wrong and you need to know whether the fault is in the
selection or in the data.

`404` when the table does not hold the sequence, which means the batch job has not
covered it yet. That is **not** the same as a sequence that was searched and matched
nothing: that one is held, with `"hits": []`.

### `POST /sequence/entries`

**Body**: `string[]` of `nucleotideSequenceID`s (JSON)  
**Response**: `{ [nucleotideSequenceID]: entry | null }` — one key per requested id, in
request order, each value the same object `GET /sequence/:nucleotideSequenceID` serves

The batch form of the route above, with the same no-ranking, no-renaming guarantee, and
one store round-trip for the whole list however long it is.

**`null` is that route's `404`, carried per id**: the store holds no entry, so the batch
job has not covered that sequence. An id it searched and found nothing for comes back as
an entry with `"hits": []`. One status code cannot say that about a mixed list, so the
distinction lives in the body — and a store outage is still `502`/`504` for the whole
request, never a body full of `null`.

### `GET /health`

Readiness probe. Checks the store (3 s timeout).

**Response**: `200` when the store answers, `503` when it does not — nothing can be
classified without it, so the pod should leave the load balancer:

```json
{ "status": "ok", "cache": "ok" }
{ "status": "unavailable", "cache": "error" }
```

### `GET /livez`

Liveness probe. Always `200` while the process is serving; checks nothing downstream,
so a store outage never gets pods restarted.

## Examples

The occurrences below are real records from `test-data/`, so these commands run as-is
against a local server.


### Classify one occurrence

```bash
jq '.[0]' test-data/multi_seq_occurrences.json \
  | curl -s -X POST http://localhost:3000/occurrence/classify \
      -H 'Content-Type: application/json' --data-binary @-
```

Returns a `DnaClassification`, or `204 No Content` if the occurrence had no sequences
or nothing matched. `remarks` records which sequences matched, at what identity and
coverage, and which one the classification came from:

```json
{
  "scientificName": "Cortinarius cesarioanus A. R. Nilsen & Orlovich, 2021",
  "taxonRank": "species",
  "identity": 100,
  "qcovs": 100,
  "kingdom": "Fungi",
  "phylum": "Basidiomycota",
  "class": "Agaricomycetes",
  "order": "Agaricales",
  "family": "Cortinariaceae",
  "genus": "Cortinarius",
  "species": "Cortinarius cesarioanus",
  "remarks": "2 sequence(s) matched; selected highest identity (100%) from refseq its (ITS region, seqID=dee481ca728cf22a3c2c4c4dfbb8e83b); all matches: [a82cd5f9ca4f26b427c37342c5e4b7de: dataset=unite its gene=its region identity=98.1 qcovs=68.6; dee481ca728cf22a3c2c4c4dfbb8e83b: dataset=refseq its gene=ITS region identity=100 qcovs=100]"
}
```

### Classify a batch of occurrences

```bash
jq '.[0:5]' test-data/multi_seq_occurrences.json \
  | curl -s -X POST http://localhost:3000/occurrence/classify/batch \
      -H 'Content-Type: application/json' --data-binary @-
```

One entry per input occurrence, in input order:

```json
[
  {
    "gbifID": 1038306167,
    "classification": {
      "scientificName": "Cortinarius cesarioanus A. R. Nilsen & Orlovich, 2021",
      "taxonRank": "species",
      "identity": 100,
      "qcovs": 100,
      "kingdom": "Fungi",
      "phylum": "Basidiomycota",
      "class": "Agaricomycetes",
      "order": "Agaricales",
      "family": "Cortinariaceae",
      "genus": "Cortinarius",
      "species": "Cortinarius cesarioanus",
      "remarks": "2 sequence(s) matched; selected highest identity (100%) from refseq its (ITS region, seqID=dee481ca728cf22a3c2c4c4dfbb8e83b); all matches: [a82cd5f9ca4f26b427c37342c5e4b7de: dataset=unite its gene=its region identity=98.1 qcovs=68.6; dee481ca728cf22a3c2c4c4dfbb8e83b: dataset=refseq its gene=ITS region identity=100 qcovs=100]"
    }
  }
]
```

(one element shown; the array has one entry per input occurrence)

`test-data/multi_seq_occurrences.json` holds 500 occurrences with 2-4 sequences each;
`test-data/rbcL-occurrences.json` is a plant-marker set. Drop the `jq` filter to send a
whole file. The JSON body limit is 10 MB.

### Look up matches for sequence ids

```bash
curl -s -X POST http://localhost:3000/sequence/matches \
  -H 'Content-Type: application/json' \
  -d '["a82cd5f9ca4f26b427c37342c5e4b7de", "dee481ca728cf22a3c2c4c4dfbb8e83b"]'
```

The response is keyed by `nucleotideSequenceID`, with every stored match ranked by
identity then query coverage. Each match carries all 23 reference header fields plus the
alignment columns; abbreviated here:

```json
{
  "a82cd5f9ca4f26b427c37342c5e4b7de": [
    {
      "scientificName": "Cortinarius saginus",
      "taxonRank": "species",
      "dataset": "unite its",
      "targetGene": "its region",
      "identity": 98.1,
      "qcovs": 68.6
    }
  ],
  "dee481ca728cf22a3c2c4c4dfbb8e83b": []
}
```

The full field list per match is: `id`, `accessionNumber`, `scientificName`,
`decimalLatitude`, `decimalLongitude`, `typeStatus`, `catalogueNumber`, `identifiedBy`,
`taxonRank`, `country`, `locality`, `basisOfRecord`, `higherClassification`, `dataset`,
`targetGene`, `domain`, `kingdom`, `phylum`, `class`, `order`, `family`, `genus`,
`species`, `identity`, `alignmentLength`, `mismatches`, `gapOpenings`, `qstart`, `qend`,
`sstart`, `send`, `evalue`, `bitScore`, `qcovs`.

An empty list means either that the store does not hold the id — its sequence has not
been through a batch run yet — or that the batch run found nothing above its identity
threshold. The two are not distinguishable here.

### Look up the stored entries for several sequence ids

```bash
curl -s -X POST http://localhost:3000/sequence/entries \
  -H 'Content-Type: application/json' \
  -d '["c0e3cf8ef1e50a3bf717dfdc860bff6c","0000000000000000000000000000beef"]' \
  | jq 'map_values(if . == null then "NOT COVERED" else {hitCount, udbVersion} end)'
```

```json
{
  "c0e3cf8ef1e50a3bf717dfdc860bff6c": { "hitCount": 3, "udbVersion": "gbif_dna_taxonomy_annotation-20261202" },
  "0000000000000000000000000000beef": "NOT COVERED"
}
```

Useful for auditing coverage over a list of sequences — which ids the batch job has
reached, and which reference database answered each one.

### Check health

```bash
curl -s http://localhost:3000/health | jq
```

## Ranking and classification logic

**`pickBestMatch.mjs`** ranks the hits for a single sequence and returns all of them.
The stored set is already bounded by vsearch's `--maxhits` and by the batch job keeping
only hits within 4 identity points of each sequence's best, so the selector adds no cap
of its own — a third bound would only discard evidence the attribution is built from. Current rule: sort by `identity` descending, then query coverage (`qcovs`) descending as a tiebreaker. Where the hits tied with the best one span more than one species, a consensus match naming the deepest agreed rank is prepended rather than letting reference order pick a species.

**`assignTaxonomyToOccurrence.mjs`** compiles a single classification from all sequences in an occurrence. Current rule: when sequences disagree, the one with the highest identity match wins. More sophisticated reconciliation rules will be added here — for example, using multi-marker agreement to resolve ties (if two sequences point to different species but a second gene independently confirms one of them, that species is preferred).

## The match store

Matches are keyed by `nucleotideSequenceID`. The backend is swappable via the `CACHE`
environment variable:

```bash
CACHE=dragonfly npm start   # default — requires Dragonfly on localhost:6379
CACHE=hbase npm start       # Apache HBase via Thrift
CACHE=none npm start        # no store — classifies nothing; HTTP-layer testing only
```

To run Dragonfly locally with Docker:

```bash
docker run -p 6379:6379 --ulimit memlock=-1 docker.dragonflydb.io/dragonflydb/dragonfly
```

Connection details and the cache namespace are configured in `caches/config.js`.

### What is stored

**The layout is a contract between the batch job that writes it and `matchCache.mjs`,
which reads it.** Change one and you must change the other.

One entry per `nucleotideSequenceID`, holding the hit list whole:

```json
{ "hits": [ … ], "hitCount": 6,
  "udbVersion": "gbif_dna_taxonomy_annotation-20261202",
  "vsearchVersion": "2.32.0_linux_x86_64",
  "runTs": "2026-12-09T09:59:17.086Z" }
```

A hit is one vsearch output row with the reference's 23-field FASTA header already split
into columns by the batch job:

```
hitRank, target, identity, alnLen, mismatches, gapOpens, qcov, tcov,
qilo, qihi, tilo, tihi, ID, accessionNumber, scientificName, taxonRank,
higherClassification, dataset, targetGene, domain, kingdom, phylum, class,
order, family, genus, species
```

Three things about that shape bite if you forget them:

- **The column names are vsearch's, not blast6out's.** `qcov` is what the tie rule's
  coverage window reads as `qcovs`, and `gapOpens` counts towards its mismatch window as
  `gapOpenings`. `toMatch()` in `matchCache.mjs` renames both. Left alone they read as
  `undefined`, which silently widens every tie — no error anywhere.
- **An underscore is a space in a taxon name and an identifier elsewhere.**
  `Agaricus_bisporus` is a species; `midori2_12s` is a dataset and
  `ssu_rrna_12s_mitochondrial` a target gene. `UNDERSCORE_IS_SPACE` in `matchCache.mjs`
  lists the fields to substitute in. Substituting across all 23 — which the node proxy
  this service replaced did — breaks the dataset join and gene priority.
- **A rank the reference does not state is absent, not empty.** A MIDORI header fills
  family, genus and species and omits the ranks above them. `distinct()` in
  `pickBestMatch.mjs` filters on Boolean, so absent and empty behave alike there.

**Sequences with no hits** are stored with `hits: []`. That is not the same as a
sequence the table does not hold, which means the batch job has not covered it yet —
though both end in no classification, and `lookup()` does not distinguish them.

Entries never expire: a result only changes when the reference database does, and each
row records which one produced it in `udbVersion`.

A store that is down, errors, or takes longer than `CACHE_TIMEOUT_MS` fails the request.
It is never treated as "nothing matched" — see the top of this file.

### The HBase table

The service does not create its table. On connecting it only checks that `HBASE_TABLE`
exists; if not, it logs `table … not found` and every lookup fails.

One column family, `h`:

| Row key | Columns | Value |
|---|---|---|
| `<salt>:<nucleotideSequenceID>` | `h:hits` | JSON array of hits, best first; `[]` when none |
| | `h:hitCount`, `h:runTs`, `h:udbVersion`, `h:vsearchVersion` | per-row metadata |

**Row keys are salted.** The salt spreads writes over the keyspace, and is computed by
`org.gbif.dna.core.hbase.ModulusSalt` in
[gbif-dna-pipeline](https://github.com/gbif/gbif-dna-pipeline):

```java
(key.hashCode() & 0xfffffff) % modulus
```

`saltOf()` in `caches/hbase.js` is a port of it, pinned by `test/salt.test.mjs` against
row keys read out of the live table. Two traps in those few characters:

- **The mask is 28 bits, not 32, and it is not `Math.abs`.** It discards the top four
  bits rather than negating, and the two agree only by coincidence. `abs(hashCode) %
  modulus` produces the wrong key for most ids.
- **A wrong modulus does not look like an error.** It builds keys for rows that do not
  exist, and a missing row is how this service says "not covered by the batch job yet".
  Configured by hand, the only symptom of getting it wrong would be a quietly raised
  no-classification rate — no error, nothing in the log. That is why it is not
  configured by hand.

**The modulus is learned from the table, not set.** Because the salt is a prefix, a
salted table is pre-split on the salt rather than on the sequence id;
`ModulusSalt.getTableRegions()` returns the `modulus - 1` split points for that. At
connect, `deriveSalt()` reads the region boundaries over Thrift and counts the **distinct
salt prefixes** among them — not the regions. The distinction matters: a boundary
created at `create` time is a bare prefix (`01`), but when HBase later splits a region as
it grows it adds a whole row key (`14:8a3f…`), so the region count drifts upward while
the bucket count does not. The derived width is `String(modulus - 1).length`, so lookups
zero-pad exactly as the writer does.

Deriving it is not trusted on its own. `verifySalt()` then scans one real row key out of
each of up to eight regions and recomputes its salt from its id; if any disagrees it
throws, naming both the stored key and the key this service would have looked for, and
`connect()` leaves the backend unavailable rather than serving from it. A region *merge*
is the case derivation cannot see — it would under-derive silently — and this is the
check that catches it. **The failure is therefore loud:** the pod
refuses to serve rather than reporting a raised no-match rate.

Measured on `prod_dna_vsearch_hits` (2026-12-15): **30 regions over 12 region servers,
with start keys `01`…`29`, deriving modulus 30** — exactly the split points, so no region
has split yet. At about 1 KB per sequence, 24M sequences is ~25 GB, so ~830 MB per
region, well under the usual split threshold.

Start the service with `CACHE=hbase` and look for
`Cache connected (hbase <host>:<port>/<table>, salt modulus 30)` in the log — the modulus
it reports is the one it derived. `GET /health` returns `503` while the table is missing,
unreachable, or fails verification.

## Filling the store

The store is filled by the weekly Spark batch job, which embeds vsearch and searches the
whole corpus against the word-length-12 UDB. That job, not this service, owns:

- the vsearch flags — `--id 0.9 --query_cov 0.5 --n_mismatch --maxaccepts 1000
  --maxrejects 1000 --maxhits 100`
- how many hits per sequence are kept
- `REFERENCE_DB_VERSION`, which must match what this service is configured with, or the
  service reads a namespace nobody wrote

This repository used to carry `scripts/backfill.mjs`, which filled the store by calling
a vsearch server one chunk at a time. The batch job replaces it, and it has been
removed; `git log` has it if the history is ever wanted.

## Testing

The ranking and classification logic has a unit test suite that runs entirely offline — no store, no reference database, no real sequences needed. Tests use minimal synthetic match objects and an in-memory store backend to verify each rule in isolation.

```bash
npm test
```

```
✔ higher identity ranks first
✔ higher qcovs wins when identity is tied
✔ multiple sequences: sequence with highest identity wins
✔ a failing cache fails the lookup instead of answering "no matches"
...
ℹ tests 49  pass 49  fail 0
```

Tests live in `test/`. Each `test()` block covers exactly one rule. When adding a new ranking rule, write the test first — it serves as a precise specification of what the rule should do before any code is written.

### Against a deployed service

`loadtest/` has a pytest suite (correctness, unknown ids, repeatability) and a Locust
load test, both run against a deployed classifier. See
[`loadtest/README.md`](loadtest/README.md).

```bash
pip install -r loadtest/requirements.txt
pytest loadtest/ -v
```
