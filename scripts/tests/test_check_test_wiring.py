#!/usr/bin/env python3
"""Unit tests for the Rust test wiring guard."""

import json
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest


CHECKER = Path(__file__).resolve().parents[1] / "check_test_wiring.py"
CRATE = Path("stellar-lend/contracts/example")
SRC = CRATE / "src"
BASELINE = Path("scripts/test_wiring_baseline.json")


class TestWiringCheck(unittest.TestCase):
    def setUp(self):
        fixture = TemporaryDirectory()
        self.addCleanup(fixture.cleanup)
        self.root = Path(fixture.name)
        self.write("stellar-lend/Cargo.toml", "[workspace]\nmembers = []\n")
        self.write(CRATE / "Cargo.toml", '[package]\nname = "example"\n')
        self.write(SRC / "lib.rs", "")
        self.baseline()

    def write(self, path, content):
        file = self.root / path
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_text(content, encoding="utf-8")

    def baseline(self, orphans=(), ignored=()):
        self.write(
            BASELINE,
            json.dumps({"orphan_tests": list(orphans), "ignores_without_issue": list(ignored)}),
        )

    def run_guard(self):
        return subprocess.run(
            [sys.executable, str(CHECKER), "--root", str(self.root)],
            capture_output=True,
            text=True,
            check=False,
        )

    def test_new_test_files_need_module_declarations(self):
        self.write(SRC / "zz_test.rs", "")
        self.write(SRC / "zz_proptest.rs", "")
        self.write(
            SRC / "lib.rs",
            """
// mod zz_test;
/* nested comment /* mod zz_test; */ mod zz_proptest; */
const EXAMPLE: &str = r#"mod zz_proptest;"#;
mod zz_test {}
""",
        )
        result = self.run_guard()
        self.assertEqual(result.returncode, 1)
        self.assertIn(str(SRC / "zz_test.rs"), result.stderr)
        self.assertIn(str(SRC / "zz_proptest.rs"), result.stderr)

    def test_wired_orphan_passes_after_removing_allowlist_entry(self):
        orphan = SRC / "zz_test.rs"
        self.write(orphan, "")
        self.baseline(orphans=[str(orphan)])
        self.assertEqual(self.run_guard().returncode, 0)

        self.write(SRC / "lib.rs", "#[cfg(test)]\nmod zz_test;\n")
        self.baseline()
        result = self.run_guard()
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_ignores_without_tracking_references_fail(self):
        file = SRC / "zz_test.rs"
        self.write(SRC / "lib.rs", "mod zz_test;")
        self.write(
            file,
            """
#[test]
#[ignore /* issue #1234 is only in a comment */]
fn no_reason() {}

#[test]
#[ignore = "known failure"]
fn no_reference() {}
""",
        )
        result = self.run_guard()
        self.assertEqual(result.returncode, 1)
        self.assertIn(f"{file}:3:", result.stderr)
        self.assertIn("on no_reason", result.stderr)
        self.assertIn("on no_reference", result.stderr)

    def test_ignore_baseline_survives_line_shifts_and_catches_new_tests(self):
        file = SRC / "zz_test.rs"
        self.write(SRC / "lib.rs", "mod zz_test;")
        self.write(file, "// Edited text\n\n#[ignore]\nfn existing() {}\n")
        self.baseline(ignored=[f"{file}::existing"])
        self.assertEqual(self.run_guard().returncode, 0)

        self.write(file, "#[ignore]\nfn existing() {}\n#[ignore]\nfn new_test() {}\n")
        result = self.run_guard()
        self.assertEqual(result.returncode, 1)
        self.assertIn("on new_test", result.stderr)
        self.assertNotIn("on existing", result.stderr)

    def test_issue_links_comments_and_string_examples(self):
        self.write(
            SRC / "lib.rs",
            """
// #[ignore]
/* #[ignore = "documentation example"] */
const EXAMPLE: &str = r#"#[ignore]"#;
const QUOTE: char = '"';

#[ignore = "waiting for #1234"]
fn short_reference() {}

#[ignore
    = r#"https://example.invalid/org/repo/issues/9876"#]
fn link_reference() {}

#[ignore = "issue 555 tracks this"]
fn issue_number() {}
""",
        )
        result = self.run_guard()
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_target_artifacts_do_not_affect_check(self):
        self.write(CRATE / "target/example.rs", "#[ignore]\nfn generated() {}")
        result = self.run_guard()
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_unreadable_baseline_fails_closed(self):
        self.write(BASELINE, '{"orphan_tests": "wrong type"}')
        result = self.run_guard()
        self.assertEqual(result.returncode, 1)
        self.assertIn("Test wiring check could not run", result.stderr)


if __name__ == "__main__":
    unittest.main()
