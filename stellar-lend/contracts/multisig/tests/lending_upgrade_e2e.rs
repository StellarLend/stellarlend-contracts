//! End-to-end integration test for a multisig-governed lending contract upgrade.
//!
//! Exercises the real cross-contract authorization path between `stellarlend-multisig`
//! and `stellarlend-lending`:
//! 1. `lending` is configured with the `multisig` contract address as its upgrade approver.
//! 2. `admin` proposes a real uploaded v2 WASM hash on `lending`.
//! 3. `multisig` signers reach quorum on an `InvokeContract` proposal calling
//!    `lending::upgrade_approve`, and execute it.
//! 4. After `lending::get_min_upgrade_delay_ledgers()` elapses, `multisig` signers reach
//!    quorum on an `InvokeContract` proposal calling `lending::upgrade_execute`, and
//!    execute the final leg with explicit `mock_auths` (no `mock_all_auths`) so real
//!    cross-contract invoker authorization from `multisig` to `lending` is exercised.

use soroban_sdk::{
    testutils::{Address as _, Ledger as _, MockAuth, MockAuthInvoke},
    Address, Bytes, BytesN, Env, IntoVal, Symbol, Val, Vec,
};
use stellarlend_lending::{
    upgrade::UpgradeProposalStatus, LendingContract, LendingContractClient, LendingError,
};
use stellarlend_multisig::{
    MultisigContract, MultisigContractClient, MultisigError, ProposalAction, ProposalStatus,
};

const START_LEDGER: u32 = 1_000;
const PROPOSAL_TTL: u64 = 1_200_000;

/// Smallest valid Soroban WASM module the host accepts: WASM header +
/// `contractenvmetav0` custom section + a trailing tag custom section so v1 and
/// v2 produce distinct real SHA-256 WASM hashes.
fn minimal_wasm(env: &Env, tag: u8) -> Bytes {
    let mut wasm = Bytes::from_slice(env, b"\0asm\x01\0\0\0");
    // Custom section: 30 bytes, 17-byte name.
    wasm.extend_from_slice(b"\0\x1e\x11contractenvmetav0");
    // XDR `ScEnvMetaEntry`: kind 0, protocol version, pre-release 0.
    wasm.extend_from_slice(&0u32.to_be_bytes());
    wasm.extend_from_slice(&env.ledger().protocol_version().to_be_bytes());
    wasm.extend_from_slice(&0u32.to_be_bytes());
    // Trailing 1-byte custom section to vary the hash.
    wasm.extend_from_slice(&[0, 2, 1, tag]);
    wasm
}

fn upload_test_wasm(env: &Env, tag: u8) -> BytesN<32> {
    env.deployer().upload_contract_wasm(minimal_wasm(env, tag))
}

struct UpgradeFixture {
    env: Env,
    multisig_id: Address,
    lending_id: Address,
    admin: Address,
    signers: Vec<Address>,
    v1_wasm_hash: BytesN<32>,
    v2_wasm_hash: BytesN<32>,
}

fn setup_fixture() -> UpgradeFixture {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_sequence_number(START_LEDGER);

    let multisig_id = env.register(MultisigContract, ());
    let multisig = MultisigContractClient::new(&env, &multisig_id);

    let s1 = Address::generate(&env);
    let s2 = Address::generate(&env);
    let s3 = Address::generate(&env);
    let mut signers = Vec::new(&env);
    signers.push_back(s1);
    signers.push_back(s2);
    signers.push_back(s3);
    multisig.initialize(&signers, &2u32);

    let lending_id = env.register(LendingContract, ());
    let lending = LendingContractClient::new(&env, &lending_id);
    let admin = Address::generate(&env);
    lending.initialize(&admin);

    let v1_wasm_hash = upload_test_wasm(&env, 1);
    let v2_wasm_hash = upload_test_wasm(&env, 2);
    assert_ne!(v1_wasm_hash, v2_wasm_hash);

    // Initialize upgrade governance and make the multisig contract the sole approver.
    lending.upgrade_init(&admin, &v1_wasm_hash, &1u32);
    lending.upgrade_add_approver(&admin, &multisig_id);
    lending.upgrade_remove_approver(&admin, &admin);

    UpgradeFixture {
        env,
        multisig_id,
        lending_id,
        admin,
        signers,
        v1_wasm_hash,
        v2_wasm_hash,
    }
}

fn invoke_lending_action(
    env: &Env,
    lending_id: &Address,
    fn_name: &str,
    multisig_id: &Address,
    lending_proposal_id: u64,
) -> ProposalAction {
    let mut args: Vec<Val> = Vec::new(env);
    args.push_back(multisig_id.clone().into_val(env));
    args.push_back(lending_proposal_id.into_val(env));
    ProposalAction::InvokeContract(lending_id.clone(), Symbol::new(env, fn_name), args)
}

fn create_and_pass_multisig_proposal(
    multisig: &MultisigContractClient,
    signers: &Vec<Address>,
    action: &ProposalAction,
    payload_hash: &Bytes,
) -> u64 {
    let s1 = signers.get(0).unwrap();
    let s2 = signers.get(1).unwrap();
    let id = multisig.create_proposal(&s1, action, payload_hash, &PROPOSAL_TTL);
    multisig.approve_proposal(&s1, &id);
    multisig.approve_proposal(&s2, &id);
    assert_eq!(multisig.get_proposal(&id).status, ProposalStatus::Passed);
    id
}

#[test]
fn multisig_governed_lending_upgrade_end_to_end() {
    let f = setup_fixture();
    let multisig = MultisigContractClient::new(&f.env, &f.multisig_id);
    let lending = LendingContractClient::new(&f.env, &f.lending_id);

    assert_eq!(lending.current_version(), 0);
    assert_eq!(lending.current_wasm_hash(), f.v1_wasm_hash);

    // 1. Admin proposes the v2 WASM upgrade on lending.
    let lending_proposal_id = lending.upgrade_propose(&f.admin, &f.v2_wasm_hash, &1u32);

    // 2. Multisig approves the lending upgrade via InvokeContract("upgrade_approve").
    let approve_action = invoke_lending_action(
        &f.env,
        &f.lending_id,
        "upgrade_approve",
        &f.multisig_id,
        lending_proposal_id,
    );
    let approve_hash = Bytes::from_slice(&f.env, b"lending_upgrade_approve_v1");
    let approve_ms_id =
        create_and_pass_multisig_proposal(&multisig, &f.signers, &approve_action, &approve_hash);

    let executor = f.signers.get(0).unwrap();
    multisig.execute_proposal(&executor, &approve_ms_id, &approve_hash);
    assert_eq!(
        lending.get_proposal_approvals(&lending_proposal_id).len(),
        1
    );

    // 3. Advance ledger past lending's minimum upgrade timelock.
    let min_delay = lending.get_min_upgrade_delay_ledgers();
    f.env
        .ledger()
        .set_sequence_number(START_LEDGER + min_delay);

    // 4. Multisig creates and passes the execution proposal.
    let exec_action = invoke_lending_action(
        &f.env,
        &f.lending_id,
        "upgrade_execute",
        &f.multisig_id,
        lending_proposal_id,
    );
    let exec_hash = Bytes::from_slice(&f.env, b"lending_upgrade_execute_v1");
    let exec_ms_id =
        create_and_pass_multisig_proposal(&multisig, &f.signers, &exec_action, &exec_hash);

    // 5. Final execution leg: explicit mock_auths only (no mock_all_auths).
    // Only the outer signer call to multisig::execute_proposal is mocked; the
    // inner lending::upgrade_execute require_auth on multisig_id is satisfied
    // by real cross-contract invoker authorization from the Soroban host.
    f.env.mock_auths(&[MockAuth {
        address: &executor,
        invoke: &MockAuthInvoke {
            contract: &f.multisig_id,
            fn_name: "execute_proposal",
            args: (executor.clone(), exec_ms_id, exec_hash.clone()).into_val(&f.env),
            sub_invokes: &[],
        },
    }]);

    multisig.execute_proposal(&executor, &exec_ms_id, &exec_hash);

    assert_eq!(
        multisig.get_proposal(&exec_ms_id).status,
        ProposalStatus::Executed
    );
    assert_eq!(lending.current_version(), 1);
    assert_eq!(lending.current_wasm_hash(), f.v2_wasm_hash);
    assert_eq!(
        lending.upgrade_status(&lending_proposal_id).status,
        UpgradeProposalStatus::Executed
    );
}

#[test]
fn below_threshold_multisig_cannot_execute_lending_upgrade() {
    let f = setup_fixture();
    let multisig = MultisigContractClient::new(&f.env, &f.multisig_id);
    let lending = LendingContractClient::new(&f.env, &f.lending_id);

    let lending_proposal_id = lending.upgrade_propose(&f.admin, &f.v2_wasm_hash, &1u32);

    // Approve on lending via multisig quorum.
    let approve_action = invoke_lending_action(
        &f.env,
        &f.lending_id,
        "upgrade_approve",
        &f.multisig_id,
        lending_proposal_id,
    );
    let approve_hash = Bytes::from_slice(&f.env, b"approve_below_threshold");
    let approve_ms_id =
        create_and_pass_multisig_proposal(&multisig, &f.signers, &approve_action, &approve_hash);
    let s1 = f.signers.get(0).unwrap();
    multisig.execute_proposal(&s1, &approve_ms_id, &approve_hash);

    // Advance past the timelock.
    let min_delay = lending.get_min_upgrade_delay_ledgers();
    f.env
        .ledger()
        .set_sequence_number(START_LEDGER + min_delay);

    // Create execution proposal with only 1 of 2 required multisig approvals.
    let exec_action = invoke_lending_action(
        &f.env,
        &f.lending_id,
        "upgrade_execute",
        &f.multisig_id,
        lending_proposal_id,
    );
    let exec_hash = Bytes::from_slice(&f.env, b"exec_below_threshold");
    let exec_ms_id = multisig.create_proposal(&s1, &exec_action, &exec_hash, &PROPOSAL_TTL);
    multisig.approve_proposal(&s1, &exec_ms_id);

    assert_eq!(
        multisig.try_execute_proposal(&s1, &exec_ms_id, &exec_hash),
        Err(Ok(MultisigError::QuorumNotReached))
    );
    assert_eq!(lending.current_version(), 0);
    assert_eq!(lending.current_wasm_hash(), f.v1_wasm_hash);
}

#[test]
fn direct_single_signer_call_to_upgrade_approve_fails() {
    let f = setup_fixture();
    let lending = LendingContractClient::new(&f.env, &f.lending_id);

    let lending_proposal_id = lending.upgrade_propose(&f.admin, &f.v2_wasm_hash, &1u32);
    let single_signer = f.signers.get(0).unwrap();

    assert_eq!(
        lending.try_upgrade_approve(&single_signer, &lending_proposal_id),
        Err(Ok(LendingError::Unauthorized))
    );
    assert!(lending
        .get_proposal_approvals(&lending_proposal_id)
        .is_empty());
}

#[test]
fn execution_before_min_upgrade_delay_ledgers_fails() {
    let f = setup_fixture();
    let multisig = MultisigContractClient::new(&f.env, &f.multisig_id);
    let lending = LendingContractClient::new(&f.env, &f.lending_id);

    let lending_proposal_id = lending.upgrade_propose(&f.admin, &f.v2_wasm_hash, &1u32);

    // Approve on lending via multisig quorum.
    let approve_action = invoke_lending_action(
        &f.env,
        &f.lending_id,
        "upgrade_approve",
        &f.multisig_id,
        lending_proposal_id,
    );
    let approve_hash = Bytes::from_slice(&f.env, b"approve_before_delay");
    let approve_ms_id =
        create_and_pass_multisig_proposal(&multisig, &f.signers, &approve_action, &approve_hash);
    let s1 = f.signers.get(0).unwrap();
    multisig.execute_proposal(&s1, &approve_ms_id, &approve_hash);

    // One ledger short of get_min_upgrade_delay_ledgers().
    let min_delay = lending.get_min_upgrade_delay_ledgers();
    f.env
        .ledger()
        .set_sequence_number(START_LEDGER + min_delay - 1);

    let exec_action = invoke_lending_action(
        &f.env,
        &f.lending_id,
        "upgrade_execute",
        &f.multisig_id,
        lending_proposal_id,
    );
    let exec_hash = Bytes::from_slice(&f.env, b"exec_before_delay");
    let exec_ms_id =
        create_and_pass_multisig_proposal(&multisig, &f.signers, &exec_action, &exec_hash);

    assert!(multisig
        .try_execute_proposal(&s1, &exec_ms_id, &exec_hash)
        .is_err());
    assert_eq!(lending.current_version(), 0);
    assert_eq!(lending.current_wasm_hash(), f.v1_wasm_hash);
}
