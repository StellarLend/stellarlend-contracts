use proptest::prelude::*;
use soroban_sdk::{
    testutils::{Address as _, Ledger},
    token, Address, Env,
};

use crate::{VestingContract, VestingContractClient, VestingError};

const PRINCIPAL: i128 = 1_000;
const DURATION: u64 = 10_000;

fn setup() -> (Env, Address, Address, Address, Address, Address) {
    let env = Env::default();
    env.mock_all_auths();
    let admin = Address::generate(&env);
    let treasury = Address::generate(&env);
    let grantee = Address::generate(&env);
    let token_admin = Address::generate(&env);
    let token_address = env.register_stellar_asset_contract(token_admin);
    token::StellarAssetClient::new(&env, &token_address).mint(&admin, &1_000_000);
    let contract_id = env.register(VestingContract, ());
    VestingContractClient::new(&env, &contract_id).initialize(
        &admin,
        &treasury,
        &token_address,
    );
    (env, contract_id, admin, treasury, grantee, token_address)
}

fn add_grant(
    env: &Env,
    client: &VestingContractClient,
    admin: &Address,
    grantee: &Address,
    amount: i128,
    start: u64,
    duration: u64,
) {
    client.add_grant(admin, grantee, &amount, &start, &0, &duration);
}

fn advance(env: &Env, seconds: u64) {
    env.ledger().with_mut(|ledger| {
        ledger.timestamp = ledger.timestamp.saturating_add(seconds);
    });
}

#[test]
fn claim_grant_and_revoke_grant_settle_only_the_selected_index() {
    let (env, contract_id, admin, treasury, grantee, token_address) = setup();
    let client = VestingContractClient::new(&env, &contract_id);
    let token = token::TokenClient::new(&env, &token_address);
    let start = env.ledger().timestamp();
    add_grant(&env, &client, &admin, &grantee, 1_000, start, 1_000);
    add_grant(&env, &client, &admin, &grantee, 2_000, start, 2_000);

    advance(&env, 500);
    assert_eq!(client.revoke_grant(&admin, &grantee, &1), 1_500);
    assert_eq!(client.total_locked(), 1_500);
    assert_eq!(token.balance(&treasury), 1_500);

    assert_eq!(client.claim_grant(&grantee, &0), 500);
    assert_eq!(client.total_locked(), 1_000);
    assert_eq!(token.balance(&grantee), 500);

    // Whole-grantee claim includes the vested-but-unclaimed part of the revoked grant.
    assert_eq!(client.claim(&grantee), 500);
    assert_eq!(client.total_locked(), 500);
    assert_eq!(token.balance(&grantee), 1_000);
    assert_eq!(token.balance(&contract_id), 500);
}

#[test]
fn indexed_calls_reject_missing_and_already_revoked_grants() {
    let (env, contract_id, admin, _treasury, grantee, _token_address) = setup();
    let client = VestingContractClient::new(&env, &contract_id);
    let start = env.ledger().timestamp();
    add_grant(&env, &client, &admin, &grantee, PRINCIPAL, start, DURATION);

    assert_eq!(
        client.try_claim_grant(&grantee, &1),
        Err(Ok(VestingError::GrantNotFound))
    );
    assert_eq!(
        client.try_revoke_grant(&admin, &grantee, &1),
        Err(Ok(VestingError::GrantNotFound))
    );
    assert_eq!(client.revoke_grant(&admin, &grantee, &0), PRINCIPAL);
    assert_eq!(
        client.try_revoke_grant(&admin, &grantee, &0),
        Err(Ok(VestingError::AlreadyRevoked))
    );
}

#[test]
fn indexed_claims_use_each_grants_pause_snapshot() {
    let (env, contract_id, admin, _treasury, grantee, _token_address) = setup();
    let client = VestingContractClient::new(&env, &contract_id);
    let first_start = env.ledger().timestamp();
    add_grant(
        &env,
        &client,
        &admin,
        &grantee,
        PRINCIPAL,
        first_start,
        1_000,
    );

    advance(&env, 100);
    client.pause(&admin);
    advance(&env, 1_000);
    client.resume(&admin);

    let second_start = env.ledger().timestamp();
    add_grant(
        &env,
        &client,
        &admin,
        &grantee,
        PRINCIPAL,
        second_start,
        1_000,
    );
    advance(&env, 100);

    assert_eq!(client.claim_grant(&grantee, &0), 200);
    assert_eq!(client.claim_grant(&grantee, &1), 100);
}

#[test]
fn indexed_claim_requires_grantee_auth_and_revoke_requires_stored_admin() {
    let (env, contract_id, admin, _treasury, grantee, _token_address) = setup();
    let client = VestingContractClient::new(&env, &contract_id);
    let start = env.ledger().timestamp();
    add_grant(&env, &client, &admin, &grantee, PRINCIPAL, start, DURATION);

    env.mock_auths(&[]);
    assert!(client.try_claim_grant(&grantee, &0).is_err());

    let attacker = Address::generate(&env);
    env.mock_all_auths();
    assert_eq!(
        client.try_revoke_grant(&attacker, &grantee, &0),
        Err(Ok(VestingError::Unauthorized))
    );
}

proptest! {
    #[test]
    fn mixed_indexed_and_aggregate_operations_keep_vault_solvent(
        operations in prop::collection::vec((0u8..6, 1u64..2_000), 1..25)
    ) {
        let (env, contract_id, admin, _treasury, grantee, _token_address) = setup();
        let client = VestingContractClient::new(&env, &contract_id);
        add_grant(
            &env,
            &client,
            &admin,
            &grantee,
            PRINCIPAL,
            env.ledger().timestamp(),
            DURATION,
        );

        for (operation, value) in operations {
            match operation {
                0 => add_grant(
                    &env,
                    &client,
                    &admin,
                    &grantee,
                    PRINCIPAL,
                    env.ledger().timestamp(),
                    DURATION,
                ),
                1 => advance(&env, value),
                2 => {
                    let count = client.get_grants(&grantee).len();
                    let index = value as u32 % (count + 1);
                    let _ = client.try_claim_grant(&grantee, &index);
                }
                3 => {
                    let _ = client.try_claim(&grantee);
                }
                4 => {
                    let count = client.get_grants(&grantee).len();
                    let index = value as u32 % (count + 1);
                    let _ = client.try_revoke_grant(&admin, &grantee, &index);
                }
                _ => {
                    let _ = client.try_revoke(&admin, &grantee);
                }
            }

            let (vault_balance, locked) = client.get_vault_health();
            prop_assert!(vault_balance >= locked);
            prop_assert_eq!(locked, client.total_locked());
        }
    }
}
