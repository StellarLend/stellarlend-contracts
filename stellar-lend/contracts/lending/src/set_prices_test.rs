//! Tests for `set_prices` — the batch oracle price-update entrypoint.
//!
//! These tests cover every requirement from issue #2572:
//! - `set_prices_applies_all`               – happy-path: all updates written, events emitted
//! - `set_prices_rejects_duplicate_asset`   – duplicate asset in one batch is rejected
//! - `set_prices_one_bad_signature_writes_nothing` – atomicity: bad sig leaves no prices
//! - `set_prices_rejects_over_max_batch`    – batch larger than MAX_PRICE_BATCH rejected
//! - `set_prices_at_max_batch_within_budget`– MAX_PRICE_BATCH elements complete without panic
//! - `set_prices_unauthorized_caller`       – non-relayer/non-admin caller rejected
//! - `set_prices_rejects_empty_batch`       – empty Vec rejected
//! - `set_prices_per_asset_events_emitted`  – PriceUpdatedEvent emitted per asset

use super::*;
use crate::test::{chrono_keypair, sign_oracle_update};
use crate::{LendingContract, LendingContractClient, LendingError, MockAsset, PriceUpdate};
use soroban_sdk::{
    testutils::{Address as _, Ledger},
    Address, BytesN, Env, Vec,
};

// ── Helpers ───────────────────────────────────────────────────────────────────

fn setup() -> (Env, LendingContractClient<'static>) {
    let env = Env::default();
    env.mock_all_auths();
    let id = env.register(LendingContract, ());
    let client = LendingContractClient::new(&env, &id);
    let admin = Address::generate(&env);
    client.initialize(&admin);
    // Use the deterministic test keypair so signatures are reproducible.
    let keypair = chrono_keypair();
    let pubkey = BytesN::from_array(&env, &keypair.verifying_key().to_bytes());
    client.set_oracle_pubkey(&pubkey);
    // Place ledger at a timestamp that leaves room for a fresh oracle price.
    env.ledger().set_timestamp(1_000_000);
    (env, client)
}

/// Build a valid `PriceUpdate` for `asset` at the current ledger timestamp.
fn make_update(
    env: &Env,
    client: &LendingContractClient<'static>,
    asset: &Address,
    price: i128,
) -> PriceUpdate {
    let keypair = chrono_keypair();
    let timestamp = env.ledger().timestamp();
    let sig = sign_oracle_update(env, client, &keypair, asset, price, timestamp);
    PriceUpdate {
        asset: asset.clone(),
        price,
        timestamp,
        signature: sig,
    }
}

/// Build a `PriceUpdate` with a deliberately invalid (zero) signature.
fn make_bad_sig_update(env: &Env, asset: &Address, price: i128) -> PriceUpdate {
    let timestamp = env.ledger().timestamp();
    let bad_sig = BytesN::from_array(env, &[0u8; 64]);
    PriceUpdate {
        asset: asset.clone(),
        price,
        timestamp,
        signature: bad_sig,
    }
}

// ── Tests ─────────────────────────────────────────────────────────────────────

/// Happy path: all updates in the batch are applied and each price record is
/// written to storage with the correct value.
#[test]
fn set_prices_applies_all() {
    let (env, client) = setup();
    let caller = Address::generate(&env);
    client.set_price_relayer(&caller);

    let asset_a = env.register(MockAsset, ());
    let asset_b = env.register(MockAsset, ());
    let asset_c = env.register(MockAsset, ());

    let mut updates: Vec<PriceUpdate> = Vec::new(&env);
    updates.push_back(make_update(&env, &client, &asset_a, 1_000_000));
    updates.push_back(make_update(&env, &client, &asset_b, 2_000_000));
    updates.push_back(make_update(&env, &client, &asset_c, 3_000_000));

    client.set_prices(&caller, &updates);

    assert_eq!(client.get_price_record(&asset_a).unwrap().price, 1_000_000);
    assert_eq!(client.get_price_record(&asset_b).unwrap().price, 2_000_000);
    assert_eq!(client.get_price_record(&asset_c).unwrap().price, 3_000_000);
}

/// A batch containing duplicate asset addresses must be rejected with
/// `DuplicateAssetInBatch` and no prices must be written.
#[test]
fn set_prices_rejects_duplicate_asset() {
    let (env, client) = setup();
    let caller = Address::generate(&env);
    client.set_price_relayer(&caller);

    let asset = env.register(MockAsset, ());

    let mut updates: Vec<PriceUpdate> = Vec::new(&env);
    updates.push_back(make_update(&env, &client, &asset, 1_000_000));
    updates.push_back(make_update(&env, &client, &asset, 1_500_000)); // duplicate

    let result = client.try_set_prices(&caller, &updates);
    assert_eq!(result, Err(Ok(LendingError::DuplicateAssetInBatch)));
    // No price should have been written.
    assert!(client.get_price_record(&asset).is_none());
}

/// If any update in the batch carries a bad signature, `set_prices` must trap
/// (the ed25519 verify panics for an invalid signature) and leave no prices
/// written for any asset in the batch.
///
/// We use `try_set_prices` and expect it to return an `Err` (InvokeError),
/// then verify no asset received a price.
#[test]
fn set_prices_one_bad_signature_writes_nothing() {
    let (env, client) = setup();
    let caller = Address::generate(&env);
    client.set_price_relayer(&caller);

    let asset_ok = env.register(MockAsset, ());
    let asset_bad = env.register(MockAsset, ());

    let mut updates: Vec<PriceUpdate> = Vec::new(&env);
    updates.push_back(make_update(&env, &client, &asset_ok, 1_000_000));
    updates.push_back(make_bad_sig_update(&env, &asset_bad, 2_000_000));

    // The bad signature causes ed25519_verify to trap, so the entire call fails.
    let result = client.try_set_prices(&caller, &updates);
    assert!(result.is_err());

    // Neither asset should have received a price — atomicity holds.
    assert!(
        client.get_price_record(&asset_ok).is_none(),
        "asset_ok must not be written when the batch fails"
    );
    assert!(
        client.get_price_record(&asset_bad).is_none(),
        "asset_bad must not be written"
    );
}

/// A batch with more elements than `MAX_PRICE_BATCH` must be rejected with
/// `BatchTooLarge`.
#[test]
fn set_prices_rejects_over_max_batch() {
    let (env, client) = setup();
    let caller = Address::generate(&env);
    client.set_price_relayer(&caller);

    // Build MAX_PRICE_BATCH + 1 updates (all distinct assets).
    let mut updates: Vec<PriceUpdate> = Vec::new(&env);
    for _ in 0..=(MAX_PRICE_BATCH as usize) {
        let asset = env.register(MockAsset, ());
        updates.push_back(make_update(&env, &client, &asset, 1_000_000));
    }

    let result = client.try_set_prices(&caller, &updates);
    assert_eq!(result, Err(Ok(LendingError::BatchTooLarge)));
}

/// An empty batch must be rejected with `BatchEmpty`.
#[test]
fn set_prices_rejects_empty_batch() {
    let (env, client) = setup();
    let caller = Address::generate(&env);
    client.set_price_relayer(&caller);

    let updates: Vec<PriceUpdate> = Vec::new(&env);
    let result = client.try_set_prices(&caller, &updates);
    assert_eq!(result, Err(Ok(LendingError::BatchEmpty)));
}

/// A caller that is neither the admin nor the configured relayer must be
/// rejected with `Unauthorized`.
#[test]
fn set_prices_unauthorized_caller() {
    let (env, client) = setup();
    // Do NOT configure a relayer; use a random address as caller.
    let unauthorized = Address::generate(&env);

    let asset = env.register(MockAsset, ());
    let mut updates: Vec<PriceUpdate> = Vec::new(&env);
    updates.push_back(make_update(&env, &client, &asset, 1_000_000));

    let result = client.try_set_prices(&unauthorized, &updates);
    assert_eq!(result, Err(Ok(LendingError::Unauthorized)));
}

/// A `PriceUpdatedEvent` must be emitted for each successfully applied update.
/// We verify that after a 2-asset batch the events list contains exactly two
/// entries whose first topic is the symbol `"PriceUpdated"`.
#[test]
fn set_prices_per_asset_events_emitted() {
    let (env, client) = setup();
    let caller = Address::generate(&env);
    client.set_price_relayer(&caller);

    let asset_a = env.register(MockAsset, ());
    let asset_b = env.register(MockAsset, ());

    let mut updates: Vec<PriceUpdate> = Vec::new(&env);
    updates.push_back(make_update(&env, &client, &asset_a, 1_000_000));
    updates.push_back(make_update(&env, &client, &asset_b, 2_000_000));

    client.set_prices(&caller, &updates);

    // Count PriceUpdated events using the XDR-level topic inspection pattern
    // established in adversarial_scenarios_test.rs.
    let all_events = soroban_sdk::testutils::Events::all(&env.events());
    let price_updated_count = all_events
        .events()
        .iter()
        .filter(|event| {
            let topics: &[soroban_sdk::xdr::ScVal] = match &event.body {
                soroban_sdk::xdr::ContractEventBody::V0(v0) => &v0.topics,
            };
            topics
                .first()
                .and_then(|topic| {
                    <soroban_sdk::Val as soroban_sdk::TryFromVal<
                        soroban_sdk::Env,
                        soroban_sdk::xdr::ScVal,
                    >>::try_from_val(&env, topic)
                    .ok()
                })
                .and_then(|val| {
                    <soroban_sdk::Symbol as soroban_sdk::TryFromVal<
                        soroban_sdk::Env,
                        soroban_sdk::Val,
                    >>::try_from_val(&env, &val)
                    .ok()
                })
                .map(|sym| sym == Symbol::new(&env, "PriceUpdated"))
                .unwrap_or(false)
        })
        .count();

    assert_eq!(
        price_updated_count, 2,
        "expected one PriceUpdated event per asset in the batch"
    );
}

/// Verify that a full `MAX_PRICE_BATCH`-sized batch completes successfully
/// (i.e. the Soroban instruction budget is not exceeded for the maximum batch
/// size in the test environment).
#[test]
fn set_prices_at_max_batch_within_budget() {
    let (env, client) = setup();
    let caller = Address::generate(&env);
    client.set_price_relayer(&caller);

    let mut updates: Vec<PriceUpdate> = Vec::new(&env);
    let mut assets: Vec<Address> = Vec::new(&env);
    for i in 0..(MAX_PRICE_BATCH as usize) {
        let asset = env.register(MockAsset, ());
        // Use distinct prices to avoid any idempotent-replay short-circuits.
        let price = 1_000_000_i128 + i as i128;
        updates.push_back(make_update(&env, &client, &asset, price));
        assets.push_back(asset);
    }

    // This must not panic — in particular the Soroban budget must not be exceeded.
    client.set_prices(&caller, &updates);

    // All prices were written.
    for i in 0..(MAX_PRICE_BATCH as usize) {
        let asset = assets.get_unchecked(i as u32);
        let expected_price = 1_000_000_i128 + i as i128;
        assert_eq!(
            client.get_price_record(&asset).unwrap().price,
            expected_price,
            "price mismatch for asset index {i}"
        );
    }
}
