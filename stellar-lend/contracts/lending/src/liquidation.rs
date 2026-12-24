//! Shared liquidation arithmetic, shortfall/bad-debt recognition, transfer
//! settlement, and execution logic for both single-asset (`liquidate`) and
//! cross-asset (`liquidate_cross_asset`) entrypoints.
//!
//! # Rounding Policy Differences (Preserved Intentionally)
//!
//! Both paths use floor rounding everywhere so sub-unit remainders favor
//! protocol solvency, and both share [`compute_max_repay`], [`cap_repay_amount`],
//! and [`compute_seize`]. When converting repaid debt into seized collateral
//! with oracle prices, the two entrypoints historically used different division
//! decompositions:
//!
//! - **Single-asset with cross-asset valuation** ([`SeizePricing::SingleStepPriced`]):
//!   Single checked `i128` floor division:
//!   `floor((actual_repay * debt_price * (BPS_DENOM + incentive_bps)) / (collateral_price * BPS_DENOM))`.
//! - **Cross-asset** ([`SeizePricing::TwoStepPriced`]):
//!   Two sequential [`math::checked_mul_div_floor`] divisions:
//!   first `base = floor(actual_repay * debt_price / collateral_price)`, then
//!   `seized = floor(base * (BPS_DENOM + incentive_bps) / BPS_DENOM)`.
//!   Splitting the division avoids `i128` intermediate overflow for large prices
//!   and amounts, at the cost of up to 1 unit of extra floor truncation favoring
//!   the protocol.
//! - **Single-asset unpriced** ([`SeizePricing::Unpriced`]):
//!   1:1 raw units via `math::checked_mul_div_floor(actual_repay, BPS_DENOM + incentive_bps, BPS_DENOM)`.
//!
//! Each path keeps its existing [`SeizePricing`] mode so liquidation outputs
//! remain bit-for-bit identical across existing suites.

use soroban_sdk::{token::Client as TokenClient, Address, Env};
use stellar_lend_common::BPS_DENOM;

use crate::{
    cross_asset, current_borrow_rate, debt, decrement_isolation_debt, draw_insurance,
    emit_bad_debt_increased, extend_first_unhealthy_ttl, load_debt, math, pause_is_active,
    read_emergency_state, require_fresh_valuation_prices, require_initialized,
    require_no_active_flash_loan, save_debt, settle_and_accrue_insurance,
    should_release_isolation_debt, uses_cross_asset_valuation, value_collateral, value_debt,
    BadDebtEvent, CrossLiquidationEvent, DataKey, DebtPosition, EmergencyState, LendingContract,
    LendingError, LiquidationEventV1, PauseType, HEALTH_FACTOR_SCALE,
    LIQUIDATION_PREVIEW_GRACE_PERIOD, LIQUIDATION_PREVIEW_HEALTHY,
    LIQUIDATION_PREVIEW_INVALID_AMOUNT, LIQUIDATION_PREVIEW_NOT_INITIALIZED,
    LIQUIDATION_PREVIEW_PAUSED, LIQUIDATION_PREVIEW_STALE_PRICE, SCHEMA_VERSION_V1,
};

pub(crate) struct LiquidationComputation {
    pub(crate) col_key: DataKey,
    pub(crate) collateral: i128,
    pub(crate) settled_position: DebtPosition,
    pub(crate) debt: i128,
    pub(crate) accrued_interest: i128,
    pub(crate) threshold_bps: i128,
    pub(crate) hf: i128,
    pub(crate) max_repay: i128,
    pub(crate) actual_repay: i128,
    pub(crate) seized_collateral: i128,
    pub(crate) final_seized: i128,
    pub(crate) bonus: i128,
}

pub(crate) struct LiquidationRejection {
    pub(crate) error: LendingError,
    pub(crate) reason_code: u32,
    pub(crate) max_repay: i128,
}

/// Pricing and rounding mode for [`compute_seize`].
///
/// See module-level documentation for the exact rounding difference between
/// [`SeizePricing::SingleStepPriced`] and [`SeizePricing::TwoStepPriced`].
pub(crate) enum SeizePricing {
    /// Same-unit 1:1 seizure (single-asset mode without cross-asset valuation).
    Unpriced,
    /// Single-step checked `i128` division used by `liquidate` and
    /// `preview_liquidation` when `uses_cross_asset_valuation` is enabled.
    SingleStepPriced {
        debt_price: i128,
        collateral_price: i128,
    },
    /// Two-step `checked_mul_div_floor` used by `liquidate_cross_asset`.
    TwoStepPriced {
        debt_price: i128,
        collateral_price: i128,
    },
}

/// Selects which bad-debt event payload to emit when a shortfall leaves
/// residual bad debt after drawing from the insurance fund.
pub(crate) enum BadDebtEventStyle {
    /// Emits `BadDebtEvent` (single-asset `liquidate` path).
    SingleAsset,
    /// Emits `BadDebtIncreasedEvent` via `emit_bad_debt_increased`
    /// (`liquidate_cross_asset` path).
    CrossAsset,
}

/// Compute the maximum debt repayable in a single liquidation call under the
/// governed close-factor cap (`floor(debt * close_factor_bps / BPS_DENOM)`).
pub(crate) fn compute_max_repay(debt: i128, close_factor_bps: i128) -> Result<i128, LendingError> {
    math::checked_mul_div_floor(debt, close_factor_bps, BPS_DENOM)
        .map_err(|_| LendingError::Overflow)
}

/// Cap `requested` by `max_repay` and reject non-positive effective repayments.
pub(crate) fn cap_repay_amount(requested: i128, max_repay: i128) -> Result<i128, LendingError> {
    let actual_repay = requested.min(max_repay);
    if actual_repay <= 0 {
        return Err(LendingError::InvalidAmount);
    }
    Ok(actual_repay)
}

/// Compute `(seized_collateral, base_collateral)` for `actual_repay` with
/// `incentive_bps` under the caller's [`SeizePricing`] mode.
pub(crate) fn compute_seize(
    actual_repay: i128,
    incentive_bps: i128,
    pricing: SeizePricing,
) -> Result<(i128, i128), LendingError> {
    match pricing {
        SeizePricing::Unpriced => {
            let seized =
                math::checked_mul_div_floor(actual_repay, BPS_DENOM + incentive_bps, BPS_DENOM)
                    .map_err(|_| LendingError::Overflow)?;
            Ok((seized, actual_repay))
        }
        SeizePricing::SingleStepPriced {
            debt_price,
            collateral_price,
        } => {
            let numerator = actual_repay
                .checked_mul(debt_price)
                .and_then(|value| value.checked_mul(BPS_DENOM + incentive_bps))
                .ok_or(LendingError::Overflow)?;
            let denominator = collateral_price
                .checked_mul(BPS_DENOM)
                .ok_or(LendingError::Overflow)?;
            if denominator == 0 {
                return Err(LendingError::PriceUnavailable);
            }
            let seized = numerator
                .checked_div(denominator)
                .ok_or(LendingError::Overflow)?;
            let base = actual_repay
                .checked_mul(debt_price)
                .and_then(|v| v.checked_div(collateral_price))
                .ok_or(LendingError::Overflow)?;
            Ok((seized, base))
        }
        SeizePricing::TwoStepPriced {
            debt_price,
            collateral_price,
        } => {
            let repay_in_col_units =
                math::checked_mul_div_floor(actual_repay, debt_price, collateral_price)
                    .map_err(|_| LendingError::Overflow)?;
            let seized = math::checked_mul_div_floor(
                repay_in_col_units,
                BPS_DENOM + incentive_bps,
                BPS_DENOM,
            )
            .map_err(|_| LendingError::Overflow)?;
            Ok((seized, repay_in_col_units))
        }
    }
}

/// Cap seized collateral to `available_collateral`, draw any shortfall from the
/// insurance fund first, record any residual as protocol `DataKey::BadDebt`,
/// and emit the path's bad-debt event. Returns `final_seized`.
pub(crate) fn recognize_shortfall_and_bad_debt(
    env: &Env,
    borrower: &Address,
    seized_collateral: i128,
    available_collateral: i128,
    event_style: BadDebtEventStyle,
) -> Result<i128, LendingError> {
    if seized_collateral <= available_collateral {
        return Ok(seized_collateral);
    }

    let shortfall = seized_collateral
        .checked_sub(available_collateral)
        .ok_or(LendingError::Overflow)?;
    let insurance_drawn = draw_insurance(env, shortfall)?;
    let residual = shortfall
        .checked_sub(insurance_drawn)
        .ok_or(LendingError::Overflow)?;
    if residual > 0 {
        let current_bad_debt: i128 = env
            .storage()
            .persistent()
            .get(&DataKey::BadDebt)
            .unwrap_or(0i128);
        let new_bad_debt = current_bad_debt
            .checked_add(residual)
            .ok_or(LendingError::Overflow)?;
        env.storage()
            .persistent()
            .set(&DataKey::BadDebt, &new_bad_debt);
        crate::ttl::bump_global(env, &DataKey::BadDebt);
        match event_style {
            BadDebtEventStyle::SingleAsset => {
                BadDebtEvent {
                    borrower: borrower.clone(),
                    amount: residual,
                }
                .publish(env);
            }
            BadDebtEventStyle::CrossAsset => {
                emit_bad_debt_increased(env, borrower, residual, new_bad_debt);
            }
        }
    }

    Ok(available_collateral)
}

/// Clear `DataKey::FirstUnhealthyTimestamp(borrower)` when the post-liquidation
/// health factor is restored to `>= HEALTH_FACTOR_SCALE`.
pub(crate) fn clear_first_unhealthy_if_healed(env: &Env, borrower: &Address, hf_after: i128) {
    if hf_after >= HEALTH_FACTOR_SCALE {
        let first_unhealthy_key = DataKey::FirstUnhealthyTimestamp(borrower.clone());
        if env.storage().persistent().has(&first_unhealthy_key) {
            env.storage().persistent().remove(&first_unhealthy_key);
        }
    }
}

/// Settle liquidation token transfers in checks-effects-interactions order:
/// transfer `actual_repay` of `debt_asset` from `liquidator` into the contract,
/// then transfer `final_seized` of `collateral_asset` from the contract to
/// `liquidator`.
pub(crate) fn settle_transfers(
    env: &Env,
    liquidator: &Address,
    debt_asset: &Address,
    collateral_asset: &Address,
    actual_repay: i128,
    final_seized: i128,
) {
    let debt_token_client = TokenClient::new(env, debt_asset);
    let collateral_token_client = TokenClient::new(env, collateral_asset);
    debt_token_client.transfer(liquidator, env.current_contract_address(), &actual_repay);
    collateral_token_client.transfer(&env.current_contract_address(), liquidator, &final_seized);
}

/// Debug-only post-liquidation accounting invariant:
/// verifies `sum(user debt) == TotalDebt` when the borrower index is populated.
///
/// Compiled out of release / WASM builds (`debug-assertions = false`).
#[inline]
pub(crate) fn debug_assert_total_debt_invariant(env: &Env) {
    #[cfg(debug_assertions)]
    {
        let borrowers = crate::borrower_index::all_borrowers(env);
        if !borrowers.is_empty() {
            let mut sum_debt: i128 = 0;
            for i in 0..borrowers.len() {
                let u = borrowers.get(i).unwrap();
                sum_debt = sum_debt.saturating_add(load_debt(env, &u).principal);
            }
            if let Some(td) = env
                .storage()
                .persistent()
                .get::<DataKey, i128>(&DataKey::TotalDebt)
            {
                debug_assert_eq!(sum_debt, td, "sum(user debt) == TotalDebt");
            }
        }
    }
    #[cfg(not(debug_assertions))]
    let _ = env;
}

/// Shared liquidation eligibility and seizure computation used by both
/// [`LendingContract::preview_liquidation`] (`mutate == false`) and
/// [`LendingContract::liquidate`] (`mutate == true`).
pub(crate) fn compute_single_asset_liquidation(
    env: &Env,
    borrower: &Address,
    amount: i128,
    mutate: bool,
) -> Result<LiquidationComputation, LiquidationRejection> {
    if require_initialized(env).is_err() {
        return Err(LiquidationRejection {
            error: LendingError::NotInitialized,
            reason_code: LIQUIDATION_PREVIEW_NOT_INITIALIZED,
            max_repay: 0,
        });
    }

    let is_paused = pause_is_active(env, PauseType::All)
        || pause_is_active(env, PauseType::Liquidation)
        || matches!(read_emergency_state(env), EmergencyState::Shutdown);
    if is_paused {
        return Err(LiquidationRejection {
            error: LendingError::Unauthorized,
            reason_code: LIQUIDATION_PREVIEW_PAUSED,
            max_repay: 0,
        });
    }

    if let Err(err) = require_fresh_valuation_prices(env) {
        return Err(LiquidationRejection {
            error: err,
            reason_code: LIQUIDATION_PREVIEW_STALE_PRICE,
            max_repay: 0,
        });
    }

    if require_no_active_flash_loan(env).is_err() {
        return Err(LiquidationRejection {
            error: LendingError::Unauthorized,
            reason_code: LIQUIDATION_PREVIEW_NOT_INITIALIZED,
            max_repay: 0,
        });
    }

    let col_key = DataKey::Collateral(borrower.clone());
    let collateral: i128 = env.storage().persistent().get(&col_key).unwrap_or(0);
    let position = load_debt(env, borrower);
    let prev_principal = position.principal;
    let now = env.ledger().timestamp();
    let rate = current_borrow_rate(env);

    let settled_position = if mutate {
        let settled = settle_and_accrue_insurance(env, &position, now, rate).map_err(|e| {
            LiquidationRejection {
                error: e,
                reason_code: LIQUIDATION_PREVIEW_HEALTHY,
                max_repay: 0,
            }
        })?;
        save_debt(env, borrower, &settled);
        settled
    } else {
        let current_index = debt::project_borrow_index(env, now, rate);
        if position.borrow_index_snapshot > 0 {
            debt::settle_position(&position, current_index, now).map_err(|_| {
                LiquidationRejection {
                    error: LendingError::Overflow,
                    reason_code: LIQUIDATION_PREVIEW_HEALTHY,
                    max_repay: 0,
                }
            })?
        } else {
            let mut settled =
                debt::settle_accrual(&position, now, rate).map_err(|_| LiquidationRejection {
                    error: LendingError::Overflow,
                    reason_code: LIQUIDATION_PREVIEW_HEALTHY,
                    max_repay: 0,
                })?;
            settled.borrow_index_snapshot = current_index;
            settled
        }
    };

    let debt = settled_position.principal;
    let accrued_interest = settled_position.principal.saturating_sub(prev_principal);

    if debt <= 0 {
        if mutate {
            clear_first_unhealthy_if_healed(env, borrower, HEALTH_FACTOR_SCALE);
        }
        return Err(LiquidationRejection {
            error: LendingError::PositionHealthy,
            reason_code: LIQUIDATION_PREVIEW_HEALTHY,
            max_repay: 0,
        });
    }

    let threshold_bps = LendingContract::get_liquidation_threshold_bps(env.clone());
    let collateral_value = value_collateral(env, collateral).map_err(|e| {
        let rc = if matches!(
            e,
            LendingError::PriceUnavailable | LendingError::StaleOracleTimestamp
        ) {
            LIQUIDATION_PREVIEW_STALE_PRICE
        } else {
            LIQUIDATION_PREVIEW_HEALTHY
        };
        LiquidationRejection {
            error: e,
            reason_code: rc,
            max_repay: 0,
        }
    })?;
    let debt_value = value_debt(env, debt).map_err(|e| {
        let rc = if matches!(
            e,
            LendingError::PriceUnavailable | LendingError::StaleOracleTimestamp
        ) {
            LIQUIDATION_PREVIEW_STALE_PRICE
        } else {
            LIQUIDATION_PREVIEW_HEALTHY
        };
        LiquidationRejection {
            error: e,
            reason_code: rc,
            max_repay: 0,
        }
    })?;
    let hf =
        math::checked_mul_div_floor(collateral_value, threshold_bps, debt_value).map_err(|_| {
            LiquidationRejection {
                error: LendingError::Overflow,
                reason_code: LIQUIDATION_PREVIEW_HEALTHY,
                max_repay: 0,
            }
        })?;

    if hf >= HEALTH_FACTOR_SCALE {
        if mutate {
            clear_first_unhealthy_if_healed(env, borrower, hf);
        }
        return Err(LiquidationRejection {
            error: LendingError::PositionHealthy,
            reason_code: LIQUIDATION_PREVIEW_HEALTHY,
            max_repay: 0,
        });
    }

    let close_factor_bps = LendingContract::close_factor_bps_config(env);
    let max_repay =
        compute_max_repay(debt, close_factor_bps).map_err(|error| LiquidationRejection {
            error,
            reason_code: LIQUIDATION_PREVIEW_HEALTHY,
            max_repay: 0,
        })?;

    let grace_secs = LendingContract::get_liquidation_grace_period(env.clone());
    if grace_secs > 0 {
        let first_unhealthy_key = DataKey::FirstUnhealthyTimestamp(borrower.clone());
        let first_unhealthy_ts = match env
            .storage()
            .persistent()
            .get::<DataKey, u64>(&first_unhealthy_key)
        {
            Some(ts) => ts,
            None => {
                if mutate {
                    env.storage().persistent().set(&first_unhealthy_key, &now);
                    extend_first_unhealthy_ttl(env, borrower);
                }
                return Err(LiquidationRejection {
                    error: LendingError::LiquidationGracePeriodActive,
                    reason_code: LIQUIDATION_PREVIEW_GRACE_PERIOD,
                    max_repay,
                });
            }
        };

        if mutate {
            extend_first_unhealthy_ttl(env, borrower);
        }

        if now < first_unhealthy_ts.saturating_add(grace_secs) {
            return Err(LiquidationRejection {
                error: LendingError::LiquidationGracePeriodActive,
                reason_code: LIQUIDATION_PREVIEW_GRACE_PERIOD,
                max_repay,
            });
        }
    }

    let actual_repay =
        cap_repay_amount(amount, max_repay).map_err(|error| LiquidationRejection {
            error,
            reason_code: LIQUIDATION_PREVIEW_INVALID_AMOUNT,
            max_repay,
        })?;

    let incentive_bps = LendingContract::liquidation_incentive_bps_config(env);
    let pricing = if uses_cross_asset_valuation(env) {
        let collateral_asset: Address = env
            .storage()
            .instance()
            .get(&DataKey::ValuationCollateralAsset)
            .ok_or(LiquidationRejection {
                error: LendingError::PriceUnavailable,
                reason_code: LIQUIDATION_PREVIEW_STALE_PRICE,
                max_repay,
            })?;
        let debt_asset: Address = env
            .storage()
            .instance()
            .get(&DataKey::ValuationDebtAsset)
            .ok_or(LiquidationRejection {
                error: LendingError::PriceUnavailable,
                reason_code: LIQUIDATION_PREVIEW_STALE_PRICE,
                max_repay,
            })?;
        let collateral_price = cross_asset::get_price_for_asset(env, &collateral_asset)
            .map_err(|e| LiquidationRejection {
                error: e,
                reason_code: LIQUIDATION_PREVIEW_STALE_PRICE,
                max_repay,
            })?
            .price;
        let debt_price = cross_asset::get_price_for_asset(env, &debt_asset)
            .map_err(|e| LiquidationRejection {
                error: e,
                reason_code: LIQUIDATION_PREVIEW_STALE_PRICE,
                max_repay,
            })?
            .price;
        if collateral_price <= 0 || debt_price <= 0 {
            return Err(LiquidationRejection {
                error: LendingError::PriceUnavailable,
                reason_code: LIQUIDATION_PREVIEW_STALE_PRICE,
                max_repay,
            });
        }
        SeizePricing::SingleStepPriced {
            debt_price,
            collateral_price,
        }
    } else {
        SeizePricing::Unpriced
    };

    let (seized_collateral, base_collateral) = compute_seize(actual_repay, incentive_bps, pricing)
        .map_err(|error| {
            let reason_code = if matches!(error, LendingError::PriceUnavailable) {
                LIQUIDATION_PREVIEW_STALE_PRICE
            } else {
                LIQUIDATION_PREVIEW_HEALTHY
            };
            LiquidationRejection {
                error,
                reason_code,
                max_repay,
            }
        })?;

    let final_seized = seized_collateral.min(collateral);
    let bonus = final_seized.saturating_sub(base_collateral);

    Ok(LiquidationComputation {
        col_key,
        collateral,
        settled_position,
        debt,
        accrued_interest,
        threshold_bps,
        hf,
        max_repay,
        actual_repay,
        seized_collateral,
        final_seized,
        bonus,
    })
}

/// Execute single-asset liquidation after auth, reentrancy, pause, and
/// flash-loan guards have passed.
pub(crate) fn execute_single_asset_liquidation(
    env: &Env,
    liquidator: &Address,
    borrower: &Address,
    debt_asset: &Address,
    collateral_asset: &Address,
    amount: i128,
) -> Result<i128, LendingError> {
    if uses_cross_asset_valuation(env) {
        let configured_debt_asset: Address = env
            .storage()
            .instance()
            .get(&DataKey::ValuationDebtAsset)
            .ok_or(LendingError::AssetNotConfigured)?;
        let configured_collateral_asset: Address = env
            .storage()
            .instance()
            .get(&DataKey::ValuationCollateralAsset)
            .ok_or(LendingError::AssetNotConfigured)?;
        if *debt_asset != configured_debt_asset || *collateral_asset != configured_collateral_asset
        {
            return Err(LendingError::AssetNotConfigured);
        }
    }

    let LiquidationComputation {
        col_key,
        collateral,
        settled_position,
        debt,
        accrued_interest,
        threshold_bps,
        hf,
        max_repay: _,
        actual_repay,
        seized_collateral,
        final_seized: _,
        bonus: _,
    } = compute_single_asset_liquidation(env, borrower, amount, true)
        .map_err(|rejection| rejection.error)?;

    let final_seized = recognize_shortfall_and_bad_debt(
        env,
        borrower,
        seized_collateral,
        collateral,
        BadDebtEventStyle::SingleAsset,
    )?;

    let new_debt = debt
        .checked_sub(actual_repay)
        .ok_or(LendingError::Overflow)?;
    let new_col = collateral
        .checked_sub(final_seized)
        .ok_or(LendingError::Overflow)?;

    // Recompute post-liquidation health factor before mutating position
    // storage so overflow aborts before any state is written.
    let hf_after = if new_debt > 0 {
        let new_collateral_value = value_collateral(env, new_col)?;
        let new_debt_value = value_debt(env, new_debt)?;
        math::checked_mul_div_floor(new_collateral_value, threshold_bps, new_debt_value)
            .map_err(|_| LendingError::Overflow)?
    } else {
        i128::MAX
    };

    let updated_position = DebtPosition {
        principal: new_debt,
        borrow_index_snapshot: settled_position.borrow_index_snapshot,
        last_update: settled_position.last_update,
    };
    save_debt(env, borrower, &updated_position);
    env.storage().persistent().set(&col_key, &new_col);

    let total_debt_key = DataKey::TotalDebt;
    let total_deposits_key = DataKey::TotalDeposits;

    if env.storage().persistent().has(&total_debt_key) {
        let total_debt: i128 = env.storage().persistent().get(&total_debt_key).unwrap_or(0);
        let total_debt_with_interest = total_debt
            .checked_add(accrued_interest)
            .ok_or(LendingError::Overflow)?;
        let new_total_debt = total_debt_with_interest
            .checked_sub(actual_repay)
            .ok_or(LendingError::Overflow)?;
        env.storage()
            .persistent()
            .set(&total_debt_key, &new_total_debt);
    }

    if env.storage().persistent().has(&total_deposits_key) {
        let total_deposits: i128 = env
            .storage()
            .persistent()
            .get(&total_deposits_key)
            .unwrap_or(0);
        let new_total_deposits = total_deposits
            .checked_sub(final_seized)
            .ok_or(LendingError::Overflow)?;
        env.storage()
            .persistent()
            .set(&total_deposits_key, &new_total_deposits);
    }

    debug_assert_total_debt_invariant(env);

    // Release the repaid principal once from any isolation bucket attributed
    // to the collateral asset.
    if should_release_isolation_debt(env, collateral_asset) {
        decrement_isolation_debt(env, collateral_asset, actual_repay)?;
    }

    clear_first_unhealthy_if_healed(env, borrower, hf_after);

    settle_transfers(
        env,
        liquidator,
        debt_asset,
        collateral_asset,
        actual_repay,
        final_seized,
    );

    let shortfall = seized_collateral.saturating_sub(final_seized);

    LiquidationEventV1 {
        schema_version: SCHEMA_VERSION_V1,
        liquidator: liquidator.clone(),
        borrower: borrower.clone(),
        repaid: actual_repay,
        seized: final_seized,
        health_factor_before: hf,
        shortfall,
    }
    .publish(env);

    Ok(actual_repay)
}

/// Execute cross-asset liquidation after auth, reentrancy, pause, and
/// flash-loan guards have passed.
pub(crate) fn execute_cross_asset_liquidation(
    env: &Env,
    liquidator: &Address,
    borrower: &Address,
    debt_asset: &Address,
    collateral_asset: &Address,
    repay_amount: i128,
) -> Result<i128, LendingError> {
    // Validate both assets are configured before any price lookup.
    cross_asset::validate_asset_params_configured(env, debt_asset)?;
    cross_asset::validate_asset_params_configured(env, collateral_asset)?;

    if repay_amount <= 0 {
        return Err(LendingError::InvalidAmount);
    }

    // Require fresh prices for every leg (fail-closed).
    cross_asset::ensure_position_prices_fresh_for_liquidation(env, borrower)?;

    // Compute aggregate health factor.
    let hf = cross_asset::compute_aggregate_health_factor(env, borrower)?;
    if hf >= HEALTH_FACTOR_SCALE {
        return Err(LendingError::PositionHealthy);
    }

    // Resolve oracle prices for the two chosen legs.
    let debt_price_record = cross_asset::get_price_for_asset(env, debt_asset)?;
    let col_price_record = cross_asset::get_price_for_asset(env, collateral_asset)?;
    if debt_price_record.price <= 0 || col_price_record.price <= 0 {
        return Err(LendingError::PriceFeedNotFound);
    }

    // Accrue interest on the debt leg.
    let now = env.ledger().timestamp();
    let position = cross_asset::load_debt_asset(env, borrower, debt_asset);
    let settled_position = cross_asset::settle_asset_position(env, debt_asset, &position, now)?;

    let debt = settled_position.principal;
    if debt <= 0 {
        return Err(LendingError::PositionHealthy);
    }

    // Apply close-factor cap.
    let close_factor_bps = LendingContract::close_factor_bps_config(env);
    let max_repay = compute_max_repay(debt, close_factor_bps)?;
    let actual_repay = cap_repay_amount(repay_amount, max_repay)?;

    // Compute seized collateral (two-step floor rounding).
    let incentive_bps = LendingContract::liquidation_incentive_bps_config(env);
    let (seized_collateral, _base) = compute_seize(
        actual_repay,
        incentive_bps,
        SeizePricing::TwoStepPriced {
            debt_price: debt_price_record.price,
            collateral_price: col_price_record.price,
        },
    )?;

    // Cap seized to available collateral; handle shortfall & bad debt.
    let available_collateral = cross_asset::load_collateral_asset(env, borrower, collateral_asset);
    let final_seized = recognize_shortfall_and_bad_debt(
        env,
        borrower,
        seized_collateral,
        available_collateral,
        BadDebtEventStyle::CrossAsset,
    )?;

    // Write updated debt position.
    let new_debt = debt
        .checked_sub(actual_repay)
        .ok_or(LendingError::Overflow)?;
    let updated_debt_position = DebtPosition {
        principal: new_debt,
        borrow_index_snapshot: settled_position.borrow_index_snapshot,
        last_update: settled_position.last_update,
    };
    cross_asset::save_debt_asset(env, borrower, debt_asset, &updated_debt_position);
    if new_debt == 0 {
        cross_asset::remove_from_user_debt_list(env, borrower, debt_asset);
    }

    // Update the per-asset total debt accumulator by the full change in
    // the borrower's stored principal (settled interest plus repayment).
    let total_debt_asset: i128 = env
        .storage()
        .persistent()
        .get(&DataKey::TotalDebtAsset(debt_asset.clone()))
        .unwrap_or(0);
    let principal_delta = updated_debt_position
        .principal
        .checked_sub(position.principal)
        .ok_or(LendingError::Overflow)?;
    let new_total_debt_asset = total_debt_asset
        .checked_add(principal_delta)
        .ok_or(LendingError::Overflow)?;
    if new_total_debt_asset < 0 {
        return Err(LendingError::Overflow);
    }
    env.storage().persistent().set(
        &DataKey::TotalDebtAsset(debt_asset.clone()),
        &new_total_debt_asset,
    );
    crate::ttl::bump_global(env, &DataKey::TotalDebtAsset(debt_asset.clone()));
    cross_asset::extend_debt_asset_ttl(env, borrower, debt_asset);

    // Write updated collateral balance.
    let new_col = available_collateral
        .checked_sub(final_seized)
        .ok_or(LendingError::Overflow)?;
    cross_asset::save_collateral_asset(env, borrower, collateral_asset, new_col);
    let total_supplied: i128 = env
        .storage()
        .persistent()
        .get(&DataKey::TotalCollateralAsset(collateral_asset.clone()))
        .unwrap_or(0);
    env.storage().persistent().set(
        &DataKey::TotalCollateralAsset(collateral_asset.clone()),
        &total_supplied.saturating_sub(final_seized),
    );
    crate::ttl::bump_global(
        env,
        &DataKey::TotalCollateralAsset(collateral_asset.clone()),
    );
    if new_col == 0 {
        cross_asset::remove_from_user_collateral_list(env, borrower, collateral_asset);
    } else {
        cross_asset::extend_collateral_asset_ttl(env, borrower, collateral_asset);
    }

    let total_col_asset = cross_asset::load_total_collateral_asset(env, collateral_asset);
    let new_total_col_asset = total_col_asset.saturating_sub(final_seized);
    env.storage().persistent().set(
        &DataKey::TotalCollateralAsset(collateral_asset.clone()),
        &new_total_col_asset,
    );
    crate::ttl::bump_global(
        env,
        &DataKey::TotalCollateralAsset(collateral_asset.clone()),
    );

    // Release isolation bucket if applicable.
    if should_release_isolation_debt(env, collateral_asset) {
        decrement_isolation_debt(env, collateral_asset, actual_repay)?;
    }

    // Clear unhealthy timestamp when position is healed.
    let hf_after = cross_asset::compute_aggregate_health_factor(env, borrower).unwrap_or(0);
    clear_first_unhealthy_if_healed(env, borrower, hf_after);

    // Token transfers (checks-effects-interactions).
    settle_transfers(
        env,
        liquidator,
        debt_asset,
        collateral_asset,
        actual_repay,
        final_seized,
    );

    // Emit event.
    let shortfall = seized_collateral.saturating_sub(final_seized);
    CrossLiquidationEvent {
        schema_version: SCHEMA_VERSION_V1,
        liquidator: liquidator.clone(),
        borrower: borrower.clone(),
        debt_asset: debt_asset.clone(),
        collateral_asset: collateral_asset.clone(),
        repaid: actual_repay,
        seized: final_seized,
        health_factor_before: hf,
        shortfall,
    }
    .publish(env);

    Ok(actual_repay)
}
