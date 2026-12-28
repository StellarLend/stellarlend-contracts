//! Shared test utilities for bridge contract tests.

use crate::{Bridge, BridgeClient, SourceDomain};
use ed25519_dalek::{Signer, SigningKey};
use soroban_sdk::{testutils::Address as _, Address, Bytes, BytesN, Env, Vec};

/// Return 3 deterministic Ed25519 signing keys for validator tests (no `rand` needed).
pub fn validator_keys() -> [SigningKey; 3] {
    [
        SigningKey::from_bytes(&seed_byte(1)),
        SigningKey::from_bytes(&seed_byte(2)),
        SigningKey::from_bytes(&seed_byte(3)),
    ]
}

fn seed_byte(b: u8) -> [u8; 32] {
    let mut seed = [0u8; 32];
    seed[0] = b;
    seed
}

/// Convert a slice of Ed25519 signing keys into a Soroban `Vec` of 32-byte public keys.
pub fn validator_pubkeys(env: &Env, keys: &[SigningKey]) -> Vec<BytesN<32>> {
    let mut out = Vec::new(env);
    for k in keys {
        out.push_back(BytesN::from_array(env, &k.verifying_key().to_bytes()));
    }
    out
}

/// Deploy and initialize a `Bridge` contract with a single validator and an
/// authenticated admin address (without configuring caps).
pub fn setup_with_admin(env: &Env) -> (Address, BridgeClient<'static>, Address) {
    let bridge_id = env.register(Bridge, ());
    let client = BridgeClient::new(env, &bridge_id);

    let admin = Address::generate(env);
    let validators = soroban_sdk::vec![env, BytesN::from_array(env, &[1u8; 32])];
    let bridge_id_bytes = Bytes::from_slice(env, b"test_bridge");

    client.initialize(&admin, &validators, &bridge_id_bytes);

    (bridge_id, client, admin)
}

/// Deploy and initialize a `Bridge` contract with 3 deterministic Ed25519
/// validators and an authenticated admin address (without configuring caps).
pub fn setup_with_validators(
    env: &Env,
    bridge_tag: &[u8],
) -> (
    Address,
    BridgeClient<'static>,
    Address,
    [SigningKey; 3],
    Vec<BytesN<32>>,
) {
    let bridge_id = env.register(Bridge, ());
    let client = BridgeClient::new(env, &bridge_id);

    let keys = validator_keys();
    let validators = validator_pubkeys(env, &keys);
    let admin = Address::generate(env);
    let bridge_id_bytes = Bytes::from_slice(env, bridge_tag);

    client.initialize(&admin, &validators, &bridge_id_bytes);

    (bridge_id, client, admin, keys, validators)
}

/// Deploy and initialize a `Bridge` contract with a single validator,
/// an admin address, and a default outbound cap of 1000 units per 86400s.
pub fn setup_bridge(env: &Env) -> (Address, BridgeClient<'static>, Address) {
    let (bridge_id, client, admin) = setup_with_admin(env);

    // Configure outbound cap: 1000 units per 86400 seconds
    client.set_outbound_cap(&admin, &1000i128, &86400u64);

    (bridge_id, client, admin)
}

/// Deploy and initialize a `Bridge` contract and position its epoch at `target`
/// via the test-only [`Bridge::set_epoch_for_test`] helper inside `as_contract`.
pub fn bridge_at_epoch(env: &Env, target: u64) -> (Address, BridgeClient<'static>, Address) {
    let (contract_id, client, admin) = setup_with_admin(env);
    if target > 0 {
        env.as_contract(&contract_id, || {
            Bridge::set_epoch_for_test(env.clone(), target);
        });
    }
    assert_eq!(client.get_epoch(), target, "bridge epoch must match target");
    (contract_id, client, admin)
}

/// Build the default `SourceDomain` used across bridge tests.
pub fn default_source(env: &Env) -> SourceDomain {
    SourceDomain {
        chain_id: 1,
        network_passphrase: Bytes::from_slice(env, b"testnet"),
        contract_id: Bytes::from_slice(env, b"bridge_contract_v1"),
    }
}

/// Sign an inbound message payload with the provided validator signing keys.
pub fn sign_inbound(
    env: &Env,
    client: &BridgeClient,
    keys: &[SigningKey],
    source: &SourceDomain,
    nonce: u64,
    epoch: u64,
    amount: i128,
) -> Vec<(BytesN<32>, BytesN<64>)> {
    let payload: [u8; 32] = client
        .inbound_message_payload(source, &nonce, &epoch, &amount)
        .into();
    let mut proofs = Vec::new(env);
    for k in keys {
        let sig = k.sign(&payload);
        proofs.push_back((
            BytesN::from_array(env, &k.verifying_key().to_bytes()),
            BytesN::from_array(env, &sig.to_bytes()),
        ));
    }
    proofs
}

/// Register a fresh Stellar Asset Contract token for testing.
pub fn register_token(env: &Env) -> Address {
    let token_admin = Address::generate(env);
    env.register_stellar_asset_contract_v2(token_admin)
        .address()
}
