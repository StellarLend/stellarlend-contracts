//! Versioned Soroban contract events for `stellarlend-amm`.
//!
//! All AMM events share the topic prefix `("amm", "v1")` followed by the
//! indexed `event` kind (`#[topic]`) and `user` (`#[topic]`), producing the
//! 4-element Soroban topic tuple `("amm", "v1", <kind>, <user>)`. Payload
//! fields use `snake_case` with `schema_version = 1`, matching
//! `api/src/types/index.ts`.

use soroban_sdk::{contractevent, symbol_short, Address, Env, Symbol};

/// Current schema version for all AMM contract events.
pub const AMM_EVENT_SCHEMA_VERSION: u32 = 1;

/// Emitted after a successful `swap_a_for_b` or `swap_b_for_a`.
#[contractevent(topics = ["amm", "v1"])]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AmmSwapEventV1 {
    pub schema_version: u32,
    #[topic]
    pub event: Symbol,
    #[topic]
    pub user: Address,
    pub pool: Address,
    pub asset_in: Address,
    pub amount_in: i128,
    pub asset_out: Address,
    pub amount_out: i128,
    pub timestamp: u64,
}

/// Emitted after a successful `add_liquidity`.
#[contractevent(topics = ["amm", "v1"])]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AmmLiquidityAddedEventV1 {
    pub schema_version: u32,
    #[topic]
    pub event: Symbol,
    #[topic]
    pub user: Address,
    pub pool: Address,
    pub asset_a: Address,
    pub amount_a: i128,
    pub asset_b: Address,
    pub amount_b: i128,
    pub shares_minted: i128,
    pub timestamp: u64,
}

/// Emitted after a successful `remove_liquidity`.
#[contractevent(topics = ["amm", "v1"])]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AmmLiquidityRemovedEventV1 {
    pub schema_version: u32,
    #[topic]
    pub event: Symbol,
    #[topic]
    pub user: Address,
    pub pool: Address,
    pub asset_a: Address,
    pub amount_a: i128,
    pub asset_b: Address,
    pub amount_b: i128,
    pub shares_burned: i128,
    pub timestamp: u64,
}

/// Emitted after a successful `flash_swap_a_for_b` optimistic debit.
#[contractevent(topics = ["amm", "v1"])]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AmmFlashSwapEventV1 {
    pub schema_version: u32,
    #[topic]
    pub event: Symbol,
    #[topic]
    pub user: Address,
    pub pool: Address,
    pub asset_out: Address,
    pub amount_out: i128,
    pub timestamp: u64,
}

/// Emitted after a successful `repay_flash_swap` settlement.
#[contractevent(topics = ["amm", "v1"])]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AmmFlashSwapRepaidEventV1 {
    pub schema_version: u32,
    #[topic]
    pub event: Symbol,
    #[topic]
    pub user: Address,
    pub pool: Address,
    pub asset_in: Address,
    pub amount_in: i128,
    pub timestamp: u64,
}

pub(crate) fn emit_swap(
    env: &Env,
    user: Address,
    pool: Address,
    asset_in: Address,
    amount_in: i128,
    asset_out: Address,
    amount_out: i128,
) {
    AmmSwapEventV1 {
        schema_version: AMM_EVENT_SCHEMA_VERSION,
        event: symbol_short!("swap"),
        user,
        pool,
        asset_in,
        amount_in,
        asset_out,
        amount_out,
        timestamp: env.ledger().timestamp(),
    }
    .publish(env);
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn emit_add_liquidity(
    env: &Env,
    user: Address,
    pool: Address,
    asset_a: Address,
    amount_a: i128,
    asset_b: Address,
    amount_b: i128,
    shares_minted: i128,
) {
    AmmLiquidityAddedEventV1 {
        schema_version: AMM_EVENT_SCHEMA_VERSION,
        event: Symbol::new(env, "add_liquidity"),
        user,
        pool,
        asset_a,
        amount_a,
        asset_b,
        amount_b,
        shares_minted,
        timestamp: env.ledger().timestamp(),
    }
    .publish(env);
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn emit_remove_liquidity(
    env: &Env,
    user: Address,
    pool: Address,
    asset_a: Address,
    amount_a: i128,
    asset_b: Address,
    amount_b: i128,
    shares_burned: i128,
) {
    AmmLiquidityRemovedEventV1 {
        schema_version: AMM_EVENT_SCHEMA_VERSION,
        event: Symbol::new(env, "remove_liquidity"),
        user,
        pool,
        asset_a,
        amount_a,
        asset_b,
        amount_b,
        shares_burned,
        timestamp: env.ledger().timestamp(),
    }
    .publish(env);
}

pub(crate) fn emit_flash_swap(
    env: &Env,
    user: Address,
    pool: Address,
    asset_out: Address,
    amount_out: i128,
) {
    AmmFlashSwapEventV1 {
        schema_version: AMM_EVENT_SCHEMA_VERSION,
        event: Symbol::new(env, "flash_swap"),
        user,
        pool,
        asset_out,
        amount_out,
        timestamp: env.ledger().timestamp(),
    }
    .publish(env);
}

pub(crate) fn emit_flash_swap_repay(
    env: &Env,
    user: Address,
    pool: Address,
    asset_in: Address,
    amount_in: i128,
) {
    AmmFlashSwapRepaidEventV1 {
        schema_version: AMM_EVENT_SCHEMA_VERSION,
        event: Symbol::new(env, "flash_swap_repay"),
        user,
        pool,
        asset_in,
        amount_in,
        timestamp: env.ledger().timestamp(),
    }
    .publish(env);
}
