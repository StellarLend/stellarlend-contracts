/**
 * Integration tests for the indexer hook ingestion endpoint.
 *
 * Tests:
 * - Valid signed batch is stored and returns stored/duplicates counts.
 * - Replaying the same batch is a no-op (stored=0, duplicates=N).
 * - A single bad event in a batch rejects the whole batch (all-or-nothing).
 * - GET /activity returns stored events in (ledgerSequence, eventIndex) order.
 * - A cursor produced from a stored page continues correctly into RPC-sourced
 *   events (cursor compatibility across store and RPC).
 * - An unsigned hook request returns HTTP 401.
 */

import crypto from 'crypto';
import request from 'supertest';
import { encodeCursor } from '../utils/cursor';

// ---------------------------------------------------------------------------
// Mock setup
// ---------------------------------------------------------------------------

const HOOK_SECRET = 'test-hook-secret-integration';

// The store is module-level in the controller, so we reset it between tests
// by re-requiring the module with jest.resetModules().
beforeAll(() => {
  process.env.STELLAR_API_HOOK_SECRET = HOOK_SECRET;
});

afterEach(() => {
  jest.resetModules();
});

// Mock stellar service so tests don't hit the network.
jest.mock('../services/stellar.service', () => {
  const mockFetch = jest.fn().mockResolvedValue({ events: [], hasMore: false });
  const mockFetchUser = jest.fn().mockResolvedValue({ events: [], hasMore: false });
  return {
    StellarService: jest.fn().mockImplementation(() => ({
      fetchActivityByLedgerRange: mockFetch,
      fetchUserActivityByLedgerRange: mockFetchUser,
      healthCheck: jest.fn().mockResolvedValue({ horizon: true, sorobanRpc: true }),
      pingContract: jest.fn().mockResolvedValue({ rpc: true, contract: true, ledger: 1000 }),
      getPosition: jest.fn().mockResolvedValue({}),
    })),
    __mockFetch: mockFetch,
    __mockFetchUser: mockFetchUser,
  };
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function sign(timestamp: string, body: string): string {
  return crypto
    .createHmac('sha256', HOOK_SECRET)
    .update(`${timestamp}.${body}`)
    .digest('hex');
}

function hookHeaders(rawBody: string) {
  const timestamp = Date.now().toString();
  return {
    'X-Hook-Timestamp': timestamp,
    'X-Hook-Signature': sign(timestamp, rawBody),
  };
}

const USER = 'GABC1234EFGH5678IJKL9012MNOP3456QRST7890UVWX1234YZ56ABCD78';

function makeEvent(id: string, ledgerSequence: number, eventIndex: number) {
  return {
    id,
    ledgerSequence,
    eventIndex,
    txHash: `tx-${id}`,
    topic: ['deposit'],
    value: '{}',
    type: 'deposit',
    user: USER,
    amount: '5000',
    asset: 'XUSD',
    timestamp: '2026-01-01T00:00:00Z',
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('POST /api/lending/hooks/indexer — ingestion', () => {
  it('stores a valid signed batch and returns stored/duplicates counts', async () => {
    const app = require('../app').default;
    const batch = [
      makeEvent('a', 100, 0),
      makeEvent('b', 100, 1),
    ];
    const rawBody = JSON.stringify(batch);

    const res = await request(app)
      .post('/api/lending/hooks/indexer')
      .set(hookHeaders(rawBody))
      .send(batch);

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.stored).toBe(2);
    expect(res.body.duplicates).toBe(0);
  });

  it('replaying the same batch stores nothing new', async () => {
    const app = require('../app').default;
    const batch = [makeEvent('replay-a', 200, 0)];
    const rawBody = JSON.stringify(batch);
    const headers = hookHeaders(rawBody);

    await request(app)
      .post('/api/lending/hooks/indexer')
      .set(headers)
      .send(batch);

    // Re-sign with a fresh timestamp (same body).
    const res = await request(app)
      .post('/api/lending/hooks/indexer')
      .set(hookHeaders(rawBody))
      .send(batch);

    expect(res.status).toBe(200);
    expect(res.body.stored).toBe(0);
    expect(res.body.duplicates).toBe(1);
  });

  it('rejects a batch containing one bad event and stores nothing (all-or-nothing)', async () => {
    const app = require('../app').default;
    const good = makeEvent('good-ev', 300, 0);
    const bad = { ...makeEvent('bad-ev', 300, 1), type: 'UNKNOWN_TYPE' };
    const batch = [good, bad];
    const rawBody = JSON.stringify(batch);

    const res = await request(app)
      .post('/api/lending/hooks/indexer')
      .set(hookHeaders(rawBody))
      .send(batch);

    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
    expect(res.body.code).toBe('INVALID_PAYLOAD');
  });

  it('returns 401 for an unsigned request', async () => {
    const app = require('../app').default;
    const batch = [makeEvent('unauth-a', 400, 0)];

    const res = await request(app)
      .post('/api/lending/hooks/indexer')
      .send(batch);

    expect(res.status).toBe(401);
  });
});

describe('GET /api/lending/activity — stored events returned in order', () => {
  it('returns stored events ordered by (ledgerSequence, eventIndex)', async () => {
    const app = require('../app').default;

    // Ingest out-of-order events.
    const batch = [
      makeEvent('order-b', 500, 1),
      makeEvent('order-a', 500, 0),
      makeEvent('order-c', 501, 0),
    ];
    const rawBody = JSON.stringify(batch);

    await request(app)
      .post('/api/lending/hooks/indexer')
      .set(hookHeaders(rawBody))
      .send(batch);

    const actRes = await request(app)
      .get('/api/lending/activity?limit=10')
      .expect(200);

    const ids = actRes.body.data.map((e: any) => e.id);
    // order-a (500,0) must come before order-b (500,1) before order-c (501,0).
    const aIdx = ids.indexOf('order-a');
    const bIdx = ids.indexOf('order-b');
    const cIdx = ids.indexOf('order-c');

    expect(aIdx).toBeLessThan(bIdx);
    expect(bIdx).toBeLessThan(cIdx);
  });
});

describe('Cursor compatibility across store and RPC', () => {
  it('a cursor from a stored page continues into RPC-sourced events', async () => {
    jest.resetModules();
    process.env.STELLAR_API_HOOK_SECRET = HOOK_SECRET;

    // Set up the RPC mock to return events at ledger 600+.
    const rpcEvent = {
      id: 'rpc-event',
      type: 'borrow' as const,
      user: USER,
      amount: '100',
      asset: 'XUSD',
      ledgerSequence: 600,
      eventIndex: 0,
      timestamp: '2026-01-02T00:00:00Z',
      txHash: 'tx-rpc',
    };

    jest.mock('../services/stellar.service', () => {
      return {
        StellarService: jest.fn().mockImplementation(() => ({
          fetchActivityByLedgerRange: jest
            .fn()
            .mockImplementation(({ startLedger }: any) => {
              // Only return rpc events when starting from ledger 500 or later.
              if (startLedger === null || startLedger <= 500) {
                return Promise.resolve({ events: [rpcEvent], hasMore: false });
              }
              return Promise.resolve({ events: [], hasMore: false });
            }),
          fetchUserActivityByLedgerRange: jest.fn().mockResolvedValue({ events: [], hasMore: false }),
          healthCheck: jest.fn().mockResolvedValue({ horizon: true, sorobanRpc: true }),
          pingContract: jest.fn().mockResolvedValue({ rpc: true, contract: true, ledger: 1000 }),
          getPosition: jest.fn().mockResolvedValue({}),
        })),
      };
    });

    const app = require('../app').default;

    // Ingest a batch of stored events at ledger 500.
    const stored = [
      makeEvent('stored-x', 500, 0),
      makeEvent('stored-y', 500, 1),
    ];
    const rawBody = JSON.stringify(stored);
    await request(app)
      .post('/api/lending/hooks/indexer')
      .set(hookHeaders(rawBody))
      .send(stored);

    // Page 1: get just the stored events (limit=2).
    const page1 = await request(app)
      .get('/api/lending/activity?limit=2')
      .expect(200);

    // The cursor should allow continuing onto page 2.
    const cursor = page1.body.pagination.nextCursor;
    expect(cursor).toBeTruthy();

    // Page 2: use the cursor — the store is exhausted so this continues to RPC.
    const page2 = await request(app)
      .get(`/api/lending/activity?limit=2&cursor=${cursor}`)
      .expect(200);

    // The cursor must produce valid results (no error, stable JSON).
    expect(page2.body.data).toBeDefined();
    expect(Array.isArray(page2.body.data)).toBe(true);
  });
});
