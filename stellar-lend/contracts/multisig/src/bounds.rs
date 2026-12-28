//! Bounds and resource limits validation module for multisig governance.
//!
//! This module enforces explicit bounds defined in BOUNDS.md to prevent
//! resource exhaustion and ensure bounded performance.

use soroban_sdk::{Address, Vec};

use crate::MultisigError;

// =========================================================================
// Storage Bounds (B1-B4)
// =========================================================================

/// Maximum number of proposals that can be executed in a single batch_execute call.
/// Bounds loop iterations in validation phase 1 and storage churn.
pub const MAX_BATCH_SIZE: u32 = 32;

/// Maximum number of signers in the multisig set.
/// Larger sets increase:
/// - Signer-set hash computation time (O(n) serializations)
/// - Approval membership checks (O(n) linear scan)
/// - Governance complexity (quorum becomes expensive)
pub const MAX_SIGNERS: u32 = 100;

/// Minimum number of signers required to initialize.
pub const MIN_SIGNERS: u32 = 1;

// =========================================================================
// Computational Bounds (B5-B8)
// =========================================================================

/// Maximum number of signers to allow in a single transaction.
/// Used to validate RotateSigners action.
pub const MAX_SIGNERS_PER_ROTATION: u32 = MAX_SIGNERS;

/// Maximum approval count before performance degradation.
/// Beyond this, linear membership checks become measurable.
pub const APPROVAL_COUNT_THRESHOLD: u32 = 100;

// =========================================================================
// Temporal Bounds (B9-B11)
// =========================================================================

/// Maximum proposal time-to-live in ledgers.
/// Approximately 12 years worth of ledgers (5 second/ledger assumption).
/// Prevents indefinitely stale proposals.
pub const MAX_TTL_LEDGERS: u64 = 3_110_400;

/// Maximum execution delay in ledgers.
/// Approximately 180 days: 3,110,400 ledgers × 5 sec/ledger ≈ 180 days.
pub const MAX_EXECUTION_DELAY_LEDGERS: u32 = 3_110_400;

/// Minimum time-to-live (minimum useful proposal duration).
pub const MIN_TTL_LEDGERS: u32 = 1;

/// Upgrade minimum timelock delay in ledgers.
/// Approximately 7 days: 600,000 ledgers × 5 sec/ledger = 3M seconds ≈ 34 days.
/// (Note: actual value may vary per Soroban network configuration)
pub const MIN_UPGRADE_THRESHOLD_DELAY_LEDGERS: u32 = 600_000;

/// Upgrade default proposal expiry window in ledgers.
/// Approximately 14 days: 1,200,000 ledgers.
pub const DEFAULT_UPGRADE_EXPIRY_LEDGERS: u32 = 1_200_000;

// =========================================================================
// Authorization Bounds (B12-B13)
// =========================================================================

/// Maximum number of upgrade approvers.
pub const MAX_UPGRADE_APPROVERS: u32 = 32;

/// Minimum threshold value (at least 1 approval required).
pub const MIN_THRESHOLD: u32 = 1;

// =========================================================================
// Cross-Contract Communication Bounds (B14-B15)
// =========================================================================

/// Maximum cross-contract invocation argument size.
/// Limited by Soroban frame/memory limits (~1 MB per invocation).
/// Note: Not explicitly enforced in contract; deferred to Soroban runtime.
pub const MAX_CONTRACT_ARGUMENT_SIZE_BYTES: u32 = 1_048_576; // 1 MB

// =========================================================================
// Bounds Validation Functions
// =========================================================================

/// Validate batch size does not exceed maximum.
///
/// # Arguments
/// * `batch_size` - Number of proposals in batch
///
/// # Returns
/// * `Ok(())` if valid
/// * `Err(MultisigError::BatchSizeExceeded)` if batch_size > MAX_BATCH_SIZE
pub fn validate_batch_size(batch_size: usize) -> Result<(), MultisigError> {
    if batch_size > MAX_BATCH_SIZE as usize {
        return Err(MultisigError::BatchSizeExceeded);
    }
    Ok(())
}

/// Validate signer set size does not exceed maximum.
///
/// # Arguments
/// * `signer_count` - Number of signers in set
///
/// # Returns
/// * `Ok(())` if valid (0 < signer_count <= MAX_SIGNERS)
/// * `Err(MultisigError::InvalidSigners)` if signer_count == 0 or signer_count > MAX_SIGNERS
pub fn validate_signer_count(signer_count: usize) -> Result<(), MultisigError> {
    if signer_count == 0 || signer_count > MAX_SIGNERS as usize {
        return Err(MultisigError::InvalidSigners);
    }
    Ok(())
}

/// Validate threshold is within valid range relative to signer count.
///
/// # Arguments
/// * `threshold` - Required number of approvals
/// * `signer_count` - Current number of signers
///
/// # Returns
/// * `Ok(())` if threshold is reachable (0 < threshold <= signer_count)
/// * `Err(MultisigError::InvalidThreshold)` if threshold == 0 or threshold > signer_count
pub fn validate_threshold(threshold: u32, signer_count: usize) -> Result<(), MultisigError> {
    if threshold == 0 || threshold as usize > signer_count {
        return Err(MultisigError::InvalidThreshold);
    }
    Ok(())
}

/// Validate signer set and threshold to prevent bricking the multisig.
///
/// Ensures:
/// - Signer count is within [1, MAX_SIGNERS]
/// - No duplicate signers exist
/// - 0 < threshold <= unique signers count
///
/// # Arguments
/// * `signers` - Slice or reference to vector of signers
/// * `threshold` - Approval threshold
///
/// # Returns
/// * `Ok(())` if valid
/// * `Err(MultisigError)` if bounds violated, duplicates exist, or threshold unreachable
pub fn validate_signer_set(signers: &Vec<Address>, threshold: u32) -> Result<(), MultisigError> {
    let len = signers.len() as usize;
    validate_signer_count(len)?;
    validate_threshold(threshold, len)?;

    // Reject duplicate addresses: O(n^2) check bounded by MAX_SIGNERS
    for i in 0..signers.len() {
        let s_i = signers.get(i).unwrap();
        for j in (i + 1)..signers.len() {
            let s_j = signers.get(j).unwrap();
            if s_i == s_j {
                return Err(MultisigError::InvalidSigners);
            }
        }
    }

    Ok(())
}

/// Validate proposal time-to-live does not exceed maximum.
///
/// # Arguments
/// * `ttl_ledgers` - Proposal lifetime in ledgers
///
/// # Returns
/// * `Ok(())` if valid (ttl_ledgers <= MAX_TTL_LEDGERS)
/// * `Err(MultisigError::InvalidTtl)` if ttl_ledgers > MAX_TTL_LEDGERS
pub fn validate_ttl(ttl_ledgers: u64) -> Result<(), MultisigError> {
    if ttl_ledgers == 0 || ttl_ledgers > MAX_TTL_LEDGERS {
        return Err(MultisigError::InvalidTtl);
    }
    Ok(())
}

/// Validate execution delay does not exceed the maximum bound.
///
/// # Arguments
/// * `delay` - Proposed execution delay in ledgers
///
/// # Returns
/// * `Ok(())` if valid (delay <= MAX_EXECUTION_DELAY_LEDGERS)
/// * `Err(MultisigError::InvalidDelay)` if delay > MAX_EXECUTION_DELAY_LEDGERS
pub fn validate_execution_delay(delay: u32) -> Result<(), MultisigError> {
    if delay > MAX_EXECUTION_DELAY_LEDGERS {
        return Err(MultisigError::InvalidDelay);
    }
    Ok(())
}

/// Validate upgrade approver count does not exceed maximum.
///
/// # Arguments
/// * `approver_count` - Number of upgrade approvers
///
/// # Returns
/// * `Ok(())` if valid (approver_count <= MAX_UPGRADE_APPROVERS)
/// * `Err(MultisigError::InvalidSigners)` if approver_count > MAX_UPGRADE_APPROVERS
pub fn validate_upgrade_approver_count(approver_count: usize) -> Result<(), MultisigError> {
    if approver_count > MAX_UPGRADE_APPROVERS as usize {
        return Err(MultisigError::InvalidSigners);
    }
    Ok(())
}

/// Validate new threshold during RotateSigners does not violate signer-shrink guard.
///
/// # Arguments
/// * `current_threshold` - Current approval threshold
/// * `new_signer_count` - Proposed new signer count after rotation
///
/// # Returns
/// * `Ok(())` if new signer count >= current threshold (can always reach quorum)
/// * `Err(MultisigError::InvalidSigners)` if new signer count < current threshold (would brick multisig)
pub fn validate_signer_shrink_guard(
    current_threshold: u32,
    new_signer_count: usize,
) -> Result<(), MultisigError> {
    if new_signer_count < current_threshold as usize {
        return Err(MultisigError::InvalidSigners);
    }
    Ok(())
}

/// Check if signer count change would trigger performance concerns.
///
/// # Arguments
/// * `signer_count` - Number of signers
///
/// # Returns
/// `true` if signer count is approaching MAX_SIGNERS (within 80%)
pub fn is_signer_count_high(signer_count: usize) -> bool {
    signer_count >= (MAX_SIGNERS as usize * 4 / 5) // 80% threshold
}

/// Check if approval count is approaching practical limits.
///
/// # Arguments
/// * `approval_count` - Current number of approvals on a proposal
///
/// # Returns
/// `true` if approval count is high (within 50% of threshold)
pub fn is_approval_count_high(approval_count: u32, threshold: u32) -> bool {
    approval_count >= (threshold / 2) // Within 50% of quorum
}

/// Estimate time remaining until proposal expiry.
///
/// # Arguments
/// * `current_ledger` - Current ledger sequence
/// * `expires_at_ledger` - Ledger at which proposal expires
///
/// # Returns
/// Time remaining in ledgers, or 0 if already expired
pub fn time_until_expiry(current_ledger: u64, expires_at_ledger: u64) -> u64 {
    expires_at_ledger.saturating_sub(current_ledger)
}

/// Estimate time until upgrade can be executed (ETA).
///
/// # Arguments
/// * `current_ledger` - Current ledger sequence
/// * `eta_ledger` - Ledger at which upgrade becomes executable
///
/// # Returns
/// Time remaining until ETA in ledgers, or 0 if ETA has passed
pub fn time_until_upgrade_ready(current_ledger: u64, eta_ledger: u64) -> u64 {
    eta_ledger.saturating_sub(current_ledger)
}

#[cfg(test)]
mod tests {
    use super::*;
    use soroban_sdk::testutils::Address as _;
    use soroban_sdk::Env;

    #[test]
    fn test_batch_size_validation() {
        assert!(validate_batch_size(0).is_ok());
        assert!(validate_batch_size(1).is_ok());
        assert!(validate_batch_size(32).is_ok());
        assert!(validate_batch_size(33).is_err());
        assert!(validate_batch_size(100).is_err());
    }

    #[test]
    fn test_signer_count_validation() {
        assert!(validate_signer_count(0).is_err());
        assert!(validate_signer_count(1).is_ok());
        assert!(validate_signer_count(50).is_ok());
        assert!(validate_signer_count(100).is_ok());
        assert!(validate_signer_count(101).is_err());
    }

    #[test]
    fn test_threshold_validation() {
        assert!(validate_threshold(0, 10).is_err());
        assert!(validate_threshold(1, 1).is_ok());
        assert!(validate_threshold(5, 10).is_ok());
        assert!(validate_threshold(10, 10).is_ok());
        assert!(validate_threshold(11, 10).is_err());
    }

    #[test]
    fn test_signer_set_validation() {
        let env = Env::default();
        let a1 = Address::generate(&env);
        let a2 = Address::generate(&env);
        let _a3 = Address::generate(&env);

        let mut signers = Vec::new(&env);
        assert!(validate_signer_set(&signers, 1).is_err()); // empty

        signers.push_back(a1.clone());
        signers.push_back(a2.clone());
        assert!(validate_signer_set(&signers, 0).is_err()); // threshold 0
        assert!(validate_signer_set(&signers, 1).is_ok());
        assert!(validate_signer_set(&signers, 2).is_ok());
        assert!(validate_signer_set(&signers, 3).is_err()); // threshold > len

        // With duplicates
        let mut dup_signers = Vec::new(&env);
        dup_signers.push_back(a1.clone());
        dup_signers.push_back(a2.clone());
        dup_signers.push_back(a1.clone());
        assert!(validate_signer_set(&dup_signers, 2).is_err()); // duplicates rejected
    }

    #[test]
    fn test_ttl_validation() {
        assert!(validate_ttl(0).is_err());
        assert!(validate_ttl(1).is_ok());
        assert!(validate_ttl(1_000_000).is_ok());
        assert!(validate_ttl(3_110_400).is_ok());
        assert!(validate_ttl(3_110_401).is_err());
    }

    #[test]
    fn test_upgrade_approver_validation() {
        assert!(validate_upgrade_approver_count(0).is_ok());
        assert!(validate_upgrade_approver_count(32).is_ok());
        assert!(validate_upgrade_approver_count(33).is_err());
    }

    #[test]
    fn test_signer_shrink_guard() {
        assert!(validate_signer_shrink_guard(10, 10).is_ok());
        assert!(validate_signer_shrink_guard(10, 11).is_ok());
        assert!(validate_signer_shrink_guard(10, 9).is_err());
        assert!(validate_signer_shrink_guard(1, 1).is_ok());
    }

    #[test]
    fn test_signer_count_high_warning() {
        assert!(!is_signer_count_high(50));
        assert!(!is_signer_count_high(79));
        assert!(is_signer_count_high(80));
        assert!(is_signer_count_high(100));
    }

    #[test]
    fn test_approval_count_high_warning() {
        assert!(!is_approval_count_high(0, 10));
        assert!(!is_approval_count_high(4, 10));
        assert!(is_approval_count_high(5, 10));
        assert!(is_approval_count_high(10, 10));
    }

    #[test]
    fn test_time_until_expiry() {
        assert_eq!(time_until_expiry(100, 200), 100);
        assert_eq!(time_until_expiry(200, 200), 0);
        assert_eq!(time_until_expiry(201, 200), 0);
    }

    #[test]
    fn test_time_until_upgrade_ready() {
        assert_eq!(time_until_upgrade_ready(100, 200), 100);
        assert_eq!(time_until_upgrade_ready(200, 200), 0);
        assert_eq!(time_until_upgrade_ready(201, 200), 0);
    }

    #[test]
    fn test_execution_delay_validation() {
        assert!(validate_execution_delay(0).is_ok());
        assert!(validate_execution_delay(1).is_ok());
        assert!(validate_execution_delay(1_000_000).is_ok());
        assert!(validate_execution_delay(3_110_400).is_ok());
        assert!(validate_execution_delay(3_110_401).is_err());
    }
}
