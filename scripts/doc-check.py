#!/usr/bin/env python3
"""Keep research/v2-tech-design.md honest about the specs.

1. Each region  <!-- actions:Module --> ... <!-- /actions -->  holds tables whose
   first column names actions in backticks. That set must equal the actions of
   spec/Module.tla: the disjuncts of its Next, with groups such as BuildEnds
   expanded. Stuttering steps (Wait, Done) are left out.
2. A section marked  <!-- delete-when: PATH -->  must be deleted once PATH
   exists: the code is then the reference, not the prose.
"""
import os
import re
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DOC = os.path.join(ROOT, "research", "v2-tech-design.md")
STUTTER = {"Wait", "Done"}


def spec_actions(module):
    text = open(os.path.join(ROOT, "spec", module + ".tla")).read()
    text = re.sub(r"\(\*.*?\*\)", "", text, flags=re.S)
    text = re.sub(r"\\\*.*", "", text)
    # name -> body, for every top-level definition  Name == ...  or  Name(args) == ...
    parts = re.split(r"^(\w+)(?:\([^)]*\))? +==", text, flags=re.M)
    defs = {parts[i]: parts[i + 1] for i in range(1, len(parts) - 1, 2)}
    found, seen, todo = set(), set(), ["Next"]
    while todo:
        name = todo.pop()
        if name in seen:
            continue
        seen.add(name)
        # A group is a bare disjunction of other definitions, possibly under \E.
        body = re.sub(r"\\E[^:]*:", "", defs[name])
        if re.search(r"/\\|'|=|<<", body):
            found.add(name)  # it has conjuncts of its own: an action
        else:
            todo.extend(w for w in re.findall(r"\b[A-Z]\w*", body) if w in defs)
    return found - STUTTER


def doc_actions(doc):
    regions = {}
    for module, body in re.findall(r"<!-- actions:(\w+) -->(.*?)<!-- /actions -->", doc, flags=re.S):
        names = re.findall(r"^\| `(\w+)` \|", body, flags=re.M)
        regions.setdefault(module, []).extend(names)
    return regions


def main():
    doc = open(DOC).read()
    errors = []
    for module, names in sorted(doc_actions(doc).items()):
        spec, listed = spec_actions(module), set(names)
        for n in sorted(spec - listed):
            errors.append(f"{module}: spec action {n} is missing from the document")
        for n in sorted(listed - spec):
            errors.append(f"{module}: the document names {n}, which is not a spec action")
        for n in sorted({n for n in names if names.count(n) > 1}):
            errors.append(f"{module}: {n} is listed more than once")
        print(f"doc-check: {module}: {len(spec)} actions")
    for path in re.findall(r"<!-- delete-when: (\S+) -->", doc):
        if os.path.exists(os.path.join(ROOT, path)):
            errors.append(f"{path} exists: delete the sections marked delete-when: {path}")
    for e in errors:
        print(f"::error file=research/v2-tech-design.md::{e}")
    return 1 if errors else 0


if __name__ == "__main__":
    sys.exit(main())
