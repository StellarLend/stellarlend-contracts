use crate::{
    LendingContract, LendingContractClient, LiquidationPreview, PauseType,
    LIQUIDATION_PREVIEW_GRACE_PERIOD, LIQUIDATION_PREVIEW_HEALTHY,
    LIQUIDATION_PREVIEW_INVALID_AMOUNT, LIQUIDATION_PREVIEW_NOT_INITIALIZED,
    LIQUIDATION_PREVIEW_OK, LIQUIDATION_PREVIEW_PAUSED, LIQUIDATION_PREVIEW_STALE_PRICE,
};
use soroban_sdk::{
    testutils::{Address as _, Ledger},
    Address, Env,
};

fn setup() -> (Env, Address, LendingContractClient<'static>, Address, Address, Address, Address) {
    let env = Env::default();
    env.mock_all_auths();
    let contract_id = env.register(LendingContract, ());
    let client = LendingContractClient::new(&env, &contract_id);
    let admin = Address::generate(&env);
    let borrower = Address::generate(&env);
    let liquidator = Address::generate(&env);
    let asset = Address::generate(&env);
    client.initialize(&admin);
    (env, contract_id, client, admin, borrower, liquidator, asset)
}

#[test]
fn preview_matches_execution_across_states() {
    let (env, _cid, client, admin, borrower, liquidator, asset) = setup();

    client.deposit(&borrower, &asset, &8_000);
    client.borrow(&borrower, &asset, &10_000);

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

    let executed_seized = client.liquidate(&liquidator, &borrower, &asset, &asset, &6_000);
    assert_eq!(executed_seized, preview.collateral_seized);

    env.ledger().with_mut(|l| l.timestamp += 86_400);
    let preview2 = client.preview_liquidation(&borrower, &500);
    assert!(preview2.liquidatable);
    assert_eq!(preview2.reason_code, LIQUIDATION_PREVIEW_OK);
    assert_eq!(preview2.repay_used, 500);
    assert_eq!(preview2.collateral_seized, 550);
    assert_eq!(preview2.bonus, 50);

    let executed_seized2 = client.liquidate(&liquidator, &borrower, &asset, &asset, &500);
    assert_eq!(executed_seized2, preview2.collateral_seized);

    client.set_liquidation_incentive_bps(&admin, &5_000);
    let pos = client.get_position(&borrower);
    let preview_cap = client.preview_liquidation(&borrower, &pos.debt);
    assert!(preview_cap.liquidatable);
    assert_eq!(preview_cap.collateral_seized, pos.collateral);
    let executed_cap = client.liquidate(&liquidator, &borrower, &asset, &asset, &pos.debt);
    assert_eq!(executed_cap, preview_cap.collateral_seized);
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

    client.deposit(&borrower, &asset, &20_000);
    client.borrow(&borrower, &asset, &10_000);
    let healthy = client.preview_liquidation(&borrower, &1_000);
    assert!(!healthy.liquidatable);
    assert_eq!(healthy.reason_code, LIQUIDATION_PREVIEW_HEALTHY);

    client.set_liquidation_threshold_bps(&admin, &4_000);

    let zero_amt = client.preview_liquidation(&borrower, &0);
    assert!(!zero_amt.liquidatable);
    assert_eq!(zero_amt.reason_code, LIQUIDATION_PREVIEW_INVALID_AMOUNT);
    assert_eq!(zero_amt.max_repay, 5_000);

    client.set_liquidation_grace_period(&admin, &3_600);
    let grace_unmarked = client.preview_liquidation(&borrower, &1_000);
    assert!(!grace_unmarked.liquidatable);
    assert_eq!(grace_unmarked.reason_code, LIQUIDATION_PREVIEW_GRACE_PERIOD);
    assert_eq!(client.get_first_unhealthy_timestamp(&borrower), None);

    client.mark_unhealthy(&borrower);
    let grace_active = client.preview_liquidation(&borrower, &1_000);
    assert!(!grace_active.liquidatable);
    assert_eq!(grace_active.reason_code, LIQUIDATION_PREVIEW_GRACE_PERIOD);

    env.ledger().with_mut(|l| l.timestamp += 3_601);

    client.pause(&admin, &PauseType::Liquidation, &true);
    let paused_liq = client.preview_liquidation(&borrower, &1_000);
    assert!(!paused_liq.liquidatable);
    assert_eq!(paused_liq.reason_code, LIQUIDATION_PREVIEW_PAUSED);
    client.pause(&admin, &PauseType::Liquidation, &false);

    let debt_asset = Address::generate(&env);
    client.set_valuation_assets(&admin, &asset, &debt_asset);
    client.set_oracle_max_age(&admin, &asset, &60);
    client.set_oracle_max_age(&admin, &debt_asset, &60);
    let now = env.ledger().timestamp();
    client.set_oracle_price(&admin, &asset, &1_000_000, &now);
    client.set_oracle_price(&admin, &debt_asset, &1_000_000, &now);

    env.ledger().with_mut(|l| l.timestamp += 120);
    let stale = client.preview_liquidation(&borrower, &1_000);
    assert!(!stale.liquidatable);
    assert_eq!(stale.reason_code, LIQUIDATION_PREVIEW_STALE_PRICE);
}
