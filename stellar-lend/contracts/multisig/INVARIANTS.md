# Multisig Governance and Upgrade Execution: Formal Invariants

This document defines the explicit state, data, authorization, and failure invariants for multisig governance and upgrade execution to ensure robust and predictable behavior under normal and adversarial conditions.

## Table of Contents
1. [Core Invariants](#core-invariants)
2. [Authorization Invariants](#authorization-invariants)
3. [Proposal Lifecycle Invariants](#proposal-lifecycle-invariants)
4. [Execution Safety Invariants](#execution-safety-invariants)
5. [Upgrade Governance Invariants](#upgrade-governance-invariants)
6. [Invariant Verification](#invariant-verification)

---

## Core Invariants

### I1: Initialization State
**Invariant**: The multisig contract must be initialized exactly once before any operations.

**Properties**:
- `Signers` storage must be set on first initialization
- `Signers` must not be empty: `len(Signers) > 0`
- `Threshold` must satisfy: `0 < Threshold ≤ len(Signers)`
- Subsequent initialization attempts must fail with `AlreadyInitialized`

**Enforcement**: 
- `initialize()` checks `storage.has(MultisigDataKey::Signers)` and fails if true
- `initialize()` validates `threshold > 0 && threshold ≤ signers.len()`

**Failure Mode**: If violated, multisig becomes inoperable or accepts invalid quorums.

---

### I2: Monotonic Proposal Identifiers
**Invariant**: Proposal IDs are unique and allocated sequentially without gaps.

**Properties**:
- Each proposal receives a unique ID: `0 ≤ ID < ProposalCount`
- IDs are allocated monotonically: `ID(n+1) > ID(n)`
- `ProposalCount` overflowing raises `ProposalIdOverflow` error

**Enforcement**:
- `create_proposal()` reads `ProposalCount`, increments it, stores under new ID
- Overflow check: `ProposalCount.checked_add(1).ok_or(ProposalIdOverflow)?`

**Failure Mode**: If violated, proposal ID collisions could cause replay attacks.

---

### I3: Monotonic Execution Nonces
**Invariant**: Each proposal receives a unique, monotonically increasing execution nonce.

**Properties**:
- Nonce allocated at proposal creation: `nonce = NextNonce`
- Nonce consumed (marked via `ConsumedNonce(nonce)`) only after successful action dispatch
- Failed actions do NOT consume nonce, enabling safe retries
- `NextNonce` overflowing raises `NonceOverflow` error

**Enforcement**:
- `allocate_proposal_nonce()` increments `NextNonce`, returns allocated value
- `execute_proposal()` marks `ConsumedNonce(nonce) = true` only after `dispatch_action()` succeeds
- Duplicate execution rejected: `require(!storage.has(ConsumedNonce(nonce)))`

**Failure Mode**: If violated, idempotency breaks and replay attacks become possible.

---

### I4: Signer Set Capture & Rotation Guard
**Invariant**: Approvals captured at proposal creation cannot survive signer set rotation.

**Properties**:
- Each proposal captures: `ProposalSignerSetHash(id) = sha256(DOMAIN_SEPARATOR || Signers)`
- Before approval, check: `ProposalSignerSetHash(id) == current_signer_set_hash()`
- If signers rotate, `current_signer_set_hash()` changes, capturing check fails with `SignerSetChanged`
- Old signers' approvals become invalid after rotation

**Enforcement**:
- `create_proposal()` stores `ProposalSignerSetHash(id)` at creation
- `approve_proposal()` calls `require_current_proposal_signer_set()` check
- `execute_proposal()` revalidates signer set hash

**Failure Mode**: If violated, compromised signers could approve proposals after being rotated out.

---

### I5: Domain-Separated Approval Binding
**Invariant**: Each approval is cryptographically bound to exactly one proposal and signer set via domain-separated authorization.

**Properties**:
- Approval binding hash: `sha256(APPROVAL_DOMAIN_SEPARATOR || contract_id || proposal_id || signer_set_hash || approver)`
- Signer must authorize this exact hash via `require_auth_for_args(binding_hash)`
- Binding stored for audit: `ApprovalBinding(proposal_id, approver) = binding_hash`
- Same signer's approval for different proposals produces different binding hashes

**Enforcement**:
- `approve_proposal()` computes binding hash with I4 guarantee (signer set unchanged)
- `require_auth_for_args((binding_hash,).into_val(&env))` ensures authorization
- Binding persisted for out-of-band verification

**Failure Mode**: If violated, approval for proposal A could satisfy approval for proposal B (cross-proposal replay).

---

### I6: Payload Hash Binding
**Invariant**: The action payload is bound at proposal creation and cannot be modified before execution.

**Properties**:
- Payload hash computed: `payload_hash = sha256(encoded_action)`
- Stored at creation: `Proposal.payload_hash = payload_hash`
- At execution, caller must provide matching hash: `caller_hash == Proposal.payload_hash`
- Mismatch raises `PayloadHashMismatch`

**Enforcement**:
- `create_proposal()` computes and stores payload hash
- `execute_proposal()` compares provided hash with stored hash
- `batch_execute()` validates payload hash for each proposal in phase 1

**Failure Mode**: If violated, action could be swapped between approval and execution phases.

---

## Authorization Invariants

### A1: Signer Membership Required
**Invariant**: All operations requiring approval must verify caller is in the current signer set.

**Properties**:
- `require_signer()` checks: `Signers.contains(caller)`
- Operations requiring signer: `approve_proposal`, `create_proposal`, `revoke_approval`, `cancel_proposal`
- Unauthorized callers fail with `Unauthorized` error
- `revoke_approval()` additionally requires the caller's own `require_auth()`; it cannot remove another signer's approval

**Enforcement**:
- Signer-scoped public functions call `require_signer(&env, &caller)?`
- Signer set retrieved from persistent storage

**Failure Mode**: If violated, non-signers could approve proposals or execute actions.

---

### A2: Dual Authorization Pattern
**Invariant**: Approvals require both caller identity and proposal-specific authorization.

**Properties**:
- `require_auth()` for caller identity (standard Soroban auth)
- `require_auth_for_args(binding_hash)` for proposal-specific approval (I5)
- Both must succeed for approval to be recorded

**Enforcement**:
- `approve_proposal()` calls both checks before recording approval
- Second check uses computed binding hash (I5)

**Failure Mode**: If violated, caller identity forgery or cross-proposal replay possible.

---

### A3: Threshold Membership Requirement
**Invariant**: Threshold cannot exceed the number of signers at any time.

**Properties**:
- At initialization: `0 < threshold ≤ len(Signers)` (I1)
- On `RotateSigners`: `threshold ≤ len(new_signers)` (signer-shrink guard)
- Invalid `SetThreshold(0)` rejected with `InvalidThreshold`

**Enforcement**:
- `dispatch_action()` for `RotateSigners` checks: `new_signer_count >= current_threshold`
- `dispatch_action()` for `SetThreshold` checks: `new_threshold > 0`

**Failure Mode**: If violated, multisig could become permanently bricked (unreachable quorum).

---

## Proposal Lifecycle Invariants

### L1: Proposal Lifecycle State Transitions
**Invariant**: Proposals transition through well-defined states; invalid transitions are rejected.

**Properties**:
- Valid state machine:
  ```
  Active → Passed (when approvals ≥ threshold)
  Active/Passed → Executed (after successful dispatch)
  Active/Passed → Expired (when ledger > expires_at)
  Active/Passed/Expired → Cancelled (by any signer, if Active or Passed)
  ```
- Once `Executed`, `Expired`, or `Cancelled`, state is immutable
- Approvals and revocations are allowed on unexpired `Active` or `Passed` proposals
- `Passed` is a cached hint, not authorization to execute
- Execution is allowed only when the proposal has enough distinct current-signer approvals for the threshold at the execution ledger

**Enforcement**:
- Terminal states (`Executed`, `Expired`, and `Cancelled`) are rejected by approval, revocation, and execution
- Expiry is checked against the current ledger before approval, revocation, or execution
- Invalid transitions return appropriate errors

**Failure Mode**: If violated, proposals could be re-executed or modified after expiry.

---

### L2: Expiry Guard
**Invariant**: All operations respect proposal expiration time.

**Properties**:
- Expiry time set at creation: `expires_at = current_ledger + ttl_ledgers`
- Check before approval: `current_ledger ≤ expires_at` (A1 + L1)
- Check before execution: `current_ledger ≤ expires_at` (L1)
- TTL bounded: `ttl_ledgers ≤ MAX_TTL_LEDGERS` (3,110,400)
- Expired proposals transitioned to `Expired` state

**Enforcement**:
- `approve_proposal()` checks: `env.ledger().sequence() ≤ proposal.expires_at`
- `execute_proposal()` checks: `env.ledger().sequence() ≤ proposal.expires_at`
- `create_proposal()` validates: `ttl_ledgers ≤ 3_110_400`

**Failure Mode**: If violated, stale proposals could be approved/executed indefinitely.

---

### L3: Quorum Requirement
**Invariant**: A proposal executes only if, at the execution ledger, distinct current-signer approvals ≥ current threshold.

**Properties**:
- `Passed` is derived/cached state and may be stale after a threshold change
- Execution-time condition: `approvals.len() ≥ current threshold`
- Distinct signers may continue to add approvals to a `Passed` proposal
- Raising the threshold immediately blocks proposals that no longer meet quorum, even if their stored status is `Passed`
- Lowering the threshold makes already-active proposals executable when their current approvals meet it
- A signer can revoke their own approval on an active or passed, unexpired proposal; quorum is recalculated after removal
- Duplicate approvals prevented: `if approvals.contains(caller) return AlreadyApproved`
- Execution eligibility is independent of the cached `Passed` status

**Enforcement**:
- `approve_proposal()` checks: `!approvals.contains(&caller)`
- `approve_proposal()` updates the cached status using the current threshold; it allows a stale `Passed` proposal to gather approvals after a threshold increase
- `revoke_approval()` removes the approval and its `ApprovalBinding`; it sets the status to `Active` below quorum and `Passed` at quorum
- `execute_proposal()` and each action in `batch_execute()` check the current approval count against the live threshold immediately before dispatch
- Threshold actions are evaluated against the pre-dispatch threshold, so a `SetThreshold` proposal is not blocked by its own effect

**Failure Mode**: If violated, proposals could pass with insufficient approvals or execute before passing.

---

### L4: Atomicity of Batch Execution
**Invariant**: Batch execution is all-or-nothing; if any action fails, all are rolled back.

**Properties**:
- Phase 1 (validation): All proposals validated, no storage changes
- Phase 2 (execution): Actions dispatched in order; on any failure, Soroban panic triggers rollback
- All nonces marked consumed only if all actions succeed
- Atomicity guaranteed by Soroban's transaction model

**Enforcement**:
- Validation phase performs no mutations
- Execution phase dispatches actions; if `dispatch_action()` returns error or panics, entire batch aborts
- Nonce consumption deferred to end of batch

**Failure Mode**: If violated, partial batch execution could leave system in inconsistent state.

---

### L5: Execution Timelock Enforcement
**Invariant**: A proposal in `Passed` status cannot be executed until `min_execution_delay` ledgers have elapsed since quorum was reached (`ledger >= passed_at + execution_delay`).

**Properties**:
- When quorum is reached, `passed_at` is recorded as current ledger sequence.
- Execution before `passed_at + execution_delay` is rejected with `TimelockNotElapsed`.
- Cancellation is permitted during the timelock window (`sequence < passed_at + execution_delay`) for signers to veto proposals before on-chain execution.
- Once the timelock window elapses, cancellation is rejected with `ProposalNotPassed`.
- Timelock applies equally to individual `execute_proposal` and `batch_execute`.
- Proposals updating `execution_delay` (e.g. `SetExecutionDelay(0)`) are subject to the timelock active when passed, preventing delay bypass attacks.

**Enforcement**:
- `approve_proposal()` records `ProposalPassedAt(id)` when transitioning to `Passed`.
- `execute_proposal()` and `batch_execute()` enforce `sequence >= passed_at + delay`.
- `cancel_proposal()` checks `sequence < passed_at + delay` when proposal is in `Passed` status.
- `create_proposal()` enforces `ttl_ledgers > delay`.

**Failure Mode**: If violated, malicious or compromised proposals could execute immediately without an emergency veto window.

---

## Execution Safety Invariants

### E1: Safe Retry for Failed Actions
**Invariant**: Failed actions do not consume nonces, enabling safe retry.

**Properties**:
- Nonce consumed only after successful `dispatch_action()`
- Failed dispatch does NOT set `ConsumedNonce(nonce)`
- Same proposal can be re-executed after transient failure

**Enforcement**:
- `execute_proposal()` only marks `ConsumedNonce` after `dispatch_action()` returns `Ok`
- If `dispatch_action()` returns `Err`, nonce remains unconsumed

**Failure Mode**: If violated, transient network errors could permanently block execution.

---

### E2: Idempotency via Nonce Consumption
**Invariant**: Once nonce is consumed, re-execution is rejected.

**Properties**:
- Idempotency check: `require(!storage.has(ConsumedNonce(nonce)))`
- Prevents double-execution of same proposal
- Combined with L1 (state immutability), provides defense-in-depth

**Enforcement**:
- `execute_proposal()` checks: `!storage.has(ConsumedNonce(nonce))`
- After successful dispatch: `storage.set(ConsumedNonce(nonce), true)`

**Failure Mode**: If violated, actions could execute multiple times.

---

### E3: Cross-Contract Dispatch Safety
**Invariant**: Cross-contract invocations (`InvokeContract`) preserve multisig security properties.

**Properties**:
- Target contract and function specified at proposal creation
- Payload hash binds the invocation arguments (I6)
- Target must implement required authorization checks
- Multisig does not grant bypass privileges

**Enforcement**:
- `dispatch_action()` for `InvokeContract` calls `env.invoke_contract(contract, fn_symbol, args)`
- Target is responsible for authorization; multisig enforces action atomicity only

**Failure Mode**: If violated, cross-contract calls could execute with insufficient authorization.

---

## Upgrade Governance Invariants

### U1: Upgrade Version Monotonicity
**Invariant**: Contract version must increase monotonically.

**Properties**:
- New version must satisfy: `new_version > current_version`
- Version only updates after successful WASM deployment
- Prevents rollback attacks via version confusion

**Enforcement**:
- `upgrade_propose()` checks: `new_version > CurrentVersion`
- `upgrade_execute()` updates version only after successful `env.deployer().update_current_contract_wasm()`

**Failure Mode**: If violated, rollback to older WASM could exploit old bugs.

---

### U2: Upgrade Timelock Requirement
**Invariant**: Upgrades cannot execute immediately; a mandatory delay enforces manual review window.

**Properties**:
- ETA computed: `eta_ledger = current_ledger + MIN_THRESHOLD_DELAY_LEDGERS` (600,000 ≈ 7 days)
- Execution only valid if: `current_ledger ≥ eta_ledger`
- Governs admin override capability

**Enforcement**:
- `upgrade_propose()` computes eta_ledger
- `upgrade_execute()` checks: `env.ledger().sequence() >= proposal.eta_ledger`

**Failure Mode**: If violated, critical bugs or compromises could propagate instantly.

---

### U3: Upgrade Quorum Requirement
**Invariant**: Upgrades require explicit quorum approval independent of general governance.

**Properties**:
- `RequiredApprovals` parameter captures quorum at proposal time (prevents race)
- Execution checks: `approvals.len() ≥ proposal.required_approvals`
- Approvers must be current approver set members (checked via `require_approver()`)

**Enforcement**:
- `upgrade_propose()` snapshots `required_approvals = CurrentRequiredApprovals`
- `upgrade_execute()` checks: `approvals.len() >= required_approvals`
- `upgrade_approve()` checks: `require_approver(&env, &caller)?`

**Failure Mode**: If violated, insufficient review could approve destructive upgrades.

---

### U4: Upgrade Expiry Window
**Invariant**: Upgrades expire if not executed within governance window.

**Properties**:
- Expiry time set: `expires_at = current_ledger + DEFAULT_PROPOSAL_EXPIRY_LEDGERS` (1,200,000 ≈ 14 days)
- Execution fails if: `current_ledger > expires_at`
- Ensures proposals don't stale indefinitely

**Enforcement**:
- `upgrade_propose()` sets expires_at
- `upgrade_execute()` checks: `env.ledger().sequence() <= proposal.expires_at`

**Failure Mode**: If violated, ancient upgrade proposals could be executed after community moved on.

---

### U5: Multisig Self-Upgrade (`UpgradeSelf`)
**Invariant**: The multisig can upgrade its own WASM only through a
sufficiently delayed, full-quorum proposal, and only as the final effect of a
transaction.

**Properties**:
- `ProposalAction::UpgradeSelf(BytesN<32>)` is the only action that calls
  `env.deployer().update_current_contract_wasm`.
- `create_proposal` rejects `UpgradeSelf` with `InvalidDelay` when the
  configured execution delay is below `MIN_UPGRADE_THRESHOLD_DELAY_LEDGERS`
  (600,000 ledgers); the action carries no separate delay.
- Execution requires the live threshold quorum and the normal timelock; dispatch
  re-checks that the live delay is still at least the upgrade minimum.
- `batch_execute` rejects `UpgradeSelf` with `InvalidAction`.
- `action_hash` covers the variant and WASM hash, so approvals bind to the exact
  hash.
- On success `ContractVersion` increments (exposed via `version()`) and an
  `Upgraded { wasm_hash, version }` event is emitted. Signers, threshold,
  execution delay, and pending proposals live in persistent storage and survive
  the upgrade.

**Enforcement**:
- `create_proposal()` checks the configured delay for `UpgradeSelf`.
- `batch_execute()` phase 1 rejects `UpgradeSelf`.
- `dispatch_action()` re-checks the delay, calls
  `update_current_contract_wasm`, increments `ContractVersion`, and emits
  `Upgraded`.

**Failure Mode**: If violated, the multisig could swap its WASM without the
mandatory review window, hide the upgrade inside a batch, or approve one WASM
hash while executing another.

---

## Invariant Verification

### Automated Testing Strategy

All invariants are verified through:

1. **Unit Tests**: Each invariant tested in isolation with normal and adversarial inputs
   - Files: `invariants_test.rs`
   - Coverage: All 4 initialization states, all 12 state transitions, all 14 bounds checks

2. **Integration Tests**: Invariants verified across multiple operations
   - Files: `batch_execute_test.rs`, `upgrade_e2e_test.rs`
   - Coverage: Combined invariants under realistic scenarios

3. **Boundary Tests**: Edge cases at invariant limits
   - Files: `bounds.rs`, `batch_execute_test.rs`, `timelock_test.rs`, `signer_shrink_guard_test.rs`
   - Coverage: Max batch size, max signer set, max TTL, threshold edges

4. **Adversarial Tests**: Attempts to violate invariants
   - Files: `*_test.rs` with "adversarial" or "malicious" prefixes
   - Coverage: Nonce overflow, ID overflow, replay attacks, authorization bypass

5. **Property Tests**: Generative testing of invariants
   - Tool: Proptest (if available)
   - Coverage: Random proposal sequences, signer rotations, batch operations

### Runtime Assertion Strategy

Critical invariants have runtime checks:

```rust
// Example: Verify I1 (initialization uniqueness)
pub fn initialize(env: Env, signers: Vec<Address>, threshold: u32) -> Result<(), MultisigError> {
    assert!(!env.storage().persistent().has(&MultisigDataKey::Signers),
            "I1 VIOLATED: Already initialized");
    // ... rest of implementation
}

// Example: Verify I3 (monotonic nonces)
fn execute_proposal(env: Env, id: u64, payload_hash: Bytes) -> Result<(), MultisigError> {
    let nonce = fetch_proposal_nonce(&env, id)?;
    assert!(!env.storage().persistent().has(&MultisigDataKey::ConsumedNonce(nonce)),
            "E2 VIOLATED: Nonce already consumed");
    // ... rest of implementation
}
```

### Verification Checklist

- [ ] I1: Initialization state validated by tests
- [ ] I2: Monotonic proposal IDs verified in `create_proposal` tests
- [ ] I3: Monotonic nonces verified in `execute_proposal` and retry tests
- [ ] I4: Signer set rotation guard tested in `signer_shrink_guard_test.rs`
- [ ] I5: Approval binding domain separation verified in `approval_binding_test.rs`
- [ ] I6: Payload hash binding tested in `batch_execute_test.rs`
- [ ] A1: Signer membership tested in all approval tests
- [ ] A2: Dual authorization tested in `approval_binding_test.rs`
- [ ] A3: Threshold membership tested in `quorum_edge_test.rs`
- [ ] L1: State transitions verified in `cancel_proposal_test.rs`
- [ ] L2: Expiry guard tested in boundary tests
- [ ] L3: Quorum requirement tested in `quorum_edge_test.rs`
- [ ] L4: Batch atomicity tested in `batch_execute_test.rs`
- [ ] E1: Safe retry tested in `replay_protection_test.rs`
- [ ] E2: Idempotency tested in `replay_protection_test.rs`
- [ ] E3: Cross-contract safety tested in `execution_router_test.rs`
- [ ] U1-U4: Upgrade invariants tested in `upgrade_governance_test.rs`
- [ ] U5: Multisig self-upgrade invariants tested in `self_upgrade_test.rs`

---

## Summary

The multisig governance system enforces 21 explicit invariants covering:
- **Core State** (I1-I6): Initialization, proposal IDs, nonces, signer rotation, bindings
- **Authorization** (A1-A3): Membership, dual auth, threshold consistency
- **Proposal Lifecycle** (L1-L4): State machine, expiry, quorum, batch atomicity
- **Execution Safety** (E1-E3): Retry safety, idempotency, cross-contract dispatch
- **Upgrade Governance** (U1-U4): Version monotonicity, timelocks, quorum, expiry

These invariants ensure the system is resilient against:
- Replay attacks (cross-proposal and cross-contract)
- Authorization bypass (identity forgery, scope escape)
- State corruption (partial execution, double-execution)
- Upgrade attacks (version confusion, premature execution)
