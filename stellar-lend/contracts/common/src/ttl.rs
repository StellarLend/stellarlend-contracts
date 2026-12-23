use soroban_sdk::{Env, IntoVal, Val};

pub const PERSISTENT_TTL_LEDGERS: u32 = 1_000_000;

pub fn extend_persistent_ttl<K>(env: &Env, key: &K)
where
    K: IntoVal<Env, Val>,
{
    let extend_to = env.storage().max_ttl().min(PERSISTENT_TTL_LEDGERS);
    if extend_to > 0 && env.storage().persistent().has(key) {
        env.storage()
            .persistent()
            .extend_ttl(key, extend_to / 2 + 1, extend_to);
    }
}
