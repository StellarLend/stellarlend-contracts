#[cfg(test)]
extern crate std;
#[cfg(test)]
use std::string::ToString;

#[cfg(test)]
use crate::test_harness::VestingContract;

#[test]
fn grant_count_zero_for_unknown() {
    let contract = VestingContract::new("admin", "treasury");
    assert_eq!(contract.get_grant_count("nobody"), 0);
}

#[test]
fn grant_count_after_three_grants() {
    let mut contract = VestingContract::new("admin", "treasury");
    contract.add_grant("admin", "alice", 100, 0, 1000, 0).unwrap();
    contract.add_grant("admin", "alice", 200, 0, 1000, 0).unwrap();
    contract.add_grant("admin", "alice", 300, 0, 1000, 0).unwrap();
    assert_eq!(contract.get_grant_count("alice"), 3);
}

#[test]
fn grant_at_returns_each_in_order() {
    let mut contract = VestingContract::new("admin", "treasury");
    contract.add_grant("admin", "alice", 100, 0, 1000, 0).unwrap();
    contract.add_grant("admin", "alice", 200, 0, 2000, 0).unwrap();

    let g0 = contract.get_grant_at("alice", 0).expect("index 0 should exist");
    let g1 = contract.get_grant_at("alice", 1).expect("index 1 should exist");
    assert_eq!(g0.total, 100);
    assert_eq!(g1.total, 200);
}

#[test]
fn grant_at_out_of_range_none() {
    let mut contract = VestingContract::new("admin", "treasury");
    contract.add_grant("admin", "alice", 100, 0, 1000, 0).unwrap();
    assert!(contract.get_grant_at("alice", 1).is_none());
    assert!(contract.get_grant_at("alice", 99).is_none());
    assert!(contract.get_grant_at("nobody", 0).is_none());
}
