use crate::{
    Grant, VestingContract, VestingContractClient, VestingError, VestingKey, VestingSchedule,
    MAX_GRANTS_PER_GRANTEE, MAX_MILESTONES,
};
use soroban_sdk::{
    testutils::{Address as _, Ledger},
    token, Address, Env, Vec,
};

fn setup() -> (
    Env,
    VestingContractClient<'static>,
    Address,
    Address,
    Address,
    Address,
    token::Client<'static>,
    token::StellarAssetClient<'static>,
) {
    let env = Env::default();
    env.mock_all_auths();
    let admin = Address::generate(&env);
    let treasury = Address::generate(&env);
    let grantee = Address::generate(&env);
    let token_admin = Address::generate(&env);
    let token_address = env
        .register_stellar_asset_contract_v2(token_admin)
        .address();
    let token = token::Client::new(&env, &token_address);
    let token_asset = token::StellarAssetClient::new(&env, &token_address);
    let contract_id = env.register(VestingContract, ());
    let client = VestingContractClient::new(&env, &contract_id);
    client.initialize(&admin, &treasury, &token_address);
    (
        env,
        client,
        contract_id,
        admin,
        treasury,
        grantee,
        token,
        token_asset,
    )
}

fn add_linear_grants(
    client: &VestingContractClient<'static>,
    token_asset: &token::StellarAssetClient<'static>,
    admin: &Address,
    grantee: &Address,
    count: u32,
) {
    token_asset.mint(admin, &(count as i128 * 100));
    for _ in 0..count {
        client.add_grant(admin, grantee, &100, &0, &0, &1_000);
    }
}

fn full_milestone_schedule(env: &Env) -> Vec<(u64, i128)> {
    let mut milestones = Vec::new(env);
    for i in 1..=MAX_MILESTONES {
        milestones.push_back((i as u64, i as i128));
    }
    milestones
}

#[test]
fn add_grant_at_cap_succeeds() {
    let (_env, client, _contract_id, admin, _treasury, grantee, _token, token_asset) = setup();
    add_linear_grants(
        &client,
        &token_asset,
        &admin,
        &grantee,
        MAX_GRANTS_PER_GRANTEE,
    );
    assert_eq!(client.get_grants(&grantee).len(), MAX_GRANTS_PER_GRANTEE);
}

#[test]
fn add_grant_over_cap_rejected_for_all_creation_entrypoints() {
    let (_env, client, _contract_id, admin, _treasury, grantee, token, token_asset) = setup();
    add_linear_grants(
        &client,
        &token_asset,
        &admin,
        &grantee,
        MAX_GRANTS_PER_GRANTEE,
    );
    token_asset.mint(&admin, &300);
    let admin_balance = token.balance(&admin);
    let contract_balance = token.balance(&client.address);

    assert_eq!(
        client.try_add_grant(&admin, &grantee, &100, &0, &0, &1_000),
        Err(Ok(VestingError::TooManyGrants))
    );
    assert_eq!(
        client.try_create_grant(&admin, &grantee, &100, &0, &0, &1_000),
        Err(Ok(VestingError::TooManyGrants))
    );
    assert_eq!(
        client.try_create_periodic_grant(&admin, &grantee, &100, &0, &0, &1_000, &100),
        Err(Ok(VestingError::TooManyGrants))
    );
    assert_eq!(
        client.try_add_grant_milestone(&admin, &grantee, &100, &full_milestone_schedule(&_env),),
        Err(Ok(VestingError::TooManyGrants))
    );

    assert_eq!(client.get_grants(&grantee).len(), MAX_GRANTS_PER_GRANTEE);
    assert_eq!(token.balance(&admin), admin_balance);
    assert_eq!(token.balance(&client.address), contract_balance);
}

#[test]
fn transfer_over_cap_rejected() {
    let (env, client, contract_id, _admin, _treasury, _grantee, _token, _token_asset) = setup();
    let source = Address::generate(&env);
    let destination = Address::generate(&env);
    let mut source_grants = Vec::new(&env);
    for _ in 0..=MAX_GRANTS_PER_GRANTEE {
        source_grants.push_back(Grant {
            grantee: source.clone(),
            total_amount: 1,
            claimed_amount: 0,
            start_ts: 0,
            cliff_secs: 0,
            duration_secs: 1,
            revoked: false,
            schedule: VestingSchedule::Linear,
        });
    }
    env.as_contract(&contract_id, || {
        env.storage()
            .persistent()
            .set(&VestingKey::Grants(source.clone()), &source_grants);
    });

    assert_eq!(
        client.try_transfer_grant(&_admin, &source, &destination),
        Err(Ok(VestingError::TooManyGrants))
    );
    assert_eq!(client.get_grants(&source).len(), MAX_GRANTS_PER_GRANTEE + 1);
    assert!(client.get_grants(&destination).is_empty());
}

#[test]
fn claim_at_cap_within_budget() {
    let (env, client, _contract_id, admin, _treasury, grantee, _token, token_asset) = setup();
    let grant_count = MAX_GRANTS_PER_GRANTEE as i128;
    let amount_per_grant = MAX_MILESTONES as i128;
    token_asset.mint(&admin, &(grant_count * amount_per_grant));
    let milestones = full_milestone_schedule(&env);

    for _ in 0..MAX_GRANTS_PER_GRANTEE {
        client.add_grant_milestone(&admin, &grantee, &amount_per_grant, &milestones);
    }
    env.ledger().set_timestamp(MAX_MILESTONES as u64 + 1);

    let mut budget = env.cost_estimate().budget();
    budget.reset_default();
    let claimed = client.claim(&grantee);
    let cpu = budget.cpu_instruction_cost();
    let memory = budget.memory_bytes_cost();

    assert_eq!(claimed, grant_count * amount_per_grant);
    assert!(cpu > 0, "claim CPU cost must be metered");
    assert!(
        cpu < 100_000_000,
        "claim CPU cost {cpu} exceeds the default Soroban limit"
    );
    assert!(
        memory < 40_000_000,
        "claim memory cost {memory} exceeds the default Soroban limit"
    );
    std::println!(
        "claim at cap ({} grants x {} milestones): CPU {cpu}, memory {memory}",
        MAX_GRANTS_PER_GRANTEE,
        MAX_MILESTONES
    );
}
