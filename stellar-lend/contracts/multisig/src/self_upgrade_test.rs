use super::*;
use soroban_sdk::testutils::{Address as _, Ledger};
use soroban_sdk::{Address, Bytes, Env, Vec};

const TTL: u64 = 1_200_000;

fn setup(delay: u32) -> (Env, Address, Vec<Address>) {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_sequence_number(1_000);
    let contract_id = env.register(MultisigContract, ());
    let client = MultisigContractClient::new(&env, &contract_id);
    let mut signers = Vec::new(&env);
    signers.push_back(Address::generate(&env));
    signers.push_back(Address::generate(&env));
    signers.push_back(Address::generate(&env));
    client.initialize_with_delay(&signers, &2u32, &delay);
    (env, contract_id, signers)
}

fn payload(env: &Env) -> Bytes {
    Bytes::from_slice(env, b"upgrade_self_payload")
}

fn uploaded_wasm_hash(env: &Env) -> BytesN<32> {
    // Testutils accepts uploading an empty WASM; its hash keeps the native
    // test-contract dispatch active after `update_current_contract_wasm`.
    env.deployer().upload_contract_wasm(Bytes::new(env))
}

fn approve_quorum(client: &MultisigContractClient, signers: &Vec<Address>, id: u64) {
    client.approve_proposal(&signers.get(0).unwrap(), &id);
    client.approve_proposal(&signers.get(1).unwrap(), &id);
}

#[test]
fn upgrade_self_after_delay_succeeds() {
    let (env, contract_id, signers) = setup(MIN_UPGRADE_THRESHOLD_DELAY_LEDGERS);
    let client = MultisigContractClient::new(&env, &contract_id);
    let wasm_hash = uploaded_wasm_hash(&env);
    let action = ProposalAction::UpgradeSelf(wasm_hash.clone());
    let initial_version = client.version();
    assert_eq!(initial_version, 0);

    let id = client.create_proposal(&signers.get(0).unwrap(), &action, &payload(&env), &TTL);
    assert_eq!(
        client.get_action_hash(&id),
        Some(MultisigContract::action_hash(&env, &action))
    );
    assert_eq!(client.get_proposal(&id).status, ProposalStatus::Active);

    approve_quorum(&client, &signers, id);
    let passed_at = env.ledger().sequence() as u64;
    env.ledger()
        .set_sequence_number((passed_at + MIN_UPGRADE_THRESHOLD_DELAY_LEDGERS as u64) as u32);
    client.execute_proposal(&signers.get(0).unwrap(), &id, &payload(&env));

    assert_eq!(client.version(), initial_version + 1);
    assert_eq!(client.get_proposal(&id).status, ProposalStatus::Executed);
}

#[test]
fn upgrade_self_below_threshold_rejected() {
    let (env, contract_id, signers) = setup(MIN_UPGRADE_THRESHOLD_DELAY_LEDGERS);
    let client = MultisigContractClient::new(&env, &contract_id);
    let wasm_hash = uploaded_wasm_hash(&env);

    let id = client.create_proposal(
        &signers.get(0).unwrap(),
        &ProposalAction::UpgradeSelf(wasm_hash),
        &payload(&env),
        &TTL,
    );
    // Only one of two required approvals.
    client.approve_proposal(&signers.get(0).unwrap(), &id);
    env.ledger()
        .set_sequence_number(1_000 + MIN_UPGRADE_THRESHOLD_DELAY_LEDGERS);

    assert_eq!(
        client.try_execute_proposal(&signers.get(0).unwrap(), &id, &payload(&env)),
        Err(Ok(MultisigError::QuorumNotReached))
    );
    assert_eq!(client.version(), 0);
}

#[test]
fn upgrade_self_before_min_delay_rejected() {
    // Configured delay below the upgrade minimum: rejected at creation.
    let (env, contract_id, signers) = setup(MIN_UPGRADE_THRESHOLD_DELAY_LEDGERS - 1);
    let client = MultisigContractClient::new(&env, &contract_id);
    let wasm_hash = uploaded_wasm_hash(&env);
    let res = client.try_create_proposal(
        &signers.get(0).unwrap(),
        &ProposalAction::UpgradeSelf(wasm_hash),
        &payload(&env),
        &TTL,
    );
    assert_eq!(res, Err(Ok(MultisigError::InvalidDelay)));

    // Configured delay meets the minimum: execution before the delay elapses is rejected.
    let (env, contract_id, signers) = setup(MIN_UPGRADE_THRESHOLD_DELAY_LEDGERS);
    let client = MultisigContractClient::new(&env, &contract_id);
    let wasm_hash = uploaded_wasm_hash(&env);
    let id = client.create_proposal(
        &signers.get(0).unwrap(),
        &ProposalAction::UpgradeSelf(wasm_hash),
        &payload(&env),
        &TTL,
    );
    approve_quorum(&client, &signers, id);
    env.ledger()
        .set_sequence_number(1_000 + MIN_UPGRADE_THRESHOLD_DELAY_LEDGERS - 1);
    assert_eq!(
        client.try_execute_proposal(&signers.get(0).unwrap(), &id, &payload(&env)),
        Err(Ok(MultisigError::TimelockNotElapsed))
    );
    assert_eq!(client.version(), 0);
}

#[test]
fn upgrade_self_in_batch_rejected() {
    let (env, contract_id, signers) = setup(MIN_UPGRADE_THRESHOLD_DELAY_LEDGERS);
    let client = MultisigContractClient::new(&env, &contract_id);
    let wasm_hash = uploaded_wasm_hash(&env);

    let upgrade_id = client.create_proposal(
        &signers.get(0).unwrap(),
        &ProposalAction::UpgradeSelf(wasm_hash),
        &payload(&env),
        &TTL,
    );
    let other_hash = Bytes::from_slice(&env, b"set_threshold_payload");
    let other_id = client.create_proposal(
        &signers.get(0).unwrap(),
        &ProposalAction::SetThreshold(2),
        &other_hash,
        &TTL,
    );
    approve_quorum(&client, &signers, upgrade_id);
    approve_quorum(&client, &signers, other_id);
    env.ledger()
        .set_sequence_number(1_000 + MIN_UPGRADE_THRESHOLD_DELAY_LEDGERS);

    let mut ids = Vec::new(&env);
    ids.push_back(other_id);
    ids.push_back(upgrade_id);
    let mut hashes = Vec::new(&env);
    hashes.push_back(other_hash);
    hashes.push_back(payload(&env));

    assert_eq!(
        client.try_batch_execute(&signers.get(0).unwrap(), &ids, &hashes),
        Err(Ok(MultisigError::InvalidAction))
    );
    assert_eq!(client.version(), 0);
    assert_eq!(
        client.get_proposal(&upgrade_id).status,
        ProposalStatus::Passed
    );
}

#[test]
fn state_preserved_after_upgrade() {
    let (env, contract_id, signers) = setup(MIN_UPGRADE_THRESHOLD_DELAY_LEDGERS);
    let client = MultisigContractClient::new(&env, &contract_id);
    let wasm_hash = uploaded_wasm_hash(&env);

    // Pending proposal created before the upgrade, plus a partial approval.
    let pending_hash = Bytes::from_slice(&env, b"pending_payload");
    let pending_id = client.create_proposal(
        &signers.get(0).unwrap(),
        &ProposalAction::SetThreshold(3),
        &pending_hash,
        &TTL,
    );
    client.approve_proposal(&signers.get(1).unwrap(), &pending_id);

    let upgrade_id = client.create_proposal(
        &signers.get(0).unwrap(),
        &ProposalAction::UpgradeSelf(wasm_hash.clone()),
        &payload(&env),
        &TTL,
    );
    approve_quorum(&client, &signers, upgrade_id);
    env.ledger()
        .set_sequence_number(1_000 + MIN_UPGRADE_THRESHOLD_DELAY_LEDGERS);
    client.execute_proposal(&signers.get(0).unwrap(), &upgrade_id, &payload(&env));

    // Core configuration survives the upgrade.
    assert_eq!(client.version(), 1);
    assert_eq!(client.get_threshold(), 2);
    assert_eq!(client.get_signers(), signers);
    assert_eq!(
        client.get_execution_delay(),
        MIN_UPGRADE_THRESHOLD_DELAY_LEDGERS
    );

    // Pending proposal and its approval survive and remain executable.
    let pending = client.get_proposal(&pending_id);
    assert_eq!(pending.status, ProposalStatus::Active);
    assert_eq!(pending.approvals.len(), 1);
    assert_eq!(pending.payload_hash, pending_hash);
    client.approve_proposal(&signers.get(2).unwrap(), &pending_id);
    env.ledger().set_sequence_number(
        (env.ledger().sequence() as u64 + MIN_UPGRADE_THRESHOLD_DELAY_LEDGERS as u64) as u32,
    );
    client.execute_proposal(&signers.get(0).unwrap(), &pending_id, &pending_hash);
    assert_eq!(client.get_threshold(), 3);
}

#[test]
fn upgrade_self_action_hash_binds_wasm_hash() {
    let env = Env::default();
    let a = BytesN::from_array(&env, &[1u8; 32]);
    let b = BytesN::from_array(&env, &[2u8; 32]);
    assert_ne!(
        MultisigContract::action_hash(&env, &ProposalAction::UpgradeSelf(a)),
        MultisigContract::action_hash(&env, &ProposalAction::UpgradeSelf(b))
    );
}
