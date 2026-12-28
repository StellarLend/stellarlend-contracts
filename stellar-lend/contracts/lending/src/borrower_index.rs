use soroban_sdk::{Address, Env, Vec};

use crate::{ttl, DataKey};

/// Maximum number of borrowers touched by one paged operation.
pub const BORROWER_PAGE_SIZE: u32 = 100;

pub fn page_count(env: &Env) -> u32 {
    env.storage().instance().get(&DataKey::BorrowerPageCount).unwrap_or(0)
}

pub fn read_page(env: &Env, page: u32) -> Vec<Address> {
    let key = DataKey::BorrowerPage(page);
    let value = env.storage().persistent().get(&key).unwrap_or_else(|| soroban_sdk::vec![env]);
    ttl::bump_global(env, &key);
    value
}

pub fn register(env: &Env, user: &Address) {
    let marker = DataKey::IsBorrower(user.clone());
    if env.storage().persistent().has(&marker) {
        ttl::bump_global(env, &marker);
        return;
    }
    env.storage().persistent().set(&marker, &true);
    ttl::bump_global(env, &marker);

    let count: u32 = env.storage().persistent().get(&DataKey::BorrowerCount).unwrap_or(0);
    let page = count / BORROWER_PAGE_SIZE;
    let mut borrowers = read_page(env, page);
    borrowers.push_back(user.clone());
    let page_key = DataKey::BorrowerPage(page);
    env.storage().persistent().set(&page_key, &borrowers);
    ttl::bump_global(env, &page_key);
    env.storage().persistent().set(&DataKey::BorrowerCount, &(count + 1));
    ttl::bump_global(env, &DataKey::BorrowerCount);
    if page == page_count(env) {
        env.storage().instance().set(&DataKey::BorrowerPageCount, &(page + 1));
    }
}

pub fn all_borrowers(env: &Env) -> Vec<Address> {
    let mut result = soroban_sdk::vec![env];
    for page in 0..page_count(env) {
        let current = read_page(env, page);
        for i in 0..current.len() { result.push_back(current.get(i).unwrap()); }
    }
    result
}
