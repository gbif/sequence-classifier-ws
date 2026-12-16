// A stand-in resolver used by one test: it fails, so the caller's handling of a
// script failure can be tested. Loaded via RESOLVER_PATH in a child process.
function run(occurrence, context, hits) {
  throw new Error('deliberate failure from the test resolver');
}
