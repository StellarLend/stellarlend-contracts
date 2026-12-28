//! Tests for bridge cap-window rollover behaviour.

use crate::test_util::setup_bridge;
use crate::{Bridge, BridgeError};
use soroban_sdk::{testutils::Ledger, Env};

#[test]
fn test_window_does_not_roll_before_end() {
    let env = Env::default();
    env.mock_all_auths();

    let (bridge_id, client, admin) = setup_bridge(&env);
    env.ledger().set_timestamp(200);
    client.set_inbound_cap(&admin, &500i128, &1000u64);

    assert_eq!(
        env.as_contract(&bridge_id, || Bridge::admit_inbound_internal(&env, 500i128)),
        Ok(())
    );
    // One second before window end (200 + 1000 - 1 = 1199): must not roll.
    env.ledger().set_timestamp(1199);
    assert_eq!(
        env.as_contract(&bridge_id, || Bridge::admit_inbound_internal(&env, 1i128)),
        Err(BridgeError::InboundCapExceeded)
    );
}

#[test]
fn test_window_rolls_at_exact_end() {
    let env = Env::default();
    env.mock_all_auths();

    let (bridge_id, client, admin) = setup_bridge(&env);
    env.ledger().set_timestamp(200);
    client.set_inbound_cap(&admin, &500i128, &1000u64);

    assert_eq!(
        env.as_contract(&bridge_id, || Bridge::admit_inbound_internal(&env, 500i128)),
        Ok(())
    );
    // Exactly at window end (200 + 1000 = 1200): rolls and resets total.
    env.ledger().set_timestamp(1200);
    assert_eq!(
        env.as_contract(&bridge_id, || Bridge::admit_inbound_internal(&env, 500i128)),
        Ok(())
    );
}

#[test]
fn test_window_rolls_across_multiple_windows() {
    let env = Env::default();
    env.mock_all_auths();

    let (bridge_id, client, admin) = setup_bridge(&env);
    env.ledger().set_timestamp(0);
    client.set_outbound_cap(&admin, &500i128, &1000u64);

    assert_eq!(
        env.as_contract(&bridge_id, || Bridge::admit_outbound_internal(
            &env, 500i128
        )),
        Ok(())
    );

    // Jump 5 windows ahead; new window anchors at t = 5500.
    env.ledger().set_timestamp(5500);
    assert_eq!(
        env.as_contract(&bridge_id, || Bridge::admit_outbound_internal(
            &env, 400i128
        )),
        Ok(())
    );
    // Within [5500, 6500), only 100 remains.
    env.ledger().set_timestamp(6499);
    assert_eq!(
        env.as_contract(&bridge_id, || Bridge::admit_outbound_internal(
            &env, 101i128
        )),
        Err(BridgeError::OutboundCapExceeded)
    );
    assert_eq!(
        env.as_contract(&bridge_id, || Bridge::admit_outbound_internal(
            &env, 100i128
        )),
        Ok(())
    );

    // At t = 6500, rolls again.
    env.ledger().set_timestamp(6500);
    assert_eq!(
        env.as_contract(&bridge_id, || Bridge::admit_outbound_internal(
            &env, 500i128
        )),
        Ok(())
    );
}

#[test]
fn test_window_rollover_inbound_and_outbound_independent() {
    let env = Env::default();
    env.mock_all_auths();

    let (bridge_id, client, admin) = setup_bridge(&env);
    env.ledger().set_timestamp(0);
    client.set_inbound_cap(&admin, &500i128, &100u64);
    client.set_outbound_cap(&admin, &500i128, &500u64);

    assert_eq!(
        env.as_contract(&bridge_id, || Bridge::admit_inbound_internal(&env, 500i128)),
        Ok(())
    );
    assert_eq!(
        env.as_contract(&bridge_id, || Bridge::admit_outbound_internal(
            &env, 500i128
        )),
        Ok(())
    );

    // At t = 100, inbound rolls but outbound is still within its 500s window.
    env.ledger().set_timestamp(100);
    assert_eq!(
        env.as_contract(&bridge_id, || Bridge::admit_inbound_internal(&env, 500i128)),
        Ok(())
    );
    assert_eq!(
        env.as_contract(&bridge_id, || Bridge::admit_outbound_internal(&env, 1i128)),
        Err(BridgeError::OutboundCapExceeded)
    );
}
