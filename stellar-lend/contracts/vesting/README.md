# Vesting Contract (stellarlend-vesting)

This contract implements on-ledger vesting for tokens with a configurable cliff, linear vesting duration, and administrative revocation. Unvested tokens are clawed back to a designated treasury address upon revocation.

## On-Ledger Interface

- `cliff_seconds` prevents any claims until `now >= start + cliff_seconds`.
- Linear vesting after the cliff over `duration_seconds`.
- Multiple schedules can be recorded for the same `grantee`.
- `get_grants(grantee)` returns every schedule currently recorded for that grantee.
- `total_locked()` returns the aggregate locked supply tracked across all grants.
- `claim(grantee, now)` advances that grantee's schedules to `now`, decreases `total_locked()` by newly vested amounts, and transfers the newly claimable balance.
- `claim_grant(grantee, index)` claims only the zero-based indexed grant, using that grant's pause snapshot.
- `claimable_total(grantee, now)` view function returning the sum of claimable amounts across all grants without mutating state.
- `revoke(grantee)` callable only by admin; it advances that grantee's schedules to `now`, transfers any still-locked amount to the treasury sink, and removes the revoked schedules from the aggregate locked supply.
- `revoke_grant(caller, grantee, index)` callable only by the stored admin; it revokes only the zero-based indexed grant and transfers its unvested amount to treasury.

## Authorization Model

Every privileged entrypoint enforces signature checks via `require_auth()` on the stored admin address.

| Entrypoint | Required Signer | Description |
| --- | --- | --- |
| `initialize(admin, treasury, token)` | `admin` | Initial contract configuration |
| `add_grant(caller, grantee, ...)` | `caller` (must equal stored admin) | Creates linear vesting schedule and deposits tokens |
| `add_grant_milestone(caller, grantee, ...)` | `caller` (must equal stored admin) | Creates milestone schedule and deposits tokens |
| `revoke(caller, grantee)` | `caller` (must equal stored admin) | Revokes unvested tokens and transfers them to treasury |
| `revoke_grant(caller, grantee, index)` | `caller` (must equal stored admin) | Revokes one indexed grant and transfers its unvested tokens to treasury |
| `accelerate_grant(caller, grantee)` | `caller` (must equal stored admin) | Immediately vests all unvested tokens |
| `transfer_grant(caller, from, to)` | `caller` (must equal stored admin) | Transfers grant schedules from one address to another |
| `pause(caller)` | `caller` (must equal stored admin) | Pauses vesting claims and schedule mutations |
| `resume(caller)` | `caller` (must equal stored admin) | Resumes contract operations |
| `set_treasury(caller, new_treasury)` | `caller` (must equal stored admin) | Updates treasury clawback address |
| `upgrade(caller, new_wasm_hash)` | `caller` (must equal stored admin) | Replaces the contract code in place; rejected while paused |
| `propose_admin(new_admin, ttl_secs)` | Current stored admin | Proposes a new contract administrator |
| `accept_admin()` | `pending_admin` | Accepts pending admin handover |
| `cancel_admin_proposal()` | Current stored admin | Cancels active admin handover proposal |
| `claim(grantee)` / `claim_grant(grantee, index)` / `claim_partial` | `grantee` | Claims vested tokens to the grantee |

## Aggregate Claim Semantics

A grantee may hold multiple grants simultaneously. Both `claim` and `claimable_total` operate on all grants atomically:

- `claim` syncs each grant to `now`, sums claimable amounts across all non-revoked grants, and transfers the total in a single transaction.
- `claimable_total` computes the same sum without mutating state, allowing indexers to read aggregate claimable in one call.
- After `claim`, `total_locked` is decremented by the sum of newly vested amounts (not the claimed amount), preserving the invariant that locked tokens are those not yet vested.

`total_locked()` is maintained incrementally during `add_grant`, `claim`, and `revoke`; it is not recomputed by scanning all stored schedules.

## Indexed Grant Operations

Grant indexes are zero-based positions in the vector returned by
`get_grants(grantee)`. `claim_grant` and `revoke_grant` return
`GrantNotFound` when the index is outside that vector. A grant can only be
revoked once; a repeated indexed revocation returns `AlreadyRevoked`.
Indexed operations apply the same per-grant pause offset as aggregate
operations. A successful `claimed_grant` or `revoked_grant` event includes the
grantee and index in its topics and the affected amount in its data.

See unit tests in `src/lib.rs`, `src/vesting_views_test.rs`, and `src/vesting_doc_example_test.rs` for expected behavior and examples.

For the full schedule math, cliff semantics, and revoke split with a worked example, see [`VESTING_MATH.md`](./VESTING_MATH.md).

## Admin And Treasury Rotation Runbook

Vesting schedules can run for years, so the admin key and treasury multisig
must be rotatable without redeploying the contract. The token address remains
immutable.

### Roles

- **Admin** – may add/accelerate/transfer/revoke grants, pause/resume, propose
  a successor, cancel a proposal, and change the treasury.
- **Pending admin** – the proposed successor. It has no powers until it accepts.
- **Treasury** – receives unvested tokens when `revoke` is called. It does not
  authorize anything.

`MAX_ADMIN_PROPOSAL_TTL` is 30 days (2,592,000 seconds).

### Rotate the admin (two-step, recommended)

1. From the current admin key, propose the successor. `ttl_secs` must be
   non-zero; values above the 30-day cap are clamped. Re-proposing replaces
   any earlier proposal.

   ```sh
   stellar contract invoke --id <VESTING_ID> --source <CURRENT_ADMIN> -- \
     propose_admin --new_admin <NEW_ADMIN> --ttl_secs 86400
   ```

   This emits `admin_proposed` with the current admin, the pending admin, and
   the expiry timestamp. Verify it with `get_pending_admin`.

2. From the **new** admin key, accept before the proposal expires.

   ```sh
   stellar contract invoke --id <VESTING_ID> --source <NEW_ADMIN> -- \
     accept_admin
   ```

   This emits `admin_changed` with the old and new admin and clears the
   pending slot. `get_admin` returns the new admin immediately; the old admin
   is unauthorized for every admin entrypoint.

3. If the successor was mistyped or the handover is no longer wanted, the
   current admin cancels it before acceptance:

   ```sh
   stellar contract invoke --id <VESTING_ID> --source <CURRENT_ADMIN> -- \
     cancel_admin_proposal
   ```

   This emits `admin_proposal_cancelled`. A subsequent `accept_admin` fails
   with `NoPendingAdmin`.

An expired proposal cannot be accepted (`AdminProposalExpired`); the current
admin can cancel it or simply propose a replacement.

### Rotate the treasury

The admin can point future clawbacks at a new treasury at any time:

```sh
stellar contract invoke --id <VESTING_ID> --source <ADMIN> -- \
  set_treasury --caller <ADMIN> --new_treasury <NEW_MULTISIG>
```

This emits `treasury_changed` with the old and new addresses. `revoke` reads
this value at call time, so the next revocation sends unvested tokens to the
new treasury. The vesting contract's own address is rejected
(`InvalidTreasury`) to keep clawbacks from looping back into the vault.

### Views

- `get_admin() -> Option<Address>`
- `get_pending_admin() -> Option<(Address, u64)>` – proposed address and expiry
  (ledger timestamp).
- `get_treasury() -> Option<Address>`

### Failure modes

| Error | Meaning |
| --- | --- |
| `NoPendingAdmin` | `accept_admin`/`cancel_admin_proposal` called with no proposal |
| `AdminProposalExpired` | acceptance attempted at or after the expiry timestamp |
| `InvalidAdminProposal` | proposed the current admin, or `ttl_secs == 0` |
| `InvalidTreasury` | treasury set to the vesting contract itself |
| `Unauthorized` | caller is not the stored admin |

Acceptance is signed by the pending admin, so a mistyped or compromised
proposal cannot take effect unless that address also signs. Keep the pending
admin's key offline until the handover window.

## Contract Upgrades

`upgrade(caller, new_wasm_hash)` swaps the contract code in place. The contract
address, every storage entry, and the token balance stay where they are, so no
grant migration is needed.

- Only the stored admin may call it; anyone else gets `Unauthorized`.
- It is rejected with `ContractPaused` while the contract is paused.
- The WASM must already be uploaded; an unknown hash aborts the whole call.
- `version() -> u32` starts at `1` and increases by one on each upgrade. It
  counts upgrades of this deployment and is not read from the new WASM.
- Each upgrade emits `upgraded` with `old_version`, `new_version`, and
  `wasm_hash`.

There is no timelock or multi-approver flow: the admin key alone can replace
the code that controls all locked tokens. Hold it in a multisig account.

Deployments made before this entrypoint existed cannot be upgraded in place.
The new WASM must itself export `upgrade`, or later upgrades become impossible.

The operator runbook is in
[`docs/upgrade_playbook.md`](../../../docs/upgrade_playbook.md#vesting-contract-upgrades).

### Storage layout compatibility

New code reads the entries written by old code. Every release must follow these
rules:

1. **`VestingKey` is append-only.** Add new variants at the end. Never rename,
   remove, or reorder a variant, change its payload, or reuse a retired name.
   Keys are stored by variant name, so a rename orphans existing entries.
2. **Do not change the fields of `Grant`.** Never reorder, rename, remove,
   retype, or add a field. Structs are stored as maps keyed by field name and
   decoding requires an exact match, so even an added `Option` field makes
   existing grants unreadable. Put new per-grant data under a new `VestingKey`,
   as `GrantPauseSnapshots` does.
3. **`VestingSchedule` is append-only.** It is embedded in `Grant`, so its
   existing variants and payloads are frozen too.
4. **Keep value types and meaning.** For example, `TotalLocked` stays an `i128`
   and timestamps stay `u64` seconds.
5. **Default missing keys.** Code that introduces a key must handle its absence,
   because `initialize` does not run again after an upgrade.
6. **`VestingError` codes are append-only.** They are not stored, but clients
   depend on the numeric values.

### Testing upgrades

```sh
cd stellar-lend
cargo test -p stellarlend-vesting upgrade

# Runs the compiled contract through an upgrade; needs the release WASM.
cargo build --release --target wasm32v1-none -p stellarlend-vesting
cargo test -p stellarlend-vesting upgrade -- --ignored
```
