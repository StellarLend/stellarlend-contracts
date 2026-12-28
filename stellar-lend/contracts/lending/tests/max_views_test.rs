use soroban_sdk::{testutils::Address as _, testutils::Ledger as _, Address, Env};
use stellarlend_lending::{
    DataKey, LendingContract, LendingContractClient, LendingError, PriceRecord,
};

const ONE_YEAR: u64 = 31_536_000;

fn setup() -> (Env, LendingContractClient<'static>, Address, Address, Address) {
    let env = Env::default();
    env.mock_all_auths();

    let id = env.register(LendingContract, ());
    let client = LendingContractClient::new(&env, &id);
    let admin = Address::generate(&env);
    client.initialize(&admin);
    let user = Address::generate(&env);
    (env, client, id, admin, user)
}

#[test]
fn max_borrow_then_plus_one_fails() {
    let (_env, client, _id, _admin, user) = setup();
    client.deposit(&user, &1_000);

    // Default max LTV is 7500 bps -> max borrow = 750.
    let max_borrow = client.get_max_borrow(&user);
    assert_eq!(max_borrow, 750);

    // Borrowing max_borrow + 1 fails before any borrow is committed.
    assert_eq!(
        client.try_borrow(&user, &(max_borrow + 1)),
        Err(Ok(LendingError::InsufficientCollateral))
    );

    // Borrowing exactly max_borrow succeeds.
    client.borrow(&user, &max_borrow);
    assert_eq!(client.get_max_borrow(&user), 0);

    // Borrowing +1 after reaching the cap fails.
    assert_eq!(
        client.try_borrow(&user, &1),
        Err(Ok(LendingError::InsufficientCollateral))
    );
}

#[test]
fn max_withdraw_then_plus_one_fails() {
    let (_env, client, _id, _admin, user) = setup();
    client.deposit(&user, &1_000);
    client.borrow(&user, &750);

    // Liquidation threshold is 8000 bps -> min collateral = ceil(750 * 10000 / 8000) = 938.
    // Max withdraw = 1000 - 938 = 62.
    let max_withdraw = client.get_max_withdraw(&user);
    assert_eq!(max_withdraw, 62);

    // Withdrawing max_withdraw + 1 fails.
    assert_eq!(
        client.try_withdraw(&user, &(max_withdraw + 1)),
        Err(Ok(LendingError::InsufficientCollateral))
    );

    // Withdrawing exactly max_withdraw succeeds.
    assert_eq!(client.withdraw(&user, &max_withdraw), 938);
    assert_eq!(client.get_max_withdraw(&user), 0);

    // Withdrawing +1 more fails.
    assert_eq!(
        client.try_withdraw(&user, &1),
        Err(Ok(LendingError::InsufficientCollateral))
    );
}

#[test]
fn max_views_zero_on_stale_price() {
    let (env, client, id, _admin, user) = setup();
    let collateral_asset = Address::generate(&env);
    client.set_collateral_asset(&collateral_asset);
    client.deposit(&user, &1_000);

    // Seed a fresh price at t = 1_000.
    env.ledger().with_mut(|l| l.timestamp = 1_000);
    env.as_contract(&id, || {
        env.storage().persistent().set(
            &DataKey::OraclePrice(collateral_asset.clone()),
            &PriceRecord {
                price: 10_000_000,
                timestamp: 1_000,
            },
        );
    });

    assert_eq!(client.get_max_borrow(&user), 750);
    assert_eq!(client.get_max_withdraw(&user), 1_000);

    // Advance ledger past default oracle max age so price is stale.
    env.ledger().with_mut(|l| l.timestamp = 1_000 + ONE_YEAR);
    assert_eq!(client.get_max_borrow(&user), 0);
    assert_eq!(client.get_max_withdraw(&user), 0);
}

#[test]
fn max_borrow_accounts_for_accrual() {
    let (env, client, _id, _admin, user) = setup();
    client.deposit(&user, &1_000_000);
    client.borrow(&user, &400_000);

    let max_before = client.get_max_borrow(&user);
    assert_eq!(max_before, 350_000);

    // Advance one year; accrued interest reduces remaining borrow capacity.
    env.ledger().with_mut(|l| l.timestamp += ONE_YEAR);
    let max_after = client.get_max_borrow(&user);
    assert!(
        max_after < max_before,
        "expected max_borrow to decrease after accrual: before={}, after={}",
        max_before,
        max_after
    );

    // Borrowing max_after + 1 fails, while borrowing exactly max_after succeeds.
    assert_eq!(
        client.try_borrow(&user, &(max_after + 1)),
        Err(Ok(LendingError::InsufficientCollateral))
    );
    client.borrow(&user, &max_after);
    assert_eq!(client.get_max_borrow(&user), 0);
}
