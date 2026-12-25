#!/usr/bin/env bash
# docs/scripts/check_interface_sync.sh
#
# Thin compatibility wrapper around scripts/check_interface_sync.py.
# Asserts that documented "implemented" function names in
# stellar-lend/contracts/lending/README.md and docs/interface_quick_reference.md
# match the public `#[contractimpl] impl LendingContract` surface in
# stellar-lend/contracts/lending/src/lib.rs, and that Planned functions do not
# already exist in source.
#
# Usage:
#   bash docs/scripts/check_interface_sync.sh
#
# Returns exit code 0 if docs and source match, 1 otherwise.

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"

if command -v python3 >/dev/null 2>&1; then
  exec python3 "$REPO_ROOT/scripts/check_interface_sync.py" "$@"
elif command -v python >/dev/null 2>&1; then
  exec python "$REPO_ROOT/scripts/check_interface_sync.py" "$@"
else
  echo "Error: python3 is required to run scripts/check_interface_sync.py" >&2
  exit 1
fi
