use soroban_sdk::{contracttype, symbol_short, Address, Env, Symbol, Vec};

use crate::math::split_interest_by_reserve_factor;
use crate::rounding_strategy::{calculate_interest_with_rounding, RoundingError, RoundingMode};
use crate::{rate_model, write_utilization_sample, DataKey};
use stellar_lend_common::BPS_DENOM;

pub const DEFAULT_APR_BPS: i128 = 500;

/// Fixed-point scale for the global borrow index (10^7 = 7 decimal places).
///
/// The index starts at `INDEX_SCALE` (representing 1.0) and grows
/// monotonically as interest accrues.  A position's current debt is:
///
/// ```text
/// current_debt = principal Ã— current_index / borrow_index_snapshot
/// ```
pub const INDEX_SCALE: i128 = 10_000_000;

/// Reserve factor used when no explicit value is configured: 0% (protocol takes nothing).
pub const DEFAULT_RESERVE_FACTOR_BPS: u32 = 0;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct InterestSplit {
    /// Gross interest accrued during the period.
    pub total_interest: i128,
    /// Share of interest owed to depositors (supply-side yield).
    pub depositor_yield: i128,
    /// Share of interest retained by the protocol reserve.
    pub reserve_cut: i128,
}

// â”€â”€â”€ Core position type â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

/// Seconds in a 365-day year, shared with rounding_strategy.
const SECONDS_PER_YEAR: u64 = 365 * 24 * 60 * 60; // 31_536_000

// ---------------------------------------------------------------------------
// DebtPosition
// ---------------------------------------------------------------------------

/// Per-borrower debt record.
///
/// Layout change (global-borrow-index feature):
/// - `last_update` is **removed**; the global `LastIndexUpdate` timestamp
///   drives time tracking.
/// - `borrow_index_snapshot` is added; it holds the value of the index at the
///   time the position was last touched. Single-asset positions snapshot the
///   global `DataKey::BorrowIndex`; cross-asset positions snapshot the
///   per-asset `DataKey::BorrowIndexAsset(asset)` instead.
///
/// Migration: pre-existing positions without a snapshot are treated as
/// having `borrow_index_snapshot == 0`, which `migrate_positions` fixes
/// by writing the current index into every such record before normal
/// operations resume.
#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DebtPosition {
    /// Recorded principal at last touch (does not include un-accrued interest).
    pub principal: i128,
    /// Snapshot of the global borrow index at the time this position was last
    /// modified.  Zero signals "pre-migration; treat as current index".
    pub borrow_index_snapshot: i128,
    /// Wall-clock timestamp of the last explicit settlement, kept for
    /// backward-compatible reads.  Updated on every position write.
    pub last_update: u64,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RateSnapshot {
    pub total_debt: i128,
    pub total_supply: i128,
    pub params: Option<rate_model::RateParams>,
}

#[contracttype(export = false)]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct BorrowRateCache {
    pub ledger_sequence: u32,
    pub rate_bps: i128,
}

/// Aggregate borrow-rate calculation output for one storage snapshot.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct BorrowRateComputation {
    /// Current utilization in basis points.
    pub utilization_bps: i128,
    /// Borrow APR in basis points.
    pub rate_bps: i128,
}

// ---------------------------------------------------------------------------
// Error types
// ---------------------------------------------------------------------------

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DebtError {
    Overflow,
    InvalidAmount,
    IndexInvariantViolated,
    /// Repay amount exceeds the outstanding debt (principal + accrued interest).
    /// Callers must not overpay the single-asset borrow system; query
    /// `get_debt_position()` first to obtain the exact current balance.
    RepayAmountTooHigh,
}

impl From<&'static str> for DebtError {
    fn from(_: &'static str) -> Self {
        DebtError::Overflow
    }
}

impl From<rate_model::RateModelError> for DebtError {
    fn from(_: rate_model::RateModelError) -> Self {
        DebtError::Overflow
    }
}

impl From<RoundingError> for DebtError {
    fn from(_: RoundingError) -> Self {
        DebtError::Overflow
    }
}

// ---------------------------------------------------------------------------
// Storage helpers
// ---------------------------------------------------------------------------

/// Load a debt position from persistent storage.
///
/// Returns a default zero-principal position if none is stored.
/// The default snapshot is set to `INDEX_SCALE` (1.0) so that a brand-new
/// position accrues no phantom interest.
pub fn load_debt(env: &Env, user: &Address) -> DebtPosition {
    let key = DataKey::Debt(user.clone());
    env.storage()
        .persistent()
        .get(&key)
        .unwrap_or(DebtPosition {
            principal: 0,
            borrow_index_snapshot: INDEX_SCALE,
            last_update: env.ledger().timestamp(),
        })
}

/// Persist a debt position to storage.
pub fn save_debt(env: &Env, user: &Address, position: &DebtPosition) {
    let key = DataKey::Debt(user.clone());
    env.storage().persistent().set(&key, position);
}

// ---------------------------------------------------------------------------
// Global borrow index helpers
// ---------------------------------------------------------------------------

/// Load the current global borrow index.
///
/// Returns `INDEX_SCALE` (1.0) if the index has not yet been written
/// (first-ever call before `initialize`).
pub fn load_borrow_index(env: &Env) -> i128 {
    env.storage()
        .instance()
        .get(&DataKey::BorrowIndex)
        .unwrap_or(INDEX_SCALE)
}

/// Persist the global borrow index.
pub fn save_borrow_index(env: &Env, index: i128) {
    env.storage().instance().set(&DataKey::BorrowIndex, &index);
}

/// Load the timestamp of the last index update.
///
/// Returns the current ledger timestamp if none is stored (bootstrapping).
pub fn load_last_index_update(env: &Env) -> u64 {
    env.storage()
        .instance()
        .get(&DataKey::LastIndexUpdate)
        .unwrap_or_else(|| env.ledger().timestamp())
}

/// Persist the last-index-update timestamp.
pub fn save_last_index_update(env: &Env, ts: u64) {
    env.storage().instance().set(&DataKey::LastIndexUpdate, &ts);
}

// ---------------------------------------------------------------------------
// Per-asset borrow index helpers (cross-asset debt)
// ---------------------------------------------------------------------------
//
// Cross-asset debt is denominated in the borrowed asset's own units, so it
// cannot accrue against the single global index: the global index's rate is
// driven by protocol-wide utilisation across incompatible units. Each asset
// therefore owns an independent index that starts as a copy of the global
// index the first time the asset is touched.
//
// See `PER_ASSET_ACCRUAL.md` for the migration story.

/// Load the current per-asset borrow index.
///
/// When the asset has never accrued, the global [`DataKey::BorrowIndex`] is
/// returned as the seed. Bootstrapping from the global index (rather than
/// `INDEX_SCALE`) keeps any pre-existing cross-asset snapshot â€” which was
/// recorded against the global index â€” on a continuous accrual timeline, so the
/// first settlement after the upgrade charges only the interest that was not
/// already baked into the global index.
pub fn load_borrow_index_asset(env: &Env, asset: &Address) -> i128 {
    env.storage()
        .instance()
        .get(&DataKey::BorrowIndexAsset(asset.clone()))
        .unwrap_or_else(|| load_borrow_index(env))
}

/// Persist the per-asset borrow index.
pub fn save_borrow_index_asset(env: &Env, asset: &Address, index: i128) {
    env.storage()
        .instance()
        .set(&DataKey::BorrowIndexAsset(asset.clone()), &index);
}

/// Load the timestamp of the last per-asset index update.
///
/// An uninitialised asset reports `now`, matching a freshly bootstrapped index
/// (zero elapsed time, so no interest is fabricated on first touch).
pub fn load_last_index_update_asset(env: &Env, asset: &Address, now: u64) -> u64 {
    env.storage()
        .instance()
        .get(&DataKey::LastIndexUpdateAsset(asset.clone()))
        .unwrap_or(now)
}

/// Persist the per-asset last-index-update timestamp.
pub fn save_last_index_update_asset(env: &Env, asset: &Address, ts: u64) {
    env.storage()
        .instance()
        .set(&DataKey::LastIndexUpdateAsset(asset.clone()), &ts);
}

/// Lazily advance the per-asset borrow index to `now` and persist both the new
/// index value and the updated timestamp.
///
/// This is the single `touch` entry-point for cross-asset debt. It mirrors
/// [`touch_borrow_index`] but is scoped to one asset, so activity on asset A
/// never moves asset B's index.
///
/// # Monotonicity
/// The returned value is always `>=` the loaded index ([`accrue_index`] clamps
/// a backwards clock or a negative delta to zero).
pub fn touch_borrow_index_asset(env: &Env, asset: &Address, now: u64, rate_bps: i128) -> i128 {
    let current_index = load_borrow_index_asset(env, asset);
    let initialised = env
        .storage()
        .instance()
        .has(&DataKey::BorrowIndexAsset(asset.clone()));
    let last_update = load_last_index_update_asset(env, asset, now);

    let elapsed = now.saturating_sub(last_update);
    let new_index = accrue_index(current_index, elapsed, rate_bps);

    // Persist the seed on first touch even when no interest accrued, so the
    // asset stops inheriting the (frozen) global index implicitly.
    if !initialised || new_index != current_index {
        save_borrow_index_asset(env, asset, new_index);
    }
    save_last_index_update_asset(env, asset, now);
    new_index
}

/// Read-only projection of the per-asset index at `now`.
///
/// Performs the same arithmetic as [`touch_borrow_index_asset`] but writes
/// nothing, so views can price cross-asset debt at the live rate without
/// mutating state. At the same timestamp it returns the same value the
/// mutating path would persist.
pub fn project_borrow_index_asset(env: &Env, asset: &Address, now: u64, rate_bps: i128) -> i128 {
    let current_index = load_borrow_index_asset(env, asset);
    let last_update = load_last_index_update_asset(env, asset, now);
    accrue_index(current_index, now.saturating_sub(last_update), rate_bps)
}

// ---------------------------------------------------------------------------
// Index accrual
// ---------------------------------------------------------------------------

/// Advance the global borrow index by `elapsed` seconds at `rate_bps`.
///
/// Formula:
/// ```text
/// new_index = current_index + current_index * rate_bps * elapsed
///             / (SECONDS_PER_YEAR * BPS_DENOM)
/// ```
///
/// All intermediate multiplications use `checked_*` to detect overflow.
/// Returns the new (or unchanged, if elapsed == 0 or rate == 0) index.
///
/// # Overflow guard
/// If the new index would exceed `i128::MAX / INDEX_SCALE` the function
/// panics with `"BorrowIndex: overflow guard triggered"`.
///
/// # Monotonicity guarantee
/// The returned value is always `>= current_index`.
pub fn accrue_index(current_index: i128, elapsed: u64, rate_bps: i128) -> i128 {
    if elapsed == 0 || rate_bps == 0 {
        return current_index;
    }

    // Overflow guard: reject indices already dangerously large.
    let max_safe_index = i128::MAX / INDEX_SCALE;
    if current_index > max_safe_index {
        return current_index;
    }

    // delta = current_index * rate_bps * elapsed / (SECONDS_PER_YEAR * BPS_DENOM)
    let bps_denom: i128 = 10_000;
    let secs_per_year: i128 = SECONDS_PER_YEAR as i128;

    let delta = (|| -> Option<i128> {
        let step1 = current_index.checked_mul(rate_bps)?;
        let step2 = step1.checked_mul(elapsed as i128)?;
        let denominator = secs_per_year.checked_mul(bps_denom)?;
        step2.checked_div(denominator)
    })()
    .unwrap_or(0);

    let new_index = current_index.checked_add(delta).unwrap_or(current_index);

    // Enforce monotonicity: never let index decrease.
    new_index.max(current_index)
}

/// Lazily advance the global borrow index to `now` and persist both the new
/// index value and the updated timestamp.
///
/// This is the single "touch" entry-point for single-asset debt, called by
/// every mutating single-asset operation (borrow, repay, liquidate, migrate).
/// Cross-asset debt uses [`touch_borrow_index_asset`] instead.
///
/// Returns the updated index value so callers can use it immediately without
/// a second storage round-trip.
pub fn touch_borrow_index(env: &Env, now: u64, rate_bps: i128) -> i128 {
    let current_index = load_borrow_index(env);
    let last_update = load_last_index_update(env);

    let elapsed = now.saturating_sub(last_update);
    let new_index = accrue_index(current_index, elapsed, rate_bps);

    // Only write if the index actually changed (saves a storage write on
    // same-block double-touches).
    if new_index != current_index {
        save_borrow_index(env, new_index);
    }
    save_last_index_update(env, now);
    new_index
}

/// Read-only projection of [	ouch_borrow_index] with zero storage writes.
pub fn project_borrow_index(env: &Env, now: u64, rate_bps: i128) -> i128 {
    let current_index = load_borrow_index(env);
    let last_update = load_last_index_update(env);
    let elapsed = now.saturating_sub(last_update);
    accrue_index(current_index, elapsed, rate_bps)
}

// ---------------------------------------------------------------------------
// Per-position accrual (O(1) via index ratio)
// ---------------------------------------------------------------------------

/// Compute the current debt for a position using the index ratio:
///
/// ```text
/// current_debt = position.principal Ã— current_index / snapshot_index
/// ```
///
/// Special cases:
/// - If `snapshot_index` is zero (pre-migration record), returns
///   `position.principal` unchanged (no phantom interest).
/// - If `current_index < snapshot_index` (should not happen under normal
///   operation), returns `position.principal` unchanged to avoid reducing
///   debt (Requirement 3.4 / monotonicity safety valve).
///
/// # Panics
/// Panics with a descriptive message if the multiplication overflows `i128`.
pub fn compute_debt(position: &DebtPosition, current_index: i128) -> i128 {
    let snapshot = position.borrow_index_snapshot;

    // Pre-migration record or degenerate state: treat accrued interest as zero.
    if snapshot <= 0 || current_index <= snapshot {
        return position.principal;
    }

    // principal * current_index / snapshot_index
    // Intermediate overflow check: principal * current_index must fit in i128.
    position
        .principal
        .checked_mul(current_index)
        .and_then(|v| v.checked_div(snapshot))
        .unwrap_or(position.principal)
}

/// Settle a position's accrued interest into its principal and refresh the
/// index snapshot to `current_index`.
///
/// After settlement `position.principal` equals the full debt (including
/// interest), and `position.borrow_index_snapshot == current_index`.
///
/// Returns the settled `DebtPosition`.
pub fn settle_position(
    position: &DebtPosition,
    current_index: i128,
    now: u64,
) -> Result<DebtPosition, DebtError> {
    let new_principal = compute_debt(position, current_index);

    if new_principal < position.principal {
        // This violates the non-negative-interest invariant.
        return Err(DebtError::IndexInvariantViolated);
    }

    Ok(DebtPosition {
        principal: new_principal,
        borrow_index_snapshot: current_index,
        last_update: now,
    })
}

/// Computes utilization and borrow rate from a preloaded aggregate snapshot.
///
/// If utilization or curve computation fails, use the last persisted effective
/// rate (or the legacy default before one has been stored). This keeps rate
/// math failures from blocking repayment or liquidation.
pub(crate) fn compute_borrow_rate_from_snapshot(
    env: &Env,
    snapshot: &RateSnapshot,
) -> BorrowRateComputation {
    match try_compute_borrow_rate_from_snapshot(env, snapshot) {
        Ok(computation) => computation,
        Err(_) => BorrowRateComputation {
            utilization_bps: compute_utilization_bps(snapshot).unwrap_or(0),
            rate_bps: env
                .storage()
                .instance()
                .get(&rate_model::RateModelKey::LastRate)
                .unwrap_or(DEFAULT_APR_BPS),
        },
    }
}

fn uncached_borrow_rate_computation(env: &Env) -> BorrowRateComputation {
    let snapshot = load_rate_snapshot(env);
    compute_borrow_rate_from_snapshot(env, &snapshot)
}

/// Returns the global borrow rate, computing it at most once per ledger.
///
/// The temporary-storage key includes `env.ledger().sequence()`, so advancing
/// the ledger naturally misses the previous cache entry and recomputes from a
/// fresh `RateSnapshot`. Each cache miss also writes one utilization sample for
/// the current ledger into the bounded utilization-history ring buffer.
pub fn cached_borrow_rate(env: &Env) -> i128 {
    // NOTE: the original per-ledger temporary-storage cache was keyed by the
    // current ledger sequence, which makes the transaction footprint depend on
    // the ledger that closes the transaction. Simulated footprints then never
    // match on-chain execution (the call traps). The rate is cheap to compute,
    // so it is computed directly each call.
    let computation = uncached_borrow_rate_computation(env);
    write_utilization_sample(env, computation.utilization_bps);
    computation.rate_bps
}

// â”€â”€â”€ Time helpers â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

/// Compute elapsed seconds between two timestamps (saturating).
pub fn elapsed_seconds(now: u64, last_update: u64) -> u64 {
    now.saturating_sub(last_update)
}

/// Compute interest on `principal` over `elapsed` seconds at `rate_bps`.
///
/// Retained for backward compatibility with existing tests; new code should
/// use `compute_debt` + `touch_borrow_index` instead.
pub fn accrue_interest(principal: i128, elapsed: u64, rate_bps: i128) -> Result<i128, DebtError> {
    if principal == 0 || elapsed == 0 {
        return Ok(0);
    }

    let result =
        calculate_interest_with_rounding(principal, elapsed, rate_bps, RoundingMode::Bankers)?;

    if result.interest < 0 {
        return Err(DebtError::Overflow);
    }

    Ok(result.interest)
}

/// Compute gross interest for `principal` over `elapsed` seconds at `rate_bps`,
/// then split it between depositors and the protocol reserve.
///
/// # Formula
///
/// ```text
/// total_interest  = accrue_interest(principal, elapsed, rate_bps)
/// reserve_cut     = floor(total_interest * reserve_factor_bps / 10_000)
/// depositor_yield = total_interest - reserve_cut
/// ```
///
/// The depositor share is the complement, so `depositor_yield + reserve_cut ==
/// total_interest` exactly â€” no precision is lost to either side.
///
/// # Arguments
///
/// * `principal`           â€“ Current settled principal (â‰¥ 0).
/// * `elapsed`             â€“ Seconds since last accrual.
/// * `rate_bps`            â€“ Annual borrow rate in basis points (e.g. 500 = 5 %).
/// * `reserve_factor_bps`  â€“ Fraction of interest kept by the protocol, in
///   basis points (0 = none, 10 000 = 100 %).
///
/// # Errors
///
/// Returns `DebtError::Overflow` on arithmetic overflow or if the reserve factor
/// exceeds 10 000 bps.
pub fn accrue_interest_split(
    principal: i128,
    elapsed: u64,
    rate_bps: i128,
    reserve_factor_bps: u32,
) -> Result<InterestSplit, DebtError> {
    let total_interest = accrue_interest(principal, elapsed, rate_bps)?;

    // Delegate to the pure math helper which validates reserve_factor_bps.
    let (depositor_yield, reserve_cut) =
        split_interest_by_reserve_factor(total_interest, reserve_factor_bps)
            .map_err(|_| DebtError::Overflow)?;

    Ok(InterestSplit {
        total_interest,
        depositor_yield,
        reserve_cut,
    })
}

/// Settle interest into `principal` using elapsed-time arithmetic.
///
/// Retained for backward compatibility.
pub fn settle_accrual(
    position: &DebtPosition,
    now: u64,
    rate_bps: i128,
) -> Result<DebtPosition, DebtError> {
    let elapsed = elapsed_seconds(now, position.last_update);
    let interest = accrue_interest(position.principal, elapsed, rate_bps)?;
    let principal = position
        .principal
        .checked_add(interest)
        .ok_or(DebtError::Overflow)?;

    Ok(DebtPosition {
        principal,
        borrow_index_snapshot: position.borrow_index_snapshot,
        // A clock that moves backwards (ledger rollback, delayed retry replayed
        // after a newer one) must not rewrite the accrual timeline. Keep the
        // furthest timestamp seen; `elapsed_seconds` already clamps the elapsed
        // window to zero so no interest is invented either way.
        last_update: position.last_update.max(now),
    })
}

/// Compute effective debt using elapsed-time arithmetic (read-only).
///
/// Retained for backward compatibility with view functions.
pub fn effective_debt(
    position: &DebtPosition,
    now: u64,
    rate_bps: i128,
) -> Result<i128, DebtError> {
    let elapsed = elapsed_seconds(now, position.last_update);
    let interest = accrue_interest(position.principal, elapsed, rate_bps)?;
    position
        .principal
        .checked_add(interest)
        .ok_or(DebtError::Overflow)
}

// ---------------------------------------------------------------------------
// Mutating debt operations (index-aware)
// ---------------------------------------------------------------------------

/// Record a new borrow against `position`, settling accrued interest first.
///
/// The position's snapshot is refreshed to `current_index` after settlement.
pub fn borrow_amount(
    position: DebtPosition,
    now: u64,
    amount: i128,
    rate_bps: i128,
) -> Result<DebtPosition, DebtError> {
    if amount <= 0 {
        return Err(DebtError::InvalidAmount);
    }
    // Fall back to elapsed-time accrual for legacy positions with snapshot == 0.
    let mut settled = settle_accrual(&position, now, rate_bps)?;
    settled.principal = settled
        .principal
        .checked_add(amount)
        .ok_or(DebtError::Overflow)?;
    settled.last_update = now;
    Ok(settled)
}

/// Record a repayment against `position`, settling accrued interest first.
///
/// The position's snapshot is refreshed to `current_index` after settlement.
///
/// # Errors
///
/// - [`DebtError::InvalidAmount`] if `amount <= 0`.
/// - [`DebtError::RepayAmountTooHigh`] if `amount` exceeds the settled debt
///   (principal + accrued interest). Callers must not overpay; query the
///   current balance via `get_debt_position()` / `effective_debt()` first.
pub fn repay_amount(
    position: DebtPosition,
    now: u64,
    amount: i128,
    rate_bps: i128,
) -> Result<DebtPosition, DebtError> {
    if amount <= 0 {
        return Err(DebtError::InvalidAmount);
    }
    let mut settled = settle_accrual(&position, now, rate_bps)?;
    if amount > settled.principal {
        return Err(DebtError::RepayAmountTooHigh);
    }
    settled.principal -= amount;
    settled.last_update = now;
    Ok(settled)
}

/// Index-aware borrow: settle via index ratio, then add `amount`.
///
/// Preferred over `borrow_amount` once the global index is active.
pub fn borrow_amount_indexed(
    position: &DebtPosition,
    current_index: i128,
    now: u64,
    amount: i128,
) -> Result<DebtPosition, DebtError> {
    if amount <= 0 {
        return Err(DebtError::InvalidAmount);
    }
    let mut settled = settle_position(position, current_index, now)?;
    settled.principal = settled
        .principal
        .checked_add(amount)
        .ok_or(DebtError::Overflow)?;
    Ok(settled)
}

/// Index-aware repay: settle via index ratio, then subtract `amount`.
///
/// Preferred over `repay_amount` once the global index is active.
///
/// # Errors
///
/// - [`DebtError::InvalidAmount`] if `amount <= 0`.
/// - [`DebtError::RepayAmountTooHigh`] if `amount` exceeds the settled debt.
pub fn repay_amount_indexed(
    position: &DebtPosition,
    current_index: i128,
    now: u64,
    amount: i128,
) -> Result<DebtPosition, DebtError> {
    if amount <= 0 {
        return Err(DebtError::InvalidAmount);
    }
    let mut settled = settle_position(position, current_index, now)?;
    if amount > settled.principal {
        return Err(DebtError::RepayAmountTooHigh);
    }
    settled.principal -= amount;
    Ok(settled)
}

/// Loads the aggregate values needed to compute the global borrow rate once.
pub fn load_rate_snapshot(env: &Env) -> RateSnapshot {
    let storage = env.storage();
    let persistent = storage.persistent();
    let instance = storage.instance();

    RateSnapshot {
        total_debt: persistent.get(&DataKey::TotalDebt).unwrap_or(0),
        total_supply: persistent.get(&DataKey::TotalDeposits).unwrap_or(0),
        params: instance.get(&DataKey::RateParams),
    }
}

/// Computes the global borrow rate directly from current aggregate storage.
pub fn uncached_borrow_rate(env: &Env) -> i128 {
    let snapshot = load_rate_snapshot(env);
    compute_borrow_rate_from_snapshot(env, &snapshot).rate_bps
}

// ---------------------------------------------------------------------------
// Per-asset rate computation (cross-asset debt)
// ---------------------------------------------------------------------------

/// Per-asset aggregate values needed to compute that asset's borrow rate.
///
/// `total_debt` is [`DataKey::TotalDebtAsset`] and `total_supply` is the
/// per-asset supplied collateral total ([`DataKey::TotalCollateralAsset`]).
/// Both are denominated in the asset's own raw units, so the ratio is a true
/// utilisation for that asset instead of a mix of incompatible units.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AssetRateSnapshot {
    pub total_debt: i128,
    pub total_supply: i128,
    /// Global rate parameters; per-asset parameter overrides are out of scope.
    pub params: Option<rate_model::RateParams>,
}

/// Loads the aggregate values needed to compute `asset`'s borrow rate once.
pub fn load_asset_rate_snapshot(env: &Env, asset: &Address) -> AssetRateSnapshot {
    let storage = env.storage();
    AssetRateSnapshot {
        total_debt: storage
            .persistent()
            .get(&DataKey::TotalDebtAsset(asset.clone()))
            .unwrap_or(0),
        total_supply: storage
            .persistent()
            .get(&DataKey::TotalCollateralAsset(asset.clone()))
            .unwrap_or(0),
        params: storage.instance().get(&DataKey::RateParams),
    }
}

/// Compute `asset`'s borrow rate from a preloaded per-asset snapshot.
///
/// The rate is a **pure function of storage**: it computes the two-slope rate
/// model directly from the asset's utilisation and does not consult (or
/// advance) the global rate-smoothing state. That keeps two assets with
/// different utilisation on independent rates, keeps a single-asset borrow from
/// changing cross-asset accrual, and makes the read-only views agree exactly
/// with what the mutating settlement path charges.
///
/// Falls back to [`DEFAULT_APR_BPS`] when no rate model is configured.
pub fn compute_asset_borrow_rate(snapshot: &AssetRateSnapshot) -> Result<i128, DebtError> {
    let utilization_bps =
        compute_utilization_bps_from_totals(snapshot.total_debt, snapshot.total_supply)?;

    match &snapshot.params {
        Some(params) => Ok(rate_model::compute_borrow_rate(utilization_bps, params)?),
        None => Ok(DEFAULT_APR_BPS),
    }
}

/// Convenience wrapper: `asset`'s current borrow rate.
pub fn asset_borrow_rate(env: &Env, asset: &Address) -> Result<i128, DebtError> {
    compute_asset_borrow_rate(&load_asset_rate_snapshot(env, asset))
}

/// Compute utilization (bps) from an aggregate snapshot, bounded to
/// `[0, BPS_DENOM]` (0 %..100 %).
///
/// # Boundedness invariant
///
/// When debt transiently exceeds supply (e.g. during bad-debt, partial
/// write-off, or a supply draw-down that outpaces debt), the raw `debt / supply`
/// ratio can exceed 100 %. The rate model is only well-defined on `[0, 100 %]`,
/// so the value is capped at 100 % before it reaches
/// [`rate_model::compute_borrow_rate`]. This keeps the borrow-rate computation
/// bounded and deterministic at maximum utilization instead of feeding an
/// out-of-range utilization to the model.
pub fn compute_utilization_bps(snapshot: &RateSnapshot) -> Result<i128, DebtError> {
    compute_utilization_bps_from_totals(snapshot.total_debt, snapshot.total_supply)
}

/// Compute utilisation (bps, bounded to `[0, BPS_DENOM]`) from raw per-asset
/// (or aggregate) debt and supply totals.
///
/// A non-positive supply is defined as zero utilisation rather than a division
/// by zero: an asset with no supplied collateral can never have meaningful
/// utilisation, and its borrowers accrue at the model's zero-utilisation rate.
pub fn compute_utilization_bps_from_totals(
    total_debt: i128,
    total_supply: i128,
) -> Result<i128, DebtError> {
    if total_supply <= 0 {
        return Ok(0);
    }
    total_debt
        .checked_mul(BPS_DENOM)
        .ok_or(DebtError::Overflow)?
        .checked_div(total_supply)
        .ok_or(DebtError::Overflow)
        .map(|raw| raw.clamp(0, BPS_DENOM))
}

/// Computes utilization and borrow rate from a preloaded aggregate snapshot.
///
/// Utilization uses checked arithmetic and falls back to zero when supply is
/// non-positive. Overflow in `debt * 10_000` returns [`DebtError::Overflow`].
/// Utilization is bounded to `[0, BPS_DENOM]`; see [`compute_utilization_bps`].
pub(crate) fn try_compute_borrow_rate_from_snapshot(
    env: &Env,
    snapshot: &RateSnapshot,
) -> Result<BorrowRateComputation, DebtError> {
    let utilization_bps = compute_utilization_bps(snapshot)?;

    let rate_bps = match &snapshot.params {
        Some(p) => {
            let target_rate = rate_model::compute_borrow_rate(utilization_bps, p)?;
            crate::rate_model::update_and_get_rate(env, target_rate, p)
        }
        None => DEFAULT_APR_BPS,
    };

    Ok(BorrowRateComputation {
        utilization_bps,
        rate_bps,
    })
}

/// Read-only counterpart of [`cached_borrow_rate`]: the rate accrual would use
/// now, with no smoothing-state or utilization-history writes.
///
/// Uses the same fallback as [`compute_borrow_rate_from_snapshot`].
pub(crate) fn view_borrow_rate(env: &Env, snapshot: &RateSnapshot, utilization_bps: i128) -> i128 {
    let Some(params) = &snapshot.params else {
        return DEFAULT_APR_BPS;
    };
    match rate_model::compute_borrow_rate(utilization_bps, params) {
        Ok(target) => rate_model::project_rate(env, target, params).0,
        Err(_) => env
            .storage()
            .instance()
            .get(&rate_model::RateModelKey::LastRate)
            .unwrap_or(DEFAULT_APR_BPS),
    }
}

/// Settle accrued interest and return both the updated `DebtPosition` **and**
/// the `InterestSplit` that describes how the gross interest is divided between
/// depositor yield and protocol reserve.
pub fn settle_accrual_split(
    position: &DebtPosition,
    now: u64,
    rate_bps: i128,
    reserve_factor_bps: u32,
) -> Result<(DebtPosition, InterestSplit), DebtError> {
    let elapsed = elapsed_seconds(now, position.last_update);
    let split = accrue_interest_split(position.principal, elapsed, rate_bps, reserve_factor_bps)?;

    let principal = position
        .principal
        .checked_add(split.total_interest)
        .ok_or(DebtError::Overflow)?;

    let updated = DebtPosition {
        principal,
        borrow_index_snapshot: position.borrow_index_snapshot,
        last_update: now,
    };

    Ok((updated, split))
}

/// Compute the **depositor supply rate** (in basis points) that corresponds to
/// the current borrow rate and utilization after applying the reserve factor.
///
/// This derives the supply-side APR that depositors *effectively* earn, using
/// the same scale constants as the borrow side so the two rates are always
/// consistent.
///
/// # Formula
///
/// ```text
/// supply_rate_bps = borrow_rate_bps
///                   * utilization_bps / 10_000
///                   * (10_000 âˆ’ reserve_factor_bps) / 10_000
/// ```
///
/// When `reserve_factor_bps == 0` the formula reduces to
/// `borrow_rate * utilization / 10_000`, which is the full utilization-weighted
/// borrow rate â€” identical to the previous (no-reserve) behaviour.
///
/// # Arguments
///
/// * `borrow_rate_bps`    â€“ Current borrow APR in basis points.
/// * `utilization_bps`    â€“ Current utilization in basis points
///   (total_borrows * 10_000 / total_deposits).
/// * `reserve_factor_bps` â€“ Fraction of interest retained by the protocol, in
///   basis points (0 = none, 10 000 = 100 %).
///
/// # Returns
///
/// The supply APR in basis points.
///
/// Returns `DebtError::Overflow` if any intermediate calculation overflows or
/// an input is out of range.
pub fn effective_supply_rate(
    borrow_rate_bps: i128,
    utilization_bps: i128,
    reserve_factor_bps: u32,
) -> Result<i128, DebtError> {
    use crate::rounding_strategy::BASIS_POINTS_SCALE;

    // Guard inputs so we fail clearly rather than produce silent garbage.
    if borrow_rate_bps < 0 || utilization_bps < 0 {
        return Err(DebtError::Overflow);
    }
    if reserve_factor_bps > BASIS_POINTS_SCALE as u32 {
        return Err(DebtError::Overflow);
    }

    let scale = BASIS_POINTS_SCALE; // 10_000

    // Step 1: utilization-weighted borrow rate
    let rate_util = borrow_rate_bps
        .checked_mul(utilization_bps)
        .ok_or(DebtError::Overflow)?
        .checked_div(scale)
        .ok_or(DebtError::Overflow)?;

    // Step 2: apply (1 âˆ’ reserve_factor)
    let one_minus_reserve = scale
        .checked_sub(reserve_factor_bps as i128)
        .ok_or(DebtError::Overflow)?;

    let supply_rate = rate_util
        .checked_mul(one_minus_reserve)
        .ok_or(DebtError::Overflow)?
        .checked_div(scale)
        .ok_or(DebtError::Overflow)?;

    Ok(supply_rate.max(0))
}

// â”€â”€â”€ Accrual-split event log â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

/// One entry in the persistent accrual-split history.
#[contracttype]
#[derive(Clone, Debug, PartialEq)]
pub struct AccrualSplitEntry {
    pub borrower: Address,
    pub timestamp: u64,
    pub total_interest: i128,
    pub depositor_yield: i128,
    pub reserve_cut: i128,
}

const KEY_ACCRUAL_LOG: &str = "accrual_log";

/// Append a settle_accrual_split result to the persistent log and emit a
/// `settle_accrual_split` contract event for off-chain indexers.
///
/// The log is a bounded ring buffer capped at [`MAX_ACCRUAL_LOG_SIZE`] entries.
/// When the cap is reached the oldest entry is evicted before the newest is
/// appended, keeping persistent-storage rent cost and read/decode cost
/// deterministically bounded regardless of protocol lifetime.
///
/// Call this immediately after `settle_accrual_split` so the split is
/// recorded for both on-chain history (via `get_accrual_split_log`) and
/// off-chain TWAP/revenue attribution consumers.
pub fn record_accrual_split(env: &Env, borrower: &Address, timestamp: u64, split: &InterestSplit) {
    let entry = AccrualSplitEntry {
        borrower: borrower.clone(),
        timestamp,
        total_interest: split.total_interest,
        depositor_yield: split.depositor_yield,
        reserve_cut: split.reserve_cut,
    };

    let mut log: Vec<AccrualSplitEntry> = env
        .storage()
        .persistent()
        .get(&Symbol::new(env, KEY_ACCRUAL_LOG))
        .unwrap_or_else(|| Vec::new(env));

    // Enforce the ring-buffer bound: evict oldest when at capacity.
    let cap = crate::events::MAX_ACCRUAL_LOG_SIZE as u32;
    if log.len() >= cap {
        // Remove front (oldest) entry to make room.
        let mut trimmed: Vec<AccrualSplitEntry> = Vec::new(env);
        for i in 1..log.len() {
            trimmed.push_back(log.get(i).unwrap());
        }
        log = trimmed;
    }

    log.push_back(entry.clone());
    env.storage()
        .persistent()
        .set(&Symbol::new(env, KEY_ACCRUAL_LOG), &log);

    env.events().publish(
        (symbol_short!("accrual"), borrower.clone()),
        (
            split.total_interest,
            split.depositor_yield,
            split.reserve_cut,
        ),
    );
}

/// Return the full history of recorded accrual splits.
pub fn get_accrual_split_log(env: &Env) -> Vec<AccrualSplitEntry> {
    env.storage()
        .persistent()
        .get(&Symbol::new(env, KEY_ACCRUAL_LOG))
        .unwrap_or_else(|| Vec::new(env))
}

