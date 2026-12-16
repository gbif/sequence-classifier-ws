import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMatchCache, toMatch } from '../matchCache.mjs';

// In-memory backend with the same contract as caches/*.js.
function memoryCache() {
  const store = new Map();
  return {
    store,
    getMany: async (ns, ids) =>
      ids.map(id => (store.has(`${ns}:${id}`) ? structuredClone(store.get(`${ns}:${id}`)) : null)),
  };
}

// One hit as the batch job writes it: vsearch's own column names, the
// reference header already split out, and ranks the reference does not state
// left ABSENT rather than empty.
const storedHit = ({ ref = 'R1', identity = 100, qcov = 100, mismatches = 0,
  gapOpens = 0, species, ...rest } = {}) => ({
  hitRank: 1,
  target: `${ref}|${ref}|${species}|||||species|||||Fungi;Agaricus|unite_its|its|Eukaryota|Fungi||||||${species}`,
  identity, alnLen: 100, mismatches, gapOpens, qcov, tcov: 80,
  qilo: 1, qihi: 100, tilo: 1, tihi: 100,
  ID: ref, accessionNumber: 'ACC1', scientificName: species, taxonRank: 'species',
  higherClassification: 'Fungi;Agaricus', dataset: 'unite_its', targetGene: 'its',
  domain: 'Eukaryota', kingdom: 'Fungi', species,
  ...rest,
});

// A whole stored row, as caches/hbase.js decodes one.
const storedRow = (hits) => ({
  hits,
  hitCount: hits.length,
  runTs: '2026-12-09T09:59:17.086Z',
  udbVersion: 'gbif_dna_taxonomy_annotation-20261202',
  vsearchVersion: '2.32.0_linux_x86_64',
});

const setup = ({ sequences = {}, cache = memoryCache(), ...overrides } = {}) => {
  for (const [id, hits] of Object.entries(sequences)) {
    cache.store.set(`db:v1:${id}`, Array.isArray(hits) ? storedRow(hits) : hits);
  }
  const mc = createMatchCache({ cache, namespace: 'db:v1', timeoutMs: 100, ...overrides });
  return { mc, cache };
};

test('a cached sequence is decoded into matches, best first', async () => {
  const { mc } = setup({
    sequences: {
      s1: [storedHit({ ref: 'R2', identity: 100, species: 'Agaricus_campestris' }),
        storedHit({ ref: 'R1', identity: 99, species: 'Agaricus_bisporus' })],
    },
  });
  const result = await mc.lookup(['s1']);
  assert.equal(result.s1.length, 2);
  assert.equal(result.s1[0].identity, 100);
  assert.equal(result.s1[0].species, 'Agaricus campestris');
  assert.equal(result.s1[0].qcovs, 100);
});

test('vsearch column names are renamed to the ones pickBestMatch reads',
  // The table follows vsearch's --userfields (qcov, gapOpens); pickBestMatch
  // follows blast6out (qcovs, gapOpenings). Left unrenamed both read as
  // undefined, which disables the coverage window and drops gap openings from
  // the mismatch count — a tie silently wider than it should be, with no
  // error anywhere.
  async () => {
    const m = toMatch(storedHit({ qcov: 93.5, gapOpens: 2, species: 'Agaricus_bisporus' }));
    assert.equal(m.qcovs, 93.5);
    assert.equal(m.gapOpenings, 2);
    // The stored spellings stay too, so a match still names its source columns.
    assert.equal(m.qcov, 93.5);
    assert.equal(m.gapOpens, 2);
  });

test('an underscore is a space in a taxon name and NOT in an identifier',
  // The converters wrote taxon names with underscores because a space would
  // have been ambiguous in a pipe-separated header. Substituting across every
  // field instead — which the node proxy this service replaced did — turns
  // midori2_12s into "midori2 12s" and breaks the dataset join and the
  // gene-priority comparison.
  async () => {
    const m = toMatch(storedHit({
      species: 'Angustibacter_sp001426435',
      scientificName: 'Angustibacter_sp001426435',
      higherClassification: 'Bacteria;Actinomycetota',
      dataset: 'midori2_12s',
      targetGene: 'ssu_rrna_12s_mitochondrial',
      accessionNumber: 'AP_009234',
    }));
    assert.equal(m.species, 'Angustibacter sp001426435');
    assert.equal(m.scientificName, 'Angustibacter sp001426435');
    assert.equal(m.dataset, 'midori2_12s');
    assert.equal(m.targetGene, 'ssu_rrna_12s_mitochondrial');
    assert.equal(m.accessionNumber, 'AP_009234');
  });

test('a rank the reference does not state stays absent rather than becoming empty',
  // MIDORI headers fill family, genus and species and omit the ranks above
  // them. distinct() in pickBestMatch filters on Boolean, so absent and empty
  // behave alike there — but inventing an empty string would put the key on
  // the match object, and anything testing `rank in match` would see a rank
  // the reference never claimed.
  async () => {
    const m = toMatch(storedHit({ species: 'Aus_bus' }));
    assert.equal('phylum' in m, false);
    assert.equal('genus' in m, false);
  });

test('a sequence the cache does not hold is absent from the result', async () => {
  const { mc } = setup({ sequences: { s1: [] } });
  const result = await mc.lookup(['s1', 's2']);
  assert.deepEqual(result, { s1: [] });
  assert.equal('s2' in result, false);
});

test('a sequence stored as empty is a hit with no matches', async () => {
  const { mc } = setup({ sequences: { s1: [] } });
  assert.deepEqual(await mc.lookup(['s1']), { s1: [] });
});

test('a row whose hits are not an array is treated as absent, not as no matches',
  // "Nothing matched" is an answer this service publishes. A damaged or
  // half-written row must not be published as one.
  async () => {
    const { mc } = setup({ sequences: { s1: { hits: null, hitCount: 0 } } });
    assert.equal('s1' in await mc.lookup(['s1']), false);
  });

test('a failing cache fails the lookup instead of answering "no matches"', async () => {
  const cache = { getMany: async () => { throw new Error('backend down'); } };
  const mc = createMatchCache({ cache, namespace: 'db:v1', timeoutMs: 100 });
  await assert.rejects(() => mc.lookup(['s1']), /backend down/);
});

test('a hanging cache times out, and the timeout is distinguishable', async () => {
  const cache = { getMany: () => new Promise(() => {}) };
  const mc = createMatchCache({ cache, namespace: 'db:v1', timeoutMs: 20 });
  await assert.rejects(() => mc.lookup(['s1']), err => {
    assert.equal(err.name, 'TimeoutError');
    return true;
  });
});

test('entries from another namespace (reference DB version) are not read', async () => {
  const cache = memoryCache();
  cache.store.set('db:v2:s1', storedRow([storedHit({ species: 'Aus_bus' })]));
  const mc = createMatchCache({ cache, namespace: 'db:v1', timeoutMs: 100 });
  assert.deepEqual(await mc.lookup(['s1']), {});
});

test('an empty id list does not touch the cache', async () => {
  let called = false;
  const cache = { getMany: async () => { called = true; return []; } };
  const mc = createMatchCache({ cache, namespace: 'db:v1', timeoutMs: 100 });
  assert.deepEqual(await mc.lookup([]), {});
  assert.equal(called, false);
});

test('raw() returns the stored entry with no reshaping',
  // What /sequence/:id serves. Underscores, vsearch column names and the row
  // metadata all survive, so it shows what the batch job wrote rather than
  // what the service made of it.
  async () => {
    const { mc } = setup({ sequences: { s1: [storedHit({ species: 'Agaricus_bisporus' })] } });
    const entry = await mc.raw('s1');
    assert.equal(entry.hits[0].species, 'Agaricus_bisporus');
    assert.equal(entry.hits[0].qcov, 100);
    assert.equal('qcovs' in entry.hits[0], false);
    assert.equal(entry.udbVersion, 'gbif_dna_taxonomy_annotation-20261202');
    assert.equal(entry.hitCount, 1);
  });

test('raw() returns null for a sequence the cache does not hold', async () => {
  const { mc } = setup({});
  assert.equal(await mc.raw('nope'), null);
});

// ── rawMany(): what POST /sequence/entries serves ────────────────────────────

test('rawMany() returns every requested id, in request order, unreshaped', async () => {
  const { mc } = setup({
    sequences: {
      s1: [storedHit({ species: 'Agaricus_bisporus' })],
      s2: [storedHit({ ref: 'R2', species: 'Agaricus_campestris' })],
    },
  });
  const entries = await mc.rawMany(['s2', 's1']);
  assert.deepEqual(Object.keys(entries), ['s2', 's1']);
  assert.equal(entries.s1.hits[0].species, 'Agaricus_bisporus');
  assert.equal(entries.s1.hits[0].qcov, 100);
  assert.equal('qcovs' in entries.s1.hits[0], false);
  assert.equal(entries.s2.udbVersion, 'gbif_dna_taxonomy_annotation-20261202');
});

test('rawMany() keeps "not covered yet" apart from "covered, nothing matched"',
  // The whole reason this endpoint exists. lookup() collapses the two
  // deliberately — both mean "no classification" — but when you are asking why
  // an answer is missing they are different facts, and the single-id route
  // carries the difference as a 404. A mixed list has no status code for it,
  // so null carries it instead. Returning null for both, or omitting the
  // uncovered id, would lose it.
  async () => {
    const { mc } = setup({ sequences: { searched: [] } });
    const entries = await mc.rawMany(['searched', 'uncovered']);
    assert.deepEqual(entries.searched.hits, []);
    assert.equal(entries.searched.hitCount, 0);
    assert.equal(entries.uncovered, null);
  });

test('rawMany() makes one cache round-trip however long the list, and dedups it',
  // The timeout is a single budget for the whole call (see lookup()), so a
  // per-id round-trip would turn a long list into a guaranteed timeout.
  async () => {
    const calls = [];
    const cache = {
      getMany: async (ns, ids) => { calls.push(ids); return ids.map(() => null); },
    };
    const mc = createMatchCache({ cache, namespace: 'db:v1', timeoutMs: 100 });
    await mc.rawMany(['s1', 's2', 's1', 's3']);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0], ['s1', 's2', 's3']);
  });

test('rawMany() still answers an id that was repeated in the request', async () => {
  const { mc } = setup({ sequences: { s1: [storedHit({ species: 'Aus_bus' })] } });
  const entries = await mc.rawMany(['s1', 's1']);
  assert.equal(entries.s1.hitCount, 1);
});

test('rawMany() with an empty id list does not touch the cache', async () => {
  let called = false;
  const cache = { getMany: async () => { called = true; return []; } };
  const mc = createMatchCache({ cache, namespace: 'db:v1', timeoutMs: 100 });
  assert.deepEqual(await mc.rawMany([]), {});
  assert.equal(called, false);
});

test('a failing cache fails rawMany instead of answering "no entry"',
  // Same rule as lookup(): an outage must not be published as an answer. Here
  // it would read as "the batch job has not covered any of these".
  async () => {
    const cache = { getMany: async () => { throw new Error('backend down'); } };
    const mc = createMatchCache({ cache, namespace: 'db:v1', timeoutMs: 100 });
    await assert.rejects(() => mc.rawMany(['s1']), /backend down/);
  });

test('a hanging cache times out rawMany, and the timeout is distinguishable', async () => {
  const cache = { getMany: () => new Promise(() => {}) };
  const mc = createMatchCache({ cache, namespace: 'db:v1', timeoutMs: 20 });
  await assert.rejects(() => mc.rawMany(['s1']), err => {
    assert.equal(err.name, 'TimeoutError');
    return true;
  });
});
