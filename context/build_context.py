#!/usr/bin/env python3
"""
Build the example context from its two halves.

    constants.yaml  +  datasets.yaml  ->  context/context.json
      (authored)        (a copy of the       (generated -- do not edit)
                         reference build's)

The halves are separate files because they have different owners. `sequence` is
policy -- tie windows, rank floors, gene priority -- and every number in it is a
decision someone has to defend. `referenceDatasets` is a restatement of the
reference build's own manifest, and changes whenever a source is added or a
version bumped.

`datasets.yaml` here is a COPY and an EXAMPLE; see its header. It has to follow
whatever UDB is deployed, because a hit's `dataset` field is looked up in
`referenceDatasets` to attribute the identification, and a value with no entry
degrades quietly to a bare name with no citation, version or scope.

The map is keyed on `dataset_name` -- the output name the converter writes into
FASTA headers -- not on `short_name`. They differ for 7 of the 26 sources,
including BOLD, which supplies all of COI, so keying on short_name would lose
attribution for most of what this service classifies.
Entries predating the `dataset_name` declaration
(gbif/sequence-annotation-db-build#2) fall back to inferring it from
`convert_cmd`'s last positional argument.

Only the fields an attribution needs are copied. The build fields -- endpoints,
curl_flags, prepare_cmd, convert_cmd, postprocess_* -- are left out: they are
large, they change often, and nothing at classification time reads them.

Usage:
    python3 context/build_context.py            # regenerate
    python3 context/build_context.py --check    # write nothing; fail if stale

Needs python3 with PyYAML (`pip3 install pyyaml`). The generated context.json is
committed, so neither is needed to run or test the service -- only to change the
context. At runtime the service reads CONTEXT_PATH, which defaults to this
output, so a deployment can mount a context built against its own UDB instead.
"""
import argparse
import json
import os
import re
import sys

try:
    import yaml
except ImportError:
    sys.exit("PyYAML is required to regenerate the context: pip3 install pyyaml\n"
             "(The generated context.json is committed; you only need this to change it.)")

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.join(HERE, "..")
CONSTANTS = os.path.join(HERE, "constants.yaml")
DATASETS = os.path.join(HERE, "datasets.yaml")
OUTPUT = os.path.join(HERE, "context.json")


def infer_dataset_name(entry):
    """The output name, inferred from convert_cmd's last positional argument.

    Only for entries with no `dataset_name`. Flag values are skipped so that
    `--target-gene COI` is not mistaken for it. No candidate is an error rather
    than a guess.
    """
    cmd = (entry.get("convert_cmd") or "").strip()
    if not cmd:
        sys.exit(f"{entry['short_name']}: no dataset_name, and no convert_cmd to infer it from")
    toks, out, i = cmd.split(), [], 0
    while i < len(toks):
        t = toks[i]
        if t.startswith("-"):
            # a flag consumes the next token unless it is --flag=value or another flag
            if "=" not in t and i + 1 < len(toks) and not toks[i + 1].startswith("-"):
                i += 2
                continue
            i += 1
            continue
        out.append(t)
        i += 1
    if not out:
        sys.exit(f"{entry['short_name']}: convert_cmd has no positional argument to use as "
                 f"dataset_name; declare dataset_name in datasets.yaml")
    return out[-1]


def clean(text):
    """Collapse YAML folded-scalar whitespace into one line."""
    return re.sub(r"\s+", " ", (text or "")).strip()


def reference_datasets(config):
    sources, collisions, inferred = {}, [], []
    for entry in config["datasets"]:
        key = entry.get("dataset_name")
        if not key:
            key = infer_dataset_name(entry)
            inferred.append(entry["short_name"])
        if key in sources:
            collisions.append(key)
        sources[key] = {
            "shortName": entry["short_name"],
            "version": str(entry.get("version", "")),
            "targetGene": entry.get("target_gene"),
            "taxonomicScope": clean(entry.get("taxonomic_scope")),
            "citation": clean(entry.get("citation")),
        }
    if collisions:
        sys.exit(f"two entries write the same dataset name: {collisions}")
    return dict(sorted(sources.items())), inferred


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--constants", default=CONSTANTS)
    ap.add_argument("--datasets-yaml", default=DATASETS)
    ap.add_argument("--output", default=OUTPUT)
    ap.add_argument("--check", action="store_true",
                    help="write nothing; exit non-zero if the context is out of date")
    args = ap.parse_args()

    with open(args.constants) as fh:
        sequence = yaml.safe_load(fh)
    with open(args.datasets_yaml) as fh:
        config = yaml.safe_load(fh)

    sources, inferred = reference_datasets(config)
    text = json.dumps({"sequence": sequence, "referenceDatasets": sources},
                      indent=2, ensure_ascii=False) + "\n"

    current = open(args.output).read() if os.path.exists(args.output) else None
    where = os.path.relpath(args.output, REPO)
    renamed = sum(1 for k, v in sources.items() if k != v["shortName"])
    print(f"{len(sources)} reference sources ({renamed} keyed differently from short_name"
          f"{f', {len(inferred)} inferred from convert_cmd' if inferred else ''})")

    if current == text:
        print(f"up to date: {where}")
        return
    if args.check:
        sys.exit(f"out of date: {where}\n"
                 f"  rerun: python3 context/build_context.py")
    with open(args.output, "w") as fh:
        fh.write(text)
    print(f"wrote {where}")


if __name__ == "__main__":
    main()
