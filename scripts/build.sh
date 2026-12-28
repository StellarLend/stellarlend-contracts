#!/usr/bin/env bash
# =============================================================================
# scripts/build.sh – Build and optimise all StellarLend Soroban contracts
#
# Usage:
#   ./scripts/build.sh [--release | --debug]
#
# Options:
#   --release  Build with release profile and optimise WASM (default)
#   --debug    Build with debug profile (no optimisation)
#
# Requirements:
#   - Rust toolchain with wasm32v1-none target
#   - Optional: wasm-opt (binaryen) for in-place -Oz optimisation matching CI
#   - Optional: Stellar CLI ≥ v21 for contract inspection
#
# No secrets are required for building.
# =============================================================================
set -euo pipefail

# ---------------------------------------------------------------------------
# Resolve repository root regardless of the caller's CWD
# ---------------------------------------------------------------------------
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(dirname "$SCRIPT_DIR")"
STELLAR_LEND_DIR="$REPO_ROOT/stellar-lend"

# Load shared target triple and artefact names
# shellcheck source=scripts/wasm_artifacts.sh
source "$SCRIPT_DIR/wasm_artifacts.sh"

# ---------------------------------------------------------------------------
# Argument parsing
# ---------------------------------------------------------------------------
BUILD_PROFILE="release"
for arg in "$@"; do
  case "$arg" in
    --debug)   BUILD_PROFILE="debug"   ;;
    --release) BUILD_PROFILE="release" ;;
    *)
      echo "Unknown argument: $arg" >&2
      echo "Usage: $0 [--release | --debug]" >&2
      exit 1
      ;;
  esac
done

echo "======================================================================"
echo " StellarLend contract build  (profile: $BUILD_PROFILE, target: $TARGET)"
echo "======================================================================"

# ---------------------------------------------------------------------------
# Pre-flight checks
# ---------------------------------------------------------------------------
command -v cargo >/dev/null 2>&1 || { echo "ERROR: cargo not found. Install Rust from https://rustup.rs" >&2; exit 1; }

# Ensure wasm target is present
rustup target add "$TARGET" --quiet

# ---------------------------------------------------------------------------
# Run cargo fmt check (CI-safe, never reformats)
# ---------------------------------------------------------------------------
echo ""
echo ">>> cargo fmt check"
(cd "$STELLAR_LEND_DIR" && cargo fmt --all -- --check)

# ---------------------------------------------------------------------------
# Run clippy
# ---------------------------------------------------------------------------
echo ""
echo ">>> cargo clippy"
(cd "$STELLAR_LEND_DIR" && cargo clippy --all-targets --all-features -- -D warnings)

# ---------------------------------------------------------------------------
# Build contracts
# ---------------------------------------------------------------------------
echo ""
PACKAGE_ARGS=()
for pkg in "${RELEASE_PACKAGES[@]}"; do
  PACKAGE_ARGS+=(-p "$pkg")
done

if [ "$BUILD_PROFILE" = "release" ]; then
  echo ">>> cargo build --release --target $TARGET"
  (cd "$STELLAR_LEND_DIR" && cargo build --release --target "$TARGET" "${PACKAGE_ARGS[@]}")
else
  echo ">>> cargo build --target $TARGET (debug)"
  (cd "$STELLAR_LEND_DIR" && cargo build --target "$TARGET" "${PACKAGE_ARGS[@]}")
fi

# ---------------------------------------------------------------------------
# Optimise WASM artefacts in-place (release only)
# ---------------------------------------------------------------------------
if [ "$BUILD_PROFILE" = "release" ]; then
  WASM_DIR="$STELLAR_LEND_DIR/target/$TARGET/release"

  echo ""
  if command -v wasm-opt >/dev/null 2>&1; then
    echo ">>> Optimising WASM artefacts with wasm-opt -Oz"
    for wasm_name in "${RELEASE_WASMS[@]}"; do
      wasm_file="$WASM_DIR/$wasm_name"
      [[ -f "$wasm_file" ]] || continue
      echo "    Optimising $wasm_name ..."
      wasm-opt -Oz --strip-debug --strip-producers "$wasm_file" -o "$wasm_file.tmp" && mv "$wasm_file.tmp" "$wasm_file"
    done
  else
    echo ">>> wasm-opt not found; skipping in-place WASM optimisation (install binaryen to match CI)"
  fi

  # ---------------------------------------------------------------------------
  # Inspect built contracts and print sizes + SHA-256 checksums
  # ---------------------------------------------------------------------------
  echo ""
  echo ">>> Inspecting release contracts"
  for wasm_name in "${RELEASE_WASMS[@]}"; do
    wasm_file="$WASM_DIR/$wasm_name"
    [[ -f "$wasm_file" ]] || continue
    echo ""
    echo "  Contract: $wasm_name"
    printf "  Size:     %s bytes\n" "$(wc -c < "$wasm_file")"
    if command -v stellar >/dev/null 2>&1; then
      stellar contract inspect --wasm "$wasm_file" --output json 2>/dev/null | head -20 || true
    fi
  done
fi

# ---------------------------------------------------------------------------
# Run unit tests
# ---------------------------------------------------------------------------
echo ""
echo ">>> cargo test"
(cd "$STELLAR_LEND_DIR" && cargo test --verbose)

echo ""
echo "======================================================================"
echo " Build complete."
if [ "$BUILD_PROFILE" = "release" ]; then
  echo " Release WASM files are in:"
  echo "   $STELLAR_LEND_DIR/target/$TARGET/release/stellarlend_*.wasm"
fi
echo "======================================================================"
