#!/usr/bin/env python3
"""Check that lending contract docs match the #[contractimpl] surface in lib.rs.

Parses:
  1. `pub fn` items directly inside `#[contractimpl] impl LendingContract { ... }`
     blocks in `stellar-lend/contracts/lending/src/lib.rs`.
  2. Backtick-quoted function names in the first column of markdown tables in
     `stellar-lend/contracts/lending/README.md` and
     `docs/interface_quick_reference.md`.
     - Tables under implemented sections must have a `Function` first column.
     - Tables under any heading containing "Planned" (first column `Function`
       or `Feature`) record planned functions that must NOT exist in source.

Exits 0 when every doc is in sync with source, or 1 with a diff-style report.
"""

from __future__ import annotations

import argparse
from dataclasses import dataclass
from pathlib import Path
import re
import sys


DEFAULT_LIB = Path("stellar-lend/contracts/lending/src/lib.rs")
DEFAULT_DOCS = (
    Path("stellar-lend/contracts/lending/README.md"),
    Path("docs/interface_quick_reference.md"),
)

# Lexer for masking Rust comments and string/char literals while preserving layout.
RUST_TOKEN = re.compile(
    r'(?P<line>//[^\n]*)|(?P<block>/\*)'
    r'|(?P<raw>\b[bc]?r(?P<hashes>#{0,255})".*?"(?P=hashes))'
    r'|(?P<string>"(?:[^"\\]|\\.)*")'
    r"|(?P<char>'(?:[^'\\\r\n]|\\(?:u\{[\da-fA-F_]+\}|x[\da-fA-F]{2}|[^\r\n]))')",
    re.DOTALL,
)
BLOCK_MARKER = re.compile(r"/\*|\*/")

CONTRACTIMPL_IMPL = re.compile(
    r"#\s*\[\s*(?:[A-Za-z_][A-Za-z0-9_]*::)*contractimpl\b[^\]]*\]"
    r"(?:\s*#\s*\[[^\]]*\])*"
    r"\s*impl\s+LendingContract\s*\{",
    re.DOTALL,
)
PUB_FN = re.compile(r"\bpub\s+(?:async\s+)?fn\s+(?:r#)?([A-Za-z_][A-Za-z0-9_]*)\s*(?:<|\()")

HEADING_RE = re.compile(r"^(#{1,6})\s+(.*)$")
PLANNED_WORD_RE = re.compile(r"\bplanned\b", re.IGNORECASE)
TABLE_SEP_RE = re.compile(r"^\|(?:\s*:?-+:?\s*\|)+\s*$")
BACKTICK_RE = re.compile(r"`([^`]+)`")
IDENT_RE = re.compile(r"^[a-z_][a-z0-9_]*$")


@dataclass(frozen=True)
class DocSurface:
    implemented: set[str]
    planned: set[str]


def mask_rust_source(source: str) -> str:
    """Replace Rust comments and literals with spaces, preserving offsets."""
    pieces: list[str] = []
    offset = 0
    while match := RUST_TOKEN.search(source, offset):
        start, end = match.span()
        if match.lastgroup == "block":
            depth = 1
            for marker in BLOCK_MARKER.finditer(source, end):
                depth += 1 if marker.group() == "/*" else -1
                if depth == 0:
                    end = marker.end()
                    break
            if depth:
                end = len(source)
        pieces.append(source[offset:start])
        pieces.append(re.sub(r"[^\n]", " ", source[start:end]))
        offset = end
    pieces.append(source[offset:])
    return "".join(pieces)


def extract_contractimpl_functions(source: str) -> set[str]:
    """Extract `pub fn` names directly inside `#[contractimpl] impl LendingContract`."""
    masked = mask_rust_source(source)
    functions: set[str] = set()

    for match in CONTRACTIMPL_IMPL.finditer(masked):
        body_start = match.end()
        depth = 1
        pos = body_start
        top_level_chunks: list[str] = []
        chunk_start = body_start

        while pos < len(masked) and depth > 0:
            ch = masked[pos]
            if ch == "{":
                if depth == 1:
                    top_level_chunks.append(masked[chunk_start:pos])
                depth += 1
            elif ch == "}":
                depth -= 1
                if depth == 1:
                    chunk_start = pos + 1
                elif depth == 0:
                    top_level_chunks.append(masked[chunk_start:pos])
            pos += 1

        top_level = "\n".join(top_level_chunks)
        for fn_match in PUB_FN.finditer(top_level):
            functions.add(fn_match.group(1))

    return functions


def _parse_first_cell_functions(cell: str) -> list[str]:
    """Extract valid snake_case function names from backtick spans in a table cell."""
    names: list[str] = []
    for raw in BACKTICK_RE.findall(cell):
        token = raw.strip()
        if "(" in token:
            token = token.split("(", 1)[0].strip()
        if IDENT_RE.match(token):
            names.append(token)
    return names


def _split_table_row(line: str) -> list[str] | None:
    stripped = line.strip()
    if not stripped.startswith("|") or not stripped.endswith("|"):
        return None
    cells = [cell.strip() for cell in stripped.strip("|").split("|")]
    return cells if cells else None


def extract_doc_functions(markdown: str) -> DocSurface:
    """Extract implemented and planned function names from markdown tables."""
    implemented: set[str] = set()
    planned: set[str] = set()

    lines = markdown.splitlines()
    in_fence = False
    planned_level: int | None = None
    i = 0

    while i < len(lines):
        line = lines[i]
        stripped = line.strip()

        if stripped.startswith("```"):
            in_fence = not in_fence
            i += 1
            continue
        if in_fence:
            i += 1
            continue

        heading = HEADING_RE.match(stripped)
        if heading:
            level = len(heading.group(1))
            title = heading.group(2)
            if PLANNED_WORD_RE.search(title):
                planned_level = level
            elif planned_level is not None and level <= planned_level:
                planned_level = None
            i += 1
            continue

        header_cells = _split_table_row(line)
        if (
            header_cells
            and i + 1 < len(lines)
            and TABLE_SEP_RE.match(lines[i + 1].strip())
        ):
            first_col = header_cells[0].lower()
            is_planned = planned_level is not None
            accepted_headers = {"function", "feature"} if is_planned else {"function"}
            i += 2
            while i < len(lines):
                row_cells = _split_table_row(lines[i])
                if not row_cells:
                    break
                if first_col in accepted_headers:
                    target = planned if is_planned else implemented
                    target.update(_parse_first_cell_functions(row_cells[0]))
                i += 1
            continue

        i += 1

    return DocSurface(implemented=implemented, planned=planned)


def format_diff_report(
    doc_label: str,
    actual: set[str],
    surface: DocSurface,
) -> list[str]:
    """Build diff-style lines for a single doc file, or an empty list if in sync."""
    missing_in_doc = sorted(actual - surface.implemented)
    extra_in_doc = sorted(surface.implemented - actual)
    planned_but_exists = sorted(surface.planned & actual)

    if not missing_in_doc and not extra_in_doc and not planned_but_exists:
        return []

    lines = [f"Interface drift detected in {doc_label}:"]
    if missing_in_doc:
        lines.append("  Missing from implemented docs (present in lib.rs):")
        for name in missing_in_doc:
            lines.append(f"    + {name}")
    if extra_in_doc:
        lines.append("  Documented as implemented but not found in lib.rs:")
        for name in extra_in_doc:
            lines.append(f"    - {name}")
    if planned_but_exists:
        lines.append("  Listed under Planned but already implemented in lib.rs:")
        for name in planned_but_exists:
            lines.append(f"    ! {name}")
    return lines


def check_sync(lib_path: Path, doc_paths: list[Path], root: Path | None = None) -> tuple[int, str]:
    """Run the interface sync check and return (exit_code, output_message)."""
    actual = extract_contractimpl_functions(lib_path.read_text(encoding="utf-8"))
    if not actual:
        raise ValueError(f"no #[contractimpl] impl LendingContract pub fn found in {lib_path}")

    reports: list[str] = []
    labels: list[str] = []
    for doc_path in doc_paths:
        label = (
            doc_path.relative_to(root).as_posix()
            if root is not None and doc_path.is_relative_to(root)
            else str(doc_path)
        )
        labels.append(label)
        surface = extract_doc_functions(doc_path.read_text(encoding="utf-8"))
        report = format_diff_report(label, actual, surface)
        if report:
            reports.append("\n".join(report))

    if reports:
        return 1, "\n\n".join(reports)

    return 0, f"All {len(actual)} public lending functions are in sync across {', '.join(labels)}."


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--root",
        type=Path,
        default=Path(__file__).resolve().parents[1],
        help="Repository root directory (default: parent of scripts/).",
    )
    parser.add_argument(
        "--lib",
        type=Path,
        default=None,
        help="Path to lending contract lib.rs (default: <root>/stellar-lend/contracts/lending/src/lib.rs).",
    )
    parser.add_argument(
        "--doc",
        type=Path,
        action="append",
        default=None,
        help="Markdown doc file to check (repeatable; defaults to README.md and docs/interface_quick_reference.md).",
    )
    args = parser.parse_args(argv)
    root = args.root.resolve()
    lib_path = args.lib.resolve() if args.lib else (root / DEFAULT_LIB)
    doc_paths = (
        [p.resolve() for p in args.doc]
        if args.doc
        else [root / rel for rel in DEFAULT_DOCS]
    )

    try:
        code, message = check_sync(lib_path, doc_paths, root=root)
    except (OSError, ValueError) as exc:
        print(f"Interface sync check could not run: {exc}", file=sys.stderr)
        return 1

    stream = sys.stdout if code == 0 else sys.stderr
    print(message, file=stream)
    return code


if __name__ == "__main__":
    sys.exit(main())
