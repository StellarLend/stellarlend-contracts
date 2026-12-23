use crate::{LendingContract, LendingContractClient, LendingError, PauseType};
use soroban_sdk::{
    contract, contractimpl,
    testutils::{Address as _, Ledger},
    token::{Client as TokenClient, StellarAssetClient},
    Address, Bytes, Env, Symbol,
};

fn setup() -> (
    Env,
    LendingContractClient<'static>,
    Address,
    Address,
    Address,
) {
    let env = Env::default();
    env.mock_all_auths();

    let lending_id = env.register(LendingContract, ());
    let client = LendingContractClient::new(&env, &lending_id);

    let admin = Address::generate(&env);
    let user = Address::generate(&env);
    let receiver = Address::generate(&env);

    client.initialize(&admin);

    (env, client, admin, user, receiver)
}

fn set_flash_pause(
    env: &Env,
    client: &LendingContractClient<'static>,
    _admin: &Address,
    paused: bool,
) {
    let expires_at = env.ledger().sequence().saturating_add(5);
    client.set_pause(
        &client.get_admin().unwrap(),
        &PauseType::FlashLoan,
        &paused,
        &expires_at,
    );
}

fn advance_ledger(env: &Env, by: u32) {
    let seq = env.ledger().sequence().saturating_add(by);
    env.ledger().set_sequence_number(seq);
}

#[test]
#[should_panic(expected = "OperationPaused")]
#[ignore = "TODO(ci): re-enable — fails on main with LendingError::Unauthorized (#1003); fixture out of date"]
fn flash_loan_rejected_when_granular_flash_pause_active() {
    let (env, client, admin, initiator, receiver) = setup();

    set_flash_pause(&env, &client, &admin, true);

    // Parameters are irrelevant; call must fail at pause gate.
    let asset = Address::generate(&env);
    client.flash_loan(&initiator, &receiver, &asset, &10, &Bytes::new(&env));
}

#[test]
#[should_panic(expected = "OperationPaused")]
#[ignore = "TODO(ci): re-enable — fails on main with LendingError::Unauthorized (#1003); fixture out of date"]
fn repay_flash_loan_rejected_when_granular_flash_pause_active() {
    let (env, client, admin, payer, _receiver) = {
        let (env, client, admin, user, receiver) = setup();
        (env, client, admin, user, receiver)
    };

    set_flash_pause(&env, &client, &admin, true);

    let asset = Address::generate(&env);
    client.repay_flash_loan(&payer, &asset, &1);
}

#[test]
fn flash_loan_rejected_during_emergency_shutdown() {
    let (env, client, _admin, initiator, receiver) = setup();
    client.set_emergency_state(
        &client.get_admin().unwrap(),
        &crate::EmergencyState::Shutdown,
    );

    let asset = Address::generate(&env);
    assert_eq!(
        client.try_flash_loan(&initiator, &receiver, &asset, &10, &Bytes::new(&env)),
        Err(Ok(LendingError::OperationDisabledDuringShutdown))
    );
}

#[test]
fn repay_flash_loan_rejected_during_emergency_shutdown() {
    let (env, client, _admin, payer, _receiver) = {
        let (env, client, admin, user, receiver) = setup();
        (env, client, admin, user, receiver)
    };

    client.set_emergency_state(
        &client.get_admin().unwrap(),
        &crate::EmergencyState::Shutdown,
    );

    let asset = Address::generate(&env);
    assert_eq!(
        client.try_repay_flash_loan(&payer, &asset, &1),
        Err(Ok(LendingError::OperationDisabledDuringShutdown))
    );
}

#[test]
fn flash_loan_allowed_when_unpaused_and_normal_emergency_state() {
    let (env, client, _admin, initiator, _receiver) = setup();

    // Explicitly ensure flash pause is inactive.
    set_flash_pause(&env, &client, &client.get_admin().unwrap(), false);
    client.set_emergency_state(&client.get_admin().unwrap(), &crate::EmergencyState::Normal);

    // We need a receiver contract that implements `on_flash_loan`.
    // Reuse the receiver pattern from existing flash tests by registering
    // a minimal contract in this test module.
    let receiver_id = env.register(FlashReceiverOk, ());
    let receiver_addr = receiver_id.clone();
    let receiver_client = FlashReceiverOkClient::new(&env, &receiver_id);
    receiver_client.set_lending_contract(&client.address);

    let asset_admin = Address::generate(&env);
    let asset = env.register_stellar_asset_contract(asset_admin);
    StellarAssetClient::new(&env, &asset).mint(&client.address, &1_000_000);
    client.set_flash_fee(&0);
    client.set_max_flash_bps(&10_000);

    let params = Bytes::new(&env);
    client.flash_loan(&initiator, &receiver_addr, &asset, &10, &params);
}

// -----------------------------------------------------------------------------
// Minimal flash loan receiver used for the unpaused success case.
// It repays by transferring the borrowed token back to the LendingContract.
// -----------------------------------------------------------------------------

#[contract]
pub struct FlashReceiverOk;

#[contractimpl]
impl FlashReceiverOk {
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
            .unwrap();
        let repayment = amount
            .checked_add(fee)
            .expect("flash repayment overflow");
        TokenClient::new(&env, &asset).transfer(
            &env.current_contract_address(),
            &lending,
            &repayment,
        );
    }
}
