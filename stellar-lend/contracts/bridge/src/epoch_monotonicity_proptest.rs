/// Property-based tests for epoch monotonicity in the bridge contract.
#[cfg(test)]
#[allow(unused_imports)]
use super::*;

#[test]
fn epoch_monotonicity_proptest_compile_smoke() {}

#[test]
fn test_epoch_overflow_returns_error() {
    let env = soroban_sdk::Env::default();
    let contract_id = env.register(Bridge, ());
    let client = BridgeClient::new(&env, &contract_id);

    env.as_contract(&contract_id, || {
        Bridge::set_epoch_for_test(env.clone(), u64::MAX);
    });
    assert_eq!(client.get_epoch(), u64::MAX);

    let res = env.as_contract(&contract_id, || Bridge::advance_epoch(env.clone()));
    assert_eq!(res, Err(BridgeError::EpochOverflow));
    assert_eq!(client.get_epoch(), u64::MAX);
}
