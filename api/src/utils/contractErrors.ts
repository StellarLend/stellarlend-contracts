import { xdr } from '@stellar/stellar-sdk';

export type ContractErrorHttpStatus = 400 | 403 | 409;

export interface ParsedContractError {
  contractCode: number;
  contractError: string;
  statusCode: ContractErrorHttpStatus;
  message: string;
}

/**
 * Stable LendingError code -> variant name table.
 * Kept in sync with `stellar-lend/contracts/common/ERROR_CODES.md`
 * (verified by `src/utils/__tests__/contractErrors.test.ts`).
 */
export const LENDING_ERROR_NAMES: Readonly<Record<number, string>> = {
  // 1xxx: Input Validation and Authorization
  1001: 'InvalidAmount',
  1002: 'Overflow',
  1003: 'Unauthorized',
  1004: 'PendingAdminNotSet',
  1008: 'BelowMinimumBorrow',
  1009: 'NotInitialized',
  1010: 'AlreadyInitialized',
  1011: 'PositionHealthy',
  1012: 'RepayAmountTooHigh',
  1013: 'InvalidPayloadVersion',
  1014: 'MalformedPayload',
  1015: 'AssetNotSupported',
  1016: 'UnauthorizedSender',

  // 2xxx: Risk Caps and Collateral Management
  2001: 'DebtCeilingExceeded',
  2002: 'DepositCapExceeded',
  2003: 'BorrowCapExceeded',
  2005: 'InvalidFeeBps',
  2006: 'InvalidFlashUtilizationBps',
  2007: 'InsufficientCollateral',
  2008: 'SelfLiquidation',
  2009: 'IsolationCeilingExceeded',
  2010: 'InvalidIsolationCeiling',
  2011: 'InvalidLiquidationParams',
  2012: 'IsolationCeilingBelowDebt',
  2013: 'IsolationDebtInvariant',
  2014: 'InsufficientLiquidity',
  2015: 'FlashLoanUtilizationExceeded',
  2016: 'InsufficientRepayment',
  2017: 'FlashLoanReentrancy',
  2018: 'SupplyCapExceeded',
  2019: 'LtvExceeded',
  2020: 'LiquidationGracePeriodActive',
  2021: 'OperationDisabledDuringShutdown',
  2022: 'ActionBlockedInRecovery',

  // 3xxx: Oracle and Price Feed Errors
  3001: 'AssetNotConfigured',
  3002: 'PriceFeedNotFound',
  3003: 'HealthFactorTooLow',
  3004: 'PriceOutOfBounds',
  3005: 'PriceUnavailable',

  // 4xxx: Upgrade and Governance
  4001: 'UpgradeNotInitialized',
  4002: 'ProposalNotFound',
  4003: 'ProposalNotReady',
  4004: 'ProposalExpired',
  4005: 'ProposalAlreadyExecuted',
  4006: 'AlreadyApproved',
  4007: 'InsufficientUpgradeApprovals',
  4008: 'InvalidUpgradeVersion',
  4009: 'ApproverNotFound',
  4010: 'MaxApproversReached',
  4011: 'InvalidUpgradeConfig',
  4012: 'UpgradeProposalCancelled',
  4013: 'UpgradeProposalNotCancellable',
  4014: 'ApproverSetChanged',
  4015: 'UpgradeSubmissionConflict',
  4016: 'ApprovalBindingMismatch',
  4017: 'OperationExpired',

  // 5xxx: Oracle Signature Validation
  5001: 'InvalidOracleSignature',
  5002: 'StaleOracleTimestamp',
  5003: 'OraclePubkeyNotSet',
  5004: 'MaxMoveBpsExceeded',
  5005: 'OracleReplay',
  5006: 'BatchEmpty',
  5007: 'BatchTooLarge',
  5008: 'DuplicateAssetInBatch',

  // 6xxx: Bad Debt Management
  6001: 'NoBadDebt',
  6002: 'WriteOffExceedsBadDebt',

  // 7xxx: Parameter Validation
  7000: 'InvalidLiquidationThresholdBps',
  7001: 'InvalidCloseFactorBps',
  7002: 'InvalidLiquidationIncentiveBps',
  7005: 'InvalidDepositCap',
  7006: 'InvalidRateParams',
  7007: 'InvalidLiquidationGracePeriod',

  // 8xxx: Configuration Management
  8001: 'BackupNotFound',
};

const FORBIDDEN_ERROR_CODES: ReadonlySet<number> = new Set([
  1003, // Unauthorized
  1016, // UnauthorizedSender
  2021, // OperationDisabledDuringShutdown
  2022, // ActionBlockedInRecovery
  4014, // ApproverSetChanged
  4016, // ApprovalBindingMismatch
]);

const CONFLICT_ERROR_CODES: ReadonlySet<number> = new Set([
  1010, // AlreadyInitialized
  1011, // PositionHealthy
  2017, // FlashLoanReentrancy
  2020, // LiquidationGracePeriodActive
  4003, // ProposalNotReady
  4004, // ProposalExpired
  4005, // ProposalAlreadyExecuted
  4006, // AlreadyApproved
  4012, // UpgradeProposalCancelled
  4013, // UpgradeProposalNotCancellable
  4015, // UpgradeSubmissionConflict
  4017, // OperationExpired
  5005, // OracleReplay
]);

const CONTRACT_ERROR_REGEX = /Error\(\s*Contract\s*,\s*#(\d+)\s*\)/i;

/**
 * Map a numeric LendingError code to an HTTP status (400 / 403 / 409).
 * Unlisted and unknown codes default to 400.
 */
export function getContractErrorStatus(code: number): ContractErrorHttpStatus {
  if (FORBIDDEN_ERROR_CODES.has(code)) return 403;
  if (CONFLICT_ERROR_CODES.has(code)) return 409;
  return 400;
}

function buildParsedError(code: number): ParsedContractError {
  const contractError = LENDING_ERROR_NAMES[code] ?? 'Unknown';
  const statusCode = getContractErrorStatus(code);
  return {
    contractCode: code,
    contractError,
    statusCode,
    message: `Contract error: ${contractError} (#${code})`,
  };
}

function extractCodeFromText(text: string): number | null {
  const match = CONTRACT_ERROR_REGEX.exec(text);
  if (!match) return null;
  const code = Number(match[1]);
  return Number.isSafeInteger(code) ? code : null;
}

function extractCodeFromScVal(val: xdr.ScVal): number | null {
  try {
    if (val.switch().name !== 'scvError') return null;
    const scError = val.error();
    if (scError.switch().name !== 'sceContract') return null;
    const code = Number(scError.contractCode());
    return Number.isSafeInteger(code) ? code : null;
  } catch {
    return null;
  }
}

function extractCodeFromDiagnosticEvent(event: unknown): number | null {
  if (typeof event === 'string') {
    const textCode = extractCodeFromText(event);
    if (textCode !== null) return textCode;
    try {
      const decoded = xdr.DiagnosticEvent.fromXDR(event, 'base64');
      return extractCodeFromDiagnosticEvent(decoded);
    } catch {
      return null;
    }
  }

  if (!event || typeof event !== 'object') return null;

  const maybeEvent = event as { event?: () => xdr.ContractEvent };
  if (typeof maybeEvent.event !== 'function') return null;

  try {
    const body = maybeEvent.event().body().v0();
    const dataCode = extractCodeFromScVal(body.data());
    if (dataCode !== null) return dataCode;

    for (const topic of body.topics()) {
      const topicCode = extractCodeFromScVal(topic);
      if (topicCode !== null) return topicCode;
    }
  } catch {
    return null;
  }

  return null;
}

/**
 * Extract a Soroban `Error(Contract, #n)` code from a simulation error string,
 * Error instance, or RPC simulation error object (including diagnostic events).
 *
 * Returns `null` for non-contract failures (timeouts, network errors, host/VM errors, etc.).
 */
export function parseContractError(err: unknown): ParsedContractError | null {
  if (err === null || err === undefined) return null;

  if (typeof err === 'string') {
    const code = extractCodeFromText(err);
    return code !== null ? buildParsedError(code) : null;
  }

  if (typeof err !== 'object') return null;

  const record = err as {
    message?: unknown;
    error?: unknown;
    events?: unknown;
  };

  if (typeof record.message === 'string') {
    const code = extractCodeFromText(record.message);
    if (code !== null) return buildParsedError(code);
  }

  if (typeof record.error === 'string') {
    const code = extractCodeFromText(record.error);
    if (code !== null) return buildParsedError(code);
  }

  if (Array.isArray(record.events)) {
    for (const event of record.events) {
      const code = extractCodeFromDiagnosticEvent(event);
      if (code !== null) return buildParsedError(code);
    }
  }

  return null;
}
