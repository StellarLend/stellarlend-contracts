#!/usr/bin/env python3
"""Check new Rust test files and ignored tests against the existing baseline.

Baseline entries use repository-relative paths and function names so unrelated
line edits do not affect the check. Remove entries as their tests are fixed.
"""

import argparse
from collections import Counter
import json
import os
from pathlib import Path
import re
import sys


TOKEN = re.compile(
    r'(?P<line>//[^\n]*)|(?P<block>/\*)'
    r'|(?P<raw>\b[bc]?r(?P<hashes>#{0,255})".*?"(?P=hashes))'
    r'|(?P<string>"(?:[^"\\]|\\.)*")'
    r"|(?P<char>'(?:[^'\\\r\n]|\\(?:u\{[\da-fA-F_]+\}|x[\da-fA-F]{2}|[^\r\n]))')",
    re.DOTALL,
)
BLOCK_MARKER = re.compile(r"/\*|\*/")
DECLARATION = re.compile(r"\bmod\s+((?:r#)?[A-Za-z_][A-Za-z_0-9]*)\s*;")
IGNORE = re.compile(r"#\s*\[\s*ignore\b[^\]]*\]")
FUNCTION = re.compile(r"\bfn\s+((?:r#)?[A-Za-z_][A-Za-z_0-9]*)\s*(?:<|\()")
ISSUE_REFERENCE = re.compile(r"#\d+\b|\bissues?\s*(?:[:/]\s*)?\d+\b", re.IGNORECASE)
TEST_SUFFIXES = ("_test.rs", "_proptest.rs")
BASELINE_PATH = Path("scripts/test_wiring_baseline.json")


def mask_source(source):
    """Replace comments and literals with spaces, preserving positions."""
    pieces = []
    strings = []
    offset = 0
    while match := TOKEN.search(source, offset):
        start, end = match.span()
        if match.lastgroup == "block":
            depth = 1
            for marker in BLOCK_MARKER.finditer(source, end):
                depth += 1 if marker.group() == "/*" else -1
                if not depth:
                    end = marker.end()
                    break
            if depth:
                end = len(source)
        elif match.lastgroup in ("string", "raw"):
            strings.append((start, match.group()))

        pieces.append(source[offset:start])
        pieces.append(re.sub(r"[^\n]", " ", source[start:end]))
        offset = end
    pieces.append(source[offset:])
    return "".join(pieces), strings


def collect_findings(root):
    """Find unwired crate tests and untracked ignore attributes."""
    orphans = set()
    ignored = []
    for directory, subdirs, files in os.walk(root / "stellar-lend"):
        subdirs[:] = sorted(
            name for name in subdirs if name != "target" and not name.startswith(".")
        )
        folder = Path(directory)
        if folder.name == "src" and (folder.parent / "Cargo.toml").is_file():
            names = set()
            if "lib.rs" in files:
                library, _ = mask_source((folder / "lib.rs").read_text(encoding="utf-8"))
                names = {match.removeprefix("r#") for match in DECLARATION.findall(library)}
            for file in files:
                if file.endswith(TEST_SUFFIXES) and Path(file).stem not in names:
                    orphans.add((folder / file).relative_to(root).as_posix())

        for file in sorted(files):
            if not file.endswith(".rs"):
                continue
            path = folder / file
            source, strings = mask_source(path.read_text(encoding="utf-8"))
            for attribute in IGNORE.finditer(source):
                if any(
                    attribute.start() < start < attribute.end() and ISSUE_REFERENCE.search(value)
                    for start, value in strings
                ):
                    continue
                function = FUNCTION.search(source, attribute.end())
                name = function.group(1) if function else "<unknown>"
                key = f"{path.relative_to(root).as_posix()}::{name}"
                line = source.count("\n", 0, attribute.start()) + 1
                ignored.append((key, line))

    return sorted(orphans), sorted(ignored)


def load_baseline(path):
    baseline = json.loads(path.read_text(encoding="utf-8"))
    keys = {"orphan_tests", "ignores_without_issue"}
    if not isinstance(baseline, dict) or baseline.keys() != keys:
        raise ValueError(f"expected baseline fields {', '.join(sorted(keys))}")
    for key, values in baseline.items():
        if not isinstance(values, list) or any(
            not isinstance(value, str) or not value for value in values
        ):
            raise ValueError(f"expected a list of nonempty strings for {key}")
    return baseline


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, default=Path(__file__).resolve().parents[1])
    args = parser.parse_args(argv)
    root = args.root.resolve()

    try:
        if not (root / "stellar-lend" / "Cargo.toml").is_file():
            raise ValueError("missing stellar-lend/Cargo.toml")
        baseline = load_baseline(root / BASELINE_PATH)
        orphans, ignored = collect_findings(root)
    except (OSError, ValueError) as exc:
        print(f"Test wiring check could not run: {exc}", file=sys.stderr)
        return 1

    failures = []
    for path in sorted(set(orphans) - set(baseline["orphan_tests"])):
        failures.append(f"{path}: add a mod declaration in the crate's src/lib.rs")

    allowed = Counter(baseline["ignores_without_issue"])
    for key, line in ignored:
        if allowed[key] > 0:
            allowed[key] -= 1
        else:
            path, name = key.rsplit("::", 1)
            failures.append(f"{path}:{line}: add a tracking issue to #[ignore] on {name}")

    if failures:
        print("\n".join(failures), file=sys.stderr)
        return 1
    print("Rust test wiring and ignore checks passed.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
