#[cfg(test)]
use super::*;
use ed25519_dalek::{Signer, SigningKey};
use soroban_sdk::{testutils::Address as _, Address, Bytes, BytesN, Env, Vec};

#[test]
fn domain_separation_test_compile_smoke() {}

#[test]
fn inbound_payload_commits_to_amount_and_bridge_id() {
    let env = Env::default();
    env.mock_all_auths();
    let keys: std::vec::Vec<SigningKey> = (0..3u8)
        .map(|i| {
            let mut s = [0u8; 32];
            s[0] = i + 1;
            SigningKey::from_bytes(&s)
        })
        .collect();
    let mut vals = Vec::new(&env);
    for k in &keys {
        vals.push_back(BytesN::from_array(&env, &k.verifying_key().to_bytes()));
    }
    let admin = Address::generate(&env);
    let src = SourceDomain {
        chain_id: 1,
        network_passphrase: Bytes::from_slice(&env, b"testnet"),
        contract_id: Bytes::from_slice(&env, b"source_bridge_v1"),
    };

    let ca = BridgeClient::new(&env, &env.register(Bridge, ()));
    ca.initialize(&vals, &Bytes::from_slice(&env, b"bridge-A"));
    ca.set_admin(&admin);
    ca.set_inbound_cap(&admin, &1_000_000_i128, &86_400_u64);
    ca.register_source_domain(&admin, &src);

    let cb = BridgeClient::new(&env, &env.register(Bridge, ()));
    cb.initialize(&vals, &Bytes::from_slice(&env, b"bridge-B"));
    cb.set_admin(&admin);
    cb.set_inbound_cap(&admin, &1_000_000_i128, &86_400_u64);
    cb.register_source_domain(&admin, &src);

    let p100 = ca.inbound_message_payload(&src, &0u64, &0u64, &100i128);
    let p200 = ca.inbound_message_payload(&src, &0u64, &0u64, &200i128);
    let pb = cb.inbound_message_payload(&src, &0u64, &0u64, &100i128);
    assert_ne!(p100, p200);
    assert_ne!(p100, pb);

    let raw: [u8; 32] = p100.into();
    let mut proofs = Vec::new(&env);
    for k in &keys {
        proofs.push_back((
            BytesN::from_array(&env, &k.verifying_key().to_bytes()),
            BytesN::from_array(&env, &k.sign(&raw).to_bytes()),
        ));
    }
    assert!(cb
        .try_consume_inbound_message(&src, &0u64, &100i128, &0u64, &proofs)
        .is_err());
    assert!(!cb.is_message_consumed(&src, &0u64));
}
