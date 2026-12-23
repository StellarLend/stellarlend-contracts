//! Emergency state machine: authorization and lifecycle test matrix.
//!
//! | Role      | Shutdown | Recovery | Normal |
//! |-----------|----------|----------|--------|
//! | Admin     | ✅       | ✅       | ✅     |
//! | Guardian  | ✅       | ❌       | ❌     |
//! | Random    | ❌       | ❌       | ❌     |
//!
//! | State      | Deposit | Borrow | Repay | Withdraw |
//! |------------|---------|--------|-------|----------|
//! | Normal     | ✅      | ✅     | ✅    | ✅       |
//! | Shutdown   | ❌      | ❌     | ❌    | ❌       |
//! | Recovery   | ❌      | ❌     | ✅    | ✅       |
//!
//! Note: `liquidate` does not call `check_emergency_status` and is therefore
//! not gated by emergency state. See the dedicated test below.

use crate::{
    debt::DebtPosition, DataKey, EmergencyState, EmergencyStateChangedEvent, LendingContract,
    LendingContractClient, LendingError,
};
use soroban_sdk::{
    events::Event,
    testutils::{Address as _, Events, MockAuth, MockAuthInvoke},
    Address, Env, IntoVal,
};

// ─── Setup helpers ────────────────────────────────────────────────────────────

/// Returns `(env, client, contract_id, admin, guardian, user)` with `mock_all_auths` active.
fn setup_with_guardian() -> (
    Env,
    LendingContractClient<'static>,
    Address,
    Address,
    Address,
    Address,
) {
    let env = Env::default();
    env.mock_all_auths();
    let cid = env.register(LendingContract, ());
    let client = LendingContractClient::new(&env, &cid);
    let admin = Address::generate(&env);
    let guardian = Address::generate(&env);
    let user = Address::generate(&env);
    client.initialize(&admin);
    client.set_guardian(&guardian);
    (env, client, cid, admin, guardian, user)
}

/// Returns `(env, client, contract_id, admin, user)` with no guardian configured.
fn setup_no_guardian() -> (
    Env,
    LendingContractClient<'static>,
    Address,
    Address,
    Address,
) {
    let env = Env::default();
    env.mock_all_auths();
    let cid = env.register(LendingContract, ());
    let client = LendingContractClient::new(&env, &cid);
    let admin = Address::generate(&env);
    let user = Address::generate(&env);
    client.initialize(&admin);
    (env, client, cid, admin, user)
}

/// Replaces the current mock auth with exactly one entry for `set_emergency_state`.
/// Any `require_auth` call for an address NOT in this list will panic.
fn mock_only_for_state_transition(
    env: &Env,
    cid: &Address,
    caller: &Address,
    state: EmergencyState,
) {
    env.mock_auths(&[MockAuth {
        address: caller,
        invoke: &MockAuthInvoke {
            contract: cid,
            fn_name: "set_emergency_state",
            args: (caller.clone(), state).into_val(env),
            sub_invokes: &[],
        },
    }]);
}

// ─── Auth matrix: admin ───────────────────────────────────────────────────────

/// Admin may transition to Shutdown whether or not a guardian is configured.
#[test]
fn admin_can_set_shutdown() {
    let (env, client, cid, admin, _user) = setup_no_guardian();
    mock_only_for_state_transition(&env, &cid, &admin, EmergencyState::Shutdown);
    client.set_emergency_state(&admin, &EmergencyState::Shutdown);
}

/// Admin may transition to Recovery.
#[test]
fn admin_can_set_recovery() {
    let (env, client, cid, admin, _guardian, _user) = setup_with_guardian();
    mock_only_for_state_transition(&env, &cid, &admin, EmergencyState::Recovery);
    client.set_emergency_state(&admin, &EmergencyState::Recovery);
}

/// Admin may transition through Shutdown and back to Normal when no guardian
/// is configured (admin is the Shutdown fallback in that case).
#[test]
fn admin_can_set_normal() {
    let (env, client, cid, admin, _user) = setup_no_guardian();
    mock_only_for_state_transition(&env, &cid, &admin, EmergencyState::Shutdown);
    client.set_emergency_state(&admin, &EmergencyState::Shutdown);
    mock_only_for_state_transition(&env, &cid, &admin, EmergencyState::Normal);
    client.set_emergency_state(&admin, &EmergencyState::Normal);
}

#[test]
fn emergency_state_getter_tracks_transitions() {
    let (_env, client, _cid, admin, _guardian, _user) = setup_with_guardian();

    assert_eq!(client.get_emergency_state(), Some(EmergencyState::Normal));

    client.set_emergency_state(&admin, &EmergencyState::Shutdown);
    assert_eq!(client.get_emergency_state(), Some(EmergencyState::Shutdown));

    client.set_emergency_state(&admin, &EmergencyState::Recovery);
    assert_eq!(client.get_emergency_state(), Some(EmergencyState::Recovery));

    client.set_emergency_state(&admin, &EmergencyState::Normal);
    assert_eq!(client.get_emergency_state(), Some(EmergencyState::Normal));
}

#[test]
fn emergency_state_getter_returns_none_before_initialization() {
    let env = Env::default();
    let cid = env.register(LendingContract, ());
    let client = LendingContractClient::new(&env, &cid);

    assert_eq!(client.get_emergency_state(), None);
}

// ─── Auth matrix: guardian ────────────────────────────────────────────────────

/// Guardian may trigger Shutdown; this is the fast-halt path.
#[test]
fn guardian_can_set_shutdown() {
    let (env, client, cid, _admin, guardian, _user) = setup_with_guardian();
    mock_only_for_state_transition(&env, &cid, &guardian, EmergencyState::Shutdown);
    client.set_emergency_state(&guardian, &EmergencyState::Shutdown);
}

/// Guardian cannot set Recovery; only the admin can lift an emergency.
#[test]
#[should_panic]
fn guardian_cannot_set_recovery() {
    let (env, client, cid, _admin, guardian, _user) = setup_with_guardian();
    // The guardian is authenticated, but is not authorized to enter Recovery.
    mock_only_for_state_transition(&env, &cid, &guardian, EmergencyState::Recovery);
    client.set_emergency_state(&guardian, &EmergencyState::Recovery);
}

/// Guardian cannot set Normal; only the admin can return to full operation.
#[test]
#[should_panic]
fn guardian_cannot_set_normal() {
    let (env, client, cid, _admin, guardian, _user) = setup_with_guardian();
    mock_only_for_state_transition(&env, &cid, &guardian, EmergencyState::Normal);
    client.set_emergency_state(&guardian, &EmergencyState::Normal);
}

// ─── Auth matrix: random address ─────────────────────────────────────────────

/// A random address that is neither admin nor guardian cannot trigger Shutdown.
#[test]
#[should_panic]
fn random_cannot_set_shutdown() {
    let (env, client, cid, _admin, _guardian, _user) = setup_with_guardian();
    let random = Address::generate(&env);
    // random's auth is mocked, but the contract will require guardian or admin auth.
    mock_only_for_state_transition(&env, &cid, &random, EmergencyState::Shutdown);
    client.set_emergency_state(&random, &EmergencyState::Shutdown);
}

/// A random address cannot set Recovery.
#[test]
#[should_panic]
fn random_cannot_set_recovery() {
    let (env, client, cid, _admin, _guardian, _user) = setup_with_guardian();
    let random = Address::generate(&env);
    mock_only_for_state_transition(&env, &cid, &random, EmergencyState::Recovery);
    client.set_emergency_state(&random, &EmergencyState::Recovery);
}

/// A random address cannot set Normal.
#[test]
#[should_panic]
fn random_cannot_set_normal() {
    let (env, client, cid, _admin, _guardian, _user) = setup_with_guardian();
    let random = Address::generate(&env);
    mock_only_for_state_transition(&env, &cid, &random, EmergencyState::Normal);
    client.set_emergency_state(&random, &EmergencyState::Normal);
}

// ─── Edge case: no guardian configured ───────────────────────────────────────

/// When no guardian is set the admin is the fallback caller for Shutdown.
#[test]
fn no_guardian_admin_can_set_shutdown() {
    let (env, client, cid, admin, _user) = setup_no_guardian();
    mock_only_for_state_transition(&env, &cid, &admin, EmergencyState::Shutdown);
    client.set_emergency_state(&admin, &EmergencyState::Shutdown);
}

/// When no guardian is set a random address still cannot trigger Shutdown.
#[test]
#[should_panic]
fn no_guardian_random_cannot_set_shutdown() {
    let (env, client, cid, _admin, _user) = setup_no_guardian();
    let random = Address::generate(&env);
    // No guardian → admin required; random's auth will not satisfy admin.require_auth().
    mock_only_for_state_transition(&env, &cid, &random, EmergencyState::Shutdown);
    client.set_emergency_state(&random, &EmergencyState::Shutdown);
}

// ─── Lifecycle matrix: Shutdown blocks all user operations ───────────────────

/// Deposit is blocked in Shutdown state.
#[test]
fn shutdown_blocks_deposit() {
    let (_env, client, _cid, _admin, _guardian, user) = setup_with_guardian();
    client.set_emergency_state(&client.get_admin().unwrap(), &EmergencyState::Shutdown);
    assert_eq!(
        client.try_deposit(&user, &100),
        Err(Ok(LendingError::OperationDisabledDuringShutdown))
    );
}

/// Withdraw is blocked in Shutdown state.
#[test]
fn shutdown_blocks_withdraw() {
    let (_env, client, _cid, _admin, _guardian, user) = setup_with_guardian();
    client.deposit(&user, &100);
    client.set_emergency_state(&client.get_admin().unwrap(), &EmergencyState::Shutdown);
    assert_eq!(
        client.try_withdraw(&user, &10),
        Err(Ok(LendingError::OperationDisabledDuringShutdown))
    );
}

/// Borrow is blocked in Shutdown state.
#[test]
fn shutdown_blocks_borrow() {
    let (_env, client, _cid, _admin, _guardian, user) = setup_with_guardian();
    client.set_emergency_state(&client.get_admin().unwrap(), &EmergencyState::Shutdown);
    assert_eq!(
        client.try_borrow(&user, &50),
        Err(Ok(LendingError::OperationDisabledDuringShutdown))
    );
}

/// Repay is blocked in Shutdown state.
#[test]
fn shutdown_blocks_repay() {
    let (_env, client, _cid, _admin, _guardian, user) = setup_with_guardian();
    client.deposit(&user, &250);
    client.borrow(&user, &100);
    client.set_emergency_state(&client.get_admin().unwrap(), &EmergencyState::Shutdown);
    assert_eq!(
        client.try_repay(&user, &10),
        Err(Ok(LendingError::OperationDisabledDuringShutdown))
    );
}

/// `liquidate` does not call `check_emergency_status` and therefore proceeds
/// even in Shutdown. This allows liquidators to close underwater positions
/// and maintain protocol solvency during a halt.
///
/// hf = collateral(100) * 8_000 / debt(200) = 4_000 < 10_000 → unhealthy
#[test]
fn shutdown_does_not_block_liquidation() {
    let (env, client, cid, _admin, _guardian, user) = setup_with_guardian();
    let debt_asset = env.register(crate::liquidate_transfer_test::MockToken, ());
    let collateral_asset = env.register(crate::liquidate_transfer_test::MockToken, ());
    let debt_token = crate::liquidate_transfer_test::MockTokenClient::new(&env, &debt_asset);
    let collateral_token =
        crate::liquidate_transfer_test::MockTokenClient::new(&env, &collateral_asset);
    let liquidator = Address::generate(&env);
    debt_token.mint(&liquidator, &1000);
    collateral_token.mint(&cid, &1000);
    env.as_contract(&cid, || {
        env.storage()
            .persistent()
            .set(&DataKey::Collateral(user.clone()), &100i128);
        env.storage().persistent().set(
            &DataKey::Debt(user.clone()),
            &DebtPosition {
                principal: 200,
                borrow_index_snapshot: 0,
                last_update: env.ledger().timestamp(),
            },
        );
    });
    client.set_emergency_state(&client.get_admin().unwrap(), &EmergencyState::Shutdown);
    let result = client.try_liquidate(&liquidator, &user, &debt_asset, &collateral_asset, &100);
    assert!(
        result.is_ok(),
        "liquidation should not be blocked by Shutdown (no check_emergency_status call)"
    );
}

// ─── Lifecycle matrix: Recovery blocks new positions ─────────────────────────

/// Deposit is blocked in Recovery; users may only unwind positions.
#[test]
fn recovery_blocks_deposit() {
    let (_env, client, _cid, _admin, _guardian, user) = setup_with_guardian();
    client.set_emergency_state(&client.get_admin().unwrap(), &EmergencyState::Recovery);
    assert_eq!(
        client.try_deposit(&user, &100),
        Err(Ok(LendingError::ActionBlockedInRecovery))
    );
}

/// Borrow is blocked in Recovery; no new debt may be taken.
#[test]
fn recovery_blocks_borrow() {
    let (_env, client, _cid, _admin, _guardian, user) = setup_with_guardian();
    client.set_emergency_state(&client.get_admin().unwrap(), &EmergencyState::Recovery);
    assert_eq!(
        client.try_borrow(&user, &50),
        Err(Ok(LendingError::ActionBlockedInRecovery))
    );
}

// ─── Lifecycle matrix: Recovery allows unwind operations ─────────────────────

/// Repay is allowed in Recovery to let borrowers reduce their debt.
#[test]
fn recovery_allows_repay() {
    let (_env, client, _cid, _admin, _guardian, user) = setup_with_guardian();
    client.deposit(&user, &250);
    client.borrow(&user, &100);
    client.set_emergency_state(&client.get_admin().unwrap(), &EmergencyState::Recovery);
    let remaining = client.repay(&user, &40);
    assert_eq!(remaining, 60);
}

/// Withdraw is allowed in Recovery to let depositors reclaim collateral.
#[test]
fn recovery_allows_withdraw() {
    let (_env, client, _cid, _admin, _guardian, user) = setup_with_guardian();
    client.deposit(&user, &200);
    client.set_emergency_state(&client.get_admin().unwrap(), &EmergencyState::Recovery);
    let remaining = client.withdraw(&user, &50);
    assert_eq!(remaining, 150);
}

// ─── Lifecycle matrix: Normal allows all operations ──────────────────────────

/// In Normal state every user-facing operation succeeds.
#[test]
fn normal_allows_all_operations() {
    let (_env, client, _cid, _admin, _guardian, user) = setup_with_guardian();

    let bal = client.deposit(&user, &500);
    assert_eq!(bal, 500);

    let debt = client.borrow(&user, &100);
    assert_eq!(debt, 100);

    let after_repay = client.repay(&user, &50);
    assert_eq!(after_repay, 50);

    let after_withdraw = client.withdraw(&user, &100);
    assert_eq!(after_withdraw, 400);
}

// ─── Event emission ───────────────────────────────────────────────────────────

/// `EmergencyStateChangedEvent` is emitted with `old_state = Normal` and
/// `new_state = Shutdown` when transitioning from the default state.
///
/// Uses `Event::to_xdr` (available with the `testutils` feature) for an
/// XDR-level comparison that is robust against host-object identity issues.
#[test]
fn set_shutdown_emits_event_with_correct_states() {
    let (env, client, cid, _admin, _guardian, _user) = setup_with_guardian();

    client.set_emergency_state(&client.get_admin().unwrap(), &EmergencyState::Shutdown);

    assert_eq!(
        env.events().all(),
        [EmergencyStateChangedEvent {
            caller: client.get_admin().unwrap(),
            old_state: EmergencyState::Normal,
            new_state: EmergencyState::Shutdown,
        }
        .to_xdr(&env, &cid)],
        "event should have old_state=Normal, new_state=Shutdown"
    );
}

/// `EmergencyStateChangedEvent` is emitted with correct states when
/// transitioning to Recovery.
#[test]
fn set_recovery_emits_event_with_correct_states() {
    let (env, client, cid, _admin, _guardian, _user) = setup_with_guardian();

    client.set_emergency_state(&client.get_admin().unwrap(), &EmergencyState::Recovery);

    assert_eq!(
        env.events().all(),
        [EmergencyStateChangedEvent {
            caller: client.get_admin().unwrap(),
            old_state: EmergencyState::Normal,
            new_state: EmergencyState::Recovery,
        }
        .to_xdr(&env, &cid)],
    );
}

/// Each state transition in a Shutdown → Recovery → Normal cycle emits exactly
/// one `EmergencyStateChangedEvent` with the correct old and new state values.
///
/// `env.events().all()` returns events from the **last contract invocation**,
/// so we assert after each individual `set_emergency_state` call.
#[test]
fn full_cycle_emits_three_events_with_correct_transitions() {
    let (env, client, cid, _admin, _guardian, _user) = setup_with_guardian();

    // Normal → Shutdown
    client.set_emergency_state(&client.get_admin().unwrap(), &EmergencyState::Shutdown);
    assert_eq!(
        env.events().all(),
        [EmergencyStateChangedEvent {
            caller: client.get_admin().unwrap(),
            old_state: EmergencyState::Normal,
            new_state: EmergencyState::Shutdown,
        }
        .to_xdr(&env, &cid)],
        "Normal→Shutdown event"
    );

    // Shutdown → Recovery
    client.set_emergency_state(&client.get_admin().unwrap(), &EmergencyState::Recovery);
    assert_eq!(
        env.events().all(),
        [EmergencyStateChangedEvent {
            caller: client.get_admin().unwrap(),
            old_state: EmergencyState::Shutdown,
            new_state: EmergencyState::Recovery,
        }
        .to_xdr(&env, &cid)],
        "Shutdown→Recovery event"
    );

    // Recovery → Normal
    client.set_emergency_state(&client.get_admin().unwrap(), &EmergencyState::Normal);
    assert_eq!(
        env.events().all(),
        [EmergencyStateChangedEvent {
            caller: client.get_admin().unwrap(),
            old_state: EmergencyState::Recovery,
            new_state: EmergencyState::Normal,
        }
        .to_xdr(&env, &cid)],
        "Recovery→Normal event"
    );
}

// ─── Full lifecycle cycle ─────────────────────────────────────────────────────

/// Shutdown → Recovery → Normal cycle verifies operations are blocked and
/// permitted at each stage, and that the final Normal state is fully restored.
#[test]
fn shutdown_recovery_normal_full_cycle() {
    let (_env, client, _cid, _admin, _guardian, user) = setup_with_guardian();

    // Pre-condition: deposit and borrow in Normal state.
    client.deposit(&user, &500);
    client.borrow(&user, &100);

    // ── Shutdown ───────────────────────────────────────────────────────────
    client.set_emergency_state(&client.get_admin().unwrap(), &EmergencyState::Shutdown);

    assert!(
        client.try_deposit(&user, &10).is_err(),
        "deposit blocked in Shutdown"
    );
    assert!(
        client.try_borrow(&user, &10).is_err(),
        "borrow blocked in Shutdown"
    );
    assert!(
        client.try_repay(&user, &10).is_err(),
        "repay blocked in Shutdown"
    );
    assert!(
        client.try_withdraw(&user, &10).is_err(),
        "withdraw blocked in Shutdown"
    );

    // ── Recovery ──────────────────────────────────────────────────────────
    client.set_emergency_state(&client.get_admin().unwrap(), &EmergencyState::Recovery);

    assert!(
        client.try_deposit(&user, &10).is_err(),
        "deposit still blocked in Recovery"
    );
    assert!(
        client.try_borrow(&user, &10).is_err(),
        "borrow still blocked in Recovery"
    );

    // Users may unwind their positions.
    let after_repay = client.repay(&user, &50);
    assert_eq!(after_repay, 50, "repay allowed in Recovery");

    let after_withdraw = client.withdraw(&user, &100);
    assert_eq!(after_withdraw, 400, "withdraw allowed in Recovery");

    // ── Normal ─────────────────────────────────────────────────────────────
    client.set_emergency_state(&client.get_admin().unwrap(), &EmergencyState::Normal);

    let new_bal = client.deposit(&user, &200);
    assert_eq!(new_bal, 600, "deposit restored in Normal");

    let new_debt = client.borrow(&user, &25);
    assert_eq!(new_debt, 75, "borrow restored in Normal");
}

// ─── Guardian-unset edge cases ────────────────────────────────────────────────

/// With no guardian configured, the admin can still set all three states.
#[test]
fn no_guardian_admin_can_cycle_all_states() {
    let (env, client, cid, admin, _user) = setup_no_guardian();

    for state in [
        EmergencyState::Shutdown,
        EmergencyState::Recovery,
        EmergencyState::Normal,
    ] {
        mock_only_for_state_transition(&env, &cid, &admin, state);
        client.set_emergency_state(&admin, &state);
    }
}

/// Guardian set then unset (via rotation to a new address): the old guardian
/// address loses the right to trigger Shutdown.
#[test]
#[should_panic]
fn rotated_out_guardian_cannot_set_shutdown() {
    let (env, client, cid, _admin, old_guardian, _user) = setup_with_guardian();

    // Admin rotates to a new guardian; old_guardian is no longer authorized.
    let new_guardian = Address::generate(&env);
    client.set_guardian(&new_guardian);

    // Old guardian's auth is mocked; the contract now requires new_guardian.
    mock_only_for_state_transition(&env, &cid, &old_guardian, EmergencyState::Shutdown);
    client.set_emergency_state(&old_guardian, &EmergencyState::Shutdown);
}

// ─── Typed-error regression tests ────────────────────────────────────────────

/// deposit during Shutdown must return the typed `OperationDisabledDuringShutdown`
/// error so integrators can match on it rather than receiving an opaque host panic.
#[test]
fn deposit_during_shutdown_returns_typed_error() {
    let (_env, client, _cid, _admin, _guardian, user) = setup_with_guardian();
    client.set_emergency_state(&client.get_admin().unwrap(), &EmergencyState::Shutdown);
    assert_eq!(
        client.try_deposit(&user, &100),
        Err(Ok(LendingError::OperationDisabledDuringShutdown))
    );
}

/// borrow in Recovery must return the typed `ActionBlockedInRecovery` error
/// so integrators can match on it rather than receiving an opaque host panic.
#[test]
fn borrow_in_recovery_returns_typed_error() {
    let (_env, client, _cid, _admin, _guardian, user) = setup_with_guardian();
    client.set_emergency_state(&client.get_admin().unwrap(), &EmergencyState::Recovery);
    assert_eq!(
        client.try_borrow(&user, &50),
        Err(Ok(LendingError::ActionBlockedInRecovery))
    );
}
