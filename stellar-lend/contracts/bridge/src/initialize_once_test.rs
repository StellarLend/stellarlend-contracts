//! Tests for atomic one-shot bridge initialization (`initialize(admin, validators, bridge_id)`).
//!
//! Note on `no_public_set_admin_entrypoint`: `set_admin` has been removed from `Bridge`
//! (compile-time guarantee via its absence from `BridgeClient`). Admin is bound atomically
//! during `initialize` with `admin.require_auth()`, closing the deployment-to-`set_admin`
//! front-run window. `BridgeError::AdminAlreadySet` remains reserved.

#[cfg(test)]
use super::*;
use soroban_sdk::{
    testutils::{Address as _, MockAuth, MockAuthInvoke},
    Address, Bytes, BytesN, Env, IntoVal, Vec,
};

#[test]
fn initialize_requires_admin_auth() {
    let env = Env::default();
    let contract_id = env.register(Bridge, ());
    let client = BridgeClient::new(&env, &contract_id);

    let admin = Address::generate(&env);
    let mut validators = Vec::new(&env);
    validators.push_back(BytesN::from_array(&env, &[1u8; 32]));
    let bridge_id = Bytes::from_slice(&env, b"test_bridge");

    // Calling initialize without admin's authorization must fail and leave state unset.
    let unauth = client.try_initialize(&admin, &validators, &bridge_id);
    assert!(
        unauth.is_err(),
        "initialize without admin auth must be rejected"
    );
    assert_eq!(client.get_admin(), None);

    // Calling initialize with scoped authorization from a different address must also fail.
    let attacker = Address::generate(&env);
    let wrong_auth = client
        .mock_auths(&[MockAuth {
            address: &attacker,
            invoke: &MockAuthInvoke {
                contract: &contract_id,
                fn_name: "initialize",
                args: (&admin, &validators, &bridge_id).into_val(&env),
                sub_invokes: &[],
            },
        }])
        .try_initialize(&admin, &validators, &bridge_id);
    assert!(
        wrong_auth.is_err(),
        "initialize with non-admin auth must be rejected"
    );
    assert_eq!(client.get_admin(), None);

    // Calling initialize with scoped authorization from the admin succeeds.
    client
        .mock_auths(&[MockAuth {
            address: &admin,
            invoke: &MockAuthInvoke {
                contract: &contract_id,
                fn_name: "initialize",
                args: (&admin, &validators, &bridge_id).into_val(&env),
                sub_invokes: &[],
            },
        }])
        .initialize(&admin, &validators, &bridge_id);

    assert_eq!(client.get_admin(), Some(admin));
    assert_eq!(client.active_validator_count(), 1);
}

#[test]
fn initialize_sets_admin() {
    let env = Env::default();
    env.mock_all_auths();
    let (_contract_id, client, admin) = crate::test_util::setup_with_admin(&env);

    assert_eq!(client.get_admin(), Some(admin.clone()));

    // Admin can immediately perform privileged operations without any separate setup call.
    let source = SourceDomain {
        chain_id: 1,
        network_passphrase: Bytes::from_slice(&env, b"testnet"),
        contract_id: Bytes::from_slice(&env, b"remote_bridge"),
    };
    client.register_source_domain(&admin, &source);
    assert!(client.is_source_registered(&source));
}

#[test]
fn second_initialize_rejected() {
    let env = Env::default();
    env.mock_all_auths();
    let contract_id = env.register(Bridge, ());
    let client = BridgeClient::new(&env, &contract_id);

    let admin = Address::generate(&env);
    let mut validators = Vec::new(&env);
    validators.push_back(BytesN::from_array(&env, &[1u8; 32]));
    let bridge_id = Bytes::from_slice(&env, b"test_bridge");

    client.initialize(&admin, &validators, &bridge_id);

    // Second call with same or different parameters (e.g., front-run / takeover attempt)
    // must return AlreadyInitialized and preserve the original admin.
    let attacker = Address::generate(&env);
    let res = client.try_initialize(&attacker, &validators, &bridge_id);
    assert_eq!(res, Err(Ok(BridgeError::AlreadyInitialized)));
    assert_eq!(client.get_admin(), Some(admin));
}

#[test]
fn test_state_unchanged_after_rejected_reinit() {
    let env = Env::default();
    env.mock_all_auths();
    let contract_id = env.register(Bridge, ());
    let client = BridgeClient::new(&env, &contract_id);

    let admin = Address::generate(&env);
    let mut initial_validators = Vec::new(&env);
    initial_validators.push_back(BytesN::from_array(&env, &[1u8; 32]));
    initial_validators.push_back(BytesN::from_array(&env, &[2u8; 32]));
    let initial_bridge_id = Bytes::from_slice(&env, b"test_bridge");

    client.initialize(&admin, &initial_validators, &initial_bridge_id);
    assert_eq!(client.get_admin(), Some(admin.clone()));
    assert_eq!(client.get_epoch(), 0);
    assert_eq!(client.active_validator_count(), 2);

    // Attempt re-initialization with a different admin, validator set, and bridge ID
    let rogue_admin = Address::generate(&env);
    let mut rogue_validators = Vec::new(&env);
    rogue_validators.push_back(BytesN::from_array(&env, &[9u8; 32]));
    let rogue_bridge_id = Bytes::from_slice(&env, b"rogue_bridge");

    let res = client.try_initialize(&rogue_admin, &rogue_validators, &rogue_bridge_id);
    assert_eq!(res, Err(Ok(BridgeError::AlreadyInitialized)));

    // Verify admin, epoch, and validator count are unchanged
    assert_eq!(client.get_admin(), Some(admin));
    assert_eq!(client.get_epoch(), 0);
    assert_eq!(client.active_validator_count(), 2);
}

#[test]
fn test_initialize_empty_validator_set_rejected() {
    let env = Env::default();
    env.mock_all_auths();
    let contract_id = env.register(Bridge, ());
    let client = BridgeClient::new(&env, &contract_id);

    let admin = Address::generate(&env);
    let empty_validators = Vec::new(&env);
    let bridge_id = Bytes::from_slice(&env, b"test_bridge");

    let res = client.try_initialize(&admin, &empty_validators, &bridge_id);
    assert_eq!(res, Err(Ok(BridgeError::ValidatorSetTooSmall)));
    assert_eq!(client.get_admin(), None);
}
