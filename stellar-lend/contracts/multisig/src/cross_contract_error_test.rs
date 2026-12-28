//! Cross-contract error handling tests for multisig governance.
//!
//! Verifies that `InvokeContract` failures—specifically (a) returning a
//! `#[contracterror]`, (b) panicking, and (c) exceeding the Soroban budget—
//! revert execution atomically without consuming nonces, mutating proposal
//! status, or emitting execution events, for both `execute_proposal` and
//! `batch_execute`.

use super::*;
use soroban_sdk::{
    contract, contracterror, contractimpl, contracttype,
    testutils::{Address as _, Events as _},
    Address, Bytes, Env, IntoVal, InvokeError, Symbol, Vec,
};

// ===========================================================================
// Inline Failing Target Contract
// ===========================================================================

/// Custom error returned by [`FailingTarget`].
/// Discriminant 101 is intentionally outside `MultisigError` (1..=23) so the
/// caller observes `InvokeError::Contract(101)` rather than a misdecoded
/// `MultisigError`.
#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum TargetError {
    IntentionalFailure = 101,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum TargetDataKey {
    ShouldFail,
    CallCount,
}

#[contract]
pub struct FailingTarget;

#[contractimpl]
impl FailingTarget {
    /// Configure whether `fail_or_succeed` should return `TargetError::IntentionalFailure`.
    pub fn set_should_fail(env: Env, should_fail: bool) {
        env.storage()
            .persistent()
            .set(&TargetDataKey::ShouldFail, &should_fail);
    }

    /// Return how many times a succeeding call has been recorded.
    pub fn get_call_count(env: Env) -> u32 {
        env.storage()
            .persistent()
            .get(&TargetDataKey::CallCount)
            .unwrap_or(0)
    }

    /// Increments `CallCount` unconditionally (used to verify rollback in batch tests).
    pub fn record_call(env: Env) -> u32 {
        let next = Self::get_call_count(env.clone()) + 1;
        env.storage()
            .persistent()
            .set(&TargetDataKey::CallCount, &next);
        next
    }

    /// Failure mode (a): returns a `#[contracterror]` when `ShouldFail` is true;
    /// otherwise increments `CallCount` and succeeds.
    pub fn fail_with_error(env: Env) -> Result<u32, TargetError> {
        let should_fail: bool = env
            .storage()
            .persistent()
            .get(&TargetDataKey::ShouldFail)
            .unwrap_or(true);
        if should_fail {
            return Err(TargetError::IntentionalFailure);
        }
        Ok(Self::record_call(env))
    }

    /// Failure mode (b): panics unconditionally.
    pub fn fail_with_panic(_env: Env) {
        panic!("intentional target contract panic");
    }

    /// Failure mode (c): performs heavy work to exhaust the Soroban CPU budget.
    pub fn exceed_budget(env: Env, iterations: u32) -> u32 {
        let mut acc = Bytes::from_slice(&env, b"budget-burn");
        for _ in 0..iterations {
            let hash = env.crypto().sha256(&acc);
            acc = Bytes::from_slice(&env, &hash.to_array());
        }
        iterations
    }
}

// ===========================================================================
// Test Helpers (following execution_router_test.rs setup)
// ===========================================================================

fn make_env() -> Env {
    let env = Env::default();
    env.mock_all_auths();
    env
}

fn make_bytes(env: &Env, data: &[u8]) -> Bytes {
    Bytes::from_slice(env, data)
}

fn setup_multisig(env: &Env) -> (Address, Vec<Address>) {
    let contract_id = env.register(MultisigContract, ());
    let client = MultisigContractClient::new(env, &contract_id);

    let s1 = Address::generate(env);
    let s2 = Address::generate(env);
    let s3 = Address::generate(env);
    let mut signers = Vec::new(env);
    signers.push_back(s1);
    signers.push_back(s2);
    signers.push_back(s3);

    client.initialize(&signers, &2u32);
    (contract_id, signers)
}

fn approve_n(client: &MultisigContractClient, signers: &Vec<Address>, id: u64, n: usize) {
    for i in 0..n {
        client.approve_proposal(&signers.get(i as u32).unwrap(), &id);
    }
}

fn create_and_pass_invoke_proposal(
    env: &Env,
    client: &MultisigContractClient,
    signers: &Vec<Address>,
    target: &Address,
    fn_name: &str,
    args: Vec<soroban_sdk::Val>,
    tag: &[u8],
) -> (u64, Bytes) {
    let payload_hash = make_bytes(env, tag);
    let action = ProposalAction::InvokeContract(target.clone(), Symbol::new(env, fn_name), args);
    let id = client.create_proposal(&signers.get(0).unwrap(), &action, &payload_hash, &100u64);
    approve_n(client, signers, id, 2);
    assert_eq!(client.get_proposal(&id).status, ProposalStatus::Passed);
    (id, payload_hash)
}

// ===========================================================================
// execute_proposal failure modes
// ===========================================================================

#[test]
fn target_contract_error_reverts_execution() {
    let env = make_env();
    let (multisig_id, signers) = setup_multisig(&env);
    let client = MultisigContractClient::new(&env, &multisig_id);

    let target_id = env.register(FailingTarget, ());
    let target_client = FailingTargetClient::new(&env, &target_id);
    target_client.set_should_fail(&true);

    let (id, payload_hash) = create_and_pass_invoke_proposal(
        &env,
        &client,
        &signers,
        &target_id,
        "fail_with_error",
        Vec::new(&env),
        b"err_hash",
    );
    let nonce = client.get_proposal_nonce(&id);
    let events_before = env.events().all().events().len();

    let res = client.try_execute_proposal(&signers.get(0).unwrap(), &id, &payload_hash);
    assert_eq!(
        res,
        Err(Err(InvokeError::Contract(
            TargetError::IntentionalFailure as u32
        )))
    );

    // Proposal remains Passed, nonce is not consumed, and no execution event was emitted.
    assert_eq!(client.get_proposal(&id).status, ProposalStatus::Passed);
    assert!(!client.is_nonce_consumed(&nonce));
    assert_eq!(env.events().all().events().len(), events_before);
    assert_eq!(target_client.get_call_count(), 0);
}

#[test]
fn target_panic_reverts_execution() {
    let env = make_env();
    let (multisig_id, signers) = setup_multisig(&env);
    let client = MultisigContractClient::new(&env, &multisig_id);

    let target_id = env.register(FailingTarget, ());

    let (id, payload_hash) = create_and_pass_invoke_proposal(
        &env,
        &client,
        &signers,
        &target_id,
        "fail_with_panic",
        Vec::new(&env),
        b"panic_hash",
    );
    let nonce = client.get_proposal_nonce(&id);
    let events_before = env.events().all().events().len();

    let res = client.try_execute_proposal(&signers.get(0).unwrap(), &id, &payload_hash);
    assert_eq!(res, Err(Err(InvokeError::Abort)));

    // Proposal remains Passed, nonce is not consumed, and no execution event was emitted.
    assert_eq!(client.get_proposal(&id).status, ProposalStatus::Passed);
    assert!(!client.is_nonce_consumed(&nonce));
    assert_eq!(env.events().all().events().len(), events_before);
}

#[test]
fn target_budget_exceeded_reverts_execution() {
    let env = make_env();
    let (multisig_id, signers) = setup_multisig(&env);
    let client = MultisigContractClient::new(&env, &multisig_id);

    let target_id = env.register(FailingTarget, ());

    let mut args = Vec::new(&env);
    args.push_back(50_000u32.into_val(&env));

    let (id, payload_hash) = create_and_pass_invoke_proposal(
        &env,
        &client,
        &signers,
        &target_id,
        "exceed_budget",
        args,
        b"budget_hash",
    );
    let nonce = client.get_proposal_nonce(&id);
    let events_before = env.events().all().events().len();

    // Reset to default finite Soroban budget so the target's loop exhausts CPU instructions.
    env.cost_estimate().budget().reset_default();
    let res = client.try_execute_proposal(&signers.get(0).unwrap(), &id, &payload_hash);
    assert_eq!(res, Err(Err(InvokeError::Abort)));

    // Restore unlimited budget for post-failure state inspection.
    env.cost_estimate().budget().reset_unlimited();

    assert_eq!(client.get_proposal(&id).status, ProposalStatus::Passed);
    assert!(!client.is_nonce_consumed(&nonce));
    assert_eq!(env.events().all().events().len(), events_before);
}

// ===========================================================================
// Retryability after target failure
// ===========================================================================

#[test]
fn proposal_retryable_after_target_failure() {
    let env = make_env();
    let (multisig_id, signers) = setup_multisig(&env);
    let client = MultisigContractClient::new(&env, &multisig_id);

    let target_id = env.register(FailingTarget, ());
    let target_client = FailingTargetClient::new(&env, &target_id);
    target_client.set_should_fail(&true);

    let (id, payload_hash) = create_and_pass_invoke_proposal(
        &env,
        &client,
        &signers,
        &target_id,
        "fail_with_error",
        Vec::new(&env),
        b"retry_hash",
    );
    let nonce = client.get_proposal_nonce(&id);

    // First attempt fails with TargetError::IntentionalFailure.
    let first = client.try_execute_proposal(&signers.get(0).unwrap(), &id, &payload_hash);
    assert_eq!(
        first,
        Err(Err(InvokeError::Contract(
            TargetError::IntentionalFailure as u32
        )))
    );
    assert_eq!(client.get_proposal(&id).status, ProposalStatus::Passed);
    assert!(!client.is_nonce_consumed(&nonce));

    // Resolve the target condition and retry execution.
    target_client.set_should_fail(&false);
    let events_before_retry = env.events().all().events().len();
    let second = client.try_execute_proposal(&signers.get(0).unwrap(), &id, &payload_hash);
    assert_eq!(second, Ok(Ok(())));

    // Now the proposal is Executed, nonce is consumed, target ran once, and event was emitted.
    assert_eq!(client.get_proposal(&id).status, ProposalStatus::Executed);
    assert!(client.is_nonce_consumed(&nonce));
    assert_eq!(target_client.get_call_count(), 1);
    assert!(env.events().all().events().len() > events_before_retry);

    // Subsequent replay is rejected with AlreadyExecuted.
    let replay = client.try_execute_proposal(&signers.get(0).unwrap(), &id, &payload_hash);
    assert_eq!(replay, Err(Ok(MultisigError::AlreadyExecuted)));
}

// ===========================================================================
// batch_execute atomicity on target failure
// ===========================================================================

#[test]
fn batch_with_failing_target_is_atomic() {
    let env = make_env();
    let (multisig_id, signers) = setup_multisig(&env);
    let client = MultisigContractClient::new(&env, &multisig_id);

    let target_id = env.register(FailingTarget, ());
    let target_client = FailingTargetClient::new(&env, &target_id);
    target_client.set_should_fail(&true);

    // Proposal 0: succeeds and mutates target storage (CallCount -> 1).
    let (id0, hash0) = create_and_pass_invoke_proposal(
        &env,
        &client,
        &signers,
        &target_id,
        "record_call",
        Vec::new(&env),
        b"batch_0",
    );
    // Proposal 1: fails with TargetError::IntentionalFailure.
    let (id1, hash1) = create_and_pass_invoke_proposal(
        &env,
        &client,
        &signers,
        &target_id,
        "fail_with_error",
        Vec::new(&env),
        b"batch_1",
    );
    // Proposal 2: would succeed if reached.
    let (id2, hash2) = create_and_pass_invoke_proposal(
        &env,
        &client,
        &signers,
        &target_id,
        "record_call",
        Vec::new(&env),
        b"batch_2",
    );

    let nonce0 = client.get_proposal_nonce(&id0);
    let nonce1 = client.get_proposal_nonce(&id1);
    let nonce2 = client.get_proposal_nonce(&id2);

    let mut ids = Vec::new(&env);
    ids.push_back(id0);
    ids.push_back(id1);
    ids.push_back(id2);

    let mut hashes = Vec::new(&env);
    hashes.push_back(hash0);
    hashes.push_back(hash1);
    hashes.push_back(hash2);

    let events_before = env.events().all().events().len();

    let res = client.try_batch_execute(&signers.get(0).unwrap(), &ids, &hashes);
    assert_eq!(
        res,
        Err(Err(InvokeError::Contract(
            TargetError::IntentionalFailure as u32
        )))
    );

    // All-or-nothing: proposal 0's side-effect on FailingTarget was rolled back,
    // all three proposals remain Passed, no nonces are consumed, and no BatchExecutedEvent emitted.
    assert_eq!(target_client.get_call_count(), 0);
    for (id, nonce) in [(id0, nonce0), (id1, nonce1), (id2, nonce2)] {
        assert_eq!(client.get_proposal(&id).status, ProposalStatus::Passed);
        assert!(!client.is_nonce_consumed(&nonce));
    }
    assert_eq!(env.events().all().events().len(), events_before);

    // Once the failing target is fixed, the entire batch can be retried and succeeds atomically.
    target_client.set_should_fail(&false);
    let retry = client.try_batch_execute(&signers.get(0).unwrap(), &ids, &hashes);
    assert_eq!(retry, Ok(Ok(())));
    assert_eq!(target_client.get_call_count(), 3);
    for (id, nonce) in [(id0, nonce0), (id1, nonce1), (id2, nonce2)] {
        assert_eq!(client.get_proposal(&id).status, ProposalStatus::Executed);
        assert!(client.is_nonce_consumed(&nonce));
    }
    assert!(env.events().all().events().len() > events_before);
}

#[test]
fn batch_with_panicking_target_is_atomic() {
    let env = make_env();
    let (multisig_id, signers) = setup_multisig(&env);
    let client = MultisigContractClient::new(&env, &multisig_id);

    let target_id = env.register(FailingTarget, ());
    let target_client = FailingTargetClient::new(&env, &target_id);

    let (id0, hash0) = create_and_pass_invoke_proposal(
        &env,
        &client,
        &signers,
        &target_id,
        "record_call",
        Vec::new(&env),
        b"batch_panic_0",
    );
    let (id1, hash1) = create_and_pass_invoke_proposal(
        &env,
        &client,
        &signers,
        &target_id,
        "fail_with_panic",
        Vec::new(&env),
        b"batch_panic_1",
    );

    let nonce0 = client.get_proposal_nonce(&id0);
    let nonce1 = client.get_proposal_nonce(&id1);

    let mut ids = Vec::new(&env);
    ids.push_back(id0);
    ids.push_back(id1);

    let mut hashes = Vec::new(&env);
    hashes.push_back(hash0);
    hashes.push_back(hash1);

    let events_before = env.events().all().events().len();

    let res = client.try_batch_execute(&signers.get(0).unwrap(), &ids, &hashes);
    assert_eq!(res, Err(Err(InvokeError::Abort)));

    assert_eq!(target_client.get_call_count(), 0);
    assert_eq!(client.get_proposal(&id0).status, ProposalStatus::Passed);
    assert_eq!(client.get_proposal(&id1).status, ProposalStatus::Passed);
    assert!(!client.is_nonce_consumed(&nonce0));
    assert!(!client.is_nonce_consumed(&nonce1));
    assert_eq!(env.events().all().events().len(), events_before);
}
