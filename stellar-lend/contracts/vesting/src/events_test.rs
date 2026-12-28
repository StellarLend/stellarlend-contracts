#![cfg(test)]

use soroban_sdk::{
    testutils::{Address as _, Events as _, Ledger as _},
    token::StellarAssetClient,
    Address, Env, Event as _, Vec,
};

use crate::{
    Claimed, ClaimedPartial, GrantAccelerated, GrantCreated, GrantTransferred, Paused, Resumed,
    Revoked, ScheduleKind, VestingContract, VestingContractClient, VESTING_EVENT_SCHEMA_VERSION,
};

fn setup_env() -> (
    Env,
    Address,
    VestingContractClient<'static>,
    Address,
    Address,
    Address,
) {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(1_000);

    let admin = Address::generate(&env);
    let treasury = Address::generate(&env);
    let token_admin = Address::generate(&env);
    let token_id = env
        .register_stellar_asset_contract_v2(token_admin.clone())
        .address();
    let token_sac = StellarAssetClient::new(&env, &token_id);
    token_sac.mint(&admin, &10_000_000);

    let contract_id = env.register(VestingContract, ());
    let client = VestingContractClient::new(&env, &contract_id);
    client.initialize(&admin, &treasury, &token_id);

    (env, contract_id, client, admin, treasury, token_id)
}

#[test]
fn create_grant_event_has_terms() {
    let (env, contract_id, client, admin, _treasury, _token_id) = setup_env();
    let grantee = Address::generate(&env);

    client.add_grant(&admin, &grantee, &1_000, &1_000, &200, &1_000);

    let events = env.events().all().filter_by_contract(&contract_id);
    let expected = GrantCreated {
        grantee: grantee.clone(),
        schema_version: VESTING_EVENT_SCHEMA_VERSION,
        total_amount: 1_000,
        start_ts: 1_000,
        cliff_secs: 200,
        duration_secs: 1_000,
        schedule_kind: ScheduleKind::Linear,
    }
    .to_xdr(&env, &contract_id);

    assert_eq!(events.events().len(), 1);
    assert_eq!(events.events()[0], expected);

    // Also verify milestone grant creation emits ScheduleKind::Milestone.
    let grantee_ms = Address::generate(&env);
    let mut milestones: Vec<(u64, i128)> = Vec::new(&env);
    milestones.push_back((1_500, 400));
    milestones.push_back((2_000, 1_000));

    client.add_grant_milestone(&admin, &grantee_ms, &1_000, &milestones);

    let ms_events = env.events().all().filter_by_contract(&contract_id);
    let expected_ms = GrantCreated {
        grantee: grantee_ms,
        schema_version: VESTING_EVENT_SCHEMA_VERSION,
        total_amount: 1_000,
        start_ts: 0,
        cliff_secs: 0,
        duration_secs: u64::MAX,
        schedule_kind: ScheduleKind::Milestone,
    }
    .to_xdr(&env, &contract_id);

    assert_eq!(ms_events.events().len(), 1);
    assert_eq!(ms_events.events()[0], expected_ms);
}

#[test]
fn claim_event_has_amount() {
    let (env, contract_id, client, admin, _treasury, _token_id) = setup_env();
    let grantee = Address::generate(&env);

    client.add_grant(&admin, &grantee, &1_000, &1_000, &0, &1_000);

    // Advance halfway through the linear schedule: 500 vested.
    env.ledger().set_timestamp(1_500);
    let claimed = client.claim(&grantee);
    assert_eq!(claimed, 500);

    let events = env.events().all().filter_by_contract(&contract_id);
    let expected = Claimed {
        grantee: grantee.clone(),
        schema_version: VESTING_EVENT_SCHEMA_VERSION,
        amount: 500,
        claimed_total: 500,
    }
    .to_xdr(&env, &contract_id);

    assert_eq!(events.events().len(), 1);
    assert_eq!(events.events()[0], expected);

    // Advance to full vesting: 500 more claimed, 1_000 cumulative.
    env.ledger().set_timestamp(2_000);
    let claimed2 = client.claim(&grantee);
    assert_eq!(claimed2, 500);

    let events2 = env.events().all().filter_by_contract(&contract_id);
    let expected2 = Claimed {
        grantee,
        schema_version: VESTING_EVENT_SCHEMA_VERSION,
        amount: 500,
        claimed_total: 1_000,
    }
    .to_xdr(&env, &contract_id);

    assert_eq!(events2.events().len(), 1);
    assert_eq!(events2.events()[0], expected2);
}

#[test]
fn claim_partial_event_has_amount() {
    let (env, contract_id, client, admin, _treasury, _token_id) = setup_env();
    let grantee = Address::generate(&env);

    client.add_grant(&admin, &grantee, &1_000, &1_000, &0, &1_000);

    // Advance to 60% vested (600 claimable) and claim 250, then 150.
    env.ledger().set_timestamp(1_600);
    let taken1 = client.claim_partial(&grantee, &250);
    assert_eq!(taken1, 250);

    let events1 = env.events().all().filter_by_contract(&contract_id);
    let expected1 = ClaimedPartial {
        grantee: grantee.clone(),
        schema_version: VESTING_EVENT_SCHEMA_VERSION,
        amount: 250,
        claimed_total: 250,
    }
    .to_xdr(&env, &contract_id);

    assert_eq!(events1.events().len(), 1);
    assert_eq!(events1.events()[0], expected1);

    let taken2 = client.claim_partial(&grantee, &150);
    assert_eq!(taken2, 150);

    let events2 = env.events().all().filter_by_contract(&contract_id);
    let expected2 = ClaimedPartial {
        grantee,
        schema_version: VESTING_EVENT_SCHEMA_VERSION,
        amount: 150,
        claimed_total: 400,
    }
    .to_xdr(&env, &contract_id);

    assert_eq!(events2.events().len(), 1);
    assert_eq!(events2.events()[0], expected2);
}

#[test]
fn revoke_event_splits_vested_and_returned() {
    let (env, contract_id, client, admin, _treasury, _token_id) = setup_env();
    let grantee = Address::generate(&env);

    client.add_grant(&admin, &grantee, &1_000, &1_000, &0, &1_000);

    // Advance to 30% vested: 300 kept by grantee, 700 returned to treasury.
    env.ledger().set_timestamp(1_300);
    let clawback = client.revoke(&admin, &grantee);
    assert_eq!(clawback, 700);

    let events = env.events().all().filter_by_contract(&contract_id);
    let expected = Revoked {
        grantee,
        schema_version: VESTING_EVENT_SCHEMA_VERSION,
        vested_kept: 300,
        returned_to_treasury: 700,
    }
    .to_xdr(&env, &contract_id);

    assert_eq!(events.events().len(), 1);
    assert_eq!(events.events()[0], expected);
}

#[test]
fn pause_resume_events() {
    let (env, contract_id, client, admin, _treasury, _token_id) = setup_env();

    env.ledger().set_timestamp(2_000);
    client.pause(&admin);

    let pause_events = env.events().all().filter_by_contract(&contract_id);
    let expected_pause = Paused {
        caller: admin.clone(),
        schema_version: VESTING_EVENT_SCHEMA_VERSION,
        paused_at: 2_000,
    }
    .to_xdr(&env, &contract_id);

    assert_eq!(pause_events.events().len(), 1);
    assert_eq!(pause_events.events()[0], expected_pause);

    env.ledger().set_timestamp(2_350);
    client.resume(&admin);

    let resume_events = env.events().all().filter_by_contract(&contract_id);
    let expected_resume = Resumed {
        caller: admin,
        schema_version: VESTING_EVENT_SCHEMA_VERSION,
        resumed_at: 2_350,
        paused_duration_secs: 350,
        total_paused_secs: 350,
    }
    .to_xdr(&env, &contract_id);

    assert_eq!(resume_events.events().len(), 1);
    assert_eq!(resume_events.events()[0], expected_resume);
}

#[test]
fn accelerate_and_transfer_events() {
    let (env, contract_id, client, admin, _treasury, _token_id) = setup_env();
    let grantee = Address::generate(&env);
    let recipient = Address::generate(&env);

    client.add_grant(&admin, &grantee, &1_000, &1_000, &0, &1_000);

    client.accelerate_grant(&admin, &grantee);
    let accel_events = env.events().all().filter_by_contract(&contract_id);
    let expected_accel = GrantAccelerated {
        grantee: grantee.clone(),
        schema_version: VESTING_EVENT_SCHEMA_VERSION,
        accelerated_amount: 1_000,
    }
    .to_xdr(&env, &contract_id);

    assert_eq!(accel_events.events().len(), 1);
    assert_eq!(accel_events.events()[0], expected_accel);

    client.transfer_grant(&admin, &grantee, &recipient);
    let transfer_events = env.events().all().filter_by_contract(&contract_id);
    let expected_transfer = GrantTransferred {
        from: grantee,
        schema_version: VESTING_EVENT_SCHEMA_VERSION,
        to: recipient,
        grant_count: 1,
        total_amount: 1_000,
    }
    .to_xdr(&env, &contract_id);

    assert_eq!(transfer_events.events().len(), 1);
    assert_eq!(transfer_events.events()[0], expected_transfer);
}
