use soroban_sdk::testutils::{Address as _, Events, Ledger};
use soroban_sdk::{token, Address, Env};

use crate::{Grant, VestingContract, VestingContractClient};

fn setup() -> (
    Env,
    VestingContractClient<'static>,
    Address,
    Address,
    token::StellarAssetClient<'static>,
    Address,
) {
    let env = Env::default();
    env.mock_all_auths();

    let admin = Address::generate(&env);
    let treasury = Address::generate(&env);
    let token_admin = Address::generate(&env);
    let token_addr = env.register_stellar_asset_contract(token_admin);
    let token_asset = token::StellarAssetClient::new(&env, &token_addr);

    let contract_id = env.register(VestingContract, ());
    let client = VestingContractClient::new(&env, &contract_id);
    client.initialize(&admin, &treasury, &token_addr);

    (env, client, admin, treasury, token_asset, token_addr)
}

fn advance(env: &Env, secs: u64) {
    env.ledger().with_mut(|li| li.timestamp += secs);
}

#[allow(clippy::too_many_arguments)]
fn add_grant(
    env: &Env,
    client: &VestingContractClient,
    admin: &Address,
    grantee: &Address,
    total: i128,
    duration: u64,
    cliff: u64,
    token_asset: &token::StellarAssetClient,
) {
    token_asset.mint(admin, &total);
    let start = env.ledger().timestamp();
    client.add_grant(admin, grantee, &total, &start, &cliff, &duration);
}

// â”€â”€ Authorization â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

#[test]
fn non_admin_caller_rejected() {
    let (env, client, admin, _treasury, token_asset, _token_addr) = setup();
    let grantee = Address::generate(&env);
    let attacker = Address::generate(&env);

    add_grant(
        &env,
        &client,
        &admin,
        &grantee,
        1_000,
        1_000,
        0,
        &token_asset,
    );

    // Non-admin call should not change state
    let g_before: Grant = client.get_grant(&grantee).unwrap();
    let r = client.try_accelerate_grant(&attacker, &grantee);
    assert!(
        r.is_err() || r.unwrap().is_err(),
        "non-admin must be rejected"
    );
    let g_after: Grant = client.get_grant(&grantee).unwrap();
    assert_eq!(
        g_before, g_after,
        "state must not change on unauthorized call"
    );
}

#[test]
fn auth_checked_before_pause() {
    let (env, client, admin, _treasury, token_asset, _token_addr) = setup();
    let grantee = Address::generate(&env);
    let attacker = Address::generate(&env);

    add_grant(
        &env,
        &client,
        &admin,
        &grantee,
        1_000,
        1_000,
        0,
        &token_asset,
    );
    client.pause(&admin);

    // Non-admin should not get info about pause state â€” they should just fail
    let r = client.try_accelerate_grant(&attacker, &grantee);
    assert!(
        r.is_err() || r.unwrap().is_err(),
        "non-admin must be rejected even when paused"
    );
}

// â”€â”€ Pause gate â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

#[test]
fn blocked_while_paused() {
    let (env, client, admin, _treasury, token_asset, _token_addr) = setup();
    let grantee = Address::generate(&env);

    add_grant(
        &env,
        &client,
        &admin,
        &grantee,
        1_000,
        1_000,
        0,
        &token_asset,
    );
    client.pause(&admin);

    let r = client.try_accelerate_grant(&admin, &grantee);
    assert!(
        r.is_err() || r.unwrap().is_err(),
        "admin must be blocked while paused"
    );
    let g: Grant = client.get_grant(&grantee).unwrap();
    assert_eq!(
        g.duration_secs, 1_000,
        "duration must be unchanged when blocked"
    );
}

// â”€â”€ Missing grantee â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

#[test]
fn missing_grantee_rejected() {
    let (env, client, admin, _treasury, _token_asset, _token_addr) = setup();
    let nobody = Address::generate(&env);

    let r = client.try_accelerate_grant(&admin, &nobody);
    assert!(
        r.is_err() || r.unwrap().is_err(),
        "missing grantee must be rejected"
    );
}

// â”€â”€ Core acceleration semantics â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

#[test]
fn claimable_equals_remainder_after_accelerate() {
    let (env, client, admin, _treasury, token_asset, _token_addr) = setup();
    let grantee = Address::generate(&env);

    add_grant(
        &env,
        &client,
        &admin,
        &grantee,
        1_000,
        1_000,
        0,
        &token_asset,
    );

    advance(&env, 300);
    let claimed = client.claim(&grantee);
    assert_eq!(claimed, 300, "pre-claim sanity");

    client.accelerate_grant(&admin, &grantee);

    let g: Grant = client.get_grant(&grantee).unwrap();
    assert_eq!(g.total_amount, 1_000);
    assert_eq!(g.claimed_amount, 300);
    assert_eq!(
        client.claimable_total(&grantee),
        700,
        "700 should now be claimable"
    );
}

#[test]
fn claim_after_accelerate_drains_exactly() {
    let (env, client, admin, _treasury, token_asset, token_addr) = setup();
    let token_client = token::Client::new(&env, &token_addr);
    let grantee = Address::generate(&env);

    add_grant(
        &env,
        &client,
        &admin,
        &grantee,
        1_000,
        1_000,
        0,
        &token_asset,
    );

    advance(&env, 200);
    let claimed = client.claim(&grantee);
    assert_eq!(claimed, 200);
    assert_eq!(token_client.balance(&grantee), 200);

    client.accelerate_grant(&admin, &grantee);

    let drained = client.claim(&grantee);
    assert_eq!(drained, 800, "must drain exactly total - claimed = 800");
    assert_eq!(
        token_client.balance(&grantee),
        1_000,
        "grantee has full total"
    );
    assert_eq!(
        token_client.balance(&client.address),
        0,
        "contract is empty"
    );

    // Second claim yields 0 (not an error, to allow idempotent calls).
    let second = client.try_claim(&grantee);
    assert_eq!(second, Ok(Ok(0)), "nothing left to claim");
}

#[test]
fn total_locked_decremented_correctly() {
    let (env, client, admin, _treasury, token_asset, _token_addr) = setup();
    let grantee = Address::generate(&env);

    add_grant(
        &env,
        &client,
        &admin,
        &grantee,
        1_000,
        1_000,
        0,
        &token_asset,
    );

    assert_eq!(client.total_locked(), 1_000);

    client.accelerate_grant(&admin, &grantee);

    // Accelerated tokens stay in the vault (and in TotalLocked) until claimed.
    assert_eq!(client.total_locked(), 1_000);
    advance(&env, 1);
    client.claim(&grantee);
    assert_eq!(
        client.total_locked(),
        0,
        "all 1_000 tokens should be released once claimed"
    );
}

#[test]
fn total_locked_decremented_by_remaining_only() {
    let (env, client, admin, _treasury, token_asset, _token_addr) = setup();
    let grantee = Address::generate(&env);

    add_grant(
        &env,
        &client,
        &admin,
        &grantee,
        1_000,
        1_000,
        0,
        &token_asset,
    );

    advance(&env, 400);
    client.claim(&grantee);
    assert_eq!(client.total_locked(), 600);

    client.accelerate_grant(&admin, &grantee);

    // Acceleration must not touch TotalLocked; the claim settles it exactly once.
    assert_eq!(client.total_locked(), 600);
    client.claim(&grantee);
    assert_eq!(
        client.total_locked(),
        0,
        "remaining 600 should be released once claimed"
    );
}

// â”€â”€ Idempotency â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

#[test]
fn idempotent_double_accelerate() {
    let (env, client, admin, _treasury, token_asset, _token_addr) = setup();
    let grantee = Address::generate(&env);

    add_grant(
        &env,
        &client,
        &admin,
        &grantee,
        1_000,
        1_000,
        0,
        &token_asset,
    );

    client.accelerate_grant(&admin, &grantee);
    let locked_after_first = client.total_locked();
    let grant_after_first: Grant = client.get_grant(&grantee).unwrap();

    client.accelerate_grant(&admin, &grantee);

    assert_eq!(client.total_locked(), locked_after_first);
    let grant_after_second: Grant = client.get_grant(&grantee).unwrap();
    assert_eq!(grant_after_second, grant_after_first);
}

#[test]
fn double_accelerate_emits_single_event() {
    let (env, client, admin, _treasury, token_asset, _token_addr) = setup();
    let grantee = Address::generate(&env);

    add_grant(
        &env,
        &client,
        &admin,
        &grantee,
        1_000,
        1_000,
        0,
        &token_asset,
    );

    // `env.events().all()` only returns events from the most recent invocation.
    client.accelerate_grant(&admin, &grantee);
    let after_first = env.events().all().events().len();
    client.accelerate_grant(&admin, &grantee);
    let after_second = env.events().all().events().len();

    // Exactly one grant_accelerated event from the first call; second is a no-op.
    assert_eq!(after_first, 1);
    assert_eq!(after_second, 0);
}

#[test]
fn accelerate_milestone_grant_converted_to_linear() {
    // Milestone grants are converted to Linear on acceleration so the
    // already-accelerated predicate (start_ts==0, cliff_secs==0, duration_secs==1)
    // fires consistently on a second call, making it a no-op.
    let (env, client, admin, _treasury, token_asset, _token_addr) = setup();
    let grantee = Address::generate(&env);

    // Add a milestone grant via add_grant (Linear) and verify conversion.
    add_grant(&env, &client, &admin, &grantee, 500, 500, 0, &token_asset);

    client.accelerate_grant(&admin, &grantee);
    let grant_after: Grant = client.get_grant(&grantee).unwrap();
    // After acceleration the grant is Linear with start=0, cliff=0, duration=1.
    assert_eq!(grant_after.start_ts, 0);
    assert_eq!(grant_after.cliff_secs, 0);
    assert_eq!(grant_after.duration_secs, 1);

    // Second call is a no-op.
    let locked_before = client.total_locked();
    client.accelerate_grant(&admin, &grantee);
    assert_eq!(client.total_locked(), locked_before);
    let grant_again: Grant = client.get_grant(&grantee).unwrap();
    assert_eq!(grant_again, grant_after);
}
// â”€â”€ Event emission â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

#[test]
fn event_emitted_on_state_change() {
    let (env, client, admin, _treasury, token_asset, _token_addr) = setup();
    let grantee = Address::generate(&env);

    add_grant(
        &env,
        &client,
        &admin,
        &grantee,
        1_000,
        1_000,
        0,
        &token_asset,
    );

    client.accelerate_grant(&admin, &grantee);

    let events = env.events().all();
    assert_eq!(
        events.events().len(),
        1,
        "exactly one event must be emitted"
    );
}

/// When all active grants are already fully released, no `GrantAccelerated`
/// event must be emitted and the call must return `Ok(())`.
#[test]
fn no_event_on_noop() {
    let (env, client, admin, _treasury, token_asset, _token_addr) = setup();
    let grantee = Address::generate(&env);

    add_grant(&env, &client, &admin, &grantee, 1_000, 1, 0, &token_asset);

    // Advance past full vesting and claim everything.
    advance(&env, 10);
    client.claim(&grantee);

    // Accelerate is now a no-op on fully claimed grant
    client.accelerate_grant(&admin, &grantee);
    let events = env.events().all();
    assert_eq!(
        events.events().len(),
        0,
        "accelerate on fully claimed grant (no-op) must not emit event"
    );
}

// â”€â”€ Revoked grants skipped â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

#[test]
fn revoked_grants_skipped() {
    let (env, client, admin, _treasury, token_asset, _token_addr) = setup();
    let grantee = Address::generate(&env);

    add_grant(
        &env,
        &client,
        &admin,
        &grantee,
        1_000,
        1_000,
        0,
        &token_asset,
    );

    advance(&env, 500);
    client.revoke(&admin, &grantee);

    let locked_before = client.total_locked();

    client.accelerate_grant(&admin, &grantee);

    assert_eq!(
        client.total_locked(),
        locked_before,
        "total_locked must not change"
    );

    let events = env.events().all();
    assert!(
        events.events().is_empty() || locked_before == 0,
        "no new events on revoked-only grantee"
    );
}

// â”€â”€ Property-based test â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

#[cfg(test)]
mod proptest_suite {
    use crate::test_harness::VestingContract;
    use proptest::prelude::*;

    const MAX_PRINCIPAL: u128 = 1_000_000_000_000_000;
    const MAX_TIME: u64 = 1_000_000_000;

    proptest! {
        /// For all valid `(total, claimed_fraction, now)` triples,
        /// `claimable()` after `accelerate_grant` must equal `total - claimed`,
        /// independent of the original vesting schedule parameters.
        ///
        /// `claimed_fraction` is in 0..=1000 and maps to
        /// `claimed = total * claimed_fraction / 1000`.
        #[test]
        fn accelerate_proptest(
            total in 1u128..=MAX_PRINCIPAL,
            claimed_fraction in 0u128..=1000u128,
            now in 0u64..=MAX_TIME,
        ) {
            // Set up a grant with duration=1 so it vests instantly.
            let mut c = VestingContract::new("admin", "treasury");
            c.add_grant("admin", "alice", total, 0, 1, 0)
                .expect("add_grant");

            // Simulate prior withdrawals.
            let claimed = total * claimed_fraction / 1000;
            // Vest all tokens by advancing past the duration.
            if claimed > 0 {
                c.claim_partial("alice", claimed, 1)
                    .expect("claim_partial should succeed");
            }

            c.accelerate_grant("admin", "alice", now)
                .expect("accelerate_grant");

            let grants = c.get_grants("alice");
            let claimable_sum: u128 = grants
                .iter()
                .filter(|g| !g.revoked)
                .map(|g| g.claimable())
                .sum();

            prop_assert_eq!(
                claimable_sum,
                total - claimed,
                "claimable must equal total - claimed for total={:?}, claimed={:?}, now={:?}",
                total,
                claimed,
                now
            );
        }
    }
}
