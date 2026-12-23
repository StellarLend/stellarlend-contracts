//! Tests for the admin-gated `upgrade` entrypoint and the `version` view.
//!
//! The host keeps dispatching natively registered contracts to native code
//! even after their WASM is replaced. The default tests therefore check the
//! installed WASM hash and the stored state, while the ignored
//! `release_wasm_state_survives_upgrade` executes compiled code on both sides.

use super::{Grant, Upgraded, VestingContract, VestingContractClient, VestingError, VestingKey};
use soroban_sdk::{
    testutils::{Address as _, Events as _, Ledger as _},
    token, vec, Address, Bytes, BytesN, Env, Event as _, Executable, Vec,
};

const LINEAR_TOTAL: i128 = 1_000;
const MILESTONE_TOTAL: i128 = 500;

struct Fixture {
    env: Env,
    client: VestingContractClient<'static>,
    admin: Address,
    token: Address,
}

fn initialize_at(env: Env, contract_id: Address) -> Fixture {
    env.mock_all_auths();
    let admin = Address::generate(&env);
    let treasury = Address::generate(&env);
    let token = env
        .register_stellar_asset_contract_v2(Address::generate(&env))
        .address();
    token::StellarAssetClient::new(&env, &token).mint(&admin, &10_000);

    let client = VestingContractClient::new(&env, &contract_id);
    client.initialize(&admin, &treasury, &token);
    Fixture {
        env,
        client,
        admin,
        token,
    }
}

fn setup() -> Fixture {
    let env = Env::default();
    let contract_id = env.register(VestingContract, ());
    initialize_at(env, contract_id)
}

/// Smallest module the host accepts: a WASM header plus the environment
/// metadata section. `tag` goes in a trailing custom section to vary the hash.
fn minimal_wasm(env: &Env, tag: u8) -> Bytes {
    let mut wasm = Bytes::from_slice(env, b"\0asm\x01\0\0\0");
    // Custom section: 30 bytes, 17-byte name.
    wasm.extend_from_slice(b"\0\x1e\x11contractenvmetav0");
    // XDR `ScEnvMetaEntry`: kind 0, protocol version, pre-release 0.
    wasm.extend_from_slice(&0u32.to_be_bytes());
    wasm.extend_from_slice(&env.ledger().protocol_version().to_be_bytes());
    wasm.extend_from_slice(&0u32.to_be_bytes());
    append_tag_section(&mut wasm, tag);
    wasm
}

/// Append a custom section named by `tag`, changing the hash but not the code.
fn append_tag_section(wasm: &mut Bytes, tag: u8) {
    wasm.extend_from_slice(&[0, 2, 1, tag]);
}

fn upload(env: &Env, tag: u8) -> BytesN<32> {
    env.deployer().upload_contract_wasm(minimal_wasm(env, tag))
}

/// Create a partially claimed linear grant and a milestone grant.
fn seed_grants(f: &Fixture) -> (Address, Address) {
    let linear = Address::generate(&f.env);
    let milestone = Address::generate(&f.env);
    f.client
        .add_grant(&f.admin, &linear, &LINEAR_TOTAL, &0, &0, &1_000);
    f.client.add_grant_milestone(
        &f.admin,
        &milestone,
        &MILESTONE_TOTAL,
        &vec![&f.env, (600u64, 200i128), (900u64, 500i128)],
    );
    f.env.ledger().set_timestamp(250);
    assert_eq!(f.client.claim(&linear), 250);
    (linear, milestone)
}

/// Upgrade to `hash` and assert that grants, totals, and balances survive and
/// that the grants can still be claimed in full.
fn assert_state_survives_upgrade(f: &Fixture, hash: &BytesN<32>) {
    let (linear, milestone) = seed_grants(f);
    let token = token::Client::new(&f.env, &f.token);
    let linear_before: Vec<Grant> = f.client.get_grants(&linear);
    let milestone_before: Vec<Grant> = f.client.get_grants(&milestone);
    let locked_before = f.client.total_locked();
    let health_before = f.client.get_vault_health();
    assert_eq!(linear_before.len(), 1);
    assert_eq!(milestone_before.len(), 1);
    assert_eq!(locked_before, 1_250);

    f.client.upgrade(&f.admin, hash);

    assert_eq!(
        f.client.address.executable(),
        Some(Executable::Wasm(hash.clone()))
    );
    assert_eq!(f.client.version(), 2);
    assert_eq!(f.client.get_grants(&linear), linear_before);
    assert_eq!(f.client.get_grants(&milestone), milestone_before);
    assert_eq!(f.client.total_locked(), locked_before);
    assert_eq!(f.client.get_vault_health(), health_before);
    assert_eq!(f.client.get_admin(), Some(f.admin.clone()));

    f.env.ledger().set_timestamp(1_000);
    assert_eq!(f.client.claim(&linear), 750);
    assert_eq!(f.client.claim(&milestone), MILESTONE_TOTAL);
    assert_eq!(token.balance(&linear), LINEAR_TOTAL);
    assert_eq!(token.balance(&milestone), MILESTONE_TOTAL);
    assert_eq!(f.client.total_locked(), 0);
}

#[test]
fn admin_can_upgrade_and_version_increments() {
    let f = setup();
    assert_eq!(f.client.version(), 1);

    for (tag, old_version) in [(b'a', 1u32), (b'b', 2u32)] {
        let hash = upload(&f.env, tag);
        f.client.upgrade(&f.admin, &hash);

        // Read events first: each later invocation replaces them.
        let expected = Upgraded {
            old_version,
            new_version: old_version + 1,
            wasm_hash: hash.clone(),
        };
        assert_eq!(
            f.env.events().all(),
            [expected.to_xdr(&f.env, &f.client.address)]
        );
        assert_eq!(f.client.version(), old_version + 1);
        assert_eq!(
            f.client.address.executable(),
            Some(Executable::Wasm(hash.clone()))
        );
    }
}

#[test]
fn non_admin_upgrade_rejected() {
    let f = setup();
    let hash = upload(&f.env, b'a');
    let executable = f.client.address.executable();
    let attacker = Address::generate(&f.env);

    assert_eq!(
        f.client.try_upgrade(&attacker, &hash),
        Err(Ok(VestingError::Unauthorized))
    );

    // Naming the admin is not enough without the admin's signature.
    f.env.set_auths(&[]);
    assert!(f.client.try_upgrade(&f.admin, &hash).is_err());

    assert_eq!(f.client.version(), 1);
    assert_eq!(f.client.address.executable(), executable);
}

#[test]
fn upgrade_blocked_while_paused() {
    let f = setup();
    let hash = upload(&f.env, b'a');
    let executable = f.client.address.executable();
    f.client.pause(&f.admin);

    assert_eq!(
        f.client.try_upgrade(&f.admin, &hash),
        Err(Ok(VestingError::ContractPaused))
    );
    assert_eq!(f.client.version(), 1);
    assert_eq!(f.client.address.executable(), executable);

    f.client.resume(&f.admin);
    f.client.upgrade(&f.admin, &hash);
    assert_eq!(f.client.version(), 2);
}

#[test]
fn upgrade_to_unknown_wasm_leaves_state_unchanged() {
    let f = setup();
    let executable = f.client.address.executable();
    let unknown = BytesN::from_array(&f.env, &[7; 32]);

    assert!(f.client.try_upgrade(&f.admin, &unknown).is_err());
    assert_eq!(f.client.version(), 1);
    assert_eq!(f.client.address.executable(), executable);
}

#[test]
fn upgrade_rejects_version_overflow() {
    let f = setup();
    let hash = upload(&f.env, b'a');
    f.env.as_contract(&f.client.address, || {
        f.env
            .storage()
            .persistent()
            .set(&VestingKey::ContractVersion, &u32::MAX);
    });

    assert_eq!(
        f.client.try_upgrade(&f.admin, &hash),
        Err(Ok(VestingError::Overflow))
    );
    assert_eq!(f.client.version(), u32::MAX);
}

#[test]
fn grants_survive_upgrade() {
    let f = setup();
    let hash = upload(&f.env, b'a');
    assert_state_survives_upgrade(&f, &hash);
}

/// Same check with compiled code running before and after the upgrade.
#[test]
#[ignore = "needs `cargo build --release --target wasm32v1-none -p stellarlend-vesting`"]
fn release_wasm_state_survives_upgrade() {
    let target = std::env::var("CARGO_TARGET_DIR")
        .unwrap_or_else(|_| std::format!("{}/../../target", env!("CARGO_MANIFEST_DIR")));
    let path = std::format!("{target}/wasm32v1-none/release/stellarlend_vesting.wasm");
    let wasm = std::fs::read(&path).unwrap_or_else(|e| panic!("cannot read {path}: {e}"));

    let env = Env::default();
    let contract_id = env.register(wasm.as_slice(), ());
    let mut next = Bytes::from_slice(&env, &wasm);
    append_tag_section(&mut next, b'2');
    let hash = env.deployer().upload_contract_wasm(next);

    let f = initialize_at(env, contract_id);
    assert_state_survives_upgrade(&f, &hash);
}
