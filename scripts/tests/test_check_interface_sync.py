#!/usr/bin/env python3
"""Unit tests for scripts/check_interface_sync.py."""

from pathlib import Path
import subprocess
import sys
import unittest


SCRIPTS_DIR = Path(__file__).resolve().parents[1]
CHECKER = SCRIPTS_DIR / "check_interface_sync.py"
FIXTURES = Path(__file__).resolve().parent / "fixtures" / "interface_sync"
FIXTURE_LIB = FIXTURES / "lib.rs"


class TestInterfaceSyncCheck(unittest.TestCase):
    def run_checker(self, *docs: Path) -> subprocess.CompletedProcess[str]:
        cmd = [sys.executable, str(CHECKER), "--lib", str(FIXTURE_LIB)]
        for doc in docs:
            cmd.extend(["--doc", str(doc)])
        return subprocess.run(
            cmd,
            capture_output=True,
            text=True,
            check=False,
        )

    def test_in_sync_passes_and_skips_non_contractimpl_functions(self):
        result = self.run_checker(FIXTURES / "in_sync.md")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("All 3 public lending functions are in sync", result.stdout)

    def test_missing_function_fails_with_diff(self):
        result = self.run_checker(FIXTURES / "missing.md")
        self.assertEqual(result.returncode, 1)
        self.assertIn("Missing from implemented docs", result.stderr)
        self.assertIn("+ withdraw", result.stderr)
        self.assertNotIn("reserve_flash_loan", result.stderr)
        self.assertNotIn("swap", result.stderr)
        self.assertNotIn("internal_unannotated_helper", result.stderr)

    def test_extra_documented_function_fails_with_diff(self):
        result = self.run_checker(FIXTURES / "extra.md")
        self.assertEqual(result.returncode, 1)
        self.assertIn("Documented as implemented but not found in lib.rs", result.stderr)
        self.assertIn("- ghost_function", result.stderr)

    def test_planned_function_existing_in_source_fails(self):
        result = self.run_checker(FIXTURES / "planned_but_exists.md")
        self.assertEqual(result.returncode, 1)
        self.assertIn("Listed under Planned but already implemented in lib.rs", result.stderr)
        self.assertIn("! deposit", result.stderr)


if __name__ == "__main__":
    unittest.main()
