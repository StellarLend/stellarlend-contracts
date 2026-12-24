//! Golden tests recording exact balances, debt repaid, collateral seized,
//! bad debt, and event XDR payloads for 5 representative liquidation scenarios:
//! 1. Single-asset liquidation (`liquidate`)
//! 2. Cross-asset liquidation (`liquidate_cross_asset`)
//! 3. Partial liquidation (requested amount below close-factor cap)
//! 4. Bad-debt shortfall liquidation (insurance draw + residual bad debt + event ordering)
//! 5. Grace-period blocked liquidation (rejected before expiry, succeeds after expiry)
//!
//! These golden assertions capture exact `main` behaviour before refactoring
//! liquidation helpers into `src/liquidation.rs`.

#![cfg(test)]

use soroban_sdk::{
    testutils::{Address as _, Events as _, Ledger},
    token::{Client as TokenClient, StellarAssetClient},
    Address, Env, Event as _,
};
use stellarlend_lending::{
    debt::DebtPosition, BadDebtEvent, CrossLiquidationEvent, DataKey, LendingContract,
    LendingContractClient, LendingError, LiquidationEventV1, PriceRecord,
};

const PRICE_DIVISOR: i128 = 10_000_000;
const SCHEMA_VERSION_V1: u32 = 1;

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

fn seed_single_position(
    env: &Env,
    contract_id: &Address,
    user: &Address,
    col_amt: i128,
    debt_amt: i128,
) {
    env.as_contract(contract_id, || {
        env.storage()
            .persistent()
            .set(&DataKey::Collateral(user.clone()), &col_amt);
        env.storage().persistent().set(
            &DataKey::Debt(user.clone()),
            &DebtPosition {
                principal: debt_amt,
                borrow_index_snapshot: stellarlend_lending::debt::INDEX_SCALE,
                last_update: env.ledger().timestamp(),
            },
        );
        env.storage()
            .persistent()
            .set(&DataKey::TotalDeposits, &col_amt);
        env.storage()
            .persistent()
            .set(&DataKey::TotalDebt, &debt_amt);
    });
}

fn setup_single() -> (
    Env,
    LendingContractClient<'static>,
    Address, // contract_id
    Address, // admin
    Address, // borrower
    Address, // liquidator
    Address, // asset_col
    Address, // asset_dbt
) {
    let env = Env::default();
    env.mock_all_auths();

    let id = env.register(LendingContract, ());
    let client = LendingContractClient::new(&env, &id);

    let admin = Address::generate(&env);
    let borrower = Address::generate(&env);
    let liquidator = Address::generate(&env);
    let asset_col = new_asset(&env);
    let asset_dbt = new_asset(&env);

    client.initialize(&admin);
    client.set_collateral_asset(&asset_col);
    client.set_debt_asset(&asset_dbt);

    set_price(&env, &id, &asset_col, PRICE_DIVISOR);
    set_price(&env, &id, &asset_dbt, PRICE_DIVISOR);

    StellarAssetClient::new(&env, &asset_col).mint(&id, &100_000);
    StellarAssetClient::new(&env, &asset_dbt).mint(&liquidator, &100_000);

    (
        env, client, id, admin, borrower, liquidator, asset_col, asset_dbt,
    )
}

#[test]
fn golden_single_asset_liquidation() {
    let (env, client, id, _admin, borrower, liquidator, col, dbt) = setup_single();

    client.deposit(&borrower, &1_000);
    client.borrow(&borrower, &600);

    // Drop collateral price to $0.60 so HF = (1000 * 0.6 * 8000) / 600 = 8000 < 10_000.
    set_price(&env, &id, &col, 6_000_000);

    let liq_col_before = TokenClient::new(&env, &col).balance(&liquidator);
    let liq_dbt_before = TokenClient::new(&env, &dbt).balance(&liquidator);

    // Request 400; 50% close factor caps actual_repay to 300.
    // Single-step priced seizure: floor(300 * 10_000_000 * 11_000 / (6_000_000 * 10_000)) = 550.
    let repaid = client.liquidate(&liquidator, &borrower, &dbt, &col, &400);
    let all_events = env.events().all();
    assert_eq!(repaid, 300);

    let pos = client.get_position(&borrower);
    assert_eq!(pos.debt, 300);
    assert_eq!(pos.collateral, 450);
    assert_eq!(client.get_bad_debt(), 0);

    assert_eq!(
        TokenClient::new(&env, &col).balance(&liquidator) - liq_col_before,
        550
    );
    assert_eq!(
        liq_dbt_before - TokenClient::new(&env, &dbt).balance(&liquidator),
        300
    );

    let expected_event = LiquidationEventV1 {
        schema_version: SCHEMA_VERSION_V1,
        liquidator: liquidator.clone(),
        borrower: borrower.clone(),
        repaid: 300,
        seized: 550,
        health_factor_before: 8_000,
        shortfall: 0,
    }
    .to_xdr(&env, &id);

    assert!(
        all_events.events().iter().any(|ev| ev == &expected_event),
        "exact LiquidationEventV1 XDR must be emitted"
    );
}

#[test]
fn golden_cross_asset_liquidation() {
    let env = Env::default();
    env.mock_all_auths();

    let id = env.register(LendingContract, ());
    let client = LendingContractClient::new(&env, &id);

    let admin = Address::generate(&env);
    let borrower = Address::generate(&env);
    let liquidator = Address::generate(&env);
    let asset_col_a = new_asset(&env);
    let asset_col_b = new_asset(&env);
    let asset_dbt = new_asset(&env);

    client.initialize(&admin);

    client.set_asset_params(
        &admin,
        &asset_col_a,
        &7500,
        &8000,
        &1_000_000_000_000,
        &0,
        &0,
    );
    client.set_asset_params(
        &admin,
        &asset_col_b,
        &7500,
        &8000,
        &1_000_000_000_000,
        &0,
        &0,
    );
    client.set_asset_params(&admin, &asset_dbt, &6000, &7000, &1_000_000_000_000, &0, &0);

    set_price(&env, &id, &asset_col_a, PRICE_DIVISOR);
    set_price(&env, &id, &asset_col_b, PRICE_DIVISOR);
    set_price(&env, &id, &asset_dbt, PRICE_DIVISOR);

    StellarAssetClient::new(&env, &asset_col_a).mint(&id, &100_000);
    StellarAssetClient::new(&env, &asset_col_b).mint(&id, &100_000);
    StellarAssetClient::new(&env, &asset_dbt).mint(&liquidator, &100_000);

    client.deposit_collateral_asset(&borrower, &asset_col_a, &1_000);
    client.deposit_collateral_asset(&borrower, &asset_col_b, &500);
    client.borrow_asset(&borrower, &asset_dbt, &600);

    // Drop collateral prices to $0.30 each:
    // Weighted collateral = (1000 * 0.3 + 500 * 0.3) * 0.8 = 360; debt = 600 -> HF = 6000.
    set_price(&env, &id, &asset_col_a, 3_000_000);
    set_price(&env, &id, &asset_col_b, 3_000_000);

    let liq_col_before = TokenClient::new(&env, &asset_col_a).balance(&liquidator);
    let liq_dbt_before = TokenClient::new(&env, &asset_dbt).balance(&liquidator);

    // Request 200 (below 50% close factor cap of 300).
    // Two-step floor seizure:
    //   step A: floor(200 * 10_000_000 / 3_000_000) = 666
    //   step B: floor(666 * 11_000 / 10_000) = 732
    let repaid =
        client.liquidate_cross_asset(&liquidator, &borrower, &asset_dbt, &asset_col_a, &200);
    let all_events = env.events().all();
    assert_eq!(repaid, 200);
    assert_eq!(client.get_bad_debt(), 0);

    assert_eq!(
        TokenClient::new(&env, &asset_col_a).balance(&liquidator) - liq_col_before,
        732
    );
    assert_eq!(
        liq_dbt_before - TokenClient::new(&env, &asset_dbt).balance(&liquidator),
        200
    );

    let remaining_col_a: i128 = env.as_contract(&id, || {
        env.storage()
            .persistent()
            .get(&DataKey::CollateralAsset(
                borrower.clone(),
                asset_col_a.clone(),
            ))
            .unwrap_or(0)
    });
    let remaining_debt: i128 = env.as_contract(&id, || {
        env.storage()
            .persistent()
            .get::<DataKey, DebtPosition>(&DataKey::DebtAsset(borrower.clone(), asset_dbt.clone()))
            .map(|p| p.principal)
            .unwrap_or(0)
    });
    assert_eq!(remaining_col_a, 1_000 - 732);
    assert_eq!(remaining_debt, 400);

    let expected_event = CrossLiquidationEvent {
        schema_version: SCHEMA_VERSION_V1,
        liquidator: liquidator.clone(),
        borrower: borrower.clone(),
        debt_asset: asset_dbt.clone(),
        collateral_asset: asset_col_a.clone(),
        repaid: 200,
        seized: 732,
        health_factor_before: 6_000,
        shortfall: 0,
    }
    .to_xdr(&env, &id);

    assert!(
        all_events.events().iter().any(|ev| ev == &expected_event),
        "exact CrossLiquidationEvent XDR must be emitted"
    );
}

#[test]
fn golden_partial_liquidation() {
    let (env, client, id, _admin, borrower, liquidator, col, dbt) = setup_single();

    client.deposit(&borrower, &1_000);
    client.borrow(&borrower, &600);

    // Drop collateral price to $0.60 -> HF = 8_000.
    set_price(&env, &id, &col, 6_000_000);

    let liq_col_before = TokenClient::new(&env, &col).balance(&liquidator);
    let liq_dbt_before = TokenClient::new(&env, &dbt).balance(&liquidator);

    // Request 100 (strictly below 50% close-factor cap of 300).
    // Seized: floor(100 * 10_000_000 * 11_000 / (6_000_000 * 10_000)) = 183.
    let repaid = client.liquidate(&liquidator, &borrower, &dbt, &col, &100);
    let all_events = env.events().all();
    assert_eq!(repaid, 100);

    let pos = client.get_position(&borrower);
    assert_eq!(pos.debt, 500);
    assert_eq!(pos.collateral, 817);
    assert_eq!(client.get_bad_debt(), 0);

    assert_eq!(
        TokenClient::new(&env, &col).balance(&liquidator) - liq_col_before,
        183
    );
    assert_eq!(
        liq_dbt_before - TokenClient::new(&env, &dbt).balance(&liquidator),
        100
    );

    let expected_event = LiquidationEventV1 {
        schema_version: SCHEMA_VERSION_V1,
        liquidator: liquidator.clone(),
        borrower: borrower.clone(),
        repaid: 100,
        seized: 183,
        health_factor_before: 8_000,
        shortfall: 0,
    }
    .to_xdr(&env, &id);

    assert!(
        all_events.events().iter().any(|ev| ev == &expected_event),
        "exact LiquidationEventV1 XDR must be emitted for partial liquidation"
    );
}

#[test]
fn golden_bad_debt_liquidation() {
    let (env, client, id, _admin, borrower, liquidator, col, dbt) = setup_single();

    // Seed deep shortfall position: 50 collateral, 500 debt at $1.00 each -> HF = 800.
    seed_single_position(&env, &id, &borrower, 50, 500);

    // Seed 25 units in the insurance fund so shortfall = 225 draws 25 and leaves 200 bad debt.
    env.as_contract(&id, || {
        env.storage()
            .instance()
            .set(&DataKey::InsuranceFund, &25i128);
    });

    let liq_col_before = TokenClient::new(&env, &col).balance(&liquidator);
    let liq_dbt_before = TokenClient::new(&env, &dbt).balance(&liquidator);

    // Max repay = 250; seized with 10% incentive = 275; available = 50 -> shortfall = 225.
    let repaid = client.liquidate(&liquidator, &borrower, &dbt, &col, &250);
    let all_events = env.events().all();
    assert_eq!(repaid, 250);

    let pos = client.get_position(&borrower);
    assert_eq!(pos.debt, 250);
    assert_eq!(pos.collateral, 0);
    assert_eq!(client.get_bad_debt(), 200);

    let insurance_after: i128 = env.as_contract(&id, || {
        env.storage()
            .instance()
            .get(&DataKey::InsuranceFund)
            .unwrap_or(0)
    });
    assert_eq!(insurance_after, 0);

    assert_eq!(
        TokenClient::new(&env, &col).balance(&liquidator) - liq_col_before,
        50
    );
    assert_eq!(
        liq_dbt_before - TokenClient::new(&env, &dbt).balance(&liquidator),
        250
    );

    let expected_bad_debt_event = BadDebtEvent {
        borrower: borrower.clone(),
        amount: 200,
    }
    .to_xdr(&env, &id);

    let expected_liq_event = LiquidationEventV1 {
        schema_version: SCHEMA_VERSION_V1,
        liquidator: liquidator.clone(),
        borrower: borrower.clone(),
        repaid: 250,
        seized: 50,
        health_factor_before: 800,
        shortfall: 225,
    }
    .to_xdr(&env, &id);

    let events = all_events.events();
    let bad_debt_idx = events
        .iter()
        .position(|ev| ev == &expected_bad_debt_event)
        .expect("exact BadDebtEvent XDR must be emitted");
    let liq_idx = events
        .iter()
        .position(|ev| ev == &expected_liq_event)
        .expect("exact LiquidationEventV1 XDR must be emitted");
    assert!(
        bad_debt_idx < liq_idx,
        "BadDebtEvent must be emitted before LiquidationEventV1"
    );
}

#[test]
fn golden_grace_blocked_liquidation() {
    let (env, client, id, _admin, borrower, liquidator, col, dbt) = setup_single();

    client.set_liquidation_grace_period(&3_600);
    let base_ts = 100_000;
    env.ledger().with_mut(|info| {
        info.timestamp = base_ts;
    });
    set_price(&env, &id, &col, PRICE_DIVISOR);
    set_price(&env, &id, &dbt, PRICE_DIVISOR);

    // Unhealthy position: collateral = 500, debt = 1_000 -> HF = 4_000.
    seed_single_position(&env, &id, &borrower, 500, 1_000);
    client.mark_unhealthy(&borrower);

    let liq_col_before = TokenClient::new(&env, &col).balance(&liquidator);
    let liq_dbt_before = TokenClient::new(&env, &dbt).balance(&liquidator);

    // Blocked while inside the 3_600s grace window.
    let res = client.try_liquidate(&liquidator, &borrower, &dbt, &col, &300);
    assert!(matches!(
        res,
        Err(Ok(LendingError::LiquidationGracePeriodActive))
    ));

    // Balances and bad debt must be untouched.
    let pos_blocked = client.get_position(&borrower);
    assert_eq!(pos_blocked.collateral, 500);
    assert_eq!(pos_blocked.debt, 1_000);
    assert_eq!(client.get_bad_debt(), 0);
    assert_eq!(
        TokenClient::new(&env, &col).balance(&liquidator),
        liq_col_before
    );
    assert_eq!(
        TokenClient::new(&env, &dbt).balance(&liquidator),
        liq_dbt_before
    );

    // Advance past the grace period and refresh oracle timestamps.
    env.ledger().with_mut(|info| {
        info.timestamp = base_ts + 3_600;
    });
    set_price(&env, &id, &col, PRICE_DIVISOR);
    set_price(&env, &id, &dbt, PRICE_DIVISOR);

    let repaid = client.liquidate(&liquidator, &borrower, &dbt, &col, &300);
    let all_events = env.events().all();
    assert_eq!(repaid, 300);
    assert_eq!(client.get_bad_debt(), 0);

    // Seized: 300 * 11_000 / 10_000 = 330.
    let pos_after = client.get_position(&borrower);
    assert_eq!(pos_after.collateral, 170);
    assert_eq!(pos_after.debt, 700);
    assert_eq!(
        TokenClient::new(&env, &col).balance(&liquidator) - liq_col_before,
        330
    );
    assert_eq!(
        liq_dbt_before - TokenClient::new(&env, &dbt).balance(&liquidator),
        300
    );

    let expected_event = LiquidationEventV1 {
        schema_version: SCHEMA_VERSION_V1,
        liquidator: liquidator.clone(),
        borrower: borrower.clone(),
        repaid: 300,
        seized: 330,
        health_factor_before: 4_000,
        shortfall: 0,
    }
    .to_xdr(&env, &id);

    assert!(
        all_events.events().iter().any(|ev| ev == &expected_event),
        "exact LiquidationEventV1 XDR must be emitted once grace expires"
    );
}
