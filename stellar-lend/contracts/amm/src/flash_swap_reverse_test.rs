//! Tests for the B→A flash-swap direction (`flash_swap_b_for_a`).
//!
//! Every test here mirrors the corresponding A→B test in `flash_swap_test.rs`
//! with token roles reversed so the full safety machinery (reentrancy guard,
//! caller binding, k-invariant) is exercised for both directions.
//!
//! # Test matrix
//!
//! | Test | Expected outcome |
//! |------|-----------------|
//! | `flash_b_for_a_happy_path` | Correct repay → k non-decreasing, flag cleared |
//! | `flash_b_for_a_debits_reserve_a` | Optimistic debit applied to reserve_a |
//! | `flash_b_for_a_arms_flash_active` | `is_flash_active()` flips true after flash |
//! | `flash_b_for_a_underpay_reverts` | Under-repay → `Err`, reserves rolled back |
//! | `flash_b_for_a_wrong_repayer_rejected` | Non-initiator repay → `UnauthorizedCaller` |
//! | `flash_b_for_a_drain_rejected` | `amount_out >= reserve_a` → `InsufficientReserves` |
//! | `flash_b_for_a_zero_amount_rejected` | `amount_out <= 0` → `NonPositiveAmount` |
//! | `flash_b_for_a_repay_without_flash_rejected` | Orphan repay → `InvariantViolation` |
//! | `flash_b_for_a_zero_fee_succeeds` | fee=0 path satisfies k-monotonicity |
//! | `flash_b_for_a_over_repay_grows_k` | Over-repay strictly grows k |
//! | `nested_flash_any_direction_rejected` | A→B then B→A (nested) → `ReentrantFlashSwap` |
//! | `nested_flash_b_then_a_rejected` | B→A then A→B (nested) → `ReentrantFlashSwap` |
//! | `consecutive_b_for_a_swaps_succeed` | Two sequential B→A swaps both succeed |
//! | `proptest_flash_both_directions_preserve_k` | Proptest: k ≥ k_before for both directions |

use crate::{inverse_swap_in, inverse_swap_in_b_for_a, AmmContract, AmmContractClient, AmmPoolError};
use soroban_sdk::{contract, contractimpl, testutils::Address as _, Address, Bytes, Env};

const FEE_BPS: i128 = 30;

// ---------------------------------------------------------------------------
// Helper: set up pool with given (ra, rb) initial reserves
// ---------------------------------------------------------------------------

fn setup_pool(ra: i128, rb: i128) -> (Env, Address) {
    let env = Env::default();
    env.mock_all_auths();
    let amm_id = env.register(AmmContract, ());
    let client = AmmContractClient::new(&env, &amm_id);
    let token_a = env
        .register_stellar_asset_contract_v2(Address::generate(&env))
        .address();
    let token_b = env
        .register_stellar_asset_contract_v2(Address::generate(&env))
        .address();
    let admin = Address::generate(&env);
    if ra > 0 {
        soroban_sdk::token::StellarAssetClient::new(&env, &token_a).mint(&admin, &ra);
    }
    if rb > 0 {
        soroban_sdk::token::StellarAssetClient::new(&env, &token_b).mint(&admin, &rb);
    }
    client.init_pool(&admin, &ra, &rb, &token_a, &token_b);
    (env, amm_id)
}

// ---------------------------------------------------------------------------
// Happy path
// ---------------------------------------------------------------------------

/// Correct B→A flash swap: borrow `amount_out` of asset A, repay in asset B.
/// k must be non-decreasing and `is_flash_active` must be cleared.
#[test]
fn flash_b_for_a_happy_path() {
    let (env, amm_id) = setup_pool(1_000, 1_000);
    let client = AmmContractClient::new(&env, &amm_id);
    let caller = Address::generate(&env);

    let amount_out: i128 = 200;
    client.flash_swap_b_for_a(&caller, &amount_out, &Bytes::new(&env));

    // Minimum repayment in asset B.
    let amount_in = inverse_swap_in_b_for_a(1_000, 1_000, amount_out, FEE_BPS).unwrap();
    client.repay_flash_swap(&caller, &amount_in);

    let (ra, rb) = client.get_reserves();
    let k_before: i128 = 1_000 * 1_000;
    let k_after = ra * rb;
    assert!(
        k_after >= k_before,
        "k must be non-decreasing (k_before={k_before}, k_after={k_after})"
    );
    assert!(!client.is_flash_active(), "FlashActive must be cleared");
    // reserve_a was debited by amount_out; it should be ~800.
    assert_eq!(ra, 1_000 - amount_out, "reserve_a reflects the debit");
    // reserve_b was credited with amount_in.
    let diff = if rb - 1_000 > amount_in {
        rb - 1_000 - amount_in
    } else {
        amount_in - (rb - 1_000)
    };
    assert!(
        diff <= 1,
        "reserve_b reflects the repay (rb={rb}, expected ~{})",
        1_000 + amount_in
    );
}

/// `flash_swap_b_for_a` debits `reserve_a` by `amount_out` and returns it.
#[test]
fn flash_b_for_a_debits_reserve_a() {
    let (env, amm_id) = setup_pool(1_000, 1_000);
    let client = AmmContractClient::new(&env, &amm_id);
    let caller = Address::generate(&env);

    let amount_out: i128 = 300;
    let result = client.flash_swap_b_for_a(&caller, &amount_out, &Bytes::new(&env));
    assert_eq!(result, amount_out);

    let (ra, rb) = client.get_reserves();
    assert_eq!(ra, 1_000 - amount_out, "reserve_a has been debited");
    assert_eq!(rb, 1_000, "reserve_b must NOT yet be credited");
}

/// `is_flash_active()` returns true after `flash_swap_b_for_a`.
#[test]
fn flash_b_for_a_arms_flash_active() {
    let (env, amm_id) = setup_pool(1_000, 1_000);
    let client = AmmContractClient::new(&env, &amm_id);
    let caller = Address::generate(&env);

    assert!(!client.is_flash_active(), "initially false");
    client.flash_swap_b_for_a(&caller, &100, &Bytes::new(&env));
    assert!(client.is_flash_active(), "true after flash_swap_b_for_a");
}

// ---------------------------------------------------------------------------
// Under-repay triggers invariant violation and rollback
// ---------------------------------------------------------------------------

/// Under-repaying by one stroop (via proxy for atomicity) returns `Err` and
/// leaves reserves and `FlashActive` rolled back.
#[test]
fn flash_b_for_a_underpay_reverts() {
    let (env, amm_id) = setup_pool(1_000, 1_000);

    let amount_out: i128 = 200;
    let exact_in = inverse_swap_in_b_for_a(1_000, 1_000, amount_out, FEE_BPS).unwrap();
    let under_in = exact_in - 1;

    let proxy_id = env.register(ProxyBForA, ());
    let proxy_client = ProxyBForAClient::new(&env, &proxy_id);

    let res = proxy_client.try_do_flash_and_repay(&amm_id, &amount_out, &under_in);
    assert!(res.is_err(), "under-repay must return Err");

    let amm_client = AmmContractClient::new(&env, &amm_id);
    let (ra, rb) = amm_client.get_reserves();
    assert_eq!(ra, 1_000, "reserve_a must be rolled back");
    assert_eq!(rb, 1_000, "reserve_b must be rolled back");
    assert!(!amm_client.is_flash_active(), "FlashActive must be cleared");
}

// ---------------------------------------------------------------------------
// Caller-binding: wrong repayer is rejected
// ---------------------------------------------------------------------------

/// A different address calling `repay_flash_swap` is rejected with
/// `UnauthorizedCaller` and the flash swap remains active.
#[test]
fn flash_b_for_a_wrong_repayer_rejected() {
    let (env, amm_id) = setup_pool(1_000, 1_000);
    let client = AmmContractClient::new(&env, &amm_id);
    let alice = Address::generate(&env);
    let bob = Address::generate(&env);

    let amount_out: i128 = 200;
    client.flash_swap_b_for_a(&alice, &amount_out, &Bytes::new(&env));

    let amount_in = inverse_swap_in_b_for_a(1_000, 1_000, amount_out, FEE_BPS).unwrap();
    assert_eq!(
        client.try_repay_flash_swap(&bob, &amount_in),
        Err(Ok(AmmPoolError::UnauthorizedCaller)),
        "non-initiator must be rejected"
    );
    assert!(
        client.is_flash_active(),
        "flash must remain active after rejected repay"
    );
}

// ---------------------------------------------------------------------------
// Input validation
// ---------------------------------------------------------------------------

/// `amount_out >= reserve_a` must be rejected with `InsufficientReserves`.
#[test]
fn flash_b_for_a_drain_rejected() {
    let (env, amm_id) = setup_pool(1_000, 1_000);
    let client = AmmContractClient::new(&env, &amm_id);
    let caller = Address::generate(&env);

    let res = client.try_flash_swap_b_for_a(&caller, &1_000_i128, &Bytes::new(&env));
    assert_eq!(res, Err(Ok(AmmPoolError::InsufficientReserves)));
}

/// `amount_out <= 0` must be rejected with `NonPositiveAmount`.
#[test]
fn flash_b_for_a_zero_amount_rejected() {
    let (env, amm_id) = setup_pool(1_000, 1_000);
    let client = AmmContractClient::new(&env, &amm_id);
    let caller = Address::generate(&env);

    let res = client.try_flash_swap_b_for_a(&caller, &0_i128, &Bytes::new(&env));
    assert_eq!(res, Err(Ok(AmmPoolError::NonPositiveAmount)));
}

/// `repay_flash_swap` without a prior `flash_swap_b_for_a` → `InvariantViolation`.
#[test]
fn flash_b_for_a_repay_without_flash_rejected() {
    let (env, amm_id) = setup_pool(1_000, 1_000);
    let client = AmmContractClient::new(&env, &amm_id);
    let caller = Address::generate(&env);

    let res = client.try_repay_flash_swap(&caller, &1_i128);
    assert_eq!(res, Err(Ok(AmmPoolError::InvariantViolation)));
}

// ---------------------------------------------------------------------------
// Fee-zero path
// ---------------------------------------------------------------------------

/// `fee_bps == 0` must still satisfy k-monotonicity (no division-by-zero).
#[test]
fn flash_b_for_a_zero_fee_succeeds() {
    let (env, amm_id) = setup_pool(1_000, 1_000);
    let client = AmmContractClient::new(&env, &amm_id);
    let caller = Address::generate(&env);

    let amount_out: i128 = 100;
    client.flash_swap_b_for_a(&caller, &amount_out, &Bytes::new(&env));

    let amount_in = inverse_swap_in_b_for_a(1_000, 1_000, amount_out, 0).unwrap();
    client.repay_flash_swap(&caller, &amount_in);

    let (ra, rb) = client.get_reserves();
    let k_before = 1_000_i128 * 1_000;
    assert!(ra * rb >= k_before, "k-monotonicity with zero fee");
}

// ---------------------------------------------------------------------------
// Over-repay
// ---------------------------------------------------------------------------

/// Over-repayment strictly grows k.
#[test]
fn flash_b_for_a_over_repay_grows_k() {
    let (env, amm_id) = setup_pool(1_000, 1_000);
    let client = AmmContractClient::new(&env, &amm_id);
    let caller = Address::generate(&env);

    let amount_out: i128 = 100;
    client.flash_swap_b_for_a(&caller, &amount_out, &Bytes::new(&env));

    let exact_in = inverse_swap_in_b_for_a(1_000, 1_000, amount_out, FEE_BPS).unwrap();
    let over_in = exact_in.saturating_mul(2);
    client.repay_flash_swap(&caller, &over_in);

    let (ra, rb) = client.get_reserves();
    let k_before = 1_000_i128 * 1_000;
    assert!(ra * rb > k_before, "over-repay must strictly grow k");
    assert!(!client.is_flash_active());
}

// ---------------------------------------------------------------------------
// Reentrancy: nested flash in the opposite direction is blocked
// ---------------------------------------------------------------------------

/// Starting a B→A flash while an A→B flash is in flight → `ReentrantFlashSwap`.
#[test]
fn nested_flash_any_direction_rejected() {
    let (env, amm_id) = setup_pool(1_000, 1_000);
    let client = AmmContractClient::new(&env, &amm_id);
    let caller = Address::generate(&env);

    // Open an A→B flash.
    client.flash_swap_a_for_b(&caller, &100, &Bytes::new(&env));
    // Try a B→A flash while A→B is in flight — must be rejected.
    let res = client.try_flash_swap_b_for_a(&caller, &100, &Bytes::new(&env));
    assert_eq!(res, Err(Ok(AmmPoolError::ReentrantFlashSwap)));
}

/// Starting an A→B flash while a B→A flash is in flight → `ReentrantFlashSwap`.
#[test]
fn nested_flash_b_then_a_rejected() {
    let (env, amm_id) = setup_pool(1_000, 1_000);
    let client = AmmContractClient::new(&env, &amm_id);
    let caller = Address::generate(&env);

    // Open a B→A flash.
    client.flash_swap_b_for_a(&caller, &100, &Bytes::new(&env));
    // Try an A→B flash while B→A is in flight — must be rejected.
    let res = client.try_flash_swap_a_for_b(&caller, &100, &Bytes::new(&env));
    assert_eq!(res, Err(Ok(AmmPoolError::ReentrantFlashSwap)));
}

// ---------------------------------------------------------------------------
// Consecutive swaps
// ---------------------------------------------------------------------------

/// Two sequential B→A swaps both succeed; FlashActive is cleared between them.
#[test]
fn consecutive_b_for_a_swaps_succeed() {
    let (env, amm_id) = setup_pool(1_000, 1_000);
    let client = AmmContractClient::new(&env, &amm_id);
    let caller = Address::generate(&env);

    let amount_out_1: i128 = 50;
    client.flash_swap_b_for_a(&caller, &amount_out_1, &Bytes::new(&env));
    let in_1 = inverse_swap_in_b_for_a(1_000, 1_000, amount_out_1, FEE_BPS).unwrap();
    client.repay_flash_swap(&caller, &in_1);
    assert!(!client.is_flash_active(), "flag cleared after first swap");

    let (ra2, rb2) = client.get_reserves();
    let amount_out_2: i128 = 30;
    client.flash_swap_b_for_a(&caller, &amount_out_2, &Bytes::new(&env));
    // Compute minimum repayment using post-first-swap reserves.
    // Before the second debit ra2 is the current reserve_a; inverse_swap_in_b_for_a
    // expects (ra, rb) BEFORE the debit.
    let in_2 = inverse_swap_in_b_for_a(ra2, rb2, amount_out_2, FEE_BPS).unwrap();
    client.repay_flash_swap(&caller, &in_2);
    assert!(!client.is_flash_active(), "flag cleared after second swap");
}

// ---------------------------------------------------------------------------
// Proxy contract for atomicity in rollback tests
// ---------------------------------------------------------------------------

/// Proxy that runs both steps of a B→A flash swap as a single host invocation
/// so Soroban's atomic-rollback guarantee applies to both sides.
#[contract]
pub struct ProxyBForA;

#[contractimpl]
impl ProxyBForA {
    pub fn do_flash_and_repay(env: Env, amm: Address, amount_out: i128, amount_in: i128) {
        let client = AmmContractClient::new(&env, &amm);
        let this = env.current_contract_address();
        client.flash_swap_b_for_a(&this, &amount_out, &Bytes::new(&env));
        client.repay_flash_swap(&this, &amount_in);
    }
}

// ---------------------------------------------------------------------------
// Proptest: k-invariant preserved for both directions
// ---------------------------------------------------------------------------

use proptest::prelude::*;

/// Strategy: pool reserves and amount_out drawn from a range that avoids
/// overflow in the k = ra * rb product.
fn flash_strategy() -> impl Strategy<Value = (i128, i128, i128, bool)> {
    // Keep reserves and amount_out small enough that ra * rb < i128::MAX.
    let reserve = 2i128..=100_000i128;
    let direction = proptest::bool::ANY;
    (reserve.clone(), reserve, direction).prop_flat_map(|(ra, rb, a_for_b)| {
        // amount_out must be strictly less than the outgoing reserve.
        let max_out = if a_for_b { rb - 1 } else { ra - 1 };
        let amount_out = 1i128..=max_out.max(1);
        (Just(ra), Just(rb), amount_out, Just(a_for_b))
    })
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(500))]

    /// For any valid (ra, rb, amount_out, direction) the minimum repayment
    /// computed by `inverse_swap_in` / `inverse_swap_in_b_for_a` satisfies
    /// the k-monotonicity invariant:
    ///   k_after = new_in_reserve * debited_reserve ≥ ra * rb.
    #[test]
    fn proptest_flash_both_directions_preserve_k(
        (ra, rb, amount_out, a_for_b) in flash_strategy()
    ) {
        let k_before = ra.checked_mul(rb).unwrap();
        let (k_after, _) = if a_for_b {
            // A→B: debit reserve_b, repay in A.
            let rb_prime = rb - amount_out;
            let amount_in = match inverse_swap_in(ra, rb, amount_out, FEE_BPS) {
                Some(v) => v,
                None => return Ok(()), // skip if formula returns None
            };
            let ra_new = ra + amount_in;
            let k = ra_new.checked_mul(rb_prime).unwrap_or(i128::MAX);
            (k, true)
        } else {
            // B→A: debit reserve_a, repay in B.
            let ra_prime = ra - amount_out;
            let amount_in = match inverse_swap_in_b_for_a(ra, rb, amount_out, FEE_BPS) {
                Some(v) => v,
                None => return Ok(()),
            };
            let rb_new = rb + amount_in;
            let k = ra_prime.checked_mul(rb_new).unwrap_or(i128::MAX);
            (k, false)
        };
        prop_assert!(
            k_after >= k_before,
            "k-monotonicity violated: k_before={k_before}, k_after={k_after}, \
             ra={ra}, rb={rb}, amount_out={amount_out}, a_for_b={a_for_b}"
        );
    }
}

// ---------------------------------------------------------------------------
// Direction enforcement: repay always uses the stored direction
// ---------------------------------------------------------------------------

/// Verify that `repay_flash_swap` for a B→A swap credits `reserve_b` (not
/// `reserve_a`).  Concretely: start a B→A flash (reserve_a debited),
/// repay with the minimum amount, then confirm reserve_a stayed debited
/// and reserve_b was credited.  If repay had incorrectly treated this as
/// A→B, it would credit reserve_a and leave reserve_b unchanged — this
/// assertion catches that.
#[test]
fn repay_uses_stored_direction_credits_reserve_b_for_b_for_a() {
    let (env, amm_id) = setup_pool(1_000, 1_000);
    let client = AmmContractClient::new(&env, &amm_id);
    let caller = Address::generate(&env);

    let amount_out: i128 = 200; // borrow 200 units of asset A
    client.flash_swap_b_for_a(&caller, &amount_out, &Bytes::new(&env));

    // After the debit: reserve_a = 800, reserve_b = 1000.
    let (ra_mid, rb_mid) = client.get_reserves();
    assert_eq!(ra_mid, 1_000 - amount_out, "reserve_a was debited");
    assert_eq!(rb_mid, 1_000, "reserve_b is untouched before repay");

    // Repay in asset B.
    let amount_in = inverse_swap_in_b_for_a(1_000, 1_000, amount_out, FEE_BPS).unwrap();
    client.repay_flash_swap(&caller, &amount_in);

    // After repay: reserve_a stays at 800, reserve_b increases by amount_in.
    let (ra_post, rb_post) = client.get_reserves();
    assert_eq!(
        ra_post, ra_mid,
        "repay must NOT credit reserve_a for a B→A flash (direction stored as false)"
    );
    assert!(
        rb_post > rb_mid,
        "repay must credit reserve_b for a B→A flash (rb_post={rb_post} must exceed rb_mid={rb_mid})"
    );
    assert!(!client.is_flash_active());
    // k-monotonicity
    assert!(ra_post * rb_post >= 1_000 * 1_000);
}

/// Symmetric: for an A→B flash, repay credits reserve_a and leaves
/// reserve_b as it was after the debit.
#[test]
fn repay_uses_stored_direction_credits_reserve_a_for_a_for_b() {
    let (env, amm_id) = setup_pool(1_000, 1_000);
    let client = AmmContractClient::new(&env, &amm_id);
    let caller = Address::generate(&env);

    let amount_out: i128 = 200; // borrow 200 units of asset B
    client.flash_swap_a_for_b(&caller, &amount_out, &Bytes::new(&env));

    let (ra_mid, rb_mid) = client.get_reserves();
    assert_eq!(ra_mid, 1_000, "reserve_a is untouched before repay");
    assert_eq!(rb_mid, 1_000 - amount_out, "reserve_b was debited");

    let amount_in = inverse_swap_in(1_000, 1_000, amount_out, FEE_BPS).unwrap();
    client.repay_flash_swap(&caller, &amount_in);

    let (ra_post, rb_post) = client.get_reserves();
    assert!(
        ra_post > ra_mid,
        "repay must credit reserve_a for A→B flash"
    );
    assert_eq!(
        rb_post, rb_mid,
        "repay must NOT credit reserve_b for A→B flash"
    );
    assert!(!client.is_flash_active());
    assert!(ra_post * rb_post >= 1_000 * 1_000);
}
