# Load and end-to-end tests

Python tests against a **deployed** classifier. They use the real sequences in
`test-data/`. Separate from `npm test`, which runs offline.

The service reads precomputed matches from the store the weekly Spark batch job
fills, and never searches. So every request here is a key-value read: the suite
runs in seconds, and there is no "cold" path left to measure.

```bash
pip install -r loadtest/requirements.txt
```

## pytest — does the deployment work?

```bash
pytest loadtest/ -v                                   # default: c6n11.gbif-test.org:31300
CLASSIFIER_URL=http://host:31300 pytest loadtest/ -v
```

| Test | Checks |
|---|---|
| `test_service_is_up` | `/livez` and `/health` |
| `test_captured_batch_matches_fixture` | 5 occurrences give exactly the captured classifications |
| `test_batch_completes` | 500 occurrences: 200, no errors, something classified |
| `test_the_same_batch_twice_is_identical` | The answer does not drift between reads |
| `test_unknown_sequences_come_back_unclassified` | Ids the store does not hold: 200 with `classification: null`, **not** an error |

A timing table is printed at the end of the run.

| Variable | Default | |
|---|---|---|
| `CLASSIFIER_URL` | `http://c6n11.gbif-test.org:31300` | Service under test |
| `SAMPLE_OCCURRENCES` | `500` | Occurrences in the batch |
| `REQUEST_TIMEOUT_S` | `60` | Per request |

Only the fast checks: `pytest loadtest/ -v -k "captured or up"`.

`test_captured_batch_matches_fixture` and `test_batch_completes` both depend on the
store actually holding those sequences. They fail against a store filled by a batch run
with a different `REFERENCE_DB_VERSION`, or one that has not covered the test data —
that is a configuration mismatch, not a regression in the service.

"Unknown" ids are made by suffixing every `nucleotideSequenceID` for the run, since
matches are keyed by id. That is exactly the shape of a dataset published since the last
batch run, and the point of the test is that it is answered, not errored.

## Locust — behaviour under concurrent load

```bash
locust -f loadtest/locustfile.py --host http://c6n11.gbif-test.org:31300 -u 5 -r 1 -t 5m --headless
```

Mixes `[known]` requests (sequences the store holds) with `[unknown]` ones (ids it does
not). Both are reads, so the two should look alike; a large gap means something about a
miss is more expensive than it should be. Drop `--headless` for the web UI at
http://localhost:8089. Tune the mix with `KNOWN_BATCH` (default 20 occurrences),
`UNKNOWN_BATCH` (20) and `UNKNOWN_WEIGHT` (1, against 4 for known).

## Historical: search throughput

This file used to carry a table of vsearch throughput per replica count, measured
through `scripts/backfill.mjs`, and a recipe for benchmarking vsearch on its own. Both
are gone with the search path: throughput is now a property of the Spark job, not of
this service. `git log` has them if the numbers are ever wanted.
