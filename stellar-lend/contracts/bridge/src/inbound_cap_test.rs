//! Tests for inbound message capacity / cap enforcement in the bridge contract.

use crate::test_util::setup_bridge;
use crate::{Bridge, BridgeError};
use soroban_sdk::{testutils::Ledger, Env};

#[test]
fn test_inbound_cap_exact_boundary_admitted() {
    let env = Env::default();
    env.mock_all_auths();

    let (bridge_id, client, admin) = setup_bridge(&env);
    env.ledger().set_timestamp(100);
    client.set_inbound_cap(&admin, &1000i128, &3600u64);

    assert_eq!(
        env.as_contract(&bridge_id, || Bridge::admit_inbound_internal(
            &env, 1000i128
        )),
        Ok(())
    );
}

#[test]
fn test_inbound_cap_exceeded_rejected() {
    let env = Env::default();
    env.mock_all_auths();

    let (bridge_id, client, admin) = setup_bridge(&env);
    env.ledger().set_timestamp(100);
    client.set_inbound_cap(&admin, &1000i128, &3600u64);

    assert_eq!(
        env.as_contract(&bridge_id, || Bridge::admit_inbound_internal(
            &env, 1001i128
        )),
        Err(BridgeError::InboundCapExceeded)
    );
}

#[test]
fn test_inbound_cap_accumulates_and_rejects_over() {
    let env = Env::default();
    env.mock_all_auths();

    let (bridge_id, client, admin) = setup_bridge(&env);
    env.ledger().set_timestamp(100);
    client.set_inbound_cap(&admin, &1000i128, &3600u64);

    assert_eq!(
        env.as_contract(&bridge_id, || Bridge::admit_inbound_internal(&env, 700i128)),
        Ok(())
    );
    env.ledger().set_timestamp(250);
    assert_eq!(
        env.as_contract(&bridge_id, || Bridge::admit_inbound_internal(&env, 300i128)),
        Ok(())
    );
    assert_eq!(
        env.as_contract(&bridge_id, || Bridge::admit_inbound_internal(&env, 1i128)),
        Err(BridgeError::InboundCapExceeded)
    );
}

#[test]
fn test_inbound_cap_window_rollover_resets() {
    let env = Env::default();
    env.mock_all_auths();

    let (bridge_id, client, admin) = setup_bridge(&env);
    env.ledger().set_timestamp(100);
    client.set_inbound_cap(&admin, &1000i128, &3600u64);

    // Exhaust cap in window [100, 3700).
    assert_eq!(
        env.as_contract(&bridge_id, || Bridge::admit_inbound_internal(
            &env, 1000i128
        )),
        Ok(())
    );
    env.ledger().set_timestamp(3699);
    assert_eq!(
        env.as_contract(&bridge_id, || Bridge::admit_inbound_internal(&env, 1i128)),
        Err(BridgeError::InboundCapExceeded)
    );

    // At t = 3700 (window_start + window_size), window rolls and resets.
    env.ledger().set_timestamp(3700);
    assert_eq!(
        env.as_contract(&bridge_id, || Bridge::admit_inbound_internal(
            &env, 1000i128
        )),
        Ok(())
    );
    assert_eq!(
        env.as_contract(&bridge_id, || Bridge::admit_inbound_internal(&env, 1i128)),
        Err(BridgeError::InboundCapExceeded)
    );
}

#[test]
fn test_inbound_cap_fail_closed_when_zero() {
    let env = Env::default();
    env.mock_all_auths();

    let (bridge_id, client, admin) = setup_bridge(&env);
    env.ledger().set_timestamp(0);
    client.set_inbound_cap(&admin, &0i128, &3600u64);

    assert_eq!(
        env.as_contract(&bridge_id, || Bridge::admit_inbound_internal(&env, 1i128)),
        Err(BridgeError::InboundCapExceeded)
    );
    assert_eq!(
        env.as_contract(&bridge_id, || Bridge::admit_inbound_internal(&env, 0i128)),
        Err(BridgeError::InboundCapExceeded)
    );
}

#[test]
fn test_inbound_cap_negative_max_or_amount_rejected() {
    let env = Env::default();
    env.mock_all_auths();

    let (bridge_id, client, admin) = setup_bridge(&env);
    env.ledger().set_timestamp(0);

    assert_eq!(
        client.try_set_inbound_cap(&admin, &-1i128, &3600u64),
        Err(Ok(BridgeError::InboundCapExceeded))
    );

    client.set_inbound_cap(&admin, &1000i128, &3600u64);
    assert_eq!(
        env.as_contract(&bridge_id, || Bridge::admit_inbound_internal(&env, -10i128)),
        Err(BridgeError::InboundCapExceeded)
    );
}

#[test]
fn test_inbound_cap_zero_window_size_rejected() {
    let env = Env::default();
    env.mock_all_auths();

    let (_, client, admin) = setup_bridge(&env);
    env.ledger().set_timestamp(0);

    assert_eq!(
        client.try_set_inbound_cap(&admin, &1000i128, &0u64),
        Err(Ok(BridgeError::InvalidWindowSize))
    );
}

#[test]
fn test_inbound_cap_overflow_rejected() {
    let env = Env::default();
    env.mock_all_auths();

    let (bridge_id, client, admin) = setup_bridge(&env);
    env.ledger().set_timestamp(0);
    client.set_inbound_cap(&admin, &i128::MAX, &3600u64);

    assert_eq!(
        env.as_contract(&bridge_id, || Bridge::admit_inbound_internal(
            &env,
            i128::MAX
        )),
        Ok(())
    );
    assert_eq!(
        env.as_contract(&bridge_id, || Bridge::admit_inbound_internal(&env, 1i128)),
        Err(BridgeError::WindowTotalOverflow)
    );
}
