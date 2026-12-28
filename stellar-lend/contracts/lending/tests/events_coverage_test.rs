//! Coverage tests verifying that protocol operations emit the correct events.
//!
//! Uses the soroban-sdk 25 events API: `env.events().all()` returns a typed
//! `Events` value whose `.events()` method yields a `Vec` of `ContractEvent`.
//! Events are compared using the `Event::to_xdr(&env, &contract_id)` pattern
//! established in `tests/liquidation_accounting_test.rs`.

#![cfg(test)]

use soroban_sdk::{
    testutils::{Address as _, Events as _},
    token::StellarAssetClient,
    Address, Env, Event as _,
};
use stellarlend_lending::{
    events::{
        AdminAcceptedEvent, AdminProposedEvent, BorrowEvent, DepositEvent, RepayEvent, WithdrawEvent,
    },
    DataKey, LendingContract, LendingContractClient, PriceRecord,
};

// ── Helpers ──────────────────────────────────────────────────────────────────

fn new_asset(env: &Env) -> Address {
    env.register_stellar_asset_contract_v2(Address::generate(env))
        .address()
}

fn set_price(env: &Env, contract_id: &Address, asset: &Address, price: i128) {
    env.as_contract(contract_id, || {
        env.storage().persistent().set(
            &DataKey::OraclePrice(asset.clone()),
            &PriceRecord {
                price,
                timestamp: env.ledger().timestamp(),
            },
        );
    });
}

fn setup() -> (Env, LendingContractClient<'static>, Address, Address) {
    let env = Env::default();
    env.mock_all_auths();
    let id = env.register(LendingContract, ());
    let client = LendingContractClient::new(&env, &id);
    let admin = Address::generate(&env);
    client.initialize(&admin);
    (env, client, id, admin)
}

// ── Event helper: find the last event matching the XDR of a typed event ──────

fn has_event<E: soroban_sdk::Event>(env: &Env, contract_id: &Address, expected: &E) -> bool {
    let xdr = expected.to_xdr(env, contract_id);
    env.events().all().events().iter().any(|ev| ev == &xdr)
}

// ── Tests ─────────────────────────────────────────────────────────────────────

/// `initialize` emits a `SchemaVersionEvent` via `env.events().publish`.
/// We verify at least one event was published whose topic is "SchemaVersionEvent".
#[test]
fn test_schema_version_event_emitted_on_init() {
    use soroban_sdk::{xdr::ContractEventBody, IntoVal};
    let (env, _client, _id, _admin) = setup();
    let events = env.events().all();
    let expected_sym_xdr: soroban_sdk::xdr::ScVal =
        soroban_sdk::Symbol::new(&env, "SchemaVersionEvent").into_val(&env);
    let has_schema = events.events().iter().any(|ev| match &ev.body {
        ContractEventBody::V0(v0) => v0.topics.iter().any(|topic| topic == &expected_sym_xdr),
    });
    assert!(has_schema, "SchemaVersionEvent must be emitted on initialize");
}

/// `propose_admin` emits `AdminProposedEvent`.
#[test]
fn test_propose_admin_emits_event() {
    let (env, client, id, admin) = setup();
    let new_admin = Address::generate(&env);
    client.propose_admin(&new_admin);

    let expected = AdminProposedEvent {
        schema_version: stellarlend_lending::events::EVENT_SCHEMA_VERSION,
        old_admin: admin.clone(),
        proposed_admin: new_admin.clone(),
    };
    assert!(
        has_event(&env, &id, &expected),
        "AdminProposedEvent must be emitted after propose_admin"
    );
}

/// `accept_admin` emits `AdminAcceptedEvent`.
#[test]
fn test_accept_admin_emits_event() {
    let (env, client, id, admin) = setup();
    let new_admin = Address::generate(&env);
    client.propose_admin(&new_admin);
    client.accept_admin();

    let expected = AdminAcceptedEvent {
        schema_version: stellarlend_lending::events::EVENT_SCHEMA_VERSION,
        old_admin: admin.clone(),
        new_admin: new_admin.clone(),
    };
    assert!(
        has_event(&env, &id, &expected),
        "AdminAcceptedEvent must be emitted after accept_admin"
    );
}

/// `deposit` emits `DepositEvent` with the correct user, amount, and balance.
#[test]
fn test_deposit_emits_event() {
    let (env, client, id, _admin) = setup();
    let asset = new_asset(&env);
    client.set_collateral_asset(&asset);
    set_price(&env, &id, &asset, 10_000_000);

    let depositor = Address::generate(&env);
    StellarAssetClient::new(&env, &asset).mint(&id, &10_000);
    client.deposit(&depositor, &1_000);

    let expected = DepositEvent {
        schema_version: stellarlend_lending::events::EVENT_SCHEMA_VERSION,
        user: depositor.clone(),
        amount: 1_000,
        new_balance: 1_000,
    };
    assert!(
        has_event(&env, &id, &expected),
        "DepositEvent must be emitted after deposit"
    );
}

/// `withdraw` emits `WithdrawEvent` with the correct fields.
#[test]
fn test_withdraw_emits_event() {
    let (env, client, id, _admin) = setup();
    let asset = new_asset(&env);
    client.set_collateral_asset(&asset);
    set_price(&env, &id, &asset, 10_000_000);

    let user = Address::generate(&env);
    StellarAssetClient::new(&env, &asset).mint(&id, &10_000);
    client.deposit(&user, &1_000);
    client.withdraw(&user, &500);

    let expected = WithdrawEvent {
        schema_version: stellarlend_lending::events::EVENT_SCHEMA_VERSION,
        user: user.clone(),
        amount: 500,
        new_balance: 500,
    };
    assert!(
        has_event(&env, &id, &expected),
        "WithdrawEvent must be emitted after withdraw"
    );
}

/// `borrow` emits `BorrowEvent` with the correct fields.
#[test]
fn test_borrow_emits_event() {
    let (env, client, id, _admin) = setup();
    let col_asset = new_asset(&env);
    let dbt_asset = new_asset(&env);
    client.set_collateral_asset(&col_asset);
    client.set_debt_asset(&dbt_asset);
    set_price(&env, &id, &col_asset, 10_000_000);
    set_price(&env, &id, &dbt_asset, 10_000_000);

    let user = Address::generate(&env);
    StellarAssetClient::new(&env, &col_asset).mint(&id, &10_000);
    StellarAssetClient::new(&env, &dbt_asset).mint(&id, &10_000);

    client.deposit(&user, &1_000);
    client.borrow(&user, &500);

    let expected = BorrowEvent {
        schema_version: stellarlend_lending::events::EVENT_SCHEMA_VERSION,
        user: user.clone(),
        amount: 500,
        new_debt: 500,
    };
    assert!(
        has_event(&env, &id, &expected),
        "BorrowEvent must be emitted after borrow"
    );
}

/// `repay` emits `RepayEvent` with the correct fields.
#[test]
fn test_repay_emits_event() {
    let (env, client, id, _admin) = setup();
    let col_asset = new_asset(&env);
    let dbt_asset = new_asset(&env);
    client.set_collateral_asset(&col_asset);
    client.set_debt_asset(&dbt_asset);
    set_price(&env, &id, &col_asset, 10_000_000);
    set_price(&env, &id, &dbt_asset, 10_000_000);

    let user = Address::generate(&env);
    StellarAssetClient::new(&env, &col_asset).mint(&id, &10_000);
    StellarAssetClient::new(&env, &dbt_asset).mint(&id, &10_000);

    client.deposit(&user, &1_000);
    client.borrow(&user, &500);
    client.repay(&user, &200);

    let expected = RepayEvent {
        schema_version: stellarlend_lending::events::EVENT_SCHEMA_VERSION,
        user: user.clone(),
        amount: 200,
        new_debt: 300,
    };
    assert!(
        has_event(&env, &id, &expected),
        "RepayEvent must be emitted after repay"
    );
}

/// Failed calls must not emit business events (e.g. calling propose_admin
/// before initialization panics — no AdminProposedEvent in a fresh env).
#[test]
fn test_no_event_on_failed_call() {
    let env = Env::default();
    env.mock_all_auths();
    let id = env.register(LendingContract, ());
    let client = LendingContractClient::new(&env, &id);
    let new_admin = Address::generate(&env);

    let result = client.try_propose_admin(&new_admin);
    assert!(
        result.is_err(),
        "propose_admin without initialization must fail"
    );

    // No events at all should have been emitted (contract not initialized).
    assert_eq!(
        env.events().all().events().len(),
        0,
        "Failed calls should not emit business events"
    );
}
