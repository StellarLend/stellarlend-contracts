use crate::{VestingContract, VestingContractClient, VestingError, VestingSchedule};
use soroban_sdk::{
    testutils::{Address as _, Ledger},
    token, Address, Env,
};

fn setup() -> (
    Env,
    VestingContractClient<'static>,
    Address,
    Address,
    Address,
    token::Client<'static>,
    token::StellarAssetClient<'static>,
) {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(1_000_000);

    let admin = Address::generate(&env);
    let treasury = Address::generate(&env);

    let token_admin = Address::generate(&env);
    let token_address = env
        .register_stellar_asset_contract_v2(token_admin)
        .address();
    let token = token::Client::new(&env, &token_address);
    let token_asset = token::StellarAssetClient::new(&env, &token_address);

    let contract_id = env.register(VestingContract, ());
    let client = VestingContractClient::new(&env, &contract_id);
    client.initialize(&admin, &treasury, &token_address);

    let grantee = Address::generate(&env);

    (env, client, admin, treasury, grantee, token, token_asset)
}

/// Mint and create a periodic grant of 1_000 tokens over 1_000 seconds in
/// 10 steps of 100 seconds each (100 tokens per step).
fn create_default_grant(
    _env: &Env,
    client: &VestingContractClient<'_>,
    admin: &Address,
    grantee: &Address,
    token_asset: &token::StellarAssetClient<'_>,
    start: u64,
    cliff: u64,
) {
    token_asset.mint(admin, &1_000);
    client.create_periodic_grant(admin, grantee, &1_000, &start, &cliff, &1_000, &100);
}

#[test]
fn periodic_nothing_before_cliff() {
    let (env, client, admin, _treasury, grantee, _token, token_asset) = setup();
    let start = 2_000;
    let cliff = 300;
    create_default_grant(&env, &client, &admin, &grantee, &token_asset, start, cliff);

    // Just before the cliff the schedule is still gated at zero.
    assert_eq!(client.vested_at(&grantee, &(start + cliff - 1)), 0);
    assert_eq!(client.vested_at(&grantee, &(start + 100)), 0);
    // At the cliff the elapsed periods since `start` become visible.
    assert_eq!(client.vested_at(&grantee, &(start + cliff)), 300);
}

#[test]
fn periodic_steps_at_boundaries() {
    let (env, client, admin, _treasury, grantee, _token, token_asset) = setup();
    let start = 2_000;
    let cliff = 100;
    create_default_grant(&env, &client, &admin, &grantee, &token_asset, start, cliff);

    // At the cliff boundary one period (100 tokens) is already complete.
    assert_eq!(client.vested_at(&grantee, &(start + 100)), 100);
    // Before the next boundary the amount stays flat.
    assert_eq!(client.vested_at(&grantee, &(start + 150)), 100);
    assert_eq!(client.vested_at(&grantee, &(start + 199)), 100);
    // It steps up by exactly one period's share on each boundary.
    assert_eq!(client.vested_at(&grantee, &(start + 200)), 200);
    assert_eq!(client.vested_at(&grantee, &(start + 250)), 200);
    assert_eq!(client.vested_at(&grantee, &(start + 300)), 300);
    assert_eq!(client.vested_at(&grantee, &(start + 500)), 500);
    assert_eq!(client.vested_at(&grantee, &(start + 899)), 800);
    assert_eq!(client.vested_at(&grantee, &(start + 900)), 900);
    assert_eq!(client.vested_at(&grantee, &(start + 1_000)), 1_000);
}

#[test]
fn periodic_full_at_duration() {
    let (env, client, admin, _treasury, grantee, _token, token_asset) = setup();
    let start = 2_000;
    create_default_grant(&env, &client, &admin, &grantee, &token_asset, start, 0);

    assert_eq!(client.vested_at(&grantee, &(start + 999)), 900);
    // Exact final unlock at `start + duration`.
    assert_eq!(client.vested_at(&grantee, &(start + 1_000)), 1_000);
    // And it never exceeds the total after the end.
    assert_eq!(client.vested_at(&grantee, &(start + 10_000)), 1_000);
}

#[test]
fn periodic_revoke_keeps_vested_steps() {
    let (env, client, admin, treasury, grantee, token, token_asset) = setup();
    let start = 2_000;
    let cliff = 100;
    create_default_grant(&env, &client, &admin, &grantee, &token_asset, start, cliff);

    // At start + 550, elapsed = 550 -> 5 completed periods -> 500 vested.
    env.ledger().set_timestamp(start + 550);
    let clawback = client.revoke(&admin, &grantee);
    assert_eq!(clawback, 500);
    assert_eq!(token.balance(&treasury), 500);

    // The grant is frozen at the vested step; time no longer adds tokens.
    env.ledger().set_timestamp(start + 5_000);
    assert_eq!(client.vested_at(&grantee, &(start + 5_000)), 500);
    let claimed = client.claim(&grantee);
    assert_eq!(claimed, 500);
    assert_eq!(token.balance(&grantee), 500);
}

#[test]
fn periodic_accelerate_unlocks_all() {
    let (env, client, admin, _treasury, grantee, token, token_asset) = setup();
    let start = 2_000;
    create_default_grant(&env, &client, &admin, &grantee, &token_asset, start, 100);

    env.ledger().set_timestamp(start + 250);
    client.accelerate_grant(&admin, &grantee);
    let claimed = client.claim(&grantee);
    assert_eq!(claimed, 1_000);
    assert_eq!(token.balance(&grantee), 1_000);
}

#[test]
fn periodic_pause_shifts_schedule() {
    let (env, client, admin, _treasury, grantee, _token, token_asset) = setup();
    let start = env.ledger().timestamp();
    create_default_grant(&env, &client, &admin, &grantee, &token_asset, start, 0);

    // 200 seconds live -> 2 steps vested = 200.
    env.ledger().set_timestamp(start + 200);
    client.pause(&admin);
    // 500 seconds paused must not advance vesting.
    env.ledger().set_timestamp(start + 700);
    assert_eq!(client.vested_at(&grantee, &(start + 700)), 200);
    client.resume(&admin);
    // 100 more live seconds -> one more step = 300.
    assert_eq!(client.vested_at(&grantee, &(start + 800)), 300);
}

#[test]
fn periodic_transfer_preserves_schedule() {
    let (env, client, admin, _treasury, grantee, _token, token_asset) = setup();
    let start = 2_000;
    create_default_grant(&env, &client, &admin, &grantee, &token_asset, start, 0);

    let recipient = Address::generate(&env);
    client.transfer_grant(&admin, &grantee, &recipient);

    let grant = client.get_grant(&recipient).unwrap();
    assert_eq!(grant.schedule, VestingSchedule::Periodic(100));
    assert_eq!(client.vested_at(&recipient, &(start + 450)), 400);
}

#[test]
fn invalid_period_rejected() {
    let (_env, client, admin, _treasury, grantee, token, token_asset) = setup();
    token_asset.mint(&admin, &10_000);
    let initial_admin_balance = token.balance(&admin);
    let start = 2_000;

    // Zero period.
    let res = client.try_create_periodic_grant(&admin, &grantee, &1_000, &start, &0, &1_000, &0);
    assert_eq!(res, Err(Ok(VestingError::ZeroPeriod)));

    // Period larger than duration.
    let res =
        client.try_create_periodic_grant(&admin, &grantee, &1_000, &start, &0, &1_000, &1_200);
    assert_eq!(res, Err(Ok(VestingError::PeriodExceedsDuration)));

    // Period does not divide duration.
    let res = client.try_create_periodic_grant(&admin, &grantee, &1_000, &start, &0, &1_000, &300);
    assert_eq!(res, Err(Ok(VestingError::PeriodNotDivisor)));

    // Zero duration is rejected before the period check.
    let res = client.try_create_periodic_grant(&admin, &grantee, &1_000, &start, &0, &0, &100);
    assert_eq!(res, Err(Ok(VestingError::ZeroDuration)));

    // Cliff beyond duration.
    let res =
        client.try_create_periodic_grant(&admin, &grantee, &1_000, &start, &1_100, &1_000, &100);
    assert_eq!(res, Err(Ok(VestingError::CliffExceedsDuration)));

    // No tokens moved and no grant was stored by any rejected call.
    assert_eq!(token.balance(&admin), initial_admin_balance);
    assert_eq!(token.balance(&client.address), 0);
    assert!(client.get_grants(&grantee).is_empty());
}

#[test]
fn periodic_grant_created_with_periodic_schedule() {
    let (env, client, admin, _treasury, grantee, _token, token_asset) = setup();
    let start = 2_000;
    create_default_grant(&env, &client, &admin, &grantee, &token_asset, start, 100);

    let grant = client.get_grant(&grantee).unwrap();
    assert_eq!(grant.schedule, VestingSchedule::Periodic(100));
    assert_eq!(grant.total_amount, 1_000);
    assert_eq!(grant.start_ts, start);
    assert_eq!(grant.cliff_secs, 100);
    assert_eq!(grant.duration_secs, 1_000);
    assert_eq!(client.total_locked(), 1_000);
}
