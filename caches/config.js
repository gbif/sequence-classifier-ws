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

// Row keys in the hits table are salted: `<salt>:<nucleotideSequenceID>`, the
// salt spreading the table over `saltModulus` pre-split regions. The writer is
// org.gbif.dna.core.hbase.ModulusSalt; saltOf() in hbase.js reimplements it.
//
// No default, because a wrong modulus fails silently. It would build a key for
// a row that does not exist, and an absent row is how this service represents
// "the batch job has not covered that sequence yet" — so the only symptom
// would be a quietly raised no-classification rate. There is no error to see
// and nothing in a log. Make it explicit and wrong loudly at startup instead.
const HBASE = {
  host: fromEnv('HBASE_URL','127.0.0.1'),
  port: Number(fromEnv('HBASE_PORT','9090')),
  tableName: fromEnv('HBASE_TABLE','blast_cache'),
  saltModulus: Number(fromEnv('HBASE_SALT_MODULUS')),
};

const DRAGONFLY = {
  host: fromEnv('DRAGONFLY_URL','127.0.0.1'),
  port: Number(fromEnv('DRAGONFLY_PORT','6379')),
};

module.exports = { CACHE, HBASE, DRAGONFLY };
