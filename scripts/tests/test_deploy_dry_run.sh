#!/usr/bin/env bash
# =============================================================================
# scripts/tests/test_deploy_dry_run.sh – Verify dry-run deploy commands,
# wasm32v1-none artefact paths, SHA256SUMS output, and optional contract flags.
# =============================================================================
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
SCRIPTS_DIR="$REPO_ROOT/scripts"
DEPLOY_SCRIPT="$SCRIPTS_DIR/deploy.sh"

# shellcheck source=scripts/wasm_artifacts.sh
source "$SCRIPTS_DIR/wasm_artifacts.sh"

WASM_DIR="$REPO_ROOT/stellar-lend/target/$TARGET/release"
DEPLOYED_TESTNET_DIR="$SCRIPTS_DIR/deployed/testnet"

cleanup() {
  rm -rf "$WASM_DIR" "$DEPLOYED_TESTNET_DIR"
}
trap cleanup EXIT

# Clean slate
cleanup
mkdir -p "$WASM_DIR"

# Create fake release WASM artefacts matching CI
for wasm_name in "${RELEASE_WASMS[@]}"; do
  echo "fake-$wasm_name" > "$WASM_DIR/$wasm_name"
done

export ADMIN_SECRET_KEY="SFAKESECRETKEYXXXXXXXXXXXXXXXXXXXXX"
export ADMIN_ADDRESS="GFAKEADDRESSXXXXXXXXXXXXXXXXXXXXXX"

echo "======================================================================"
echo " Running Deploy Dry-Run Tests"
echo "======================================================================"

echo "Test 1: dry-run with --amm --vesting --multisig --bridge prints all 5 deploy commands"
output="$(bash "$DEPLOY_SCRIPT" --network testnet --dry-run --update-checksum --amm --vesting --multisig --bridge)"
echo "$output"

deploy_cmd_count="$(echo "$output" | grep -c "DRY-RUN: stellar contract deploy ")"
if [[ "$deploy_cmd_count" -ne 5 ]]; then
  echo "FAIL: expected 5 'stellar contract deploy' dry-run commands, got $deploy_cmd_count" >&2
  exit 1
fi

for name in lending amm vesting multisig bridge; do
  wasm_name="$(wasm_name_for_contract "$name")"
  expected_path="target/$TARGET/release/$wasm_name"

  if ! echo "$output" | grep -q "DRY-RUN: stellar contract deploy --wasm .*${expected_path} "; then
    echo "FAIL: missing dry-run deploy command for $name ($expected_path)" >&2
    exit 1
  fi

  if ! echo "$output" | grep -Eq "^[0-9a-f]{64}  ${wasm_name}$"; then
    echo "FAIL: missing SHA256SUMS-formatted checksum output for $wasm_name" >&2
    exit 1
  fi

  id_file="$DEPLOYED_TESTNET_DIR/${name}_contract_id.txt"
  if [[ ! -f "$id_file" ]]; then
    echo "FAIL: expected contract ID file to be written: $id_file" >&2
    exit 1
  fi
done
echo "OK"
echo ""

echo "Test 2: dry-run with default flags deploys only lending"
rm -rf "$DEPLOYED_TESTNET_DIR"
output_default="$(bash "$DEPLOY_SCRIPT" --network testnet --dry-run --update-checksum)"
deploy_cmd_count_default="$(echo "$output_default" | grep -c "DRY-RUN: stellar contract deploy ")"
if [[ "$deploy_cmd_count_default" -ne 1 ]]; then
  echo "FAIL: expected 1 'stellar contract deploy' dry-run command by default, got $deploy_cmd_count_default" >&2
  exit 1
fi
if [[ ! -f "$DEPLOYED_TESTNET_DIR/lending_contract_id.txt" ]]; then
  echo "FAIL: expected lending_contract_id.txt" >&2
  exit 1
fi
if [[ -f "$DEPLOYED_TESTNET_DIR/vesting_contract_id.txt" ]]; then
  echo "FAIL: did not expect vesting_contract_id.txt without --vesting" >&2
  exit 1
fi
echo "OK"
echo ""

echo "======================================================================"
echo " All deploy dry-run tests passed successfully!"
echo "======================================================================"
