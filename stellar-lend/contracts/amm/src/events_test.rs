//! Tests for versioned AMM contract events (`AmmEventV1` schema).

use soroban_sdk::testutils::{Address as _, Events as _, Ledger as _};
use soroban_sdk::token::StellarAssetClient;
use soroban_sdk::{symbol_short, Address, Bytes, Env, Event, Symbol};

use crate::events::{
    AmmFlashSwapEventV1, AmmFlashSwapRepaidEventV1, AmmLiquidityAddedEventV1,
    AmmLiquidityRemovedEventV1, AmmSwapEventV1, AMM_EVENT_SCHEMA_VERSION,
};
use crate::{AmmContract, AmmContractClient, AmmPoolError};

fn setup_pool(
    env: &Env,
    reserve_a: i128,
    reserve_b: i128,
) -> (Address, AmmContractClient<'_>, Address, Address, Address) {
    env.mock_all_auths();
    env.ledger().with_mut(|li| {
        li.timestamp = 1_700_000_000;
    });

    let pool_id = env.register(AmmContract, ());
    let client = AmmContractClient::new(env, &pool_id);

    let admin = Address::generate(env);
    let token_a = crate::swap_test_util::register_token(env);
    let token_b = crate::swap_test_util::register_token(env);

    client.initialize(&admin, &token_a, &token_b, &30);
    if reserve_a > 0 && reserve_b > 0 {
        StellarAssetClient::new(env, &token_a).mint(&admin, &reserve_a);
        StellarAssetClient::new(env, &token_b).mint(&admin, &reserve_b);
        client.add_liquidity(
            &admin,
            &reserve_a,
            &reserve_b,
            &0,
            &0,
            &0,
            &u64::MAX,
        );
    }

    (pool_id, client, admin, token_a, token_b)
}

#[test]
fn swap_emits_v1_event() {
    let env = Env::default();
    let (pool_id, client, _admin, token_a, token_b) = setup_pool(&env, 100_000, 200_000);
    let trader = crate::swap_test_util::new_trader(&env, &token_a, &token_b);

    // Swap A -> B
    let amount_in_a = 1_000_i128;
    let amount_out_b = client.swap_a_for_b(&trader, &amount_in_a, &0, &u64::MAX);

    let expected_a_to_b = AmmSwapEventV1 {
        schema_version: AMM_EVENT_SCHEMA_VERSION,
        event: symbol_short!("swap"),
        user: trader.clone(),
        pool: pool_id.clone(),
        asset_in: token_a.clone(),
        amount_in: amount_in_a,
        asset_out: token_b.clone(),
        amount_out: amount_out_b,
        timestamp: 1_700_000_000,
    }
    .to_xdr(&env, &pool_id);

    let all_events = env.events().all();
    assert!(
        all_events.events().iter().any(|ev| ev == &expected_a_to_b),
        "swap_a_for_b must emit AmmSwapEventV1"
    );

    // Swap B -> A
    let amount_in_b = 2_000_i128;
    let amount_out_a = client.swap_b_for_a(&trader, &amount_in_b, &0, &u64::MAX);

    let expected_b_to_a = AmmSwapEventV1 {
        schema_version: AMM_EVENT_SCHEMA_VERSION,
        event: symbol_short!("swap"),
        user: trader.clone(),
        pool: pool_id.clone(),
        asset_in: token_b.clone(),
        amount_in: amount_in_b,
        asset_out: token_a.clone(),
        amount_out: amount_out_a,
        timestamp: 1_700_000_000,
    }
    .to_xdr(&env, &pool_id);

    let all_events = env.events().all();
    assert!(
        all_events.events().iter().any(|ev| ev == &expected_b_to_a),
        "swap_b_for_a must emit AmmSwapEventV1"
    );
}

#[test]
fn add_liquidity_emits_v1_event() {
    let env = Env::default();
    let (pool_id, client, _admin, token_a, token_b) = setup_pool(&env, 100_000, 200_000);
    let lp = Address::generate(&env);
    StellarAssetClient::new(&env, &token_a).mint(&lp, &10_000);
    StellarAssetClient::new(&env, &token_b).mint(&lp, &20_000);

    let (amount_a, amount_b, shares_minted) =
        client.add_liquidity(&lp, &10_000, &20_000, &0, &0, &0, &u64::MAX);

    let expected = AmmLiquidityAddedEventV1 {
        schema_version: AMM_EVENT_SCHEMA_VERSION,
        event: Symbol::new(&env, "add_liquidity"),
        user: lp.clone(),
        pool: pool_id.clone(),
        asset_a: token_a.clone(),
        amount_a,
        asset_b: token_b.clone(),
        amount_b,
        shares_minted,
        timestamp: 1_700_000_000,
    }
    .to_xdr(&env, &pool_id);

    let all_events = env.events().all();
    assert!(
        all_events.events().iter().any(|ev| ev == &expected),
        "add_liquidity must emit AmmLiquidityAddedEventV1"
    );
}

#[test]
fn remove_liquidity_emits_v1_event() {
    let env = Env::default();
    let (pool_id, client, admin, token_a, token_b) = setup_pool(&env, 100_000, 200_000);

    let lp_balance = client.get_lp_balance(&admin);
    let burn_shares = lp_balance / 2;
    let (amount_a, amount_b) =
        client.remove_liquidity(&admin, &burn_shares, &0, &0, &u64::MAX);

    let expected = AmmLiquidityRemovedEventV1 {
        schema_version: AMM_EVENT_SCHEMA_VERSION,
        event: Symbol::new(&env, "remove_liquidity"),
        user: admin.clone(),
        pool: pool_id.clone(),
        asset_a: token_a.clone(),
        amount_a,
        asset_b: token_b.clone(),
        amount_b,
        shares_burned: burn_shares,
        timestamp: 1_700_000_000,
    }
    .to_xdr(&env, &pool_id);

    let all_events = env.events().all();
    assert!(
        all_events.events().iter().any(|ev| ev == &expected),
        "remove_liquidity must emit AmmLiquidityRemovedEventV1"
    );
}

#[test]
fn failed_swap_emits_no_event() {
    let env = Env::default();
    let (pool_id, client, _admin, token_a, token_b) = setup_pool(&env, 100_000, 200_000);
    let trader = crate::swap_test_util::new_trader(&env, &token_a, &token_b);

    // Slippage too high -> fails before any state commit or event emission
    let res = client.try_swap_a_for_b(&trader, &1_000, &i128::MAX, &u64::MAX);
    assert_eq!(res, Err(Ok(AmmPoolError::SlippageExceeded)));

    // Only events from the failed call are inspected (env.events().all() resets per invocation)
    let pool_events = env.events().all().filter_by_contract(&pool_id);
    assert!(
        pool_events.events().is_empty(),
        "failed swap must emit no AMM contract events"
    );
}

#[test]
fn flash_swap_and_repay_emit_events() {
    let env = Env::default();
    let (pool_id, client, _admin, token_a, token_b) = setup_pool(&env, 100_000, 200_000);
    let caller = Address::generate(&env);

    let flash_out = 10_000_i128;
    let returned = client.flash_swap_a_for_b(&caller, &flash_out, &Bytes::new(&env));
    assert_eq!(returned, flash_out);

    let expected_flash = AmmFlashSwapEventV1 {
        schema_version: AMM_EVENT_SCHEMA_VERSION,
        event: Symbol::new(&env, "flash_swap"),
        user: caller.clone(),
        pool: pool_id.clone(),
        asset_out: token_b.clone(),
        amount_out: flash_out,
        timestamp: 1_700_000_000,
    }
    .to_xdr(&env, &pool_id);

    let all_events = env.events().all();
    assert!(
        all_events.events().iter().any(|ev| ev == &expected_flash),
        "flash_swap_a_for_b must emit AmmFlashSwapEventV1"
    );

    let repay_in = crate::inverse_swap_in(100_000, 200_000, flash_out, 30).unwrap();
    client.repay_flash_swap(&caller, &repay_in);

    let expected_repay = AmmFlashSwapRepaidEventV1 {
        schema_version: AMM_EVENT_SCHEMA_VERSION,
        event: Symbol::new(&env, "flash_swap_repay"),
        user: caller.clone(),
        pool: pool_id.clone(),
        asset_in: token_a.clone(),
        amount_in: repay_in,
        timestamp: 1_700_000_000,
    }
    .to_xdr(&env, &pool_id);

    let all_events = env.events().all();
    assert!(
        all_events.events().iter().any(|ev| ev == &expected_repay),
        "repay_flash_swap must emit AmmFlashSwapRepaidEventV1"
    );
}
