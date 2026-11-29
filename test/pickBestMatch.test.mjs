import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pickBestMatch } from '../pickBestMatch.mjs';

// Minimal match factory — only the fields pickBestMatch uses for ranking.
const match = (identity, qcovs, species = 'Species A') =>
  ({ identity, qcovs, species });

// ── Rule: sort by identity descending ────────────────────────────────────────

test('higher identity ranks first', () => {
  const result = pickBestMatch('id1', [match(97, 100), match(100, 100)]);
  assert.equal(result[0].identity, 100);
  assert.equal(result[1].identity, 97);
});

test('returns empty array when there are no matches', () => {
  assert.deepEqual(pickBestMatch('id1', []), []);
});

test('returns single match unchanged', () => {
  const m = match(95, 80);
  assert.deepEqual(pickBestMatch('id1', [m]), [m]);
});

// ── Rule: qcovs tiebreaker when identity is tied ──────────────────────────────

test('higher qcovs wins when identity is tied', () => {
  const result = pickBestMatch('id1', [
    match(100, 89.3, 'Low coverage species'),
    match(100, 100,  'High coverage species'),
  ]);
  assert.equal(result[0].species, 'High coverage species');
  assert.equal(result[1].species, 'Low coverage species');
});

test('identity takes precedence over qcovs', () => {
  const result = pickBestMatch('id1', [
    match(99, 100, 'High coverage but lower identity'),
    match(100, 50, 'Low coverage but higher identity'),
  ]);
  assert.equal(result[0].species, 'Low coverage but higher identity');
});

// ── topN limit ────────────────────────────────────────────────────────────────

test('returns at most topN matches', () => {
  const matches = [95, 96, 97, 98, 99, 100].map(i => match(i, 100));
  assert.equal(pickBestMatch('id1', matches).length, 5);
});

test('topN can be overridden', () => {
  const matches = [95, 96, 97, 98, 99, 100].map(i => match(i, 100));
  assert.equal(pickBestMatch('id1', matches, {}, 3).length, 3);
});

// ── Rule: demote to the lowest common rank when the top hits tie across species ─
//
// At MiFish 12S length (~143 bp) a query can match 19 flatfish species in 12
// genera at exactly 100% identity. Taking the first of those assigns an
// arbitrary species — measured on the real reference set, that is how North
// Pacific and NW Atlantic fish were assigned to Wadden Sea samples. The honest
// answer is the rank at which the tied hits agree.

// Fuller factory: the rank fields the consensus rule reads.
const ref = ({ identity = 100, qcovs = 100, species, genus, family,
               order = 'Pleuronectiformes', cls = 'Actinopteri',
               phylum = 'Chordata', kingdom = 'Animalia',
               domain = 'Eukaryota', ...rest }) => ({
  identity, qcovs,
  scientificName: species || genus || family,
  taxonRank: species ? 'species' : genus ? 'genus' : 'family',
  dataset: 'mitofish 12s', targetGene: 'SSU_rRNA_12S_mitochondrial',
  domain, kingdom, phylum, class: cls, order, family, genus, species,
  ...rest,
});

// The real Pleuronectidae tie block, abridged to 4 of the 19 species.
const flatfishTie = () => [
  ref({ species: 'Platichthys flesus',             genus: 'Platichthys',   family: 'Pleuronectidae' }),
  ref({ species: 'Pleuronectes quadrituberculatus', genus: 'Pleuronectes',  family: 'Pleuronectidae' }),
  ref({ species: 'Parophrys vetulus',              genus: 'Parophrys',     family: 'Pleuronectidae' }),
  ref({ species: 'Myzopsetta ferruginea',          genus: 'Myzopsetta',    family: 'Pleuronectidae' }),
];

test('a tie spanning several species demotes to their common family', () => {
  const result = pickBestMatch('q1', flatfishTie());
  assert.equal(result[0].taxonRank, 'family');
  assert.equal(result[0].scientificName, 'Pleuronectidae');
  assert.equal(result[0].family, 'Pleuronectidae');
});

test('demotion clears the ranks below the consensus', () => {
  const result = pickBestMatch('q1', flatfishTie());
  assert.equal(result[0].genus, '');
  assert.equal(result[0].species, '');
  // Ranks at or above the consensus survive.
  assert.equal(result[0].order, 'Pleuronectiformes');
  assert.equal(result[0].kingdom, 'Animalia');
});

test('demotes only to genus when the tied species share one genus', () => {
  const result = pickBestMatch('q1', [
    ref({ species: 'Lepidopsetta bilineata',  genus: 'Lepidopsetta', family: 'Pleuronectidae' }),
    ref({ species: 'Lepidopsetta polyxystra', genus: 'Lepidopsetta', family: 'Pleuronectidae' }),
  ]);
  assert.equal(result[0].taxonRank, 'genus');
  assert.equal(result[0].scientificName, 'Lepidopsetta');
  assert.equal(result[0].genus, 'Lepidopsetta');
  assert.equal(result[0].species, '');
});

// This is the trap: MIDORI headers fill family/genus/species but leave
// kingdom/phylum/class/order EMPTY. A rule that treats an absent rank as a
// disagreement stops at domain and demotes everything to Eukaryota.
test('empty intermediate ranks do not collapse the consensus to domain', () => {
  const result = pickBestMatch('q1', [
    ref({ species: 'Platichthys flesus',  genus: 'Platichthys',  family: 'Pleuronectidae',
          kingdom: '', phylum: '', cls: '', order: '' }),
    ref({ species: 'Parophrys vetulus',   genus: 'Parophrys',    family: 'Pleuronectidae',
          kingdom: '', phylum: '', cls: '', order: '' }),
  ]);
  assert.equal(result[0].taxonRank, 'family');
  assert.equal(result[0].scientificName, 'Pleuronectidae');
});

test('a tie within a single species is not demoted', () => {
  const matches = [
    ref({ species: 'Clupea harengus', genus: 'Clupea', family: 'Clupeidae', accessionNumber: 'A1' }),
    ref({ species: 'Clupea harengus', genus: 'Clupea', family: 'Clupeidae', accessionNumber: 'A2' }),
  ];
  const result = pickBestMatch('q1', matches);
  assert.equal(result[0].taxonRank, 'species');
  assert.equal(result[0].species, 'Clupea harengus');
  assert.equal(result.length, 2);
});

test('a hit below the identity window does not drag the consensus down', () => {
  const result = pickBestMatch('q1', [
    ref({ species: 'Clupea harengus', genus: 'Clupea',   family: 'Clupeidae', identity: 100 }),
    ref({ species: 'Sprattus sprattus', genus: 'Sprattus', family: 'Clupeidae', identity: 94 }),
  ]);
  assert.equal(result[0].taxonRank, 'species');
  assert.equal(result[0].species, 'Clupea harengus');
});

test('a hit with much lower coverage is excluded from the tie', () => {
  const result = pickBestMatch('q1', [
    ref({ species: 'Clupea harengus',   genus: 'Clupea',   family: 'Clupeidae', qcovs: 100 }),
    ref({ species: 'Sprattus sprattus', genus: 'Sprattus', family: 'Clupeidae', qcovs: 55 }),
  ]);
  assert.equal(result[0].taxonRank, 'species');
  assert.equal(result[0].species, 'Clupea harengus');
});

test('matches are returned unchanged when the tied hits share no rank at all', () => {
  const matches = [
    { identity: 100, qcovs: 100, species: 'Species A' },
    { identity: 100, qcovs: 100, species: 'Species B' },
  ];
  assert.deepEqual(pickBestMatch('q1', matches), matches);
});

test('the demoted match keeps the best hit\'s identity, coverage and source', () => {
  const result = pickBestMatch('q1', flatfishTie().map((m, i) =>
    ({ ...m, identity: i === 0 ? 100 : 99.8, qcovs: i === 0 ? 89.5 : 88 })));
  assert.equal(result[0].identity, 100);
  assert.equal(result[0].qcovs, 89.5);
  assert.equal(result[0].dataset, 'mitofish 12s');
  assert.equal(result[0].targetGene, 'SSU_rRNA_12S_mitochondrial');
});

test('the demoted match reports how wide the tie was', () => {
  const result = pickBestMatch('q1', flatfishTie());
  assert.equal(result[0].tiedSpeciesCount, 4);
  assert.equal(result[0].tiedGeneraCount, 4);
  assert.equal(result[0].tiedReferenceCount, 4);
  assert.equal(result[0].demotedFrom, 'Platichthys flesus');
});

test('the real hits remain available after the consensus match', () => {
  const result = pickBestMatch('q1', flatfishTie());
  assert.equal(result.length, 5);          // consensus + 4 real hits
  assert.equal(result[1].taxonRank, 'species');
  assert.ok(result.slice(1).every(m => m.family === 'Pleuronectidae'));
});

test('topN still bounds the result when a consensus is prepended', () => {
  assert.equal(pickBestMatch('q1', flatfishTie(), {}, 3).length, 3);
});
