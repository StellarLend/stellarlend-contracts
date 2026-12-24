# Borrow Index & Debt Accounting

> **Status**: This document describes the **implemented** debt tracking system as
> of the current codebase. Single-asset debt uses a global borrow index;
> cross-asset debt uses per-asset borrow indices. See [§11](#11-implemented-global-borrow-index)
> and [PER_ASSET_ACCRUAL.md](./PER_ASSET_ACCRUAL.md).

---

## 1. Overview

Single-asset debt accrues through a monotonically increasing global
`BorrowIndex`. Each `DebtPosition` stores its principal and the index snapshot
from its last update; current debt is projected from the ratio of the global
index to that snapshot. Cross-asset debt uses a separate index per debt asset,
as described in [PER_ASSET_ACCRUAL.md](./PER_ASSET_ACCRUAL.md).

---

## 2. Core Type

```rust
#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DebtPosition {
    pub principal: i128,
    pub borrow_index_snapshot: i128,
    pub last_update: u64,
}
```

**Storage key**: `DataKey::Debt(user: Address)` → `DebtPosition`

- `principal` is the stored principal at the last position update; interest
  since then is projected using the borrow-index ratio.
- `borrow_index_snapshot` records the index at the last position update. A
  value of `0` identifies a legacy position that has not yet been migrated.
- `last_update` records the ledger timestamp of the last position write for
  compatibility; global index accrual time is tracked by `DataKey::LastIndexUpdate`.
- A position with `principal == 0` has no debt. The storage entry may still
  exist; callers typically handle zero principal as "no debt".

### Default / Empty Position

When no entry exists under `DataKey::Debt(user)`, `load_debt` returns:

```rust
DebtPosition {
    principal: 0,
    borrow_index_snapshot: INDEX_SCALE,
    last_update: env.ledger().timestamp(),  // current ledger time
}
```

The default snapshot matches the initial index, so a fresh position accrues no
phantom interest.

---

## 3. Aggregate Tracking

In addition to per-user positions, the protocol tracks two aggregate values:

| Storage Key | Type | Meaning |
|-------------|------|---------|
| `DataKey::TotalDebt` | `i128` | Sum of all users' `principal` values (after settlement) |
| `DataKey::TotalDeposits` | `i128` | Sum of all users' deposited collateral |

These are used by the rate model to compute utilisation and the global borrow
rate.

---

## 4. Interest Accrual

Interest uses a **simple interest** formula (no compounding between
settlements):

```text
interest = principal × rate_bps × elapsed_seconds / (10_000 × SECONDS_PER_YEAR)
```

where `SECONDS_PER_YEAR = 31_557_600` (365.25 days).

### 4.1 `accrue_interest`

```rust
pub fn accrue_interest(
    principal: i128,
    elapsed: u64,
    rate_bps: i128,
) -> Result<i128, DebtError>
```

- Returns the interest *delta* only (not `principal + interest`).
- Uses **Bankers rounding** (`RoundingMode::Bankers`) to minimise cumulative
  drift over many accruals.
- Returns `Ok(0)` when either `principal` or `elapsed` is zero.

### 4.2 `accrue_interest_split`

```rust
pub fn accrue_interest_split(
    principal: i128,
    elapsed: u64,
    rate_bps: i128,
    reserve_factor_bps: u32,
) -> Result<InterestSplit, DebtError>
```

Computes gross interest *and* splits it between depositor yield and protocol
reserve in one pass:

```text
total_interest  = accrue_interest(principal, elapsed, rate_bps)
reserve_cut     = floor(total_interest × reserve_factor_bps / 10_000)
depositor_yield = total_interest − reserve_cut
```

**Invariant**: `depositor_yield + reserve_cut == total_interest` always holds.

The `InterestSplit` struct:

```rust
pub struct InterestSplit {
    pub total_interest: i128,
    pub depositor_yield: i128,
    pub reserve_cut: i128,
}
```

---

## 5. Settlement (Capitalise Interest)

### 5.1 `settle_accrual`

```rust
pub fn settle_accrual(
    position: &DebtPosition,
    now: u64,
    rate_bps: i128,
) -> Result<DebtPosition, DebtError>
```

Returns a new `DebtPosition` with:
- `principal = old_principal + accrued_interest`
- `last_update = now`

This is the standard settlement used by most call sites.

### 5.2 `settle_accrual_split`

```rust
pub fn settle_accrual_split(
    position: &DebtPosition,
    now: u64,
    rate_bps: i128,
    reserve_factor_bps: u32,
) -> Result<(DebtPosition, InterestSplit), DebtError>
```

Like `settle_accrual` but also returns the `InterestSplit` so the caller can
credit depositors and fund the reserve without computing interest twice.

---

## 6. View (Read-Only) Queries

### 6.1 `effective_debt`

```rust
pub fn effective_debt(
    position: &DebtPosition,
    now: u64,
    rate_bps: i128,
) -> Result<i128, DebtError>
```

Read-only equivalent of `settle_accrual`. Returns what the total debt
(principal + accrued interest) **would be** right now without writing any
state. Used by `get_position` and `get_health_factor`.

### 6.2 `effective_supply_rate`

```rust
pub fn effective_supply_rate(
    borrow_rate_bps: i128,
    utilization_bps: i128,
    reserve_factor_bps: u32,
) -> Result<i128, DebtError>
```

Computes the depositor supply APR from the borrow rate, utilisation, and
reserve factor.

**Formula**:

```text
supply_rate_bps = borrow_rate_bps
                  × (utilization_bps / 10_000)
                  × ((10_000 − reserve_factor_bps) / 10_000)
```

---

## 7. Mutation Helpers

### 7.1 `borrow_amount`

```rust
pub fn borrow_amount(
    position: DebtPosition,
    now: u64,
    amount: i128,
    rate_bps: i128,
) -> Result<DebtPosition, DebtError>
```

1. Settles accrued interest via `settle_accrual`.
2. Adds `amount` to the settled principal.
3. Returns the updated position with `last_update = now`.

**Errors**: `InvalidAmount` if `amount ≤ 0`.

### 7.2 `repay_amount`

```rust
pub fn repay_amount(
    position: DebtPosition,
    now: u64,
    amount: i128,
    rate_bps: i128,
) -> Result<DebtPosition, DebtError>
```

1. Settles accrued interest via `settle_accrual`.
2. Subtracts `amount` from the settled principal.
3. If `amount ≥ principal`, principal is set to `0` (full repayment).
4. Returns the updated position with `last_update = now`.

**Errors**: `InvalidAmount` if `amount ≤ 0`.

---

## 8. Storage Helpers

### 8.1 `load_debt`

```rust
pub fn load_debt(env: &Env, user: &Address) -> DebtPosition
```

Reads the user's position from persistent storage, returning a default
(zero principal, current timestamp) when no entry exists.

### 8.2 `save_debt`

```rust
pub fn save_debt(env: &Env, user: &Address, position: &DebtPosition)
```

Persists the user's position under `DataKey::Debt(user)`.

### 8.3 `load_rate_snapshot`

```rust
pub fn load_rate_snapshot(env: &Env) -> RateSnapshot
```

Loads the aggregate values needed to compute the global borrow rate.

```rust
pub struct RateSnapshot {
    pub total_debt: i128,
    pub total_supply: i128,
    pub params: Option<rate_model::RateParams>,
}
```

---

## 9. Global Borrow Rate

The global (utilisation-based) borrow rate is computed once per ledger and
cached in temporary storage.

### 9.1 `cached_borrow_rate`

```rust
pub fn cached_borrow_rate(env: &Env) -> i128
```

Returns the borrow rate for the current ledger, computing it on cache miss.
Also writes one utilisation sample to the bounded history ring buffer on each
miss.

### 9.2 `uncached_borrow_rate`

```rust
pub fn uncached_borrow_rate(env: &Env) -> i128
```

Computes the borrow rate directly from storage without consulting or updating
the rate cache.

---

## 10. Contract Entrypoints Using the Debt System

The following public entrypoints in `LendingContract` interact with the debt
system:

| Entrypoint | Description |
|-----------|-------------|
| `borrow(env, user, amount)` | Settles, accrues insurance, adds principal, checks solvency |
| `borrow_against_collateral(env, user, amount, collateral_asset)` | Isolation-aware borrow |
| `repay(env, user, amount)` | Settles, reduces principal |
| `repay_against_collateral(env, user, amount, collateral_asset)` | Isolation-aware repay |
| `liquidate(...)` | Settles borrower debt, reduces by close-factor capped amount |
| `get_position(env, user)` | Read-only: collateral, effective debt, health factor |
| `get_health_factor(env, user)` | Read-only: health factor |
| `get_debt_position(env, user)` | Read-only: raw `DebtPosition` from storage |

---

## 11. Implemented Global Borrow Index

Single-asset debt accrues through a fixed-point global index. It starts at
`debt::INDEX_SCALE` (`10_000_000`, representing 1.0) and increases as interest
accrues. Cross-asset debt uses a separate index per asset; see
[PER_ASSET_ACCRUAL.md](./PER_ASSET_ACCRUAL.md).

### Storage

| Storage key | Storage tier | Meaning |
|---|---|---|
| `DataKey::BorrowIndex` | Instance | Current global single-asset borrow index (`i128`); initialized to `INDEX_SCALE`. |
| `DataKey::LastIndexUpdate` | Instance | Ledger timestamp (`u64`) of the last global index touch. |
| `DataKey::Debt(user)` → `DebtPosition.borrow_index_snapshot` | Persistent | Index snapshot used to project that position's current debt. |

### Updating and reading debt

`debt::touch_borrow_index(env: &Env, now: u64, rate_bps: i128) -> i128`
advances the index from its last timestamp using the current annual borrow
rate, persists the new index when it changes, and records `now` as the latest
touch time. The index is touched when single-asset debt is settled during
borrows, repayments, and liquidations; migration and rate/reserve-factor
checkpoints also touch it. Cross-asset operations use their per-asset index
instead.

For elapsed seconds `elapsed`, rate `rate_bps`, and current index `index`, the
index increment is calculated with checked intermediate arithmetic:

```text
delta = index × rate_bps × elapsed / (31_536_000 × 10_000)
new_index = index + delta
```

`compute_debt_view` projects a user's current debt without writing state:

```text
current_debt = principal × current_index / borrow_index_snapshot
```

The result uses integer division. A zero/non-positive snapshot or an index that
has not advanced returns the stored principal unchanged. This view uses the
global single-asset index; per-asset debt views are covered in
[PER_ASSET_ACCRUAL.md](./PER_ASSET_ACCRUAL.md).

### Worked example

`src/borrow_index_test.rs::test_accrue_index_one_year_at_five_percent` checks
that a one-year interval at 500 bps advances an index of `10_000_000` by
`500_000`, to `10_500_000`. For a position with principal `10_000` and snapshot
`10_000_000`, the corresponding projected debt is:

```text
10_000 × 10_500_000 / 10_000_000 = 10_500
```

The index-ratio calculation is also checked by
`test_compute_debt_view_matches_index_ratio` in that test module.

## 12. Implemented Index Entrypoints and Migration

| Function | Signature | Status and behavior |
|---|---|---|
| `get_borrow_index` | `pub fn get_borrow_index(env: Env) -> i128` | Implemented in `src/lib.rs`; read-only view of `DataKey::BorrowIndex`. |
| `compute_debt_view` | `pub fn compute_debt_view(env: Env, user: Address) -> i128` | Implemented in `src/lib.rs`; read-only projected debt using the global index ratio. |
| `touch_borrow_index` | `pub fn touch_borrow_index(env: &Env, now: u64, rate_bps: i128) -> i128` | Implemented in `src/debt.rs`; advances and stores the index and last-update time. This is an internal helper, not a contract entrypoint. |
| `migrate_positions` | `pub fn migrate_positions(env: Env) -> Result<u32, LendingError>` | Implemented in `src/lib.rs`; admin-only migration of legacy position snapshots. Returns the number of positions migrated as `u32`. |

`migrate_positions` first touches the global index, then iterates every address
in the instance-storage `DataKey::BorrowerList`. For each stored debt position
whose `borrow_index_snapshot` is `0`, it writes the current index as the
snapshot and increments the returned count. Positions with an existing
snapshot are left unchanged, so another call returns `0` once migration is
complete.

The migration scans the full borrower list in one invocation: its cost is
O(n) in the number of registered borrowers and includes a persistent-position
read for each address plus a write for each migrated position. A large list may
exceed the Soroban instruction budget; the entrypoint does not expose a
batch-size argument.

For the state-transition ordering and per-asset index details, see
[DEBT_ACCRUAL_STATE_MACHINE.md](./DEBT_ACCRUAL_STATE_MACHINE.md) and
[PER_ASSET_ACCRUAL.md](./PER_ASSET_ACCRUAL.md).

---

## 13. Error Types

```rust
pub enum DebtError {
    Overflow,
    InvalidAmount,
}
```

These are internal to the `debt` module and mapped to `LendingError` variants
at the entrypoint boundary.
# Global Borrow Index — Design, Migration & Worked Example

## 1. Overview

The StellarLend lending contract previously accrued interest per-position by
re-deriving elapsed-time compounding on every touch (`accrue_interest` /
`settle_accrual`).  That model has two structural weaknesses:

1. **Per-position timestamp cost** — every `DebtPosition` stores its own
   `last_update` and must run full interest arithmetic on read.
2. **Retroactive rate inconsistency** — when the protocol-wide rate changes,
   positions touched before the change still use the old rate logic for their
   elapsed period.

The *global borrow index* model — the industry standard used by Compound,
Aave, and similar protocols — solves both problems with a single
monotonically-increasing accumulator.

---

## 2. The Index Model

### 2.1 Definitions

| Symbol | Type | Description |
|---|---|---|
| `BorrowIndex` | `i128` | Global accumulator, scaled to `INDEX_SCALE` (10⁷). Initialised to `INDEX_SCALE` at deployment. |
| `INDEX_SCALE` | `i128` | `10_000_000` — fixed-point base representing 1.0. |
| `borrow_index_snapshot` | `i128` | Per-position copy of `BorrowIndex` at the time the position was last touched. |
| `principal` | `i128` | Recorded debt at last touch (includes all previously-settled interest). |
| `LastIndexUpdate` | `u64` | Ledger timestamp of the most recent `BorrowIndex` write. |

### 2.2 Index Update Formula

Whenever a protocol touch occurs (borrow, repay, liquidate, migrate), the
global index is lazily advanced:

```
elapsed      = now - LastIndexUpdate
index_delta  = BorrowIndex × rate_bps × elapsed
               / (SECONDS_PER_YEAR × BPS_DENOM)

new_index    = BorrowIndex + index_delta          (checked, monotonic)
```

where `rate_bps` is the current annualised borrow rate returned by the rate
model (basis points, e.g. `500` = 5 % APR), and `BPS_DENOM = 10_000`.

If `elapsed == 0` or `rate_bps == 0` the index is left unchanged.

### 2.3 Per-Position Accrual (O(1))

The current debt for any position is:

```
current_debt = position.principal
               × BorrowIndex
               / position.borrow_index_snapshot
```

No per-position elapsed-time calculation is needed.  The cost is two
multiplications and one division regardless of how long the position has
been open.

### 2.4 Invariants

| Invariant | Guarantee |
|---|---|
| Monotonicity | `new_index >= old_index` for all non-negative elapsed times |
| Non-negative interest | `current_debt >= position.principal` whenever `BorrowIndex >= snapshot` |
| Overflow safety | `accrue_index` panics before producing a wrapped `i128` |
| Pre-migration safety valve | If `snapshot == 0` or `snapshot > current_index`, `compute_debt` returns `position.principal` unchanged |

---

## 3. Worked Example

### Setup

| Parameter | Value |
|---|---|
| `INDEX_SCALE` | `10_000_000` |
| Initial `BorrowIndex` | `10_000_000` (= 1.0) |
| Borrow rate | 5 % APR (`rate_bps = 500`) |
| `SECONDS_PER_YEAR` | `31_536_000` |

### Step 1 — Alice borrows 1 000 at t = 0

```
BorrowIndex = 10_000_000  (unchanged, elapsed = 0)

Alice.principal              = 1_000
Alice.borrow_index_snapshot  = 10_000_000
```

### Step 2 — One year passes (t = 31 536 000)

Bob borrows 500 (triggers the lazy index update):

```
elapsed     = 31_536_000 s
index_delta = 10_000_000 × 500 × 31_536_000
              / (31_536_000 × 10_000)
            = 10_000_000 × 500 / 10_000
            = 500_000

new_index   = 10_000_000 + 500_000 = 10_500_000

Bob.principal             = 500
Bob.borrow_index_snapshot = 10_500_000
```

### Step 3 — Read Alice's current debt

```
current_debt = 1_000 × 10_500_000 / 10_000_000
             = 1_050
```

Alice's 5 % annual interest (50 units) is captured correctly.

### Step 4 — Another year passes; Alice repays 200

```
elapsed     = 31_536_000 s
index_delta = 10_500_000 × 500 × 31_536_000
              / (31_536_000 × 10_000)
            = 10_500_000 × 500 / 10_000
            = 525_000

new_index   = 10_500_000 + 525_000 = 11_025_000

Alice current debt before repay
  = 1_050 × 11_025_000 / 10_500_000
  = 1_102 (rounded down)

After repay 200:
  Alice.principal             = 1_102 - 200 = 902
  Alice.borrow_index_snapshot = 11_025_000
```

---

## 4. Migration

### 4.1 Why Migration is Needed

`DebtPosition` now contains `borrow_index_snapshot`.  Records written before
the upgrade have `borrow_index_snapshot == 0`.  The contract treats snapshot
`== 0` as "pre-migration": `compute_debt` returns `principal` unchanged
(no phantom interest), but until `migrate_positions` is called those
positions cannot correctly accrue.

### 4.2 Migration Steps

1. **Deploy the new contract version.**
2. **Call `migrate_positions` from the admin account.**  This:
   a. Requires admin authorisation.
   b. Calls `touch_borrow_index(now, rate)` to advance the global index to
      the current ledger time — establishing a shared post-upgrade baseline.
   c. Iterates `BorrowerList` and writes the current `BorrowIndex` into
      every position whose snapshot is `0`.
   d. Emits `MigrationCompleteEvent { index_used, positions_migrated }`.
3. **Normal operations resume.**  All positions now have valid snapshots.

### 4.3 Idempotency

If `migrate_positions` is called again after all positions already have
non-zero snapshots it performs no writes and returns `positions_migrated = 0`.

### 4.4 Coordination with Existing Upgrade Tests

The upgrade-migration tests in `UPGRADE_MIGRATION_SAFETY_TESTS.md` cover
the upgrade data-store path.  The new `migrate_positions` function is
additive — it does not alter the upgrade wasm hash, it only initialises
the two new storage keys (`BorrowIndex`, `LastIndexUpdate`) and updates
position records.

When running against a testnet snapshot:

```bash
# 1. Deploy new contract
stellar contract deploy ...

# 2. Run migration
stellar contract invoke \
  --id <CONTRACT_ID> \
  -- migrate_positions
```

The emitted `MigrationCompleteEvent` confirms the number of positions
migrated.

---

## 5. Security Notes

### Overflow Guard

`accrue_index` checks that `current_index <= i128::MAX / INDEX_SCALE`
before performing the multiplication.  If this guard fires the contract
panics with `"BorrowIndex: overflow guard triggered"`.  At 5 % APR and
`INDEX_SCALE = 10^7` the index would not reach the guard threshold for
approximately **60 000 years** of continuous compounding.

### Monotonicity Enforcement

`accrue_index` returns `new_index.max(current_index)` — the result can
never be lower than the input regardless of rate or elapsed time.

### Pre-Migration Safety Valve

`compute_debt` returns `position.principal` unchanged whenever
`snapshot <= 0` or `current_index < snapshot`.  This prevents phantom
debt inflation on un-migrated records and guards against any out-of-order
state.

### Checked Arithmetic

Every intermediate multiplication in `accrue_index` and `compute_debt`
uses `.checked_mul` / `.checked_div` with a descriptive panic message.
No silent wrapping is possible.

### BorrowerList Scan Complexity

`migrate_positions` performs an O(n) scan over `BorrowerList` stored in
instance storage.  For large numbers of borrowers this can exceed the
Soroban per-invocation instruction budget.  In that case, migrate in
batches by calling `migrate_positions` multiple times; idempotency ensures
already-migrated positions are skipped safely.

---

## 6. API Reference

| Function | Mutates state? | Description |
|---|---|---|
| `initialize(admin)` | yes | Seeds `BorrowIndex = INDEX_SCALE` and `LastIndexUpdate = now`. |
| `get_borrow_index()` | no | Returns the stored `BorrowIndex` value. |
| `compute_debt_view(user)` | no | Returns `principal × BorrowIndex / snapshot` for `user`. |
| `migrate_positions()` | yes (admin) | Back-fills `borrow_index_snapshot` on legacy positions. |
| `borrow(user, amount)` | yes | Advances index, settles via ratio, adds `amount`. |
| `repay(user, amount)` | yes | Advances index, settles via ratio, subtracts `amount`. |
| `liquidate(liquidator, borrower, amount)` | yes | Advances index, settles via ratio, applies close factor. |

---

## 7. Test Coverage

Tests live in `src/borrow_index_test.rs` and cover:

| # | Scenario |
|---|---|
| 1 | Index initialised to `INDEX_SCALE` at deployment |
| 2 | Index advances on borrow |
| 3 | Zero-elapsed touch is a no-op |
| 4 | New position snapshot == current index |
| 5 | `compute_debt_view` matches `principal × index / snapshot` |
| 6 | Index never decreases (monotonicity) |
| 6b | `accrue_index` unit: monotonic across time steps |
| 7 | Multi-position consistency (same global index) |
| 8 | Migration sets snapshot on legacy records |
| 9 | Migration is idempotent |
| 10 | Overflow guard panics correctly |
| 10b | Safe large index does not panic |
| 11 | Snapshot > current_index → debt == principal |
| 12 | Repay refreshes snapshot to current index |
| 13 | Long-horizon (10 year) index growth |
| 14 | `get_borrow_index` is read-only |
| 15 | `compute_debt_view` is deterministic and read-only |
| 16 | Interest is always non-negative |
| 17 | `accrue_index` formula: 1 year @ 5% → +5% |
| 18 | `accrue_index`: zero elapsed → unchanged |
| 19 | `accrue_index`: zero rate → unchanged |
| 20 | `touch_borrow_index` persists to storage |
| 21 | Full borrow-repay cycle snapshot tracking |
| 22 | Debt proportional to principal (same snapshot) |
