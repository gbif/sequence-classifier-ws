import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assignTaxonomyToOccurrence } from '../assignTaxonomyToOccurrence.mjs';

// Minimal match factory — all fields compileClassification reads.
const match = (overrides) => ({
  identity:       100,
  qcovs:          100,
  scientificName: 'Agaricus bisporus',
  taxonRank:      'species',
  dataset:        'unite',
  targetGene:     'ITS_region',
  kingdom:        'Fungi',
  phylum:         '',
  class:          '',
  order:          '',
  family:         'Agaricaceae',
  genus:          'Agaricus',
  species:        'Agaricus bisporus',
  ...overrides,
});

// Minimal occurrence factory.
const occurrence = (seqs, extra = {}) => ({
  gbifID: 'test-occ-1',
  nucleotideSequence: seqs,
  ...extra,
});

// Mock lookupMatches: returns a pre-built matchMap regardless of the ids asked for.
const mockLookup = (matchMap) => async () => matchMap;

// Mock lookupMatches that records which ids were looked up.
const trackingLookup = (matchMap, seen) => async (ids) => { seen.push(...ids); return matchMap; };

// ── Null / empty cases ────────────────────────────────────────────────────────

test('returns null when occurrence has no nucleotideSequence array', async () => {
  const result = await assignTaxonomyToOccurrence({}, mockLookup({}));
  assert.equal(result, null);
});

test('returns null when all sequences are invalid', async () => {
  const occ = occurrence([
    { nucleotideSequenceID: 'seq1', sequence: 'ACGT', invalid: true },
  ]);
  const result = await assignTaxonomyToOccurrence(occ, mockLookup({}));
  assert.equal(result, null);
});

test('returns null when no matches are held for the sequences', async () => {
  const occ = occurrence([{ nucleotideSequenceID: 'seq1', sequence: 'ACGT' }]);
  const result = await assignTaxonomyToOccurrence(occ, mockLookup({ seq1: [] }));
  assert.equal(result, null);
});

// ── Single sequence ───────────────────────────────────────────────────────────

test('single sequence: top match species becomes the classification', async () => {
  const occ = occurrence([{ nucleotideSequenceID: 'seq1', sequence: 'ACGT' }]);
  const result = await assignTaxonomyToOccurrence(occ, mockLookup({
    seq1: [match({ species: 'Agaricus bisporus', identity: 100 })],
  }));
  assert.equal(result.species, 'Agaricus bisporus');
  assert.equal(result.taxonRank, 'species');
});

test('single sequence: classification includes higher taxonomy', async () => {
  const occ = occurrence([{ nucleotideSequenceID: 'seq1', sequence: 'ACGT' }]);
  const result = await assignTaxonomyToOccurrence(occ, mockLookup({
    seq1: [match({ kingdom: 'Fungi', family: 'Agaricaceae', genus: 'Agaricus' })],
  }));
  assert.equal(result.kingdom, 'Fungi');
  assert.equal(result.family, 'Agaricaceae');
  assert.equal(result.genus, 'Agaricus');
});

// ── Multiple sequences ────────────────────────────────────────────────────────

test('multiple sequences: sequence with highest identity wins', async () => {
  const occ = occurrence([
    { nucleotideSequenceID: 'seq1', sequence: 'ACGT' },
    { nucleotideSequenceID: 'seq2', sequence: 'TTTT' },
  ]);
  const result = await assignTaxonomyToOccurrence(occ, mockLookup({
    seq1: [match({ species: 'Low identity species',  identity: 95 })],
    seq2: [match({ species: 'High identity species', identity: 100 })],
  }));
  assert.equal(result.species, 'High identity species');
});

test('multiple sequences: remarks records all matched sequences', async () => {
  const occ = occurrence([
    { nucleotideSequenceID: 'seq1', sequence: 'ACGT' },
    { nucleotideSequenceID: 'seq2', sequence: 'TTTT' },
  ]);
  const result = await assignTaxonomyToOccurrence(occ, mockLookup({
    seq1: [match({ identity: 95, targetGene: 'ITS_region' })],
    seq2: [match({ identity: 100, targetGene: 'rbcL' })],
  }));
  assert.ok(result.remarks.includes('seq1'));
  assert.ok(result.remarks.includes('seq2'));
});

// ── Invalid sequence filtering ────────────────────────────────────────────────

test('invalid sequences are excluded before looking up', async () => {
  const occ = occurrence([
    { nucleotideSequenceID: 'seq1', sequence: 'ACGT', invalid: true },
    { nucleotideSequenceID: 'seq2', sequence: 'TTTT' },
  ]);
  const seen = [];
  await assignTaxonomyToOccurrence(occ, trackingLookup({ seq2: [match({})] }, seen));
  assert.deepEqual(seen, ['seq2']);
});

test('sequences without a usable nucleotideSequenceID are excluded before looking up', async () => {
  const occ = occurrence([
    { sequence: 'ACGT' },                                     // missing
    { nucleotideSequenceID: '', sequence: 'ACGT' },           // empty
    { nucleotideSequenceID: 'has space', sequence: 'ACGT' },  // cannot be a cache key
    { nucleotideSequenceID: 'a>b', sequence: 'ACGT' },        // cannot be a cache key
    { nucleotideSequenceID: 'seq2', sequence: 'TTTT' },
  ]);
  const seen = [];
  await assignTaxonomyToOccurrence(occ, trackingLookup({ seq2: [match({})] }, seen));
  assert.deepEqual(seen, ['seq2']);
});

test('an entry carrying no sequence is excluded before looking up', async () => {
  const occ = occurrence([
    { nucleotideSequenceID: 'seq1' },
    { nucleotideSequenceID: 'seq2', sequence: 'TTTT' },
  ]);
  const seen = [];
  await assignTaxonomyToOccurrence(occ, trackingLookup({ seq2: [match({})] }, seen));
  assert.deepEqual(seen, ['seq2']);
});

// ── Match quality is returned as numbers, not only as prose in remarks ────────

test('identity and qcovs are returned as numbers from the selected match', async () => {
  const occ = occurrence([{ nucleotideSequenceID: 'seq1', sequence: 'ACGT' }]);
  const result = await assignTaxonomyToOccurrence(occ, mockLookup({
    seq1: [match({ identity: 99.4, qcovs: 89.5 })],
  }));
  assert.equal(result.identity, 99.4);
  assert.equal(result.qcovs, 89.5);
  assert.equal(typeof result.identity, 'number');
  assert.equal(typeof result.qcovs, 'number');
});

test('identity and qcovs come from the selected sequence, not another one', async () => {
  const occ = occurrence([
    { nucleotideSequenceID: 'seq1', sequence: 'ACGT' },
    { nucleotideSequenceID: 'seq2', sequence: 'TTTT' },
  ]);
  const result = await assignTaxonomyToOccurrence(occ, mockLookup({
    seq1: [match({ identity: 95,   qcovs: 100 })],
    seq2: [match({ identity: 99.8, qcovs: 72.5 })],
  }));
  assert.equal(result.identity, 99.8);
  assert.equal(result.qcovs, 72.5);
});

test('qcovs is null when the query length was unavailable', async () => {
  const occ = occurrence([{ nucleotideSequenceID: 'seq1', sequence: 'ACGT' }]);
  const result = await assignTaxonomyToOccurrence(occ, mockLookup({
    seq1: [match({ identity: 100, qcovs: -1 })],
  }));
  assert.equal(result.qcovs, null);
  assert.equal(result.identity, 100);
});
