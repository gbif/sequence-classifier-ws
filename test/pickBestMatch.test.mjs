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

// ── No cap: every match is returned ───────────────────────────────────────────
//
// pickBestMatch used to slice its result to 5. That cap sized node-server's HTTP
// response; it said nothing about selection. The matches reaching this selector
// are already bounded twice — by vsearch's --maxhits, and by the batch job
// storing only hits within 4 identity points of each sequence's best — so a
// third, arbitrary cap only discarded evidence that assignTaxonomyToOccurrence
// and the attribution are built from.

test('every match is returned, not a capped page', () => {
  const matches = [95, 96, 97, 98, 99, 100].map(i => match(i, 100));
  assert.equal(pickBestMatch('id1', matches).length, 6);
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

test('prepending a consensus does not push a real hit off the end', () => {
  // The cap made room for the synthesized match by dropping the last real one,
  // so a tie of N references came back as N matches rather than N + 1 — and the
  // hit that fell off was a member of the very tie being reported.
  const tie = flatfishTie();
  const result = pickBestMatch('q1', tie);
  assert.equal(result.length, tie.length + 1);
  assert.equal(result[0].taxonRank, 'family');
  assert.ok(result.slice(1).every(m => m.taxonRank === 'species'));
});

// ── Rule: the tie window is a mismatch count, not a percentage ────────────────
//
// A percentage window cannot be right at two lengths at once: 0.5 points is one
// mismatch at 195 bp, two at 390 bp and a third of a mismatch at 80 bp. Measured
// on the 263 real Wadden Sea herring ASVs, 23 of the 34 demotions were rivals
// that differed from the query by exactly ONE more mismatch than the best hit —
// a discriminating position, thrown away because 1/195 bp = 0.51 points lands
// inside a 0.5 window. Counting differences directly keeps those species calls
// and demotes only the genuine equal-mismatch ties (11 of the 34).

const hit = ({ mismatches, gapOpenings = 0, species, genus, family = 'Clupeidae',
               identity = 100, qcovs = 100 }) =>
  ref({ identity, qcovs, species, genus, family, order: 'Clupeiformes',
        mismatches, gapOpenings });

test('a rival one mismatch further from the query does not join the tie', () => {
  const result = pickBestMatch('q1', [
    hit({ species: 'Clupea harengus', genus: 'Clupea',   identity: 98.8, mismatches: 2 }),
    hit({ species: 'Clupea pallasii', genus: 'Clupea',   identity: 98.3, mismatches: 3 }),
  ]);
  assert.equal(result[0].taxonRank, 'species');
  assert.equal(result[0].species, 'Clupea harengus');
});

test('a rival with the same mismatch count still demotes the call', () => {
  const result = pickBestMatch('q1', [
    hit({ species: 'Clupea harengus', genus: 'Clupea', identity: 99.3, mismatches: 1 }),
    hit({ species: 'Clupea pallasii', genus: 'Clupea', identity: 99.3, mismatches: 1 }),
  ]);
  assert.equal(result[0].taxonRank, 'genus');
  assert.equal(result[0].scientificName, 'Clupea');
  assert.equal(result[0].species, '');
});

test('an exact zero-mismatch tie across genera still demotes to family', () => {
  const result = pickBestMatch('q1', [
    hit({ species: 'Clupea harengus',   genus: 'Clupea',   mismatches: 0 }),
    hit({ species: 'Sprattus sprattus', genus: 'Sprattus', mismatches: 0 }),
  ]);
  assert.equal(result[0].taxonRank, 'family');
  assert.equal(result[0].scientificName, 'Clupeidae');
});

test('gap openings count as differences alongside mismatches', () => {
  const result = pickBestMatch('q1', [
    hit({ species: 'Clupea harengus', genus: 'Clupea', identity: 99.3, mismatches: 1, gapOpenings: 0 }),
    hit({ species: 'Clupea pallasii', genus: 'Clupea', identity: 99.3, mismatches: 1, gapOpenings: 1 }),
  ]);
  assert.equal(result[0].taxonRank, 'species');
  assert.equal(result[0].species, 'Clupea harengus');
});

// Back-compatibility: the cache and the unit fixtures hold matches without
// blast6out mismatch columns. Those must still be compared on identity, or
// every such tie would silently resolve to the first hit — the exact bug the
// consensus rule exists to prevent.
test('matches without mismatch counts fall back to the identity window', () => {
  const result = pickBestMatch('q1', [
    ref({ species: 'Clupea harengus',   genus: 'Clupea',   family: 'Clupeidae' }),
    ref({ species: 'Sprattus sprattus', genus: 'Sprattus', family: 'Clupeidae' }),
  ]);
  assert.equal(result[0].taxonRank, 'family');
  assert.equal(result[0].scientificName, 'Clupeidae');
});

test('a partial mismatch count on one hit does not disable the identity window', () => {
  const result = pickBestMatch('q1', [
    hit({ species: 'Clupea harengus', genus: 'Clupea', identity: 100, mismatches: 0 }),
    ref({ species: 'Sprattus sprattus', genus: 'Sprattus', family: 'Clupeidae', identity: 94 }),
  ]);
  assert.equal(result[0].taxonRank, 'species');
  assert.equal(result[0].species, 'Clupea harengus');
});

// The mismatch window may only ever NARROW a tie. Verified against the real
// herring hit sets: 0 cases out of 500 resolved shallower than the old rule.
test('the mismatch window never widens a tie past the identity window', () => {
  const result = pickBestMatch('q1', [
    hit({ species: 'Clupea harengus',   genus: 'Clupea',   identity: 100, mismatches: 5 }),
    // Same difference count, but a far worse identity — a much shorter alignment.
    hit({ species: 'Sprattus sprattus', genus: 'Sprattus', identity: 90,  mismatches: 5 }),
  ]);
  assert.equal(result[0].taxonRank, 'species');
  assert.equal(result[0].species, 'Clupea harengus');
});

test('an unusable coverage figure does not disable the mismatch window', () => {
  const result = pickBestMatch('q1', [
    hit({ species: 'Clupea harengus', genus: 'Clupea', identity: 98.8, mismatches: 2, qcovs: -1 }),
    hit({ species: 'Clupea pallasii', genus: 'Clupea', identity: 98.3, mismatches: 3, qcovs: -1 }),
  ]);
  assert.equal(result[0].taxonRank, 'species');
  assert.equal(result[0].species, 'Clupea harengus');
});

// ── Rule: the consensus carries the ranks the tied references agreed on ───────
//
// Found on real data: a fungal ITS2 sequence matched three references at 100%
// identity and came back as domain Eukaryota. The tie consensus was phylum
// Basidiomycota, but the synthesized match copied its rank fields from the best
// hit — a MIDORI reference, whose headers fill family/genus/species and leave
// kingdom, phylum, class and order empty. So the match asserted taxonRank
// 'phylum' and scientificName 'Basidiomycota' while its own phylum field was
// empty. Everything downstream reads match[rank] and skips ranks the reference
// does not state, so a 100% call collapsed to Eukaryota.

const fungalTie = () => [
  // MIDORI-shaped: no kingdom, no phylum, no class, no order.
  { identity: 100, qcovs: 100, dataset: 'midori2_16s', targetGene: 'its2',
    scientificName: 'Curvibasidium cygneicollum', taxonRank: 'species',
    domain: 'Eukaryota', kingdom: '', phylum: '', class: '', order: '',
    family: 'Cystofilobasidiaceae', genus: 'Curvibasidium',
    species: 'Curvibasidium cygneicollum' },
  // UNITE/RefSeq-shaped: full lineage, disagreeing from class down, which is
  // what stops the consensus at phylum.
  { identity: 100, qcovs: 100, dataset: 'unite_its', targetGene: 'its2',
    scientificName: 'Apiotrichum futronense', taxonRank: 'species',
    domain: 'Eukaryota', kingdom: 'Fungi', phylum: 'Basidiomycota',
    class: 'Tremellomycetes', order: 'Tremellales',
    family: 'Trimorphomycetaceae', genus: 'Apiotrichum',
    species: 'Apiotrichum futronense' },
  { identity: 100, qcovs: 100, dataset: 'refseq_its', targetGene: 'its2',
    scientificName: 'Curvibasidium cygneicollum', taxonRank: 'species',
    domain: 'Eukaryota', kingdom: 'Fungi', phylum: 'Basidiomycota',
    class: 'Cystofilobasidiomycetes', order: 'Cystofilobasidiales',
    family: 'Mrakiaceae', genus: 'Curvibasidium',
    species: 'Curvibasidium cygneicollum' },
];

test('a tie consensus carries the ranks the tied references agreed on', () => {
  const [consensus] = pickBestMatch('q1', fungalTie());
  // The two genera differ, so stopping at phylum is correct.
  assert.equal(consensus.taxonRank, 'phylum');
  assert.equal(consensus.scientificName, 'Basidiomycota');
  // The agreed ranks must be stated, not inherited empty from the best hit.
  assert.equal(consensus.phylum, 'Basidiomycota', 'the consensus rank field is empty');
  assert.equal(consensus.kingdom, 'Fungi', 'the agreed kingdom was dropped');
});

test('agreement is not invented for a rank the tied references left empty', () => {
  // class and order are empty in one reference and populated in the others, so
  // there is no agreed value — they must stay empty rather than take the only
  // non-empty one. Only ranks every tied reference states are carried.
  const [consensus] = pickBestMatch('q1', fungalTie());
  assert.equal(consensus.class, '');
  assert.equal(consensus.order, '');
});
