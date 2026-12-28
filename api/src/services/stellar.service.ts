import {
  Networks,
  TransactionBuilder,
  Operation,
  Asset,
  Account,
  BASE_FEE,
  Contract,
  Keypair,
  xdr,
  Address,
  nativeToScVal,
  scValToNative,
  FeeBumpTransaction,
  Transaction,
} from '@stellar/stellar-sdk';
import { Server as SorobanServer, Api } from '@stellar/stellar-sdk/rpc';
import axios from 'axios';
import { config } from '../config';
import logger from '../utils/logger';
import {
  ApiError,
  ContractError,
  ForbiddenError,
  InternalServerError,
  ServiceUnavailableError,
  ValidationError,
} from '../utils/errors';
import { parseContractError } from '../utils/contractErrors';
import {
  PreparedTransactionResponse,
  PositionResponse,
  TransactionResponse,
  TransactionStatus,
  AmmEventDecodeResult,
  AmmEventKind,
  AmmEventTopic,
  AmmEventV1,
  AMM_EVENT_TOPIC_MODULE,
  AMM_EVENT_TOPIC_VERSION,
} from '../types';
import { rpc } from '@stellar/stellar-sdk';
import { Cursor } from '../utils/cursor';
import CircuitBreaker from '../utils/circuitBreaker';

/**
 * Lending contract entrypoints per operation: `[singleAsset, multiAsset]`.
 * Single-asset calls take `(user, amount)`; multi-asset calls take
 * `(user, asset, amount)`. Keep in sync with the contract spec fixture
 * (`src/__tests__/fixtures/lending-spec.json`).
 */
export const LENDING_METHODS = {
  deposit: ['deposit', 'deposit_collateral_asset'],
  borrow: ['borrow', 'borrow_asset'],
  repay: ['repay', 'repay_asset'],
  withdraw: ['withdraw', 'withdraw_asset'],
} as const;

export type LendingOperation = keyof typeof LENDING_METHODS;

/** Raw event from Soroban RPC */
/** Parsed activity event */
interface ActivityEvent {
  id: string;
  type: 'borrow' | 'repay' | 'deposit' | 'withdraw' | 'liquidate';
  user: string;
  amount: string;
  asset: string;
  ledgerSequence: number;
  eventIndex: number;
  timestamp: string;
  txHash: string;
}

/** Parameters for ledger-range activity fetch */
interface FetchActivityParams {
  /** Starting ledger sequence (inclusive). null = from beginning */
  startLedger: number | null;
  /** Starting event index within the ledger (inclusive). null = from start of ledger */
  startEventIndex: number | null;
  /** Maximum events to return */
  limit: number;
}

/** Parameters for user-specific activity fetch */
interface FetchUserActivityParams extends FetchActivityParams {
  userAddress: string;
}

/** Service response with events and pagination metadata */
interface FetchActivityResult {
  events: ActivityEvent[];
  hasMore: boolean;
}


const SIMULATION_SOURCE_ACCOUNT = 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF';

interface PositionSummaryV2Native {
  collateral: bigint | number | string;
  debt: bigint | number | string;
  health_factor: bigint | number | string;
  price_stale: boolean;
}

export class StellarService {
  private horizonUrl: string;
  private sorobanRpcUrl: string;
  private networkPassphrase: string;
  private contractId: string;
  private sorobanServer: SorobanServer;
  private sorobanBreaker: CircuitBreaker;
  private rpc: rpc.Server;
  private lendingContractId: string;
  private positionCache = new Map<string, { value: PositionResponse; expiresAt: number }>();
  private transactionTimeoutMs: number;
  private transactionPollIntervalMs: number;

  constructor(rpcUrl?: string, lendingContractId?: string) {
    this.horizonUrl = config.stellar.horizonUrl;
    this.sorobanRpcUrl = rpcUrl || config.stellar.sorobanRpcUrl;
    this.networkPassphrase = config.stellar.networkPassphrase;
    this.contractId = lendingContractId || config.stellar.contractId;
    this.transactionTimeoutMs = config.stellar.transactionTimeoutMs;
    this.transactionPollIntervalMs = config.stellar.transactionPollIntervalMs;
    this.rpc = new rpc.Server(this.sorobanRpcUrl);
    this.lendingContractId = this.contractId;
    this.sorobanServer = new SorobanServer(this.sorobanRpcUrl);
    this.sorobanBreaker = new CircuitBreaker({
      windowMs: config.circuitBreaker.windowMs,
      failureThreshold: config.circuitBreaker.failureThreshold,
      minRequests: config.circuitBreaker.minRequests,
      openMs: config.circuitBreaker.openMs,
      halfOpenMaxTrial: config.circuitBreaker.halfOpenMaxTrial,
    });
  }

  async getAccount(address: string): Promise<Account> {
    try {
      const response = await axios.get(`${this.horizonUrl}/accounts/${address}`);
      return new Account(response.data.id, response.data.sequence);
    } catch (error) {
      logger.error('Failed to fetch account:', error);
      throw new InternalServerError('Failed to fetch account information');
    }
  }

  /**
   * Submit a signed classic (non-Soroban) transaction to Horizon.
   * The lending `/submit` endpoint no longer uses this path; Soroban contract
   * invocations go through `sendSorobanTransaction` / `waitForTransaction`.
   */
  async simulateAmmView(method: string, params: Array<bigint | boolean> = []): Promise<unknown> {
    const contractId = config.stellar.ammContractId;
    if (!contractId) throw new Error('AMM_CONTRACT_ID is not configured');

    const account = Keypair.random();
    const contract = new Contract(contractId);
    const scParams = params.map(value =>
      typeof value === 'boolean'
        ? nativeToScVal(value)
        : nativeToScVal(value, { type: 'i128' })
    );
    const transaction = new TransactionBuilder(new Account(account.publicKey(), '0'), {
      fee: BASE_FEE,
      networkPassphrase: this.networkPassphrase,
    })
      .addOperation(contract.call(method, ...scParams))
      .setTimeout(30)
      .build();

    const simulation = await this.sorobanServer.simulateTransaction(transaction);
    if (!Api.isSimulationSuccess(simulation) || !simulation.result) {
      throw new Error(Api.isSimulationError(simulation) ? simulation.error : 'Simulation failed');
    }
    return scValToNative(simulation.result.retval);
  }

  async getAmmQuote(amountIn: string, direction: 'a_for_b' | 'b_for_a') {
    const fee = await this.simulateAmmView('get_fee_bps');
    const feeBps = typeof fee === 'bigint' ? fee : BigInt(String(fee));
    let quote: any = await this.simulateAmmView(
      'get_swap_quote',
      [BigInt(amountIn), feeBps, direction === 'a_for_b']
    );
    if (Array.isArray(quote) && (quote[0] === 'Ok' || quote[0] === 'ok')) quote = quote[1];
    if (quote && typeof quote === 'object' && ('Ok' in quote || 'ok' in quote)) {
      quote = (quote as any).Ok ?? (quote as any).ok;
    }
    return {
      amountOut: String(quote.amount_out ?? quote.amountOut),
      fee: String(quote.fee),
      reserveAAfter: String(quote.reserve_a_after ?? quote.reserveAAfter),
      reserveBAfter: String(quote.reserve_b_after ?? quote.reserveBAfter),
    };
  }

  async getAmmPool() {
    const contractId = config.stellar.ammContractId;
    if (!contractId) throw new Error('AMM_CONTRACT_ID is not configured');
    const [reserves, fee] = await Promise.all([
      this.simulateAmmView('get_reserves'),
      this.simulateAmmView('get_fee_bps'),
    ]);
    const reserveValues = reserves as unknown[];
    const tokenKey = (name: 'token_a' | 'token_b') =>
      xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData({
        contract: new Address(contractId).toScAddress(),
        durability: xdr.ContractDataDurability.persistent(),
        key: nativeToScVal(['pool', name], { type: ['symbol', 'symbol'] }),
      }));
    const entries = await this.sorobanServer.getLedgerEntries(tokenKey('token_a'), tokenKey('token_b'));
    const tokens = entries.entries.map(entry => scValToNative(entry.val.contractData().val()));
    return {
      reserveA: String(reserveValues[0]),
      reserveB: String(reserveValues[1]),
      feeBps: String(fee),
      tokenA: String(tokens[0]),
      tokenB: String(tokens[1]),
    };
  }

  async submitTransaction(txXdr: string): Promise<TransactionResponse> {
    try {
      const response = await axios.post(`${this.horizonUrl}/transactions`, {
        tx: txXdr,
      });

      return {
        success: true,
        transactionHash: response.data.hash,
        status: 'success',
        ledger: response.data.ledger,
      };
    } catch (error: any) {
      logger.error('Transaction submission failed:', error);
      return {
        success: false,
        status: 'failed',
        error: error.response?.data?.extras?.result_codes || error.message,
      };
    }
  }

  private parseSignedTransaction(signedXdr: string): Transaction | FeeBumpTransaction {
    if (typeof signedXdr !== 'string' || signedXdr.trim() === '') {
      throw new ValidationError('Invalid transaction XDR');
    }
    try {
      return TransactionBuilder.fromXDR(signedXdr, this.networkPassphrase);
    } catch (error) {
      logger.warn('Failed to parse signed transaction XDR');
      throw new ValidationError('Invalid transaction XDR');
    }
  }

  /**
   * Validate that the signed transaction's source matches the authenticated
   * user, then submit it to Soroban RPC `sendTransaction`.
   */
  async submitSignedTransaction(
    signedXdr: string,
    expectedSourceAddress: string
  ): Promise<TransactionResponse> {
    const tx = this.parseSignedTransaction(signedXdr);
    const sourceAccount: string =
      'innerTransaction' in tx && tx.innerTransaction
        ? tx.innerTransaction.source
        : (tx as Transaction).source;

    if (sourceAccount !== expectedSourceAddress) {
      throw new ForbiddenError(
        'Transaction source account does not match authenticated user address'
      );
    }

    return this.sendSorobanTransactionTx(tx);
  }

  /** Submit a signed Soroban transaction via RPC `sendTransaction`. */
  async sendSorobanTransaction(signedXdr: string): Promise<TransactionResponse> {
    return this.sendSorobanTransactionTx(this.parseSignedTransaction(signedXdr));
  }

  private async sendSorobanTransactionTx(
    tx: Transaction | FeeBumpTransaction
  ): Promise<TransactionResponse> {
    const maxAttempts = config.request.maxRetries + 1;
    let lastStatus = 'TRY_AGAIN_LATER';

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      let response: Api.SendTransactionResponse;
      try {
        response = await this.sorobanBreaker.exec(() =>
          this.sorobanServer.sendTransaction(tx)
        );
      } catch (error: any) {
        logger.error('Soroban transaction submission failed:', error);
        throw this.toRpcError(error, 'Failed to submit Soroban transaction');
      }

      const status = String(response.status).toUpperCase();
      if (status === 'PENDING' || status === 'DUPLICATE') {
        return {
          success: true,
          transactionHash: response.hash,
          status: 'pending',
        };
      }

      if (status === 'TRY_AGAIN_LATER') {
        lastStatus = status;
        if (attempt < maxAttempts - 1) {
          const delay = Math.min(
            config.request.retryInitialDelayMs * 2 ** attempt,
            config.request.retryMaxDelayMs
          );
          await new Promise((resolve) => setTimeout(resolve, delay));
        }
        continue;
      }

      // ERROR (or any unknown status): surface the decoded result code.
      return {
        success: false,
        transactionHash: response.hash,
        status: 'failed',
        error: this.decodeSorobanError(
          response.errorResult ?? (response as any).errorResultXdr
        ),
      };
    }

    return {
      success: false,
      status: 'failed',
      error: `Transaction submission failed after ${maxAttempts} attempts (${lastStatus})`,
    };
  }

  /**
   * Poll Soroban RPC `getTransaction` until SUCCESS/FAILED or timeout.
   * On timeout returns `{ status: 'pending' }` with the hash instead of throwing.
   */
  async waitForTransaction(
    txHash: string,
    timeoutMs: number = this.transactionTimeoutMs
  ): Promise<TransactionResponse> {
    if (typeof txHash !== 'string' || txHash.trim() === '') {
      throw new ValidationError('Transaction hash is required');
    }
    if (!Number.isFinite(timeoutMs) || timeoutMs < 0) {
      throw new ValidationError('Timeout must be a non-negative number');
    }

    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      let response: Api.GetTransactionResponse;
      try {
        response = await this.sorobanBreaker.exec(() =>
          this.sorobanServer.getTransaction(txHash)
        );
      } catch (error: any) {
        logger.error('Error polling Soroban transaction:', error);
        throw this.toRpcError(error, 'Failed to monitor transaction');
      }

      const status = String(response.status).toUpperCase();
      if (status === 'SUCCESS') {
        const successResponse = response as Api.GetSuccessfulTransactionResponse;
        const result: TransactionResponse = {
          success: true,
          transactionHash: txHash,
          status: 'success',
          ledger: successResponse.ledger,
        };
        const returnValue = this.decodeReturnValue(successResponse.returnValue);
        if (returnValue !== undefined) {
          result.returnValue = returnValue;
        }
        return result;
      }

      if (status === 'FAILED') {
        const failedResponse = response as Api.GetFailedTransactionResponse;
        return {
          success: false,
          transactionHash: txHash,
          status: 'failed',
          ledger: failedResponse.ledger,
          error: this.decodeSorobanError(failedResponse.resultXdr),
        };
      }

      const remaining = timeoutMs - (Date.now() - start);
      if (remaining <= 0) break;
      await new Promise((resolve) =>
        setTimeout(resolve, Math.min(this.transactionPollIntervalMs, remaining))
      );
    }

    return {
      success: false,
      transactionHash: txHash,
      status: 'pending',
      message: 'Transaction confirmation timeout',
    };
  }

  private toRpcError(error: any, fallbackMessage: string): ApiError {
    if (error instanceof ApiError) return error;
    if (error?.message === 'Circuit is open') {
      return new InternalServerError('Soroban RPC circuit breaker is open');
    }
    return new InternalServerError(fallbackMessage);
  }

  private decodeReturnValue(value: unknown): unknown {
    if (value === undefined || value === null) return undefined;
    if (typeof scValToNative !== 'function') return undefined;
    try {
      return scValToNative(value as xdr.ScVal);
    } catch (error) {
      logger.warn('Failed to decode Soroban return value:', error);
      return undefined;
    }
  }

  private decodeSorobanError(errorResult: unknown): string {
    if (!errorResult) return 'Transaction failed';
    try {
      const result =
        errorResult instanceof xdr.TransactionResult
          ? errorResult
          : typeof errorResult === 'string'
            ? xdr.TransactionResult.fromXDR(errorResult, 'base64')
            : (errorResult as xdr.TransactionResult);
      const outcome = result.result();
      const code = outcome.switch().name;
      if (code !== 'txFailed') return code;
      const opCodes: string[] = (outcome.results() ?? []).map((op: any) => {
        try {
          const tr = op.tr();
          if (tr.switch().name === 'invokeHostFunction') {
            return tr.invokeHostFunctionResult().switch().name;
          }
          return tr.switch().name;
        } catch {
          return op.switch().name;
        }
      });
      return opCodes.length > 0 ? `${code}: ${opCodes.join(', ')}` : code;
    } catch (error) {
      logger.warn('Failed to decode Soroban error result:', error);
      return 'Transaction failed';
    }
  }

  private async buildContractTransaction(
    userAddress: string,
    method: string,
    params: xdr.ScVal[]
  ): Promise<PreparedTransactionResponse> {
    const account = await this.getAccount(userAddress);
    const contract = new Contract(this.contractId);
    const operation = contract.call(method, ...params);

    const transaction = new TransactionBuilder(account, {
      fee: BASE_FEE,
      networkPassphrase: this.networkPassphrase,
    })
      .addOperation(operation)
      .setTimeout(30)
      .build();

    let preparedTx: Transaction | FeeBumpTransaction;
    try {
      preparedTx = await this.sorobanBreaker.exec(
        () => this.sorobanServer.prepareTransaction(transaction),
        { isFailure: (err) => parseContractError(err) === null }
      );
    } catch (error) {
      const parsed = parseContractError(error);
      if (parsed) {
        throw new ContractError(
          parsed.contractError,
          parsed.contractCode,
          parsed.statusCode,
          parsed.message
        );
      }
      if (error instanceof ApiError) {
        throw error;
      }
      if ((error as Error)?.message === 'Circuit is open') {
        throw new ServiceUnavailableError('Soroban RPC circuit breaker is open');
      }
      throw new ServiceUnavailableError('Soroban RPC request failed');
    }

    return {
      xdr: preparedTx.toXDR(),
      networkPassphrase: this.networkPassphrase,
    };
  }

  private async buildLendingTransaction(
    operation: LendingOperation,
    userAddress: string,
    assetAddress: string | undefined,
    amount: string
  ): Promise<PreparedTransactionResponse> {
    const parsedAmount = BigInt(amount);
    if (parsedAmount <= 0n) {
      throw new ValidationError('Amount must be greater than zero');
    }

    const [singleAssetMethod, multiAssetMethod] = LENDING_METHODS[operation];
    const method = assetAddress ? multiAssetMethod : singleAssetMethod;
    const params: xdr.ScVal[] = [new Address(userAddress).toScVal()];
    if (assetAddress) {
      params.push(new Address(assetAddress).toScVal());
    }
    params.push(nativeToScVal(parsedAmount, { type: 'i128' }));

    return this.buildContractTransaction(userAddress, method, params);
  }

  async buildDepositTransaction(
    userAddress: string,
    assetAddress: string | undefined,
    amount: string
  ): Promise<PreparedTransactionResponse> {
    try {
      return await this.buildLendingTransaction(
        'deposit',
        userAddress,
        assetAddress,
        amount
      );
    } catch (error) {
      if (error instanceof ContractError || error instanceof ServiceUnavailableError) {
        throw error;
      }
      logger.error('Failed to build deposit transaction:', error);
      throw new InternalServerError('Failed to build deposit transaction');
    }
  }

  async buildBorrowTransaction(
    userAddress: string,
    assetAddress: string | undefined,
    amount: string
  ): Promise<PreparedTransactionResponse> {
    try {
      return await this.buildLendingTransaction(
        'borrow',
        userAddress,
        assetAddress,
        amount
      );
    } catch (error) {
      if (error instanceof ContractError || error instanceof ServiceUnavailableError) {
        throw error;
      }
      logger.error('Failed to build borrow transaction:', error);
      throw new InternalServerError('Failed to build borrow transaction');
    }
  }

  async buildRepayTransaction(
    userAddress: string,
    assetAddress: string | undefined,
    amount: string
  ): Promise<PreparedTransactionResponse> {
    try {
      return await this.buildLendingTransaction(
        'repay',
        userAddress,
        assetAddress,
        amount
      );
    } catch (error) {
      if (error instanceof ContractError || error instanceof ServiceUnavailableError) {
        throw error;
      }
      logger.error('Failed to build repay transaction:', error);
      throw new InternalServerError('Failed to build repay transaction');
    }
  }

  async buildWithdrawTransaction(
    userAddress: string,
    assetAddress: string | undefined,
    amount: string
  ): Promise<PreparedTransactionResponse> {
    try {
      return await this.buildLendingTransaction(
        'withdraw',
        userAddress,
        assetAddress,
        amount
      );
    } catch (error) {
      if (error instanceof ContractError || error instanceof ServiceUnavailableError) {
        throw error;
      }
      logger.error('Failed to build withdraw transaction:', error);
      throw new InternalServerError('Failed to build withdraw transaction');
    }
  }

  async monitorTransaction(txHash: string, timeoutMs = 30000): Promise<TransactionResponse> {
    const startTime = Date.now();
    const pollInterval = 1000;

    while (Date.now() - startTime < timeoutMs) {
      try {
        const response = await axios.get(`${this.horizonUrl}/transactions/${txHash}`);
        
        if (response.data.successful) {
          return {
            success: true,
            transactionHash: txHash,
            status: 'success',
            ledger: response.data.ledger,
          };
        } else {
          return {
            success: false,
            transactionHash: txHash,
            status: 'failed',
            error: 'Transaction failed',
          };
        }
      } catch (error: any) {
        if (error.response?.status === 404) {
          await new Promise(resolve => setTimeout(resolve, pollInterval));
          continue;
        }
        
        logger.error('Error monitoring transaction:', error);
        throw new InternalServerError('Failed to monitor transaction');
      }
    }

    return {
      success: false,
      transactionHash: txHash,
      status: 'pending',
      message: 'Transaction monitoring timeout',
    };
  }

    /**
   * Fetch lending activity events by ledger range.
   *
   * Uses Soroban getEvents RPC with ledger sequence filtering.
   * Events are ordered by (ledgerSequence ASC, eventIndex ASC).
   *
   * @param params - Fetch parameters including cursor position and limit
   * @returns Parsed events and hasMore flag
   */
  async fetchActivityByLedgerRange(params: FetchActivityParams): Promise<FetchActivityResult> {
    const { startLedger, startEventIndex, limit } = params;

    // Boundary validation: reject non-positive limits and negative cursors so
    // pagination cannot silently return inconsistent slices.
    if (!Number.isInteger(limit) || limit <= 0) {
      throw new InternalServerError('limit must be a positive integer');
    }
    if (startLedger !== null && (!Number.isInteger(startLedger) || startLedger < 1)) {
      throw new InternalServerError('startLedger must be a positive integer or null');
    }
    if (startEventIndex !== null && (!Number.isInteger(startEventIndex) || startEventIndex < 0)) {
      throw new InternalServerError('startEventIndex must be a non-negative integer or null');
    }

    // Determine start ledger for RPC call
    // If cursor provided, start from that ledger
    // Otherwise, use a reasonable lookback (e.g., last 1000 ledgers)
    const currentLedger = await this.getLatestLedger();
    const fromLedger = startLedger ?? Math.max(1, currentLedger - 1000);
    const toLedger = currentLedger;

    // Build event filters for lending contract
    const filters: rpc.Api.EventFilter[] = [
      {
        type: 'contract',
        contractIds: [this.lendingContractId],
        topics: [
          ['*'], // Match all event topics (borrow, repay, deposit, withdraw, liquidate)
        ],
      },
    ];

    // Fetch events from RPC
    const response = await this.rpc.getEvents({
      startLedger: fromLedger,
      endLedger: toLedger,
      filters,
      limit,
    });

    // Parse and filter events
    const events = this.parseEvents(response.events ?? []);

    // Apply cursor offset if startEventIndex is specified
    // This handles the case where we need to skip events within a ledger
    let filteredEvents = events;
    if (startLedger !== null && startEventIndex !== null) {
      filteredEvents = events.filter((event) => {
        if (event.ledgerSequence < startLedger) return false;
        if (event.ledgerSequence === startLedger && event.eventIndex < startEventIndex) {
          return false;
        }
        return true;
      });
    }

    // Sort by (ledgerSequence, eventIndex) for stable ordering
    filteredEvents.sort((a, b) => {
      if (a.ledgerSequence !== b.ledgerSequence) {
        return a.ledgerSequence - b.ledgerSequence;
      }
      return a.eventIndex - b.eventIndex;
    });

    // Determine if there are more events
    // We requested `limit` events; if we got more than `limit`, there are more.
    // Using `>` (not `>=`) avoids reporting hasMore=true when the page is exactly full
    // and no further events exist beyond it.
    const hasMore = filteredEvents.length > limit;

    return {
      events: filteredEvents.slice(0, limit),
      hasMore,
    };
  }

  /**
   * Fetch user-specific activity events by ledger range.
   *
   * Same pagination semantics as fetchActivityByLedgerRange but
   * filtered to events involving the specified user address.
   *
   * @param params - Fetch parameters including user address
   * @returns Filtered events and hasMore flag
   */
  async fetchUserActivityByLedgerRange(
    params: FetchUserActivityParams
  ): Promise<FetchActivityResult> {
    const { userAddress, startLedger, startEventIndex, limit } = params;

    if (typeof userAddress !== 'string' || userAddress.length === 0) {
      throw new InternalServerError('userAddress is required');
    }
    if (!Number.isInteger(limit) || limit <= 0) {
      throw new InternalServerError('limit must be a positive integer');
    }

    // Fetch all activity first (same as general fetch)
    const { events, hasMore: generalHasMore } = await this.fetchActivityByLedgerRange({
      startLedger,
      startEventIndex,
      limit: limit * 2, // Fetch more to account for filtering
    });

    // Filter to user-specific events
    const userEvents = events.filter((event) => {
      // Match user address in event data
      // The exact matching depends on the event topic structure
      return event.user.toLowerCase() === userAddress.toLowerCase();
    });

    // hasMore must reflect whether the *user-filtered* stream has more pages.
    // If the general stream has more, we cannot be sure the user stream is exhausted,
    // so we conservatively report hasMore=true. Otherwise, only report true when
    // the user-filtered page is strictly larger than the requested limit.
    const hasMore = generalHasMore || userEvents.length > limit;

    return {
      events: userEvents.slice(0, limit),
      hasMore,
    };
  }


  /**
   * Get the latest closed ledger sequence from the RPC server.
   */
  private async getLatestLedger(): Promise<number> {
    const latest = await this.rpc.getLatestLedger();
    return latest.sequence;
  }

  /**
   * Parse raw Soroban events into structured ActivityEvents.
   *
   * Extracts event type, user address, amount, asset, and assigns
   * stable event indices within each ledger.
   */
  private parseEvents(rawEvents: rpc.Api.EventResponse[]): ActivityEvent[] {
    // Group by ledger to assign event indices
    const ledgerGroups = new Map<number, rpc.Api.EventResponse[]>();

    for (const event of rawEvents) {
      const existing = ledgerGroups.get(event.ledger) ?? [];
      existing.push(event);
      ledgerGroups.set(event.ledger, existing);
    }

    const parsed: ActivityEvent[] = [];

    for (const [ledgerSequence, events] of ledgerGroups) {
      // Sort events within ledger by their natural RPC order
      // This provides stable ordering within a ledger
      events.sort((a, b) => {
        // Use txHash + topic as tiebreaker for stable ordering
        const aKey = `${a.txHash}:${a.topic.map((t) => t.toXDR('hex')).join(':')}`;
        const bKey = `${b.txHash}:${b.topic.map((t) => t.toXDR('hex')).join(':')}`;
        return aKey.localeCompare(bKey);
      });

      for (let i = 0; i < events.length; i++) {
        const event = events[i];
        const parsedEvent = this.parseSingleEvent(event, ledgerSequence, i);
        if (parsedEvent) {
          parsed.push(parsedEvent);
        }
      }
    }

    return parsed;
  }

  /**
   * Parse a single raw event into an ActivityEvent.
   *
   * @param event - Raw RPC event
   * @param ledgerSequence - The ledger this event belongs to
   * @param eventIndex - Stable index within the ledger
   * @returns Parsed event or null if unparseable
   */
  private parseSingleEvent(
    event: rpc.Api.EventResponse,
    ledgerSequence: number,
    eventIndex: number
  ): ActivityEvent | null {
    try {
      // Topic[0] is the event type symbol
      const eventType = this.parseEventType(event.topic[0]);
      if (!eventType) return null;

      // Topic[1] is typically the user address
      const user = this.parseAddress(event.topic[1]);

      // Value contains amount and asset
      const { amount, asset } = this.parseEventValue(event.value);

      return {
        id: event.id,
        type: eventType,
        user,
        amount,
        asset,
        ledgerSequence,
        eventIndex,
        timestamp: event.ledgerClosedAt,
        txHash: event.txHash,
      };
    } catch (error) {
      logger.warn('Failed to parse event:', event.id, error);
      return null;
    }
  }

  /**
   * Parse event type from topic ScVal.
   */
  private parseEventType(topicVal: xdr.ScVal): ActivityEvent['type'] | null {
    try {
      const sym = topicVal.sym().toString();
      const validTypes: ActivityEvent['type'][] = ['borrow', 'repay', 'deposit', 'withdraw', 'liquidate'];
      if (validTypes.includes(sym as ActivityEvent['type'])) {
        return sym as ActivityEvent['type'];
      }
      return null;
    } catch {
      return null;
    }
  }

  /**
   * Parse address from ScVal.
   *
   * `ScAddress` has no meaningful `toString()` override, so calling it
   * directly yields the literal string "[object Object]". The address must be
   * converted back to its strkey form via `Address.fromScAddress`, otherwise
   * every parsed event reports a bogus user and user-scoped activity queries
   * can never match.
   */
  private parseAddress(val: xdr.ScVal | undefined): string {
    if (!val) return '';
    try {
      return Address.fromScAddress(val.address()).toString();
    } catch {
      return '';
    }
  }

  /**
   * Parse amount and asset from event value ScVal.
   */
  private parseEventValue(val: xdr.ScVal): { amount: string; asset: string } {
    try {
      // Assuming value is a Map with 'amount' and 'asset' keys
      // Adjust based on actual contract event structure
      const map = val.map();
      if (!map) {
        return { amount: '0', asset: '' };
      }
      let amount = '0';
      let asset = '';

      for (const entry of map ?? []) {
        const key = entry.key().sym().toString();
        if (key === 'amount') {
          // An i128 is a two's-complement 128-bit integer split into a signed
          // high word and an unsigned low word. Reading `lo()` alone silently
          // saturates at 2^64 - 1, so reassemble the full signed value.
          const i128 = entry.val().i128();
          amount = ((BigInt(i128.hi().toString()) << 64n) + BigInt(i128.lo().toString())).toString();
        } else if (key === 'asset') {
          asset = Address.fromScAddress(entry.val().address()).toString();
        }
      }

      return { amount, asset };
    } catch {
      return { amount: '0', asset: '' };
    }
  }

  public parseAmmEventTopic(topics: unknown): AmmEventTopic | null {
    if (!Array.isArray(topics) || (topics.length !== 3 && topics.length !== 4)) {
      return null;
    }

    const [module, version, kind, user] = topics;
    if (
      module !== AMM_EVENT_TOPIC_MODULE ||
      version !== AMM_EVENT_TOPIC_VERSION ||
      typeof kind !== 'string'
    ) {
      return null;
    }

    const eventKind = kind as AmmEventKind;
    if (
      ![
        'swap',
        'add_liquidity',
        'remove_liquidity',
        'flash_swap',
        'flash_swap_repay',
      ].includes(eventKind)
    ) {
      return null;
    }

    if (topics.length === 4) {
      if (typeof user !== 'string' || !/^[GC][A-Z2-7]{55}$/.test(user)) {
        return null;
      }
      return {
        module: AMM_EVENT_TOPIC_MODULE,
        version: AMM_EVENT_TOPIC_VERSION,
        kind: eventKind,
        user,
      };
    }

    return {
      module: AMM_EVENT_TOPIC_MODULE,
      version: AMM_EVENT_TOPIC_VERSION,
      kind: eventKind,
    };
  }

  private normalizeAmmEventData(
    rawData: Record<string, unknown>,
    topic: AmmEventTopic
  ): Record<string, unknown> {
    const normalized: Record<string, unknown> = { ...rawData };
    if (topic.user && normalized.user === undefined) {
      normalized.user = topic.user;
    }
    if (topic.user && normalized.event === undefined) {
      normalized.event = topic.kind;
    }
    for (const key of [
      'amount_in',
      'amount_out',
      'amount_a',
      'amount_b',
      'shares_minted',
      'shares_burned',
    ]) {
      if (typeof normalized[key] === 'bigint') {
        normalized[key] = (normalized[key] as bigint).toString();
      }
    }
    if (typeof normalized.timestamp === 'bigint') {
      normalized.timestamp = Number(normalized.timestamp);
    }
    return normalized;
  }

  public decodeAmmEventXdr(xdrBase64: string): AmmEventDecodeResult | null {
    try {
      const contractEvent = xdr.ContractEvent.fromXDR(xdrBase64, 'base64');
      const v0 = contractEvent.body().v0();
      const topics = v0.topics().map((t) => scValToNative(t));
      const rawData = scValToNative(v0.data());
      return this.decodeAmmEvent({ topics, data: rawData });
    } catch {
      return null;
    }
  }

  public decodeAmmEvent(rawEvent: unknown): AmmEventDecodeResult | null {
    if (typeof rawEvent === 'string') {
      return this.decodeAmmEventXdr(rawEvent);
    }

    if (!rawEvent || typeof rawEvent !== 'object') {
      return null;
    }

    const event = rawEvent as { topics?: unknown; data?: unknown };
    const topic = this.parseAmmEventTopic(event.topics);
    if (!topic) {
      return null;
    }

    if (!event.data || typeof event.data !== 'object') {
      return null;
    }

    const normalized = this.normalizeAmmEventData(
      event.data as Record<string, unknown>,
      topic
    );
    const data = normalized as unknown as AmmEventV1;
    if (data.schema_version !== 1 || data.event !== topic.kind) {
      return null;
    }

    // Boundary validation: reject malformed payloads so downstream consumers
    // never see a partially-populated AmmEventV1.
    if (
      data.event === 'swap' &&
      (typeof data.amount_in !== 'string' || typeof data.amount_out !== 'string')
    ) {
      return null;
    }

    return {
      topic,
      data,
    };
  }

  public extractAmmEventsFromTransactionResult(txResult: any): AmmEventDecodeResult[] {
    if (!txResult || !Array.isArray(txResult.events)) {
      return [];
    }

    return txResult.events
      .map((event: unknown): AmmEventDecodeResult | null => this.decodeAmmEvent(event))
      .filter(
        (decoded: AmmEventDecodeResult | null): decoded is AmmEventDecodeResult =>
          decoded !== null
      );
  }

  /**
   * Simulate a read-only Soroban contract view function through the circuit breaker
   * and decode its return value via `scValToNative`.
   */
  async simulateView<T = unknown>(method: string, args: xdr.ScVal[] = []): Promise<T> {
    try {
      const account = new Account(SIMULATION_SOURCE_ACCOUNT, '0');
      const contract = new Contract(this.contractId);
      const operation = contract.call(method, ...args);

      const tx = new TransactionBuilder(account, {
        fee: BASE_FEE,
        networkPassphrase: this.networkPassphrase,
      })
        .addOperation(operation)
        .setTimeout(30)
        .build();

      const simResponse = await this.sorobanBreaker.exec(() =>
        this.sorobanServer.simulateTransaction(tx)
      );

      if (Api.isSimulationError(simResponse) || !Api.isSimulationSuccess(simResponse)) {
        logger.error('Soroban simulation returned an error', {
          method,
          error: Api.isSimulationError(simResponse) ? simResponse.error : 'Unexpected simulation state',
        });
        throw new ServiceUnavailableError('Unable to simulate contract view');
      }

      if (!simResponse.result?.retval) {
        logger.error('Soroban simulation returned no retval', { method });
        throw new ServiceUnavailableError('Unable to simulate contract view');
      }

      return scValToNative(simResponse.result.retval) as T;
    } catch (error) {
      if (error instanceof ServiceUnavailableError) {
        throw error;
      }
      logger.error('Soroban view simulation failed', { method, error });
      throw new ServiceUnavailableError('Unable to simulate contract view');
    }
  }

  /**
   * Clear the in-memory position cache.
   */
  clearPositionCache(): void {
    this.positionCache.clear();
  }

  /**
   * Fetch a user's lending position by simulating `get_position_v2` and
   * `compute_debt_view`, with optional short in-memory caching.
   */
  async getPosition(address: string): Promise<PositionResponse> {
    const ttlMs = config.cache.positionTtlMs;
    if (ttlMs > 0) {
      const cached = this.positionCache.get(address);
      if (cached && Date.now() < cached.expiresAt) {
        return cached.value;
      }
    }

    const userScVal = new Address(address).toScVal();
    const [summary, debtWithInterest] = await Promise.all([
      this.simulateView<PositionSummaryV2Native>('get_position_v2', [userScVal]),
      this.simulateView<bigint | number | string>('compute_debt_view', [userScVal]),
    ]);

    const position: PositionResponse = {
      userAddress: address,
      collateral: BigInt(summary.collateral ?? 0).toString(),
      debt: BigInt(summary.debt ?? 0).toString(),
      debtWithInterest: BigInt(debtWithInterest ?? 0).toString(),
      healthFactor: BigInt(summary.health_factor ?? 0).toString(),
      priceStale: Boolean(summary.price_stale),
    };

    if (ttlMs > 0) {
      this.positionCache.set(address, {
        value: position,
        expiresAt: Date.now() + ttlMs,
      });
    }

    return position;
  }

  async healthCheck(): Promise<{ horizon: boolean; sorobanRpc: boolean }> {
    const results = {
      horizon: false,
      sorobanRpc: false,
    };

    try {
      await axios.get(`${this.horizonUrl}/`);
      results.horizon = true;
    } catch (error) {
      logger.error('Horizon health check failed:', error);
    }

    try {
      // If circuit is open, treat soroban RPC as unhealthy immediately
      const breakerState = this.sorobanBreaker.getState();
      if (breakerState === 'OPEN') {
        results.sorobanRpc = false;
      } else {
        await this.sorobanBreaker.exec(() => this.sorobanServer.getHealth());
        results.sorobanRpc = true;
      }
    } catch (error) {
      logger.error('Soroban RPC health check failed:', error);
    }

    // attach breaker metrics for observability
    (results as any).sorobanBreaker = this.sorobanBreaker.getMetrics();

    return results;
  }

  /**
   * Ping the soroban RPC and attempt a lightweight contract invocation
   * to verify contract reachability. Returns rpc, contract and ledger info.
   */
  async pingContract(): Promise<{ rpc: boolean; contract: boolean; ledger: number | null }> {
    const status = { rpc: false, contract: false, ledger: null as number | null };

    // Check RPC health
    try {
      await this.sorobanServer.getHealth();
      status.rpc = true;
    } catch (error) {
      logger.error('Soroban RPC health check failed (pingContract):', error);
      // If RPC is down we cannot proceed to contract check
      return status;
    }

    // Try to fetch latest ledger from Horizon for diagnostic info
    try {
      const resp = await axios.get(`${this.horizonUrl}/ledgers?order=desc&limit=1`);
      const latest = resp.data?._embedded?.records?.[0];
      if (latest && latest.sequence) {
        status.ledger = Number(latest.sequence);
      }
    } catch (error) {
      logger.warn('Failed to fetch latest ledger for health check:', error);
    }

    // Attempt a lightweight contract invocation via prepareTransaction.
    // This will exercise the Soroban RPC path for invoking the named
    // function and will fail if the contract or RPC cannot be reached.
    try {
      const tempKey = Keypair.random().publicKey();
      const account = new Account(tempKey, '1');
      const contract = new Contract(this.contractId);
      const operation = contract.call('get_admin');

      const tx = new TransactionBuilder(account, {
        fee: BASE_FEE,
        networkPassphrase: this.networkPassphrase,
      })
        .addOperation(operation)
        .setTimeout(10)
        .build();

      // prepareTransaction will call out to the soroban RPC; success implies
      // the contract is reachable and callable (at least for read-only).
      await this.sorobanServer.prepareTransaction(tx);
      status.contract = true;
    } catch (error) {
      logger.error('Contract ping failed (pingContract):', error);
    }

    return status;
  }
}
