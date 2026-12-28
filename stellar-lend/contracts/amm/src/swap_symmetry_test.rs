//! Tests for bidirectional swap symmetry and k-monotonicity in the AMM.
//!
//! Issue #1111: `swap_b_for_a` must mirror `swap_a_for_b` with identical fee
//! and invariant guarantees so neither direction can be exploited.

use soroban_sdk::{testutils::Address as _, Address, Env};

use crate::swap_test_util::{fund_pool, new_trader, register_token};
use crate::{AmmContract, AmmContractClient, AmmPoolError};

/// Returns `(env, client, admin)`; the admin doubles as the funded trader.
fn setup(ra: i128, rb: i128) -> (Env, AmmContractClient<'static>, Address) {
    let env = Env::default();
    env.mock_all_auths();
    let id = env.register(AmmContract, ());
    let client = AmmContractClient::new(&env, &id);
    let token_a = register_token(&env);
    let token_b = register_token(&env);
    let admin = new_trader(&env, &token_a, &token_b);
    client.init_pool(&admin, &ra, &rb, &token_a, &token_b);
    fund_pool(&env, &id, &token_a, &token_b, ra, rb);
    let client: AmmContractClient<'static> = unsafe { core::mem::transmute(client) };
    (env, client, admin)
}

// ---------------------------------------------------------------------------
// Basic correctness
// ---------------------------------------------------------------------------

#[test]
fn test_swap_b_for_a_returns_nonzero() {
    let (_env, client, admin) = setup(10_000, 10_000);
    let out = client.swap_b_for_a(&admin, &1_000_i128, &0, &u64::MAX);
    assert!(out > 0, "expected positive output");
}

#[test]
fn test_swap_b_for_a_reduces_reserve_a() {
    let (_env, client, admin) = setup(10_000, 10_000);
    client.swap_b_for_a(&admin, &1_000_i128, &0, &u64::MAX);
    let (ra, _rb) = client.get_reserves();
    assert!(ra < 10_000, "reserve_a must decrease after B->A swap");
}

#[test]
fn test_swap_b_for_a_increases_reserve_b() {
    let (_env, client, admin) = setup(10_000, 10_000);
    client.swap_b_for_a(&admin, &1_000_i128, &0, &u64::MAX);
    let (_ra, rb) = client.get_reserves();
    assert!(rb > 10_000, "reserve_b must increase after B->A swap");
}

// ---------------------------------------------------------------------------
// k-monotonicity
// ---------------------------------------------------------------------------

#[test]
fn test_swap_b_for_a_k_monotonic() {
    let (_env, client, admin) = setup(10_000, 10_000);
    let k_before = 10_000_i128 * 10_000;
    client.swap_b_for_a(&admin, &500_i128, &0, &u64::MAX);
    let (ra, rb) = client.get_reserves();
    assert!(ra * rb >= k_before, "k must not decrease after B->A swap");
}

#[test]
fn test_swap_a_for_b_k_monotonic_unchanged() {
    // Regression: existing path still satisfies invariant.
    let (_env, client, admin) = setup(10_000, 10_000);
    let k_before = 10_000_i128 * 10_000;
    client.swap_a_for_b(&admin, &500_i128, &0, &u64::MAX);
    let (ra, rb) = client.get_reserves();
    assert!(ra * rb >= k_before);
}

// ---------------------------------------------------------------------------
// Round-trip: trader never profits net of fees
// ---------------------------------------------------------------------------

#[test]
fn test_round_trip_trader_does_not_profit() {
    // Start with 1 000 A. Swap A->B, then swap all B back to A.
    // After two fee-bearing swaps the trader must end with <= 1 000 A.
    let (_env, client, admin) = setup(100_000, 100_000);
    let start_a = 1_000_i128;
    let b_out = client.swap_a_for_b(&admin, &start_a, &0, &u64::MAX);
    assert!(b_out > 0);
    let a_back = client.swap_b_for_a(&admin, &b_out, &0, &u64::MAX);
    assert!(
        a_back <= start_a,
        "round-trip profit impossible: started={}, ended={}",
        start_a,
        a_back
    );
}

#[test]
fn test_round_trip_k_monotonic() {
    let (_env, client, admin) = setup(100_000, 100_000);
    let k_start = 100_000_i128 * 100_000;
    let b_out = client.swap_a_for_b(&admin, &1_000_i128, &0, &u64::MAX);
    let (ra1, rb1) = client.get_reserves();
    assert!(ra1 * rb1 >= k_start);
    client.swap_b_for_a(&admin, &b_out, &0, &u64::MAX);
    let (ra2, rb2) = client.get_reserves();
    assert!(
        ra2 * rb2 >= k_start,
        "k must stay >= initial after round-trip"
    );
}

// ---------------------------------------------------------------------------
// Symmetry: equal reserves + equal amounts -> equal outputs in both directions
// ---------------------------------------------------------------------------

#[test]
fn test_symmetric_output_equal_reserves() {
    // With a balanced pool, swapping X of A gives the same output as X of B.
    let env = Env::default();
    env.mock_all_auths();
    let id_ab = env.register(AmmContract, ());
    let id_ba = env.register(AmmContract, ());
    let c_ab = AmmContractClient::new(&env, &id_ab);
    let c_ba = AmmContractClient::new(&env, &id_ba);
    let token_a = register_token(&env);
    let token_b = register_token(&env);
    let admin = new_trader(&env, &token_a, &token_b);
    c_ab.init_pool(&admin, &50_000, &50_000, &token_a, &token_b);
    c_ba.init_pool(&admin, &50_000, &50_000, &token_a, &token_b);
    fund_pool(&env, &id_ab, &token_a, &token_b, 50_000, 50_000);
    fund_pool(&env, &id_ba, &token_a, &token_b, 50_000, 50_000);

    let out_ab = c_ab.swap_a_for_b(&admin, &1_000_i128, &0, &u64::MAX);
    let out_ba = c_ba.swap_b_for_a(&admin, &1_000_i128, &0, &u64::MAX);
    assert_eq!(out_ab, out_ba, "symmetric pool must give equal outputs");
}

// ---------------------------------------------------------------------------
// Edge cases
// ---------------------------------------------------------------------------

#[test]
fn test_swap_b_for_a_zero_amount_panics() {
    let (_env, client, admin) = setup(10_000, 10_000);
    let res = client.try_swap_b_for_a(&admin, &0_i128, &0, &u64::MAX);
    assert_eq!(res, Err(Ok(AmmPoolError::NonPositiveAmount)));
}

#[test]
fn test_swap_b_for_a_negative_amount_panics() {
    let (_env, client, admin) = setup(10_000, 10_000);
    let res = client.try_swap_b_for_a(&admin, &(-1_i128), &0, &u64::MAX);
    assert_eq!(res, Err(Ok(AmmPoolError::NonPositiveAmount)));
}

#[test]
fn test_swap_b_for_a_empty_pool_panics() {
    let (_env, client, admin) = setup(0, 0);
    let res = client.try_swap_b_for_a(&admin, &100_i128, &0, &u64::MAX);
    assert_eq!(res, Err(Ok(AmmPoolError::EmptyPool)));
}

#[test]
fn test_swap_b_for_a_zero_fee() {
    // Admin sets fee to 0 -> output maximised (no fee deducted).
    let (_env, client, admin) = setup(10_000, 10_000);
    client.set_fee_bps(&admin, &0);
    let out_zero_fee = client.swap_b_for_a(&admin, &1_000, &0, &u64::MAX);

    // Compare with default-fee pool (30 bps).
    let (_env2, client2, admin2) = setup(10_000, 10_000);
    let out_with_fee = client2.swap_b_for_a(&admin2, &1_000_i128, &0, &u64::MAX);
    assert!(
        out_zero_fee >= out_with_fee,
        "zero-fee output must be >= fee output"
    );
}

#[test]
fn test_swap_b_for_a_max_fee_gives_reduced_output() {
    // Admin sets fee to MAX_FEE_BPS (5_000 = 50%) → output is much lower than with default fee.
    use crate::MAX_FEE_BPS;
    let (_env, client, admin) = setup(10_000, 10_000);
    client.set_fee_bps(&admin, &MAX_FEE_BPS);
    let out_max_fee = client.swap_b_for_a(&admin, &1_000, &0, &u64::MAX);

    let (_env2, client2, admin2) = setup(10_000, 10_000);
    let out_default_fee = client2.swap_b_for_a(&admin2, &1_000, &0, &u64::MAX);
    assert!(
        out_max_fee < out_default_fee,
        "max fee output must be less than default fee output"
    );
}

#[test]
fn test_swap_b_for_a_dust_input_rounds_down() {
    // 1-unit input on a large pool floors to zero output, which the
    // dust-swap guard rejects outright rather than silently consuming
    // input for no economic exchange. See DUST_SWAP_GUARD.md.
    let (_env, client, admin) = setup(1_000_000, 1_000_000);
    let res = client.try_swap_b_for_a(&admin, &1, &0, &u64::MAX);
    assert_eq!(res, Err(Ok(AmmPoolError::ZeroOutput)));
}

// ---------------------------------------------------------------------------
// Fuzz-style sweep
// ---------------------------------------------------------------------------

#[test]
fn fuzz_swap_b_for_a_k_monotonic() {
    let reserve_sizes = [1_000_i128, 10_000, 100_000, 1_000_000];
    let amounts = [1_i128, 10, 100, 1_000, 10_000];

    for &ra in &reserve_sizes {
        for &rb in &reserve_sizes {
            for &amt in &amounts {
                if amt >= rb {
                    continue; // skip if amount_in would drain reserve_b entirely
                }
                let (_env, client, admin) = setup(ra, rb);
                let res = client.try_swap_b_for_a(&admin, &amt, &0, &u64::MAX);
                if res == Err(Ok(AmmPoolError::ZeroOutput)) {
                    // Dust input that floors to zero output is rejected by
                    // the dust-swap guard before touching reserves; nothing
                    // to check for k-monotonicity in that case.
                    continue;
                }
                let (new_ra, new_rb) = client.get_reserves();
                let k_before = ra.checked_mul(rb).unwrap();
                let k_after = new_ra.checked_mul(new_rb).unwrap();
                assert!(
                    k_after >= k_before,
                    "k decreased: ra={}, rb={}, amt={}, k_before={}, k_after={}",
                    ra,
                    rb,
                    amt,
                    k_before,
                    k_after
                );
            }
        }
    }
}
