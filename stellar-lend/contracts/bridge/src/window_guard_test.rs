//! Tests for bridge cap-window guard conditions.

use crate::test_util::{setup_bridge, setup_with_admin};
use crate::{Bridge, BridgeError};
use soroban_sdk::{testutils::Ledger, Env};

#[test]
fn test_window_guard_clock_regression_does_not_reset() {
    let env = Env::default();
    env.mock_all_auths();

    let (bridge_id, client, admin) = setup_bridge(&env);
    env.ledger().set_timestamp(500);
    client.set_inbound_cap(&admin, &500i128, &1000u64);

    assert_eq!(
        env.as_contract(&bridge_id, || Bridge::admit_inbound_internal(&env, 500i128)),
        Ok(())
    );
    // Timestamp earlier than window_start must NOT reset the window.
    env.ledger().set_timestamp(100);
    assert_eq!(
        env.as_contract(&bridge_id, || Bridge::admit_inbound_internal(&env, 1i128)),
        Err(BridgeError::InboundCapExceeded)
    );
}

#[test]
fn test_window_guard_window_end_overflow_does_not_reset() {
    let env = Env::default();
    env.mock_all_auths();

    let (bridge_id, client, admin) = setup_bridge(&env);
    let near_max = u64::MAX - 10;
    env.ledger().set_timestamp(near_max);
    client.set_outbound_cap(&admin, &500i128, &100u64);

    assert_eq!(
        env.as_contract(&bridge_id, || Bridge::admit_outbound_internal(
            &env, 500i128
        )),
        Ok(())
    );
    // Even at u64::MAX, checked_add(near_max, 100) overflows so window does not roll.
    env.ledger().set_timestamp(u64::MAX);
    assert_eq!(
        env.as_contract(&bridge_id, || Bridge::admit_outbound_internal(&env, 1i128)),
        Err(BridgeError::OutboundCapExceeded)
    );
}

#[test]
fn test_window_guard_uninitialized_cap_fails_closed() {
    let env = Env::default();
    env.mock_all_auths();

    let (bridge_id, _client, _admin) = setup_with_admin(&env);
    env.ledger().set_timestamp(100);

    // Neither inbound nor outbound cap has been configured (defaults to 0 = fail-closed).
    assert_eq!(
        env.as_contract(&bridge_id, || Bridge::admit_inbound_internal(&env, 1i128)),
        Err(BridgeError::InboundCapExceeded)
    );
    assert_eq!(
        env.as_contract(&bridge_id, || Bridge::admit_outbound_internal(&env, 1i128)),
        Err(BridgeError::OutboundCapExceeded)
    );
}
