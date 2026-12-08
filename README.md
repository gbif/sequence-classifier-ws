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
| `DB_NAME` | `vsearch_testing` | Store namespace |
| `REFERENCE_DB_VERSION` | `unversioned` | Version of the reference `.udb` and vsearch parameters the batch job ran with; part of every key |
| `CACHE_TIMEOUT_MS` | `1000` | Per store round-trip; exceeding it fails the request with `504` |
| `REF_CACHE_SIZE` | `500000` | Reference headers kept in process memory |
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
**Response**: `{ [nucleotideSequenceID]: topMatches[] }` — one key per requested id, up
to 5 ranked matches each

An inspection endpoint: it answers `[]` both for an id the store does not hold and for
one stored as having no hits. The GBIF pipeline uses the occurrence endpoints.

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

The response is keyed by `nucleotideSequenceID`, with up to 5 matches ranked by identity
then query coverage. Each match carries all 23 reference header fields plus the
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

### Check health

```bash
curl -s http://localhost:3000/health | jq
```

## Ranking and classification logic

**`pickBestMatch.mjs`** ranks the hits for a single sequence and returns the top 5. Current rule: sort by `identity` descending, then query coverage (`qcovs`) descending as a tiebreaker. Where the hits tied with the best one span more than one species, a consensus match naming the deepest agreed rank is prepended rather than letting reference order pick a species.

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
which reads it.** Change one and you must change the other. It is sized for tens of
millions of distinct sequences:

- **Per sequence**, the top hits only, each as a compact array of the reference id plus
  the alignment stats — not the 23 header fields:
  `[refId, identity, alignmentLength, mismatches, gapOpenings, qstart, qend, sstart, send, evalue, bitScore, qcovs]`
- **Per reference**, the header string, once, under `<namespace>:ref`, keyed by its first
  field. The service keeps recently used headers in an in-process LRU
  (`REF_CACHE_SIZE`).
- **Sequences with no hits** are stored as an empty list.

A hit whose reference header is absent cannot be rebuilt, and a silently shortened hit
list would change the answer, so the whole sequence is reported as unknown instead.

Entries never expire: a result only changes when the reference database does. The
namespace is `DB_NAME:REFERENCE_DB_VERSION`, so **bump `REFERENCE_DB_VERSION` whenever the
batch job reruns against a rebuilt `.udb` or changed vsearch flags**; old entries are
then simply not read.

In HBase each namespace is its own column (`ref:<namespace>`) in the row for the
sequence or reference id. Rows written by earlier versions (`ref:sourcedb` / `ref:data`)
are not read.

A store that is down, errors, or takes longer than `CACHE_TIMEOUT_MS` fails the request.
It is never treated as "nothing matched" — see the top of this file.

### Creating the HBase table

The service does not create its table. On connecting it only checks that `HBASE_TABLE`
exists; if not, it logs `table … not found` and every lookup fails.

The table has one column family, `ref`:

| Row key | Column | Value |
|---|---|---|
| `nucleotideSequenceID` | `ref:<DB_NAME>:<REFERENCE_DB_VERSION>` | JSON list of the top hits, `[]` when none |
| reference id (first header field) | `ref:<DB_NAME>:<REFERENCE_DB_VERSION>:ref` | the reference's FASTA header |

Create it from the HBase shell:

```
create 'blast_cache',
  {NAME => 'ref', VERSIONS => 1, BLOOMFILTER => 'ROW', COMPRESSION => 'SNAPPY'},
  {NUMREGIONS => 16, SPLITALGO => 'HexStringSplit'}
```

- `VERSIONS => 1`: a cell is only ever overwritten with the same result, so there is no
  history worth keeping.
- `BLOOMFILTER => 'ROW'`: a lookup for a sequence the batch job has not covered yet
  reads a row that does not exist; the row bloom filter answers those without reading
  files.
- `COMPRESSION => 'SNAPPY'`: the values are repetitive JSON. Use a codec that is
  installed on the region servers (`SNAPPY`, `ZSTD`, …) or leave the option out.
- Pre-splitting: `nucleotideSequenceID` is a 32-character hex MD5, so `HexStringSplit`
  spreads rows, and the batch job's write load, evenly from the start. Reference ids
  are not hex and fall into whichever region matches their first character; there are
  far fewer of them. Size the regions roughly: about 1 KB per sequence, so 24M
  sequences is ~25 GB before compression.

To put the table in an HBase namespace, create it as `'<ns>:blast_cache'` and set
`HBASE_TABLE=<ns>:blast_cache`.

Check it with `describe 'blast_cache'`, then start the service with `CACHE=hbase` and
look for `Cache connected (hbase <host>:<port>/<table>)` in the log; `GET /health`
returns `503` while the table is missing or unreachable.

A new reference DB version adds columns to the same rows, so there is nothing to
create when `REFERENCE_DB_VERSION` changes. Old versions' cells are never read again;
to reclaim the space, delete those columns or recreate the table.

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
