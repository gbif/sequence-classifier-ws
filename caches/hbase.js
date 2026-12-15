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

// The row key for a sequence — a port of org.gbif.dna.core.hbase.ModulusSalt,
// which is what the Spark job writes with:
//
//     (key.hashCode() & 0xfffffff) % modulus
//
// The mask is 28 bits, NOT 32, and it is not the same as Math.abs: it discards
// the top four bits rather than negating. `abs(hashCode) % modulus` agrees
// with it only by chance and would produce wrong keys for most ids — which
// would read as "no hits" rather than as an error.
//
// The salt is left-padded to the width of `modulus - 1`, so modulus 30 gives
// 00..29 and a two-character prefix.
const saltOf = key => (javaHashCode(key) & 0xfffffff) % config.saltModulus;

const SALT_WIDTH = Math.max(1, String(config.saltModulus - 1).length);

const rowKeyFor = id => `${String(saltOf(id)).padStart(SALT_WIDTH, '0')}:${id}`;

const where = `hbase ${config.host}:${config.port}/${config.tableName}`;
const MIN_RECONNECT_MS = 500;
const MAX_RECONNECT_MS = 30_000;

let connection = null;
let client = null;          // set only while connected, so calls fail fast during an outage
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
    pending.getTableNames((err, tables) => {
      if (err) return markUnavailable(`getTableNames failed: ${err.message || err}`);
      if (!tables.some(t => t.toString() === config.tableName)) {
        return markUnavailable(`table ${config.tableName} not found`);
      }
      client = pending;
      markReady();
      if (available !== true) console.log(`Cache connected (${where})`);
      available = true;
    });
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
  const rows = await call('getRowsWithColumns',
    config.tableName, ids.map(rowKeyFor), QUALIFIED, null);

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
  clearTimeout(reconnectTimer);
  connection?.end();
};

connect();
// saltOf and rowKeyFor are exported for the unit tests: they pin the port of
// ModulusSalt against row keys read from the real table, without a connection.
module.exports = { getMany, disconnect, ready, saltOf, rowKeyFor };
