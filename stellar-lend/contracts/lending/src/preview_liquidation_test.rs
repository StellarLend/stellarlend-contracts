use crate::{
    debt::DebtPosition,
    liquidate_transfer_test::{MockToken, MockTokenClient},
    DataKey, LendingContract, LendingContractClient, LiquidationPreview, PauseType, PriceRecord,
    LIQUIDATION_PREVIEW_GRACE_PERIOD, LIQUIDATION_PREVIEW_HEALTHY,
    LIQUIDATION_PREVIEW_INVALID_AMOUNT, LIQUIDATION_PREVIEW_NOT_INITIALIZED,
    LIQUIDATION_PREVIEW_OK, LIQUIDATION_PREVIEW_PAUSED, LIQUIDATION_PREVIEW_STALE_PRICE,
};
use soroban_sdk::{
    testutils::{Address as _, Ledger},
    Address, Env,
};

fn seed_price(env: &Env, contract_id: &Address, asset: &Address, price: i128, timestamp: u64) {
    env.as_contract(contract_id, || {
        env.storage().persistent().set(
            &DataKey::OraclePrice(asset.clone()),
            &PriceRecord { price, timestamp },
        );
    });
}

fn seed_position(
    env: &Env,
    contract_id: &Address,
    borrower: &Address,
    collateral: i128,
    debt: i128,
) {
    let now = env.ledger().timestamp();
    env.as_contract(contract_id, || {
        env.storage()
            .persistent()
            .set(&DataKey::Collateral(borrower.clone()), &collateral);
        env.storage().persistent().set(
            &DataKey::Debt(borrower.clone()),
            &DebtPosition {
                principal: debt,
                borrow_index_snapshot: 0,
                last_update: now,
            },
        );
    });
}

fn setup_liquidation() -> (
    Env,
    Address,
    LendingContractClient<'static>,
    Address,
    Address,
    Address,
    Address,
    Address,
) {
    let env = Env::default();
    env.mock_all_auths();
    let contract_id = env.register(LendingContract, ());
    let client = LendingContractClient::new(&env, &contract_id);
    let admin = Address::generate(&env);
    let borrower = Address::generate(&env);
    let liquidator = Address::generate(&env);
    let debt_asset = env.register(MockToken, ());
    let collateral_asset = env.register(MockToken, ());
    client.initialize(&admin);
    client.set_collateral_asset(&collateral_asset);
    client.set_oracle_max_age(&collateral_asset, &86_400);
    seed_price(
        &env,
        &contract_id,
        &collateral_asset,
        1_000_000_000,
        env.ledger().timestamp(),
    );
    MockTokenClient::new(&env, &debt_asset).mint(&liquidator, &1_000_000);
    MockTokenClient::new(&env, &collateral_asset).mint(&contract_id, &1_000_000);
    (
        env,
        contract_id,
        client,
        admin,
        borrower,
        liquidator,
        debt_asset,
        collateral_asset,
    )
}

#[test]
fn preview_matches_execution_across_states() {
    let (env, contract_id, client, _admin, borrower, liquidator, debt_asset, collateral_asset) =
        setup_liquidation();
    seed_position(&env, &contract_id, &borrower, 8_000, 10_000);

    let preview = client.preview_liquidation(&borrower, &6_000);
    assert_eq!(
        preview,
        LiquidationPreview {
            liquidatable: true,
            reason_code: LIQUIDATION_PREVIEW_OK,
            max_repay: 5_000,
            repay_used: 5_000,
            collateral_seized: 5_500,
            bonus: 500,
        }
    );

    let executed_repay = client.liquidate(
        &liquidator,
        &borrower,
        &debt_asset,
        &collateral_asset,
        &6_000,
    );
    assert_eq!(executed_repay, preview.repay_used);

    env.ledger().with_mut(|l| l.timestamp += 86_400);
    let preview2 = client.preview_liquidation(&borrower, &500);
    assert!(preview2.liquidatable);
    assert_eq!(preview2.reason_code, LIQUIDATION_PREVIEW_OK);
    assert_eq!(preview2.repay_used, 500);
    assert_eq!(preview2.collateral_seized, 550);
    assert_eq!(preview2.bonus, 50);

    let executed_repay2 =
        client.liquidate(&liquidator, &borrower, &debt_asset, &collateral_asset, &500);
    assert_eq!(executed_repay2, preview2.repay_used);

    client.set_liquidation_incentive_bps(&5_000);
    let pos = client.get_position(&borrower);
    let preview_cap = client.preview_liquidation(&borrower, &pos.debt);
    assert!(preview_cap.liquidatable);
    assert_eq!(preview_cap.collateral_seized, pos.collateral);
    let executed_cap = client.liquidate(
        &liquidator,
        &borrower,
        &debt_asset,
        &collateral_asset,
        &pos.debt,
    );
    assert_eq!(executed_cap, preview_cap.repay_used);
}

#[test]
fn preview_reports_all_non_liquidatable_reason_codes() {
    let env = Env::default();
    env.mock_all_auths();
    let cid = env.register(LendingContract, ());
    let client = LendingContractClient::new(&env, &cid);
    let admin = Address::generate(&env);
    let borrower = Address::generate(&env);
    let asset = Address::generate(&env);

    let uninit = client.preview_liquidation(&borrower, &1_000);
    assert!(!uninit.liquidatable);
    assert_eq!(uninit.reason_code, LIQUIDATION_PREVIEW_NOT_INITIALIZED);

    client.initialize(&admin);

    let no_debt = client.preview_liquidation(&borrower, &1_000);
    assert!(!no_debt.liquidatable);
    assert_eq!(no_debt.reason_code, LIQUIDATION_PREVIEW_HEALTHY);

    client.set_collateral_asset(&asset);
    client.set_oracle_max_age(&asset, &86_400);
    seed_price(&env, &cid, &asset, 1_000_000_000, env.ledger().timestamp());
    seed_position(&env, &cid, &borrower, 13_000, 10_000);
    let healthy = client.preview_liquidation(&borrower, &1_000);
    assert!(!healthy.liquidatable);
    assert_eq!(healthy.reason_code, LIQUIDATION_PREVIEW_HEALTHY);

    client.set_liquidation_threshold_bps(&7_600);

    let zero_amt = client.preview_liquidation(&borrower, &0);
    assert!(!zero_amt.liquidatable);
    assert_eq!(zero_amt.reason_code, LIQUIDATION_PREVIEW_INVALID_AMOUNT);
    assert_eq!(zero_amt.max_repay, 5_000);

    client.set_liquidation_grace_period(&3_600);
    let grace_unmarked = client.preview_liquidation(&borrower, &1_000);
    assert!(!grace_unmarked.liquidatable);
    assert_eq!(grace_unmarked.reason_code, LIQUIDATION_PREVIEW_GRACE_PERIOD);
    assert_eq!(client.get_first_unhealthy_timestamp(&borrower), None);

    client.mark_unhealthy(&borrower);
    let grace_active = client.preview_liquidation(&borrower, &1_000);
    assert!(!grace_active.liquidatable);
    assert_eq!(grace_active.reason_code, LIQUIDATION_PREVIEW_GRACE_PERIOD);

    env.ledger().with_mut(|l| l.timestamp += 3_601);

    client.set_pause(&admin, &PauseType::Liquidation, &true, &100);
    let paused_liq = client.preview_liquidation(&borrower, &1_000);
    assert!(!paused_liq.liquidatable);
    assert_eq!(paused_liq.reason_code, LIQUIDATION_PREVIEW_PAUSED);
    client.set_pause(&admin, &PauseType::Liquidation, &false, &0);

    let now = env.ledger().timestamp();
    client.set_oracle_max_age(&asset, &60);
    seed_price(&env, &cid, &asset, 1_000_000_000, now);
    env.ledger().with_mut(|l| l.timestamp += 120);
    let stale = client.preview_liquidation(&borrower, &1_000);
    assert!(!stale.liquidatable);
    assert_eq!(stale.reason_code, LIQUIDATION_PREVIEW_STALE_PRICE);
}
