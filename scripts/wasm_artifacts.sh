#!/usr/bin/env bash
# =============================================================================
# scripts/wasm_artifacts.sh – Shared WASM target triple and artefact names
#
# Sourced by scripts/build.sh, scripts/deploy.sh, and scripts/tests/*.sh so
# the target triple and artefact filenames stay in sync with CI.
# =============================================================================

TARGET="wasm32v1-none"

# Release contract packages and their compiled WASM artefact filenames
RELEASE_PACKAGES=(
  "stellarlend-lending"
  "stellarlend-amm"
  "stellarlend-vesting"
  "stellarlend-multisig"
  "stellarlend-bridge"
)

LENDING_WASM_NAME="stellarlend_lending.wasm"
AMM_WASM_NAME="stellarlend_amm.wasm"
VESTING_WASM_NAME="stellarlend_vesting.wasm"
MULTISIG_WASM_NAME="stellarlend_multisig.wasm"
BRIDGE_WASM_NAME="stellarlend_bridge.wasm"

RELEASE_WASMS=(
  "$LENDING_WASM_NAME"
  "$AMM_WASM_NAME"
  "$VESTING_WASM_NAME"
  "$MULTISIG_WASM_NAME"
  "$BRIDGE_WASM_NAME"
)

# Map short contract name -> WASM filename
wasm_name_for_contract() {
  case "$1" in
    lending)  echo "$LENDING_WASM_NAME" ;;
    amm)      echo "$AMM_WASM_NAME" ;;
    vesting)  echo "$VESTING_WASM_NAME" ;;
    multisig) echo "$MULTISIG_WASM_NAME" ;;
    bridge)   echo "$BRIDGE_WASM_NAME" ;;
    *)
      echo "ERROR: Unknown contract name: $1" >&2
      return 1
      ;;
  esac
}
