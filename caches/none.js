// No-op cache backend: select with CACHE=none to run without a cache server.
// Every lookup misses and there is no other source of matches, so the service
// classifies nothing — useful only for exercising the HTTP layer. No
// connections are opened, so there is no error spam when no cache is available.
const getMany = async (namespace, ids) => ids.map(() => null);
const disconnect = () => {};
const ready = Promise.resolve();

module.exports = { getMany, disconnect, ready };
