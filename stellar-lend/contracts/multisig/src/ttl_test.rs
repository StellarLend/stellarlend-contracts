use soroban_sdk::{
    testutils::{storage::Persistent as _, Address as _, Ledger},
    Address, Bytes, Env, Vec,
};

use crate::{
    MultisigContract, MultisigContractClient, MultisigDataKey, Proposal, ProposalAction,
    ProposalStatus,
};
use stellar_lend_common::ttl::PERSISTENT_LIFETIME_THRESHOLD;

#[test]
fn keeper_refreshes_signers_proposal_and_consumed_nonce() {
    let env = Env::default();
    let contract_id = env.register(MultisigContract, ());
    let client = MultisigContractClient::new(&env, &contract_id);
    let signer = Address::generate(&env);
    let id = 7_u64;
    let nonce = 11_u64;
    let mut approvals = Vec::new(&env);
    approvals.push_back(signer.clone());
    let proposal = Proposal {
        id,
        proposer: signer.clone(),
        action: ProposalAction::SetThreshold(1),
        payload_hash: Bytes::new(&env),
        approvals,
        status: ProposalStatus::Active,
        expires_at: 100,
    };
    let remaining = PERSISTENT_LIFETIME_THRESHOLD / 2;

    env.as_contract(&contract_id, || {
        let mut signers = Vec::new(&env);
        signers.push_back(signer.clone());
        env.storage()
            .persistent()
            .set(&MultisigDataKey::Signers, &signers);
        env.storage()
            .persistent()
            .set(&MultisigDataKey::Proposal(id), &proposal);
        env.storage()
            .persistent()
            .set(&MultisigDataKey::ProposalNonce(id), &nonce);
        env.storage()
            .persistent()
            .set(&MultisigDataKey::ConsumedNonce(nonce), &true);
    });

    for _ in 0..5 {
        let signers_ttl = env.as_contract(&contract_id, || {
            env.storage()
                .persistent()
                .get_ttl(&MultisigDataKey::Signers)
        });
        env.ledger()
            .with_mut(|ledger| ledger.sequence_number += signers_ttl.saturating_sub(remaining));
        client.bump();
        client.bump_proposal(&id);
    }

    env.as_contract(&contract_id, || {
        assert!(
            env.storage()
                .persistent()
                .get_ttl(&MultisigDataKey::Signers)
                > remaining
        );
        assert!(
            env.storage()
                .persistent()
                .get_ttl(&MultisigDataKey::Proposal(id))
                > remaining
        );
        assert!(
            env.storage()
                .persistent()
                .get_ttl(&MultisigDataKey::ConsumedNonce(nonce))
                > remaining
        );
        assert!(env
            .storage()
            .persistent()
            .has(&MultisigDataKey::ConsumedNonce(nonce)));
    });
}

#[test]
fn execution_keeps_signers_proposal_and_consumed_nonce_alive() {
    let env = Env::default();
    env.mock_all_auths();
    let contract_id = env.register(MultisigContract, ());
    let client = MultisigContractClient::new(&env, &contract_id);
    let mut signers = Vec::new(&env);
    let signer_a = Address::generate(&env);
    let signer_b = Address::generate(&env);
    signers.push_back(signer_a.clone());
    signers.push_back(signer_b.clone());
    client.initialize(&signers, &2_u32);

    let payload_hash = Bytes::from_slice(&env, b"ttl execution");
    let id = client.create_proposal(
        &signer_a,
        &ProposalAction::SetThreshold(2),
        &payload_hash,
        &100_u64,
    );
    client.approve_proposal(&signer_a, &id);
    client.approve_proposal(&signer_b, &id);
    let nonce = client.get_proposal_nonce(&id);
    client.execute_proposal(&signer_a, &id, &payload_hash);

    env.as_contract(&contract_id, || {
        assert!(
            env.storage()
                .persistent()
                .get_ttl(&MultisigDataKey::Signers)
                > 0
        );
        assert!(
            env.storage()
                .persistent()
                .get_ttl(&MultisigDataKey::Proposal(id))
                > 0
        );
        assert!(
            env.storage()
                .persistent()
                .get_ttl(&MultisigDataKey::ConsumedNonce(nonce))
                > 0
        );
    });
}

#[test]
fn ttl_at_max_accepted_and_max_plus_one_rejected() {
    let env = Env::default();
    env.mock_all_auths();
    let contract_id = env.register(MultisigContract, ());
    let client = MultisigContractClient::new(&env, &contract_id);
    let mut signers = Vec::new(&env);
    let signer_a = Address::generate(&env);
    let signer_b = Address::generate(&env);
    signers.push_back(signer_a.clone());
    signers.push_back(signer_b.clone());
    client.initialize(&signers, &2_u32);

    let payload = Bytes::from_slice(&env, b"ttl boundary");

    // MAX_TTL_LEDGERS (3_110_400) must be accepted
    let result_ok = client.try_create_proposal(
        &signer_a,
        &ProposalAction::SetThreshold(2),
        &payload,
        &3_110_400_u64,
    );
    assert!(result_ok.is_ok(), "TTL = MAX_TTL_LEDGERS should be accepted");

    // MAX_TTL_LEDGERS + 1 must be rejected
    let result_err = client.try_create_proposal(
        &signer_a,
        &ProposalAction::SetThreshold(2),
        &payload,
        &3_110_401_u64,
    );
    assert!(result_err.is_err(), "TTL = MAX_TTL_LEDGERS + 1 should be rejected");
}

#[test]
fn batch_at_max_accepted_and_plus_one_rejected() {
    use crate::{bounds::MAX_BATCH_SIZE, MultisigError};
    let env = Env::default();
    env.mock_all_auths();
    let contract_id = env.register(MultisigContract, ());
    let client = MultisigContractClient::new(&env, &contract_id);
    let mut signers = Vec::new(&env);
    let signer_a = Address::generate(&env);
    let signer_b = Address::generate(&env);
    signers.push_back(signer_a.clone());
    signers.push_back(signer_b.clone());
    client.initialize(&signers, &1_u32);

    let payload = Bytes::from_slice(&env, b"batch boundary");

    // Build an over-sized id list (MAX_BATCH_SIZE + 1 dummy ids).
    // The batch-size guard fires before any proposal lookup, so we don't
    // need real proposals — the guard rejects immediately on count alone.
    let mut ids_over: Vec<u64> = Vec::new(&env);
    let mut hashes_over: soroban_sdk::Vec<Bytes> = Vec::new(&env);
    for i in 0..(MAX_BATCH_SIZE + 1) {
        ids_over.push_back(i as u64);
        hashes_over.push_back(payload.clone());
    }

    let result_err = client.try_batch_execute(&signer_a, &ids_over, &hashes_over);
    assert!(
        matches!(result_err, Err(Ok(MultisigError::BatchSizeExceeded))),
        "batch of MAX_BATCH_SIZE + 1 should return BatchSizeExceeded, got {:?}",
        result_err
    );

    // Verify MAX_BATCH_SIZE itself passes the size guard (gets past it to ProposalNotFound,
    // not BatchSizeExceeded).
    let mut ids_max: Vec<u64> = Vec::new(&env);
    let mut hashes_max: soroban_sdk::Vec<Bytes> = Vec::new(&env);
    for i in 0..MAX_BATCH_SIZE {
        ids_max.push_back(i as u64);
        hashes_max.push_back(payload.clone());
    }
    let result_max = client.try_batch_execute(&signer_a, &ids_max, &hashes_max);
    assert!(
        !matches!(result_max, Err(Ok(MultisigError::BatchSizeExceeded))),
        "batch of exactly MAX_BATCH_SIZE must not return BatchSizeExceeded"
    );
}
