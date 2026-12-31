import request from 'supertest';
import { Request, Response } from 'express';
import app from '../app';
import { LendingController } from '../controllers/lending.controller';
import { StellarService } from '../services/stellar.service';
import { ForbiddenError, UnauthorizedError } from '../utils/errors';
import { generateToken } from '../middleware/authorization';
import {
  lendingRequestBody,
  preparedTransaction,
  VALID_ASSET_ADDRESS,
  VALID_USER_ADDRESS,
} from '../test-support/lendingRequests';
import {
  encodeCursor,
  decodeCursor,
  isValidCursor,
  sanitizePageSize,
  nextCursor,
  getNextCursor,
  compareCursors,
  CursorError,
  DEFAULT_PAGE_SIZE,
  MAX_PAGE_SIZE,
} from '../utils/cursor';

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------

// jest.mock is hoisted above all imports. The factory must be self-contained.
// Each new StellarService() returns a fresh object of jest.fns.
jest.mock('../services/stellar.service', () => ({
  StellarService: jest.fn().mockImplementation(() => ({
    fetchActivityByLedgerRange: jest.fn(),
    fetchUserActivityByLedgerRange: jest.fn(),
    buildDepositTransaction: jest.fn(),
    buildBorrowTransaction: jest.fn(),
    buildRepayTransaction: jest.fn(),
    buildWithdrawTransaction: jest.fn(),
    submitTransaction: jest.fn(),
    submitSignedTransaction: jest.fn(),
    monitorTransaction: jest.fn(),
    sendSorobanTransaction: jest.fn(),
    waitForTransaction: jest.fn(),
    healthCheck: jest.fn(),
    pingContract: jest.fn(),
    getPosition: jest.fn(),
  })),
}));

// The controller module creates a module-level StellarService singleton at
// import time. Supertest tests drive through that singleton.
// Unit tests inject their own fresh instance.
type MockSvc = {
  fetchActivityByLedgerRange: jest.Mock;
  fetchUserActivityByLedgerRange: jest.Mock;
  buildDepositTransaction: jest.Mock;
  buildBorrowTransaction: jest.Mock;
  buildRepayTransaction: jest.Mock;
  buildWithdrawTransaction: jest.Mock;
  submitTransaction: jest.Mock;
  submitSignedTransaction: jest.Mock;
  monitorTransaction: jest.Mock;
  sendSorobanTransaction: jest.Mock;
  waitForTransaction: jest.Mock;
  healthCheck: jest.Mock;
  pingContract: jest.Mock;
  getPosition: jest.Mock;
};

// The lending.controller module creates a StellarService singleton at load time.
// We can't rely on mock.instances because clearAllMocks() wipes that array.
// Instead we use a beforeAll in the integration test suites to capture it.
let _appSvc: MockSvc;

function appSvc(): MockSvc {
  return _appSvc;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeReq(
  query: Record<string, unknown> = {},
  params: Record<string, string> = {}
): Partial<Request> {
  return { query, params } as Partial<Request>;
}

function makeRes(): { res: Partial<Response>; json: jest.Mock; status: jest.Mock } {
  const res: any = {};
  res.json = jest.fn().mockReturnValue(res);
  res.status = jest.fn().mockReturnValue(res);
  return { res, json: res.json, status: res.status };
}

function mockEvent(overrides: Record<string, unknown> = {}) {
  return {
    id: 'evt-1',
    type: 'borrow',
    user: 'GABC123',
    amount: '1000000000',
    asset: 'USDC',
    ledgerSequence: 1000,
    eventIndex: 0,
    timestamp: '2026-01-01T00:00:00Z',
    txHash: 'tx-abc',
    ...overrides,
  };
}

// Real Stellar keypair for integration tests (passes the StellarAddress validator)
const VALID_ADDRESS = VALID_USER_ADDRESS;
const VALID_TOKEN = generateToken(VALID_ADDRESS);
const authPost = (path: string) => request(app).post(path).set('Authorization', `Bearer ${VALID_TOKEN}`);

// ---------------------------------------------------------------------------
// Cursor utilities
// ---------------------------------------------------------------------------

describe('cursor utilities', () => {
  describe('encodeCursor / decodeCursor', () => {
    it('round-trips a valid cursor', () => {
      const decoded = decodeCursor(encodeCursor({ ledgerSequence: 1000, eventIndex: 5 }));
      expect(decoded).toEqual({ ledgerSequence: 1000, eventIndex: 5 });
    });

    it('produces base64url output (no padding or standard base64 chars)', () => {
      const encoded = encodeCursor({ ledgerSequence: 1, eventIndex: 0 });
      expect(encoded).not.toMatch(/[=+/]/);
    });

    it('handles boundary values (ledger=u32max, eventIndex=MAX_EVENT_INDEX)', () => {
      const cursor = { ledgerSequence: 4_294_967_295, eventIndex: 1_000_000 };
      expect(decodeCursor(encodeCursor(cursor))).toEqual(cursor);
    });

    it('handles zero values', () => {
      expect(decodeCursor(encodeCursor({ ledgerSequence: 0, eventIndex: 0 }))).toEqual({
        ledgerSequence: 0,
        eventIndex: 0,
      });
    });

    it('throws CursorError for negative ledger sequence', () => {
      expect(() => encodeCursor({ ledgerSequence: -1, eventIndex: 0 })).toThrow(CursorError);
    });

    it('throws CursorError for negative event index', () => {
      expect(() => encodeCursor({ ledgerSequence: 0, eventIndex: -1 })).toThrow(CursorError);
    });

    it('throws CursorError when ledger exceeds u32 max', () => {
      expect(() => encodeCursor({ ledgerSequence: 4_294_967_296, eventIndex: 0 })).toThrow(CursorError);
    });

    it('throws CursorError when event index exceeds max', () => {
      expect(() => encodeCursor({ ledgerSequence: 0, eventIndex: 1_000_001 })).toThrow(CursorError);
    });

    it('throws CursorError for empty string', () => {
      expect(() => decodeCursor('')).toThrow(CursorError);
    });

    it('throws CursorError for null', () => {
      expect(() => decodeCursor(null as any)).toThrow(CursorError);
    });

    it('throws CursorError for undefined', () => {
      expect(() => decodeCursor(undefined as any)).toThrow(CursorError);
    });

    it('throws CursorError for malformed base64', () => {
      expect(() => decodeCursor('!!!not-base64!!!')).toThrow(CursorError);
    });

    it('throws CursorError when decoded value has no separator', () => {
      const noSep = Buffer.from('1000', 'utf-8').toString('base64url');
      expect(() => decodeCursor(noSep)).toThrow(CursorError);
    });

    it('throws CursorError for non-numeric parts', () => {
      const bad = Buffer.from('abc:def', 'utf-8').toString('base64url');
      expect(() => decodeCursor(bad)).toThrow(CursorError);
    });

    it('throws CursorError for out-of-range values in encoded string', () => {
      const outOfRange = Buffer.from('-1:0', 'utf-8').toString('base64url');
      expect(() => decodeCursor(outOfRange)).toThrow(CursorError);
    });
  });

  describe('isValidCursor', () => {
    it('returns true for a valid encoded cursor', () => {
      expect(isValidCursor(encodeCursor({ ledgerSequence: 100, eventIndex: 0 }))).toBe(true);
    });

    it('returns false for a garbage string', () => {
      expect(isValidCursor('not-a-cursor')).toBe(false);
    });

    it('returns false for a number', () => {
      expect(isValidCursor(123 as any)).toBe(false);
    });

    it('returns false for null', () => {
      expect(isValidCursor(null as any)).toBe(false);
    });

    it('returns false for undefined', () => {
      expect(isValidCursor(undefined as any)).toBe(false);
    });

    it('returns false for empty string', () => {
      expect(isValidCursor('')).toBe(false);
    });
  });

  describe('sanitizePageSize', () => {
    it('returns DEFAULT_PAGE_SIZE for undefined', () => {
      expect(sanitizePageSize(undefined)).toBe(DEFAULT_PAGE_SIZE);
    });

    it('returns DEFAULT_PAGE_SIZE for null', () => {
      expect(sanitizePageSize(null)).toBe(DEFAULT_PAGE_SIZE);
    });

    it('returns DEFAULT_PAGE_SIZE for NaN string', () => {
      expect(sanitizePageSize('abc')).toBe(DEFAULT_PAGE_SIZE);
    });

    it('returns DEFAULT_PAGE_SIZE for zero', () => {
      expect(sanitizePageSize(0)).toBe(DEFAULT_PAGE_SIZE);
    });

    it('returns DEFAULT_PAGE_SIZE for negative', () => {
      expect(sanitizePageSize(-10)).toBe(DEFAULT_PAGE_SIZE);
    });

    it('parses a valid string', () => {
      expect(sanitizePageSize('50')).toBe(50);
    });

    it('accepts a numeric value directly', () => {
      expect(sanitizePageSize(10)).toBe(10);
    });

    it('caps at MAX_PAGE_SIZE', () => {
      expect(sanitizePageSize(999)).toBe(MAX_PAGE_SIZE);
      expect(sanitizePageSize('999')).toBe(MAX_PAGE_SIZE);
    });

    it('accepts exactly MAX_PAGE_SIZE', () => {
      expect(sanitizePageSize(MAX_PAGE_SIZE)).toBe(MAX_PAGE_SIZE);
    });

    it('accepts 1 (minimum valid value)', () => {
      expect(sanitizePageSize(1)).toBe(1);
    });
  });

  describe('nextCursor', () => {
    it('increments event index by one', () => {
      expect(decodeCursor(nextCursor(1000, 5))).toEqual({ ledgerSequence: 1000, eventIndex: 6 });
    });

    it('works at event index 0', () => {
      expect(decodeCursor(nextCursor(500, 0))).toEqual({ ledgerSequence: 500, eventIndex: 1 });
    });
  });

  describe('ordering invariant', () => {
    it('cursor keys remain monotonically increasing across ledger boundaries', () => {
      const positions = [
        { ledgerSequence: 100, eventIndex: 5 },
        { ledgerSequence: 100, eventIndex: 10 },
        { ledgerSequence: 101, eventIndex: 0 },
        { ledgerSequence: 102, eventIndex: 3 },
      ];
      const keys = positions.map((p) => p.ledgerSequence * 1_000_001 + p.eventIndex);
      for (let i = 0; i < keys.length - 1; i++) {
        expect(keys[i]).toBeLessThan(keys[i + 1]);
      }
    });
  });
});

// ---------------------------------------------------------------------------
// LendingController.getActivity — unit tests (injected mock)
// ---------------------------------------------------------------------------

describe('LendingController.getActivity', () => {
  let controller: LendingController;
  let svc: MockSvc;

  beforeEach(() => {
    jest.clearAllMocks();
    // Create a fresh mock service instance and capture its return value
    new StellarService('', '');
    svc = (StellarService as jest.Mock).mock.results[0].value as unknown as MockSvc;
    controller = new LendingController(svc as unknown as StellarService);
  });

  it('returns first page without a cursor', async () => {
    const events = [
      mockEvent({ ledgerSequence: 1000, eventIndex: 0 }),
      mockEvent({ id: 'evt-2', ledgerSequence: 1000, eventIndex: 1 }),
    ];
    svc.fetchActivityByLedgerRange.mockResolvedValue({ events, hasMore: false });

    const { res, status, json } = makeRes();
    await controller.getActivity(makeReq() as Request, res as Response);

    expect(status).toHaveBeenCalledWith(200);
    const body = json.mock.calls[0][0];
    expect(body.data).toHaveLength(2);
    expect(body.pagination.hasNextPage).toBe(false);
    expect(body.pagination.nextCursor).toBeNull();
  });

  it('passes default page size + 1 to the service', async () => {
    svc.fetchActivityByLedgerRange.mockResolvedValue({ events: [], hasMore: false });
    const { res } = makeRes();
    await controller.getActivity(makeReq() as Request, res as Response);
    expect(svc.fetchActivityByLedgerRange).toHaveBeenCalledWith(
      expect.objectContaining({ limit: DEFAULT_PAGE_SIZE + 1 })
    );
  });

  it('caps limit at MAX_PAGE_SIZE and passes MAX + 1 to service', async () => {
    svc.fetchActivityByLedgerRange.mockResolvedValue({ events: [], hasMore: false });
    const { res } = makeRes();
    await controller.getActivity(makeReq({ limit: '999' }) as Request, res as Response);
    expect(svc.fetchActivityByLedgerRange).toHaveBeenCalledWith(
      expect.objectContaining({ limit: MAX_PAGE_SIZE + 1 })
    );
  });

  it('passes null cursor fields when no cursor provided', async () => {
    svc.fetchActivityByLedgerRange.mockResolvedValue({ events: [], hasMore: false });
    const { res } = makeRes();
    await controller.getActivity(makeReq() as Request, res as Response);
    expect(svc.fetchActivityByLedgerRange).toHaveBeenCalledWith(
      expect.objectContaining({ startLedger: null, startEventIndex: null })
    );
  });

  it('decodes cursor and passes ledger/eventIndex to service', async () => {
    const cursor = encodeCursor({ ledgerSequence: 500, eventIndex: 3 });
    svc.fetchActivityByLedgerRange.mockResolvedValue({ events: [], hasMore: false });
    const { res } = makeRes();
    await controller.getActivity(makeReq({ cursor }) as Request, res as Response);
    expect(svc.fetchActivityByLedgerRange).toHaveBeenCalledWith(
      expect.objectContaining({ startLedger: 500, startEventIndex: 3 })
    );
  });

  it('generates a correct nextCursor when hasNextPage is true', async () => {
    const events = Array.from({ length: 3 }, (_, i) =>
      mockEvent({ id: `evt-${i}`, ledgerSequence: 100, eventIndex: i })
    );
    svc.fetchActivityByLedgerRange.mockResolvedValue({ events, hasMore: true });

    const { res, json } = makeRes();
    await controller.getActivity(makeReq({ limit: '2' }) as Request, res as Response);

    const body = json.mock.calls[0][0];
    expect(body.pagination.hasNextPage).toBe(true);
    expect(body.data).toHaveLength(2);
    // nextCursor encodes eventIndex + 1 of the last returned item
    expect(decodeCursor(body.pagination.nextCursor)).toEqual({ ledgerSequence: 100, eventIndex: 2 });
  });

  it('returns empty data with no nextCursor for empty result', async () => {
    svc.fetchActivityByLedgerRange.mockResolvedValue({ events: [], hasMore: false });
    const { res, status, json } = makeRes();
    await controller.getActivity(makeReq() as Request, res as Response);
    expect(status).toHaveBeenCalledWith(200);
    const body = json.mock.calls[0][0];
    expect(body.data).toEqual([]);
    expect(body.pagination.nextCursor).toBeNull();
    expect(body.pagination.hasNextPage).toBe(false);
  });

  it('returns 400 for an invalid cursor string', async () => {
    const { res, status, json } = makeRes();
    await controller.getActivity(makeReq({ cursor: 'not-valid' }) as Request, res as Response);
    expect(status).toHaveBeenCalledWith(400);
    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({ error: 'Invalid cursor', code: 'INVALID_CURSOR' })
    );
    expect(svc.fetchActivityByLedgerRange).not.toHaveBeenCalled();
  });

  it('returns 400 for a structurally invalid base64url cursor', async () => {
    const { res, status } = makeRes();
    await controller.getActivity(makeReq({ cursor: '!!!###' }) as Request, res as Response);
    expect(status).toHaveBeenCalledWith(400);
    expect(svc.fetchActivityByLedgerRange).not.toHaveBeenCalled();
  });

  it('returns 400 when service throws CursorError', async () => {
    const cursor = encodeCursor({ ledgerSequence: 100, eventIndex: 0 });
    svc.fetchActivityByLedgerRange.mockRejectedValue(new CursorError('cursor expired'));
    const { res, status, json } = makeRes();
    await controller.getActivity(makeReq({ cursor }) as Request, res as Response);
    expect(status).toHaveBeenCalledWith(400);
    expect(json).toHaveBeenCalledWith(expect.objectContaining({ code: 'INVALID_CURSOR' }));
  });

  it('returns 500 when the service throws an unexpected error', async () => {
    svc.fetchActivityByLedgerRange.mockRejectedValue(new Error('RPC timeout'));
    const { res, status, json } = makeRes();
    await controller.getActivity(makeReq() as Request, res as Response);
    expect(status).toHaveBeenCalledWith(500);
    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({ error: 'Internal server error', code: 'INTERNAL_ERROR' })
    );
  });

  it('returns 500 when the service rejects with a non-Error value', async () => {
    svc.fetchActivityByLedgerRange.mockRejectedValue('string error');
    const { res, status } = makeRes();
    await controller.getActivity(makeReq() as Request, res as Response);
    expect(status).toHaveBeenCalledWith(500);
  });

  it('does not leak internal error details in the 500 response', async () => {
    svc.fetchActivityByLedgerRange.mockRejectedValue(new Error('secret internal details'));
    const { res, json } = makeRes();
    await controller.getActivity(makeReq() as Request, res as Response);
    expect(JSON.stringify(json.mock.calls[0][0])).not.toContain('secret internal details');
  });

  it('produces no duplicate or missing events across two pages', async () => {
    const allEvents = Array.from({ length: 5 }, (_, i) =>
      mockEvent({ id: `evt-${i}`, ledgerSequence: 100 + Math.floor(i / 2), eventIndex: i % 2 })
    );

    // Page 1: controller requests limit+1=3, gets 3 → hasNextPage=true, returns 2
    svc.fetchActivityByLedgerRange.mockResolvedValueOnce({ events: allEvents.slice(0, 3), hasMore: true });
    const { res: res1, json: json1 } = makeRes();
    await controller.getActivity(makeReq({ limit: '2' }) as Request, res1 as Response);
    const page1 = json1.mock.calls[0][0];
    expect(page1.data).toHaveLength(2);
    expect(page1.pagination.hasNextPage).toBe(true);

    // Page 2: service returns 2 events for limit=2, no more after
    svc.fetchActivityByLedgerRange.mockResolvedValueOnce({ events: allEvents.slice(2, 4), hasMore: false });
    const { res: res2, json: json2 } = makeRes();
    await controller.getActivity(
      makeReq({ cursor: page1.pagination.nextCursor, limit: '2' }) as Request,
      res2 as Response
    );
    const page2 = json2.mock.calls[0][0];

    const page1Ids = page1.data.map((e: any) => e.id);
    const page2Ids = page2.data.map((e: any) => e.id);

    // No overlap between pages
    expect(page1Ids.filter((id: string) => page2Ids.includes(id))).toHaveLength(0);
    // Together they cover 4 unique event ids (2 per page)
    expect(new Set([...page1Ids, ...page2Ids]).size).toBe(4);
    // Cursor from page1 was passed to page2 service call
    expect(svc.fetchActivityByLedgerRange).toHaveBeenLastCalledWith(
      expect.objectContaining({ startLedger: 100, startEventIndex: 2 })
    );
  });

  it('ignores limit=0 and uses default page size', async () => {
    svc.fetchActivityByLedgerRange.mockResolvedValue({ events: [], hasMore: false });
    const { res } = makeRes();
    await controller.getActivity(makeReq({ limit: '0' }) as Request, res as Response);
    expect(svc.fetchActivityByLedgerRange).toHaveBeenCalledWith(
      expect.objectContaining({ limit: DEFAULT_PAGE_SIZE + 1 })
    );
  });

  it('ignores negative limit and uses default page size', async () => {
    svc.fetchActivityByLedgerRange.mockResolvedValue({ events: [], hasMore: false });
    const { res } = makeRes();
    await controller.getActivity(makeReq({ limit: '-5' }) as Request, res as Response);
    expect(svc.fetchActivityByLedgerRange).toHaveBeenCalledWith(
      expect.objectContaining({ limit: DEFAULT_PAGE_SIZE + 1 })
    );
  });

  it('ignores non-numeric limit and uses default page size', async () => {
    svc.fetchActivityByLedgerRange.mockResolvedValue({ events: [], hasMore: false });
    const { res } = makeRes();
    await controller.getActivity(makeReq({ limit: 'banana' }) as Request, res as Response);
    expect(svc.fetchActivityByLedgerRange).toHaveBeenCalledWith(
      expect.objectContaining({ limit: DEFAULT_PAGE_SIZE + 1 })
    );
  });
});

// ---------------------------------------------------------------------------
// LendingController.getUserActivity — unit tests (injected mock)
// ---------------------------------------------------------------------------

describe('LendingController.getUserActivity', () => {
  let controller: LendingController;
  let svc: MockSvc;

  beforeEach(() => {
    jest.clearAllMocks();
    new StellarService('', '');
    svc = (StellarService as jest.Mock).mock.results[0].value as unknown as MockSvc;
    controller = new LendingController(svc as unknown as StellarService);
  });

  it('returns 400 when userAddress param is missing', async () => {
    const { res, status, json } = makeRes();
    await controller.getUserActivity(makeReq({}, {}) as Request, res as Response);
    expect(status).toHaveBeenCalledWith(400);
    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({ error: 'Invalid user address', code: 'INVALID_ADDRESS' })
    );
    expect(svc.fetchUserActivityByLedgerRange).not.toHaveBeenCalled();
  });

  it('fetches user-specific events and returns 200', async () => {
    const userAddress = 'GABC123';
    svc.fetchUserActivityByLedgerRange.mockResolvedValue({
      events: [mockEvent({ user: userAddress })],
      hasMore: false,
    });
    const { res, status, json } = makeRes();
    await controller.getUserActivity(makeReq({}, { userAddress }) as Request, res as Response);
    expect(status).toHaveBeenCalledWith(200);
    expect(json.mock.calls[0][0].data).toHaveLength(1);
  });

  it('passes userAddress and null cursor fields when no cursor provided', async () => {
    const userAddress = 'GABC123';
    svc.fetchUserActivityByLedgerRange.mockResolvedValue({ events: [], hasMore: false });
    const { res } = makeRes();
    await controller.getUserActivity(makeReq({}, { userAddress }) as Request, res as Response);
    expect(svc.fetchUserActivityByLedgerRange).toHaveBeenCalledWith(
      expect.objectContaining({ userAddress, startLedger: null, startEventIndex: null })
    );
  });

  it('decodes cursor and forwards ledger position for user activity', async () => {
    const userAddress = 'GABC123';
    const cursor = encodeCursor({ ledgerSequence: 200, eventIndex: 7 });
    svc.fetchUserActivityByLedgerRange.mockResolvedValue({ events: [], hasMore: false });
    const { res } = makeRes();
    await controller.getUserActivity(makeReq({ cursor }, { userAddress }) as Request, res as Response);
    expect(svc.fetchUserActivityByLedgerRange).toHaveBeenCalledWith(
      expect.objectContaining({ startLedger: 200, startEventIndex: 7 })
    );
  });

  it('returns 400 for invalid cursor on user activity endpoint', async () => {
    const { res, status } = makeRes();
    await controller.getUserActivity(
      makeReq({ cursor: 'garbage' }, { userAddress: 'GABC123' }) as Request,
      res as Response
    );
    expect(status).toHaveBeenCalledWith(400);
    expect(svc.fetchUserActivityByLedgerRange).not.toHaveBeenCalled();
  });

  it('returns 500 when user activity service throws', async () => {
    svc.fetchUserActivityByLedgerRange.mockRejectedValue(new Error('network error'));
    const { res, status } = makeRes();
    await controller.getUserActivity(
      makeReq({}, { userAddress: 'GABC123' }) as Request,
      res as Response
    );
    expect(status).toHaveBeenCalledWith(500);
  });

  it('generates nextCursor for user activity when more results exist', async () => {
    const userAddress = 'GABC123';
    const events = [
      mockEvent({ id: 'u1', user: userAddress, ledgerSequence: 300, eventIndex: 0 }),
      mockEvent({ id: 'u2', user: userAddress, ledgerSequence: 300, eventIndex: 1 }),
      mockEvent({ id: 'u3', user: userAddress, ledgerSequence: 300, eventIndex: 2 }),
    ];
    svc.fetchUserActivityByLedgerRange.mockResolvedValue({ events, hasMore: true });

    const { res, json } = makeRes();
    await controller.getUserActivity(makeReq({ limit: '2' }, { userAddress }) as Request, res as Response);

    const body = json.mock.calls[0][0];
    expect(body.pagination.hasNextPage).toBe(true);
    expect(body.data).toHaveLength(2);
    expect(decodeCursor(body.pagination.nextCursor)).toEqual({ ledgerSequence: 300, eventIndex: 2 });
  });
});

// ---------------------------------------------------------------------------
// Standalone route handlers — supertest integration tests
// ---------------------------------------------------------------------------

// Capture the module-level StellarService singleton once, before any
// clearAllMocks() call wipes mock.instances. The first instance created is
// the one inside lending.controller.ts (created at module load via `import app`).
beforeAll(() => {
  // mock.results[0].value gives the actual object returned by the factory
  // (mock.instances[0] is the 'this' object, which is different from the factory return value)
  _appSvc = (StellarService as jest.Mock).mock.results[0].value as unknown as MockSvc;
  if (!_appSvc) {
    throw new Error('StellarService mock result not found. The module-level singleton in lending.controller.ts may not be using the mocked StellarService.');
  }
});

describe('POST /api/lending/deposit', () => {
  beforeEach(() => jest.clearAllMocks());

  it('returns 200 on a successful deposit', async () => {
    appSvc().buildDepositTransaction.mockResolvedValue({ xdr: 'tx_xdr', networkPassphrase: 'Test SDF Network ; September 2015' });
    appSvc().submitTransaction.mockResolvedValue({ success: true, transactionHash: 'hash1', status: 'success' });
    appSvc().monitorTransaction.mockResolvedValue({ success: true, transactionHash: 'hash1', status: 'success', ledger: 1000 });

    const res = await authPost('/api/lending/deposit').send({
      userAddress: VALID_ADDRESS,
      amount: '1000000',
    });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ xdr: 'tx_xdr', networkPassphrase: 'Test SDF Network ; September 2015' });
  });



  it('returns 400 when amount is missing', async () => {
    const res = await authPost('/api/lending/deposit').send({
      userAddress: VALID_ADDRESS,
    });
    expect(res.status).toBe(400);
  });

  it('returns 400 when amount is zero', async () => {
    const res = await authPost('/api/lending/deposit').send({
      userAddress: VALID_ADDRESS,
      amount: '0',
    });
    expect(res.status).toBe(400);
  });

  it('returns 400 when amount is negative', async () => {
    const res = await authPost('/api/lending/deposit').send({
      userAddress: VALID_ADDRESS,
      amount: '-1',
    });
    expect(res.status).toBe(400);
  });

  it('returns 400 when amount is not an integer string', async () => {
    const res = await authPost('/api/lending/deposit').send({
      userAddress: VALID_ADDRESS,
      amount: '1.5',
    });
    expect(res.status).toBe(400);
  });

  it('returns 400 when userAddress is invalid', async () => {
    const res = await authPost('/api/lending/deposit').send({
      userAddress: 'not-an-address',
      amount: '1000000',
    });
    expect(res.status).toBe(400);
  });


  it('returns 500 when buildDepositTransaction throws', async () => {
    appSvc().buildDepositTransaction.mockRejectedValue(new Error('Soroban RPC unavailable'));

    const res = await authPost('/api/lending/deposit').send({
      userAddress: VALID_ADDRESS,
      amount: '1000000',
    });
    expect(res.status).toBe(500);
  });


  it('accepts the i128 max value as amount', async () => {
    const i128Max = ((1n << 127n) - 1n).toString();
    appSvc().buildDepositTransaction.mockResolvedValue({ xdr: 'tx_xdr', networkPassphrase: 'Test SDF Network ; September 2015' });
    appSvc().submitTransaction.mockResolvedValue({ success: true, transactionHash: 'h', status: 'success' });
    appSvc().monitorTransaction.mockResolvedValue({ success: true, transactionHash: 'h', status: 'success', ledger: 1 });

    const res = await authPost('/api/lending/deposit').send({
      userAddress: VALID_ADDRESS,
      amount: i128Max,
    });
    expect(res.status).toBe(200);
  });

  it('rejects an amount exceeding i128 max', async () => {
    const tooBig = (1n << 127n).toString();
    const res = await authPost('/api/lending/deposit').send({
      userAddress: VALID_ADDRESS,
      amount: tooBig,
    });
    expect(res.status).toBe(400);
  });
});

describe('POST /api/lending/borrow', () => {
  beforeEach(() => jest.clearAllMocks());

  it('returns 200 on a successful borrow', async () => {
    appSvc().buildBorrowTransaction.mockResolvedValue({ xdr: 'tx_xdr', networkPassphrase: 'Test SDF Network ; September 2015' });
    appSvc().submitTransaction.mockResolvedValue({ success: true, transactionHash: 'h2', status: 'success' });
    appSvc().monitorTransaction.mockResolvedValue({ success: true, transactionHash: 'h2', status: 'success', ledger: 1001 });

    const res = await authPost('/api/lending/borrow').send({
      userAddress: VALID_ADDRESS,
      amount: '500000',
    });
    expect(res.status).toBe(200);
    expect(res.body.xdr).toBe('tx_xdr');
  });


  it('returns 400 for missing required fields', async () => {
    const res = await authPost('/api/lending/borrow').send({ userAddress: VALID_ADDRESS });
    expect(res.status).toBe(400);
  });

  it('returns 500 when service throws during borrow', async () => {
    appSvc().buildBorrowTransaction.mockRejectedValue(new Error('contract call failed'));

    const res = await authPost('/api/lending/borrow').send({
      userAddress: VALID_ADDRESS,
      amount: '500000',
    });
    expect(res.status).toBe(500);
  });
});

describe('POST /api/lending/repay', () => {
  beforeEach(() => jest.clearAllMocks());

  it('returns 200 on a successful repayment', async () => {
    appSvc().buildRepayTransaction.mockResolvedValue({ xdr: 'tx_xdr', networkPassphrase: 'Test SDF Network ; September 2015' });
    appSvc().submitTransaction.mockResolvedValue({ success: true, transactionHash: 'h3', status: 'success' });
    appSvc().monitorTransaction.mockResolvedValue({ success: true, transactionHash: 'h3', status: 'success', ledger: 1002 });

    const res = await authPost('/api/lending/repay').send({
      userAddress: VALID_ADDRESS,
      amount: '250000',
    });
    expect(res.status).toBe(200);
    expect(res.body.xdr).toBe('tx_xdr');
  });

  it('returns 400 for zero repayment amount', async () => {
    const res = await authPost('/api/lending/repay').send({
      userAddress: VALID_ADDRESS,
      amount: '0',
    });
    expect(res.status).toBe(400);
  });

});

describe('POST /api/lending/withdraw', () => {
  beforeEach(() => jest.clearAllMocks());

  it('returns 200 on a successful withdrawal', async () => {
    appSvc().buildWithdrawTransaction.mockResolvedValue({ xdr: 'tx_xdr', networkPassphrase: 'Test SDF Network ; September 2015' });
    appSvc().submitTransaction.mockResolvedValue({ success: true, transactionHash: 'h4', status: 'success' });
    appSvc().monitorTransaction.mockResolvedValue({ success: true, transactionHash: 'h4', status: 'success', ledger: 1003 });

    const res = await authPost('/api/lending/withdraw').send({
      userAddress: VALID_ADDRESS,
      amount: '100000',
    });
    expect(res.status).toBe(200);
  });


  it('returns 500 when service throws during withdraw', async () => {
    appSvc().buildWithdrawTransaction.mockRejectedValue(new Error('unexpected'));

    const res = await authPost('/api/lending/withdraw').send({
      userAddress: VALID_ADDRESS,
      amount: '100000',
    });
    expect(res.status).toBe(500);
  });
});

describe('POST /api/lending/submit', () => {
  beforeEach(() => jest.clearAllMocks());

  it('returns 200 when signed XDR matches JWT address and submits cleanly', async () => {
    appSvc().submitSignedTransaction.mockResolvedValue({
      success: true,
      transactionHash: 'hash_submit_1',
      status: 'pending',
    });
    appSvc().waitForTransaction.mockResolvedValue({
      success: true,
      transactionHash: 'hash_submit_1',
      status: 'success',
      ledger: 2000,
      returnValue: 42n,
    });

    const res = await authPost('/api/lending/submit').send({ xdr: 'signed_tx_xdr' });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.transactionHash).toBe('hash_submit_1');
    expect(res.body.returnValue).toBe('42');
    expect(appSvc().submitSignedTransaction).toHaveBeenCalledWith('signed_tx_xdr', VALID_ADDRESS);
    expect(appSvc().waitForTransaction).toHaveBeenCalledWith('hash_submit_1');
    expect(appSvc().monitorTransaction).not.toHaveBeenCalled();
  });

  it('returns 401 when Authorization token is missing', async () => {
    const res = await request(app).post('/api/lending/submit').send({ xdr: 'signed_tx_xdr' });
    expect(res.status).toBe(401);
    expect(appSvc().submitSignedTransaction).not.toHaveBeenCalled();
  });

  it('returns 403 when tx source account differs from JWT token address', async () => {
    appSvc().submitSignedTransaction.mockRejectedValue(
      new ForbiddenError('Transaction source account does not match authenticated user address')
    );

    const res = await authPost('/api/lending/submit').send({ xdr: 'signed_tx_other_source' });
    expect(res.status).toBe(403);
  });

  it('returns 400 when xdr is missing', async () => {
    const res = await authPost('/api/lending/submit').send({});
    expect(res.status).toBe(400);
    expect(appSvc().submitSignedTransaction).not.toHaveBeenCalled();
  });

  it('returns 400 when transaction submission fails on-chain', async () => {
    appSvc().submitSignedTransaction.mockResolvedValue({
      success: false,
      status: 'failed',
      error: 'txBadSeq',
    });

    const res = await authPost('/api/lending/submit').send({ xdr: 'signed_tx_xdr' });
    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
    expect(res.body.error).toBe('txBadSeq');
    expect(appSvc().waitForTransaction).not.toHaveBeenCalled();
  });

  it('returns pending result with 200 when polling times out', async () => {
    appSvc().submitSignedTransaction.mockResolvedValue({
      success: true,
      transactionHash: 'hash_pending',
      status: 'pending',
    });
    appSvc().waitForTransaction.mockResolvedValue({
      success: false,
      transactionHash: 'hash_pending',
      status: 'pending',
      message: 'Transaction confirmation timeout',
    });

    const res = await authPost('/api/lending/submit').send({ xdr: 'signed_tx_xdr' });
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('pending');
    expect(res.body.transactionHash).toBe('hash_pending');
  });
});

// ---------------------------------------------------------------------------
// Health endpoints
// ---------------------------------------------------------------------------

describe('GET /api/health', () => {
  beforeEach(() => jest.clearAllMocks());

  it('returns 200 when all services are up', async () => {
    appSvc().healthCheck.mockResolvedValue({ horizon: true, sorobanRpc: true });

    const res = await request(app).get('/api/health');

    expect(res.status).toBe(200);
    expect(res.body.status).toBe('healthy');
    expect(res.body.services.horizon).toBe(true);
    expect(res.body.services.sorobanRpc).toBe(true);
  });

  it('returns 503 when a service is down', async () => {
    appSvc().healthCheck.mockResolvedValue({ horizon: true, sorobanRpc: false });

    const res = await request(app).get('/api/health');

    expect(res.status).toBe(503);
    expect(res.body.status).toBe('unhealthy');
  });

  it('normalizes a health handler failure into a deterministic 503', async () => {
    appSvc().healthCheck.mockRejectedValue(new Error('Horizon unreachable'));

    const res = await request(app).get('/api/health');

    expect(res.status).toBe(503);
    expect(res.body.code).toBe('health_unavailable');
    expect(res.text).not.toContain('Horizon unreachable');
  });

  it('returns 405 for non-GET methods on health endpoints', async () => {
    const res = await request(app).post('/api/health');

    expect(res.status).toBe(405);
    expect(res.headers.allow).toBe('GET, HEAD');
  });

  it('returns 404 for unknown health subpaths', async () => {
    const res = await request(app).get('/api/health/nope');

    expect(res.status).toBe(404);
    expect(res.body.code).toBe('health_route_not_found');
  });
});

describe('GET /api/lending/activity (route wiring)', () => {
  beforeEach(() => jest.clearAllMocks());

  it('returns 200 with pagination metadata through the mounted route', async () => {
    appSvc().fetchActivityByLedgerRange.mockResolvedValue({ events: [mockEvent()] });

    const res = await request(app).get('/api/lending/activity');

    expect(res.status).toBe(200);
    expect(res.body.pagination.hasNextPage).toBe(false);
    expect(appSvc().fetchActivityByLedgerRange).toHaveBeenCalledWith({
      startLedger: null,
      startEventIndex: null,
      limit: DEFAULT_PAGE_SIZE + 1,
    });
  });

  it('returns 400 for an invalid cursor', async () => {
    const res = await request(app).get('/api/lending/activity').query({ cursor: 'nope' });
    expect(res.status).toBe(400);
  });
});

// ---------------------------------------------------------------------------
// Store-backed activity reads, hook ingestion and position reads
// ---------------------------------------------------------------------------

type MockStore = {
  query: jest.Mock;
  coversLedger: jest.Mock;
  ingest: jest.Mock;
};

function makeStore(): MockStore {
  return {
    query: jest.fn().mockResolvedValue({ events: [] }).mockReturnValue({ events: [] }),
    coversLedger: jest.fn().mockReturnValue(false),
    ingest: jest.fn().mockReturnValue({ stored: 0, duplicates: 0 }),
  };
}

describe('LendingController store-first activity reads', () => {
  const userAddress = VALID_USER_ADDRESS;
  let svc: MockSvc;
  let store: MockStore;
  let controller: LendingController;

  beforeEach(() => {
    jest.clearAllMocks();
    new StellarService('', '');
    svc = (StellarService as jest.Mock).mock.results[0].value as unknown as MockSvc;
    svc.fetchActivityByLedgerRange.mockResolvedValue({ events: [], hasMore: false });
    svc.fetchUserActivityByLedgerRange.mockResolvedValue({ events: [], hasMore: false });
    store = makeStore();
    controller = new LendingController(svc as unknown as StellarService, store as never);
  });

  it('serves a full page entirely from the store', async () => {
    const events = Array.from({ length: 3 }, (_, i) =>
      mockEvent({ id: `evt-${i}`, ledgerSequence: 100, eventIndex: i })
    );
    store.query.mockReturnValue({ events: [...events, mockEvent({ id: 'lookahead' })] });

    const { res, status, json } = makeRes();
    await controller.getActivity(makeReq({ limit: '3' }) as Request, res as Response);

    expect(status).toHaveBeenCalledWith(200);
    const body = json.mock.calls[0][0];
    expect(body.data).toHaveLength(3);
    expect(body.pagination.hasNextPage).toBe(true);
    expect(svc.fetchActivityByLedgerRange).not.toHaveBeenCalled();
  });

  it('tops up a partial store page from the RPC', async () => {
    const stored = [mockEvent({ id: 'stored', ledgerSequence: 90, eventIndex: 0 })];
    store.query.mockReturnValue({ events: stored });
    store.coversLedger.mockReturnValue(true);
    svc.fetchActivityByLedgerRange.mockResolvedValue({
      events: [mockEvent({ id: 'rpc', ledgerSequence: 95, eventIndex: 0 })],
      hasMore: false,
    });

    const { res, json } = makeRes();
    await controller.getActivity(makeReq() as Request, res as Response);

    const body = json.mock.calls[0][0];
    expect(body.data.map((event: { id: string }) => event.id)).toEqual(['stored', 'rpc']);
    expect(svc.fetchActivityByLedgerRange).toHaveBeenCalledWith(
      expect.objectContaining({ startLedger: 90, startEventIndex: 1 })
    );
  });

  it('falls back to the RPC when the store does not cover the cursor', async () => {
    const cursor = encodeCursor({ ledgerSequence: 500, eventIndex: 3 });
    store.query.mockReturnValue({ events: [] });
    store.coversLedger.mockReturnValue(false);
    svc.fetchActivityByLedgerRange.mockResolvedValue({
      events: [mockEvent({ id: 'rpc-only', ledgerSequence: 501, eventIndex: 0 })],
      hasMore: false,
    });

    const { res, json } = makeRes();
    await controller.getActivity(makeReq({ cursor }) as Request, res as Response);

    const body = json.mock.calls[0][0];
    expect(body.data.map((event: { id: string }) => event.id)).toEqual(['rpc-only']);
    expect(svc.fetchActivityByLedgerRange).toHaveBeenCalledWith(
      expect.objectContaining({ startLedger: 500, startEventIndex: 3 })
    );
  });

  it('serves a user-scoped page from the store', async () => {
    store.query.mockReturnValue({
      events: Array.from({ length: 21 }, (_, i) =>
        mockEvent({ id: `mine-${i}`, user: userAddress, ledgerSequence: 100 + i })
      ),
    });

    const { res, json } = makeRes();
    await controller.getUserActivity(
      makeReq({}, { userAddress }) as Request,
      res as Response
    );

    const body = json.mock.calls[0][0];
    expect(body.data).toHaveLength(DEFAULT_PAGE_SIZE);
    expect(body.data.every((event: { user: string }) => event.user === userAddress)).toBe(true);
    expect(store.query).toHaveBeenCalledWith(
      expect.objectContaining({ userAddress })
    );
    expect(svc.fetchUserActivityByLedgerRange).not.toHaveBeenCalled();
  });

  it('falls back to the RPC for a user cursor the store does not cover', async () => {
    const cursor = encodeCursor({ ledgerSequence: 700, eventIndex: 0 });
    store.query.mockReturnValue({ events: [] });
    store.coversLedger.mockReturnValue(false);
    svc.fetchUserActivityByLedgerRange.mockResolvedValue({
      events: [mockEvent({ id: 'user-rpc', user: userAddress })],
      hasMore: false,
    });

    const { res, json } = makeRes();
    await controller.getUserActivity(
      makeReq({ cursor }, { userAddress }) as Request,
      res as Response
    );

    expect(json.mock.calls[0][0].data).toHaveLength(1);
    expect(svc.fetchUserActivityByLedgerRange).toHaveBeenCalledWith(
      expect.objectContaining({ userAddress })
    );
  });

  it('returns 500 when the store query throws', async () => {
    store.query.mockImplementation(() => {
      throw new Error('store corrupted');
    });

    const { res, status, json } = makeRes();
    await controller.getActivity(makeReq() as Request, res as Response);

    expect(status).toHaveBeenCalledWith(500);
    expect(JSON.stringify(json.mock.calls[0][0])).not.toContain('store corrupted');
  });
});

describe('processHook ingestion guards', () => {
  const rawHookBody = (body: unknown) => JSON.stringify(body);

  const hookRequest = (body: unknown, rawBody?: string) =>
    ({ body, rawBody: rawBody ?? rawHookBody(body) } as unknown as Request);

  const validHookEvent = {
    id: 'evt-1',
    type: 'deposit',
    user: VALID_USER_ADDRESS,
    amount: '1000',
    asset: VALID_ASSET_ADDRESS,
    ledgerSequence: 100,
    eventIndex: 0,
    timestamp: '2026-01-01T00:00:00Z',
    txHash: 'tx-1',
    topic: ['deposit'],
    value: 'scval',
  };

  it('ingests a validated hook batch and reports stored and duplicate counts', async () => {
    const { InMemoryActivityStore } = jest.requireActual(
      '../services/activityStore'
    ) as { InMemoryActivityStore: new () => { ingest: jest.Mock } };
    const ingestSpy = jest
      .spyOn(InMemoryActivityStore.prototype as unknown as { ingest: () => unknown }, 'ingest')
      .mockReturnValue({ stored: 1, duplicates: 1 });

    const { res, status, json } = makeRes();
    await (require('../controllers/lending.controller') as {
      processHook: (req: Request, res: Response) => Promise<void>;
    }).processHook(hookRequest([validHookEvent]), res as Response);

    expect(status).toHaveBeenCalledWith(200);
    expect(json).toHaveBeenCalledWith({ success: true, stored: 1, duplicates: 1 });
    expect(ingestSpy).toHaveBeenCalledWith([expect.objectContaining({ id: 'evt-1' })]);
    ingestSpy.mockRestore();
  });

  it('rejects an oversized hook payload before touching the store', async () => {
    const { res, status, json } = makeRes();
    await (require('../controllers/lending.controller') as {
      processHook: (req: Request, res: Response) => Promise<void>;
    }).processHook(
      hookRequest([validHookEvent], 'x'.repeat(600 * 1024)),
      res as Response
    );

    expect(status).toHaveBeenCalledWith(400);
    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({ code: 'PAYLOAD_TOO_LARGE' })
    );
  });

  it('rejects a structurally invalid hook payload', async () => {
    const { res, status, json } = makeRes();
    await (require('../controllers/lending.controller') as {
      processHook: (req: Request, res: Response) => Promise<void>;
    }).processHook(hookRequest([{ id: 'broken' }]), res as Response);

    expect(status).toHaveBeenCalledWith(400);
    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({ code: 'INVALID_PAYLOAD' })
    );
  });
});

describe('GET /api/lending/position/:address', () => {
  beforeEach(() => jest.clearAllMocks());

  it('relays the simulated position for a valid address', async () => {
    appSvc().getPosition.mockResolvedValue({
      userAddress: VALID_USER_ADDRESS,
      collateral: '10',
      debt: '4',
      debtWithInterest: '5',
      healthFactor: '2',
      priceStale: false,
    });

    const res = await request(app).get(`/api/lending/position/${VALID_USER_ADDRESS}`);

    expect(res.status).toBe(200);
    expect(res.body).toEqual(
      expect.objectContaining({ userAddress: VALID_USER_ADDRESS, collateral: '10' })
    );
    expect(appSvc().getPosition).toHaveBeenCalledWith(VALID_USER_ADDRESS);
  });

  it('rejects a malformed address before invoking the service', async () => {
    const res = await request(app).get('/api/lending/position/not-an-address');

    expect(res.status).toBe(400);
    expect(appSvc().getPosition).not.toHaveBeenCalled();
  });
});

describe('prepare envelopes through the mounted routes', () => {
  beforeEach(() => jest.clearAllMocks());

  it('returns the prepared unsigned XDR for each lending operation', async () => {
    appSvc().buildBorrowTransaction.mockResolvedValue(preparedTransaction);
    appSvc().buildRepayTransaction.mockResolvedValue(preparedTransaction);
    appSvc().buildWithdrawTransaction.mockResolvedValue(preparedTransaction);

    for (const operation of ['borrow', 'repay', 'withdraw'] as const) {
      const res = await authPost(`/api/lending/${operation}`).send(
        lendingRequestBody('250000')
      );
      expect(res.status).toBe(200);
      expect(res.body).toEqual(preparedTransaction);
    }

    expect(appSvc().buildBorrowTransaction).toHaveBeenCalledWith(
      VALID_USER_ADDRESS,
      VALID_ASSET_ADDRESS,
      '250000'
    );
    expect(appSvc().submitSignedTransaction).not.toHaveBeenCalled();
    expect(appSvc().waitForTransaction).not.toHaveBeenCalled();
  });
});


// ---------------------------------------------------------------------------
// Remaining pagination and submit/health response branches
// ---------------------------------------------------------------------------

describe('pagination boundary branches', () => {
  const userAddress = VALID_USER_ADDRESS;

  function freshController(store: MockStore, svc: MockSvc) {
    return new LendingController(svc as unknown as StellarService, store as never);
  }

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('reports a next cursor when the RPC fallback page overflows', async () => {
    new StellarService('', '');
    const svc = (StellarService as jest.Mock).mock.results[0].value as unknown as MockSvc;
    svc.fetchActivityByLedgerRange.mockResolvedValue({
      events: Array.from({ length: 21 }, (_, i) =>
        mockEvent({ id: `rpc-${i}`, ledgerSequence: 600 + i })
      ),
      hasMore: true,
    });

    const store = makeStore();
    store.query.mockReturnValue({ events: [] });
    store.coversLedger.mockReturnValue(false);
    const cursor = encodeCursor({ ledgerSequence: 600, eventIndex: 0 });

    const { res, json } = makeRes();
    await freshController(store, svc).getActivity(
      makeReq({ cursor, limit: '20' }) as Request,
      res as Response
    );

    const body = json.mock.calls[0][0];
    expect(body.data).toHaveLength(20);
    expect(body.pagination.hasNextPage).toBe(true);
    expect(body.pagination.nextCursor).toBeTruthy();
  });

  it('tops up a user page from the RPC when the store page is empty', async () => {
    new StellarService('', '');
    const svc = (StellarService as jest.Mock).mock.results[0].value as unknown as MockSvc;
    svc.fetchUserActivityByLedgerRange.mockResolvedValue({
      events: [mockEvent({ id: 'user-rpc', user: userAddress, ledgerSequence: 700 })],
      hasMore: false,
    });

    const store = makeStore();
    store.query.mockReturnValue({ events: [] });
    store.coversLedger.mockReturnValue(true);

    const { res, json } = makeRes();
    await freshController(store, svc).getUserActivity(
      makeReq({}, { userAddress }) as Request,
      res as Response
    );

    const body = json.mock.calls[0][0];
    expect(body.data.map((event: { id: string }) => event.id)).toEqual(['user-rpc']);
    expect(svc.fetchUserActivityByLedgerRange).toHaveBeenCalledWith(
      expect.objectContaining({ startLedger: null, startEventIndex: null })
    );
  });

  it('slices a user RPC fallback page that overflows', async () => {
    new StellarService('', '');
    const svc = (StellarService as jest.Mock).mock.results[0].value as unknown as MockSvc;
    svc.fetchUserActivityByLedgerRange.mockResolvedValue({
      events: Array.from({ length: 21 }, (_, i) =>
        mockEvent({ id: `u-${i}`, user: userAddress, ledgerSequence: 800 + i })
      ),
      hasMore: true,
    });

    const store = makeStore();
    store.query.mockReturnValue({ events: [] });
    store.coversLedger.mockReturnValue(false);
    const cursor = encodeCursor({ ledgerSequence: 800, eventIndex: 0 });

    const { res, json } = makeRes();
    await freshController(store, svc).getUserActivity(
      makeReq({ cursor, limit: '20' }, { userAddress }) as Request,
      res as Response
    );

    const body = json.mock.calls[0][0];
    expect(body.data).toHaveLength(20);
    expect(body.pagination.hasNextPage).toBe(true);
  });
});

describe('user top-up overflow branch', () => {
  it('slices a user page that overflows after the RPC top-up', async () => {
    jest.clearAllMocks();
    new StellarService('', '');
    const svc = (StellarService as jest.Mock).mock.results[0].value as unknown as MockSvc;
    svc.fetchUserActivityByLedgerRange.mockResolvedValue({
      events: Array.from({ length: 21 }, (_, i) =>
        mockEvent({ id: `t-${i}`, ledgerSequence: 900 + i })
      ),
      hasMore: true,
    });

    const store = makeStore();
    store.query.mockReturnValue({
      events: [mockEvent({ id: 'stored-one', ledgerSequence: 899 })],
    });
    store.coversLedger.mockReturnValue(true);

    const controller = new LendingController(
      svc as unknown as StellarService,
      store as never
    );
    const { res, json } = makeRes();
    await controller.getUserActivity(
      makeReq({ limit: '20' }, { userAddress: VALID_USER_ADDRESS }) as Request,
      res as Response
    );

    const body = json.mock.calls[0][0];
    expect(body.data).toHaveLength(20);
    expect(body.pagination.hasNextPage).toBe(true);
    expect(body.pagination.nextCursor).toBeTruthy();
  });
});

describe('submit and deep-health response branches', () => {
  beforeEach(() => jest.clearAllMocks());

  it('reports the generic submission failure when the service omits an error', async () => {
    appSvc().submitSignedTransaction.mockResolvedValue({
      success: false,
      status: 'failed',
    });

    const res = await authPost('/api/lending/submit').send({ xdr: 'signed_tx_xdr' });

    expect(res.status).toBe(400);
    expect(res.body).toEqual({
      success: false,
      error: 'Transaction submission failed',
    });
  });

  it('reports an unhealthy deep probe when the RPC itself is down', async () => {
    appSvc().pingContract.mockResolvedValue({ rpc: false, contract: false, ledger: null });

    const res = await request(app).get('/api/health/healthz');

    expect(res.status).toBe(503);
    expect(res.body).toEqual(expect.objectContaining({ rpc: false, contract: false }));
  });
});

// ---------------------------------------------------------------------------
// Cursor helper edge cases
// ---------------------------------------------------------------------------

describe('cursor helpers', () => {
  it('rejects cursors whose encoded values are out of range', () => {
    const encodePlain = (plain: string) =>
      Buffer.from(plain, 'utf-8').toString('base64url');

    expect(() => decodeCursor(encodePlain('4294967296:0'))).toThrow(/Ledger sequence out of range/);
    expect(() => decodeCursor(encodePlain('0:1000001'))).toThrow(/Event index out of range/);
    expect(() => decodeCursor(encodePlain('99999999999999999999:0'))).toThrow(
      CursorError
    );
  });

  it('encodes a missing cursor object deterministically', () => {
    expect(() => encodeCursor(undefined as unknown as Cursor)).toThrow(CursorError);
  });

  it('supports the legacy next-cursor helper', () => {
    expect(getNextCursor([])).toBeUndefined();
    expect(decodeCursor(getNextCursor([{ ledgerSequence: 7, eventIndex: 3 }])!)).toEqual({
      ledgerSequence: 7,
      eventIndex: 3,
    });
  });

  it('orders cursors across ledger and event boundaries', () => {
    const low = encodeCursor({ ledgerSequence: 1, eventIndex: 0 });
    const sameLedger = encodeCursor({ ledgerSequence: 1, eventIndex: 2 });
    const high = encodeCursor({ ledgerSequence: 2, eventIndex: 0 });

    expect(compareCursors(low, low)).toBe(0);
    expect(compareCursors(low, sameLedger)).toBeLessThan(0);
    expect(compareCursors(sameLedger, high)).toBeLessThan(0);
    expect(compareCursors(high, low)).toBeGreaterThan(0);
  });

  it('coerces unusual page-size inputs safely', () => {
    expect(sanitizePageSize(true)).toBe(1);
    expect(sanitizePageSize({} as unknown as string)).toBe(DEFAULT_PAGE_SIZE);
    expect(sanitizePageSize('1')).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// Controller-level submit guard and user-scoped full store page
// ---------------------------------------------------------------------------

describe('submit handler guard', () => {
  it('defers to the error handler when the token carries no address', async () => {
    const controllerModule = require('../controllers/lending.controller') as {
      submit: (req: unknown, res: unknown, next: jest.Mock) => Promise<void>;
    };
    const next = jest.fn();

    await controllerModule.submit({ body: { xdr: 'signed' } }, makeRes().res, next);

    expect(next).toHaveBeenCalledTimes(1);
    expect(next.mock.calls[0][0]).toBeInstanceOf(UnauthorizedError);
  });
});

describe('user-scoped full store page', () => {
  it('serves a full user page without consulting the RPC', async () => {
    jest.clearAllMocks();
    new StellarService('', '');
    const svc = (StellarService as jest.Mock).mock.results[0].value as unknown as MockSvc;
    svc.fetchUserActivityByLedgerRange.mockResolvedValue({ events: [], hasMore: false });

    const store = makeStore();
    store.query.mockReturnValue({
      events: Array.from({ length: 21 }, (_, i) =>
        mockEvent({ id: `u-${i}`, ledgerSequence: 300 + i })
      ),
    });
    const controller = new LendingController(svc as unknown as StellarService, store as never);

    const { res, json } = makeRes();
    await controller.getUserActivity(
      makeReq({}, { userAddress: VALID_USER_ADDRESS }) as Request,
      res as Response
    );

    const body = json.mock.calls[0][0];
    expect(body.data).toHaveLength(DEFAULT_PAGE_SIZE);
    expect(body.pagination.hasNextPage).toBe(true);
    expect(svc.fetchUserActivityByLedgerRange).not.toHaveBeenCalled();
  });
});

describe('user activity cursor and repay failure branches', () => {
  it('maps a user-scoped cursor decoding failure to a 400', async () => {
    jest.clearAllMocks();
    new StellarService('', '');
    const svc = (StellarService as jest.Mock).mock.results[0].value as unknown as MockSvc;
    svc.fetchUserActivityByLedgerRange.mockRejectedValue(new CursorError('cursor expired'));

    const controller = new LendingController(
      svc as unknown as StellarService,
      makeStore() as never
    );
    const { res, status, json } = makeRes();

    await controller.getUserActivity(
      makeReq({}, { userAddress: VALID_USER_ADDRESS }) as Request,
      res as Response
    );

    expect(status).toHaveBeenCalledWith(400);
    expect(json).toHaveBeenCalledWith(expect.objectContaining({ code: 'INVALID_CURSOR' }));
  });

  it('surfaces a repay preparation failure through the error handler', async () => {
    jest.clearAllMocks();
    appSvc().buildRepayTransaction.mockRejectedValue(new Error('repay rpc down'));

    const res = await authPost('/api/lending/repay').send(lendingRequestBody());

    expect(res.status).toBe(500);
    expect(res.body.success).toBe(false);
    expect(res.text).not.toContain('repay rpc down');
  });
});
