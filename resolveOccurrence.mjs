/**
 * resolveOccurrence.mjs
 *
 * Classifies an occurrence by running the SHARED resolver script — the same
 * `sequence-resolver.js` that `gbif/pragma-ws` executes under GraalJS — rather
 * than reimplementing the rules here.
 *
 * ── Why it is run and not imported ───────────────────────────────────────────
 *
 * The script is a bare script with a top-level `run`, no imports and no
 * exports, because that is what the Pragma runner accepts. Running it in
 * `node:vm` with `occurrence`, `context` and `hits` as sandbox globals is
 * exactly how pragma-ws invokes it, and how pragma's own test harness does. The
 * payoff is that this service and pragma-ws cannot disagree about what a
 * classification is: there is one implementation of the rules, not two. The
 * cost is the vm boundary, which is measured in the tests and is small next to
 * a cache round-trip.
 *
 * Loading it this way also means this file fails loudly if the script ever
 * acquires an `import`, which the Pragma runner would reject — the same
 * tripwire pragma's harness has.
 *
 * ── The context ──────────────────────────────────────────────────────────────
 *
 * `context/context.json` is generated from `context/constants.yaml` (policy:
 * tie windows, rank floors, gene priority) and `context/datasets.yaml` (a copy
 * of the reference build's manifest, used to attribute each identification).
 *
 * **The shipped copy is an example and has to follow the deployed UDB.** A
 * hit's `dataset` value is looked up in `referenceDatasets`; a value with no
 * entry degrades quietly to a bare name with no citation, version or scope.
 * Point CONTEXT_PATH at a context built against the UDB the batch job actually
 * searched.
 *
 * It is deep-frozen once at load. The same object is handed to every request,
 * so without that a script bug could corrupt the policy for every later
 * request in the process.
 *
 * ── What is NOT shared ───────────────────────────────────────────────────────
 *
 * Only the rules. Where hits come from is this service's business: pragma-ws is
 * handed Iceberg rows, and here they are rebuilt from the match cache. See
 * hitRowsFor().
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const HERE = path.dirname(fileURLToPath(import.meta.url));

export const SCRIPT_PATH = process.env.RESOLVER_PATH
  || path.join(HERE, 'sequence-resolver.js');
export const CONTEXT_PATH = process.env.CONTEXT_PATH
  || path.join(HERE, 'context', 'context.json');

/** How long one occurrence may spend inside the sandbox. */
const TIMEOUT_MS = Number.parseInt(process.env.RESOLVER_TIMEOUT_MS, 10) || 1000;

/**
 * Freeze an object graph, skipping anything already frozen.
 *
 * The WeakSet is not just an optimisation: within one batch the same match
 * objects are shared by every occurrence that carries the sequence, so without
 * it the shared rows would be walked once per occurrence.
 */
function deepFreeze(value, seen = new WeakSet()) {
  if (value === null || typeof value !== 'object' || seen.has(value)) return value;
  seen.add(value);
  for (const key of Object.getOwnPropertyNames(value)) deepFreeze(value[key], seen);
  return Object.freeze(value);
}

const SCRIPT_SOURCE = readFileSync(SCRIPT_PATH, 'utf8');
const context = deepFreeze(JSON.parse(readFileSync(CONTEXT_PATH, 'utf8')));

/**
 * Compiled once. `run` is called by the appended expression rather than being
 * pulled out of the sandbox, so the script's own top-level bindings stay
 * private to it — the same shape pragma-ws and pragma's harness use.
 */
const script = new vm.Script(`${SCRIPT_SOURCE}\n;run(occurrence, context, hits);`, {
  filename: path.basename(SCRIPT_PATH),
});

/** What the context says about itself, for the startup log and /health. */
export const contextInfo = {
  selectorVersion: context.sequence?.selectorVersion ?? null,
  referenceDatasetCount: Object.keys(context.referenceDatasets ?? {}).length,
  scriptPath: SCRIPT_PATH,
  contextPath: CONTEXT_PATH,
};

/**
 * The sequences the resolver will consider — its own rule, verbatim, so this
 * service never looks up a sequence the script ignores or ignores one it wants.
 *
 * Note what is NOT required: a `sequence` string. Matches are keyed by id and
 * were computed by the batch job from the sequence itself, so the string is
 * never read. The previous implementation here required it and silently
 * dropped any entry without one.
 */
export function usableSequences(occurrence) {
  const entries = occurrence?.nucleotideSequence;
  if (!Array.isArray(entries)) return [];
  return entries.filter((e) => e && e.nucleotideSequenceID && e.invalid !== true);
}

/**
 * The ID is the cache key, so it must be a non-empty string with no whitespace
 * or '>'. The batch job searches through FASTA, where either would cut or split
 * the header, so such an id cannot have an entry to find.
 *
 * A sequence whose id fails this is still passed to the script — it is usable
 * as far as the rules are concerned — it simply arrives with no hits, which is
 * the same thing as "searched, nothing matched".
 */
export function isUsableSequenceId(id) {
  return typeof id === 'string' && /^[^\s>]+$/.test(id);
}

/** The ids to ask the cache for, deduplicated, for one or many occurrences. */
export function sequenceIdsFor(occurrences) {
  const list = Array.isArray(occurrences) ? occurrences : [occurrences];
  return [...new Set(
    list.flatMap((occ) => usableSequences(occ)
      .map((e) => e.nucleotideSequenceID)
      .filter(isUsableSequenceId))
  )];
}

/**
 * Rebuild the hit rows the script expects from what the cache holds.
 *
 * pragma-ws is handed rows straight out of the Iceberg hits table. The cache
 * holds the same rows — the batch job writes both — but keyed by sequence
 * rather than carrying the key, so the only adaptation is to stamp the
 * sequence id back onto each hit. `matchCache` has already done the two
 * renames (`qcov`→`qcovs`, `gapOpens`→`gapOpenings`) and turned underscores
 * back into spaces in the taxon-name fields; the script's own `toMatch` repeats
 * the renames harmlessly.
 *
 * A sequence with no hits contributes no rows. That is not a loss: the script
 * derives "searched, nothing matched" from the occurrence's sequence list
 * against the rows it got, and this service cannot tell a sequence the batch
 * job missed from one it searched in vain anyway — matchCache.lookup() answers
 * [] for both.
 */
export function hitRowsFor(occurrence, matchesById) {
  const stamped = stampedRowsFor(matchesById);
  const rows = [];
  for (const entry of usableSequences(occurrence)) {
    const forId = stamped.get(entry.nucleotideSequenceID);
    if (forId) rows.push(...forId);
  }
  return rows;
}

/**
 * The stamped rows for one lookup result, built once per result.
 *
 * A batch does one lookup and fans it out, so every occurrence carrying a
 * sequence sees the same match objects. Stamping per occurrence would copy
 * every row once per occurrence — for 500 occurrences against a saturating
 * sequence that is 50,000 copies of the same hundred rows. Keyed on the lookup
 * result itself so the memo dies with it.
 */
const stampedByLookup = new WeakMap();

function stampedRowsFor(matchesById) {
  let stamped = stampedByLookup.get(matchesById);
  if (stamped) return stamped;

  stamped = new Map();
  for (const [id, matches] of Object.entries(matchesById)) {
    // The id goes FIRST, where the Iceberg row carries it. Appending it instead
    // would leave every field in the right place and the JSON still different
    // from pragma-ws's, because `basedOn[].hit` is serialised in key order.
    stamped.set(id, matches.map((match) => (match.nucleotideSequenceID !== undefined
      ? match
      : Object.assign({ nucleotideSequenceID: id }, match))));
  }
  stampedByLookup.set(matchesById, stamped);
  return stamped;
}

/**
 * Run the resolver over one occurrence.
 *
 * @param {object} occurrence  a GBIF occurrence; the script writes
 *   `dnaClassification` onto it, as it does under pragma-ws
 * @param {Object<string,object[]>} matchesById  from matchCache.lookup()
 * @returns {{gbifID: string|null, classification: object|null, diagnostics: object}}
 *   the script's return value, unaltered — this function adds nothing to it and
 *   takes nothing away, which is the whole point
 */
export function resolveOccurrence(occurrence, matchesById) {
  const hits = deepFreeze(hitRowsFor(occurrence, matchesById));
  const sandbox = {
    occurrence,
    context,
    hits,
    // The script logs nothing today. Swallowed rather than left undefined so a
    // future console.log cannot throw inside the sandbox, and not forwarded to
    // this process's stdout because one line per occurrence is not a log.
    console: { log: () => {}, warn: () => {}, error: () => {} },
  };
  vm.createContext(sandbox);
  return script.runInContext(sandbox, { timeout: TIMEOUT_MS });
}
