//! Flash loan integration tests demonstrating real token transfers.
//!
//! These tests verify:
//! - Honest receivers can borrow and repay successfully
//! - Underpaying receivers trigger InsufficientRepayment error
//! - Reentrant calls during callback are blocked
//! - Fees are computed with ceiling rounding
//! - Insufficient liquidity is rejected

#![cfg(test)]

use soroban_sdk::{testutils::Address as _, token::StellarAssetClient, Address, Bytes, Env};
use stellarlend_lending::{LendingContract, LendingContractClient, LendingError};

mod flash_loan_receiver;
use flash_loan_receiver::{
    HonestReceiver, HonestReceiverClient, ReentrantReceiver, ReentrantReceiverClient,
    UnderpayingReceiver, UnderpayingReceiverClient,
};

fn setup_lending_with_liquidity(
    env: &Env,
    liquidity: i128,
) -> (Address, LendingContractClient<'_>, Address, Address) {
    env.mock_all_auths();

    let lending_id = env.register(LendingContract, ());
    let client = LendingContractClient::new(env, &lending_id);

    let admin = Address::generate(env);
    client.initialize(&admin);

    // Set max flash bps to 100% so tests can borrow whatever the liquidity is.
    client.set_max_flash_bps(&10_000);

    // Deploy a Stellar asset and mint liquidity to the lending contract.
    let token_id = env
        .register_stellar_asset_contract_v2(Address::generate(env))
        .address();
    StellarAssetClient::new(env, &token_id).mint(&lending_id, &liquidity);

    let initiator = Address::generate(env);
    (lending_id, client, token_id, initiator)
}

// ── Honest receiver ───────────────────────────────────────────────────────────

#[test]
fn test_honest_flash_loan_succeeds() {
    let env = Env::default();
    let (lending_id, client, token_id, initiator) = setup_lending_with_liquidity(&env, 100_000);

    let receiver_id = env.register(HonestReceiver, ());
    let receiver_client = HonestReceiverClient::new(&env, &receiver_id);
    receiver_client.set_lending_contract(&lending_id);

    // Give the receiver enough tokens to cover the fee (amount is transferred from
    // lending, but receiver still needs to cover the fee separately).
    let fee_bps: i128 = 5;
    client.set_flash_fee(&fee_bps);

    let amount: i128 = 10_000;
    let fee = (amount * fee_bps + 9_999) / 10_000; // ceiling
    StellarAssetClient::new(&env, &token_id).mint(&receiver_id, &fee);

    let balance_before = soroban_sdk::token::Client::new(&env, &token_id).balance(&lending_id);

    let result = client.try_flash_loan(&initiator, &receiver_id, &token_id, &amount, &Bytes::new(&env));
    assert!(result.is_ok(), "Honest flash loan should succeed: {:?}", result);

    // Lending contract balance should be balance_before + fee.
    let balance_after = soroban_sdk::token::Client::new(&env, &token_id).balance(&lending_id);
    assert_eq!(
        balance_after,
        balance_before + fee,
        "lending contract must receive exactly the fee"
    );
}

// ── Underpaying receiver ──────────────────────────────────────────────────────

#[test]
fn test_underpaying_receiver_fails() {
    let env = Env::default();
    let (lending_id, client, token_id, initiator) = setup_lending_with_liquidity(&env, 100_000);

    let receiver_id = env.register(UnderpayingReceiver, ());
    let receiver_client = UnderpayingReceiverClient::new(&env, &receiver_id);
    receiver_client.set_lending_contract(&lending_id);

    client.set_flash_fee(&5);

    let result = client.try_flash_loan(
        &initiator,
        &receiver_id,
        &token_id,
        &10_000_i128,
        &Bytes::new(&env),
    );
    assert!(result.is_err(), "Underpaying receiver must fail");

    // Verify the error is InsufficientRepayment.
    match result {
        Err(Ok(err)) => assert_eq!(
            err,
            LendingError::InsufficientRepayment,
            "Expected InsufficientRepayment"
        ),
        _ => panic!("Expected InsufficientRepayment error, got {:?}", result),
    }
}

// ── Reentrant receiver ────────────────────────────────────────────────────────

#[test]
fn test_reentrant_call_blocked_deposit_fails_callback_still_repays() {
    let env = Env::default();
    let (lending_id, client, token_id, initiator) = setup_lending_with_liquidity(&env, 100_000);

    let receiver_id = env.register(ReentrantReceiver, ());
    let receiver_client = ReentrantReceiverClient::new(&env, &receiver_id);
    receiver_client.set_lending_contract(&lending_id);

    // Zero fee: receiver only needs to repay principal.
    client.set_flash_fee(&0);

    // The receiver tries to call deposit (FlashActive blocks it) but still
    // repays in full, so the outer flash_loan should succeed.
    let result = client.try_flash_loan(
        &initiator,
        &receiver_id,
        &token_id,
        &1_000_i128,
        &Bytes::new(&env),
    );
    // The outer loan succeeds because the receiver repays in full.
    assert!(
        result.is_ok(),
        "Flash loan with reentrant-but-repaying receiver must succeed"
    );
}

// ── Fee ceiling rounding ──────────────────────────────────────────────────────

#[test]
fn test_fee_ceiling_rounding_minimum_one() {
    let env = Env::default();
    let (lending_id, client, token_id, initiator) = setup_lending_with_liquidity(&env, 100_000);

    let receiver_id = env.register(HonestReceiver, ());
    let receiver_client = HonestReceiverClient::new(&env, &receiver_id);
    receiver_client.set_lending_contract(&lending_id);

    // 5 bps on 1 stroop: floor(1 * 5 / 10000) = 0, but ceiling = 1.
    client.set_flash_fee(&5);
    let amount: i128 = 1;
    let expected_fee: i128 = 1; // ceiling(1 * 5 / 10000) = 1

    // Give receiver enough to cover the fee.
    StellarAssetClient::new(&env, &token_id).mint(&receiver_id, &expected_fee);

    let balance_before = soroban_sdk::token::Client::new(&env, &token_id).balance(&lending_id);
    let _ = client.try_flash_loan(&initiator, &receiver_id, &token_id, &amount, &Bytes::new(&env));
    let balance_after = soroban_sdk::token::Client::new(&env, &token_id).balance(&lending_id);

    assert_eq!(
        balance_after - balance_before,
        expected_fee,
        "Fee should be ceiling(1 * 5 / 10000) = 1"
    );
}

// ── Insufficient liquidity ────────────────────────────────────────────────────

#[test]
fn test_insufficient_liquidity() {
    let env = Env::default();
    let (lending_id, client, token_id, initiator) = setup_lending_with_liquidity(&env, 1_000);

    let receiver_id = env.register(HonestReceiver, ());
    let receiver_client = HonestReceiverClient::new(&env, &receiver_id);
    receiver_client.set_lending_contract(&lending_id);

    client.set_flash_fee(&0);

    // Request more than available.
    let result = client.try_flash_loan(
        &initiator,
        &receiver_id,
        &token_id,
        &10_000_i128,
        &Bytes::new(&env),
    );
    assert!(result.is_err(), "Should fail with insufficient liquidity");

    match result {
        Err(Ok(err)) => assert_eq!(
            err,
            LendingError::InsufficientLiquidity,
            "Expected InsufficientLiquidity"
        ),
        _ => panic!("Expected InsufficientLiquidity error"),
    }
}
