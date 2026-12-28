//! Flash loan receiver contracts for integration tests.
//!
//! Each receiver implements the `on_flash_loan` callback expected by
//! `LendingContract::flash_loan`.  Soroban 25 removed `Env::invoker`; the
//! lending contract address is now stored in instance storage during test
//! setup and read back inside the callback.

#![cfg(test)]

use soroban_sdk::{contract, contractimpl, Address, Bytes, Env, Symbol};
use stellarlend_lending::{LendingContract, LendingContractClient};

// ── HonestReceiver ────────────────────────────────────────────────────────────

/// Repays the full `amount + fee` via `soroban_sdk::token::Client::transfer`.
#[contract]
pub struct HonestReceiver;

#[contractimpl]
impl HonestReceiver {
    /// Store the lending contract address so `on_flash_loan` can read it.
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
        // The token was transferred to this contract by flash_loan; repay
        // amount + fee back to the lending contract.
        let lending: Address = env
            .storage()
            .instance()
            .get(&Symbol::new(&env, "lending"))
            .expect("HonestReceiver: lending contract not configured");

        let total_repay = amount
            .checked_add(fee)
            .expect("HonestReceiver: repayment overflow");

        let token = soroban_sdk::token::Client::new(&env, &asset);
        token.transfer(&env.current_contract_address(), &lending, &total_repay);
    }
}

// ── UnderpayingReceiver ───────────────────────────────────────────────────────

/// Returns only half of `amount + fee`.
#[contract]
pub struct UnderpayingReceiver;

#[contractimpl]
impl UnderpayingReceiver {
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
            .expect("UnderpayingReceiver: lending contract not configured");

        let partial_repay = (amount + fee) / 2;
        if partial_repay > 0 {
            let token = soroban_sdk::token::Client::new(&env, &asset);
            token.transfer(&env.current_contract_address(), &lending, &partial_repay);
        }
    }
}

// ── ReentrantReceiver ─────────────────────────────────────────────────────────

/// Attempts to call `deposit` on the lending contract from inside the callback
/// (should be blocked by FlashActive reentrancy guard) and still repays in
/// full so the flash loan itself can succeed.
#[contract]
pub struct ReentrantReceiver;

#[contractimpl]
impl ReentrantReceiver {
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
            .expect("ReentrantReceiver: lending contract not configured");

        // Attempt a reentrant deposit — this should fail with FlashLoanReentrancy.
        let this = env.current_contract_address();
        let client = LendingContractClient::new(&env, &lending);
        let _ = client.try_deposit(&this, &1_i128);

        // Still repay in full so the outer flash_loan does not error on balance.
        let total_repay = amount
            .checked_add(fee)
            .expect("ReentrantReceiver: repayment overflow");
        let token = soroban_sdk::token::Client::new(&env, &asset);
        token.transfer(&this, &lending, &total_repay);
    }
}
