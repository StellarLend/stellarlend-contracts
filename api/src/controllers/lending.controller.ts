import { Request, Response, NextFunction } from 'express';
import { config } from '../config';
import { StellarService } from '../services/stellar.service';
import {
  DepositRequest,
  BorrowRequest,
  RepayRequest,
  WithdrawRequest,
  SubmitTransactionRequest,
} from '../types';
import { AuthRequest } from '../middleware/authorization';
import { UnauthorizedError } from '../utils/errors';
import logger from '../utils/logger';
import {
  decodeCursor,
  isValidCursor,
  nextCursor,
  sanitizePageSize,
  CursorError,
  Cursor,
} from '../utils/cursor';
import {
  hookBatchSchema,
  InMemoryActivityStore,
  IActivityStore,
  StoredActivityEvent,
  HOOK_MAX_BODY_BYTES,
} from '../services/activityStore';

// Module-level singleton used by the standalone route handlers
const stellarService = new StellarService(
  config.stellar.sorobanRpcUrl,
  config.stellar.contractId
);

// Module-level activity store — shared between processHook and getActivity
export const activityStore: IActivityStore = new InMemoryActivityStore();

// ---------------------------------------------------------------------------
// Class-based controller — used for activity / pagination endpoints
// ---------------------------------------------------------------------------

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

interface PaginatedActivityResponse {
  data: ActivityEvent[];
  pagination: {
    hasNextPage: boolean;
    nextCursor: string | null;
    pageSize: number;
    totalCount: number | null;
  };
}

/**
 * Lending API Controller
 *
 * Handles lending activity endpoints with ledger-sequence-backed
 * pagination cursors for stable ordering guarantees.
 */
export class LendingController {
  private stellarService: StellarService;
  private store: IActivityStore;

  constructor(stellarService: StellarService, store?: IActivityStore) {
    this.stellarService = stellarService;
    this.store = store ?? activityStore;
  }

  /**
   * GET /api/lending/activity
   *
   * Returns paginated lending activity ordered by (ledgerSequence ASC, eventIndex ASC).
   * Reads from the ActivityStore first; falls back to Soroban RPC for ledgers
   * the store does not cover.
   * Query params: cursor (opaque base64url), limit (1–100, default 20).
   */
  async getActivity(req: Request, res: Response): Promise<void> {
    try {
      const rawCursor = req.query.cursor as string | undefined;
      let startCursor: Cursor | null = null;

      if (rawCursor !== undefined) {
        if (!isValidCursor(rawCursor)) {
          res.status(400).json({
            error: 'Invalid cursor',
            message: 'The provided cursor is malformed or expired. Request the first page without a cursor.',
            code: 'INVALID_CURSOR',
          });
          return;
        }
        startCursor = decodeCursor(rawCursor);
      }

      const pageSize = sanitizePageSize(req.query.limit);

      // --- Store-first read ---
      const storeResult = this.store.query({
        startLedger: startCursor?.ledgerSequence ?? null,
        startEventIndex: startCursor?.eventIndex ?? null,
        limit: pageSize + 1,
      });

      let pageEvents: ActivityEvent[];
      let hasNextPage: boolean;

      if (storeResult.events.length >= pageSize + 1) {
        // Store has a full page plus one lookahead.
        hasNextPage = true;
        pageEvents = storeResult.events.slice(0, pageSize);
      } else if (
        startCursor === null ||
        this.store.coversLedger(startCursor.ledgerSequence)
      ) {
        // Store covers this cursor position but had fewer results than requested.
        // Try RPC for the remaining ledgers beyond what the store knows.
        const storeLast =
          storeResult.events.length > 0
            ? storeResult.events[storeResult.events.length - 1]
            : null;

        const rpcStart = storeLast
          ? { ledgerSequence: storeLast.ledgerSequence, eventIndex: storeLast.eventIndex + 1 }
          : startCursor;

        const remaining = pageSize - storeResult.events.length + 1;
        const { events: rpcEvents } = await this.stellarService.fetchActivityByLedgerRange({
          startLedger: rpcStart?.ledgerSequence ?? null,
          startEventIndex: rpcStart?.eventIndex ?? null,
          limit: remaining,
        });

        const combined = [...storeResult.events, ...rpcEvents];
        hasNextPage = combined.length > pageSize;
        pageEvents = hasNextPage ? combined.slice(0, pageSize) : combined;
      } else {
        // Store does not cover this cursor; fall back entirely to RPC.
        const { events: rpcEvents } = await this.stellarService.fetchActivityByLedgerRange({
          startLedger: startCursor?.ledgerSequence ?? null,
          startEventIndex: startCursor?.eventIndex ?? null,
          limit: pageSize + 1,
        });
        hasNextPage = rpcEvents.length > pageSize;
        pageEvents = hasNextPage ? rpcEvents.slice(0, pageSize) : rpcEvents;
      }

      let nextCursorValue: string | null = null;
      if (hasNextPage && pageEvents.length > 0) {
        const last = pageEvents[pageEvents.length - 1];
        nextCursorValue = nextCursor(last.ledgerSequence, last.eventIndex);
      }

      const response: PaginatedActivityResponse = {
        data: pageEvents,
        pagination: {
          hasNextPage,
          nextCursor: nextCursorValue,
          pageSize: pageEvents.length,
          totalCount: null,
        },
      };

      res.status(200).json(response);
    } catch (error) {
      if (error instanceof CursorError) {
        res.status(400).json({
          error: 'Invalid cursor',
          message: error.message,
          code: 'INVALID_CURSOR',
        });
        return;
      }

      logger.error('Failed to fetch lending activity:', { error });
      res.status(500).json({
        error: 'Internal server error',
        message: 'Failed to fetch lending activity. Please try again.',
        code: 'INTERNAL_ERROR',
      });
    }
  }

  /**
   * GET /api/lending/activity/:userAddress
   *
   * Returns activity for a specific user with cursor pagination.
   * Reads from the ActivityStore first; falls back to Soroban RPC for ledgers
   * the store does not cover.
   */
  async getUserActivity(req: Request, res: Response): Promise<void> {
    try {
      const { userAddress } = req.params;

      if (!userAddress || typeof userAddress !== 'string') {
        res.status(400).json({
          error: 'Invalid user address',
          message: 'User address is required',
          code: 'INVALID_ADDRESS',
        });
        return;
      }

      const rawCursor = req.query.cursor as string | undefined;
      let startCursor: Cursor | null = null;

      if (rawCursor !== undefined) {
        if (!isValidCursor(rawCursor)) {
          res.status(400).json({
            error: 'Invalid cursor',
            message: 'The provided cursor is malformed.',
            code: 'INVALID_CURSOR',
          });
          return;
        }
        startCursor = decodeCursor(rawCursor);
      }

      const pageSize = sanitizePageSize(req.query.limit);

      // --- Store-first read ---
      const storeResult = this.store.query({
        startLedger: startCursor?.ledgerSequence ?? null,
        startEventIndex: startCursor?.eventIndex ?? null,
        limit: pageSize + 1,
        userAddress,
      });

      let pageEvents: ActivityEvent[];
      let hasNextPage: boolean;

      if (storeResult.events.length >= pageSize + 1) {
        hasNextPage = true;
        pageEvents = storeResult.events.slice(0, pageSize);
      } else if (
        startCursor === null ||
        this.store.coversLedger(startCursor.ledgerSequence)
      ) {
        const storeLast =
          storeResult.events.length > 0
            ? storeResult.events[storeResult.events.length - 1]
            : null;

        const rpcStart = storeLast
          ? { ledgerSequence: storeLast.ledgerSequence, eventIndex: storeLast.eventIndex + 1 }
          : startCursor;

        const remaining = pageSize - storeResult.events.length + 1;
        const { events: rpcEvents } = await this.stellarService.fetchUserActivityByLedgerRange({
          userAddress,
          startLedger: rpcStart?.ledgerSequence ?? null,
          startEventIndex: rpcStart?.eventIndex ?? null,
          limit: remaining,
        });

        const combined = [...storeResult.events, ...rpcEvents];
        hasNextPage = combined.length > pageSize;
        pageEvents = hasNextPage ? combined.slice(0, pageSize) : combined;
      } else {
        const { events: rpcEvents } = await this.stellarService.fetchUserActivityByLedgerRange({
          userAddress,
          startLedger: startCursor?.ledgerSequence ?? null,
          startEventIndex: startCursor?.eventIndex ?? null,
          limit: pageSize + 1,
        });
        hasNextPage = rpcEvents.length > pageSize;
        pageEvents = hasNextPage ? rpcEvents.slice(0, pageSize) : rpcEvents;
      }

      let nextCursorValue: string | null = null;
      if (hasNextPage && pageEvents.length > 0) {
        const last = pageEvents[pageEvents.length - 1];
        nextCursorValue = nextCursor(last.ledgerSequence, last.eventIndex);
      }

      const response: PaginatedActivityResponse = {
        data: pageEvents,
        pagination: {
          hasNextPage,
          nextCursor: nextCursorValue,
          pageSize: pageEvents.length,
          totalCount: null,
        },
      };

      res.status(200).json(response);
    } catch (error) {
      if (error instanceof CursorError) {
        res.status(400).json({
          error: 'Invalid cursor',
          message: error.message,
          code: 'INVALID_CURSOR',
        });
        return;
      }

      logger.error('Failed to fetch user activity:', { error });
      res.status(500).json({
        error: 'Internal server error',
        message: 'Failed to fetch user activity. Please try again.',
        code: 'INTERNAL_ERROR',
      });
    }
  }
}

// ---------------------------------------------------------------------------
// Standalone route handlers — wired in lending.routes.ts
// ---------------------------------------------------------------------------

const lendingController = new LendingController(stellarService);

/**
 * Standalone Express handler for `GET /api/lending/activity`.
 *
 * Exported so the route table can mount the controller without instantiating a
 * fresh service per request.
 */
export const getActivity = lendingController.getActivity.bind(lendingController);

export const getPosition = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { address } = req.params;
    const position = await stellarService.getPosition(address);
    return res.status(200).json(position);
  } catch (error) {
    next(error);
  }
};

export const deposit = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { userAddress, assetAddress, amount }: DepositRequest = req.body;

    logger.info('Preparing deposit transaction', { userAddress, amount });

    const prepared = await stellarService.buildDepositTransaction(
      userAddress,
      assetAddress,
      amount
    );

    return res.status(200).json(prepared);
  } catch (error) {
    next(error);
  }
};

export const borrow = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { userAddress, assetAddress, amount }: BorrowRequest = req.body;

    logger.info('Preparing borrow transaction', { userAddress, amount });

    const prepared = await stellarService.buildBorrowTransaction(
      userAddress,
      assetAddress,
      amount
    );

    return res.status(200).json(prepared);
  } catch (error) {
    next(error);
  }
};

export const repay = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { userAddress, assetAddress, amount }: RepayRequest = req.body;

    logger.info('Preparing repay transaction', { userAddress, amount });

    const prepared = await stellarService.buildRepayTransaction(
      userAddress,
      assetAddress,
      amount
    );

    return res.status(200).json(prepared);
  } catch (error) {
    next(error);
  }
};

export const withdraw = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { userAddress, assetAddress, amount }: WithdrawRequest = req.body;

    logger.info('Preparing withdraw transaction', { userAddress, amount });

    const prepared = await stellarService.buildWithdrawTransaction(
      userAddress,
      assetAddress,
      amount
    );

    return res.status(200).json(prepared);
  } catch (error) {
    next(error);
  }
};

export const submit = async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const tokenAddress = req.user?.address;
    if (!tokenAddress) {
      return next(new UnauthorizedError('Access token required'));
    }

    const { xdr: signedXdr }: SubmitTransactionRequest = req.body;

    logger.info('Submitting signed transaction', { userAddress: tokenAddress });

    const result = await stellarService.submitSignedTransaction(signedXdr, tokenAddress);

    if (result.success && result.transactionHash) {
      const confirmed = await stellarService.waitForTransaction(result.transactionHash);
      return res.status(200).json(confirmed);
    }

    return res.status(400).json({
      success: false,
      error: result.error || 'Transaction submission failed',
    });
  } catch (error) {
    next(error);
  }
};

/**
 * `GET /api/health` — shallow liveness check of Horizon and Soroban RPC.
 * Errors propagate to the health router's `safeHandler`.
 */
export const healthCheck = async (_req: Request, res: Response): Promise<void> => {
  const services = await stellarService.healthCheck();
  const isHealthy = services.horizon && services.sorobanRpc;

  res.status(isHealthy ? 200 : 503).json({
    status: isHealthy ? 'healthy' : 'unhealthy',
    timestamp: new Date().toISOString(),
    services,
  });
};

/**
 * `GET /api/health/healthz` — deep check that pings the lending contract.
 */
export const deepHealthCheck = async (_req: Request, res: Response): Promise<void> => {
  const result = await stellarService.pingContract();
  const isHealthy = result.rpc && result.contract;

  res.status(isHealthy ? 200 : 503).json({
    rpc: result.rpc,
    contract: result.contract,
    ledger: result.ledger,
    timestamp: new Date().toISOString(),
  });
};

export const processHook = async (req: Request, res: Response): Promise<void> => {
  // Guard payload size (raw body is a string captured by the middleware).
  const rawBody = (req as any).rawBody as string | undefined;
  if (rawBody !== undefined && Buffer.byteLength(rawBody, 'utf8') > HOOK_MAX_BODY_BYTES) {
    res.status(400).json({
      success: false,
      error: 'Payload too large',
      code: 'PAYLOAD_TOO_LARGE',
    });
    return;
  }

  // Validate with Zod — all-or-nothing: any failure rejects the whole batch.
  const parsed = hookBatchSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({
      success: false,
      error: 'Invalid hook payload',
      details: parsed.error.issues,
      code: 'INVALID_PAYLOAD',
    });
    return;
  }

  const incoming = parsed.data;

  // Map validated events to StoredActivityEvent shape.
  const toStore: StoredActivityEvent[] = incoming.map((ev) => ({
    id: ev.id,
    type: ev.type,
    user: ev.user,
    amount: ev.amount,
    asset: ev.asset,
    ledgerSequence: ev.ledgerSequence,
    eventIndex: ev.eventIndex,
    timestamp: ev.timestamp,
    txHash: ev.txHash,
  }));

  const result = activityStore.ingest(toStore);

  logger.info('Indexer hook ingested', {
    stored: result.stored,
    duplicates: result.duplicates,
    batchSize: incoming.length,
  });

  res.status(200).json({
    success: true,
    stored: result.stored,
    duplicates: result.duplicates,
  });
};
