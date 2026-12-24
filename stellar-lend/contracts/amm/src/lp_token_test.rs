use crate::{AmmContract, AmmContractClient};
use soroban_sdk::{
    testutils::{Address as _, Ledger},
    token::TokenClient,
    Address, Env, MuxedAddress,
};

fn setup() -> (
    Env,
    Address,
    AmmContractClient<'static>,
    TokenClient<'static>,
    Address,
    Address,
) {
    let env = Env::default();
    env.mock_all_auths();
    let id = env.register(AmmContract, ());
    let amm = AmmContractClient::new(&env, &id);
    let token = TokenClient::new(&env, &id);
    let admin = Address::generate(&env);
    let token_a = crate::swap_test_util::register_token(&env);
    let token_b = crate::swap_test_util::register_token(&env);
    let alice = crate::swap_test_util::new_trader(&env, &token_a, &token_b);
    let bob = Address::generate(&env);
    amm.init_pool(&admin, &0, &0, &token_a, &token_b);
    amm.add_liquidity(&alice, &100_000, &200_000, &0, &0, &0, &u64::MAX);
    (env, id, amm, token, alice, bob)
}

#[test]
fn transfer_moves_shares() {
    let (_env, _id, amm, token, alice, bob) = setup();
    let before = token.balance(&alice);
    let recipient = MuxedAddress::from(&bob);

    token.transfer(&alice, &recipient, &10_000);

    assert_eq!(token.balance(&alice), before - 10_000);
    assert_eq!(token.balance(&bob), 10_000);
    assert_eq!(amm.get_lp_balance(&bob), token.balance(&bob));
}

#[test]
fn transfer_from_respects_allowance_and_expiry() {
    let (env, _id, _amm, token, alice, bob) = setup();
    let spender = Address::generate(&env);
    let expiry = env.ledger().sequence() + 5;

    token.approve(&alice, &spender, &1_000, &expiry);
    token.transfer_from(&spender, &alice, &bob, &400);
    assert_eq!(token.allowance(&alice, &spender), 600);
    assert_eq!(token.balance(&bob), 400);

    env.ledger()
        .with_mut(|ledger| ledger.sequence_number = expiry + 1);
    assert_eq!(token.allowance(&alice, &spender), 0);
    assert!(token.try_transfer_from(&spender, &alice, &bob, &1).is_err());
}

#[test]
fn minimum_liquidity_not_transferable() {
    let (_env, id, amm, token, alice, receiver) = setup();
    // The locked minimum is tracked separately, so the contract has no
    // spendable LP balance at all.
    assert_eq!(
        amm.get_locked_liquidity(),
        crate::liquidity_math::MINIMUM_LIQUIDITY
    );
    assert_eq!(token.balance(&id), 0);
    let receiver = MuxedAddress::from(&receiver);
    assert!(token.try_transfer(&id, &receiver, &1).is_err());
    assert_eq!(
        amm.get_locked_liquidity(),
        crate::liquidity_math::MINIMUM_LIQUIDITY
    );
    assert_eq!(
        amm.get_total_supply(),
        amm.get_locked_liquidity() + token.balance(&alice)
    );
}

#[test]
fn transfer_during_flash_rejected() {
    let (env, _id, amm, token, alice, bob) = setup();
    amm.flash_swap_a_for_b(&alice, &100, &soroban_sdk::Bytes::new(&env));
    let recipient = MuxedAddress::from(&bob);

    assert!(token.try_transfer(&alice, &recipient, &1).is_err());
}

#[test]
fn receiver_can_remove_liquidity() {
    let (_env, _id, amm, token, alice, bob) = setup();
    let transferred = token.balance(&alice);
    let recipient = MuxedAddress::from(&bob);
    token.transfer(&alice, &recipient, &transferred);

    let (amount_a, amount_b) = amm.remove_liquidity(&bob, &transferred, &0, &0, &u64::MAX);

    assert!(amount_a > 0);
    assert!(amount_b > 0);
    assert_eq!(token.balance(&bob), 0);
}

#[test]
fn token_client_round_trip() {
    let (env, _id, amm, token, alice, bob) = setup();
    let spender = Address::generate(&env);
    let expiry = env.ledger().sequence() + 100;

    token.approve(&alice, &spender, &500, &expiry);
    token.transfer_from(&spender, &alice, &bob, &200);
    token.burn(&bob, &100);
    token.burn_from(&spender, &alice, &100);
    let unapproved = Address::generate(&env);
    token.transfer_from(&spender, &unapproved, &bob, &0);
    token.burn_from(&spender, &unapproved, &0);

    assert_eq!(token.allowance(&alice, &spender), 200);
    assert_eq!(token.balance(&bob), 100);
    assert_eq!(amm.get_total_supply(), 141_221);
    assert_eq!(token.decimals(), 7);
    assert_eq!(token.symbol(), soroban_sdk::String::from_str(&env, "SLP"));
    assert_eq!(
        token.name(),
        soroban_sdk::String::from_str(&env, "StellarLend LP Share")
    );
}
