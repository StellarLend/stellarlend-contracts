// Fixture lending contract source for interface sync tests.

pub fn reserve_flash_loan() {}

impl LendingContract {
    pub fn internal_unannotated_helper() {}
}

#[contractimpl]
impl MockAmm {
    pub fn swap() {}
}

#[contractimpl]
impl LendingContract {
    pub fn initialize(env: Env, admin: Address) {
        // pub fn commented_out_fn() {}
        let _s = "pub fn in_string_literal() {}";
    }

    pub fn deposit(env: Env, user: Address, amount: i128) -> i128 {
        fn nested_helper() {}
        amount
    }

    pub fn withdraw(env: Env, user: Address, amount: i128) -> i128 {
        amount
    }

    fn private_helper() {}
}
