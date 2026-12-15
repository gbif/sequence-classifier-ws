const fs = require('fs');

// Returns the contents of ${name}_FILE if set, otherwise ${name}.
function fromEnv(name, fallback) {
  const filePath = process.env[`${name}_FILE`];
  if (filePath) {
    return fs.readFileSync(filePath, 'utf8').trim();
  }
  if (process.env[name] !== undefined) {
    return process.env[name];
  }
  if (fallback !== undefined) {
    return fallback;
  }
  throw new Error(`Missing required config: ${name} (or ${name}_FILE)`);
}

// Cached results are only valid for the reference database (and vsearch
// parameters) that produced them, so the version is part of every cache key.
// Bump REFERENCE_DB_VERSION whenever the .udb is rebuilt or the vsearch server
// flags change; old entries are then simply never read again.
const CACHE = {
  dataBaseName: fromEnv('DB_NAME', 'vsearch_testing'),
  referenceVersion: fromEnv('REFERENCE_DB_VERSION', 'unversioned'),
};
CACHE.namespace = `${CACHE.dataBaseName}:${CACHE.referenceVersion}`;

// Row keys in the hits table are salted: `<salt>:<nucleotideSequenceID>`. The
// modulus behind that salt is NOT configured here — hbase.js reads it off the
// table's own region boundaries at connect and checks it against real row
// keys before serving. It is a property of the data, so configuring it would
// only create a second place for it to be wrong.
const HBASE = {
  host: fromEnv('HBASE_URL','127.0.0.1'),
  port: Number(fromEnv('HBASE_PORT','9090')),
  tableName: fromEnv('HBASE_TABLE','blast_cache'),
};

const DRAGONFLY = {
  host: fromEnv('DRAGONFLY_URL','127.0.0.1'),
  port: Number(fromEnv('DRAGONFLY_PORT','6379')),
};

module.exports = { CACHE, HBASE, DRAGONFLY };
