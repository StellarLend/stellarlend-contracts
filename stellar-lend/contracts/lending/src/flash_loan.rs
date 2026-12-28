use soroban_sdk::token::TokenClient;
use soroban_sdk::{Address, Bytes, Env, IntoVal, Symbol, Val};

use super::*;

pub(crate) fn require_no_active_flash_loan(env: &Env) -> Result<(), LendingError> {
    let active: bool = env
        .storage()
        .instance()
        .get(&DataKey::FlashActive)
        .unwrap_or(false);
    if active {
        return Err(LendingError::FlashLoanReentrancy);
    }
    Ok(())
}

pub fn get_flash_loan_reserved(env: &Env, asset: &Address) -> i128 {
    env.storage()
        .temporary()
        .get(&DataKey::ReservedForFlashLoan(asset.clone()))
        .unwrap_or(0)
}

pub fn reserve_flash_loan(env: &Env, asset: &Address, amount: i128) -> Result<i128, LendingError> {
    if amount <= 0 {
        return Err(LendingError::InvalidAmount);
    }
    let key = DataKey::ReservedForFlashLoan(asset.clone());
    let current: i128 = env.storage().temporary().get(&key).unwrap_or(0);
    let updated = current.checked_add(amount).ok_or(LendingError::Overflow)?;
    env.storage().temporary().set(&key, &updated);
    Ok(updated)
}

pub fn release_flash_loan_reservation(
    env: &Env,
    asset: &Address,
    amount: i128,
) -> Result<i128, LendingError> {
    if amount <= 0 {
        return Err(LendingError::InvalidAmount);
    }
    let key = DataKey::ReservedForFlashLoan(asset.clone());
    let current: i128 = env.storage().temporary().get(&key).unwrap_or(0);
    if amount > current {
        return Err(LendingError::InvalidAmount);
    }
    let updated = current.checked_sub(amount).ok_or(LendingError::Overflow)?;
    if updated == 0 {
        env.storage().temporary().remove(&key);
    } else {
        env.storage().temporary().set(&key, &updated);
    }
    Ok(updated)
}

pub fn repay_flash_loan(
    env: Env,
    payer: Address,
    asset: Address,
    amount: i128,
) -> Result<(), LendingError> {
    require_initialized(&env)?;
    check_pause_status(&env, ProtocolAction::FlashLoan);
    check_emergency_status(&env, ProtocolAction::FlashLoan)?;
    if amount <= 0 {
        return Err(LendingError::InvalidAmount);
    }
    payer.require_auth();
    let payer_key = DataKey::Balance(asset.clone(), payer.clone());
    let payer_bal: i128 = env.storage().persistent().get(&payer_key).unwrap_or(0);
    if payer_bal < amount {
        return Err(LendingError::InsufficientCollateral);
    }
    let new_payer_bal = payer_bal
        .checked_sub(amount)
        .ok_or(LendingError::Overflow)?;
    env.storage().persistent().set(&payer_key, &new_payer_bal);

    let tre_key = DataKey::Treasury(asset.clone());
    let tre_bal: i128 = env.storage().persistent().get(&tre_key).unwrap_or(0);
    let new_tre_bal = tre_bal.checked_add(amount).ok_or(LendingError::Overflow)?;
    env.storage().persistent().set(&tre_key, &new_tre_bal);
    super::events::emit_flash_loan_repaid(&env, &payer, &asset, amount);
    Ok(())
}

pub fn flash_loan(
    env: Env,
    initiator: Address,
    receiver: Address,
    asset: Address,
    amount: i128,
    params: Bytes,
) -> Result<(), LendingError> {
    require_initialized(&env)?;
    check_pause_status(&env, ProtocolAction::FlashLoan);
    check_emergency_status(&env, ProtocolAction::FlashLoan)?;

    require_no_active_flash_loan(&env)?;
    if amount <= 0 {
        return Err(LendingError::InvalidAmount);
    }
    if receiver == env.current_contract_address() {
        return Err(LendingError::Unauthorized);
    }
    initiator.require_auth();

    let token = TokenClient::new(&env, &asset);
    let contract_address = env.current_contract_address();
    let balance_before = token.balance(&contract_address);
    let reserved = get_flash_loan_reserved(&env, &asset);
    let available_liquidity = balance_before.saturating_sub(reserved);
    if amount > available_liquidity {
        return Err(LendingError::InsufficientLiquidity);
    }

    let max_flash_bps = LendingContract::max_flash_bps_config(&env);
    let max_flash_amount = available_liquidity
        .checked_mul(max_flash_bps)
        .and_then(|value| value.checked_div(BPS_DENOM))
        .ok_or(LendingError::Overflow)?;
    if amount > max_flash_amount {
        return Err(LendingError::FlashLoanUtilizationExceeded);
    }

    let fee_bps = LendingContract::get_flash_fee_bps(&env);
    let fee = amount.checked_mul(fee_bps).ok_or(LendingError::Overflow)?;
    let fee = fee
        .checked_add(BPS_DENOM - 1)
        .ok_or(LendingError::Overflow)?
        / BPS_DENOM;

    reserve_flash_loan(&env, &asset, amount)?;
    token.transfer(&contract_address, &receiver, &amount);
    super::events::emit_flash_loan(&env, &initiator, &receiver, &asset, amount, fee);
    env.storage().instance().set(&DataKey::FlashActive, &true);

    let method = Symbol::new(&env, "on_flash_loan");
    let _result: Val = env.invoke_contract(
        &receiver,
        &method,
        soroban_sdk::vec![
            &env,
            initiator.into_val(&env),
            asset.into_val(&env),
            amount.into_val(&env),
            fee.into_val(&env),
            params.into_val(&env)
        ],
    );

    env.storage().instance().set(&DataKey::FlashActive, &false);
    release_flash_loan_reservation(&env, &asset, amount)?;

    let balance_after = token.balance(&contract_address);
    let required_balance = balance_before
        .checked_add(fee)
        .ok_or(LendingError::Overflow)?;
    if balance_after < required_balance {
        return Err(LendingError::InsufficientRepayment);
    }

    let insurance_share_bps: i128 = env
        .storage()
        .instance()
        .get(&DataKey::InsuranceShareBps)
        .unwrap_or(0);
    if insurance_share_bps > 0 && insurance_share_bps <= BPS_DENOM {
        let insurance_portion = fee
            .checked_mul(insurance_share_bps)
            .and_then(|v| v.checked_div(BPS_DENOM))
            .unwrap_or(0);
        if insurance_portion > 0 {
            let current_insurance: i128 = env
                .storage()
                .instance()
                .get(&DataKey::InsuranceFund)
                .unwrap_or(0);
            let new_insurance = current_insurance
                .checked_add(insurance_portion)
                .ok_or(LendingError::Overflow)?;
            env.storage()
                .instance()
                .set(&DataKey::InsuranceFund, &new_insurance);
        }
    }
    Ok(())
}
