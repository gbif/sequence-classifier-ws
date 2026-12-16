// A stand-in resolver used by one test: it tries to write to the context it was
// given and reports whether the write took effect. Loaded via RESOLVER_PATH in
// a child process, because resolveOccurrence.mjs reads that env var at import
// time.
//
// A Pragma script is a bare script, so it runs in sloppy mode: a write to a
// frozen object FAILS SILENTLY rather than throwing. The test therefore has to
// compare values before and after, not look for an exception.
function run(occurrence, context, hits) {
  const floors = context.sequence.rankFloors.byGene.COI.default;
  const before = { species: floors.species, sources: Object.keys(context.referenceDatasets).length };

  floors.species = 1;                       // nested write
  context.referenceDatasets = {};           // top-level write
  context.sequence.rankFloors.byGene.NEWGENE = { default: {} };   // new key

  return {
    gbifID: occurrence.gbifID ?? null,
    classification: null,
    diagnostics: {
      before,
      after: {
        species: context.sequence.rankFloors.byGene.COI.default.species,
        sources: Object.keys(context.referenceDatasets).length,
        newGeneAdded: 'NEWGENE' in context.sequence.rankFloors.byGene,
      },
    },
  };
}
