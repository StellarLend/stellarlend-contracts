//! Unit and property tests for [`pow10_checked`], [`normalize_price`], and
//! [`normalize_price_ceil`].
//!
//! # Input-domain rule for negative prices
//!
//! Both `normalize_price` and `normalize_price_ceil` accept any `i128` value,
//! including negatives. When `asset_decimals > INTERNAL_DECIMALS` the
//! implementation uses integer division, which in Rust truncates toward zero.
//! That means:
//!
//! * `normalize_price`      (floor): truncates toward zero → rounds *up*  for negative inputs.
//! * `normalize_price_ceil` (ceil):  rounds up for positives → rounds *down* for negatives.
//!
//! **Callers must supply non-negative prices.** The functions do not reject
//! negatives so that the lending contract can call them cheaply without an
//! extra guard, but the ceil–floor difference is 0 or 1 only for `x ≥ 0`.
//! The property test below documents and enforces this boundary.

use super::{normalize_price, normalize_price_ceil, pow10_checked, INTERNAL_DECIMALS};
use proptest::prelude::*;

// ── pow10_checked ─────────────────────────────────────────────────────────────

#[test]
fn pow10_zero_is_one() {
    assert_eq!(pow10_checked(0), Some(1));
}

#[test]
fn pow10_one_is_ten() {
    assert_eq!(pow10_checked(1), Some(10));
}

#[test]
fn pow10_internal_decimals() {
    // 10^18 fits in i128
    assert_eq!(pow10_checked(INTERNAL_DECIMALS), Some(1_000_000_000_000_000_000i128));
}

#[test]
fn pow10_max_i128_exponent() {
    // 10^38 < i128::MAX (which is ~1.7 × 10^38), so this must succeed.
    assert!(pow10_checked(38).is_some());
    // Spot-check: 10^38 == 100_000_000_000_000_000_000_000_000_000_000_000_000
    let expected: i128 = 100_000_000_000_000_000_000_000_000_000_000_000_000;
    assert_eq!(pow10_checked(38), Some(expected));
}

#[test]
fn pow10_overflow_returns_none() {
    // 10^39 overflows i128
    assert_eq!(pow10_checked(39), None);
}

// ── normalize_price: up-scaling ───────────────────────────────────────────────

#[test]
fn normalize_price_upscale_6_to_18() {
    // 6-decimal USD price → 18-decimal internal
    assert_eq!(
        normalize_price(1_000_000, 6),
        Some(1_000_000_000_000_000_000i128)
    );
}

#[test]
fn normalize_price_upscale_zero_decimals() {
    // 0-decimal asset: multiply by 10^18
    assert_eq!(
        normalize_price(1, 0),
        Some(1_000_000_000_000_000_000i128)
    );
}

#[test]
fn normalize_price_upscale_zero_value() {
    assert_eq!(normalize_price(0, 6), Some(0));
}

// ── normalize_price: equal decimals ──────────────────────────────────────────

#[test]
fn normalize_price_equal_decimals_identity() {
    assert_eq!(normalize_price(1_234_567, INTERNAL_DECIMALS), Some(1_234_567));
    assert_eq!(normalize_price(0, INTERNAL_DECIMALS), Some(0));
    assert_eq!(normalize_price(i128::MAX, INTERNAL_DECIMALS), Some(i128::MAX));
}

// ── normalize_price: down-scaling (floor) ────────────────────────────────────

#[test]
fn normalize_price_downscale_exact() {
    // 1_000_000_000_000_000_000_000 with 21 decimals → 1_000 (exact)
    // 10^(21-18) = 1000; 1_000_000_000_000_000_000_000 / 1000 = 1_000_000_000_000_000_000
    assert_eq!(
        normalize_price(1_000_000_000_000_000_000_000i128, 21),
        Some(1_000_000_000_000_000_000i128)
    );
}

#[test]
fn normalize_price_downscale_truncates_floor() {
    // 1_234_567_890 with 20 decimals (scale = 100):
    // floor: 1_234_567_890 / 100 = 12_345_678
    assert_eq!(normalize_price(1_234_567_890, 20), Some(12_345_678));
}

#[test]
fn normalize_price_downscale_zero_value() {
    assert_eq!(normalize_price(0, 20), Some(0));
}

// ── normalize_price: overflow → None ─────────────────────────────────────────

#[test]
fn normalize_price_overflow_returns_none() {
    // i128::MAX * 10 overflows; asset_decimals = 0 means multiply by 10^18
    assert_eq!(normalize_price(i128::MAX, 0), None);
}

#[test]
fn normalize_price_overflow_large_upscale() {
    // Any value > i128::MAX / 10^12 will overflow when scaled by 10^12
    // (asset_decimals = 6, scale = 10^12)
    let overflow_val = i128::MAX / 1_000_000_000_000i128 + 1;
    assert_eq!(normalize_price(overflow_val, 6), None);
}

// ── normalize_price_ceil: up-scaling ─────────────────────────────────────────

#[test]
fn normalize_price_ceil_upscale_matches_floor() {
    // Up-scaling uses multiplication only, so ceil == floor
    assert_eq!(
        normalize_price_ceil(1_000_000, 6),
        normalize_price(1_000_000, 6)
    );
    assert_eq!(
        normalize_price_ceil(0, 6),
        normalize_price(0, 6)
    );
}

// ── normalize_price_ceil: equal decimals ─────────────────────────────────────

#[test]
fn normalize_price_ceil_equal_decimals_identity() {
    assert_eq!(
        normalize_price_ceil(1_234_567, INTERNAL_DECIMALS),
        Some(1_234_567)
    );
}

// ── normalize_price_ceil: down-scaling (ceiling) ─────────────────────────────

#[test]
fn normalize_price_ceil_exact_division() {
    // Exact division: ceil == floor
    assert_eq!(
        normalize_price_ceil(1_000_000_000_000_000_000_000i128, 21),
        Some(1_000_000_000_000_000_000i128)
    );
}

#[test]
fn normalize_price_ceil_rounds_up() {
    // 1_234_567_890 / 100:
    // floor = 12_345_678, ceil = 12_345_679
    assert_eq!(normalize_price_ceil(1_234_567_890, 20), Some(12_345_679));
}

#[test]
fn normalize_price_ceil_zero_value() {
    assert_eq!(normalize_price_ceil(0, 20), Some(0));
}

// ── normalize_price_ceil: overflow → None ────────────────────────────────────

#[test]
fn normalize_price_ceil_overflow_returns_none() {
    assert_eq!(normalize_price_ceil(i128::MAX, 0), None);
}

// ── Negative-input documentation ─────────────────────────────────────────────

/// Both functions accept negatives and produce `Some` for in-range results.
/// The difference `ceil - floor` is NOT guaranteed to be 0 or 1 for negatives
/// because Rust integer division truncates toward zero (not toward −∞).
#[test]
fn negative_input_equal_decimals_works() {
    assert_eq!(normalize_price(-1_000, INTERNAL_DECIMALS), Some(-1_000));
    assert_eq!(normalize_price_ceil(-1_000, INTERNAL_DECIMALS), Some(-1_000));
}

#[test]
fn negative_input_upscale_works() {
    assert_eq!(normalize_price(-1, 0), Some(-1_000_000_000_000_000_000i128));
    assert_eq!(normalize_price_ceil(-1, 0), Some(-1_000_000_000_000_000_000i128));
}

#[test]
fn negative_input_downscale_truncates_toward_zero() {
    // -123 / 100: truncates toward zero → -1 (not -2)
    // floor (normalize_price) = -1
    // ceil  (normalize_price_ceil) = (-123 + 99) / 100 = -24/100 = 0
    // This demonstrates that ceil > floor for negatives (opposite of positives).
    let floor = normalize_price(-123, INTERNAL_DECIMALS + 2); // scale = 100
    let ceil = normalize_price_ceil(-123, INTERNAL_DECIMALS + 2);
    assert_eq!(floor, Some(-1));
    assert_eq!(ceil, Some(0));
    // ceil > floor for negative input — documented behaviour
    assert!(ceil.unwrap() > floor.unwrap());
}

// ── Property: ceil − floor ∈ {0, 1} for non-negative inputs ─────────────────

proptest! {
    /// For any non-negative `raw_price` and any `asset_decimals` in [0, 38]:
    /// - both functions return `Some` or both return `None` (they share the same overflow path)
    /// - when both succeed: `ceil - floor` is exactly 0 or 1
    #[test]
    fn prop_ceil_minus_floor_zero_or_one_for_nonneg(
        raw_price in 0i128..=i128::MAX,
        asset_decimals in 0u32..=38u32,
    ) {
        let floor = normalize_price(raw_price, asset_decimals);
        let ceil  = normalize_price_ceil(raw_price, asset_decimals);

        match (floor, ceil) {
            (None, None) => {}                    // both overflow: OK
            (Some(f), Some(c)) => {
                let diff = c - f;
                prop_assert!(
                    diff == 0 || diff == 1,
                    "ceil={c} floor={f} diff={diff} price={raw_price} decimals={asset_decimals}"
                );
            }
            (f, c) => {
                prop_assert!(false, "floor={f:?} ceil={c:?} disagree on overflow for price={raw_price} decimals={asset_decimals}");
            }
        }
    }
}
