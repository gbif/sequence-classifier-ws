"""
Load test: concurrent clients reading precomputed matches.

    locust -f loadtest/locustfile.py --host http://c6n11.gbif-test.org:31300 \
           -u 5 -r 1 -t 5m --headless

Watch the two request names separately:
  [known]   occurrences whose sequences are in the match store — the real
            indexing workload.
  [unknown] occurrences with ids the store does not hold, which is what a
            dataset published since the last batch run looks like. These should
            be no slower, and must come back 200 with null classifications
            rather than as errors.

Every request is a key-value read, so this loads the store and the service, not
a search server. Tune the mix with KNOWN_BATCH, UNKNOWN_BATCH and UNKNOWN_WEIGHT.
"""

import os
import random

from locust import HttpUser, between, task

from common import BATCH_PATH, load_occurrences, new_run_id, with_fresh_ids

OCCURRENCES = load_occurrences()
KNOWN_BATCH = int(os.environ.get("KNOWN_BATCH", "20"))
UNKNOWN_BATCH = int(os.environ.get("UNKNOWN_BATCH", "20"))
UNKNOWN_WEIGHT = int(os.environ.get("UNKNOWN_WEIGHT", "1"))
TIMEOUT_S = float(os.environ.get("REQUEST_TIMEOUT_S", "60"))


class PipelineClient(HttpUser):
    wait_time = between(1, 3)

    def post_batch(self, occurrences, name):
        with self.client.post(BATCH_PATH, json=occurrences, name=name,
                              timeout=TIMEOUT_S, catch_response=True) as res:
            if res.status_code != 200:
                res.failure(f"HTTP {res.status_code}: {res.text[:100]}")
                return
            body = res.json()
            if len(body) != len(occurrences):
                res.failure(f"{len(body)} results for {len(occurrences)} occurrences")
            elif any(r.get("error") for r in body):
                res.failure("per-occurrence error in response")

    @task(4)
    def known(self):
        self.post_batch(random.sample(OCCURRENCES, KNOWN_BATCH), f"{BATCH_PATH} [known]")

    @task(UNKNOWN_WEIGHT)
    def unknown(self):
        sample = random.sample(OCCURRENCES, UNKNOWN_BATCH)
        self.post_batch(with_fresh_ids(sample, new_run_id()), f"{BATCH_PATH} [unknown]")
