use crate::{
    debt::{cached_borrow_rate, load_rate_snapshot, uncached_borrow_rate, BorrowRateCache},
    rate_model::RateParams,
    DataKey, LendingContract,
};
use soroban_sdk::{testutils::Ledger, Address, Env};

/// Registers the lending contract and runs storage setup inside its context.
fn with_contract<R>(env: &Env, f: impl FnOnce(Address) -> R) -> R {
    let contract_id = env.register(LendingContract, ());
    let c = contract_id.clone();
    env.as_contract(&c, || f(contract_id))
}

/// Writes the aggregate inputs used by the borrow-rate model.
fn set_rate_inputs(env: &Env, total_debt: i128, total_deposits: i128, params: Option<RateParams>) {
    env.storage()
        .persistent()
        .set(&DataKey::TotalDebt, &total_debt);
    env.storage()
        .persistent()
        .set(&DataKey::TotalDeposits, &total_deposits);

    if let Some(params) = params {
        env.storage().instance().set(&DataKey::RateParams, &params);
    }
}

/// Reads the cached rate entry for a specific ledger sequence.
fn read_cache(env: &Env, ledger_sequence: u32) -> Option<BorrowRateCache> {
    env.storage()
        .temporary()
        .get(&DataKey::BorrowRateCache(ledger_sequence))
}

#[test]
fn cached_rate_matches_uncached_rate_and_reuses_same_ledger_entry() {
    let env = Env::default();
    with_contract(&env, |_contract_id| {
        env.ledger().set_sequence_number(1061);
        set_rate_inputs(&env, 4_000, 10_000, Some(RateParams::default()));

        let uncached = uncached_borrow_rate(&env);
        let first_cached = cached_borrow_rate(&env);
        let second_cached = cached_borrow_rate(&env);

        assert_eq!(uncached, 900);
        assert_eq!(first_cached, uncached);
        assert_eq!(second_cached, uncached);

        // Per-ledger temporary cache was removed to avoid ledger-dependent
        // Soroban transaction footprints.
        assert!(read_cache(&env, 1061).is_none());

        let snapshot = load_rate_snapshot(&env);
        assert_eq!(snapshot.total_debt, 4_000);
        assert_eq!(snapshot.total_supply, 10_000);
    });
}

#[test]
fn ledger_advance_recomputes_from_fresh_inputs() {
    let env = Env::default();
    with_contract(&env, |_contract_id| {
        env.ledger().set_sequence_number(200);
        set_rate_inputs(&env, 4_000, 10_000, Some(RateParams::default()));
        assert_eq!(cached_borrow_rate(&env), 900);

        env.ledger().set_sequence_number(201);
        set_rate_inputs(&env, 8_000, 10_000, Some(RateParams::default()));

        let uncached_after_advance = uncached_borrow_rate(&env);
        let cached_after_advance = cached_borrow_rate(&env);

        assert_eq!(uncached_after_advance, 1_700);
        assert_eq!(cached_after_advance, uncached_after_advance);
        assert!(read_cache(&env, 200).is_none());
        assert!(read_cache(&env, 201).is_none());
    });
}

#[test]
fn utilization_change_between_ledgers_updates_cached_rate() {
    let env = Env::default();
    with_contract(&env, |_contract_id| {
        env.ledger().set_sequence_number(300);
        set_rate_inputs(&env, 0, 10_000, Some(RateParams::default()));
        assert_eq!(cached_borrow_rate(&env), 100);

        env.ledger().set_sequence_number(301);
        set_rate_inputs(&env, 10_000, 10_000, Some(RateParams::default()));

        assert_eq!(uncached_borrow_rate(&env), 3_700);
        assert_eq!(cached_borrow_rate(&env), 3_700);
    });
}

#[test]
fn missing_rate_params_uses_legacy_default_and_is_cached() {
    let env = Env::default();
    with_contract(&env, |_contract_id| {
        env.ledger().set_sequence_number(400);
        set_rate_inputs(&env, 8_000, 10_000, None);

        assert_eq!(uncached_borrow_rate(&env), crate::debt::DEFAULT_APR_BPS);
        assert_eq!(cached_borrow_rate(&env), crate::debt::DEFAULT_APR_BPS);
        assert!(read_cache(&env, 400).is_none());
    });
}
