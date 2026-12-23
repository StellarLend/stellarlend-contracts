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
} from '@stellar/stellar-sdk';
import { Server as SorobanServer, Api } from '@stellar/stellar-sdk/rpc';
import axios from 'axios';
import { config } from '../config';
import logger from '../utils/logger';
import { ForbiddenError, InternalServerError, ValidationError } from '../utils/errors';
import {
  PreparedTransactionResponse,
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


export class StellarService {
  private horizonUrl: string;
  private sorobanRpcUrl: string;
  private networkPassphrase: string;
  private contractId: string;
  private sorobanServer: SorobanServer;
  private sorobanBreaker: CircuitBreaker;
  private rpc: rpc.Server;
  private lendingContractId: string;

  constructor(rpcUrl?: string, lendingContractId?: string) {
    this.horizonUrl = config.stellar.horizonUrl;
    this.sorobanRpcUrl = rpcUrl || config.stellar.sorobanRpcUrl;
    this.networkPassphrase = config.stellar.networkPassphrase;
    this.contractId = lendingContractId || config.stellar.contractId;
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

  async simulateView(method: string, params: Array<bigint | boolean> = []): Promise<unknown> {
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
    const fee = await this.simulateView('get_fee_bps');
    const feeBps = typeof fee === 'bigint' ? fee : BigInt(String(fee));
    let quote: any = await this.simulateView(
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
      this.simulateView('get_reserves'),
      this.simulateView('get_fee_bps'),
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

  async submitSignedTransaction(
    signedXdr: string,
    expectedSourceAddress: string
  ): Promise<TransactionResponse> {
    let tx: any;
    try {
      tx = TransactionBuilder.fromXDR(signedXdr, this.networkPassphrase);
    } catch (error) {
      logger.warn('Failed to parse signed transaction XDR');
      throw new ValidationError('Invalid transaction XDR');
    }

    const sourceAccount: string =
      'innerTransaction' in tx && tx.innerTransaction
        ? tx.innerTransaction.source
        : tx.source;

    if (sourceAccount !== expectedSourceAddress) {
      throw new ForbiddenError(
        'Transaction source account does not match authenticated user address'
      );
    }

    return this.submitTransaction(signedXdr);
  }

  private async buildContractTransaction(
    method: string,
    userAddress: string,
    assetAddress: string | undefined,
    amount: string
  ): Promise<PreparedTransactionResponse> {
    const parsedAmount = BigInt(amount);
    if (parsedAmount <= 0n) {
      throw new ValidationError('Amount must be greater than zero');
    }

    const account = await this.getAccount(userAddress);
    const contract = new Contract(this.contractId);

    const params = [
      new Address(userAddress).toScVal(),
      assetAddress ? new Address(assetAddress).toScVal() : xdr.ScVal.scvVoid(),
      nativeToScVal(parsedAmount, { type: 'i128' }),
    ];

    const operation = contract.call(method, ...params);

    const transaction = new TransactionBuilder(account, {
      fee: BASE_FEE,
      networkPassphrase: this.networkPassphrase,
    })
      .addOperation(operation)
      .setTimeout(30)
      .build();

    const preparedTx = await this.sorobanBreaker.exec(() =>
      this.sorobanServer.prepareTransaction(transaction)
    );

    return {
      xdr: preparedTx.toXDR(),
      networkPassphrase: this.networkPassphrase,
    };
  }

  async buildDepositTransaction(
    userAddress: string,
    assetAddress: string | undefined,
    amount: string
  ): Promise<PreparedTransactionResponse> {
    try {
      return await this.buildContractTransaction(
        'deposit_collateral',
        userAddress,
        assetAddress,
        amount
      );
    } catch (error) {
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
      return await this.buildContractTransaction(
        'borrow_asset',
        userAddress,
        assetAddress,
        amount
      );
    } catch (error) {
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
      return await this.buildContractTransaction(
        'repay_debt',
        userAddress,
        assetAddress,
        amount
      );
    } catch (error) {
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
      return await this.buildContractTransaction(
        'withdraw_collateral',
        userAddress,
        assetAddress,
        amount
      );
    } catch (error) {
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
    if (!Array.isArray(topics) || topics.length !== 3) {
      return null;
    }

    const [module, version, kind] = topics;
    if (
      module !== AMM_EVENT_TOPIC_MODULE ||
      version !== AMM_EVENT_TOPIC_VERSION ||
      typeof kind !== 'string'
    ) {
      return null;
    }

    const eventKind = kind as AmmEventKind;
    if (!['swap', 'add_liquidity', 'remove_liquidity'].includes(eventKind)) {
      return null;
    }

    return {
      module: AMM_EVENT_TOPIC_MODULE,
      version: AMM_EVENT_TOPIC_VERSION,
      kind: eventKind,
    };
  }

  public decodeAmmEvent(rawEvent: unknown): AmmEventDecodeResult | null {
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

    const data = event.data as unknown as AmmEventV1;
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

