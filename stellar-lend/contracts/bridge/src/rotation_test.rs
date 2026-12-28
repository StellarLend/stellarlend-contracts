/// Focused tests for bridge validator-set rotation rules documented in
/// `ROTATION_PROTOCOL.md`.
///
/// Coverage matrix (one test per documented rule):
///
/// | Rule | Test |
/// |---|---|
/// | Successful rotation increments epoch by one | `rotation_increments_epoch` |
/// | Equal or lower epoch rejected | `equal_epoch_rejected`, `lower_epoch_rejected` |
/// | Below MIN_VALIDATORS rejected | `below_min_validators_rejected` |
/// | Duplicate key in proposed set rejected | `duplicate_key_rejected` |
/// | Churn above `set_max_churn` rejected | `churn_above_limit_rejected` |
/// | `max_churn = 0` means unlimited | `max_churn_zero_means_unlimited` |
/// | Quorum proof from old set required | `outsider_proof_rejected`, `insufficient_quorum_rejected` |
extern crate std;

#[cfg(test)]
use super::*;

use ed25519_dalek::Signer;
use soroban_sdk::testutils::Address as _;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/// Build a signing key from a fixed one-byte seed.
///
/// Uses the same `SigningKey::from_bytes` pattern required by the issue.
/// Seed bytes not listed below are `0x00`.
fn signing_key(seed_byte: u8) -> ed25519_dalek::SigningKey {
    let mut seed = [0u8; 32];
    seed[0] = seed_byte;
    ed25519_dalek::SigningKey::from_bytes(&seed)
}

/// Return the 32-byte verifying key as a Soroban `BytesN<32>`.
fn vk(env: &Env, key: &ed25519_dalek::SigningKey) -> BytesN<32> {
    BytesN::from_array(env, &key.verifying_key().to_bytes())
}

/// Build and initialize a bridge with `n` validators (seeds 1..=n) and return
/// the bridge admin, client, and signing keys. All auths are mocked.
///
/// The bridge ID is `b"rotation_test_bridge"`.
fn setup_bridge_n(
    env: &Env,
    n: u8,
) -> (soroban_sdk::Address, BridgeClient<'static>, std::vec::Vec<ed25519_dalek::SigningKey>)
{
    env.mock_all_auths();
    let admin = soroban_sdk::Address::generate(env);
    let keys: std::vec::Vec<ed25519_dalek::SigningKey> =
        (1..=n).map(signing_key).collect();

    let mut validators = Vec::new(env);
    for k in &keys {
        validators.push_back(vk(env, k));
    }

    let contract_id = env.register(Bridge, ());
    let client = BridgeClient::new(env, &contract_id);
    let bridge_id = Bytes::from_slice(env, b"rotation_test_bridge");
    client.initialize(&admin, &validators, &bridge_id);

    (admin, client, keys)
}

/// Sign a quorum-proof payload with every key in `signers` and return the
/// proof vector.
fn build_proofs(
    env: &Env,
    client: &BridgeClient,
    signers: &[ed25519_dalek::SigningKey],
    new_validators: &Vec<BytesN<32>>,
    epoch: u64,
) -> Vec<(BytesN<32>, BytesN<64>)> {
    let payload_hash = client.quorum_proof_payload(new_validators, &epoch);
    let payload_bytes: [u8; 32] = payload_hash.into();

    let mut proofs = Vec::new(env);
    for k in signers {
        let sig = k.sign(&payload_bytes);
        proofs.push_back((
            BytesN::from_array(env, &k.verifying_key().to_bytes()),
            BytesN::from_array(env, &sig.to_bytes()),
        ));
    }
    proofs
}

// ---------------------------------------------------------------------------
// Rule: successful rotation increments epoch by one
// ---------------------------------------------------------------------------

/// A valid quorum-signed rotation from epoch 0 to 1 must succeed and return
/// the churn count. The bridge's stored epoch must become 1.
#[test]
fn rotation_increments_epoch() {
    let env = Env::default();
    let (_id, client, keys) = setup_bridge_n(&env, 3);

    assert_eq!(client.get_epoch(), 0);

    // Proposed set: same 3 validators (zero churn).
    let mut new_set = Vec::new(&env);
    for k in &keys {
        new_set.push_back(vk(&env, k));
    }

    let proofs = build_proofs(&env, &client, &keys, &new_set, 1);
    let churn = client.rotate_validators(&new_set, &1u64, &proofs);

    assert_eq!(client.get_epoch(), 1, "epoch must advance to 1 after rotation");
    assert_eq!(churn, 0u32, "same validator set produces zero churn");
}

// ---------------------------------------------------------------------------
// Rule: equal or lower epoch rejected
// ---------------------------------------------------------------------------

/// Reusing the current epoch (not incrementing) must be rejected.
#[test]
fn equal_epoch_rejected() {
    let env = Env::default();
    let (_id, client, keys) = setup_bridge_n(&env, 3);

    let mut new_set = Vec::new(&env);
    for k in &keys {
        new_set.push_back(vk(&env, k));
    }

    // epoch 0 == current epoch; must be rejected.
    let proofs = build_proofs(&env, &client, &keys, &new_set, 0);
    let err = client.try_rotate_validators(&new_set, &0u64, &proofs);
    assert!(
        matches!(err, Err(Ok(BridgeError::InvalidEpoch))),
        "equal epoch must be rejected with InvalidEpoch, got {err:?}"
    );
}

/// Skipping epochs (current + 2) must also be rejected.
#[test]
fn lower_epoch_rejected() {
    let env = Env::default();
    let (_id, client, keys) = setup_bridge_n(&env, 3);

    let mut new_set = Vec::new(&env);
    for k in &keys {
        new_set.push_back(vk(&env, k));
    }

    // epoch 2 skips over epoch 1; must be rejected.
    let proofs = build_proofs(&env, &client, &keys, &new_set, 2);
    let err = client.try_rotate_validators(&new_set, &2u64, &proofs);
    assert!(
        matches!(err, Err(Ok(BridgeError::InvalidEpoch))),
        "skipped epoch must be rejected with InvalidEpoch, got {err:?}"
    );
}

// ---------------------------------------------------------------------------
// Rule: set below MIN_VALIDATORS rejected
// ---------------------------------------------------------------------------

/// Proposing an empty validator set must be rejected with `ValidatorSetTooSmall`
/// before any quorum check takes place (MIN_VALIDATORS = 1).
#[test]
fn below_min_validators_rejected() {
    let env = Env::default();
    let (_id, client, keys) = setup_bridge_n(&env, 3);

    let empty_set: Vec<BytesN<32>> = Vec::new(&env);
    let empty_proofs: Vec<(BytesN<32>, BytesN<64>)> = Vec::new(&env);

    let err = client.try_rotate_validators(&empty_set, &1u64, &empty_proofs);
    assert!(
        matches!(err, Err(Ok(BridgeError::ValidatorSetTooSmall))),
        "empty proposed set must be rejected with ValidatorSetTooSmall, got {err:?}"
    );

    // A single-validator set with a valid quorum proof must be accepted.
    let key_a = signing_key(10);
    let mut one_set = Vec::new(&env);
    one_set.push_back(vk(&env, &key_a));

    let proofs = build_proofs(&env, &client, &keys, &one_set, 1);
    let result = client.try_rotate_validators(&one_set, &1u64, &proofs);
    assert!(
        result.is_ok(),
        "single-validator proposed set must be accepted (MIN_VALIDATORS=1), got {result:?}"
    );
}

// ---------------------------------------------------------------------------
// Rule: duplicate key in proposed set rejected
// ---------------------------------------------------------------------------

/// A proposed set containing the same public key twice must be rejected.
#[test]
fn duplicate_key_rejected() {
    let env = Env::default();
    let (_id, client, keys) = setup_bridge_n(&env, 3);

    let key_a = signing_key(10);
    let pk_a = vk(&env, &key_a);

    let mut dup_set = Vec::new(&env);
    dup_set.push_back(pk_a.clone());
    dup_set.push_back(pk_a.clone()); // duplicate

    // Proof: all three current validators sign the (invalid) proposed set.
    let proofs = build_proofs(&env, &client, &keys, &dup_set, 1);
    let err = client.try_rotate_validators(&dup_set, &1u64, &proofs);
    assert!(
        matches!(err, Err(Ok(BridgeError::DuplicateValidatorKey))),
        "duplicate key must be rejected with DuplicateValidatorKey, got {err:?}"
    );
}

// ---------------------------------------------------------------------------
// Rule: churn above set_max_churn rejected
// ---------------------------------------------------------------------------

/// When a churn limit is configured, a rotation that exceeds it must fail.
#[test]
fn churn_above_limit_rejected() {
    let env = Env::default();
    let (admin, client, _keys) = setup_bridge_n(&env, 3);

    // Set max churn to 1: only one validator may change per rotation.
    client.set_max_churn(&admin, &1u32);

    // Propose a completely different 3-validator set (churn = 6: 3 added + 3 removed).
    let new_keys: std::vec::Vec<_> = (11..=13).map(signing_key).collect();
    let mut new_set = Vec::new(&env);
    for k in &new_keys {
        new_set.push_back(vk(&env, k));
    }

    let empty_proofs: Vec<(BytesN<32>, BytesN<64>)> = Vec::new(&env);
    let err = client.try_rotate_validators(&new_set, &1u64, &empty_proofs);
    assert!(
        matches!(err, Err(Ok(BridgeError::ChurnLimitExceeded))),
        "churn above limit must be rejected with ChurnLimitExceeded, got {err:?}"
    );
}

// ---------------------------------------------------------------------------
// Rule: max_churn = 0 means unlimited churn
// ---------------------------------------------------------------------------

/// After `set_max_churn(0)` the churn limit is cleared; a full validator
/// replacement that would have exceeded any positive limit must succeed.
#[test]
fn max_churn_zero_means_unlimited() {
    let env = Env::default();
    let (admin, client, keys) = setup_bridge_n(&env, 3);

    // First set a limit of 1 to verify there is something to clear.
    client.set_max_churn(&admin, &1u32);

    // Now clear the limit by setting it to 0.
    client.set_max_churn(&admin, &0u32);

    // A full 3-validator replacement (churn = 6) must now succeed.
    let new_keys: std::vec::Vec<_> = (11..=13).map(signing_key).collect();
    let mut new_set = Vec::new(&env);
    for k in &new_keys {
        new_set.push_back(vk(&env, k));
    }

    let proofs = build_proofs(&env, &client, &keys, &new_set, 1);
    let result = client.try_rotate_validators(&new_set, &1u64, &proofs);
    assert!(
        result.is_ok(),
        "unlimited churn (max_churn=0) must allow full set replacement, got {result:?}"
    );
}

// ---------------------------------------------------------------------------
// Rule: quorum proof from the old set required — outsider signer rejected
// ---------------------------------------------------------------------------

/// A proof signer who is not in the current validator set must be rejected
/// before the quorum threshold is checked.
#[test]
fn outsider_proof_rejected() {
    let env = Env::default();
    let (_id, client, _keys) = setup_bridge_n(&env, 3);

    // Outsider: a key not in the current set.
    let outsider = signing_key(99);

    let mut new_set = Vec::new(&env);
    for i in 1u8..=3 {
        new_set.push_back(vk(&env, &signing_key(i)));
    }

    let payload_hash = client.quorum_proof_payload(&new_set, &1u64);
    let payload_bytes: [u8; 32] = payload_hash.into();
    let sig = outsider.sign(&payload_bytes);

    let mut proofs: Vec<(BytesN<32>, BytesN<64>)> = Vec::new(&env);
    proofs.push_back((
        BytesN::from_array(&env, &outsider.verifying_key().to_bytes()),
        BytesN::from_array(&env, &sig.to_bytes()),
    ));

    let err = client.try_rotate_validators(&new_set, &1u64, &proofs);
    assert!(
        matches!(err, Err(Ok(BridgeError::SignerNotInValidatorSet))),
        "outsider signer must be rejected with SignerNotInValidatorSet, got {err:?}"
    );
}

// ---------------------------------------------------------------------------
// Rule: quorum proof from the old set required — insufficient quorum rejected
// ---------------------------------------------------------------------------

/// A rotation with fewer valid signatures than the threshold must be rejected.
/// For 3 validators the threshold is `floor(3*2/3)+1 = 3`; two signatures
/// are not enough.
#[test]
fn insufficient_quorum_rejected() {
    let env = Env::default();
    let (_id, client, keys) = setup_bridge_n(&env, 3);

    let mut new_set = Vec::new(&env);
    for k in &keys {
        new_set.push_back(vk(&env, k));
    }

    // Only two of the three required signers — below the 3-of-3 threshold.
    let partial_signers = &keys[..2];
    let proofs = build_proofs(&env, &client, partial_signers, &new_set, 1);

    let err = client.try_rotate_validators(&new_set, &1u64, &proofs);
    assert!(
        matches!(err, Err(Ok(BridgeError::InsufficientQuorum))),
        "insufficient quorum must be rejected with InsufficientQuorum, got {err:?}"
    );
}
