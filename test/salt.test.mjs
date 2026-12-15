import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'module';

// caches/hbase.js opens a connection on require, so the modulus has to be set
// before it loads. The connection is never used here — only the two pure
// functions are — and disconnect() at the end stops it retrying.
process.env.HBASE_SALT_MODULUS ??= '30';
const _require = createRequire(import.meta.url);
const hbase = _require('../caches/hbase.js');
const { saltOf, rowKeyFor } = hbase;
test.after(() => hbase.disconnect());

// Row keys read out of prod_dna_vsearch_hits with a scanner, before any
// hypothesis about the salt existed. They are the only check that the port of
// org.gbif.dna.core.hbase.ModulusSalt is faithful: the service builds keys
// from this function, and a key that is wrong returns no row rather than an
// error — indistinguishable from a sequence the batch job has not covered.
const REAL_ROW_KEYS = [
  '24:94f677d404ce687adf9db5575b25d4d9',
  '19:c0e3cf8ef1e50a3bf717dfdc860bff6c',
  '00:000035b8766cbb4ba0efa9dafc046192',
  '00:000052391274543c8d68268923ef3b3c',
  '00:00005b4dfb78d2c98f59b008d7bc0534',
  '00:00005d4e8ee2452c1f0dc32ce50a6199',
];

test('every row key observed in the real table is reproduced exactly', () => {
  for (const key of REAL_ROW_KEYS) {
    const id = key.slice(key.indexOf(':') + 1);
    assert.equal(rowKeyFor(id), key);
  }
});

test('the salt masks 28 bits rather than taking an absolute value', () => {
  // 94f677… hashes to -794397564. Math.abs(h) % 30 is 24 here too, so this id
  // alone cannot tell the two apart; c0e3cf… can. abs(1148421563) % 30 is 23,
  // the mask gives 19, and the table says 19. Getting this wrong would send
  // most lookups to a row that does not exist, and every one of them would
  // read as "no hits" rather than as an error.
  assert.equal(saltOf('c0e3cf8ef1e50a3bf717dfdc860bff6c'), 19);
  assert.notEqual(Math.abs(javaHashCode('c0e3cf8ef1e50a3bf717dfdc860bff6c')) % 30, 19);
});

test('the salt is left-padded to the width of modulus - 1', () => {
  // Modulus 30 produces 0..29, so two characters — '00:', never '0:'. A
  // mis-padded prefix sorts into a different region and finds nothing.
  for (const key of REAL_ROW_KEYS) {
    assert.match(key, /^\d{2}:/);
    assert.equal(rowKeyFor(key.slice(3)).indexOf(':'), 2);
  }
});

test('the salt stays inside the modulus for arbitrary ids', () => {
  // The 28-bit mask clears the sign bit, so the modulus of a negative
  // hashCode can never come back negative and point at a malformed key.
  for (let i = 0; i < 2000; i++) {
    const s = saltOf(`seq-${i}-${'x'.repeat(i % 37)}`);
    assert.ok(Number.isInteger(s) && s >= 0 && s < 30, `salt out of range: ${s}`);
  }
});

function javaHashCode(s) {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (Math.imul(31, h) + s.charCodeAt(i)) | 0;
  return h;
}
