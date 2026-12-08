import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMatchCache, STAT_FIELDS } from '../matchCache.mjs';

// In-memory backend with the same contract as caches/*.js.
function memoryCache() {
  const store = new Map();
  return {
    store,
    getMany: async (ns, ids) => ids.map(id => (store.has(`${ns}:${id}`) ? structuredClone(store.get(`${ns}:${id}`)) : null)),
  };
}

const header = (ref, species) =>
  [ref, 'ACC1', species, '', '', '', '', '', 'species', '', '', '', '', 'unite', 'ITS',
   'Eukaryota', 'Fungi', '', '', '', '', '', species].join('|');

// A stored hit: [refId, ...STAT_FIELDS in order] — the format the batch job writes.
const storedHit = (ref, identity, qcovs = 100) => {
  const stats = {
    identity, alignmentLength: 100, mismatches: 0, gapOpenings: 0,
    qstart: 1, qend: 100, sstart: 1, send: 100, evalue: 1e-50, bitScore: 180, qcovs,
  };
  return [ref, ...STAT_FIELDS.map(f => stats[f])];
};

// Fills a backend the way the batch job would: sequence entries under the
// namespace, reference headers under `${namespace}:ref`.
const setup = ({ sequences = {}, refs = {}, cache = memoryCache(), ...overrides } = {}) => {
  for (const [id, hits] of Object.entries(sequences)) cache.store.set(`db:v1:${id}`, hits);
  for (const [ref, species] of Object.entries(refs)) cache.store.set(`db:v1:ref:${ref}`, header(ref, species));
  const mc = createMatchCache({
    cache, namespace: 'db:v1', timeoutMs: 100, refCacheSize: 100, ...overrides,
  });
  return { mc, cache };
};

test('a cached sequence is decoded into matches, best first', async () => {
  const { mc } = setup({
    sequences: { s1: [storedHit('R2', 100), storedHit('R1', 99)] },
    refs: { R1: 'Agaricus_bisporus', R2: 'Agaricus_campestris' },
  });
  const result = await mc.lookup(['s1']);
  assert.equal(result.s1.length, 2);
  assert.equal(result.s1[0].identity, 100);
  assert.equal(result.s1[0].species, 'Agaricus campestris');
  assert.equal(result.s1[0].qcovs, 100);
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

test('one reference header serves every hit on it, and is fetched once', async () => {
  const cache = memoryCache();
  const refLookups = [];
  const getMany = cache.getMany;
  cache.getMany = async (ns, ids) => { if (ns.endsWith(':ref')) refLookups.push(ids); return getMany(ns, ids); };
  const { mc } = setup({
    cache,
    sequences: { s1: [storedHit('R1', 99)], s2: [storedHit('R1', 98)] },
    refs: { R1: 'Agaricus_bisporus' },
  });
  await mc.lookup(['s1', 's2']);
  await mc.lookup(['s1']);
  assert.deepEqual(refLookups, [['R1']]);   // in-process LRU answers the rest
});

test('a sequence whose reference header is missing is reported as absent', async () => {
  const { mc } = setup({ sequences: { s1: [storedHit('R1', 99)] } });   // no refs
  assert.deepEqual(await mc.lookup(['s1']), {});
});

test('a failing cache fails the lookup instead of answering "no matches"', async () => {
  const cache = { store: new Map(), getMany: async () => { throw new Error('down'); } };
  const { mc } = setup({ cache });
  await assert.rejects(mc.lookup(['s1']), /down/);
});

test('a hanging cache times out, and the timeout is distinguishable', async () => {
  const cache = { store: new Map(), getMany: () => new Promise(() => {}) };
  const { mc } = setup({ cache, timeoutMs: 20 });
  await assert.rejects(mc.lookup(['s1']), err => {
    assert.equal(err.name, 'TimeoutError');
    return true;
  });
});

test('entries from another namespace (reference DB version) are not read', async () => {
  const { cache } = setup({
    sequences: { s1: [storedHit('R1', 99)] },
    refs: { R1: 'Agaricus_bisporus' },
  });
  const v2 = createMatchCache({ cache, namespace: 'db:v2', timeoutMs: 100, refCacheSize: 100 });
  assert.deepEqual(await v2.lookup(['s1']), {});
});

test('an empty id list does not touch the cache', async () => {
  const cache = { store: new Map(), getMany: async () => { throw new Error('should not be called'); } };
  const { mc } = setup({ cache });
  assert.deepEqual(await mc.lookup([]), {});
});
