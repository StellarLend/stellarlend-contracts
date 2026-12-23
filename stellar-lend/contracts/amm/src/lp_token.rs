use soroban_sdk::{
    contractimpl, contracttype, token::TokenInterface, Address, Env, MuxedAddress, String,
};
use soroban_token_sdk::events::{Approve, Burn, MintWithAmountOnly, Transfer};
use stellar_lend_common::ttl::{extend_persistent_ttl, PERSISTENT_TTL_LEDGERS};

use crate::liquidity_math::MINIMUM_LIQUIDITY;
use crate::{AmmContract, AmmContractArgs, AmmContractClient};

const KEY_LP_TOTAL_SUPPLY: (&str, &str) = ("lp", "total_supply");

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
enum LpBalanceKey {
    User(Address),
    Allowance(Address, Address),
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
struct AllowanceData {
    amount: i128,
    expiration_ledger: u32,
}

pub(crate) fn balance_of(env: &Env, owner: &Address) -> i128 {
    let key = LpBalanceKey::User(owner.clone());
    let balance = env.storage().persistent().get(&key).unwrap_or(0);
    if balance > 0 {
        extend_persistent_ttl(env, &key);
        total_supply(env);
    }
    balance
}

pub(crate) fn total_supply(env: &Env) -> i128 {
    let supply = env
        .storage()
        .persistent()
        .get(&KEY_LP_TOTAL_SUPPLY)
        .unwrap_or(0);
    if supply > 0 {
        extend_persistent_ttl(env, &KEY_LP_TOTAL_SUPPLY);
    }
    supply
}

pub(crate) fn mint(env: &Env, to: &Address, amount: i128) {
    assert!(amount > 0, "LP mint amount must be positive");
    let balance = balance_of(env, to)
        .checked_add(amount)
        .expect("LP balance overflow");
    let supply = total_supply(env)
        .checked_add(amount)
        .expect("LP total supply overflow");
    write_balance(env, to, balance);
    env.storage()
        .persistent()
        .set(&KEY_LP_TOTAL_SUPPLY, &supply);
    extend_persistent_ttl(env, &KEY_LP_TOTAL_SUPPLY);
    MintWithAmountOnly {
        to: to.clone(),
        amount,
    }
    .publish(env);
}

pub(crate) fn burn_shares(env: &Env, from: &Address, amount: i128) {
    let balance = balance_of(env, from);
    assert!(amount >= 0 && balance >= amount, "insufficient LP balance");
    if amount == 0 {
        Burn {
            from: from.clone(),
            amount,
        }
        .publish(env);
        return;
    }
    assert_unlocked_balance(env, from, balance, balance - amount);
    let supply = total_supply(env);
    let new_supply = supply.checked_sub(amount).expect("LP supply underflow");
    write_balance(env, from, balance - amount);
    env.storage()
        .persistent()
        .set(&KEY_LP_TOTAL_SUPPLY, &new_supply);
    extend_persistent_ttl(env, &KEY_LP_TOTAL_SUPPLY);
    Burn {
        from: from.clone(),
        amount,
    }
    .publish(env);
}

fn write_balance(env: &Env, owner: &Address, balance: i128) {
    let key = LpBalanceKey::User(owner.clone());
    env.storage().persistent().set(&key, &balance);
    extend_persistent_ttl(env, &key);
}

fn assert_unlocked_balance(env: &Env, owner: &Address, current: i128, remaining: i128) {
    if owner == &env.current_contract_address() && current >= MINIMUM_LIQUIDITY {
        assert!(
            remaining >= MINIMUM_LIQUIDITY,
            "minimum liquidity is locked"
        );
    }
}

fn move_balance(env: &Env, from: &Address, to: &Address, amount: i128) {
    assert!(amount >= 0, "transfer amount must not be negative");
    let from_balance = balance_of(env, from);
    assert!(from_balance >= amount, "insufficient LP balance");
    assert_unlocked_balance(env, from, from_balance, from_balance - amount);

    if from != to && amount > 0 {
        let to_balance = balance_of(env, to)
            .checked_add(amount)
            .expect("LP balance overflow");
        write_balance(env, from, from_balance - amount);
        write_balance(env, to, to_balance);
    }
}

fn allowance_data(env: &Env, from: &Address, spender: &Address) -> Option<AllowanceData> {
    let key = LpBalanceKey::Allowance(from.clone(), spender.clone());
    let data: Option<AllowanceData> = env.storage().persistent().get(&key);
    if data
        .as_ref()
        .is_some_and(|entry| entry.expiration_ledger >= env.ledger().sequence())
    {
        extend_persistent_ttl(env, &key);
        data
    } else {
        None
    }
}

fn save_allowance(
    env: &Env,
    from: &Address,
    spender: &Address,
    amount: i128,
    expiration_ledger: u32,
) {
    let key = LpBalanceKey::Allowance(from.clone(), spender.clone());
    env.storage().persistent().set(
        &key,
        &AllowanceData {
            amount,
            expiration_ledger,
        },
    );
    extend_persistent_ttl(env, &key);
}

fn check_allowance_expiration(env: &Env, amount: i128, expiration_ledger: u32) {
    let current = env.ledger().sequence();
    assert!(
        expiration_ledger >= current || amount == 0,
        "nonzero allowance expiration is in the past"
    );
    assert!(
        amount == 0 || expiration_ledger <= current.saturating_add(PERSISTENT_TTL_LEDGERS),
        "allowance expiration exceeds persistent storage TTL"
    );
}

#[contractimpl]
impl TokenInterface for AmmContract {
    fn allowance(env: Env, from: Address, spender: Address) -> i128 {
        allowance_data(&env, &from, &spender)
            .map(|entry| entry.amount)
            .unwrap_or(0)
    }

    fn approve(env: Env, from: Address, spender: Address, amount: i128, expiration_ledger: u32) {
        from.require_auth();
        assert!(amount >= 0, "allowance amount must not be negative");
        check_allowance_expiration(&env, amount, expiration_ledger);
        if amount == 0 {
            env.storage()
                .persistent()
                .remove(&LpBalanceKey::Allowance(from.clone(), spender.clone()));
        } else {
            save_allowance(&env, &from, &spender, amount, expiration_ledger);
        }
        Approve {
            from,
            spender,
            amount,
            expiration_ledger,
        }
        .publish(&env);
    }

    fn balance(env: Env, id: Address) -> i128 {
        balance_of(&env, &id)
    }

    fn transfer(env: Env, from: Address, to: MuxedAddress, amount: i128) {
        from.require_auth();
        AmmContract::assert_no_active_flash_swap(&env)
            .unwrap_or_else(|_| panic!("transfers are blocked during a flash swap"));
        let to_address = to.address();
        let to_muxed_id = to.id();
        move_balance(&env, &from, &to_address, amount);
        Transfer {
            from,
            to: to_address,
            to_muxed_id,
            amount,
        }
        .publish(&env);
    }

    fn transfer_from(env: Env, spender: Address, from: Address, to: Address, amount: i128) {
        spender.require_auth();
        AmmContract::assert_no_active_flash_swap(&env)
            .unwrap_or_else(|_| panic!("transfers are blocked during a flash swap"));
        assert!(amount >= 0, "transfer amount must not be negative");
        let entry = allowance_data(&env, &from, &spender);
        let approved = entry.as_ref().map(|value| value.amount).unwrap_or(0);
        assert!(approved >= amount, "allowance exceeded");
        move_balance(&env, &from, &to, amount);
        if let Some(entry) = entry {
            save_allowance(
                &env,
                &from,
                &spender,
                entry.amount - amount,
                entry.expiration_ledger,
            );
        }
        Transfer {
            from,
            to,
            to_muxed_id: None,
            amount,
        }
        .publish(&env);
    }

    fn burn(env: Env, from: Address, amount: i128) {
        from.require_auth();
        assert!(amount >= 0, "burn amount must not be negative");
        burn_shares(&env, &from, amount);
    }

    fn burn_from(env: Env, spender: Address, from: Address, amount: i128) {
        spender.require_auth();
        assert!(amount >= 0, "burn amount must not be negative");
        let entry = allowance_data(&env, &from, &spender);
        let approved = entry.as_ref().map(|value| value.amount).unwrap_or(0);
        assert!(approved >= amount, "allowance exceeded");
        burn_shares(&env, &from, amount);
        if let Some(entry) = entry {
            save_allowance(
                &env,
                &from,
                &spender,
                entry.amount - amount,
                entry.expiration_ledger,
            );
        }
    }

    fn decimals(_env: Env) -> u32 {
        7
    }

    fn name(env: Env) -> String {
        String::from_str(&env, "StellarLend LP Share")
    }

    fn symbol(env: Env) -> String {
        String::from_str(&env, "SLP")
    }
}
