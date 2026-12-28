//! Tests for versioned bridge `#[contractevent]` structs.
//!
//! Asserts emitted events via `Event::to_xdr` comparison so contract ID,
//! topic tuples, payload map keys, field values, and `schema_version` are all
//! verified byte-for-byte.

use crate::test_util::{register_token, setup_bridge};
use crate::{
    Bridge, BridgeClient, GuardianSetEvent, InboundMessageConsumedEvent, OutboundMessageEvent,
    OutboundSentEvent, SourceDomain, ValidatorPausedEvent, ValidatorUnpausedEvent,
    BRIDGE_EVENT_SCHEMA_VERSION,
};
use ed25519_dalek::{Signer, SigningKey};
use soroban_sdk::testutils::{Address as _, Events as _};
use soroban_sdk::token::StellarAssetClient;
use soroban_sdk::{Address, Bytes, BytesN, Env, Event, Vec};

fn setup_with_real_validators(
    env: &Env,
) -> (
    Address,
    BridgeClient<'static>,
    Address,
    [SigningKey; 3],
    Vec<BytesN<32>>,
) {
    let bridge_id = env.register(Bridge, ());
    let client = BridgeClient::new(env, &bridge_id);
    let admin = Address::generate(env);

    let keys = [
        SigningKey::from_bytes(&[1u8; 32]),
        SigningKey::from_bytes(&[2u8; 32]),
        SigningKey::from_bytes(&[3u8; 32]),
    ];
    let mut validators = Vec::new(env);
    for key in &keys {
        validators.push_back(BytesN::from_array(env, &key.verifying_key().to_bytes()));
    }

    client.initialize(&admin, &validators, &Bytes::from_slice(env, b"test_bridge"));
    (bridge_id, client, admin, keys, validators)
}

fn sign_bytes(env: &Env, key: &SigningKey, payload: &BytesN<32>) -> BytesN<64> {
    let msg: [u8; 32] = payload.into();
    let sig = key.sign(&msg);
    BytesN::from_array(env, &sig.to_bytes())
}

#[test]
fn nonce_allocation_event() {
    let env = Env::default();
    env.mock_all_auths();
    let (bridge_id, client, _admin) = setup_bridge(&env);

    let dest = 7_u32;
    let first = client.next_outbound_nonce(&dest);
    assert_eq!(first, 0);

    let expected_first = OutboundMessageEvent {
        schema_version: BRIDGE_EVENT_SCHEMA_VERSION,
        dest,
        nonce: 0,
    }
    .to_xdr(&env, &bridge_id);
    assert_eq!(env.events().all(), [expected_first]);

    let second = client.next_outbound_nonce(&dest);
    assert_eq!(second, 1);

    let expected_second = OutboundMessageEvent {
        schema_version: BRIDGE_EVENT_SCHEMA_VERSION,
        dest,
        nonce: 1,
    }
    .to_xdr(&env, &bridge_id);
    assert_eq!(env.events().all(), [expected_second]);
}

#[test]
fn send_emits_outbound_sent_event() {
    let env = Env::default();
    env.mock_all_auths();
    let (bridge_id, client, admin) = setup_bridge(&env);

    let token = register_token(&env);
    client.set_allowed_token(&admin, &token, &true);

    let sender = Address::generate(&env);
    StellarAssetClient::new(&env, &token).mint(&sender, &5_000_i128);

    let dest_chain = 42_u32;
    let recipient = Bytes::from_slice(&env, b"recipient_address_on_chain_42");
    let amount = 100_i128;

    let (nonce, message_hash) = client.send(&sender, &dest_chain, &recipient, &token, &amount);

    let expected = OutboundSentEvent {
        schema_version: BRIDGE_EVENT_SCHEMA_VERSION,
        dest_chain,
        nonce,
        sender,
        recipient,
        token,
        amount,
        message_hash,
    }
    .to_xdr(&env, &bridge_id);

    let bridge_events = env.events().all().filter_by_contract(&bridge_id);
    assert_eq!(bridge_events, [expected]);
}

#[test]
fn consume_emits_inbound_consumed_event() {
    let env = Env::default();
    env.mock_all_auths();
    let (bridge_id, client, admin, keys, _validators) = setup_with_real_validators(&env);

    client.set_inbound_cap(&admin, &1_000_i128, &86_400_u64);
    let source = SourceDomain {
        chain_id: 2,
        network_passphrase: Bytes::from_slice(&env, b"testnet"),
        contract_id: Bytes::from_slice(&env, b"remote-bridge"),
    };
    client.register_source_domain(&admin, &source);

    let nonce = 0_u64;
    let amount = 250_i128;
    let epoch = 0_u64;
    let payload = client.inbound_message_payload(&source, &nonce, &epoch, &amount);

    let mut proofs = Vec::new(&env);
    for key in &keys {
        proofs.push_back((
            BytesN::from_array(&env, &key.verifying_key().to_bytes()),
            sign_bytes(&env, key, &payload),
        ));
    }

    let message_id = client.consume_inbound_message(&source, &nonce, &amount, &epoch, &proofs);

    let expected = InboundMessageConsumedEvent {
        schema_version: BRIDGE_EVENT_SCHEMA_VERSION,
        message_id,
        nonce,
        source,
    }
    .to_xdr(&env, &bridge_id);

    assert_eq!(env.events().all(), [expected]);
}

#[test]
fn pause_and_unpause_emit_events() {
    let env = Env::default();
    env.mock_all_auths();
    let (bridge_id, client, admin, _keys, validators) = setup_with_real_validators(&env);

    let guardian_key = SigningKey::from_bytes(&[9u8; 32]);
    let guardian_pk = BytesN::from_array(&env, &guardian_key.verifying_key().to_bytes());
    client.set_guardian(&admin, &guardian_pk);

    let validator = validators.get(0).unwrap();
    let expires_at = u64::MAX;

    let pause_payload = client.guardian_action_payload(&1_u32, &validator, &expires_at);
    let pause_sig = sign_bytes(&env, &guardian_key, &pause_payload);
    client.pause_validator(&validator, &pause_sig, &expires_at);

    let expected_pause = ValidatorPausedEvent {
        schema_version: BRIDGE_EVENT_SCHEMA_VERSION,
        validator: validator.clone(),
        nonce: 0,
    }
    .to_xdr(&env, &bridge_id);
    assert_eq!(env.events().all(), [expected_pause]);

    let unpause_payload = client.guardian_action_payload(&2_u32, &validator, &expires_at);
    let unpause_sig = sign_bytes(&env, &guardian_key, &unpause_payload);
    client.unpause_validator(&validator, &unpause_sig, &expires_at);

    let expected_unpause = ValidatorUnpausedEvent {
        schema_version: BRIDGE_EVENT_SCHEMA_VERSION,
        validator,
        nonce: 1,
    }
    .to_xdr(&env, &bridge_id);
    assert_eq!(env.events().all(), [expected_unpause]);
}

#[test]
fn set_guardian_emits_event() {
    let env = Env::default();
    env.mock_all_auths();
    let (bridge_id, client, admin, _keys, _validators) = setup_with_real_validators(&env);

    let guardian_pk = BytesN::from_array(&env, &[9u8; 32]);
    client.set_guardian(&admin, &guardian_pk);

    let expected = GuardianSetEvent {
        schema_version: BRIDGE_EVENT_SCHEMA_VERSION,
        guardian: guardian_pk,
    }
    .to_xdr(&env, &bridge_id);
    assert_eq!(env.events().all(), [expected]);
}
