use soroban_sdk::testutils::Address as _;
use soroban_sdk::{
    testutils::{storage::Persistent as _, Ledger},
    Bytes, BytesN, Env, Vec,
};

use crate::{Bridge, BridgeClient, BridgeDataKey, SourceDomain};
use stellar_lend_common::ttl::PERSISTENT_LIFETIME_THRESHOLD;

#[test]
fn keeper_refreshes_validators_and_consumed_message_markers() {
    let env = Env::default();
    let contract_id = env.register(Bridge, ());
    let client = BridgeClient::new(&env, &contract_id);
    let source = SourceDomain {
        chain_id: 1,
        network_passphrase: Bytes::from_slice(&env, b"network"),
        contract_id: Bytes::from_slice(&env, b"source-bridge"),
    };
    let nonce = 4_u64;
    let source_hash = Bridge::source_domain_hash(&env, &source);
    let message_id = Bridge::inbound_message_id(&env, &source_hash, nonce);
    let remaining = PERSISTENT_LIFETIME_THRESHOLD / 2;

    env.as_contract(&contract_id, || {
        env.storage()
            .persistent()
            .set(&BridgeDataKey::Validators, &Vec::<BytesN<32>>::new(&env));
        env.storage().persistent().set(
            &BridgeDataKey::ConsumedInboundMessage(message_id.clone()),
            &true,
        );
    });

    for _ in 0..5 {
        let validators_ttl = env.as_contract(&contract_id, || {
            env.storage()
                .persistent()
                .get_ttl(&BridgeDataKey::Validators)
        });
        env.ledger()
            .with_mut(|ledger| ledger.sequence_number += validators_ttl.saturating_sub(remaining));
        client.bump();
        client.bump_consumed_message(&source, &nonce);
    }

    env.as_contract(&contract_id, || {
        assert!(
            env.storage()
                .persistent()
                .get_ttl(&BridgeDataKey::Validators)
                > remaining
        );
        assert!(
            env.storage()
                .persistent()
                .get_ttl(&BridgeDataKey::ConsumedInboundMessage(message_id.clone()))
                > remaining
        );
        assert!(env
            .storage()
            .persistent()
            .get::<_, bool>(&BridgeDataKey::ConsumedInboundMessage(message_id.clone()))
            .unwrap_or(false));
    });
}

#[test]
fn consuming_inbound_message_keeps_validator_and_replay_state_alive() {
    use ed25519_dalek::{Signer, SigningKey};
    let env = Env::default();
    env.mock_all_auths();
    let contract_id = env.register(Bridge, ());
    let client = BridgeClient::new(&env, &contract_id);
    let admin = soroban_sdk::Address::generate(&env);
    let key = SigningKey::from_bytes(&[1u8; 32]);
    let mut validators = Vec::new(&env);
    validators.push_back(BytesN::from_array(&env, &key.verifying_key().to_bytes()));
    client.initialize(&validators, &Bytes::new(&env));
    client.set_admin(&admin);
    client.set_inbound_cap(&admin, &1_000_i128, &86_400_u64);
    let source = SourceDomain {
        chain_id: 2,
        network_passphrase: Bytes::from_slice(&env, b"testnet"),
        contract_id: Bytes::from_slice(&env, b"remote-bridge"),
    };
    client.register_source_domain(&admin, &source);
    let nonce = 0_u64;
    let payload: [u8; 32] = client
        .inbound_message_payload(&source, &nonce, &0_u64, &10_i128)
        .into();
    let mut proofs = Vec::new(&env);
    proofs.push_back((
        BytesN::from_array(&env, &key.verifying_key().to_bytes()),
        BytesN::from_array(&env, &key.sign(&payload).to_bytes()),
    ));
    let source_hash = Bridge::source_domain_hash(&env, &source);
    let message_id = client.consume_inbound_message(&source, &nonce, &10_i128, &0_u64, &proofs);

    env.as_contract(&contract_id, || {
        assert!(env.storage().persistent().get_ttl(&BridgeDataKey::Validators) > 0);
        assert!(
            env.storage()
                .persistent()
                .get_ttl(&BridgeDataKey::ConsumedInboundMessage(message_id.clone()))
                > 0
        );
        assert_eq!(
            message_id,
            Bridge::inbound_message_id(&env, &source_hash, nonce)
        );
    });
}
