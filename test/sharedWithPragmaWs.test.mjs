/**
 * The resolver script and the context are COPIES of pragma-ws's.
 *
 * `resolveOccurrence.test.mjs` proves this service reproduces pragma-ws's
 * output for the committed cases. That proof is only as current as the copies:
 * if pragma-ws's script changes and this one does not, those tests keep passing
 * against a stale expectation and the two services quietly diverge again.
 *
 * So this file compares the copies themselves, byte for byte, against a sibling
 * pragma-ws checkout — and skips when there is none, so `npm test` still runs
 * on a machine that only has this repo. Point PRAGMA_WS at a checkout
 * elsewhere.
 *
 * It is a weaker guard than a shared package would be. It is here because the
 * alternative on offer is no guard at all: nothing else in either repo notices
 * that two files which must be identical no longer are.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.join(HERE, '..');
const PRAGMA_WS = process.env.PRAGMA_WS || path.join(REPO, '..', 'pragma-ws');

/** Each pair is [ours, theirs], relative to the respective repo roots. */
const SHARED = [
  ['sequence-resolver.js', 'src/main/resources/static/examples/dna-identification.js'],
  ['context/constants.yaml', 'context/constants.yaml'],
  ['context/datasets.yaml', 'context/datasets.yaml'],
  ['context/context.json', 'src/main/resources/static/examples/dna/context.json'],
];

// `false`, not `null`: node:test skips on `skip !== undefined` rather than on a
// truthy value, so returning null here would silently disable every check.
const noCheckout = existsSync(PRAGMA_WS)
  ? false
  : `no pragma-ws checkout at ${PRAGMA_WS} (set PRAGMA_WS to point at one)`;

for (const [ours, theirs] of SHARED) {
  test(`${ours} is byte-identical to pragma-ws's`, { skip: noCheckout }, () => {
    const mine = path.join(REPO, ours);
    const other = path.join(PRAGMA_WS, theirs);
    assert.ok(existsSync(other), `pragma-ws has no ${theirs} — has it moved?`);
    assert.equal(
      readFileSync(mine, 'utf8'),
      readFileSync(other, 'utf8'),
      `${ours} has drifted from ${theirs}. Copy pragma-ws's over this one; it owns the file.`
    );
  });
}

test('the skip is a skip and not a silent pass', { skip: noCheckout }, () => {
  // If PRAGMA_WS stops existing the tests above vanish rather than fail, which
  // is the deliberate trade. This asserts the list is not empty, so a
  // refactor that empties it cannot look like a clean run.
  assert.ok(SHARED.length >= 4);
});
