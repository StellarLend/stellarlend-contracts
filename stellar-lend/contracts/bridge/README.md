# Bridge crate

This crate implements a minimal, auditable validator-set rotation primitive for a cross-chain bridge.

Key features
- `Bridge` struct with an `epoch` counter, authenticated `admin`, and validator set
- `initialize(admin, validators, bridge_id)` is one-shot (`AlreadyInitialized`) and requires `admin.require_auth()`, atomically binding the admin and initial validator set on deployment (there is no separate `set_admin` entrypoint)
- `rotate_validators(new_set, epoch, proofs)` requires a quorum proof from the *current* validator set and advances the epoch atomically
- `validate_inbound_epoch(signed_epoch)` rejects messages signed by retired epochs (signed_epoch < current epoch)
- `set_inbound_cap(caller: Address, max_per_window: i128, window_size: u64)` / `consume_inbound_message(source: SourceDomain, nonce: u64, amount: i128)` enforce a configurable, rolling-ledger-time cap on cumulative inbound value via internal admission (`admit_inbound_internal` using `env.ledger().timestamp()`). The setter requires the admin and starts the window at the current ledger timestamp. **Fail-closed by default**: a fresh `Bridge` admits no inbound value until a cap is explicitly configured. Remaining capacity can be queried via `get_inbound_window_remaining()`.
- `set_outbound_cap(caller: Address, max_per_window: i128, window_size: u64)` / `send(...)` apply the same internal ledger-time window model (`admit_outbound_internal`) to outbound value, with remaining capacity exposed via `get_outbound_window_remaining()`. No public `admit_*` entrypoints are exported.
- `set_allowed_token(caller: Address, token: Address, allowed: bool)` / `is_token_allowed(token: Address) -> bool` manage and query the outbound token allow-list. The view returns `false` for never-configured or disallowed tokens; setting `allowed = true` writes `BridgeDataKey::AllowedToken(token)` with `ttl::set_persistent`, setting `allowed = false` removes the key, and every update emits the typed `AllowedTokenSet` `#[contractevent]` (topic `("allowed_token_set", token)`, data `allowed`).
- See [`SECURITY_NOTES.md`](./SECURITY_NOTES.md) for the authoritative roles-and-authorization table and the full threat model.

## Documentation Index

| Document | Description |
|---|---|
| [ROTATION_PROTOCOL.md](./ROTATION_PROTOCOL.md) | Sequenced validator-set rotation flow, signed payload, quorum math, and inbound epoch handling |
| [SECURITY_NOTES.md](./SECURITY_NOTES.md) | **Authoritative roles and authorization table for every public bridge entrypoint**, plus validator rotation and cap security rationale |
| [INBOUND_WINDOW_TUNING.md](./INBOUND_WINDOW_TUNING.md) | Rolling-window cap algorithm and operator parameter-selection guide |
| [QUORUM_PROOF_BOUNDS.md](./QUORUM_PROOF_BOUNDS.md) | Quorum-proof vector size and duplicate-signer DoS bounds |
| [WINDOW_GUARD.md](./WINDOW_GUARD.md) | Window-boundary guard rationale for zero windows, clock rollback, and overflow |
| [EPOCH_INVARIANTS.md](./EPOCH_INVARIANTS.md) | Epoch monotonicity and retired-validator replay invariants |
| [VALIDATORSET_INVARIANTS.md](./VALIDATORSET_INVARIANTS.md) | Validator-set deduplication and quorum threshold invariants |
| [EVENTS.md](./EVENTS.md) | Versioned `#[contractevent]` schemas, topics, and migration mapping from legacy tuples |

Design notes
- Validator public keys are stored as raw bytes to keep on-disk/state serialization simple and unambiguous.
- Quorum threshold is a supermajority > 2/3 of current validators.
- Signatures are over a canonical, domain-separated payload: `bincode((QUORUM_PROOF_DOMAIN, bridge_id, new_set_bytes_vec, epoch))` — this binds the purpose, bridge instance, epoch, and proposed set.
- This crate is intentionally standalone (off-chain validator/quorum verification logic) and is not a member of the parent Soroban workspace; run `cargo test` from this directory.

See `src/lib.rs` for implementation and unit tests.

## Fee-Conservation Property (Issue #1137)

Every bridge deposit and withdraw must satisfy **value conservation**: no satoshi
is created or destroyed by the fee deduction.

### Formula

```
fee      = ⌊ amount × fee_bps / 10_000 ⌋   (floor division)
credited = amount − fee
```

### Invariants

| ID | Invariant |
|----|-----------|
| C-1 | `credited + fee == amount` for every transfer |
| C-2 | `accrued = Σ fee_i` — protocol accrual equals the running sum of individual fees |
| C-3 | `fee_bps = 0` → `fee = 0`, `credited = amount` |
| C-4 | Zero or negative amounts are rejected |
| C-5 | `fee ≤ amount` always (even at `fee_bps = 10_000`) |
| C-6 | deposit → withdraw round-trip: `final_out + total_accrued == amount_in` |

### Worked Example (`amount = 1 000`, `fee_bps = 300`)

```
fee      = ⌊ 1 000 × 300 / 10 000 ⌋ = ⌊ 30.0 ⌋ = 30
credited = 1 000 − 30 = 970
check:   970 + 30 = 1 000  ✓
```

### Rounding Note

Floor division means the protocol always rounds in its own favour. A dust
amount (e.g. `amount = 1, fee_bps = 9_999`) rounds the fee down to 0, so the
user is never overcharged relative to exact arithmetic.

See `stellar-lend/contracts/lending/src/bridge_fee_test.rs` for the full
property-based and deterministic test suite.

## Two-step bridge admin rotation

The current admin calls `propose_admin(caller, new_admin)` and the pending address
calls `accept_admin(new_admin)`, each authorizing its own invocation. The proposal
expires at `ledger.timestamp() + ADMIN_PROPOSAL_TTL_SECS` (604800 seconds / seven
days). Acceptance at or after expiry fails; just before expiry is allowed.
Timestamp overflow and proposals to the current admin or bridge itself are
rejected. Addresses may be accounts or authorizing multisig contracts.

`cancel_admin_proposal(caller)` is current-admin-only and works for expired
proposals too. `get_pending_admin()` returns `Option<(Address, u64)>`, including
expired proposals until cancellation/replacement. A fresh proposal replaces the
previous one; the former pending address loses its ability to accept.

The current admin keeps all authority until acceptance. Successful acceptance
changes only the admin, consumes the pending slot and immediately rejects the old
admin on privileged operations. Validator configuration, nonces, escrow and
initialization are unchanged. Rotation does not recover control if the current
admin cannot authorize a proposal.

Typed `#[contractevent]` events use these topics and map data:

| Topics | Data |
| --- | --- |
| `(admin_proposed, current_admin)` | `pending_admin`, `expires_at` |
| `(admin_accepted, old_admin)` | `new_admin` |
| `(admin_cancelled, admin)` | `pending_admin` |

`BridgeDataKey::PendingAdmin` is an additive persistent `(Address, u64)` entry,
written with the shared `ttl::set_persistent` policy. Existing deployments need
no state migration; absent pending state reads as `None`. Expiry uses seconds,
independently of storage rent TTL measured in ledgers.

New error codes are appended without changing codes 1-35: `NoPendingAdmin=36`,
`AdminProposalExpired=37`, `InvalidAdminProposal=38`, `NotPendingAdmin=39`.

Validation: `cd stellar-lend && cargo test -p stellarlend-bridge admin_rotation`.
See [the authorization table](SECURITY_NOTES.md#roles-and-authorization).
