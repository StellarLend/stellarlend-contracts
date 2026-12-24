/// Adversarial tests for zero and negative amount rejection across all five
/// core lending entrypoints: deposit, withdraw, borrow, repay, liquidate.
///
/// Each test verifies:
///   1. The call returns `Err(LendingError::InvalidAmount)` — not a panic.
///   2. Storage is not mutated (balances and debt are unchanged after rejection).
///
/// See docs/ZERO_AMOUNT_SEMANTICS.md for the design invariants these enforce.
use crate::{
    liquidate_transfer_test::{MockToken, MockTokenClient},
    rounding_strategy::SECONDS_PER_YEAR,
    LendingContract, LendingContractClient, LendingError,
};
use soroban_sdk::{
    testutils::{Address as _, Ledger},
    Address, Env,
};

fn setup() -> (Env, LendingContractClient<'static>, Address) {
    let env = Env::default();
    env.mock_all_auths();
    let id = env.register(LendingContract, ());
    let client = LendingContractClient::new(&env, &id);
    let admin = Address::generate(&env);
    let user = Address::generate(&env);
    client.initialize(&admin);
    (env, client, user)
}

// ---------------------------------------------------------------------------
// deposit
// ---------------------------------------------------------------------------

#[test]
fn deposit_zero_returns_invalid_amount() {
    let (_env, client, user) = setup();
    let res = client.try_deposit(&user, &0);
    assert!(matches!(res, Err(Ok(LendingError::InvalidAmount))));
}

#[test]
fn deposit_negative_returns_invalid_amount() {
    let (_env, client, user) = setup();
    let res = client.try_deposit(&user, &-1);
    assert!(matches!(res, Err(Ok(LendingError::InvalidAmount))));
}

#[test]
fn deposit_large_negative_returns_invalid_amount() {
    let (_env, client, user) = setup();
    let res = client.try_deposit(&user, &i128::MIN);
    assert!(matches!(res, Err(Ok(LendingError::InvalidAmount))));
}

#[test]
fn deposit_zero_does_not_mutate_collateral() {
    let (_env, client, user) = setup();
    // Establish a known starting balance
    client.deposit(&user, &500);
    let before = client.get_position(&user).collateral;

    let _ = client.try_deposit(&user, &0);

    let after = client.get_position(&user).collateral;
    assert_eq!(before, after, "collateral must not change on zero deposit");
}

#[test]
fn deposit_negative_does_not_mutate_collateral() {
    let (_env, client, user) = setup();
    client.deposit(&user, &500);
    let before = client.get_position(&user).collateral;

    let _ = client.try_deposit(&user, &-100);

    let after = client.get_position(&user).collateral;
    assert_eq!(
        before, after,
        "collateral must not change on negative deposit"
    );
}

// ---------------------------------------------------------------------------
// withdraw
// ---------------------------------------------------------------------------

#[test]
fn withdraw_zero_returns_invalid_amount() {
    let (_env, client, user) = setup();
    client.deposit(&user, &200);
    let res = client.try_withdraw(&user, &0);
    assert!(matches!(res, Err(Ok(LendingError::InvalidAmount))));
}

#[test]
fn withdraw_negative_returns_invalid_amount() {
    let (_env, client, user) = setup();
    client.deposit(&user, &200);
    let res = client.try_withdraw(&user, &-50);
    assert!(matches!(res, Err(Ok(LendingError::InvalidAmount))));
}

#[test]
fn withdraw_large_negative_returns_invalid_amount() {
    let (_env, client, user) = setup();
    client.deposit(&user, &200);
    let res = client.try_withdraw(&user, &i128::MIN);
    assert!(matches!(res, Err(Ok(LendingError::InvalidAmount))));
}

#[test]
fn withdraw_zero_does_not_mutate_collateral() {
    let (_env, client, user) = setup();
    client.deposit(&user, &200);
    let before = client.get_position(&user).collateral;

    let _ = client.try_withdraw(&user, &0);

    let after = client.get_position(&user).collateral;
    assert_eq!(before, after, "collateral must not change on zero withdraw");
}

#[test]
fn withdraw_negative_does_not_mutate_collateral() {
    let (_env, client, user) = setup();
    client.deposit(&user, &200);
    let before = client.get_position(&user).collateral;

    let _ = client.try_withdraw(&user, &-75);

    let after = client.get_position(&user).collateral;
    assert_eq!(
        before, after,
        "collateral must not change on negative withdraw"
    );
}

// ---------------------------------------------------------------------------
// borrow
// ---------------------------------------------------------------------------

#[test]
fn borrow_zero_returns_invalid_amount() {
    let (_env, client, user) = setup();
    let res = client.try_borrow(&user, &0);
    assert!(matches!(res, Err(Ok(LendingError::InvalidAmount))));
}

#[test]
fn borrow_negative_returns_invalid_amount() {
    let (_env, client, user) = setup();
    let res = client.try_borrow(&user, &-1);
    assert!(matches!(res, Err(Ok(LendingError::InvalidAmount))));
}

#[test]
fn borrow_large_negative_returns_invalid_amount() {
    let (_env, client, user) = setup();
    let res = client.try_borrow(&user, &i128::MIN);
    assert!(matches!(res, Err(Ok(LendingError::InvalidAmount))));
}

#[test]
fn borrow_zero_does_not_mutate_debt() {
    let (_env, client, user) = setup();
    client.deposit(&user, &200);
    client.borrow(&user, &100);
    let before = client.get_position(&user).debt;

    let _ = client.try_borrow(&user, &0);

    let after = client.get_position(&user).debt;
    assert_eq!(before, after, "debt must not change on zero borrow");
}

#[test]
fn borrow_negative_does_not_mutate_debt() {
    let (_env, client, user) = setup();
    client.deposit(&user, &200);
    client.borrow(&user, &100);
    let before = client.get_position(&user).debt;

    let _ = client.try_borrow(&user, &-50);

    let after = client.get_position(&user).debt;
    assert_eq!(before, after, "debt must not change on negative borrow");
}

/// A negative borrow must return InvalidAmount, not BelowMinimumBorrow,
/// even when a minimum borrow threshold is set.
#[test]
fn borrow_negative_with_min_borrow_set_returns_invalid_amount_not_below_minimum() {
    let (_env, client, user) = setup();
    // set a minimum borrow of 50 — negative amounts must still hit InvalidAmount
    client.set_min_borrow(&50);
    let res = client.try_borrow(&user, &-1);
    assert!(matches!(res, Err(Ok(LendingError::InvalidAmount))));
}

/// Zero borrow must return InvalidAmount even when min_borrow is also zero,
/// ensuring the zero guard is independent of the minimum-borrow check.
#[test]
fn borrow_zero_with_min_borrow_zero_returns_invalid_amount() {
    let (_env, client, user) = setup();
    // min_borrow defaults to 0; a zero amount must still be rejected
    let res = client.try_borrow(&user, &0);
    assert!(matches!(res, Err(Ok(LendingError::InvalidAmount))));
}

// ---------------------------------------------------------------------------
// repay
// ---------------------------------------------------------------------------

#[test]
fn repay_zero_returns_invalid_amount() {
    let (_env, client, user) = setup();
    client.deposit(&user, &200);
    client.borrow(&user, &100);
    let res = client.try_repay(&user, &0);
    assert!(matches!(res, Err(Ok(LendingError::InvalidAmount))));
}

#[test]
fn repay_negative_returns_invalid_amount() {
    let (_env, client, user) = setup();
    client.deposit(&user, &200);
    client.borrow(&user, &100);
    let res = client.try_repay(&user, &-1);
    assert!(matches!(res, Err(Ok(LendingError::InvalidAmount))));
}

#[test]
fn repay_large_negative_returns_invalid_amount() {
    let (_env, client, user) = setup();
    client.deposit(&user, &200);
    client.borrow(&user, &100);
    let res = client.try_repay(&user, &i128::MIN);
    assert!(matches!(res, Err(Ok(LendingError::InvalidAmount))));
}

#[test]
fn repay_zero_does_not_mutate_debt() {
    let (_env, client, user) = setup();
    client.deposit(&user, &200);
    client.borrow(&user, &100);
    let before = client.get_position(&user).debt;

    let _ = client.try_repay(&user, &0);

    let after = client.get_position(&user).debt;
    assert_eq!(before, after, "debt must not change on zero repay");
}

#[test]
fn repay_negative_does_not_mutate_debt() {
    let (_env, client, user) = setup();
    client.deposit(&user, &200);
    client.borrow(&user, &100);
    let before = client.get_position(&user).debt;

    let _ = client.try_repay(&user, &-30);

    let after = client.get_position(&user).debt;
    assert_eq!(before, after, "debt must not change on negative repay");
}

#[test]
fn repay_exact_reduces_debt_to_zero() {
    let (_env, client, user) = setup();
    client.deposit(&user, &200);
    client.borrow(&user, &100);

    let remaining = client.repay(&user, &100);

    assert_eq!(remaining, 0);
    assert_eq!(client.get_position(&user).debt, 0);
}

#[test]
fn repay_overpay_returns_error() {
    let (_env, client, user) = setup();
    client.deposit(&user, &200);
    client.borrow(&user, &100);

    // Overpaying (150 > 100) must return RepayAmountTooHigh, not silently clamp.
    let result = client.try_repay(&user, &150);
    assert!(
        matches!(result, Err(Ok(crate::LendingError::RepayAmountTooHigh))),
        "overpay must return RepayAmountTooHigh, got: {:?}",
        result
    );
    // Debt must remain unchanged after rejected repay.
    assert_eq!(client.get_position(&user).debt, 100);
}

#[test]
fn repay_with_no_debt_returns_error() {
    let (_env, client, user) = setup();

    // No outstanding debt: repaying any amount must return RepayAmountTooHigh.
    let result = client.try_repay(&user, &50);
    assert!(
        matches!(result, Err(Ok(crate::LendingError::RepayAmountTooHigh))),
        "repaying with no debt must return RepayAmountTooHigh, got: {:?}",
        result
    );
    assert_eq!(client.get_position(&user).debt, 0);
}

// ---------------------------------------------------------------------------
// get_position is read-only and must never be affected by guard changes
// ---------------------------------------------------------------------------

#[test]
fn get_position_unaffected_after_all_rejected_calls() {
    let (_env, client, user) = setup();
    client.deposit(&user, &1000);
    client.borrow(&user, &200);

    // Attempt all four entrypoints with invalid amounts
    let _ = client.try_deposit(&user, &0);
    let _ = client.try_deposit(&user, &-1);
    let _ = client.try_withdraw(&user, &0);
    let _ = client.try_withdraw(&user, &-1);
    let _ = client.try_borrow(&user, &0);
    let _ = client.try_borrow(&user, &-1);
    let _ = client.try_repay(&user, &0);
    let _ = client.try_repay(&user, &-1);

    let pos = client.get_position(&user);
    assert_eq!(
        pos.collateral, 1000,
        "collateral corrupted by rejected calls"
    );
    assert_eq!(pos.debt, 200, "debt corrupted by rejected calls");
}

// ---------------------------------------------------------------------------
// liquidate
// ---------------------------------------------------------------------------

fn setup_unhealthy_borrower() -> (
    Env,
    LendingContractClient<'static>,
    Address,
    Address,
    Address,
    Address,
) {
    let env = Env::default();
    env.mock_all_auths();
    let contract_id = env.register(LendingContract, ());
    let client = LendingContractClient::new(&env, &contract_id);
    let admin = Address::generate(&env);
    let borrower = Address::generate(&env);
    let liquidator = Address::generate(&env);
    let debt_asset = env.register(MockToken, ());
    let collateral_asset = env.register(MockToken, ());
    client.initialize(&admin);
    MockTokenClient::new(&env, &debt_asset).mint(&liquidator, &1_000_000);
    MockTokenClient::new(&env, &collateral_asset).mint(&contract_id, &1_000_000);

    // Deposit 100, borrow 75 (within 75% max LTV), then advance 2 years so
    // accrued interest pushes debt above the 80% liquidation threshold.
    client.deposit(&borrower, &100);
    client.borrow(&borrower, &75);
    let mut info = env.ledger().get();
    info.timestamp = info.timestamp.saturating_add(2 * SECONDS_PER_YEAR);
    info.sequence_number = info.sequence_number.saturating_add(1);
    env.ledger().set(info);

    (
        env,
        client,
        borrower,
        liquidator,
        debt_asset,
        collateral_asset,
    )
}

#[test]
fn liquidate_zero_returns_invalid_amount() {
    let (_env, client, borrower, liquidator, debt_asset, collateral_asset) =
        setup_unhealthy_borrower();
    let before = client.get_position(&borrower);

    let res = client.try_liquidate(&liquidator, &borrower, &debt_asset, &collateral_asset, &0);
    assert!(
        matches!(res, Err(Ok(LendingError::InvalidAmount))),
        "zero liquidate must return InvalidAmount, got: {:?}",
        res
    );

    let after = client.get_position(&borrower);
    assert_eq!(before.collateral, after.collateral);
    assert_eq!(before.debt, after.debt);
}

#[test]
fn liquidate_negative_returns_invalid_amount() {
    let (_env, client, borrower, liquidator, debt_asset, collateral_asset) =
        setup_unhealthy_borrower();
    let before = client.get_position(&borrower);

    let res = client.try_liquidate(&liquidator, &borrower, &debt_asset, &collateral_asset, &-1);
    assert!(
        matches!(res, Err(Ok(LendingError::InvalidAmount))),
        "negative liquidate must return InvalidAmount, got: {:?}",
        res
    );

    let after = client.get_position(&borrower);
    assert_eq!(before.collateral, after.collateral);
    assert_eq!(before.debt, after.debt);
}
