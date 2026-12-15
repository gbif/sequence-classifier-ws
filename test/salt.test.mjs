import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'module';

// caches/hbase.js opens a connection on require. The connection is never used
// here — only the four pure functions are — and disconnect() stops it
// retrying once the file is done.
const _require = createRequire(import.meta.url);
const hbase = _require('../caches/hbase.js');
const { saltOf, rowKeyFor, deriveSalt, verifySalt } = hbase;
test.after(() => hbase.disconnect());

// Row keys read out of prod_dna_vsearch_hits with a scanner. They are the only
// check that the port of org.gbif.dna.core.hbase.ModulusSalt is faithful: the
// service builds every lookup key with it, and a key that is wrong returns no
// row rather than an error — indistinguishable from a sequence the batch job
// has not covered.
const REAL_ROW_KEYS = [
  '24:94f677d404ce687adf9db5575b25d4d9',
  '19:c0e3cf8ef1e50a3bf717dfdc860bff6c',
  '00:000035b8766cbb4ba0efa9dafc046192',
  '00:000052391274543c8d68268923ef3b3c',
  '00:00005b4dfb78d2c98f59b008d7bc0534',
  '00:00005d4e8ee2452c1f0dc32ce50a6199',
];

// The region layout of that table, measured 2026-12-15 with getTableRegions:
// 30 regions, start keys '' and 01..29 — exactly ModulusSalt.getTableRegions().
const region = startKey => ({ startKey: Buffer.from(startKey) });
const REAL_REGIONS = [region(''),
  ...Array.from({ length: 29 }, (_, i) => region(String(i + 1).padStart(2, '0')))];

const SALT_30 = { modulus: 30, width: 2 };

test('every row key observed in the real table is reproduced exactly', () => {
  for (const key of REAL_ROW_KEYS) {
    const id = key.slice(key.indexOf(':') + 1);
    assert.equal(rowKeyFor(id, SALT_30), key);
  }
});

test('the salt masks 28 bits rather than taking an absolute value', () => {
  // 94f677… hashes to -794397564, where Math.abs(h) % 30 is also 24, so that
  // id alone cannot tell the two apart. c0e3cf… can: abs gives 23, the mask
  // gives 19, and the table says 19. Getting this wrong sends most lookups to
  // a row that does not exist, and every one reads as "no hits".
  assert.equal(saltOf('c0e3cf8ef1e50a3bf717dfdc860bff6c', 30), 19);
  assert.notEqual(Math.abs(javaHashCode('c0e3cf8ef1e50a3bf717dfdc860bff6c')) % 30, 19);
});

test('the salt stays inside the modulus for arbitrary ids', () => {
  // The 28-bit mask clears the sign bit, so a negative hashCode can never
  // produce a negative salt and a malformed key.
  for (let i = 0; i < 2000; i++) {
    const s = saltOf(`seq-${i}-${'x'.repeat(i % 37)}`, 30);
    assert.ok(Number.isInteger(s) && s >= 0 && s < 30, `salt out of range: ${s}`);
  }
});

// ── Learning the modulus from the table ──────────────────────────────────────

test('the modulus is read off the real table\'s region boundaries', () => {
  assert.deepEqual(deriveSalt(REAL_REGIONS), SALT_30);
});

test('a split region does not inflate the modulus',
  // When a region splits, the daughter's start key is a row key from the
  // middle of a bucket — '14:8a3f…'. Counting regions would give 31 here and
  // build wrong keys for every sequence; counting distinct bucket prefixes
  // gives 30, which is what the writer used.
  () => {
    const split = [...REAL_REGIONS, region('14:8a3f0c1d2e3f4a5b6c7d8e9f0a1b2c3d')];
    assert.equal(split.length, 31);
    assert.deepEqual(deriveSalt(split), SALT_30);
  });

test('a single-digit modulus gets a single-digit salt width',
  // The padding comes from modulus - 1, so 9 buckets is '0'..'8', one
  // character. A fixed width of two would look for '04:…' and find nothing.
  () => {
    const regions = [region(''), ...Array.from({ length: 8 }, (_, i) => region(String(i + 1)))];
    assert.deepEqual(deriveSalt(regions), { modulus: 9, width: 1 });
    assert.equal(rowKeyFor('abc', { modulus: 9, width: 1 }).indexOf(':'), 1);
  });

test('a table that is not salted is refused rather than guessed at', () => {
  const regions = [region(''), region('7f'), region('bf')];
  assert.throws(() => deriveSalt(regions), /numeric salt/);
});

// ── Checking it before serving ───────────────────────────────────────────────

test('a derived modulus that finds the real rows passes verification', () => {
  assert.doesNotThrow(() => verifySalt(REAL_ROW_KEYS, SALT_30));
});

test('a modulus one too small is caught, not served',
  // The case a merged pair of regions would produce. It is not a small error:
  // h % 29 and h % 30 disagree for most ids, so nearly every lookup would miss
  // and the pod would come up healthy while classifying almost nothing.
  () => {
    assert.throws(() => verifySalt(REAL_ROW_KEYS, { modulus: 29, width: 2 }),
      /is wrong: row .* is stored under/);
  });

test('the failure names both the stored key and the one that would be looked for',
  // The message has to be enough to diagnose it from a log line alone, since
  // the symptom otherwise is just an empty result.
  () => {
    assert.throws(() => verifySalt(['24:94f677d404ce687adf9db5575b25d4d9'],
      { modulus: 7, width: 1 }),
    err => {
      assert.match(err.message, /24:94f677d404ce687adf9db5575b25d4d9/);
      assert.match(err.message, /look for it under 4/);
      return true;
    });
  });

function javaHashCode(s) {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (Math.imul(31, h) + s.charCodeAt(i)) | 0;
  return h;
}
