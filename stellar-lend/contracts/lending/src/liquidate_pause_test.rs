#[cfg(test)]
mod liquidate_pause_tests {
    use crate::{
        liquidate_transfer_test::MockToken, liquidate_transfer_test::MockTokenClient,
        rounding_strategy::SECONDS_PER_YEAR, test_helpers::collateral_for, EmergencyState,
        LendingContract, LendingContractClient, LendingError, PauseType,
    };
    use soroban_sdk::{
        testutils::{Address as _, Ledger},
        Address, Env,
    };

    fn setup() -> (
        Env,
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
        MockTokenClient::new(&env, &debt_asset).mint(&liquidator, &1_000_000);
        MockTokenClient::new(&env, &collateral_asset).mint(&contract_id, &1_000_000);
        // configure a simple asset
        let asset = Address::generate(&env);
        client.set_asset_params(
            &admin,
            &asset,
            &7500,
            &8000,
            &1_000_000_000_000i128,
            &0i128,
            &0i128,
        );
        // Make the borrower unhealthy: open debt 80 backed by enough collateral
        // for the 75% max-LTV borrow check, withdraw down to the 80%
        // liquidation-threshold boundary (100 collateral, HF = 1.0), then let
        // a year of interest accrual push debt past that threshold.
        let initial_col = collateral_for(80);
        client.deposit(&borrower, &initial_col);
        client.borrow(&borrower, &80);
        client.withdraw(&borrower, &(initial_col - 100));
        let mut info = env.ledger().get();
        info.timestamp = info.timestamp.saturating_add(SECONDS_PER_YEAR);
        info.sequence_number = info.sequence_number.saturating_add(1);
        env.ledger().set(info);
        (
            env,
            client,
            admin,
            borrower,
            liquidator,
            debt_asset,
            collateral_asset,
        )
    }

    #[test]
    fn liquidate_blocked_when_global_pause() {
        let (_env, client, admin, borrower, liquidator, debt_asset, collateral_asset) = setup();
        client.set_pause(&admin, &PauseType::All, &true, &u32::MAX);
        assert_eq!(
            client.try_liquidate(&liquidator, &borrower, &debt_asset, &collateral_asset, &100),
            Err(Ok(LendingError::Unauthorized))
        );
    }

    #[test]
    fn liquidate_blocked_when_liquidation_pause_granular() {
        let (_env, client, admin, borrower, liquidator, debt_asset, collateral_asset) = setup();
        client.set_pause(&admin, &PauseType::Liquidation, &true, &u32::MAX);
        assert_eq!(
            client.try_liquidate(&liquidator, &borrower, &debt_asset, &collateral_asset, &100),
            Err(Ok(LendingError::Unauthorized))
        );
    }

    #[test]
    fn liquidate_allowed_in_recovery() {
        let (_env, client, admin, borrower, liquidator, debt_asset, collateral_asset) = setup();
        client.set_emergency_state(&admin, &EmergencyState::Recovery);
        client.set_pause(&admin, &PauseType::All, &false, &0);
        let res =
            client.try_liquidate(&liquidator, &borrower, &debt_asset, &collateral_asset, &100);
        assert!(res.is_ok());
    }

    #[test]
    fn liquidate_allowed_in_shutdown() {
        let (_env, client, admin, borrower, liquidator, debt_asset, collateral_asset) = setup();
        client.set_emergency_state(&admin, &EmergencyState::Shutdown);
        let res =
            client.try_liquidate(&liquidator, &borrower, &debt_asset, &collateral_asset, &100);
        assert!(res.is_ok(), "liquidation must be allowed during Shutdown");
    }
}
