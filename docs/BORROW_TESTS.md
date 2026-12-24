# Borrow Function Test Suite

This page maps borrow rules to the tests currently present in
`stellar-lend/contracts/lending`. Tests in the coverage table are enabled; tests
marked `#[ignore]` are listed separately under [Known gaps / ignored tests](#known-gaps--ignored-tests)
and must not be counted as coverage.

## Active coverage

| Borrow rule | Test file and test names | Run |
|---|---|---|
| Minimum borrow amount | [`src/lib.rs`](../stellar-lend/contracts/lending/src/lib.rs): `test_borrow_below_minimum_rejected`, `test_borrow_exactly_minimum_accepted` | `cargo test -p stellarlend-lending --lib test_borrow_below_minimum_rejected`<br>`cargo test -p stellarlend-lending --lib test_borrow_exactly_minimum_accepted` |
| Maximum LTV and collateral boundary | [`tests/ltv_threshold_test.rs`](../stellar-lend/contracts/lending/tests/ltv_threshold_test.rs): `borrow_limited_by_ltv_not_threshold`<br>[`src/borrow_health_factor_test.rs`](../stellar-lend/contracts/lending/src/borrow_health_factor_test.rs): `borrow_one_unit_past_health_factor_threshold_rejected`, `healthy_borrow_succeeds_with_sufficient_collateral` | `cargo test -p stellarlend-lending --test ltv_threshold_test borrow_limited_by_ltv_not_threshold`<br>`cargo test -p stellarlend-lending --lib borrow_health_factor_test` |
| Maximum-borrow formula properties | [`src/max_borrow_proptest.rs`](../stellar-lend/contracts/lending/src/max_borrow_proptest.rs): `solvency_bound`, `exact_formula`, `ltv_monotonicity` (pure formula properties; not an end-to-end contract test) | `cargo test -p stellarlend-lending --lib max_borrow_proptest` |
| Protocol debt ceiling | [`tests/borrow_against_collateral_test.rs`](../stellar-lend/contracts/lending/tests/borrow_against_collateral_test.rs): `borrow_against_collateral_enforces_debt_ceiling` | `cargo test -p stellarlend-lending --test borrow_against_collateral_test borrow_against_collateral_enforces_debt_ceiling` |
| Isolation debt ceiling | [`tests/borrow_against_collateral_test.rs`](../stellar-lend/contracts/lending/tests/borrow_against_collateral_test.rs): `borrow_against_collateral_enforces_isolation_ceiling` | `cargo test -p stellarlend-lending --test borrow_against_collateral_test borrow_against_collateral_enforces_isolation_ceiling` |
| Borrow-index accrual | [`src/borrow_index_test.rs`](../stellar-lend/contracts/lending/src/borrow_index_test.rs): `test_index_advances_on_borrow` | `cargo test -p stellarlend-lending --lib borrow_index_test` |
| Accrued debt during a subsequent borrow | [`tests/borrow_against_collateral_test.rs`](../stellar-lend/contracts/lending/tests/borrow_against_collateral_test.rs): `isolation_debt_tracks_principal_delta_including_accrued_interest` | `cargo test -p stellarlend-lending --test borrow_against_collateral_test isolation_debt_tracks_principal_delta_including_accrued_interest` |
| Emergency shutdown and recovery gating | [`src/emergency_state_matrix_test.rs`](../stellar-lend/contracts/lending/src/emergency_state_matrix_test.rs): `shutdown_blocks_borrow`, `recovery_blocks_borrow` | `cargo test -p stellarlend-lending --lib emergency_state_matrix_test` |

`src` unit-test commands use Cargo's `--lib` target and module/test-name filter.
Tests under `tests/` are separate integration-test targets, so their commands
use `--test` instead.

## Known gaps / ignored tests

Borrow-specific granular pause coverage is currently ignored, so pause gating
should not be described as actively tested: [`src/granular_pause_ops_test.rs`](../stellar-lend/contracts/lending/src/granular_pause_ops_test.rs):
`borrow_specific_pause_blocks_borrow`, `borrow_all_pause_blocks_borrow`;
[`src/cross_asset_test.rs`](../stellar-lend/contracts/lending/src/cross_asset_test.rs):
`test_borrow_asset_paused`.

Other borrow and borrow-adjacent tests marked `#[ignore]`:

- [`src/borrow_health_factor_test.rs`](../stellar-lend/contracts/lending/src/borrow_health_factor_test.rs):
  `borrow_at_exact_health_factor_threshold_succeeds`,
  `borrow_rejects_when_weighted_collateral_multiplication_overflows`,
  `borrow_rejects_when_post_borrow_total_debt_exceeds_ceiling_by_one`,
  `borrow_at_exact_debt_ceiling_succeeds`,
  `second_borrow_with_accrued_interest_requires_extra_collateral`.
- [`src/borrow_isolation_tier_test.rs`](../stellar-lend/contracts/lending/src/borrow_isolation_tier_test.rs):
  `test_borrow_within_isolation_ceiling_succeeds`,
  `test_borrow_exceeding_isolation_ceiling_rejected`,
  `test_cumulative_borrows_reach_isolation_ceiling`,
  `test_repay_frees_isolation_tier_capacity`,
  `test_full_repay_resets_isolation_debt`,
  `test_disabling_isolation_removes_ceiling_check`.
- [`src/isolation_mode_test.rs`](../stellar-lend/contracts/lending/src/isolation_mode_test.rs):
  `test_non_isolated_asset_borrow_unrestricted`,
  `test_non_isolated_asset_isolation_debt_not_tracked`,
  `test_isolated_borrow_within_ceiling_succeeds`,
  `test_isolated_borrow_exactly_at_ceiling_succeeds`,
  `test_isolated_borrow_exceeds_ceiling_rejected`,
  `test_isolation_debt_increments_on_borrow`,
  `test_cumulative_borrows_hit_ceiling`,
  `test_cumulative_borrows_just_within_ceiling`,
  `test_isolation_debt_decrements_on_repay`,
  `test_full_repay_resets_isolation_debt`,
  `test_repay_frees_ceiling_space_for_new_borrow`,
  `test_ceiling_update_tightens_immediately`,
  `test_ceiling_update_relaxes_immediately`,
  `test_disabling_isolation_removes_ceiling_enforcement`,
  `test_check_isolation_ceiling_view_reflects_outstanding_debt`,
  `test_over_repay_does_not_make_isolation_debt_negative`,
  `test_large_ceiling_no_overflow`,
  `test_isolated_collateral_ceiling_still_applies_in_cross_position`.
- [`src/isolation_invariants_test.rs`](../stellar-lend/contracts/lending/src/isolation_invariants_test.rs):
  `ceiling_update_cannot_drop_below_outstanding_isolated_debt`,
  `ceiling_update_at_current_debt_is_valid_and_leaves_no_capacity`,
  `disabling_isolation_preserves_debt_but_explicitly_removes_the_ceiling`,
  `repayments_release_tracker_retained_when_isolation_is_disabled`,
  `partial_repayments_release_exact_capacity_for_repeated_borrow_cycles`,
  `rejected_borrow_leaves_both_debt_and_isolation_tracker_unchanged`,
  `non_isolated_borrow_does_not_create_or_mutate_isolation_capacity`,
  `ceiling_increase_restores_only_the_newly_added_capacity`,
  `failed_ceiling_update_does_not_disable_an_existing_isolated_asset`.
- [`src/cross_asset_test.rs`](../stellar-lend/contracts/lending/src/cross_asset_test.rs):
  `test_borrow_asset_rejects_when_hf_too_low`,
  `test_zero_ltv_asset_cannot_borrow_against_it`.
- [`src/cross_asset_borrow_cap_test.rs`](../stellar-lend/contracts/lending/src/cross_asset_borrow_cap_test.rs):
  `test_cap_considers_accrual`.
- [`src/cross_asset_e2e_test.rs`](../stellar-lend/contracts/lending/src/cross_asset_e2e_test.rs):
  `e2e_borrow_blocked_when_hf_below_threshold_after_shock`.
- [`src/oracle_staleness_test.rs`](../stellar-lend/contracts/lending/src/oracle_staleness_test.rs):
  `borrow_accepts_price_exactly_at_max_age`.
- [`tests/oracle_valued_hf_test.rs`](../stellar-lend/contracts/lending/tests/oracle_valued_hf_test.rs):
  `cross_token_borrow_limit`,
  `view_hf_matches_borrow_and_liquidation_predicates`.
- [`src/lib.rs`](../stellar-lend/contracts/lending/src/lib.rs):
  `test_health_factor_exactly_one`.

These skipped tests currently cite stale fixtures, failing assertions, or auth
failures in their ignore reasons; re-enable them only after resolving those
failures. Tracked follow-ups: [#2542](https://github.com/Dortmund17/stellarlend-contracts/issues/2542)
and [#2547](https://github.com/Dortmund17/stellarlend-contracts/issues/2547).

## Related documentation

- [Borrow behavior](../stellar-lend/contracts/lending/borrow.md)
- [Maximum-borrow invariants](../stellar-lend/contracts/lending/MAX_BORROW_INVARIANTS.md)
