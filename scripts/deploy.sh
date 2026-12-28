#!/usr/bin/env bash
# =============================================================================
# scripts/deploy.sh – Deploy StellarLend Soroban contracts to testnet or mainnet
#
# Usage:
#   ADMIN_SECRET_KEY=<secret_key> [MAINNET_CONFIRM=YES_I_AM_SURE] \
#   ./scripts/deploy.sh [--network testnet|mainnet|futurenet] [--build] \
#     [--amm] [--vesting] [--multisig] [--bridge] [--update-checksum] [--dry-run]
#
# Environment variables (NEVER hardcode these – always supply at runtime):
#   ADMIN_SECRET_KEY  Required. Stellar secret key for the deployer account.
#                     Must start with 'S'. The deployer pays fees and becomes
#                     the initial admin unless --admin-address is specified.
#   MAINNET_CONFIRM   Required for mainnet deployment. Must be set to 'YES_I_AM_SURE'
#                     to prevent accidental deployments.
#   ADMIN_ADDRESS     Optional. A different Stellar address to set as the
#                     contract admin. Defaults to the public key derived from
#                     ADMIN_SECRET_KEY.
#   STELLAR_RPC_URL   Optional. Custom Soroban RPC endpoint. Overrides the
#                     default for the chosen network.
#   STELLAR_NETWORK   Optional. Alias for --network flag.
#
# Options:
#   --network <net>   Target network: testnet | mainnet | futurenet
#                     Default: testnet
#   --build           Run scripts/build.sh before deploying
#   --amm             Also deploy the AMM contract
#   --vesting         Also deploy the Vesting contract
#   --multisig        Also deploy the Multisig contract
#   --bridge          Also deploy the Bridge contract
#   --update-checksum Create or update scripts/deployed/<network>/checksums.txt
#   --dry-run         Print every stellar contract deploy command without running it
#   --help            Print this help and exit
#
# Outputs:
#   CONTRACT_ID files written to scripts/deployed/<network>/:
#     lending_contract_id.txt
#     amm_contract_id.txt       (only when --amm is passed)
#     vesting_contract_id.txt   (only when --vesting is passed)
#     multisig_contract_id.txt  (only when --multisig is passed)
#     bridge_contract_id.txt    (only when --bridge is passed)
#
# Security notes:
#   - Never commit ADMIN_SECRET_KEY or any .txt output files that contain IDs
#     paired with secret keys to version control.
#   - For mainnet: use a dedicated deployer key with minimal balance, transfer
#     admin to a multisig after deployment.
#   - The contract IDs themselves are not sensitive and may be committed.
# =============================================================================
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(dirname "$SCRIPT_DIR")"
STELLAR_LEND_DIR="$REPO_ROOT/stellar-lend"

# Load shared target triple and artefact names
# shellcheck source=scripts/wasm_artifacts.sh
source "$SCRIPT_DIR/wasm_artifacts.sh"

WASM_DIR="$STELLAR_LEND_DIR/target/$TARGET/release"

# ---------------------------------------------------------------------------
# Defaults
# ---------------------------------------------------------------------------
NETWORK="${STELLAR_NETWORK:-testnet}"
DO_BUILD=false
DEPLOY_AMM=false
DEPLOY_VESTING=false
DEPLOY_MULTISIG=false
DEPLOY_BRIDGE=false
UPDATE_CHECKSUM=false
DRY_RUN=false

# ---------------------------------------------------------------------------
# Argument parsing
# ---------------------------------------------------------------------------
while [[ $# -gt 0 ]]; do
  case "$1" in
    --network)  NETWORK="$2"; shift 2 ;;
    --build)    DO_BUILD=true;  shift ;;
    --amm)      DEPLOY_AMM=true; shift ;;
    --vesting)  DEPLOY_VESTING=true; shift ;;
    --multisig) DEPLOY_MULTISIG=true; shift ;;
    --bridge)   DEPLOY_BRIDGE=true; shift ;;
    --help)
      sed -n '2,50p' "$0"   # print the header comment
      exit 0
      ;;
    --update-checksum)
      UPDATE_CHECKSUM=true; shift ;;
    --dry-run)
      DRY_RUN=true; shift ;;
    *)
      echo "Unknown argument: $1" >&2
      exit 1
      ;;
  esac
done

# ---------------------------------------------------------------------------
# Validate secrets – refuse to proceed without a key
# ---------------------------------------------------------------------------
if [[ -z "${ADMIN_SECRET_KEY:-}" ]]; then
  echo "ERROR: ADMIN_SECRET_KEY is not set." >&2
  echo "       Export it before running this script:" >&2
  echo "         export ADMIN_SECRET_KEY=S..." >&2
  exit 1
fi

# Basic sanity-check: Stellar secret keys start with 'S'
if [[ "${ADMIN_SECRET_KEY:0:1}" != "S" ]]; then
  echo "ERROR: ADMIN_SECRET_KEY does not look like a valid Stellar secret key." >&2
  exit 1
fi

# ---------------------------------------------------------------------------
# Derive admin address if not provided
# ---------------------------------------------------------------------------
if [[ -z "${ADMIN_ADDRESS:-}" ]]; then
  ADMIN_ADDRESS="$(stellar keys address "$ADMIN_SECRET_KEY" 2>/dev/null || true)"
  if [[ -z "$ADMIN_ADDRESS" ]]; then
    # Fallback: ask the CLI to generate the address from the raw key
    ADMIN_ADDRESS="$(stellar keys generate --secret-key "$ADMIN_SECRET_KEY" --overwrite --quiet 2>/dev/null \
                    && stellar keys address 2>/dev/null || echo "")"
  fi
fi

# ---------------------------------------------------------------------------
# Mainnet protection guard
# ---------------------------------------------------------------------------
if [[ "$NETWORK" == "mainnet" ]]; then
  echo "======================================================================"
  echo " !!! WARNING: DEPLOYING TO MAINNET !!!"
  echo " Deployer PubKey : ${ADMIN_ADDRESS:-<could not derive - stellar CLI not found>}"
  echo " Target RPC      : ${STELLAR_RPC_URL:-<default RPC configured in stellar CLI>}"
  echo "======================================================================"

  if [[ "${MAINNET_CONFIRM:-}" != "YES_I_AM_SURE" ]]; then
    echo "ERROR: Deployment to mainnet requires explicit confirmation." >&2
    echo "       Please set the environment variable:" >&2
    echo "         export MAINNET_CONFIRM=YES_I_AM_SURE" >&2
    echo "       Example:" >&2
    echo "         MAINNET_CONFIRM=YES_I_AM_SURE ADMIN_SECRET_KEY=S... ./scripts/deploy.sh --network mainnet" >&2
    exit 1
  fi
  echo "Mainnet deployment confirmed by MAINNET_CONFIRM=YES_I_AM_SURE."
fi

echo "======================================================================"
echo " StellarLend contract deployment"
echo " Network       : $NETWORK"
echo " Target        : $TARGET"
echo " Admin address : ${ADMIN_ADDRESS:-<derived from key>}"
echo "======================================================================"

# ---------------------------------------------------------------------------
# Pre-flight checks
# ---------------------------------------------------------------------------
if ! $DRY_RUN; then
  command -v stellar >/dev/null 2>&1 || {
    echo "ERROR: stellar CLI not found." >&2
    echo "       Install: https://developers.stellar.org/docs/tools/cli" >&2
    exit 1
  }
else
  echo "DRY-RUN: skipping stellar CLI presence check"
fi

# ---------------------------------------------------------------------------
# Optional build step
# ---------------------------------------------------------------------------
if $DO_BUILD; then
  echo ""
  echo ">>> Running build.sh"
  "$SCRIPT_DIR/build.sh" --release
fi

# ---------------------------------------------------------------------------
# Determine selected contracts and locate WASM files
# ---------------------------------------------------------------------------
SELECTED_CONTRACTS=("lending")
if $DEPLOY_AMM; then      SELECTED_CONTRACTS+=("amm"); fi
if $DEPLOY_VESTING; then  SELECTED_CONTRACTS+=("vesting"); fi
if $DEPLOY_MULTISIG; then SELECTED_CONTRACTS+=("multisig"); fi
if $DEPLOY_BRIDGE; then   SELECTED_CONTRACTS+=("bridge"); fi

ARTIFACTS=()
for name in "${SELECTED_CONTRACTS[@]}"; do
  wasm_name="$(wasm_name_for_contract "$name")"
  wasm_path="$WASM_DIR/$wasm_name"
  if [[ ! -f "$wasm_path" ]]; then
    echo "ERROR: ${name} contract WASM not found: $wasm_path" >&2
    echo "       Run './scripts/build.sh --release' first, or pass --build." >&2
    exit 1
  fi
  ARTIFACTS+=("$wasm_path")
done

# ---------------------------------------------------------------------------
# Output directory
# ---------------------------------------------------------------------------
DEPLOY_DIR="$SCRIPT_DIR/deployed/$NETWORK"
mkdir -p "$DEPLOY_DIR"

# ---------------------------------------------------------------------------
# Checksum helpers (SHA256SUMS format: "<sha256>  <filename>")
# ---------------------------------------------------------------------------
sha256_of_file() {
  local file="$1"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$file" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$file" | awk '{print $1}'
  else
    echo "ERROR: No SHA-256 utility found (sha256sum or shasum)." >&2
    exit 1
  fi
}

verify_checksums() {
  # Arguments: list of artifact file paths to verify
  local checksum_file="$DEPLOY_DIR/checksums.txt"
  local artifacts=("$@")

  echo ""
  echo ">>> SHA-256 checksums (SHA256SUMS format)"
  for art in "${artifacts[@]}"; do
    local base
    base="$(basename "$art")"
    local sum
    sum="$(sha256_of_file "$art")"
    printf "%s  %s\n" "$sum" "$base"
  done

  if [[ ! -f "$checksum_file" ]]; then
    if $UPDATE_CHECKSUM; then
      echo "Checksum baseline not found; creating $checksum_file"
      local tmpfile
      tmpfile="$checksum_file.tmp"
      : > "$tmpfile"
      for art in "${artifacts[@]}"; do
        local base
        base="$(basename "$art")"
        local sum
        sum="$(sha256_of_file "$art")"
        printf "%s  %s\n" "$sum" "$base" >> "$tmpfile"
      done
      mv "$tmpfile" "$checksum_file"
      echo "Wrote checksums to $checksum_file"
      return 0
    else
      echo "ERROR: Checksum baseline missing: $checksum_file" >&2
      echo "       Re-run with --update-checksum to create baseline after verifying build." >&2
      exit 1
    fi
  fi

  local mismatched=false
  for art in "${artifacts[@]}"; do
    local base
    base="$(basename "$art")"
    local actual
    actual="$(sha256_of_file "$art")"
    local expected
    expected="$(awk -v name="$base" '$2==name{print $1}' "$checksum_file" || true)"
    if [[ -z "$expected" ]]; then
      echo "ERROR: No baseline entry for $base in $checksum_file" >&2
      mismatched=true
      continue
    fi
    if [[ "$actual" != "$expected" ]]; then
      echo "ERROR: Checksum mismatch for $base" >&2
      echo "  expected: $expected" >&2
      echo "  actual  : $actual" >&2
      mismatched=true
    fi
  done

  if $mismatched; then
    if $UPDATE_CHECKSUM; then
      echo "Updating checksum baseline at $checksum_file (--update-checksum supplied)"
      local tmpfile
      tmpfile="$checksum_file.tmp"
      : > "$tmpfile"
      for art in "${artifacts[@]}"; do
        local base
        base="$(basename "$art")"
        local sum
        sum="$(sha256_of_file "$art")"
        printf "%s  %s\n" "$sum" "$base" >> "$tmpfile"
      done
      mv "$tmpfile" "$checksum_file"
      echo "Updated $checksum_file"
    else
      echo "ERROR: One or more WASM artifacts failed checksum verification." >&2
      echo "       Re-run with --update-checksum to accept new checksums." >&2
      exit 1
    fi
  else
    echo "All WASM checksums match baseline ($checksum_file)."
  fi
}

# ---------------------------------------------------------------------------
# Helper: deploy a single contract and save its ID
# ---------------------------------------------------------------------------
deploy_contract() {
  local name="$1"
  local wasm_name
  wasm_name="$(wasm_name_for_contract "$name")"
  local wasm="$WASM_DIR/$wasm_name"
  local out_file="$DEPLOY_DIR/${name}_contract_id.txt"

  local rpc_args=()
  if [[ -n "${STELLAR_RPC_URL:-}" ]]; then
    rpc_args=(--rpc-url "$STELLAR_RPC_URL")
  fi

  echo ""
  echo ">>> Deploying StellarLend ${name} contract"

  if $DRY_RUN; then
    local cmd=(stellar contract deploy --wasm "$wasm" --source "\$ADMIN_SECRET_KEY" --network "$NETWORK")
    if [[ ${#rpc_args[@]} -gt 0 ]]; then
      cmd+=("${rpc_args[@]}")
    fi
    echo "DRY-RUN: ${cmd[*]}"
    local contract_id
    contract_id="DRY-RUN-${name}-$(date +%s)"
    echo "    Contract ID: $contract_id"
    echo "$contract_id" > "$out_file"
    echo "    Saved to   : $out_file"
    return 0
  fi

  local contract_id
  contract_id="$(stellar contract deploy \
    --wasm "$wasm" \
    --source "$ADMIN_SECRET_KEY" \
    --network "$NETWORK" \
    "${rpc_args[@]+"${rpc_args[@]}"}" \
    2>&1 | tail -1)"

  echo "    Contract ID: $contract_id"
  echo "$contract_id" > "$out_file"
  echo "    Saved to   : $out_file"
}

# ---------------------------------------------------------------------------
# Verify checksums and deploy selected contracts
# ---------------------------------------------------------------------------
verify_checksums "${ARTIFACTS[@]}"

for name in "${SELECTED_CONTRACTS[@]}"; do
  deploy_contract "$name"
done

# ---------------------------------------------------------------------------
# Summary
# ---------------------------------------------------------------------------
echo ""
echo "======================================================================"
echo " Deployment complete!"
echo " Network              : $NETWORK"
for name in "${SELECTED_CONTRACTS[@]}"; do
  id_file="$DEPLOY_DIR/${name}_contract_id.txt"
  printf " %-20s : %s\n" "${name} contract ID" "$(cat "$id_file")"
done
echo ""
echo " NEXT STEP: Initialize the deployed contract(s)."
echo " Run: ./scripts/init.sh --network $NETWORK"
echo "======================================================================"
