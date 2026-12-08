"""
End-to-end checks against a deployed sequence classifier.

    pytest loadtest/ -v
    CLASSIFIER_URL=http://host:31300 pytest loadtest/ -v

The service reads precomputed matches and never searches, so every request here
is a key-value read: the whole suite runs in seconds. Use SAMPLE_OCCURRENCES to
send a smaller batch.
"""

import os

import pytest
import requests

from common import (load_json, load_occurrences, new_run_id, summarize,
                    unique_sequence_count, with_fresh_ids)

SAMPLE = int(os.environ.get("SAMPLE_OCCURRENCES", "500"))


@pytest.fixture(scope="module")
def occurrences():
    return load_occurrences(SAMPLE)


@pytest.fixture(scope="module")
def batch_run(base_url, post_batch, occurrences):
    """One full batch, shared by the tests below."""
    n = unique_sequence_count(occurrences)
    status, seconds, body = post_batch(
        base_url, occurrences, f"batch: {len(occurrences)} occ, {n} seqs")
    return {"status": status, "seconds": seconds, "body": body}


def test_service_is_up(base_url):
    assert requests.get(f"{base_url}/livez", timeout=10).status_code == 200
    health = requests.get(f"{base_url}/health", timeout=10)
    assert health.status_code == 200, health.text
    assert health.json()["cache"] == "ok"


def test_captured_batch_matches_fixture(base_url, post_batch):
    request = load_json("responses/classify-batch.request.json")
    expected = load_json("responses/classify-batch.response.json")
    status, _, body = post_batch(base_url, request, "captured fixture (5 occ)")
    assert status == 200
    expected_by_id = {str(r["gbifID"]): r["classification"] for r in expected}
    assert {str(r["gbifID"]): r["classification"] for r in body} == expected_by_id


def test_batch_completes(batch_run, occurrences):
    assert batch_run["status"] == 200, batch_run["body"]
    counts = summarize(batch_run["body"])
    assert counts["occurrences"] == len(occurrences)
    assert counts["errors"] == 0
    assert counts["classified"] > 0


def test_the_same_batch_twice_is_identical(base_url, post_batch, batch_run, occurrences):
    """Lookups are reads of a fixed store, so the answer must not drift."""
    if batch_run["status"] != 200:
        pytest.skip("first batch failed")
    status, _, body = post_batch(base_url, occurrences, "same batch again")
    assert status == 200
    assert body == batch_run["body"]


def test_unknown_sequences_come_back_unclassified(base_url, post_batch, occurrences):
    """Ids the store does not hold — a dataset published since the last batch run.

    They must come back as classification: null, and must NOT be an error: the
    service has no way to search for them and retrying will not help.
    """
    fresh = with_fresh_ids(occurrences[:20], new_run_id())
    status, _, body = post_batch(base_url, fresh, "unknown ids (20 occ)")
    assert status == 200, body
    counts = summarize(body)
    assert counts["occurrences"] == len(fresh)
    assert counts["errors"] == 0
    assert counts["classified"] == 0, "an id the store cannot hold was classified"
