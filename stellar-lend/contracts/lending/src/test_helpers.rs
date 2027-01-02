//! Shared test helpers for sizing single-asset and cross-asset collateral
//! fixtures against the protocol's governed maximum LTV rather than the
//! liquidation threshold.

use crate::{DEFAULT_MAX_LTV_BPS, HEALTH_FACTOR_SCALE};

/// Minimum collateral required to borrow `debt` at `max_ltv_bps` (in basis
/// points), using ceiling division so `floor(collateral * max_ltv_bps /
/// HEALTH_FACTOR_SCALE) >= debt`.
pub(crate) fn collateral_for_ltv(debt: i128, max_ltv_bps: i128) -> i128 {
    assert!(max_ltv_bps > 0, "max_ltv_bps must be positive");
    if debt <= 0 {
        return 0;
    }
    (debt.saturating_mul(HEALTH_FACTOR_SCALE) + max_ltv_bps - 1) / max_ltv_bps
}

/// Minimum collateral required to back a single-asset borrow of `debt` under
/// [`DEFAULT_MAX_LTV_BPS`].
pub(crate) fn collateral_for(debt: i128) -> i128 {
    collateral_for_ltv(debt, DEFAULT_MAX_LTV_BPS)
}
