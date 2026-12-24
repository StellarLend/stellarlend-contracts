use soroban_sdk::{panic_with_error, Address, Env};
#[cfg(any(test, feature = "testutils"))]
use soroban_sdk::String;

#[cfg(any(test, feature = "testutils"))]
use crate::audit_log;
use crate::events::{emit_admin_accepted, emit_admin_proposed};
use crate::{
    require_initialized, require_stored_admin, DataKey, EmergencyState, EmergencyStateChangedEvent, GuardianSetEvent,
    LendingError, PauseState, PauseStateChangedEvent, PauseType, ProtocolAction,
};

pub(crate) fn is_admin(env: &Env, caller: &Address) -> bool {
    env.storage()
        .instance()
        .get::<_, Address>(&DataKey::Admin)
        .is_some_and(|admin| admin == *caller)
}

pub(crate) fn is_guardian(env: &Env, caller: &Address) -> bool {
    env.storage()
        .instance()
        .get::<_, Address>(&DataKey::Guardian)
        .is_some_and(|guardian| guardian == *caller)
}

pub(crate) fn pause_is_active(env: &Env, operation: PauseType) -> bool {
    let key = DataKey::PauseState(operation);
    env.storage()
        .instance()
        .get(&key)
        .map(|state: PauseState| state.paused && env.ledger().sequence() < state.expires_at_ledger)
        .unwrap_or(false)
}

pub(crate) fn check_pause_status(env: &Env, action: ProtocolAction) {
    if pause_is_active(env, PauseType::All) {
        panic_with_error!(env, LendingError::Unauthorized);
    }
    let operation = match action {
        ProtocolAction::Deposit => PauseType::Deposit,
        ProtocolAction::Withdraw => PauseType::Withdraw,
        ProtocolAction::Borrow => PauseType::Borrow,
        ProtocolAction::Repay => PauseType::Repay,
        ProtocolAction::Liquidate => PauseType::Liquidation,
        ProtocolAction::FlashLoan => PauseType::FlashLoan,
    };
    if pause_is_active(env, operation) {
        panic_with_error!(env, LendingError::Unauthorized);
    }
}

pub(crate) fn read_emergency_state(env: &Env) -> EmergencyState {
    env.storage()
        .instance()
        .get(&DataKey::EmergencyState)
        .unwrap_or(EmergencyState::Normal)
}

pub(crate) fn set_emergency_state_internal(env: &Env, state: EmergencyState) {
    env.storage()
        .instance()
        .set(&DataKey::EmergencyState, &state);
}

pub(crate) fn check_emergency_status(env: &Env, action: ProtocolAction) -> Result<(), LendingError> {
    match read_emergency_state(env) {
        EmergencyState::Normal => {}
        EmergencyState::Shutdown => {
            panic_with_error!(env, LendingError::OperationDisabledDuringShutdown)
        }
        EmergencyState::Recovery => match action {
            ProtocolAction::Repay | ProtocolAction::Withdraw | ProtocolAction::Liquidate => {}
            _ => panic_with_error!(env, LendingError::ActionBlockedInRecovery),
        },
    }
    Ok(())
}

pub(crate) fn propose_admin(env: &Env, new_admin: Address) -> Result<(), LendingError> {
    require_initialized(env)?;
    let current_admin: Address = env
        .storage()
        .instance()
        .get(&DataKey::Admin)
        .ok_or(LendingError::NotInitialized)?;
    current_admin.require_auth();
    env.storage()
        .instance()
        .set(&DataKey::PendingAdmin, &new_admin);
    emit_admin_proposed(env, &current_admin, &new_admin);
    Ok(())
}

pub(crate) fn accept_admin(env: &Env) -> Result<(), LendingError> {
    require_initialized(env)?;
    let old_admin: Address = env
        .storage()
        .instance()
        .get(&DataKey::Admin)
        .ok_or(LendingError::NotInitialized)?;
    let pending_admin: Address = env
        .storage()
        .instance()
        .get(&DataKey::PendingAdmin)
        .ok_or(LendingError::PendingAdminNotSet)?;
    pending_admin.require_auth();
    env.storage()
        .instance()
        .set(&DataKey::Admin, &pending_admin);
    env.storage().instance().remove(&DataKey::PendingAdmin);

    // Record audit entry
    #[cfg(any(test, feature = "testutils"))]
    audit_log::record_audit_entry(
        env,
        String::from_str(env, "accept_admin"),
        pending_admin.clone(),
        None,
    );

    emit_admin_accepted(env, &old_admin, &pending_admin);
    Ok(())
}

pub(crate) fn set_guardian(env: &Env, guardian: Address) -> Result<(), LendingError> {
    let admin = require_stored_admin(env)?;

    let old_guardian: Option<Address> = env.storage().instance().get(&DataKey::Guardian);
    env.storage().instance().set(&DataKey::Guardian, &guardian);
    GuardianSetEvent {
        caller: admin.clone(),
        old_guardian,
        new_guardian: Some(guardian),
    }
    .publish(env);

    // Record audit entry
    #[cfg(any(test, feature = "testutils"))]
    audit_log::record_audit_entry(
        env,
        String::from_str(env, "set_guardian"),
        admin.clone(),
        None,
    );

    Ok(())
}

pub(crate) fn clear_guardian(env: &Env) -> Result<(), LendingError> {
    let admin = require_stored_admin(env)?;

    let old_guardian: Option<Address> = env.storage().instance().get(&DataKey::Guardian);
    env.storage().instance().remove(&DataKey::Guardian);
    GuardianSetEvent {
        caller: admin.clone(),
        old_guardian,
        new_guardian: None,
    }
    .publish(env);
    #[cfg(any(test, feature = "testutils"))]
    audit_log::record_audit_entry(env, String::from_str(env, "clear_guardian"), admin, None);
    Ok(())
}

pub(crate) fn get_guardian(env: &Env) -> Option<Address> {
    env.storage().instance().get(&DataKey::Guardian)
}

pub(crate) fn get_emergency_state(env: &Env) -> Option<EmergencyState> {
    env.storage().instance().get(&DataKey::EmergencyState)
}

pub(crate) fn set_emergency_state(
    env: &Env,
    caller: Address,
    new_state: EmergencyState,
) -> Result<(), LendingError> {
    require_initialized(env)?;
    caller.require_auth();
    let is_admin = is_admin(env, &caller);
    let is_guardian = is_guardian(env, &caller);
    let authorized = match new_state {
        EmergencyState::Shutdown => is_admin || is_guardian,
        EmergencyState::Recovery | EmergencyState::Normal => is_admin,
    };
    if !authorized {
        return Err(LendingError::Unauthorized);
    }

    let old_state = read_emergency_state(env);
    set_emergency_state_internal(env, new_state);
    EmergencyStateChangedEvent {
        caller: caller.clone(),
        old_state,
        new_state,
    }
    .publish(env);

    // Record audit entry
    #[cfg(any(test, feature = "testutils"))]
    let state_name = match new_state {
        EmergencyState::Normal => "set_state_normal",
        EmergencyState::Shutdown => "set_state_shutdown",
        EmergencyState::Recovery => "set_state_recovery",
    };
    #[cfg(any(test, feature = "testutils"))]
    audit_log::record_audit_entry(env, String::from_str(env, state_name), caller, None);

    Ok(())
}

pub(crate) fn set_pause(
    env: &Env,
    caller: Address,
    pause_type: PauseType,
    paused: bool,
    ttl_ledgers: u32,
) -> Result<(), LendingError> {
    require_initialized(env)?;
    caller.require_auth();
    let is_admin = is_admin(env, &caller);
    let is_guardian = is_guardian(env, &caller);
    if !(is_admin || (paused && is_guardian)) {
        return Err(LendingError::Unauthorized);
    }

    let expires_at_ledger = env.ledger().sequence().saturating_add(ttl_ledgers);

    let key = DataKey::PauseState(pause_type);
    let old_state = env.storage().instance().get(&key).unwrap_or(PauseState {
        paused: false,
        expires_at_ledger: 0,
    });
    if !paused && (!old_state.paused || env.ledger().sequence() >= old_state.expires_at_ledger) {
        return Ok(());
    }
    let new_state = PauseState {
        paused,
        expires_at_ledger,
    };
    env.storage().instance().set(&key, &new_state);
    PauseStateChangedEvent {
        caller: caller.clone(),
        operation: pause_type,
        old_state,
        new_state,
    }
    .publish(env);

    // Record audit entry
    #[cfg(any(test, feature = "testutils"))]
    let action_name = if paused { "set_pause" } else { "unset_pause" };
    #[cfg(any(test, feature = "testutils"))]
    audit_log::record_audit_entry(env, String::from_str(env, action_name), caller, None);

    Ok(())
}

pub(crate) fn get_pause_state(env: &Env, pause_type: PauseType) -> bool {
    if pause_is_active(env, PauseType::All) {
        return true;
    }
    pause_is_active(env, pause_type)
}
