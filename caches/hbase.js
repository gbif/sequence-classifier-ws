const config = require('./config').HBASE;
const thrift = require('thrift'),
  HBase = require('./gen-nodejs/HBase.js');

// Read-only: the batch job writes this table, the service only reads it.
//
// One row per nucleotideSequenceID, one column family 'h', the whole hit list
// in a single cell:
//
//   row key   <bucket>:<nucleotideSequenceID>
//   h:hits    JSON array of hit objects, best first
//   h:hitCount, h:runTs, h:udbVersion, h:vsearchVersion   per-row metadata
//
// See matchCache.mjs for the shape of a hit. The reference-DB version is a
// property of the table and of h:udbVersion, not of a column name, so the
// `namespace` argument in the backend contract is unused here — dragonfly
// still keys on it.
const FAMILY = 'h';
const COLUMNS = ['hits', 'hitCount', 'runTs', 'udbVersion', 'vsearchVersion'];
const QUALIFIED = COLUMNS.map(c => `${FAMILY}:${c}`);

// Java's String.hashCode, which the writer's salt is built on. Specified as
// s[0]*31^(n-1) + … + s[n-1] over UTF-16 code units, wrapping at 32 bits:
// Math.imul does the multiply without losing precision past 2^53, and `| 0`
// keeps the running value a signed 32-bit int as it is in Java.
const javaHashCode = s => {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (Math.imul(31, h) + s.charCodeAt(i)) | 0;
  return h;
};

// The salt of a sequence — a port of org.gbif.dna.core.hbase.ModulusSalt,
// which is what the Spark job writes with:
//
//     (key.hashCode() & 0xfffffff) % modulus
//
// The mask is 28 bits, NOT 32, and it is not the same as Math.abs: it discards
// the top four bits rather than negating. `abs(hashCode) % modulus` agrees
// with it only by chance and would produce wrong keys for most ids — which
// would read as "no hits" rather than as an error.
const saltOf = (key, modulus) => (javaHashCode(key) & 0xfffffff) % modulus;

// The salt is left-padded to the width of `modulus - 1`, so modulus 30 gives
// 00..29 and a two-character prefix.
const widthFor = modulus => Math.max(1, String(modulus - 1).length);

const rowKeyFor = (id, salt) =>
  `${String(saltOf(id, salt.modulus)).padStart(salt.width, '0')}:${id}`;

const saltFrom = rowKey => {
  const i = rowKey.indexOf(':');
  return i <= 0 ? null : rowKey.slice(0, i);
};

/**
 * The modulus the table was salted with, read off its region boundaries.
 *
 * A table using ModulusSalt is pre-split on the salt, so its regions start at
 * `01`, `02` … `modulus - 1`, with the first region's start key empty (it
 * holds bucket 0). The DISTINCT PREFIXES are counted rather than the regions:
 * when a region splits, the daughter's start key is a row key from the middle
 * of a bucket — `14:8a3f…` — so the region count grows while the set of
 * buckets does not.
 *
 * This is still a proxy for what the writer used, not the thing itself. Merge
 * two neighbouring regions and a prefix disappears from the boundaries, and
 * the modulus derived here comes out one too small. verifySalt() below is what
 * covers that: it checks the derived value against row keys that exist, rather
 * than against boundaries that may have moved.
 */
function deriveSalt(regions) {
  const buckets = new Set();
  for (const r of regions) {
    const start = r.startKey?.toString() ?? '';
    if (start === '') { buckets.add('0'); continue; }  // first region: bucket 0

    // A pre-split boundary is the bare salt — '01' — because that is what
    // ModulusSalt.getTableRegions() emits. A boundary created later by a split
    // is a whole row key, '14:8a3f…', since HBase splits at a row that exists.
    // Both start with the bucket, so take everything before a ':' if there is
    // one and the whole string if there is not.
    const colon = start.indexOf(':');
    const prefix = colon === -1 ? start : start.slice(0, colon);
    if (!/^\d+$/.test(prefix)) {
      throw new Error(`region start key ${JSON.stringify(start)} does not begin with a `
        + 'numeric salt — is this table salted with ModulusSalt?');
    }
    buckets.add(String(Number(prefix)));
  }
  const modulus = buckets.size;
  if (modulus < 1) throw new Error('table reports no regions');
  return { modulus, width: widthFor(modulus) };
}

/**
 * Prove the derived salt actually finds rows, before anything depends on it.
 *
 * Checks the one property the service needs — that saltOf() reproduces the
 * salt a real row is stored under. That is a direct test of the function used
 * to build every lookup key, where the region boundaries are only evidence
 * about it, so it survives both splits and merges.
 *
 * Worth being loud about: a modulus that is wrong by one is not a small error.
 * `h % 29` and `h % 30` disagree for most ids, so nearly every lookup would
 * miss, and a miss is how this service says "the batch job has not covered
 * that sequence yet". Without this check the pod would come up healthy and
 * classify almost nothing.
 */
function verifySalt(sampleKeys, salt) {
  for (const key of sampleKeys) {
    const observed = saltFrom(key);
    const id = key.slice(key.indexOf(':') + 1);
    const computed = String(saltOf(id, salt.modulus)).padStart(salt.width, '0');
    if (computed !== observed) {
      throw new Error(`salt modulus ${salt.modulus} is wrong: row ${key} is stored under `
        + `${observed}, but this service would look for it under ${computed}`);
    }
  }
}

const where = `hbase ${config.host}:${config.port}/${config.tableName}`;
const MIN_RECONNECT_MS = 500;
const MAX_RECONNECT_MS = 30_000;

let connection = null;
let client = null;          // set only while connected, so calls fail fast during an outage
let salt = null;            // { modulus, width }, read off the table at connect
let reconnectDelay = MIN_RECONNECT_MS;
let reconnectTimer = null;
let shuttingDown = false;
let available = null;       // log transitions, not every failed attempt
let markReady;
// Resolves once the table is confirmed for the first time. Calls made before
// that fail, so callers wait on this first.
const ready = new Promise(resolve => { markReady = resolve; });

const markUnavailable = reason => {
  if (available !== false) console.error(`Cache unavailable (${where}): ${reason}`);
  available = false;
};

const scheduleReconnect = () => {
  if (shuttingDown || reconnectTimer) return;
  reconnectTimer = setTimeout(connect, reconnectDelay);
  reconnectDelay = Math.min(reconnectDelay * 2, MAX_RECONNECT_MS);
};

function connect() {
  reconnectTimer = null;
  const conn = thrift.createConnection(config.host, config.port, {
    transport: thrift.TBufferedTransport,
    protocol: thrift.TBinaryProtocol,
    connect_timeout: 5000,
  });
  const pending = thrift.createClient(HBase, conn);
  connection = conn;

  conn.on('connect', () => {
    reconnectDelay = MIN_RECONNECT_MS;
    // The salt is a property of the table, so it is read from the table rather
    // than configured: one value fewer to keep in step with the Spark job that
    // writes it, and no way for the two to drift apart unnoticed.
    handshake(pending).then(derived => {
      salt = derived;
      client = pending;
      markReady();
      if (available !== true) {
        console.log(`Cache connected (${where}, salt modulus ${salt.modulus})`);
      }
      available = true;
    }, err => markUnavailable(err.message || String(err)));
  });
  // Without a listener, thrift re-emits socket errors as an unhandled 'error'
  // event, which Node turns into an uncaught exception that kills the process.
  conn.on('error', err => markUnavailable(err.message));
  conn.on('close', () => {
    if (connection === conn) client = null;
    markUnavailable('connection closed');
    scheduleReconnect();
  });
}

const call = (method, ...args) => new Promise((resolve, reject) => {
  if (!client) return reject(new Error('HBase not connected'));
  client[method](...args, (err, data) => (err ? reject(err) : resolve(data)));
});

// As `call`, but against a client that is not serving yet — the handshake runs
// before `client` is set, so that a half-checked connection is never used.
const callOn = (c, method, ...args) => new Promise((resolve, reject) => {
  c[method](...args, (err, data) => (err ? reject(err) : resolve(data)));
});

// How many row keys to check the derived modulus against, and how many regions
// to take them from. Spread across the keyspace rather than taken from one
// scan, so the sample covers several buckets: a modulus that is too small
// disagrees with most ids, so a handful of rows settles it, but all of them
// coming from bucket 0 would not.
const VERIFY_SAMPLE_REGIONS = 8;

/** One row key from each of a few regions, for verifySalt(). */
async function sampleRowKeys(c, startKeys) {
  const step = Math.max(1, Math.ceil(startKeys.length / VERIFY_SAMPLE_REGIONS));
  const keys = [];
  for (let i = 0; i < startKeys.length; i += step) {
    // h:hitCount is the smallest cell in the row; the key is what matters.
    const scanner = await callOn(c, 'scannerOpen',
      config.tableName, startKeys[i], [`${FAMILY}:hitCount`], null);
    try {
      const rows = await callOn(c, 'scannerGetList', scanner, 1);
      if (rows.length > 0) keys.push(rows[0].row.toString());
    } finally {
      await callOn(c, 'scannerClose', scanner).catch(() => {});
    }
  }
  return keys;
}

/** Confirm the table exists, then learn and check its salt. */
async function handshake(c) {
  const tables = await callOn(c, 'getTableNames')
    .catch(err => { throw new Error(`getTableNames failed: ${err.message || err}`); });
  if (!tables.some(t => t.toString() === config.tableName)) {
    throw new Error(`table ${config.tableName} not found`);
  }

  const regions = await callOn(c, 'getTableRegions', config.tableName);
  const derived = deriveSalt(regions);

  const keys = await sampleRowKeys(c, regions.map(r => r.startKey?.toString() ?? ''));
  if (keys.length === 0) {
    // Nothing to check against, and nothing to classify either. Serving is
    // pointless but not wrong, so this is a warning rather than a failure.
    console.warn(`Cache (${where}): table is empty, salt modulus ${derived.modulus} unverified`);
    return derived;
  }
  verifySalt(keys, derived);
  return derived;
}

const cell = (row, name) => row.columns?.[`${FAMILY}:${name}`]?.value?.toString();

// One stored row, or null when the sequence is not in the table.
//
// `hits` is the only field the classification depends on; a row whose hits
// cell is missing or unparseable is reported as absent rather than as an empty
// hit list, because "no hits" is an answer this service publishes and a
// damaged row must not be published as one.
const decodeRow = row => {
  const hits = cell(row, 'hits');
  if (hits === undefined) return null;
  let parsed;
  try { parsed = JSON.parse(hits); } catch { return null; }
  if (!Array.isArray(parsed)) return null;
  const count = Number(cell(row, 'hitCount'));
  return {
    hits: parsed,
    hitCount: Number.isFinite(count) ? count : parsed.length,
    runTs: cell(row, 'runTs') ?? null,
    udbVersion: cell(row, 'udbVersion') ?? null,
    vsearchVersion: cell(row, 'vsearchVersion') ?? null,
  };
};

// Resolves to one value per id, null where the row is absent or unreadable.
// `namespace` is unused — see the note on the column layout above.
const getMany = async (namespace, ids) => {
  if (ids.length === 0) return [];
  // Checked before the keys are built: rowKeyFor needs the salt, and the salt is
  // only known once the handshake has run. Without this a call made while the
  // cache is down dies on a null dereference inside the argument list, before
  // `call` can report the connection as the actual problem.
  if (!salt) throw new Error('HBase not connected');
  const rows = await call('getRowsWithColumns',
    config.tableName, ids.map(id => rowKeyFor(id, salt)), QUALIFIED, null);

  // Keyed on the id rather than on request order: HBase omits rows it does not
  // hold, so the reply is shorter than the request whenever anything is
  // missing and positional matching would silently shift every later id onto
  // the wrong hits.
  const byId = new Map();
  for (const row of rows) {
    const key = row.row.toString();
    byId.set(key.slice(key.indexOf(':') + 1), decodeRow(row));
  }
  return ids.map(id => byId.get(id) ?? null);
};

const disconnect = () => {
  shuttingDown = true;
  salt = null;
  clearTimeout(reconnectTimer);
  connection?.end();
};

// The connection is also what learns the salt, so nothing can build a row key
// before the table has been asked about it.
connect();

// saltOf, rowKeyFor, deriveSalt and verifySalt are pure and exported for the
// unit tests, which pin the port of ModulusSalt against row keys and region
// boundaries read from the real table, with no connection.
module.exports = { getMany, disconnect, ready, saltOf, rowKeyFor, deriveSalt, verifySalt };
