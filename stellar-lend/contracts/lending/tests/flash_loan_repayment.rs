//! Cross-contract flash loan repayment integration tests.
//!
//! Covers the end-to-end flash loan path with concrete receiver variants.
//! All receivers use `soroban_sdk::token::Client::transfer` to repay —
//! matching the current `flash_loan` implementation which verifies repayment
//! by checking the actual token balance of the lending contract.
//!
//! # Test inventory
//!
//! | Test | Receiver | Expected outcome |
//! |------|----------|-----------------|
//! | `test_compliant_receiver_repays_exact` | CompliantReceiver | Success |
//! | `test_compliant_receiver_over_repays` | OverRepayingReceiver | Success |
//! | `test_compliant_receiver_zero_fee` | CompliantReceiver (fee=0) | Success |
//! | `test_compliant_receiver_fee_accounting_matches_bps` | CompliantReceiver | Fee verified |
//! | `test_malicious_receiver_under_repays_by_one` | MaliciousReceiver (−1) | InsufficientRepayment |
//! | `test_malicious_receiver_repays_zero` | MaliciousReceiver (×0) | InsufficientRepayment |
//! | `test_flash_active_blocks_deposit_mid_callback` | DepositAttempter | FlashLoanReentrancy |
//! | `test_flash_active_blocks_withdraw_mid_callback` | WithdrawAttempter | FlashLoanReentrancy |
//! | `test_flash_active_cleared_after_success` | CompliantReceiver | FlashActive = false |
//! | `test_flash_active_cleared_after_failure` | MaliciousReceiver | FlashActive = false |
//! | `test_rollback_on_under_repayment` | MaliciousReceiver | token balances intact |
//! | `test_consecutive_flash_loans_succeed` | CompliantReceiver | Two loans in sequence |

#![cfg(test)]

use soroban_sdk::{
    contract, contractimpl,
    testutils::Address as _,
    token::{Client as TokenClient, StellarAssetClient},
    Address, Bytes, Env, Symbol,
};

use stellarlend_lending::{DataKey, LendingContract, LendingContractClient};

// ─────────────────────────────────────────────────────────────────────────────
// Shared test helpers
// ─────────────────────────────────────────────────────────────────────────────

/// Read the `FlashActive` instance flag.
fn read_flash_active(env: &Env, contract_id: &Address) -> bool {
    env.as_contract(contract_id, || {
        env.storage()
            .instance()
            .get::<DataKey, bool>(&DataKey::FlashActive)
            .unwrap_or(false)
    })
}

/// Standard test setup: registers the lending contract, initialises it,
/// mints tokens to the lending contract, and returns the client and addresses.
///
/// Returns `(lending_id, client, token_id, initiator)`.
fn setup_lending<'a>(
    env: &'a Env,
    liquidity: i128,
) -> (
    Address,                   // lending contract id
    LendingContractClient<'a>, // client
    Address,                   // token contract id
    Address,                   // initiator
) {
    env.mock_all_auths();

    let lending_id = env.register(LendingContract, ());
    let client = LendingContractClient::new(env, &lending_id);

    let admin = Address::generate(env);
    client.initialize(&admin);

    // Disable fee by default — tests that need fee accounting override it.
    client.set_flash_fee(&0);
    // Raise max flash limit so tests can borrow 100% of liquidity.
    client.set_max_flash_bps(&10_000);

    // Create a Stellar asset and mint liquidity to the lending contract.
    let token_id = env
        .register_stellar_asset_contract_v2(Address::generate(env))
        .address();
    StellarAssetClient::new(env, &token_id).mint(&lending_id, &liquidity);

    let initiator = Address::generate(env);
    (lending_id, client, token_id, initiator)
}

// ─────────────────────────────────────────────────────────────────────────────
// Receiver contracts
// ─────────────────────────────────────────────────────────────────────────────

/// # CompliantReceiver
///
/// A well-behaved receiver that repays `amount + fee` using a real
/// `token.transfer` call, restoring the lending contract's token balance.
///
/// The lending contract address is passed via instance storage before the loan.
#[contract]
pub struct CompliantReceiver;

#[contractimpl]
impl CompliantReceiver {
    pub fn set_lending_contract(env: Env, lending_contract: Address) {
        env.storage()
            .instance()
            .set(&Symbol::new(&env, "lending"), &lending_contract);
    }

    pub fn on_flash_loan(
        env: Env,
        _initiator: Address,
        asset: Address,
        amount: i128,
        fee: i128,
        _params: Bytes,
    ) {
        let lending: Address = env
            .storage()
            .instance()
            .get(&Symbol::new(&env, "lending"))
            .expect("CompliantReceiver: lending contract not configured");

        let total = amount
            .checked_add(fee)
            .expect("CompliantReceiver: repayment amount overflow");

        let token = TokenClient::new(&env, &asset);
        token.transfer(&env.current_contract_address(), &lending, &total);
    }
}

/// # OverRepayingReceiver
///
/// Repays `amount + fee + 1` — one stroop more than required.
#[contract]
pub struct OverRepayingReceiver;

#[contractimpl]
impl OverRepayingReceiver {
    pub fn set_lending_contract(env: Env, lending_contract: Address) {
        env.storage()
            .instance()
            .set(&Symbol::new(&env, "lending"), &lending_contract);
    }

    pub fn on_flash_loan(
        env: Env,
        _initiator: Address,
        asset: Address,
        amount: i128,
        fee: i128,
        _params: Bytes,
    ) {
        let lending: Address = env
            .storage()
            .instance()
            .get(&Symbol::new(&env, "lending"))
            .expect("OverRepayingReceiver: lending contract not configured");

        // Repay amount + fee + 1 (over-payment).
        let total = amount
            .checked_add(fee)
            .and_then(|v| v.checked_add(1))
            .expect("OverRepayingReceiver: repayment amount overflow");

        let token = TokenClient::new(&env, &asset);
        token.transfer(&env.current_contract_address(), &lending, &total);
    }
}

/// # MaliciousReceiver
///
/// Deliberately under-repays by `shortfall` stroops.
#[contract]
pub struct MaliciousReceiver;

#[contractimpl]
impl MaliciousReceiver {
    pub fn configure(env: Env, lending_contract: Address, shortfall: i128) {
        env.storage()
            .instance()
            .set(&Symbol::new(&env, "lending"), &lending_contract);
        env.storage()
            .instance()
            .set(&Symbol::new(&env, "shortfall"), &shortfall);
    }

    pub fn on_flash_loan(
        env: Env,
        _initiator: Address,
        asset: Address,
        amount: i128,
        fee: i128,
        _params: Bytes,
    ) {
        let lending: Address = env
            .storage()
            .instance()
            .get(&Symbol::new(&env, "lending"))
            .expect("MaliciousReceiver: lending contract not configured");

        let shortfall: i128 = env
            .storage()
            .instance()
            .get(&Symbol::new(&env, "shortfall"))
            .unwrap_or(1);

        let full_repayment = amount
            .checked_add(fee)
            .expect("MaliciousReceiver: overflow computing repayment");

        let under_payment = full_repayment.saturating_sub(shortfall).max(0);

        if under_payment > 0 {
            let token = TokenClient::new(&env, &asset);
            token.transfer(&env.current_contract_address(), &lending, &under_payment);
        }
        // If under_payment == 0, receiver returns without transferring anything.
    }
}

/// # DepositAttempter
///
/// Attempts to call `deposit` on the lending contract from inside the callback.
/// The `FlashActive` guard blocks this, causing the callback to panic, which
/// propagates through `invoke_contract` and causes `flash_loan` to fail.
#[contract]
pub struct DepositAttempter;

#[contractimpl]
impl DepositAttempter {
    pub fn set_lending_contract(env: Env, lending_contract: Address) {
        env.storage()
            .instance()
            .set(&Symbol::new(&env, "lending"), &lending_contract);
    }

    pub fn on_flash_loan(
        env: Env,
        _initiator: Address,
        _asset: Address,
        _amount: i128,
        _fee: i128,
        _params: Bytes,
    ) {
        let lending: Address = env
            .storage()
            .instance()
            .get(&Symbol::new(&env, "lending"))
            .expect("DepositAttempter: lending contract not configured");

        // Attempt a deposit while FlashActive = true — must be blocked.
        let client = LendingContractClient::new(&env, &lending);
        let depositor = env.current_contract_address();
        client.deposit(&depositor, &1_i128);
    }
}

/// # WithdrawAttempter
///
/// Attempts to call `withdraw` on the lending contract from inside the callback.
#[contract]
pub struct WithdrawAttempter;

#[contractimpl]
impl WithdrawAttempter {
    pub fn set_lending_contract(env: Env, lending_contract: Address) {
        env.storage()
            .instance()
            .set(&Symbol::new(&env, "lending"), &lending_contract);
    }

    pub fn on_flash_loan(
        env: Env,
        _initiator: Address,
        _asset: Address,
        _amount: i128,
        _fee: i128,
        _params: Bytes,
    ) {
        let lending: Address = env
            .storage()
            .instance()
            .get(&Symbol::new(&env, "lending"))
            .expect("WithdrawAttempter: lending contract not configured");

        let client = LendingContractClient::new(&env, &lending);
        let withdrawer = env.current_contract_address();
        client.withdraw(&withdrawer, &1_i128);
    }
}

// ─────────────────────────────────────────────────────────────────────────────
// Helper: register receiver contracts and wire them to the lending contract.
// ─────────────────────────────────────────────────────────────────────────────

fn register_compliant<'a>(
    env: &'a Env,
    lending_id: &Address,
) -> (Address, CompliantReceiverClient<'a>) {
    let receiver_id = env.register(CompliantReceiver, ());
    let receiver_client = CompliantReceiverClient::new(env, &receiver_id);
    receiver_client.set_lending_contract(lending_id);
    (receiver_id, receiver_client)
}

fn register_over_repaying<'a>(
    env: &'a Env,
    lending_id: &Address,
) -> (Address, OverRepayingReceiverClient<'a>) {
    let receiver_id = env.register(OverRepayingReceiver, ());
    let receiver_client = OverRepayingReceiverClient::new(env, &receiver_id);
    receiver_client.set_lending_contract(lending_id);
    (receiver_id, receiver_client)
}

fn register_malicious<'a>(
    env: &'a Env,
    lending_id: &Address,
    shortfall: i128,
) -> (Address, MaliciousReceiverClient<'a>) {
    let receiver_id = env.register(MaliciousReceiver, ());
    let receiver_client = MaliciousReceiverClient::new(env, &receiver_id);
    receiver_client.configure(lending_id, &shortfall);
    (receiver_id, receiver_client)
}

// ─────────────────────────────────────────────────────────────────────────────
// ✅ Success paths — compliant receiver
// ─────────────────────────────────────────────────────────────────────────────

/// A compliant receiver repaying exactly `amount + fee` must leave the lending
/// contract's token balance at `original + fee`.
#[test]
fn test_compliant_receiver_repays_exact() {
    let env = Env::default();
    let (lending_id, client, token_id, initiator) = setup_lending(&env, 10_000);
    let (receiver_id, _) = register_compliant(&env, &lending_id);

    let token = TokenClient::new(&env, &token_id);
    let balance_before = token.balance(&lending_id);

    // fee = 0, so the receiver just needs to return the principal.
    client.flash_loan(
        &initiator,
        &receiver_id,
        &token_id,
        &1_000_i128,
        &Bytes::new(&env),
    );

    assert_eq!(
        token.balance(&lending_id),
        balance_before,
        "token balance must be restored to original (fee = 0)"
    );
    assert_eq!(
        token.balance(&receiver_id),
        0,
        "receiver balance must be zero after full repayment"
    );
    assert!(
        !read_flash_active(&env, &lending_id),
        "FlashActive must be cleared after successful loan"
    );
}

/// Over-repayment by one stroop is accepted.
#[test]
fn test_compliant_receiver_over_repays() {
    let env = Env::default();
    let (lending_id, client, token_id, initiator) = setup_lending(&env, 10_000);
    let (receiver_id, _) = register_over_repaying(&env, &lending_id);

    // Mint 1 extra stroop to the receiver so it can over-repay.
    StellarAssetClient::new(&env, &token_id).mint(&receiver_id, &1);

    let token = TokenClient::new(&env, &token_id);
    let balance_before = token.balance(&lending_id);

    client.flash_loan(
        &initiator,
        &receiver_id,
        &token_id,
        &1_000_i128,
        &Bytes::new(&env),
    );

    // Lending contract has at least original balance (over-pay adds 1 extra).
    assert!(
        token.balance(&lending_id) >= balance_before,
        "token balance must be at least original after over-repayment"
    );
    assert!(
        !read_flash_active(&env, &lending_id),
        "FlashActive must be cleared after successful over-repayment"
    );
}

/// When fee_bps = 0 the receiver only needs to return the principal.
#[test]
fn test_compliant_receiver_zero_fee() {
    let env = Env::default();
    let (lending_id, client, token_id, initiator) = setup_lending(&env, 5_000);
    let (receiver_id, _) = register_compliant(&env, &lending_id);

    client.set_flash_fee(&0);

    let token = TokenClient::new(&env, &token_id);
    let balance_before = token.balance(&lending_id);

    client.flash_loan(
        &initiator,
        &receiver_id,
        &token_id,
        &5_000_i128,
        &Bytes::new(&env),
    );

    assert_eq!(
        token.balance(&lending_id),
        balance_before,
        "token balance unchanged when fee = 0 and receiver repays principal exactly"
    );
}

/// Verify fee accounting: lending balance should increase by exactly the fee.
#[test]
fn test_compliant_receiver_fee_accounting_matches_bps() {
    const INITIAL_LIQUIDITY: i128 = 50_000;
    const AMOUNT: i128 = 10_000;
    const FEE_BPS: i128 = 30; // 0.30 %
    const EXPECTED_FEE: i128 = AMOUNT * FEE_BPS / 10_000; // = 30

    let env = Env::default();
    let (lending_id, client, token_id, initiator) = setup_lending(&env, INITIAL_LIQUIDITY);
    let (receiver_id, _) = register_compliant(&env, &lending_id);

    client.set_flash_fee(&FEE_BPS);

    // Mint EXPECTED_FEE extra tokens to the receiver so it can cover the fee.
    StellarAssetClient::new(&env, &token_id).mint(&receiver_id, &EXPECTED_FEE);

    let token = TokenClient::new(&env, &token_id);
    let balance_before = token.balance(&lending_id);

    client.flash_loan(&initiator, &receiver_id, &token_id, &AMOUNT, &Bytes::new(&env));

    let balance_after = token.balance(&lending_id);
    assert_eq!(
        balance_after,
        balance_before + EXPECTED_FEE,
        "token balance must increase by exactly the fee ({EXPECTED_FEE})"
    );
    assert_eq!(
        token.balance(&receiver_id),
        0,
        "receiver must have zero balance after full repayment"
    );
}

/// Two sequential flash loans both succeed.
#[test]
fn test_consecutive_flash_loans_succeed() {
    let env = Env::default();
    let (lending_id, client, token_id, initiator) = setup_lending(&env, 20_000);
    let (receiver_id, _) = register_compliant(&env, &lending_id);

    let token = TokenClient::new(&env, &token_id);
    let balance_before = token.balance(&lending_id);

    // First loan: 1_000
    client.flash_loan(
        &initiator,
        &receiver_id,
        &token_id,
        &1_000_i128,
        &Bytes::new(&env),
    );
    assert_eq!(token.balance(&lending_id), balance_before);
    assert!(
        !read_flash_active(&env, &lending_id),
        "FlashActive must be cleared between consecutive loans"
    );

    // Second loan: 2_000
    client.flash_loan(
        &initiator,
        &receiver_id,
        &token_id,
        &2_000_i128,
        &Bytes::new(&env),
    );
    assert_eq!(token.balance(&lending_id), balance_before);
    assert!(
        !read_flash_active(&env, &lending_id),
        "FlashActive must be cleared after second loan"
    );
}

// ─────────────────────────────────────────────────────────────────────────────
// ❌ Failure paths — malicious under-repaying receiver
// ─────────────────────────────────────────────────────────────────────────────

/// Under-repaying by exactly 1 stroop triggers `InsufficientRepayment`.
#[test]
#[should_panic]
fn test_malicious_receiver_under_repays_by_one() {
    let env = Env::default();
    let (lending_id, client, token_id, initiator) = setup_lending(&env, 10_000);
    let (receiver_id, _) = register_malicious(&env, &lending_id, 1);

    // Mint 1 extra stroop to receiver so it CAN under-pay (not bounce on its own zero balance).
    StellarAssetClient::new(&env, &token_id).mint(&receiver_id, &500);

    client.flash_loan(
        &initiator,
        &receiver_id,
        &token_id,
        &1_000_i128,
        &Bytes::new(&env),
    );
}

/// A receiver that repays nothing also causes `InsufficientRepayment`.
#[test]
#[should_panic]
fn test_malicious_receiver_repays_zero() {
    let env = Env::default();
    let (lending_id, client, token_id, initiator) = setup_lending(&env, 10_000);
    // shortfall = amount + fee: receiver repays nothing.
    let (receiver_id, _) = register_malicious(&env, &lending_id, 1_000_000);

    client.flash_loan(
        &initiator,
        &receiver_id,
        &token_id,
        &1_000_i128,
        &Bytes::new(&env),
    );
}

/// `try_flash_loan` captures the under-repay panic and returns `Err`;
/// token balances are rolled back.
#[test]
fn test_rollback_on_under_repayment() {
    let env = Env::default();
    let (lending_id, client, token_id, initiator) = setup_lending(&env, 10_000);
    let (receiver_id, _) = register_malicious(&env, &lending_id, 1);

    StellarAssetClient::new(&env, &token_id).mint(&receiver_id, &500);

    let token = TokenClient::new(&env, &token_id);
    let balance_before = token.balance(&lending_id);

    let result = client.try_flash_loan(
        &initiator,
        &receiver_id,
        &token_id,
        &1_000_i128,
        &Bytes::new(&env),
    );

    assert!(
        result.is_err(),
        "under-repaying receiver must return Err from try_flash_loan"
    );

    // Soroban atomicity: all mutations from this invocation are rolled back.
    assert_eq!(
        token.balance(&lending_id),
        balance_before,
        "lending token balance must be fully restored after failed flash loan"
    );
    assert!(
        !read_flash_active(&env, &lending_id),
        "FlashActive must not be left stuck after failed flash loan"
    );
}

// ─────────────────────────────────────────────────────────────────────────────
// 🛡  FlashActive guard — reentrant deposit/withdraw blocked mid-callback
// ─────────────────────────────────────────────────────────────────────────────

/// A receiver that attempts `deposit` inside `on_flash_loan` must trigger the
/// `FlashLoanReentrancy` guard.
#[test]
#[should_panic]
fn test_flash_active_blocks_deposit_mid_callback() {
    let env = Env::default();
    let (lending_id, client, token_id, initiator) = setup_lending(&env, 10_000);

    let receiver_id = env.register(DepositAttempter, ());
    let receiver_client = DepositAttempterClient::new(&env, &receiver_id);
    receiver_client.set_lending_contract(&lending_id);

    client.flash_loan(
        &initiator,
        &receiver_id,
        &token_id,
        &100_i128,
        &Bytes::new(&env),
    );
}

/// Same guard for `withdraw`.
#[test]
#[should_panic]
fn test_flash_active_blocks_withdraw_mid_callback() {
    let env = Env::default();
    let (lending_id, client, token_id, initiator) = setup_lending(&env, 10_000);

    let receiver_id = env.register(WithdrawAttempter, ());
    let receiver_client = WithdrawAttempterClient::new(&env, &receiver_id);
    receiver_client.set_lending_contract(&lending_id);

    client.flash_loan(
        &initiator,
        &receiver_id,
        &token_id,
        &100_i128,
        &Bytes::new(&env),
    );
}

/// After a successful flash loan the `FlashActive` flag must be `false`.
#[test]
fn test_flash_active_cleared_after_success() {
    let env = Env::default();
    let (lending_id, client, token_id, initiator) = setup_lending(&env, 10_000);
    let (receiver_id, _) = register_compliant(&env, &lending_id);

    client.flash_loan(
        &initiator,
        &receiver_id,
        &token_id,
        &1_000_i128,
        &Bytes::new(&env),
    );

    assert!(
        !read_flash_active(&env, &lending_id),
        "FlashActive must be false after successful flash loan"
    );
}

/// After a failed flash loan `try_flash_loan`, `FlashActive` must be `false`.
#[test]
fn test_flash_active_cleared_after_failure() {
    let env = Env::default();
    let (lending_id, client, token_id, initiator) = setup_lending(&env, 10_000);
    let (receiver_id, _) = register_malicious(&env, &lending_id, 1);

    StellarAssetClient::new(&env, &token_id).mint(&receiver_id, &500);

    let _ = client.try_flash_loan(
        &initiator,
        &receiver_id,
        &token_id,
        &1_000_i128,
        &Bytes::new(&env),
    );

    assert!(
        !read_flash_active(&env, &lending_id),
        "FlashActive must be false after failed flash loan (rollback guarantee)"
    );
}

/// Exercise the deprecated `repay_flash_loan` entrypoint directly.
#[test]
fn test_repay_flash_loan_credits_treasury_and_debits_payer() {
    let env = Env::default();
    env.mock_all_auths();

    let lending_id = env.register(LendingContract, ());
    let client = LendingContractClient::new(&env, &lending_id);
    let admin = Address::generate(&env);
    client.initialize(&admin);
    client.set_flash_fee(&0);

    let asset = Address::generate(&env);
    let payer = Address::generate(&env);

    // Seed the internal treasury and payer balance directly.
    env.as_contract(&lending_id, || {
        env.storage()
            .persistent()
            .set(&DataKey::Treasury(asset.clone()), &9_000_i128);
        env.storage()
            .persistent()
            .set(&DataKey::Balance(asset.clone(), payer.clone()), &1_005_i128);
    });

    client.repay_flash_loan(&payer, &asset, &1_005);

    let treasury_after: i128 = env.as_contract(&lending_id, || {
        env.storage()
            .persistent()
            .get(&DataKey::Treasury(asset.clone()))
            .unwrap_or(0)
    });
    let payer_bal_after: i128 = env.as_contract(&lending_id, || {
        env.storage()
            .persistent()
            .get(&DataKey::Balance(asset.clone(), payer.clone()))
            .unwrap_or(0)
    });

    assert_eq!(treasury_after, 10_005);
    assert_eq!(payer_bal_after, 0);
}

#[test]
fn test_repay_flash_loan_insufficient_balance_preserves_state() {
    let env = Env::default();
    env.mock_all_auths();

    let lending_id = env.register(LendingContract, ());
    let client = LendingContractClient::new(&env, &lending_id);
    let admin = Address::generate(&env);
    client.initialize(&admin);

    let asset = Address::generate(&env);
    let payer = Address::generate(&env);

    env.as_contract(&lending_id, || {
        env.storage()
            .persistent()
            .set(&DataKey::Treasury(asset.clone()), &9_000_i128);
        env.storage()
            .persistent()
            .set(&DataKey::Balance(asset.clone(), payer.clone()), &999_i128);
    });

    assert!(client.try_repay_flash_loan(&payer, &asset, &1_000).is_err());

    // State must be preserved.
    let treasury_after: i128 = env.as_contract(&lending_id, || {
        env.storage()
            .persistent()
            .get(&DataKey::Treasury(asset.clone()))
            .unwrap_or(0)
    });
    let payer_bal_after: i128 = env.as_contract(&lending_id, || {
        env.storage()
            .persistent()
            .get(&DataKey::Balance(asset.clone(), payer.clone()))
            .unwrap_or(0)
    });

    assert_eq!(treasury_after, 9_000);
    assert_eq!(payer_bal_after, 999);
}
