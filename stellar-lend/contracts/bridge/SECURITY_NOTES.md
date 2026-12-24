# Security Notes — Bridge Validator Rotation

## Roles and authorization

This table covers every public `pub fn` in [`src/lib.rs`](./src/lib.rs). `advance_epoch` is test-only and is not exported in production WASM.

Caller categories: **admin** requires `require_auth()` plus a match against stored admin state; **guardian signature** requires the stored guardian key to verify a domain-separated, nonce-bound signature; **validator quorum** requires a threshold proof from the current active validator set; **anyone** performs no role/signature check unless a specific argument also has separate authorization.

Entries marked **KNOWN GAP** are currently unauthenticated. Their presence here is deliberately descriptive and must not be read as a safety claim.

| Entry point | Caller requirement | State changed | Error returns |
|---|---|---|---|
| `bump` | Anyone | Bridge instance and persistent TTLs | SDK traps |
| `bump_source_domain` | Anyone | Source registration and inbound-nonce TTLs | SDK traps |
| `bump_consumed_message` | Anyone | Consumed-message marker TTL | SDK traps |
| `next_outbound_nonce` | Contract-address authorization only (`env.current_contract_address().require_auth()`); **KNOWN GAP** for intended external-caller policy | Allocates/increments outbound nonce | `NonceOverflow` |
| `peek_outbound_nonce` | Anyone, read-only | None | None |
| `set_allowed_token` | Admin | Allowed-token flag | `NotAdmin` |
| `get_escrowed` | Anyone, read-only | None | None |
| `send` | Sender `require_auth()`; anyone may send an allowed token | Escrow, outbound window total, nonce, event | `InvalidAmount`, `RecipientEmpty`, `RecipientTooLong`, `TokenNotAllowed`, `OutboundCapExceeded`, `NonceOverflow`; SDK transfer errors |
| `initialize` | Admin `require_auth()`; one-time only | Admin address, validator set, bridge ID, epoch | `AlreadyInitialized`, `ValidatorSetTooSmall` |
| `set_guardian` | **KNOWN GAP: anyone, unauthenticated** ([guardian pause security](./VALIDATOR_PAUSE.md)) | Stored guardian public key | None |
| `get_guardian` | Anyone, read-only | None | None |
| `get_guardian_nonce` | Anyone, read-only | None | None |
| `guardian_action_payload` | Anyone, payload construction | None | None |
| `set_max_churn` | **KNOWN GAP: anyone, unauthenticated** ([churn security gap](./VALIDATORSET_INVARIANTS.md)) | Maximum churn or removes limit at zero | None |
| `get_admin` | Anyone, read-only | None | None |
| `propose_admin` | Current admin `require_auth()` | Replaces pending address/expiry; emits `admin_proposed` | `NotAdmin`, `InvalidAdminProposal` |
| `accept_admin` | Pending address `require_auth()` before exclusive timestamp expiry | Updates admin, removes pending proposal; emits `admin_accepted` | `NoPendingAdmin`, `NotPendingAdmin`, `AdminProposalExpired`, `NotAdmin` |
| `cancel_admin_proposal` | Current admin `require_auth()` | Removes pending proposal (including expired); emits `admin_cancelled` | `NotAdmin`, `NoPendingAdmin` |
| `get_pending_admin` | Anyone, read-only | None | None |
| `register_source_domain` | Admin | Source-domain registration/count | `NotAdmin`, `SourceDomainLimitReached` |
| `unregister_source_domain` | Admin | Removes source-domain registration/count | `NotAdmin` |
| `is_source_registered` | Anyone, read-only | None | None |
| `consume_inbound_message` | Validator quorum (`verify_quorum` over `inbound_message_payload(source, nonce, epoch, amount)`) + active epoch (`validate_inbound_epoch`) + registered source + window cap | Consumed marker, inbound nonce, inbound window total, event | `UnregisteredSource`, `RetiredEpoch`, `InvalidEpoch`, `MessageAlreadyConsumed`, `UnexpectedNonce`, `EmptyProofs`, `ProofVectorTooLarge`, `DuplicateProofSigner`, `SignerNotInValidatorSet`, `InsufficientQuorum`, `InboundCapExceeded`, `WindowTotalOverflow`, `NonceOverflow` |
| `is_message_consumed` | Anyone, read-only | None | None |
| `next_inbound_nonce` | Anyone, read-only | None | None |
| `compute_message_id` | Anyone, read-only | None | None |
| `active_validator_count` | Anyone, read-only | None | None |
| `effective_threshold` | Anyone, read-only | None | None |
| `is_paused` | Anyone, read-only | None | None |
| `is_active_validator` | Anyone, read-only | None | None |
| `get_epoch` | Anyone, read-only | None | None |
| `inbound_message_payload` | Anyone, payload construction (`INBOUND_MSG_DOMAIN \||| bridge_id \||| source_hash \||| epoch \||| nonce \||| amount`) | None | None |
| `quorum_proof_payload` | Anyone, payload construction | None | None |
| `rotate_validators` | Validator quorum | Validator set, epoch, paused set | `InvalidEpoch`, `DuplicateValidatorKey`, `ValidatorSetTooSmall`, `ValidatorSetTooLarge`, `WindowTotalOverflow`, `ChurnLimitExceeded`, `EmptyProofs`, `ProofVectorTooLarge`, `DuplicateProofSigner`, `SignerNotInValidatorSet`, `InsufficientQuorum` |
| `validate_inbound_epoch` | Anyone, read-only validation | None | `RetiredEpoch`, `InvalidEpoch` |
| `pause_validator` | Guardian signature | Validator pause state, guardian nonce | `NoGuardianConfigured`, `UnknownValidator`, `AlreadyPaused`, `PauseWouldBreakQuorum`, `NonceOverflow`; signature verification error |
| `unpause_validator` | Guardian signature | Validator pause state, guardian nonce | `NoGuardianConfigured`, `UnknownValidator`, `NotPaused`, `NonceOverflow`; signature verification error |
| `set_inbound_cap` | Admin | Inbound cap, window size/start, inbound total reset | `NotAdmin`, `InboundCapExceeded`, `InvalidWindowSize` |
| `admit_inbound` | Anyone; intended inbound-processing caller | Rolls inbound window and accumulates admitted value | `InboundCapExceeded`, `InvalidWindowSize`, `WindowTotalOverflow` |
| `set_outbound_cap` | Admin | Outbound cap, window size/start, outbound total reset | `NotAdmin`, `OutboundCapExceeded`, `InvalidWindowSize` |
| `admit_outbound` | Anyone; `send` calls it after sender authorization | Rolls outbound window and accumulates admitted value | `OutboundCapExceeded`, `InvalidWindowSize`, `WindowTotalOverflow` |
| `advance_epoch` | Test-only, unauthenticated; production code excludes this entrypoint | Advances epoch once | Epoch overflow trap in test code |

> Authorization status describes the implementation in `src/lib.rs`. Known gaps are not mitigated by this documentation and no off-chain assumption should treat these entrypoints as role-protected.
>
> **Deployment note:** `initialize(admin, validators, bridge_id)` atomically authenticates and stores the admin together with the initial validator set. There is no public `set_admin` entrypoint (preventing deployment-to-admin-setup front-running); `BridgeError::AdminAlreadySet` (code `35`) remains reserved.

Threat model and mitigations

- Operator key compromise: Rotation requires a quorum proof signed by the *current* validator set. An operator private key compromise (single key) cannot rotate the set unless a quorum of current validators collude.
- Replay and downgrade: The `epoch` counter prevents accepting messages signed by retired validator sets (any signed_epoch < current epoch is rejected). Rotation requires epoch == current_epoch + 1, preventing out-of-order rotations.
- **Not-yet-active validator sets (#1147)**: `validate_inbound_epoch` also rejects any `signed_epoch > current_epoch` (see the dedicated section below). A naive lower-bound-only check would let an attacker pre-collect a message valid under a not-yet-rotated validator set and replay it once that future epoch actually arrives; the upper bound closes that window.
- Signature binding: The proof signs the serialized tuple `(new_set_bytes_vec, epoch)`, binding the new validator set to the specific epoch.

Implementation notes

- Quorum: uses strict supermajority (floor(2n/3)+1). This should be chosen to match protocol requirements; adjust if BFT tolerance differs.
- Serialization: validators stored as `Vec<Vec<u8>>` (raw public key bytes) to ensure deterministic encoding and avoid cross-crate serde issues.
- Atomicity: `rotate_validators` performs proof verification before swapping validators and advancing the epoch.
- **Validator-set size bounds**: Before verifying the quorum proof, `rotate_validators` validates that the deduplicated count of the incoming `new_set` lies within [`MIN_VALIDATORS`, `MAX_VALIDATORS`] (currently 3 and 32 respectively). Duplicate public keys are rejected outright — a set that relies on dedup to meet its size bound always indicates an operator error.

### Guardian Action Security

Guardian pause and unpause signatures are bound via domain separation (`GUARDIAN_ACTION_DOMAIN`), contract address, bridge ID, epoch, and a monotonic guardian nonce (`GuardianNonce`). This prevents cross-deployment replays, signature replaying after state changes, and action substitution.

### Validator-set size bounds

`rotate_validators` enforces two pre-proof checks on every `new_set`:

1. **Size bounds**: the deduplicated validator count must be ≥ `MIN_VALIDATORS` (3) and ≤ `MAX_VALIDATORS` (32).
   - A 1‑ or 2‑validator set produces a supermajority threshold of 1 or 2 — too few for meaningful fault tolerance.
   - An empty set produces `threshold() = 1` over zero validators — an un‑securable state.
2. **Duplicate-key rejection**: the raw (pre‑dedup) list must contain no duplicate public‑key byte representations.

| Scenario | Expected outcome |
|---|---|
| Empty `new_set` | **Rejected** — `ValidatorSetTooSmall` |
| `new_set` with 1 unique validator | **Rejected** — `ValidatorSetTooSmall` |
| `new_set` with 2 unique validators | **Rejected** — `ValidatorSetTooSmall` |
| `new_set` exactly `MIN_VALIDATORS` (3) | **Accepted** (if quorum met) |
| `new_set` exactly `MAX_VALIDATORS` (32) | **Accepted** (if quorum met) |
| `new_set` > `MAX_VALIDATORS` (33+) | **Rejected** — `ValidatorSetTooLarge` |
| Duplicate public key bytes in `new_set` | **Rejected** — `DuplicateValidatorKey` |

Operational guidance

- Ensure secure key management for validator private keys and rotate keys off-channel when needed.
- When rotating, collect signatures from the current validator set over the exact payload — tooling should canonicalize key ordering and serialization before signing.
- Audit the on-chain representation to guarantee encoding matches the signing payload used by operator tooling.

Testing and coverage

`rotation_test.rs` provides ≥ 95 % coverage on `rotate_validators` and
`validate_inbound_epoch` and locks down the following invariants:

### Epoch monotonicity

| Scenario | Expected outcome |
|---|---|
| `epoch == current_epoch` (same, non-incrementing) | **Rejected** — `invalid epoch` |
| `epoch == current_epoch + 2` (skipped) | **Rejected** — `invalid epoch` |
| `epoch < current_epoch` (stale replay) | **Rejected** — `invalid epoch` |
| `epoch == current_epoch + 1` (correct) | **Accepted** |

The epoch counter must increment by exactly **1** on every successful rotation.
After `n` rotations the bridge's `epoch` field equals `n`.

### Quorum-threshold enforcement on rotation

The supermajority threshold is `floor(2n/3) + 1` for an `n`-validator set.

| Scenario | Expected outcome |
|---|---|
| Exactly `threshold` unique valid signatures | **Accepted** |
| `threshold − 1` unique valid signatures | **Rejected** — `insufficient quorum` |
| Duplicate signer entries (counted once each) | Deduplicated before counting |
| Duplicate signer that inflates apparent count to threshold but unique count is below | **Rejected** |
| Signer whose public key is not in the current set | **Rejected** — `signer not in current validator set` |
| Empty proof list | **Rejected** — `empty proofs` |

### Rotated-out-set replay rejection

- After rotation A → B, any inbound message bearing `signed_epoch < current_epoch`
  is rejected by `validate_inbound_epoch` with `retired validator set`.
- Attempting to trigger a *further* rotation (B → C) using signatures from the
  already-rotated-out set A is rejected because A's keys are no longer in the
  current validator set.

### Not-yet-active validator-set rejection (#1147)

`validate_inbound_epoch` ALSO rejects any inbound message bearing
`signed_epoch > current_epoch + INBOUND_EPOCH_TOLERANCE` with
`"not-yet-active validator set"`. This closes a window that the retired-set
guard leaves open: an attacker who knows (or guesses) a future not-yet-rotated
validator set can produce a message well in advance, then surface it on this
bridge once the future epoch actually arrives — the message would already pass
`rotate_validators`-style checks because the future keys would be authoritative
by then, but the bridge would not otherwise have recorded it. By refusing the
message NOW, the bridge ensures any inbound under that future epoch must go
through a fresh submission path with the new keys, instead of replaying
pre-collected proof material.

**The tolerance is explicitly `0` (strict equality) by default.** Epochs are
discrete monotonically-incremented sequence numbers, not physical timestamps —
there is no realistic "clock skew" to absorb, and any positive tolerance
weakens replay resistance without justification. Raising
`INBOUND_EPOCH_TOLERANCE` is a security-sensitive change and must be paired
with a test update.

**Overflow is handled with `saturating_add`.** `signed_epoch = u64::MAX`
cannot weaponise an integer overflow into a comparison that panics or wraps
to a small value; the comparison is evaluated safely.

#### Formula

```text
min_accepted_epoch = self.epoch
max_accepted_epoch = self.epoch.saturating_add(INBOUND_EPOCH_TOLERANCE)

accepted iff  min_accepted_epoch <= signed_epoch <= max_accepted_epoch
```

#### Worked example

With `self.epoch = 5` and `INBOUND_EPOCH_TOLERANCE = 0`:

| `signed_epoch` | Outcome | Reason |
|---:|---|---|
| `3` | **Rejected** (`retired validator set`) | `< self.epoch` |
| `5` | **Accepted** | exactly the active epoch |
| `6` | **Rejected** (`not-yet-active`) | `> self.epoch + INBOUND_EPOCH_TOLERANCE` |
| `u64::MAX` | **Rejected** (`not-yet-active`) | strictly above the active epoch |

#### Tolerance expression

If `INBOUND_EPOCH_TOLERANCE` is ever raised to `N`:

| `signed_epoch` | Outcome (when `self.epoch == 5`) |
|---:|---|
| `5 + N` | **Accepted** (upper-bound inclusive) |
| `5 + N + 1` | **Rejected** (one above `max_accepted_epoch`) |

`N = 0` enforces strict equality. The bridge is shipped at `N = 0`; an
operator must re-justify, re-test, and document any change.

#### Coverage

`src/inbound_epoch_test.rs` covers, at a minimum,

| Scenario | Expected outcome |
|---|---|
| `signed_epoch` = `self.epoch - 1` | **Rejected** — retired validator set |
| `signed_epoch` = `self.epoch` | **Accepted** |
| `signed_epoch` = `self.epoch + 1` | **Rejected** — not-yet-active |
| `signed_epoch` = `self.epoch + 10⁹` | **Rejected** — not-yet-active |
| `signed_epoch` = `u64::MAX` | **Rejected** — not-yet-active |
| Error messages reference both `self.epoch` and `signed_epoch` | |
| `INBOUND_EPOCH_TOLERANCE` is observed to equal `0` at test time | |

### Multi-rotation correctness

Sequential rotations A → B → C → … produce a strictly monotonically increasing
epoch sequence. All epochs prior to the current one are rejected for inbound
messages.

### References

- `src/rotation_test.rs` — full test implementations.
- Before deployment, run integration tests and perform a security review
  comparing the on-chain encoding and off-chain signing tools.

---

## Per-Window Inbound Value Cap

### Threat model and rationale

Validator quorum and epoch checks defend against an *unauthorized* validator
set making changes. They do not bound how much value an *authorized* (but
compromised, buggy, or malicious-majority) validator set can move across the
bridge in one window. A quorum compromise or a logic bug elsewhere in the
inbound-processing path can otherwise drain an unbounded amount in a single
epoch.

`Bridge::admit_inbound` adds a second, independent layer: a configurable cap
on the total inbound value admitted within a rolling ledger-time window. This
is defense-in-depth — it limits the *blast radius* of a failure elsewhere,
it does not replace quorum/epoch validation.

For operator-facing parameter guidance and code-verified examples, see
[INBOUND_WINDOW_TUNING.md](./INBOUND_WINDOW_TUNING.md).

### Design notes

- **Fail-closed by default.** A freshly constructed `Bridge` has
  `max_per_window == 0`. Per the explicit design requirement, a cap of `0`
  means *no inbound* — not *unlimited* — so the bridge admits nothing until
  an operator calls `set_inbound_cap` with a positive value. This also means
  an explicitly-configured `0` (e.g. an emergency pause) behaves identically:
  it rejects every amount, including `0`-value transfers.
- **Ledger time, not block/call count.** Cap configuration starts each window
  at the ledger timestamp. Admission still receives `current_time: u64` from
  its caller (intended to be the chain's ledger timestamp), per the requirement
  that the window reset on monotonic time rather than on a fixed number of
  calls.
- **Window realignment on rollover, not fixed-step advancement.** When
  `current_time` has moved past the end of the current window,
  `roll_window_if_expired` resets `window_start` to `current_time` directly
  (rather than repeatedly adding `window_size`). If the bridge sits idle for
  much longer than one window, the next inbound transfer gets a fresh full
  window starting *now*, instead of cargo-culting forward through however
  many idle windows elapsed. This is a deliberate simplicity/safety choice:
  it avoids unbounded loops on a stale `window_start` and avoids any
  ambiguity about which of several elapsed windows "counts."
- **Checked arithmetic throughout.** `admit_inbound` uses `checked_add` on
  the running total and rejects with an explicit "overflow" error rather
  than panicking or wrapping. Negative amounts are rejected outright, since
  inbound value is never negative in practice.
- **Rejections never mutate state.** A call that fails any check
  (negative amount, zero cap, cap exceeded, overflow) leaves
  `window_inbound_total` untouched, so a sequence of failed admission
  attempts can never partially consume the window.
- **Reconfiguration starts a clean window.** `set_inbound_cap` resets
  `window_start` to the current ledger timestamp and zeroes
  `window_inbound_total`. An operator raising or lowering the cap mid-window
  doesn't inherit whatever value was admitted under the old configuration.

### Testing and coverage

`inbound_cap_test.rs` covers:

| Scenario | Expected outcome |
|---|---|
| Fresh `Bridge`, cap never configured | **Rejected** — fail-closed default |
| Explicit `max_per_window = 0` | **Rejected**, including a `0`-value transfer |
| Inbound strictly under the cap | **Admitted**, accumulates correctly |
| Inbound that lands exactly on the cap | **Admitted** |
| Inbound that would exceed the cap | **Rejected**, running total unchanged |
| `current_time` crosses the window boundary | Window resets; previously-blocked amounts become admissible |
| Long idle gap (many window-lengths) before next call | Window realigns to `current_time`, no stale carry-over |
| Negative amount | **Rejected** |
| `set_inbound_cap` with `window_size == 0` | **Rejected** |
| `set_inbound_cap` with negative `max_per_window` | **Rejected** |
| Reconfiguring cap mid-window | Running total resets to `0`, new window starts at the given time |
| Running total at `i128::MAX` plus further inbound | **Rejected** — checked-add overflow guard, no panic |

Every conditional branch in `admit_inbound`, `set_inbound_cap`, and
`roll_window_if_expired` is exercised by at least one test above.

## Quorum-Proof Domain Separation (#1146)

### Threat

`verify_quorum_proof` originally had validators sign over
`bincode((new_set_bytes, epoch))`. That payload carries **no domain separator
and no bridge/chain identifier**, so a validator signature collected for one
bridge instance (or one purpose) could be replayed against another instance that
happens to share the same validator set and epoch — a cross-context
signature-reuse attack.

### Fix

The signed payload is now **domain-separated**. Signers and verifiers both build
it through `Bridge::quorum_proof_payload`:

```text
payload = bincode((
    QUORUM_PROOF_DOMAIN,   // constant purpose tag: b"stellarlend::bridge::quorum_proof::v1"
    bridge_id,             // per-instance id (set via Bridge::new_with_id)
    new_set_bytes,         // Vec<Vec<u8>> validator public keys
    epoch,                 // u64
))
```

- **`QUORUM_PROOF_DOMAIN`** (the *purpose* tag) ensures a signature produced for
  validator-set rotation can never be reinterpreted as a signature for some
  other context. The trailing `v1` lets the format be bumped to atomically
  invalidate all prior signatures.
- **`bridge_id`** (per-instance) ensures a proof gathered for instance A does not
  verify on instance B, even with an identical validator set and epoch.

`bincode` length-prefixes each field, so the encoding is unambiguous (no field
can "borrow" bytes from its neighbour).

### Worked example

Two bridges share validator set `S` and are rotating to set `S'` at epoch `1`:

| | bridge_id | payload prefix | result of A's signatures on B |
|---|---|---|---|
| Instance A | `bridge-A` | `(DOMAIN, "bridge-A", S', 1)` | — |
| Instance B | `bridge-B` | `(DOMAIN, "bridge-B", S', 1)` | **rejected** (different preimage → different hash → signature invalid) |

A signature over A's payload does not satisfy B's verification because the
`bridge_id` bytes differ, so `pk.verify(&payload_B, sig_over_A)` fails and the
proof never reaches quorum.

### Invariants preserved

The quorum-counting and duplicate-signer dedup logic is unchanged; only the
bytes being signed/verified changed. Old, un-tagged signatures no longer verify.

### Coverage

`src/domain_separation_test.rs`: correct-domain accepted; wrong-bridge-id
rejected; wrong-purpose tag rejected; legacy un-tagged signature rejected;
instance-A proof rejected on instance B; domain constant pinned.
