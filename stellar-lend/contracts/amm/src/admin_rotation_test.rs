//! Two-step admin rotation tests for the AMM contract.
//!
//! Auth is scoped per call with `mock_auths` (never `mock_all_auths`) so each
//! assertion reflects exactly who signed the invocation.

use super::{
    AdminChangedEvent, AdminProposalCancelledEvent, AdminProposedEvent, AmmContract,
    AmmContractClient, AmmPoolError, MAX_ADMIN_PROPOSAL_TTL,
};
use soroban_sdk::{
    testutils::{Address as _, Events, Ledger, MockAuth, MockAuthInvoke},
    Address, Env, IntoVal, Symbol, Val, Vec,
};

const START_TS: u64 = 1_000;
const PROPOSAL_TTL: u64 = 3_600;

struct Fixture {
    env: Env,
    contract_id: Address,
    client: AmmContractClient<'static>,
    admin: Address,
}

fn setup() -> Fixture {
    let env = Env::default();
    env.ledger().set_timestamp(START_TS);

    let contract_id = env.register(AmmContract, ());
    let client = AmmContractClient::new(&env, &contract_id);

    let admin = Address::generate(&env);
    let token_a = Address::generate(&env);
    let token_b = Address::generate(&env);

    mock_auth(
        &env,
        &admin,
        &contract_id,
        "initialize",
        (admin.clone(), token_a.clone(), token_b.clone(), 30i128).into_val(&env),
    );
    client.initialize(&admin, &token_a, &token_b, &30);

    Fixture {
        env,
        contract_id,
        client,
        admin,
    }
}

fn mock_auth(env: &Env, address: &Address, contract: &Address, fn_name: &str, args: Vec<Val>) {
    env.mock_auths(&[MockAuth {
        address,
        invoke: &MockAuthInvoke {
            contract,
            fn_name,
            args,
            sub_invokes: &[],
        },
    }]);
}

fn assert_single_event(env: &Env, contract_id: &Address, name: &str, actor: &Address, data: Val) {
    let mut topics: Vec<Val> = Vec::new(env);
    topics.push_back(Symbol::new(env, name).into_val(env));
    topics.push_back(actor.clone().into_val(env));

    let expected: Vec<(Address, Vec<Val>, Val)> =
        Vec::from_array(env, [(contract_id.clone(), topics, data)]);
    assert_eq!(env.events().all(), expected, "unexpected event payload");
}

fn propose(f: &Fixture, admin: &Address, new_admin: &Address, ttl_secs: u64) {
    mock_auth(
        &f.env,
        admin,
        &f.contract_id,
        "propose_admin",
        (admin.clone(), new_admin.clone(), ttl_secs).into_val(&f.env),
    );
    f.client.propose_admin(admin, new_admin, &ttl_secs);
}

fn mock_accept(f: &Fixture, signer: &Address) {
    mock_auth(
        &f.env,
        signer,
        &f.contract_id,
        "accept_admin",
        (signer.clone(),).into_val(&f.env),
    );
}

fn accept(f: &Fixture, signer: &Address) {
    mock_accept(f, signer);
    f.client.accept_admin(signer);
}

fn cancel(f: &Fixture, admin: &Address) {
    mock_auth(
        &f.env,
        admin,
        &f.contract_id,
        "cancel_admin_proposal",
        (admin.clone(),).into_val(&f.env),
    );
    f.client.cancel_admin_proposal(admin);
}

#[test]
fn propose_and_accept_transfers_admin() {
    let f = setup();
    let new_admin = Address::generate(&f.env);

    propose(&f, &f.admin, &new_admin, PROPOSAL_TTL);
    assert_eq!(
        f.client.get_pending_admin(),
        Some((new_admin.clone(), START_TS + PROPOSAL_TTL))
    );

    accept(&f, &new_admin);
    assert_eq!(f.client.get_admin(), Some(new_admin));
    assert_eq!(f.client.get_pending_admin(), None);
}

#[test]
fn non_admin_cannot_propose() {
    let f = setup();
    let attacker = Address::generate(&f.env);
    let candidate = Address::generate(&f.env);

    mock_auth(
        &f.env,
        &attacker,
        &f.contract_id,
        "propose_admin",
        (attacker.clone(), candidate.clone(), PROPOSAL_TTL).into_val(&f.env),
    );
    assert_eq!(
        f.client
            .try_propose_admin(&attacker, &candidate, &PROPOSAL_TTL),
        Err(Ok(AmmPoolError::UnauthorizedCaller))
    );
    assert_eq!(f.client.get_pending_admin(), None);
    assert_eq!(f.client.get_admin(), Some(f.admin));
}

#[test]
fn wrong_address_cannot_accept() {
    let f = setup();
    let new_admin = Address::generate(&f.env);
    let wrong_signer = Address::generate(&f.env);

    propose(&f, &f.admin, &new_admin, PROPOSAL_TTL);
    mock_accept(&f, &wrong_signer);

    assert_eq!(
        f.client.try_accept_admin(&wrong_signer),
        Err(Ok(AmmPoolError::UnauthorizedCaller))
    );
    assert_eq!(f.client.get_admin(), Some(f.admin));
    assert_eq!(
        f.client.get_pending_admin(),
        Some((new_admin, START_TS + PROPOSAL_TTL))
    );
}

#[test]
fn expired_proposal_cannot_be_accepted() {
    let f = setup();
    let new_admin = Address::generate(&f.env);

    propose(&f, &f.admin, &new_admin, PROPOSAL_TTL);
    f.env.ledger().set_timestamp(START_TS + PROPOSAL_TTL + 1);
    mock_accept(&f, &new_admin);

    assert_eq!(
        f.client.try_accept_admin(&new_admin),
        Err(Ok(AmmPoolError::AdminProposalExpired))
    );
    assert_eq!(f.client.get_admin(), Some(f.admin));
}

#[test]
fn cancel_clears_pending() {
    let f = setup();
    let new_admin = Address::generate(&f.env);

    propose(&f, &f.admin, &new_admin, PROPOSAL_TTL);
    cancel(&f, &f.admin);

    assert_eq!(f.client.get_pending_admin(), None);
    mock_accept(&f, &new_admin);
    assert_eq!(
        f.client.try_accept_admin(&new_admin),
        Err(Ok(AmmPoolError::NoPendingAdmin))
    );
    assert_eq!(f.client.get_admin(), Some(f.admin));
}

#[test]
fn old_admin_loses_setter_rights_after_accept() {
    let f = setup();
    let new_admin = Address::generate(&f.env);

    propose(&f, &f.admin, &new_admin, PROPOSAL_TTL);
    accept(&f, &new_admin);

    mock_auth(
        &f.env,
        &f.admin,
        &f.contract_id,
        "set_max_impact_bps",
        (f.admin.clone(), 500u32).into_val(&f.env),
    );
    assert_eq!(
        f.client.try_set_max_impact_bps(&f.admin, &500),
        Err(Ok(AmmPoolError::UnauthorizedCaller))
    );

    mock_auth(
        &f.env,
        &new_admin,
        &f.contract_id,
        "set_max_impact_bps",
        (new_admin.clone(), 500u32).into_val(&f.env),
    );
    assert_eq!(f.client.try_set_max_impact_bps(&new_admin, &500), Ok(Ok(())));
    assert_eq!(f.client.get_max_impact_bps(), 500);
}

#[test]
fn zero_ttl_is_rejected_and_long_ttl_is_capped() {
    let f = setup();
    let new_admin = Address::generate(&f.env);

    mock_auth(
        &f.env,
        &f.admin,
        &f.contract_id,
        "propose_admin",
        (f.admin.clone(), new_admin.clone(), 0u64).into_val(&f.env),
    );
    assert_eq!(
        f.client.try_propose_admin(&f.admin, &new_admin, &0),
        Err(Ok(AmmPoolError::InvalidAdminProposal))
    );
    assert_eq!(f.client.get_pending_admin(), None);

    propose(&f, &f.admin, &new_admin, u64::MAX);
    assert_eq!(
        f.client.get_pending_admin(),
        Some((new_admin, START_TS + MAX_ADMIN_PROPOSAL_TTL))
    );
}

#[test]
fn re_propose_overwrites_previous_proposal() {
    let f = setup();
    let first = Address::generate(&f.env);
    let second = Address::generate(&f.env);

    propose(&f, &f.admin, &first, PROPOSAL_TTL);
    propose(&f, &f.admin, &second, PROPOSAL_TTL);

    assert_eq!(
        f.client.get_pending_admin(),
        Some((second.clone(), START_TS + PROPOSAL_TTL))
    );

    mock_accept(&f, &first);
    assert_eq!(
        f.client.try_accept_admin(&first),
        Err(Ok(AmmPoolError::UnauthorizedCaller))
    );

    accept(&f, &second);
    assert_eq!(f.client.get_admin(), Some(second));
    assert_eq!(f.client.get_pending_admin(), None);
}

#[test]
fn propose_to_self_is_rejected() {
    let f = setup();

    mock_auth(
        &f.env,
        &f.admin,
        &f.contract_id,
        "propose_admin",
        (f.admin.clone(), f.admin.clone(), PROPOSAL_TTL).into_val(&f.env),
    );
    assert_eq!(
        f.client
            .try_propose_admin(&f.admin, &f.admin, &PROPOSAL_TTL),
        Err(Ok(AmmPoolError::InvalidAdminProposal))
    );
    assert_eq!(f.client.get_pending_admin(), None);
}

#[test]
fn events_emitted_for_propose_accept_and_cancel() {
    let f = setup();
    let first = Address::generate(&f.env);
    let second = Address::generate(&f.env);

    propose(&f, &f.admin, &first, PROPOSAL_TTL);
    assert_single_event(
        &f.env,
        &f.contract_id,
        "admin_proposed",
        &f.admin,
        AdminProposedEvent {
            current_admin: f.admin.clone(),
            pending_admin: first.clone(),
            expires_at: START_TS + PROPOSAL_TTL,
        }
        .into_val(&f.env),
    );

    cancel(&f, &f.admin);
    assert_single_event(
        &f.env,
        &f.contract_id,
        "admin_proposal_cancelled",
        &f.admin,
        AdminProposalCancelledEvent {
            admin: f.admin.clone(),
            pending_admin: first,
        }
        .into_val(&f.env),
    );

    propose(&f, &f.admin, &second, PROPOSAL_TTL);
    accept(&f, &second);
    assert_single_event(
        &f.env,
        &f.contract_id,
        "admin_changed",
        &f.admin,
        AdminChangedEvent {
            old_admin: f.admin.clone(),
            new_admin: second,
        }
        .into_val(&f.env),
    );
}
