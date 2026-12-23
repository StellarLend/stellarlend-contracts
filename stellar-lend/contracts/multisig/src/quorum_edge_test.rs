//! Quorum-integrity edge-case tests for the multisig crate.
//!
//! # Quorum rules proven here
//!
//! 1. **Deduplication** — a signer who approves twice is counted once; the
//!    second call is rejected with `AlreadyApproved`.
//! 2. **Removed-after-approval exclusion** — once a `RotateSigners` proposal
//!    removes a signer, approvals they gave earlier no longer authorise
//!    execution. The contract enforces this by binding each proposal to the
//!    signer set it was created under, so the whole proposal is rejected with
//!    `SignerSetChanged` and must be re-proposed to the new set.
//! 3. **Live-threshold enforcement** — `execute_proposal` reads the *current*
//!    threshold, so raising it blocks a proposal that was already executable.
//!
//! Every multisig here has a non-zero execution delay. Zero-delay threshold
//! changes are covered by `live_quorum_test.rs`, and the minimum size of a
//! rotated signer set by `signer_shrink_guard_test.rs`.
use super::*;
use soroban_sdk::testutils::{Address as _, Ledger};
use soroban_sdk::vec;

const EXECUTION_DELAY: u32 = 10;
const TTL_LEDGERS: u64 = 1_000;

// ─── Helpers ──────────────────────────────────────────────────────────────

fn setup(
    threshold: u32,
    signer_count: u32,
) -> (Env, MultisigContractClient<'static>, Vec<Address>) {
    let env = Env::default();
    env.mock_all_auths();
    let contract_id = env.register(MultisigContract, ());
    let client = MultisigContractClient::new(&env, &contract_id);

    let mut signers = Vec::new(&env);
    for _ in 0..signer_count {
        signers.push_back(Address::generate(&env));
    }
    client.initialize_with_delay(&signers, &threshold, &EXECUTION_DELAY);
    (env, client, signers)
}

fn payload_hash(env: &Env) -> Bytes {
    Bytes::from_slice(env, b"quorum-edge")
}

/// Create a proposal and approve it with each of `approvers`, the first of
/// which is also the proposer.
fn propose_and_approve(
    env: &Env,
    client: &MultisigContractClient,
    action: ProposalAction,
    approvers: &Vec<Address>,
) -> u64 {
    let proposer = approvers.get(0).unwrap();
    let id = client.create_proposal(&proposer, &action, &payload_hash(env), &TTL_LEDGERS);
    for approver in approvers.iter() {
        client.approve_proposal(&approver, &id);
    }
    id
}

fn wait_execution_delay(env: &Env) {
    let sequence = env.ledger().sequence();
    env.ledger().set_sequence_number(sequence + EXECUTION_DELAY);
}

/// Assert that `id` has passed and its timelock has elapsed, so only a quorum
/// or signer-set change can stop it from executing.
fn assert_executable_now(env: &Env, client: &MultisigContractClient, id: u64) {
    assert_eq!(client.get_proposal(&id).status, ProposalStatus::Passed);
    assert!(client.get_executable_at(&id).unwrap() <= env.ledger().sequence() as u64);
}

/// Replace the signer set through governance: create, approve, wait out the
/// execution delay, execute.
fn rotate_signers(
    env: &Env,
    client: &MultisigContractClient,
    approvers: &Vec<Address>,
    new_signers: &Vec<Address>,
) {
    let action = ProposalAction::RotateSigners(new_signers.clone());
    let id = propose_and_approve(env, client, action, approvers);
    wait_execution_delay(env);
    client.execute_proposal(&approvers.get(0).unwrap(), &id, &payload_hash(env));
    assert_eq!(client.get_signers(), *new_signers);
}

// ─── Rule 1: duplicate approvals count once ───────────────────────────────

/// A rejected duplicate leaves the signer listed once and does not help reach
/// quorum; a second distinct signer does.
#[test]
fn duplicate_approval_is_counted_once_toward_quorum() {
    let (env, client, signers) = setup(2, 3);
    let hash = payload_hash(&env);
    let a = signers.get(0).unwrap();
    let b = signers.get(1).unwrap();

    let id = propose_and_approve(
        &env,
        &client,
        ProposalAction::SetThreshold(3),
        &vec![&env, a.clone()],
    );
    assert_eq!(
        client.try_approve_proposal(&a, &id),
        Err(Ok(MultisigError::AlreadyApproved))
    );
    assert_eq!(client.get_proposal(&id).approvals, vec![&env, a.clone()]);

    wait_execution_delay(&env);
    assert_eq!(
        client.try_execute_proposal(&a, &id, &hash),
        Err(Ok(MultisigError::QuorumNotReached))
    );

    client.approve_proposal(&b, &id);
    wait_execution_delay(&env);
    client.execute_proposal(&a, &id, &hash);
    assert_eq!(client.get_threshold(), 3);
}

// ─── Rule 2: signers removed after approving no longer count ──────────────

/// A and B approve, then B is rotated out. B's approval must not carry the
/// proposal, and the remaining signers have to approve a fresh one.
#[test]
fn removed_signer_approval_no_longer_counts() {
    let (env, client, signers) = setup(2, 3);
    let hash = payload_hash(&env);
    let a = signers.get(0).unwrap();
    let b = signers.get(1).unwrap();
    let c = signers.get(2).unwrap();
    let approvers = vec![&env, a.clone(), b.clone()];

    let stale_id = propose_and_approve(&env, &client, ProposalAction::SetThreshold(1), &approvers);
    rotate_signers(&env, &client, &approvers, &vec![&env, a.clone(), c.clone()]);

    assert_executable_now(&env, &client, stale_id);
    assert_eq!(
        client.try_execute_proposal(&a, &stale_id, &hash),
        Err(Ok(MultisigError::SignerSetChanged))
    );
    assert_eq!(client.get_threshold(), 2);

    // The stale proposal cannot be topped up by a signer who is still current.
    assert_eq!(
        client.try_approve_proposal(&c, &stale_id),
        Err(Ok(MultisigError::SignerSetChanged))
    );

    // On a fresh proposal B has no vote, and A and C reach quorum.
    let fresh_id = propose_and_approve(
        &env,
        &client,
        ProposalAction::SetThreshold(1),
        &vec![&env, a.clone()],
    );
    assert_eq!(
        client.try_approve_proposal(&b, &fresh_id),
        Err(Ok(MultisigError::Unauthorized))
    );
    client.approve_proposal(&c, &fresh_id);
    wait_execution_delay(&env);
    client.execute_proposal(&c, &fresh_id, &hash);
    assert_eq!(client.get_threshold(), 1);
}

/// When every approver is rotated out, neither they nor the new signers can
/// execute on the old approvals.
#[test]
fn proposal_is_blocked_when_all_approvers_are_removed() {
    let (env, client, signers) = setup(2, 3);
    let hash = payload_hash(&env);
    let a = signers.get(0).unwrap();
    let b = signers.get(1).unwrap();
    let c = signers.get(2).unwrap();
    let approvers = vec![&env, a.clone(), b];

    let id = propose_and_approve(&env, &client, ProposalAction::SetThreshold(1), &approvers);
    let new_signers = vec![&env, c.clone(), Address::generate(&env)];
    rotate_signers(&env, &client, &approvers, &new_signers);

    assert_executable_now(&env, &client, id);
    assert_eq!(
        client.try_execute_proposal(&a, &id, &hash),
        Err(Ok(MultisigError::Unauthorized))
    );
    assert_eq!(
        client.try_execute_proposal(&c, &id, &hash),
        Err(Ok(MultisigError::SignerSetChanged))
    );
    assert_eq!(client.get_threshold(), 2);
}

// ─── Rule 3: the live threshold applies at execution ──────────────────────

/// An elapsed timelock does not lock in the old threshold: raising it from 2
/// to 3 blocks an already executable proposal until a third signer approves.
#[test]
fn raised_threshold_blocks_proposal_whose_timelock_elapsed() {
    let (env, client, signers) = setup(2, 3);
    let hash = payload_hash(&env);
    let a = signers.get(0).unwrap();
    let approvers = vec![&env, a.clone(), signers.get(1).unwrap()];

    let raise_id = propose_and_approve(&env, &client, ProposalAction::SetThreshold(3), &approvers);
    let target_id = propose_and_approve(&env, &client, ProposalAction::SetThreshold(1), &approvers);
    wait_execution_delay(&env);
    client.execute_proposal(&a, &raise_id, &hash);
    assert_eq!(client.get_threshold(), 3);

    assert_executable_now(&env, &client, target_id);
    assert_eq!(
        client.try_execute_proposal(&a, &target_id, &hash),
        Err(Ok(MultisigError::QuorumNotReached))
    );

    client.approve_proposal(&signers.get(2).unwrap(), &target_id);
    wait_execution_delay(&env);
    client.execute_proposal(&a, &target_id, &hash);
    assert_eq!(client.get_threshold(), 1);
}

// ─── Who may approve, and when ────────────────────────────────────────────

/// An address outside the signer set cannot approve.
#[test]
fn non_signer_cannot_approve() {
    let (env, client, signers) = setup(2, 2);
    let a = signers.get(0).unwrap();
    let id = propose_and_approve(
        &env,
        &client,
        ProposalAction::SetThreshold(1),
        &vec![&env, a.clone()],
    );

    assert_eq!(
        client.try_approve_proposal(&Address::generate(&env), &id),
        Err(Ok(MultisigError::Unauthorized))
    );
    assert_eq!(client.get_proposal(&id).approvals, vec![&env, a]);
}

/// A signer who has not yet approved cannot do so after execution.
#[test]
fn executed_proposal_cannot_be_approved() {
    let (env, client, signers) = setup(1, 2);
    let a = signers.get(0).unwrap();
    let id = propose_and_approve(
        &env,
        &client,
        ProposalAction::SetThreshold(2),
        &vec![&env, a.clone()],
    );
    wait_execution_delay(&env);
    client.execute_proposal(&a, &id, &payload_hash(&env));

    assert_eq!(
        client.try_approve_proposal(&signers.get(1).unwrap(), &id),
        Err(Ok(MultisigError::AlreadyExecuted))
    );
}
