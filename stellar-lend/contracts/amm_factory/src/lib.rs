#![no_std]
//! `stellarlend-amm-factory` — Soroban pool factory contract for StellarLend AMM.
//!
//! Deploys and indexes [`stellarlend-amm`](../amm) constant-product pools by
//! canonical token pair so front-ends, indexers, and lending contracts can
//! deterministically discover the single pool for any `(token_a, token_b)` pair.
//!
//! # Pool Admin Policy
//!
//! When [`AmmFactoryContract::create_pool`] deploys a new AMM pool, the factory
//! contract itself (`env.current_contract_address()`) is passed as the `admin`
//! argument to the pool's `initialize(admin, token_a, token_b, fee_bps)` entry
//! point. This allows `create_pool` to be called permissionlessly while
//! ensuring the pool's `admin.require_auth()` check succeeds atomically within
//! the same transaction.
//!
//! # Canonical Pair Addressing
//!
//! Token pairs are canonicalized by sorting `(token_a, token_b)` in ascending
//! order before computing the deployment salt (`sha256(xdr(token_0) || xdr(token_1))`)
//! and before reading or writing the persistent `DataKey::Pool(token_0, token_1)`
//! registry entry. As a result, `(A, B)` and `(B, A)` always resolve to the
//! same pool address, and attempting to create a pool for an already-registered
//! pair returns [`FactoryError::PoolExists`].

use soroban_sdk::xdr::ToXdr;
use soroban_sdk::{
    contract, contracterror, contractimpl, contracttype, Address, Bytes, BytesN, Env, IntoVal,
    Symbol, Val, Vec,
};
use stellar_lend_common::ttl;

/// Error codes returned by [`AmmFactoryContract`].
///
/// All discriminants are stable `u32` values documented in `ERROR_CODES.md`.
#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum FactoryError {
    /// Factory has already been initialized.
    AlreadyInitialized = 1,
    /// Factory has not been initialized yet.
    NotInitialized = 2,
    /// `token_a` and `token_b` must be distinct token addresses.
    IdenticalTokens = 3,
    /// A pool for the canonical `(token_a, token_b)` pair already exists.
    PoolExists = 4,
    /// Pool count overflowed `u32::MAX`.
    Overflow = 5,
}

/// Persistent storage keys for [`AmmFactoryContract`].
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum DataKey {
    /// Factory administrator address (authorized to update `PoolWasmHash`).
    Admin,
    /// Uploaded WASM hash of the AMM pool contract deployed by `create_pool`.
    PoolWasmHash,
    /// Canonical `(token_0, token_1)` pair -> deployed pool contract address.
    Pool(Address, Address),
    /// Total number of pools deployed by this factory.
    PoolCount,
    /// Zero-based index -> deployed pool contract address.
    PoolAt(u32),
}

/// Returns `(token_a, token_b)` in canonical ascending order.
fn canonical_pair(token_a: &Address, token_b: &Address) -> (Address, Address) {
    if token_a < token_b {
        (token_a.clone(), token_b.clone())
    } else {
        (token_b.clone(), token_a.clone())
    }
}

/// Derives a deterministic 32-byte deployment salt from a canonical token pair.
fn pair_salt(env: &Env, token_0: &Address, token_1: &Address) -> BytesN<32> {
    let mut payload = Bytes::new(env);
    payload.append(&token_0.clone().to_xdr(env));
    payload.append(&token_1.clone().to_xdr(env));
    env.crypto().sha256(&payload).into()
}

#[contract]
pub struct AmmFactoryContract;

#[contractimpl]
impl AmmFactoryContract {
    /// Initializes the factory with its `admin` and the AMM pool `pool_wasm_hash`.
    ///
    /// One-shot: calling `initialize` more than once returns
    /// [`FactoryError::AlreadyInitialized`].
    pub fn initialize(
        env: Env,
        admin: Address,
        pool_wasm_hash: BytesN<32>,
    ) -> Result<(), FactoryError> {
        if env.storage().persistent().has(&DataKey::Admin) {
            return Err(FactoryError::AlreadyInitialized);
        }
        admin.require_auth();

        ttl::set_persistent(&env, &DataKey::Admin, &admin);
        ttl::set_persistent(&env, &DataKey::PoolWasmHash, &pool_wasm_hash);
        ttl::set_persistent(&env, &DataKey::PoolCount, &0u32);

        Ok(())
    }

    /// Updates the AMM pool WASM hash used for subsequent [`create_pool`] calls.
    ///
    /// Admin-only: requires authorization from the stored factory `admin`.
    pub fn set_pool_wasm_hash(
        env: Env,
        new_wasm_hash: BytesN<32>,
    ) -> Result<(), FactoryError> {
        let persistent = env.storage().persistent();
        let admin: Address = persistent
            .get(&DataKey::Admin)
            .ok_or(FactoryError::NotInitialized)?;
        admin.require_auth();

        ttl::set_persistent(&env, &DataKey::PoolWasmHash, &new_wasm_hash);
        ttl::bump_persistent(&env, &DataKey::Admin);

        Ok(())
    }

    /// Deploys and initializes a new AMM pool for `(token_a, token_b)` with `fee_bps`.
    ///
    /// - Rejects identical tokens with [`FactoryError::IdenticalTokens`].
    /// - Canonicalizes `(token_a, token_b)` so `(A, B)` and `(B, A)` map to the
    ///   same pool; if a pool already exists, returns [`FactoryError::PoolExists`].
    /// - Deploys the pool deterministically with
    ///   `env.deployer().with_current_contract(salt).deploy_v2(wasm_hash, ())`
    ///   and immediately invokes `initialize(factory_address, token_0, token_1, fee_bps)`.
    pub fn create_pool(
        env: Env,
        token_a: Address,
        token_b: Address,
        fee_bps: i128,
    ) -> Result<Address, FactoryError> {
        let persistent = env.storage().persistent();
        let wasm_hash: BytesN<32> = persistent
            .get(&DataKey::PoolWasmHash)
            .ok_or(FactoryError::NotInitialized)?;

        if token_a == token_b {
            return Err(FactoryError::IdenticalTokens);
        }

        let (token_0, token_1) = canonical_pair(&token_a, &token_b);
        let pool_key = DataKey::Pool(token_0.clone(), token_1.clone());
        if persistent.has(&pool_key) {
            return Err(FactoryError::PoolExists);
        }

        let count: u32 = persistent.get(&DataKey::PoolCount).unwrap_or(0u32);
        let next_count = count.checked_add(1).ok_or(FactoryError::Overflow)?;

        let salt = pair_salt(&env, &token_0, &token_1);
        let pool_address = env
            .deployer()
            .with_current_contract(salt)
            .deploy_v2(wasm_hash, ());

        let init_args: Vec<Val> = (
            env.current_contract_address(),
            token_0,
            token_1,
            fee_bps,
        )
            .into_val(&env);
        env.invoke_contract::<()>(&pool_address, &Symbol::new(&env, "initialize"), init_args);

        let index_key = DataKey::PoolAt(count);
        ttl::set_persistent(&env, &pool_key, &pool_address);
        ttl::set_persistent(&env, &index_key, &pool_address);
        ttl::set_persistent(&env, &DataKey::PoolCount, &next_count);
        ttl::bump_persistent(&env, &DataKey::PoolWasmHash);

        Ok(pool_address)
    }

    /// Returns the deployed pool address for `(token_a, token_b)`, regardless of
    /// argument order, or `None` if no pool exists for the pair.
    pub fn get_pool(env: Env, token_a: Address, token_b: Address) -> Option<Address> {
        if token_a == token_b {
            return None;
        }
        let (token_0, token_1) = canonical_pair(&token_a, &token_b);
        env.storage()
            .persistent()
            .get(&DataKey::Pool(token_0, token_1))
    }

    /// Returns the total number of pools deployed by this factory.
    pub fn pool_count(env: Env) -> u32 {
        env.storage()
            .persistent()
            .get(&DataKey::PoolCount)
            .unwrap_or(0u32)
    }

    /// Returns the pool address at zero-based `index`, or `None` if out of range.
    pub fn pool_at(env: Env, index: u32) -> Option<Address> {
        env.storage().persistent().get(&DataKey::PoolAt(index))
    }

    /// Returns the configured factory admin, if initialized.
    pub fn get_admin(env: Env) -> Option<Address> {
        env.storage().persistent().get(&DataKey::Admin)
    }

    /// Returns the currently configured AMM pool WASM hash, if initialized.
    pub fn get_pool_wasm_hash(env: Env) -> Option<BytesN<32>> {
        env.storage().persistent().get(&DataKey::PoolWasmHash)
    }
}

#[cfg(test)]
mod tests {
    extern crate std;

    use std::path::PathBuf;
    use std::process::Command;
    use std::sync::OnceLock;

    use soroban_sdk::testutils::Address as _;
    use soroban_sdk::{Address, BytesN, Env};
    use stellarlend_amm::AmmContractClient;

    use super::{AmmFactoryContract, AmmFactoryContractClient, FactoryError};

    static AMM_WASM_BYTES: OnceLock<std::vec::Vec<u8>> = OnceLock::new();

    /// Builds `stellarlend-amm` to WASM once per test process (in a separate
    /// target directory to avoid cargo lockfile contention) and returns the
    /// compiled `.wasm` bytes for `env.deployer().upload_contract_wasm`.
    fn amm_wasm_bytes() -> &'static [u8] {
        AMM_WASM_BYTES
            .get_or_init(|| {
                let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
                let workspace_dir = manifest_dir
                    .parent()
                    .and_then(|p| p.parent())
                    .expect("workspace dir");
                let amm_manifest = workspace_dir.join("contracts/amm/Cargo.toml");
                let target_dir = workspace_dir.join("target/amm-factory-test-wasm");

                for target in ["wasm32v1-none", "wasm32-unknown-unknown"] {
                    let wasm_path = target_dir
                        .join(target)
                        .join("release")
                        .join("stellarlend_amm.wasm");
                    if wasm_path.exists() {
                        return std::fs::read(&wasm_path).expect("read cached amm wasm");
                    }

                    let status = Command::new("cargo")
                        .args([
                            "build",
                            "--manifest-path",
                            amm_manifest.to_str().expect("amm manifest path"),
                            "--target",
                            target,
                            "--release",
                            "--target-dir",
                            target_dir.to_str().expect("target dir path"),
                        ])
                        .status();

                    if let Ok(s) = status {
                        if s.success() && wasm_path.exists() {
                            return std::fs::read(&wasm_path).expect("read built amm wasm");
                        }
                    }
                }

                panic!(
                    "failed to build stellarlend-amm WASM for tests; ensure wasm32v1-none or wasm32-unknown-unknown target is installed"
                );
            })
            .as_slice()
    }

    fn setup_factory() -> (Env, Address, AmmFactoryContractClient<'static>, BytesN<32>) {
        let env = Env::default();
        env.mock_all_auths();

        let wasm_hash = env.deployer().upload_contract_wasm(amm_wasm_bytes());
        let factory_id = env.register(AmmFactoryContract, ());
        let client = AmmFactoryContractClient::new(&env, &factory_id);
        let admin = Address::generate(&env);

        client.initialize(&admin, &wasm_hash);

        (env, admin, client, wasm_hash)
    }

    #[test]
    fn create_pool_deploys_initialised_pool() {
        let (env, _admin, factory, _wasm_hash) = setup_factory();
        let token_a = Address::generate(&env);
        let token_b = Address::generate(&env);

        let pool_addr = factory.create_pool(&token_a, &token_b, &30);

        assert_eq!(factory.get_pool(&token_a, &token_b), Some(pool_addr.clone()));
        assert_eq!(factory.pool_count(), 1);
        assert_eq!(factory.pool_at(&0), Some(pool_addr.clone()));

        // Verify the deployed AMM pool was initialized in the same call.
        let pool_client = AmmContractClient::new(&env, &pool_addr);
        assert_eq!(pool_client.get_fee_bps(), 30);
        assert_eq!(pool_client.get_reserves(), (0, 0));
    }

    #[test]
    fn reverse_pair_returns_same_pool() {
        let (env, _admin, factory, _wasm_hash) = setup_factory();
        let token_a = Address::generate(&env);
        let token_b = Address::generate(&env);

        let pool_addr = factory.create_pool(&token_a, &token_b, &25);

        assert_eq!(factory.get_pool(&token_a, &token_b), Some(pool_addr.clone()));
        assert_eq!(factory.get_pool(&token_b, &token_a), Some(pool_addr));
    }

    #[test]
    fn duplicate_pair_rejected() {
        let (env, _admin, factory, _wasm_hash) = setup_factory();
        let token_a = Address::generate(&env);
        let token_b = Address::generate(&env);

        let _pool = factory.create_pool(&token_a, &token_b, &30);

        // Same order rejected with PoolExists.
        let err_same = factory.try_create_pool(&token_a, &token_b, &30);
        assert_eq!(err_same, Err(Ok(FactoryError::PoolExists)));

        // Reversed order also rejected with PoolExists.
        let err_rev = factory.try_create_pool(&token_b, &token_a, &30);
        assert_eq!(err_rev, Err(Ok(FactoryError::PoolExists)));
        assert_eq!(factory.pool_count(), 1);
    }

    #[test]
    fn identical_tokens_rejected() {
        let (env, _admin, factory, _wasm_hash) = setup_factory();
        let token_a = Address::generate(&env);

        let err = factory.try_create_pool(&token_a, &token_a, &30);
        assert_eq!(err, Err(Ok(FactoryError::IdenticalTokens)));
        assert_eq!(factory.get_pool(&token_a, &token_a), None);
        assert_eq!(factory.pool_count(), 0);
    }

    #[test]
    fn only_admin_can_set_wasm_hash() {
        let env = Env::default();
        let wasm_hash = env.deployer().upload_contract_wasm(amm_wasm_bytes());
        let factory_id = env.register(AmmFactoryContract, ());
        let factory = AmmFactoryContractClient::new(&env, &factory_id);
        let admin = Address::generate(&env);

        env.mock_all_auths();
        factory.initialize(&admin, &wasm_hash);

        let new_hash = BytesN::from_array(&env, &[7u8; 32]);
        factory.set_pool_wasm_hash(&new_hash);
        assert_eq!(factory.get_pool_wasm_hash(), Some(new_hash));

        // Without admin auth, set_pool_wasm_hash must fail authorization.
        env.set_auths(&[]);
        let unauthorized_hash = BytesN::from_array(&env, &[9u8; 32]);
        let res = factory.try_set_pool_wasm_hash(&unauthorized_hash);
        assert!(res.is_err());
    }

    #[test]
    fn pools_enumerable() {
        let (env, _admin, factory, _wasm_hash) = setup_factory();
        let t0 = Address::generate(&env);
        let t1 = Address::generate(&env);
        let t2 = Address::generate(&env);

        assert_eq!(factory.pool_count(), 0);
        assert_eq!(factory.pool_at(&0), None);

        let p0 = factory.create_pool(&t0, &t1, &30);
        let p1 = factory.create_pool(&t1, &t2, &20);
        let p2 = factory.create_pool(&t0, &t2, &10);

        assert_eq!(factory.pool_count(), 3);
        assert_eq!(factory.pool_at(&0), Some(p0));
        assert_eq!(factory.pool_at(&1), Some(p1));
        assert_eq!(factory.pool_at(&2), Some(p2));
        assert_eq!(factory.pool_at(&3), None);
    }

    #[test]
    fn initialize_twice_rejected_and_uninitialized_rejected() {
        let env = Env::default();
        env.mock_all_auths();
        let factory_id = env.register(AmmFactoryContract, ());
        let factory = AmmFactoryContractClient::new(&env, &factory_id);
        let admin = Address::generate(&env);
        let token_a = Address::generate(&env);
        let token_b = Address::generate(&env);
        let dummy_hash = BytesN::from_array(&env, &[1u8; 32]);

        assert_eq!(
            factory.try_create_pool(&token_a, &token_b, &30),
            Err(Ok(FactoryError::NotInitialized))
        );
        assert_eq!(
            factory.try_set_pool_wasm_hash(&dummy_hash),
            Err(Ok(FactoryError::NotInitialized))
        );

        factory.initialize(&admin, &dummy_hash);
        assert_eq!(factory.get_admin(), Some(admin.clone()));
        assert_eq!(
            factory.try_initialize(&admin, &dummy_hash),
            Err(Ok(FactoryError::AlreadyInitialized))
        );
    }
}
