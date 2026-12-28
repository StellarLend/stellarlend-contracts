//! End-to-end proposal lifecycle tests for the multisig contract.
//!
//! Each `ProposalAction` variant is exercised through the full governance flow:
//! create (with action-hash + nonce allocation) -> approve to quorum -> reject
//! execution before the execution delay -> execute once the timelock elapses ->
//! assert the action's state change and nonce consumption -> reject re-execution.
//! At least one execution is performed with scoped `mock_auths` to prove signer
//! authorization is required.

use super::*;
use soroban_sdk::{
    contract, contractimpl, contracttype,
    testutils::{Address as _, Ledger, MockAuth, MockAuthInvoke},
    Address, Bytes, Env, IntoVal, Symbol, Val, Vec,
};

const INITIAL_DELAY: u32 = 100;
const START_LEDGER: u64 = 1_000;
const PROPOSAL_TTL: u64 = 500;

// ---------------------------------------------------------------------------
// Inline target contract for the InvokeContract lifecycle test
// ---------------------------------------------------------------------------

#[contract]
pub struct UpgradeTargetContract;

#[contracttype]
pub enum UpgradeTargetKey {
    Value,
}

#[contractimpl]
impl UpgradeTargetContract {
    pub fn set_value(env: Env, value: u32) {
        env.storage()
            .persistent()
            .set(&UpgradeTargetKey::Value, &value);
    }

    pub fn get_value(env: Env) -> u32 {
        env.storage()
            .persistent()
            .get(&UpgradeTargetKey::Value)
            .unwrap_or(0)
    }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

fn make_env() -> Env {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_sequence_number(START_LEDGER as u32);
    env
}

fn setup_multisig_with_delay(env: &Env, delay: u32) -> (Address, Vec<Address>) {
    let contract_id = env.register(MultisigContract, ());
    let client = MultisigContractClient::new(env, &contract_id);

    let s1 = Address::generate(env);
    let s2 = Address::generate(env);
    let s3 = Address::generate(env);
    let mut signers = Vec::new(env);
    signers.push_back(s1);
    signers.push_back(s2);
    signers.push_back(s3);

    client.initialize_with_delay(&signers, &2u32, &delay);
    (contract_id, signers)
}

fn make_hash(env: &Env, data: &[u8]) -> Bytes {
    Bytes::from_slice(env, data)
}

/// Creates a proposal, asserts its pinned action hash and fresh nonce, then
/// collects the two approvals needed to reach the threshold of 2.
fn create_and_pass(
    env: &Env,
    client: &MultisigContractClient,
    signers: &Vec<Address>,
    action: &ProposalAction,
    payload_hash: &Bytes,
) -> (u64, u64) {
    let s1 = signers.get(0).unwrap();
    let s2 = signers.get(1).unwrap();

    let id = client.create_proposal(&s1, action, payload_hash, &PROPOSAL_TTL);
    assert_eq!(
        client.get_action_hash(&id),
        Some(MultisigContract::action_hash(env, action))
    );
    let nonce = client.get_proposal_nonce(&id);
    assert!(!client.is_nonce_consumed(&nonce));

    client.approve_proposal(&s1, &id);
    assert_eq!(client.get_proposal(&id).status, ProposalStatus::Active);

    client.approve_proposal(&s2, &id);
    assert_eq!(client.get_proposal(&id).status, ProposalStatus::Passed);

    (id, nonce)
}

/// Asserts the shared timelock + nonce + replay behavior around execution.
///
/// The proposal is expected to have reached quorum at `START_LEDGER`, so with
/// `INITIAL_DELAY` it becomes executable at `START_LEDGER + INITIAL_DELAY`.
/// `reexecute_caller` must still be a registered signer after the action runs
/// (relevant for `RotateSigners`).
fn assert_timelock_nonce_and_replay(
    env: &Env,
    client: &MultisigContractClient,
    caller: &Address,
    reexecute_caller: &Address,
    id: u64,
    nonce: u64,
    payload_hash: &Bytes,
) {
    let executable_at = START_LEDGER + INITIAL_DELAY as u64;

    env.ledger().set_sequence_number((executable_at - 1) as u32);
    assert_eq!(
        client.try_execute_proposal(caller, &id, payload_hash),
        Err(Ok(MultisigError::TimelockNotElapsed))
    );
    assert_eq!(client.get_proposal(&id).status, ProposalStatus::Passed);
    assert!(!client.is_nonce_consumed(&nonce));

    env.ledger().set_sequence_number(executable_at as u32);
    assert_eq!(
        client.try_execute_proposal(caller, &id, payload_hash),
        Ok(Ok(()))
    );
    assert_eq!(client.get_proposal(&id).status, ProposalStatus::Executed);
    assert!(client.is_nonce_consumed(&nonce));

    env.ledger().set_sequence_number((executable_at + 1) as u32);
    assert_eq!(
        client.try_execute_proposal(reexecute_caller, &id, payload_hash),
        Err(Ok(MultisigError::AlreadyExecuted))
    );
    assert!(client.is_nonce_consumed(&nonce));
}

// ---------------------------------------------------------------------------
// ProposalAction::SetThreshold
// ---------------------------------------------------------------------------

#[test]
fn test_upgrade_e2e_set_threshold() {
    let env = make_env();
    let (contract_id, signers) = setup_multisig_with_delay(&env, INITIAL_DELAY);
    let client = MultisigContractClient::new(&env, &contract_id);

    let action = ProposalAction::SetThreshold(3);
    let payload_hash = make_hash(&env, b"set_threshold_payload");
    let (id, nonce) = create_and_pass(&env, &client, &signers, &action, &payload_hash);

    let caller = signers.get(0).unwrap();
    assert_timelock_nonce_and_replay(
        &env,
        &client,
        &caller,
        &caller,
        id,
        nonce,
        &payload_hash,
    );

    assert_eq!(client.get_threshold(), 3);
}

// ---------------------------------------------------------------------------
// ProposalAction::RotateSigners
// ---------------------------------------------------------------------------

#[test]
fn test_upgrade_e2e_rotate_signers() {
    let env = make_env();
    let (contract_id, signers) = setup_multisig_with_delay(&env, INITIAL_DELAY);
    let client = MultisigContractClient::new(&env, &contract_id);

    let old_hash = client.get_signer_set_hash();

    let mut new_signers = Vec::new(&env);
    new_signers.push_back(Address::generate(&env));
    new_signers.push_back(Address::generate(&env));
    new_signers.push_back(Address::generate(&env));

    let action = ProposalAction::RotateSigners(new_signers.clone());
    let payload_hash = make_hash(&env, b"rotate_signers_payload");
    let (id, nonce) = create_and_pass(&env, &client, &signers, &action, &payload_hash);

    let caller = signers.get(0).unwrap();
    let reexecute_caller = new_signers.get(0).unwrap();
    assert_timelock_nonce_and_replay(
        &env,
        &client,
        &caller,
        &reexecute_caller,
        id,
        nonce,
        &payload_hash,
    );

    assert_eq!(client.get_signers(), new_signers);
    assert_eq!(client.get_threshold(), 2);
    let expected_hash = MultisigContract::signer_set_hash(&env, &new_signers);
    assert_ne!(old_hash, expected_hash);
    assert_eq!(client.get_signer_set_hash(), expected_hash);
}

// ---------------------------------------------------------------------------
// ProposalAction::SetExecutionDelay
// ---------------------------------------------------------------------------

#[test]
fn test_upgrade_e2e_set_execution_delay() {
    let env = make_env();
    let (contract_id, signers) = setup_multisig_with_delay(&env, INITIAL_DELAY);
    let client = MultisigContractClient::new(&env, &contract_id);

    let new_delay = 50u32;
    let action = ProposalAction::SetExecutionDelay(new_delay);
    let payload_hash = make_hash(&env, b"set_execution_delay_payload");
    let (id, nonce) = create_and_pass(&env, &client, &signers, &action, &payload_hash);

    let caller = signers.get(0).unwrap();
    assert_timelock_nonce_and_replay(
        &env,
        &client,
        &caller,
        &caller,
        id,
        nonce,
        &payload_hash,
    );

    assert_eq!(client.get_execution_delay(), new_delay);
}

// ---------------------------------------------------------------------------
// ProposalAction::InvokeContract
// ---------------------------------------------------------------------------

#[test]
fn test_upgrade_e2e_invoke_contract() {
    let env = make_env();
    let (contract_id, signers) = setup_multisig_with_delay(&env, INITIAL_DELAY);
    let client = MultisigContractClient::new(&env, &contract_id);

    let target_id = env.register(UpgradeTargetContract, ());
    let target = UpgradeTargetContractClient::new(&env, &target_id);
    assert_eq!(target.get_value(), 0);

    let mut args: Vec<Val> = Vec::new(&env);
    args.push_back(42u32.into_val(&env));
    let action = ProposalAction::InvokeContract(
        target_id.clone(),
        Symbol::new(&env, "set_value"),
        args,
    );
    let payload_hash = make_hash(&env, b"invoke_contract_payload");
    let (id, nonce) = create_and_pass(&env, &client, &signers, &action, &payload_hash);

    let caller = signers.get(0).unwrap();
    assert_timelock_nonce_and_replay(
        &env,
        &client,
        &caller,
        &caller,
        id,
        nonce,
        &payload_hash,
    );

    assert_eq!(target.get_value(), 42);
    assert_eq!(client.get_threshold(), 2);
}

// ---------------------------------------------------------------------------
// Payload-hash binding on execution
// ---------------------------------------------------------------------------

#[test]
fn test_upgrade_e2e_execute_rejects_payload_hash_mismatch() {
    let env = make_env();
    let (contract_id, signers) = setup_multisig_with_delay(&env, INITIAL_DELAY);
    let client = MultisigContractClient::new(&env, &contract_id);

    let action = ProposalAction::SetThreshold(3);
    let payload_hash = make_hash(&env, b"bound_payload");
    let wrong_hash = make_hash(&env, b"swapped_payload");
    let (id, nonce) = create_and_pass(&env, &client, &signers, &action, &payload_hash);

    env.ledger()
        .set_sequence_number((START_LEDGER + INITIAL_DELAY as u64) as u32);
    let caller = signers.get(0).unwrap();
    assert_eq!(
        client.try_execute_proposal(&caller, &id, &wrong_hash),
        Err(Ok(MultisigError::PayloadHashMismatch))
    );
    assert_eq!(client.get_proposal(&id).status, ProposalStatus::Passed);
    assert!(!client.is_nonce_consumed(&nonce));
    assert_eq!(client.get_threshold(), 2);
}

// ---------------------------------------------------------------------------
// Signer authorization for execution (scoped mock_auths)
// ---------------------------------------------------------------------------

#[test]
fn test_upgrade_e2e_execute_with_scoped_signer_auth() {
    let env = make_env();
    let (contract_id, signers) = setup_multisig_with_delay(&env, INITIAL_DELAY);
    let client = MultisigContractClient::new(&env, &contract_id);

    let action = ProposalAction::SetThreshold(3);
    let payload_hash = make_hash(&env, b"scoped_auth_payload");
    let (id, nonce) = create_and_pass(&env, &client, &signers, &action, &payload_hash);

    let caller = signers.get(0).unwrap();
    env.ledger()
        .set_sequence_number((START_LEDGER + INITIAL_DELAY as u64) as u32);

    env.mock_auths(&[MockAuth {
        address: &caller,
        invoke: &MockAuthInvoke {
            contract: &contract_id,
            fn_name: "execute_proposal",
            args: (caller.clone(), id, payload_hash.clone()).into_val(&env),
            sub_invokes: &[],
        },
    }]);

    assert_eq!(
        client.try_execute_proposal(&caller, &id, &payload_hash),
        Ok(Ok(()))
    );
    assert_eq!(client.get_proposal(&id).status, ProposalStatus::Executed);
    assert_eq!(client.get_threshold(), 3);
    assert!(client.is_nonce_consumed(&nonce));
}

#[test]
#[should_panic]
fn test_upgrade_e2e_execute_without_signer_auth_panics() {
    let env = make_env();
    let (contract_id, signers) = setup_multisig_with_delay(&env, INITIAL_DELAY);
    let client = MultisigContractClient::new(&env, &contract_id);

    let action = ProposalAction::SetThreshold(3);
    let payload_hash = make_hash(&env, b"missing_auth_payload");
    let (id, _nonce) = create_and_pass(&env, &client, &signers, &action, &payload_hash);

    let caller = signers.get(0).unwrap();
    env.ledger()
        .set_sequence_number((START_LEDGER + INITIAL_DELAY as u64) as u32);

    env.mock_auths(&[]);
    client.execute_proposal(&caller, &id, &payload_hash);
}
