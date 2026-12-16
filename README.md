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
- python3 with PyYAML — **only** to regenerate `context/context.json`, which is
  committed. Not needed to run, test or build the service.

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

**Body**: a single GBIF occurrence object (JSON) with a `nucleotideSequence` array of
`{ nucleotideSequenceID, invalid? }`. The `sequence` string is **not** required or read:
matches are keyed by id and were computed by the batch job from the sequence itself.
An entry with `invalid: true`, or with no id, is skipped.  
**Response**: `DnaClassification` object, or `204` if the occurrence had no usable
sequences or nothing matched.

**This is the same object `gbif/pragma-ws` returns for the same input, field for field
and in the same key order** — the two run the same script over the same context, and
`test/resolveOccurrence.test.mjs` compares the serialised output against pragma-ws's for
every committed case. See [Ranking and classification logic](#ranking-and-classification-logic).

- `scientificName`, `taxonRank`, then **only the ranks the reference states**, `domain`
  through `species`. An absent rank is an absent key, never an empty string;
  `classification[classification.taxonRank]` always resolves.
- `basedOn` — one entry per contributing source, best first, each carrying the source's
  version, scope and citation plus the whole `hit` it rests on.
- `remarks` — a sentence saying how the call came about: which sequences matched, at what
  identity and coverage, and whether anything was demoted or capped.
- **No top-level `identity` or `qcovs`.** They are inside each `basedOn` entry's `hit`,
  as `identity` and `qcov`.

**`500`** if the script itself fails on the occurrence.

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
jq '.[] | select(.name == "multigene") | .occurrence' test-data/resolver-fixtures/cases.json \
  | curl -s -X POST http://localhost:3000/occurrence/classify \
      -H 'Content-Type: application/json' --data-binary @-
```

Returns a `DnaClassification`, or `204 No Content` if the occurrence had no usable
sequences or nothing matched.

The response below is the real output for the `multigene` case — a Madagascan ant whose
publisher called it *Camponotus repens*, carrying COI and 12S. `basedOn` has been
abbreviated; everything else is verbatim. It is **identical to what `gbif/pragma-ws`
returns for the same input**, which is tested rather than asserted
(`test/resolveOccurrence.test.mjs`).

```json
{
  "scientificName": "Camponotus",
  "taxonRank": "genus",
  "kingdom": "Animalia",
  "phylum": "Arthropoda",
  "class": "Insecta",
  "order": "Hymenoptera",
  "family": "Formicidae",
  "genus": "Camponotus",
  "basedOn": [
    {
      "dataset": "boldistilled_coi",
      "shortName": "boldistilled",
      "version": "rolling",
      "targetGene": "COI",
      "taxonomicScope": "Animals (COI barcode, BOLD BIN clusters)",
      "citation": "BOLDistilled: a curated and deduplicated reference database derived from BOLD Systems. https://www.boldsystems.org",
      "hit": {
        "nucleotideSequenceID": "e01c72165b9512aa2b5b9f864ba49528",
        "identity": 96.8,
        "qcov": 100,
        "accessionNumber": "ASANO301-09",
        "scientificName": "Camponotus repens",
        "taxonRank": "species",
        "...": "...the whole atomised hit row"
      }
    },
    { "dataset": "midori2_12s", "...": "..." }
  ],
  "remarks": "2 sequences matched and agreed at genus Camponotus. 2 of 2 were capped at the rank its identity supports. Matches: [e01c72165b9512aa2b5b9f864ba49528 (COI): Camponotus at 96.8% identity, 100% coverage, from boldistilled_coi, capped from species Camponotus repens (below the 97% floor); ab4121138e6e542379b2768bb714060d (SSU_rRNA_12S_mitochondrial): Camponotus at 93.1% identity, 61.5% coverage, from midori2_12s, capped from species Camponotus grandidieri (below the 98% floor)]"
}
```

Three things in there that are easy to get wrong:

- **There is no top-level `identity` or `qcovs`.** A single pair of numbers at the root
  described one hit and left the rest unaccounted for, so the figures live inside each
  `basedOn` entry's `hit`, as `identity` and `qcov` — the hits table's own spelling, not
  `qcovs`.
- **The rank fields are only the ranks the reference states**, `domain` through
  `species`. An absent rank is an absent key, never an empty string, so
  `rank in classification` means "stated". Ranks below the asserted one are absent by
  construction: a tie demotion or an identity cap clears them. One thing you can rely
  on — `classification[classification.taxonRank]` always resolves.
- **The call is not simply the best hit.** This one was capped from species to genus
  because 96.8% is below COI's 97% species floor. `remarks` says which of the two kinds
  of cap it was, and the floors come from the context.

### Classify a batch of occurrences

```bash
jq '[.[].occurrence]' test-data/resolver-fixtures/cases.json \
  | curl -s -X POST http://localhost:3000/occurrence/classify/batch \
      -H 'Content-Type: application/json' --data-binary @-
```

One entry per input occurrence, in input order, each `classification` exactly the object
above (or `null`):

```json
[
  { "gbifID": "5866098987", "classification": { "scientificName": "Clupea harengus", "...": "..." } },
  { "gbifID": "1413807517", "classification": { "scientificName": "Camponotus", "...": "..." } }
]
```

A `classification` of `null` means that occurrence had no usable sequences or none of
them matched. If the resolver itself fails on one occurrence, that entry carries
`"error"` with the reason and the rest of the batch still classifies — one bad record
does not fail the request.

Sequence ids are deduplicated across the whole batch before the single store lookup, so
larger batches are cheaper per occurrence. `test-data/multi_seq_occurrences.json` holds
500 occurrences with 2-4 sequences each and `test-data/rbcL-occurrences.json` is a
plant-marker set; both can be posted whole. The JSON body limit is 10 MB.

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

**The rules are not implemented here.** This service runs the shared resolver script —
the same `sequence-resolver.js` that `gbif/pragma-ws` executes under GraalJS — in
`node:vm`, with the occurrence, the context and the hits as sandbox globals. That is
exactly how pragma-ws invokes it. The payoff is that the two services cannot disagree
about what a classification is; the alternative was a second implementation of the same
rules, which is how the two drifted apart before.

| file | what it is |
|---|---|
| `sequence-resolver.js` | the shared script. **A copy — pragma-ws owns it.** Byte-identity is tested against a sibling checkout by `test/sharedWithPragmaWs.test.mjs`, which skips when there is none |
| `context/context.json` | generated policy + reference manifest the script reads. Also a copy; see [The context](#the-context) |
| `resolveOccurrence.mjs` | this service's side: load and compile the script once, rebuild hit rows from the store, run one occurrence |
| `pickBestMatch.mjs` | **only** `/sequence/matches` now. The script carries its own equivalent of this ranking inline |

What the script does, in two layers: rank a single sequence's hits by identity then
coverage, prepending a consensus match when the hits tied with the best span more than
one species; then compile one classification across the occurrence's sequences by the
kingdom's gene priority, demoting when genes disagree and capping at the rank each
sequence's identity is allowed to assert. The numbers behind all of that — tie windows,
rank floors, gene priority — are in the context, not in the code.

Two consequences worth knowing:

- **`pickBestMatch.mjs` reads its tie windows from its own constants, not from the
  context.** So `/sequence/matches` can in principle rank a tie differently from the
  classification path. It is an inspection endpoint and this has not bitten anything,
  but it is a second source of truth for the same numbers.
- **A classification cannot be explained without the context that produced it.** The
  selector version and the context path are logged once at startup for that reason.

## The context

`context/context.json` is generated from two halves by `context/build_context.py`:

```
context/constants.yaml  +  context/datasets.yaml  ->  context/context.json
      (authored policy)      (a copy of the             (generated)
                              reference build's)
```

`constants.yaml` is policy — tie windows, rank floors, gene priority — and every number
in it is a decision someone has to defend. `datasets.yaml` is a restatement of
`gbif/sequence-annotation-db-build`'s own manifest, used to attribute each
identification.

```bash
python3 context/build_context.py            # regenerate
python3 context/build_context.py --check    # write nothing; fail if stale
```

The generated file is committed, so neither python nor PyYAML is needed to run or test
the service — only to change the context.

**The committed `datasets.yaml` is a COPY and an EXAMPLE, and it has to follow whatever
UDB is deployed.** A hit carries a `dataset` value written into the reference FASTA
header by that source's converter; the script looks it up in `referenceDatasets` to
attach the source's version, scope and citation. A value with no entry **does not
error** — the `basedOn` entry degrades to `{ "dataset": "<raw name>", "hit": { … } }`
with no citation, no version and no scope, and nothing logs it. So a context describing
a different build than the batch job searched against publishes identifications that
cannot be traced to a source. Set `CONTEXT_PATH` (chart: `contextPath`) to a context
built against the deployed UDB.

The map is keyed on each source's `dataset_name`, not its `short_name`. They differ for
7 of the 26 sources — including BOLD, which supplies all of COI — so keying on
`short_name` would lose attribution for most of what this service classifies.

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
✔ multigene: output is identical to pragma-ws's, field for field
✔ the key order of the classification matches too
✔ the script cannot mutate the context it is given
✔ a failing cache fails the lookup instead of answering "no matches"
✔ sequence-resolver.js is byte-identical to pragma-ws's
...
ℹ tests 83  pass 83  fail 0
```

| file | covers |
|---|---|
| `resolveOccurrence.test.mjs` | **the guarantee**: this service's output equals pragma-ws's, for pragma's own fixtures, serialised and key order included |
| `sharedWithPragmaWs.test.mjs` | the script and context are still byte-identical to pragma-ws's. **Skips** when there is no sibling checkout — set `PRAGMA_WS` to point at one |
| `pickBestMatch.test.mjs` | the ranking and tie rules, for `/sequence/matches` |
| `matchCache.test.mjs` | decoding what the batch job wrote; the two no-match cases |
| `salt.test.mjs` | the HBase row-key salt derived from the table |

Tests live in `test/`. Each `test()` block covers exactly one rule. **New classification
rules do not belong here** — they belong in `sequence-resolver.test.mjs` in `pragma-ws`,
which owns the script. What belongs here is this service's side of it: the adaptation,
the sandbox, and the fact that the output still matches.

Five tests skip on a machine with no `pragma-ws` checkout, which is why the count inside
the Docker test stage is 78 pass / 5 skipped rather than 83 pass.

### Against a deployed service

`loadtest/` has a pytest suite (correctness, unknown ids, repeatability) and a Locust
load test, both run against a deployed classifier. See
[`loadtest/README.md`](loadtest/README.md).

```bash
pip install -r loadtest/requirements.txt
pytest loadtest/ -v
```
