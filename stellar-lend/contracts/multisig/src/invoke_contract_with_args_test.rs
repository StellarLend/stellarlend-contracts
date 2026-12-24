//! End-to-end tests: MultisigContract executes an `InvokeContract` proposal
//! that carries non-empty typed arguments and successfully invokes the target
//! function with those arguments.
//!
//! # Structure
//!
//! * **`TargetContract`** – a minimal Soroban contract whose `record` entrypoint
//!   accepts one argument of each supported type (`u32`, `i128`, `Address`,
//!   `Symbol`), persists them, and returns a value that the multisig contract
//!   documents as ignored (`let _res: Val = env.invoke_contract(..); Ok(())`).
//!
//! * **Happy-path test** – `test_invoke_contract_with_args_end_to_end` walks
//!   through the full multisig lifecycle:
//!     1. Deploy and initialise the multisig (threshold = 2, three signers).
//!     2. Deploy the target contract.
//!     3. Create an `InvokeContract` proposal with typed args and the canonical
//!        action payload hash.
//!     4. Two signers approve (reaching the threshold).
//!     5. Execute the proposal.
//!     6. Assert the proposal is marked `Executed` and the target received every
//!        argument with the expected type and value. The target's return value
//!        is ignored by the multisig.
//!
//! * **Wrong-args guard test** – `test_invoke_contract_with_wrong_args_panics`
//!   checks that if the proposal is created with args that do NOT satisfy the
//!   target function's expected types the execution panics (type-mismatch at the
//!   cross-contract call boundary). This validates that the args field is
//!   genuinely forwarded rather than silently ignored.
//!
//! * **No-args test** – `test_invoke_contract_no_args_works` checks that a
//!   zero-argument target entrypoint still executes with an empty args vector.

use super::*;
use soroban_sdk::{
    contract, contractimpl, contracttype, testutils::Address as _, Address, Bytes, Env, IntoVal,
    Symbol, Val, Vec,
};

// ---------------------------------------------------------------------------
// Target contract
// ---------------------------------------------------------------------------

/// Minimal contract that accepts one argument of each type the multisig is
/// expected to forward. `record` persists every argument and returns a sentinel
/// value; the multisig contract discards cross-contract return values.
#[contract]
pub struct TargetContract;

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum TargetKey {
    Count,
    Amount,
    Owner,
    Tag,
    Value,
}

#[contractimpl]
impl TargetContract {
    /// Persist each typed argument and return a value the multisig ignores.
    pub fn record(env: Env, count: u32, amount: i128, owner: Address, tag: Symbol) -> u32 {
        env.storage().persistent().set(&TargetKey::Count, &count);
        env.storage().persistent().set(&TargetKey::Amount, &amount);
        env.storage().persistent().set(&TargetKey::Owner, &owner);
        env.storage().persistent().set(&TargetKey::Tag, &tag);
        88u32
    }

    pub fn get_count(env: Env) -> u32 {
        env.storage()
            .persistent()
            .get(&TargetKey::Count)
            .unwrap_or(0)
    }

    pub fn get_amount(env: Env) -> i128 {
        env.storage()
            .persistent()
            .get(&TargetKey::Amount)
            .unwrap_or(0)
    }

    pub fn get_owner(env: Env) -> Option<Address> {
        env.storage().persistent().get(&TargetKey::Owner)
    }

    pub fn get_tag(env: Env) -> Option<Symbol> {
        env.storage().persistent().get(&TargetKey::Tag)
    }

    /// Return the stored value, defaulting to 0.
    pub fn get_value(env: Env) -> u32 {
        env.storage()
            .persistent()
            .get(&TargetKey::Value)
            .unwrap_or(0)
    }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

fn make_env() -> Env {
    let env = Env::default();
    env.mock_all_auths();
    env
}

/// Deploy and initialise a 3-signer multisig with threshold = 2.
///
/// Returns `(multisig_contract_id, [s1, s2, s3])`.
fn setup_multisig(env: &Env) -> (Address, Vec<Address>) {
    let contract_id = env.register(MultisigContract, ());
    let client = MultisigContractClient::new(env, &contract_id);

    let s1 = Address::generate(env);
    let s2 = Address::generate(env);
    let s3 = Address::generate(env);
    let mut signers = Vec::new(env);
    signers.push_back(s1.clone());
    signers.push_back(s2.clone());
    signers.push_back(s3.clone());

    client.initialize(&signers, &2u32);
    (contract_id, signers)
}

/// Compute the canonical action payload hash exactly as the contract pins and
/// checks it during `execute_proposal`:
/// `sha256(ACTION_DOMAIN_SEPARATOR || action_xdr)`.
fn action_payload_hash(env: &Env, action: &ProposalAction) -> Bytes {
    MultisigContract::action_hash(env, action).to_bytes()
}

// ---------------------------------------------------------------------------
// Happy-path end-to-end test
// ---------------------------------------------------------------------------

/// Full lifecycle: propose → approve × 2 → execute → target received all typed
/// arguments and the ignored return value did not affect execution.
#[test]
fn test_invoke_contract_with_args_end_to_end() {
    let env = make_env();

    // ----- Set up multisig -------------------------------------------------
    let (multisig_id, signers) = setup_multisig(&env);
    let multisig = MultisigContractClient::new(&env, &multisig_id);

    // ----- Deploy target contract ------------------------------------------
    let target_id = env.register(TargetContract, ());
    let target = TargetContractClient::new(&env, &target_id);

    // Sanity: target starts at default (0).
    assert_eq!(target.get_value(), 0u32, "initial value must be 0");

    // ----- Build the InvokeContract action ---------------------------------
    let fn_symbol: Symbol = Symbol::new(&env, "record");
    let owner = Address::generate(&env);
    let tag = Symbol::new(&env, "deposit");
    let count: u32 = 42;
    let amount: i128 = -1_000_000;

    // Build the args Vec<Val> with one argument of each supported type.
    let mut args: Vec<Val> = Vec::new(&env);
    args.push_back(count.into_val(&env));
    args.push_back(amount.into_val(&env));
    args.push_back(owner.clone().into_val(&env));
    args.push_back(tag.clone().into_val(&env));

    let action = ProposalAction::InvokeContract(
        target_id.clone(),
        fn_symbol.clone(),
        args.clone(),
    );

    // Canonical payload hash matching what execute_proposal verifies.
    let payload_hash = action_payload_hash(&env, &action);

    // ----- Create the proposal ---------------------------------------------
    let id = multisig.create_proposal(
        &signers.get(0).unwrap(),
        &action,
        &payload_hash,
        &500u64,
    );

    // Verify it exists and is Active.
    let p = multisig.get_proposal(&id);
    assert_eq!(p.status, ProposalStatus::Active);

    // ----- Two signers approve (threshold = 2) -----------------------------
    multisig.approve_proposal(&signers.get(0).unwrap(), &id);
    // After the first approval the proposal is still Active (1 < 2).
    assert_eq!(multisig.get_proposal(&id).status, ProposalStatus::Active);

    multisig.approve_proposal(&signers.get(1).unwrap(), &id);
    // After the second approval it transitions to Passed.
    assert_eq!(multisig.get_proposal(&id).status, ProposalStatus::Passed);

    // ----- Execute ---------------------------------------------------------
    multisig.execute_proposal(&signers.get(0).unwrap(), &id, &payload_hash);

    // The proposal must be marked Executed. `TargetContract::record` returns
    // 88u32, which the multisig discards, so execution still succeeds.
    assert_eq!(
        multisig.get_proposal(&id).status,
        ProposalStatus::Executed,
        "proposal must be Executed after execute_proposal"
    );

    // The target must have received each argument with the right type/value.
    assert_eq!(
        target.get_count(),
        count,
        "target count must match the forwarded u32"
    );
    assert_eq!(
        target.get_amount(),
        amount,
        "target amount must match the forwarded i128"
    );
    assert_eq!(
        target.get_owner(),
        Some(owner),
        "target owner must match the forwarded Address"
    );
    assert_eq!(
        target.get_tag(),
        Some(tag),
        "target tag must match the forwarded Symbol"
    );
}

// ---------------------------------------------------------------------------
// Negative: wrong args type causes execution to panic
// ---------------------------------------------------------------------------

/// If the action is created with arguments that do not match the target
/// function's parameter types (a `Bytes` blob instead of `u32, i128, Address,
/// Symbol`), the cross-contract invocation must panic — proving the args field
/// is genuinely forwarded and not silently dropped.
#[test]
#[should_panic]
fn test_invoke_contract_with_wrong_args_panics() {
    let env = make_env();

    let (multisig_id, signers) = setup_multisig(&env);
    let multisig = MultisigContractClient::new(&env, &multisig_id);

    let target_id = env.register(TargetContract, ());

    let fn_symbol: Symbol = Symbol::new(&env, "record");

    // Wrong type: pass a Bytes blob where typed args are expected.
    let mut args: Vec<Val> = Vec::new(&env);
    let bad_arg: Bytes = Bytes::from_slice(&env, b"not_typed_args");
    args.push_back(bad_arg.into_val(&env));

    let action = ProposalAction::InvokeContract(target_id.clone(), fn_symbol, args);
    let payload_hash = action_payload_hash(&env, &action);

    let id = multisig.create_proposal(
        &signers.get(0).unwrap(),
        &action,
        &payload_hash,
        &500u64,
    );

    multisig.approve_proposal(&signers.get(0).unwrap(), &id);
    multisig.approve_proposal(&signers.get(1).unwrap(), &id);

    // This must panic because `record` expects typed (u32, i128, Address,
    // Symbol) arguments, not Bytes.
    multisig.execute_proposal(&signers.get(0).unwrap(), &id, &payload_hash);
}

// ---------------------------------------------------------------------------
// Verify empty-args still works for zero-parameter functions
// ---------------------------------------------------------------------------

/// A zero-argument cross-contract call still works when `args` is empty.
/// This ensures the fix is backward-compatible for no-arg entrypoints.
#[test]
fn test_invoke_contract_no_args_works() {
    let env = make_env();

    let (multisig_id, signers) = setup_multisig(&env);
    let multisig = MultisigContractClient::new(&env, &multisig_id);

    let target_id = env.register(TargetContract, ());
    let target = TargetContractClient::new(&env, &target_id);

    // `get_value` takes no arguments. Use it as the target function to prove
    // that invoking with an empty Vec<Val> still works end-to-end.
    let fn_symbol: Symbol = Symbol::new(&env, "get_value");
    let args: Vec<Val> = Vec::new(&env);

    let action = ProposalAction::InvokeContract(target_id.clone(), fn_symbol, args);
    let payload_hash = action_payload_hash(&env, &action);

    let id = multisig.create_proposal(
        &signers.get(0).unwrap(),
        &action,
        &payload_hash,
        &500u64,
    );

    multisig.approve_proposal(&signers.get(0).unwrap(), &id);
    multisig.approve_proposal(&signers.get(1).unwrap(), &id);
    multisig.execute_proposal(&signers.get(0).unwrap(), &id, &payload_hash);

    // Value is still 0 (get_value doesn't mutate state), proposal is Executed.
    assert_eq!(target.get_value(), 0u32);
    assert_eq!(multisig.get_proposal(&id).status, ProposalStatus::Executed);
}
