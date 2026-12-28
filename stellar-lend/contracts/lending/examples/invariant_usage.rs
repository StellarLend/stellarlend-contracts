//! Example: Using Reserve Invariant Checking
//!
//! The reserve invariant helpers (`check_invariant_before`,
//! `check_invariant_after`, `compute_expected_reserve` and the
//! `with_invariant_check!` macro) are compiled only for the lending crate's own
//! tests, so they never reach the release WASM and cannot be imported here.
//!
//! The runnable walkthrough lives next to them, in the `usage_examples` module
//! of `src/invariants.rs`. Run it with:
//!
//! ```text
//! cargo test -p stellarlend-lending --lib invariants::usage_examples
//! ```
//!
//! See `docs/RESERVE_INVARIANT_CHECKING.md` for the full design.

fn main() {
    println!("Reserve invariant usage examples run as unit tests:");
    println!("  cargo test -p stellarlend-lending --lib invariants::usage_examples");
}
