use crate::*;
use ed25519_dalek::{Signer, SigningKey};
use soroban_sdk::{testutils::Address as _, Bytes, BytesN, Env, Vec};

fn setup_bridge(env: &Env) -> (BridgeClient<'_>, std::vec::Vec<SigningKey>, Vec<BytesN<32>>) {
    env.mock_all_auths();
    let contract_id = env.register(Bridge, ());
    let client = BridgeClient::new(env, &contract_id);
    let keys: std::vec::Vec<SigningKey> = (0..3u8).map(|i| {
        let mut seed = [0u8; 32];
        seed[0] = i + 1;
        SigningKey::from_bytes(&seed)
    }).collect();
    let mut validators = Vec::new(env);
    for k in &keys {
        validators.push_back(BytesN::from_array(env, &k.verifying_key().to_bytes()));
    }
    client.initialize(&validators, &Bytes::from_slice(env, b"test_inbound_bridge"));
    let admin = Address::generate(env);
    client.set_admin(&admin);
    client.set_inbound_cap(&admin, &1_000_000_i128, &86_400_u64);
    let mut sdk_keys = Vec::new(env);
    for k in &keys {
        sdk_keys.push_back(BytesN::from_array(env, &k.verifying_key().to_bytes()));
    }
    (client, keys, sdk_keys)
}

fn register_source(client: &BridgeClient, env: &Env) -> SourceDomain {
    let admin = client.get_admin().unwrap();
    let source = SourceDomain {
        chain_id: 1u32,
        network_passphrase: Bytes::from_slice(env, b"testnet"),
        contract_id: Bytes::from_slice(env, b"source_bridge_v1"),
    };
    client.register_source_domain(&admin, &source);
    source
}
        let admin = Address::generate(env);
        client.initialize(&admin, &validators, &bridge_id);

fn sign_inbound(env: &Env, client: &BridgeClient, keys: &[SigningKey], source: &SourceDomain, nonce: u64, epoch: u64, amount: i128) -> Vec<(BytesN<32>, BytesN<64>)> {
    let payload: [u8; 32] = client.inbound_message_payload(source, &nonce, &epoch, &amount).into();
    let mut proofs = Vec::new(env);
    for k in keys {
        let sig = k.sign(&payload);
        proofs.push_back((BytesN::from_array(env, &k.verifying_key().to_bytes()), BytesN::from_array(env, &sig.to_bytes())));
    }
    proofs
}

#[test]
fn test_consume_with_valid_quorum_succeeds() {
    let env = Env::default();
    let (client, keys, _) = setup_bridge(&env);
    let source = register_source(&client, &env);
    let proofs = sign_inbound(&env, &client, &keys, &source, 0, 0, 250);
    assert!(client.try_consume_inbound_message(&source, &0u64, &250i128, &0u64, &proofs).is_ok());
    assert!(client.is_message_consumed(&source, &0u64));
    assert_eq!(client.next_inbound_nonce(&source), 1u64);
    assert_eq!(client.get_inbound_window_remaining(), 999_750_i128);
}
        let admin = client.get_admin().unwrap();

#[test]
fn test_consume_without_proofs_rejected_no_state_change() {
    let env = Env::default();
    let (client, _, _) = setup_bridge(&env);
    let source = register_source(&client, &env);
    let empty: Vec<(BytesN<32>, BytesN<64>)> = Vec::new(&env);
    let res = client.try_consume_inbound_message(&source, &0u64, &250i128, &0u64, &empty);
    assert!(matches!(res, Err(Ok(BridgeError::EmptyProofs))));
    assert!(!client.is_message_consumed(&source, &0u64));
    assert_eq!(client.next_inbound_nonce(&source), 0u64);
    assert_eq!(client.get_inbound_window_remaining(), 1_000_000_i128);
}

#[test]
fn test_consume_too_many_proofs_rejected_no_state_change() {
    let env = Env::default();
    let (client, keys, _) = setup_bridge(&env);
    let source = register_source(&client, &env);
    let mut proofs = sign_inbound(&env, &client, &keys, &source, 0, 0, 250);
    let extra = SigningKey::from_bytes(&[99u8; 32]);
    let payload: [u8; 32] = client.inbound_message_payload(&source, &0u64, &0u64, &250i128).into();
    proofs.push_back((BytesN::from_array(&env, &extra.verifying_key().to_bytes()), BytesN::from_array(&env, &extra.sign(&payload).to_bytes())));
    let res = client.try_consume_inbound_message(&source, &0u64, &250i128, &0u64, &proofs);
    assert!(matches!(res, Err(Ok(BridgeError::ProofVectorTooLarge))));
    assert!(!client.is_message_consumed(&source, &0u64));
    assert_eq!(client.next_inbound_nonce(&source), 0u64);
}

#[test]
fn test_consume_duplicate_signer_rejected_no_state_change() {
    let env = Env::default();
    let (client, keys, _) = setup_bridge(&env);
    let source = register_source(&client, &env);
    let single = sign_inbound(&env, &client, &keys[..1], &source, 0, 0, 250);
    let mut proofs = Vec::new(&env);
    proofs.push_back(single.get(0).unwrap());
    proofs.push_back(single.get(0).unwrap());
    let res = client.try_consume_inbound_message(&source, &0u64, &250i128, &0u64, &proofs);
    assert!(matches!(res, Err(Ok(BridgeError::DuplicateProofSigner))));
    assert!(!client.is_message_consumed(&source, &0u64));
}

#[test]
fn test_consume_unknown_signer_rejected_no_state_change() {
    let env = Env::default();
    let (client, keys, _) = setup_bridge(&env);
    let source = register_source(&client, &env);
    let unknown = SigningKey::from_bytes(&[77u8; 32]);
    let proofs = sign_inbound(&env, &client, &[keys[0].clone(), unknown], &source, 0, 0, 250);
    let res = client.try_consume_inbound_message(&source, &0u64, &250i128, &0u64, &proofs);
    assert!(matches!(res, Err(Ok(BridgeError::SignerNotInValidatorSet))));
    assert!(!client.is_message_consumed(&source, &0u64));
}

#[test]
fn test_consume_paused_validator_ignored_and_below_quorum_rejected() {
    let env = Env::default();
    let (client, keys, sdk_keys) = setup_bridge(&env);
    let source = register_source(&client, &env);
    let guardian = SigningKey::from_bytes(&[42u8; 32]);
    client.set_guardian(&BytesN::from_array(&env, &guardian.verifying_key().to_bytes()));
    let pause_payload: [u8; 32] = client.guardian_action_payload(&0u32, &sdk_keys.get(0).unwrap(), &0u64).into();
    client.pause_validator(&sdk_keys.get(0).unwrap(), &BytesN::from_array(&env, &guardian.sign(&pause_payload).to_bytes()));
    let proofs = sign_inbound(&env, &client, &keys[..2], &source, 0, 0, 250);
    let res = client.try_consume_inbound_message(&source, &0u64, &250i128, &0u64, &proofs);
    assert!(matches!(res, Err(Ok(BridgeError::InsufficientQuorum))));
    assert!(!client.is_message_consumed(&source, &0u64));
}

#[test]
fn test_consume_below_threshold_rejected_no_state_change() {
    let env = Env::default();
    let (client, keys, _) = setup_bridge(&env);
    let source = register_source(&client, &env);
    let proofs = sign_inbound(&env, &client, &keys[..1], &source, 0, 0, 250);
    let res = client.try_consume_inbound_message(&source, &0u64, &250i128, &0u64, &proofs);
    assert!(matches!(res, Err(Ok(BridgeError::InsufficientQuorum))));
    assert!(!client.is_message_consumed(&source, &0u64));
}

#[test]
fn test_tampered_amount_rejected_no_state_change() {
    let env = Env::default();
    let (client, keys, _) = setup_bridge(&env);
    let source = register_source(&client, &env);
    let proofs = sign_inbound(&env, &client, &keys, &source, 0, 0, 250);
    assert!(client.try_consume_inbound_message(&source, &0u64, &500i128, &0u64, &proofs).is_err());
    assert!(!client.is_message_consumed(&source, &0u64));
    assert_eq!(client.get_inbound_window_remaining(), 1_000_000_i128);
}

#[test]
fn test_wrong_epoch_rejected_no_state_change() {
    let env = Env::default();
    let (client, keys, _) = setup_bridge(&env);
    let source = register_source(&client, &env);
    let proofs = sign_inbound(&env, &client, &keys, &source, 0, 1, 250);
    let res = client.try_consume_inbound_message(&source, &0u64, &250i128, &1u64, &proofs);
    assert!(matches!(res, Err(Ok(BridgeError::InvalidEpoch))));
    assert!(!client.is_message_consumed(&source, &0u64));
}

#[test]
fn test_proof_replayed_after_consume_rejected() {
    let env = Env::default();
    let (client, keys, _) = setup_bridge(&env);
    let source = register_source(&client, &env);
    let proofs = sign_inbound(&env, &client, &keys, &source, 0, 0, 250);
    client.consume_inbound_message(&source, &0u64, &250i128, &0u64, &proofs);
    let res = client.try_consume_inbound_message(&source, &0u64, &250i128, &0u64, &proofs);
    assert!(matches!(res, Err(Ok(BridgeError::MessageAlreadyConsumed))));
}
