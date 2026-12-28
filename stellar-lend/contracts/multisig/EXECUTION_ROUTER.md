# Multisig Execution Router

## Overview

The execution router turns `execute_proposal` from a status flip into a real,
typed dispatch.  A `ProposalAction` enum is stored on every `Proposal` and
dispatched to the matching on-chain handler when the proposal passes quorum and
is executed.

## Action Taxonomy

| Variant | Fields | Effect |
|---------|--------|--------|
| `SetThreshold` | `u32` | Updates the minimum approval count for future proposals |
| `RotateSigners` | `Vec<Address>` | Replaces the entire signer set |
| `InvokeContract` | `Address, Symbol, Vec<Val>` | Cross-contract call to a lending upgrade entrypoint |
| `SetExecutionDelay` | `u32` | Updates the minimum execution delay (in ledgers) between quorum and execution |
| `UpgradeSelf` | `BytesN<32>` | Upgrades the multisig's own WASM via `env.deployer().update_current_contract_wasm`; increments `version()` and emits `Upgraded` |

## Security Properties

1. **Payload-hash binding** – The `payload_hash` committed at creation is
   checked again at execution, preventing the action from being swapped between
   approval and execution.
2. **Quorum guard** – Execution is rejected unless the proposal is in `Passed`
   status (i.e. it has collected at least `threshold` distinct signer approvals).
3. **Execution Timelock Guard** – Proposals cannot be executed before `passed_at + execution_delay` ledgers have elapsed. If attempted earlier, execution reverts with `TimelockNotElapsed`. Proposals modifying execution delay are self-governed and cannot bypass the active delay.
4. **Emergency Cancellation Window** – Signers may cancel a `Passed` proposal during the delay window before execution becomes unlocked. Once the timelock elapses, cancellation is rejected.
5. **Expiry guard** – A proposal past its `expires_at` ledger is automatically
   marked `Expired` and cannot be executed.
6. **Idempotency guard** – A proposal in `Executed` or `Cancelled` state panics
   on re-execution attempts.
7. **Self-upgrade delay guard** – `UpgradeSelf` carries only the new WASM hash.
   `create_proposal` rejects it with `InvalidDelay` unless the configured
   execution delay is at least `MIN_UPGRADE_THRESHOLD_DELAY_LEDGERS` (600,000
   ledgers), and dispatch re-checks the live delay so a later
   `SetExecutionDelay` cannot lower it below that minimum. The action hash
   covers the variant and WASM hash.
8. **Batch rejection** – `batch_execute` rejects any proposal carrying
   `UpgradeSelf` with `InvalidAction`; an upgrade must be the last effect of a
   transaction and is only executable through `execute_proposal`.

## Cross-Contract Failure Semantics

`ProposalAction::InvokeContract` dispatches to the target contract via
`env.invoke_contract`. Because Soroban aborts and rolls back the entire
invocation on any uncaught trap, all three target failure modes behave
identically with respect to multisig state:

| Target Failure Mode | Error Surfaced to `try_execute_proposal` / `try_batch_execute` | Proposal Status | Nonce Consumed | Events Emitted |
|---------------------|----------------------------------------------------------------|-----------------|----------------|----------------|
| Target returns `#[contracterror]` (code `N`) | `Err(Err(InvokeError::Contract(N)))` (or decoded `MultisigError` if `N` collides) | Unchanged (`Passed`) | `false` | None |
| Target panics | `Err(Err(InvokeError::Abort))` | Unchanged (`Passed`) | `false` | None |
| Target exceeds CPU/memory budget | `Err(Err(InvokeError::Abort))` | Unchanged (`Passed`) | `false` | None |

- **Retryability (`execute_proposal`)**: Because `ConsumedNonce` and
  `ProposalStatus::Executed` are only persisted *after* `dispatch_action`
  succeeds, a reverted cross-contract call leaves the proposal in `Passed`
  status with its nonce unconsumed. The proposal remains executable until it
  expires or is cancelled.
- **Batch atomicity (`batch_execute`)**: Batch execution is strictly
  all-or-nothing. If any proposal in the batch fails during cross-contract
  dispatch, Soroban rolls back all earlier proposals' target side-effects,
  status transitions, nonce consumption, and events, leaving every proposal in
  the batch in `Passed` status with unconsumed nonces and no
  `BatchExecutedEvent` emitted.

## Worked Dispatch Example

```
1. Signer A calls create_proposal(
       action = InvokeContract(InvokeContractParams {
           contract  = <lending-upgrade-addr>,
           fn_symbol = Symbol::new(&env, "upgrade_execute"),
           args_hash = sha256(abi_encode(new_wasm_hash)),
       }),
       payload_hash = sha256(abi_encode(action)),
       ttl_ledgers  = 1000,
   )  →  proposal_id = 0

2. Signer A calls approve_proposal(id = 0)   // 1 of 2 required
3. Signer B calls approve_proposal(id = 0)   // 2 of 2 → status Passed

4. Signer A calls execute_proposal(
       id           = 0,
       payload_hash = sha256(abi_encode(action)),   // must match step 1
   )
   // Router dispatches env.invoke_contract(lending-upgrade-addr, "upgrade_execute", [])
   // Emits ProposalExecutedEvent { id: 0, action_kind: "InvokeContract", ok: true }
```
