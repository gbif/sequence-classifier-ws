/**
 * Tests for resolveOccurrence.mjs — this service running the shared resolver.
 *
 * The point of this file is the first group: the same occurrence through this
 * service and through pragma-ws must produce the same object, field for field.
 * `test-data/resolver-fixtures/cases.json` carries pragma's own fixtures
 * together with the output the shared script produced for them, captured by
 * running it under pragma's harness. If this service's output ever differs,
 * either the adaptation here is wrong or the two have drifted — and either way
 * the two services no longer agree on what a classification is.
 *
 * Committed rather than derived from a sibling checkout so `npm test` proves it
 * with nothing else installed. Drift of the script and context themselves is
 * caught separately, by sharedWithPragmaWs.test.mjs.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  hitRowsFor, isUsableSequenceId, resolveOccurrence, sequenceIdsFor, usableSequences,
} from '../resolveOccurrence.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CASES = JSON.parse(readFileSync(
  path.join(HERE, '..', 'test-data', 'resolver-fixtures', 'cases.json'), 'utf8'));

/**
 * The cache's view of a fixture's hits: keyed by sequence, the key not repeated
 * inside each row. That is exactly what matchCache.lookup() returns, and
 * rebuilding the rows from it is the only adaptation this service makes.
 */
const asCacheResult = (hits) => {
  const byId = {};
  for (const hit of hits) {
    if (hit.target == null) continue;          // "searched, no match" row
    const { nucleotideSequenceID, ...rest } = hit;
    (byId[nucleotideSequenceID] ||= []).push(rest);
  }
  return byId;
};

// ── The guarantee: identical output to pragma-ws ─────────────────────────────

/**
 * The script runs in its own vm realm, so the objects it returns are instances
 * of that realm's Object and Array — `deepStrictEqual` compares prototypes and
 * would fail on every case however identical the values. Comparing the
 * serialised form is not a workaround for that: it is the stricter test, and it
 * is what the HTTP layer actually emits, key order included.
 */
const asServed = (value) => JSON.parse(JSON.stringify(value));

for (const { name, occurrence, hits, expected } of CASES) {
  test(`${name}: output is identical to pragma-ws's, field for field`, () => {
    const occ = structuredClone(occurrence);
    const result = resolveOccurrence(occ, asCacheResult(hits));
    assert.deepEqual(asServed(result), expected);
  });
}

test('the comparison is against real output, not an empty object', () => {
  // A deepEqual against an accidentally-empty expectation passes forever. This
  // asserts the fixtures carry what they claim to: four real classifications
  // with evidence, and one deliberate null.
  assert.equal(CASES.length, 5);
  const withClassification = CASES.filter((c) => c.expected.classification !== null);
  assert.equal(withClassification.length, 4);
  for (const c of withClassification) {
    assert.ok(c.expected.classification.scientificName, `${c.name} names nothing`);
    assert.ok(c.expected.classification.basedOn.length > 0, `${c.name} cites nothing`);
  }
});

test('the key order of the classification matches too', () => {
  // deepEqual ignores key order; JSON.stringify does not, and the response is
  // JSON. Two services whose fields are the same but ordered differently are
  // still a diff for anyone comparing payloads.
  for (const { name, occurrence, hits, expected } of CASES) {
    const result = resolveOccurrence(structuredClone(occurrence), asCacheResult(hits));
    assert.equal(JSON.stringify(result), JSON.stringify(expected), `${name} serialises differently`);
  }
  // Guards the guard: if the fixture were regenerated through a key-sorting
  // step, every ordering bug would pass silently from then on.
  assert.notEqual(
    JSON.stringify(CASES[1].expected.classification),
    JSON.stringify(Object.fromEntries(
      Object.entries(CASES[1].expected.classification).sort(([a], [b]) => a.localeCompare(b)))),
    'the expected classification is in alphabetical key order, so order proves nothing'
  );
});

// ── What the resolver is given ───────────────────────────────────────────────

test('a sequence carrying no sequence string is still classified',
  async () => {
    // The previous implementation required `sequence` to be present and
    // silently dropped any entry without one — even though the string is never
    // read, matches being keyed by id. An id-only occurrence got 204 with no
    // explanation. The resolver's own rule does not ask for it, and this
    // service now applies that rule verbatim.
    const { hits } = CASES.find((c) => c.name === 'clean-species');
    const id = hits.find((h) => h.target != null).nucleotideSequenceID;
    const occ = { gbifID: '1', nucleotideSequence: [{ nucleotideSequenceID: id }] };

    assert.deepEqual(sequenceIdsFor(occ), [id]);
    const { classification } = resolveOccurrence(occ, asCacheResult(hits));
    assert.ok(classification, 'an id-only sequence produced no classification');
  });

test('a sequence flagged invalid is neither looked up nor classified', () => {
  const occ = { gbifID: '1', nucleotideSequence: [
    { nucleotideSequenceID: 'a', invalid: true },
    { nucleotideSequenceID: 'b' },
  ]};
  assert.deepEqual(sequenceIdsFor(occ), ['b']);
  assert.deepEqual(usableSequences(occ).map((e) => e.nucleotideSequenceID), ['b']);
});

test('an id the cache cannot key is not looked up, but is still offered to the script',
  () => {
    // Whitespace and '>' cannot appear in a FASTA header, so such an id has no
    // entry to find. It is not dropped from the occurrence though: the script
    // decides what is usable, and a sequence with no hits is simply one that
    // matched nothing.
    const occ = { gbifID: '1', nucleotideSequence: [
      { nucleotideSequenceID: 'has space' },
      { nucleotideSequenceID: '>caret' },
      { nucleotideSequenceID: 'fine' },
    ]};
    assert.equal(isUsableSequenceId('has space'), false);
    assert.deepEqual(sequenceIdsFor(occ), ['fine']);
    assert.equal(usableSequences(occ).length, 3);
  });

test('ids are deduplicated across a batch', () => {
  const occs = [
    { gbifID: '1', nucleotideSequence: [{ nucleotideSequenceID: 'x' }] },
    { gbifID: '2', nucleotideSequence: [{ nucleotideSequenceID: 'x' }, { nucleotideSequenceID: 'y' }] },
  ];
  assert.deepEqual(sequenceIdsFor(occs), ['x', 'y']);
});

test('a batch stamps each shared row once, not once per occurrence',
  () => {
    // Every occurrence carrying a sequence sees the same match objects from the
    // one batch lookup. Stamping the sequence id per occurrence would copy
    // every row per occurrence; memoising on the lookup result means the rows
    // handed to each occurrence are the identical objects.
    const matchesById = asCacheResult(CASES.find((c) => c.name === 'clean-species').hits);
    const id = Object.keys(matchesById)[0];
    const occ = () => ({ gbifID: '1', nucleotideSequence: [{ nucleotideSequenceID: id }] });
    const first = hitRowsFor(occ(), matchesById);
    const second = hitRowsFor(occ(), matchesById);
    assert.ok(first.length > 0);
    for (let i = 0; i < first.length; i++) {
      assert.equal(first[i], second[i], 'row was copied again for the second occurrence');
    }
  });

// ── The sandbox ──────────────────────────────────────────────────────────────

test('the script cannot mutate the context it is given', () => {
  // The context is loaded once and handed to every request, so a script that
  // wrote to it would change the policy — rank floors, tie windows, gene
  // priority — for every later request in the process.
  //
  // A Pragma script is a bare script and so runs in SLOPPY mode, where a write
  // to a frozen object fails silently instead of throwing. This therefore has
  // to compare values before and after; asserting that an exception is raised
  // would pass for the wrong reason (a typo'd path throws too) and fail to
  // notice a context that was never frozen at all.
  //
  // Run in a child process because resolveOccurrence.mjs resolves RESOLVER_PATH
  // at import time.
  const probe = path.join(HERE, '..', 'test-data', 'resolver-fixtures', 'mutate-context.js');
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', `
    const { resolveOccurrence } = await import(${JSON.stringify(path.join(HERE, '..', 'resolveOccurrence.mjs'))});
    const r = resolveOccurrence({ gbifID: '1', nucleotideSequence: [] }, {});
    process.stdout.write(JSON.stringify(r.diagnostics));
  `], { env: { ...process.env, RESOLVER_PATH: probe }, encoding: 'utf8' });

  const { before, after } = JSON.parse(out);
  assert.equal(before.species, 97, 'the probe did not reach a real floor to try to change');
  assert.equal(after.species, before.species, 'a nested write to the context took effect');
  assert.equal(after.sources, before.sources, 'the context was replaced wholesale');
  assert.equal(after.newGeneAdded, false, 'a new key was added to the context');
});

test('a script that throws does not take the process with it', () => {
  // One occurrence's failure is that occurrence's problem. The batch route
  // catches per occurrence so the rest still classify; this pins that the
  // failure arrives as an ordinary exception rather than as a crashed sandbox.
  const probe = path.join(HERE, '..', 'test-data', 'resolver-fixtures', 'throws.js');
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', `
    const { resolveOccurrence } = await import(${JSON.stringify(path.join(HERE, '..', 'resolveOccurrence.mjs'))});
    try { resolveOccurrence({ gbifID: '1', nucleotideSequence: [] }, {}); process.stdout.write('NO THROW'); }
    catch (e) { process.stdout.write('threw: ' + e.message); }
  `], { env: { ...process.env, RESOLVER_PATH: probe }, encoding: 'utf8' });
  assert.match(out, /^threw: deliberate/);
});

// ── Cases the replaced assignTaxonomyToOccurrence covered ────────────────────

test('an occurrence with no nucleotideSequence array yields no classification', () => {
  const { classification, diagnostics } = resolveOccurrence({ gbifID: '1' }, {});
  assert.equal(classification, null);
  assert.equal(diagnostics.reason, 'NO_USABLE_SEQUENCES');
});

test('an occurrence whose sequences are all invalid yields no classification', () => {
  const occ = { gbifID: '1', nucleotideSequence: [
    { nucleotideSequenceID: 'a', invalid: true },
    { nucleotideSequenceID: 'b', invalid: true },
  ]};
  const { classification, diagnostics } = resolveOccurrence(occ, {});
  assert.equal(classification, null);
  assert.equal(diagnostics.reason, 'NO_USABLE_SEQUENCES');
});

test('sequences that were searched and all missed yield no classification', () => {
  // Distinct from the above: the sequences are usable, there are simply no
  // matches held for them. The reason says which kind of nothing it was.
  const occ = { gbifID: '1', nucleotideSequence: [{ nucleotideSequenceID: 'a' }] };
  const { classification, diagnostics } = resolveOccurrence(occ, { a: [] });
  assert.equal(classification, null);
  assert.equal(diagnostics.reason, 'NO_MATCHES');
  assert.equal(diagnostics.sequencesConsidered, 1);
});

test('every rank the reference states is in the output, domain included', () => {
  // Was a hardcoded list here that omitted domain; it is now whatever
  // context.sequence.rankOrder says, read by the shared script.
  const { hits } = CASES.find((c) => c.name === 'clean-species');
  const winner = hits.find((h) => h.target != null && h.domain);
  assert.ok(winner, 'no fixture hit states a domain, so this proves nothing');
  const occ = { gbifID: '1', nucleotideSequence: [
    { nucleotideSequenceID: winner.nucleotideSequenceID }] };
  const { classification } = resolveOccurrence(occ, asCacheResult(hits));
  assert.equal(classification.domain, winner.domain);
  assert.equal(classification[classification.taxonRank], classification.scientificName);
});

test('the classification carries no top-level identity or qcovs', () => {
  // They were removed when basedOn arrived: a single pair of numbers at the
  // root described one hit and left the rest unaccounted for. They are now
  // inside each basedOn entry's hit, as `identity` and `qcov`.
  const { occurrence, hits } = CASES.find((c) => c.name === 'clean-species');
  const { classification } = resolveOccurrence(structuredClone(occurrence), asCacheResult(hits));
  assert.equal('identity' in classification, false);
  assert.equal('qcovs' in classification, false);
  assert.equal(typeof classification.basedOn[0].hit.identity, 'number');
  assert.equal(typeof classification.basedOn[0].hit.qcov, 'number');
});

test('the occurrence is left carrying the classification', () => {
  // The runner contract: of the three arguments only the occurrence is mutable,
  // and pragma-ws's "occurrence after script" view shows what the script wrote.
  const { occurrence, hits, expected } = CASES.find((c) => c.name === 'multigene');
  const occ = structuredClone(occurrence);
  const { classification } = resolveOccurrence(occ, asCacheResult(hits));
  assert.equal(occ.dnaClassification, classification, 'not the same object');
  assert.deepEqual(asServed(occ.dnaClassification), expected.classification);
});
