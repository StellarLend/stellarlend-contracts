import crypto from 'crypto';
import request from 'supertest';
import { generateToken } from '../middleware/authorization';
import {
  confirmedSubmission,
  lendingRequestBody,
  preparedTransaction,
  submitRequestBody,
  VALID_USER_ADDRESS,
} from '../test-support/lendingRequests';

const respondWith =
  (status: number, body: unknown) =>
  (_req: unknown, res: { status: (code: number) => { json: (b: unknown) => void } }) =>
    res.status(status).json(body);

const mockProcessHook = jest.fn(respondWith(200, { success: true, message: 'Hook authenticated' }));
const mockDeposit = jest.fn(respondWith(200, preparedTransaction));
const mockBorrow = jest.fn(respondWith(200, preparedTransaction));
const mockRepay = jest.fn(respondWith(200, preparedTransaction));
const mockWithdraw = jest.fn(respondWith(200, preparedTransaction));
const mockSubmit = jest.fn(respondWith(200, confirmedSubmission));
const mockGetPosition = jest.fn(respondWith(200, { userAddress: VALID_USER_ADDRESS }));
const mockGetActivity = jest.fn(respondWith(200, { data: [], pagination: {} }));
const mockHealthCheck = jest.fn(respondWith(200, { status: 'healthy' }));
const mockDeepHealthCheck = jest.fn(respondWith(200, { rpc: true, contract: true }));

jest.mock('../controllers/lending.controller', () => ({
  processHook: mockProcessHook,
  deposit: mockDeposit,
  borrow: mockBorrow,
  repay: mockRepay,
  withdraw: mockWithdraw,
  submit: mockSubmit,
  getActivity: mockGetActivity,
  getPosition: mockGetPosition,
  healthCheck: mockHealthCheck,
  deepHealthCheck: mockDeepHealthCheck,
}));

const HOOK_SECRET = 'app-regression-hook-secret';
process.env.STELLAR_API_HOOK_SECRET = HOOK_SECRET;

jest.resetModules();
const app = require('../app').default;

describe('API app authorization and validation', () => {
  const hookPath = '/api/lending/hooks/indexer';
  const timestamp = Date.now().toString();
  const rawBody = '{ "event": "indexer.write", "data": { "id": "abc123" } }';
  const sign = (body: string) =>
    crypto
      .createHmac('sha256', HOOK_SECRET)
      .update(`${timestamp}.${body}`)
      .digest('hex');

  beforeEach(() => {
    jest.clearAllMocks();
    mockDeposit.mockImplementation(respondWith(200, preparedTransaction));
    mockSubmit.mockImplementation(respondWith(200, confirmedSubmission));
    mockHealthCheck.mockImplementation(respondWith(200, { status: 'healthy' }));
    mockDeepHealthCheck.mockImplementation(respondWith(200, { rpc: true, contract: true }));
  });

  it('authenticates hooks against the exact request body bytes', async () => {
    const response = await request(app)
      .post(hookPath)
      .set('Content-Type', 'application/json')
      .set('X-Hook-Timestamp', timestamp)
      .set('X-Hook-Signature', sign(rawBody))
      .send(rawBody);

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ success: true, message: 'Hook authenticated' });
    expect(mockProcessHook).toHaveBeenCalledTimes(1);
  });

  it('rejects a hook signature for reserialized rather than raw JSON', async () => {
    const response = await request(app)
      .post(hookPath)
      .set('Content-Type', 'application/json')
      .set('X-Hook-Timestamp', timestamp)
      .set('X-Hook-Signature', sign(JSON.stringify(JSON.parse(rawBody))))
      .send(rawBody);

    expect(response.status).toBe(401);
    expect(response.body).toMatchObject({ success: false });
    expect(response.body.error).toContain('Invalid hook signature');
    expect(mockProcessHook).not.toHaveBeenCalled();
  });

  it('returns a client error for malformed JSON without echoing the payload', async () => {
    const response = await request(app)
      .post('/api/lending/deposit')
      .set('Content-Type', 'application/json')
      .send('{ "amount": "1", invalid }');

    expect(response.status).toBe(400);
    expect(response.body.success).toBe(false);
    expect(JSON.stringify(response.body)).not.toContain('invalid');
    expect(mockDeposit).not.toHaveBeenCalled();
  });

  it('rejects invalid lending input before processing the request', async () => {
    const response = await request(app)
      .post('/api/lending/deposit')
      .set('Authorization', `Bearer ${generateToken(VALID_USER_ADDRESS)}`)
      .send({ ...lendingRequestBody(), userAddress: 'not-a-stellar-address' });

    expect(response.status).toBe(400);
    expect(response.body.success).toBe(false);
    expect(response.body.error).toContain('valid Stellar');
    expect(mockDeposit).not.toHaveBeenCalled();
  });

  it('rejects unknown body fields such as the removed userSecret key', async () => {
    const response = await request(app)
      .post('/api/lending/deposit')
      .set('Authorization', `Bearer ${generateToken(VALID_USER_ADDRESS)}`)
      .send({ ...lendingRequestBody(), userSecret: 'submitted-secret' });

    expect(response.status).toBe(400);
    expect(response.body.success).toBe(false);
    expect(JSON.stringify(response.body)).not.toContain('submitted-secret');
    expect(mockDeposit).not.toHaveBeenCalled();
  });

  it('rejects an oversized JSON body with 413 before invoking the controller', async () => {
    const response = await request(app)
      .post('/api/lending/deposit')
      .send({ ...lendingRequestBody(), assetAddress: 'x'.repeat(200 * 1024) });

    expect(response.status).toBe(413);
    expect(response.body).toEqual({ error: 'Payload too large', requestId: expect.any(String) });
    expect(mockDeposit).not.toHaveBeenCalled();
  });

  it('returns 404 for an unknown hook name after HMAC verification', async () => {
    const response = await request(app)
      .post('/api/lending/hooks/unknown')
      .set('Content-Type', 'application/json')
      .set('X-Hook-Timestamp', timestamp)
      .set('X-Hook-Signature', sign(rawBody))
      .send(rawBody);

    expect(response.status).toBe(404);
    expect(mockProcessHook).not.toHaveBeenCalled();
  });

  it('exposes the prepared deposit envelope through the mounted route', async () => {
    const response = await request(app)
      .post('/api/lending/deposit')
      .set('Authorization', `Bearer ${generateToken(VALID_USER_ADDRESS)}`)
      .send(lendingRequestBody());

    expect(response.status).toBe(200);
    expect(response.body).toEqual(preparedTransaction);
    expect(mockDeposit).toHaveBeenCalledTimes(1);
  });

  it('normalizes BigInt return values in JSON responses', async () => {
    mockSubmit.mockImplementation(
      respondWith(200, { ...confirmedSubmission, returnValue: 42n })
    );

    const response = await request(app)
      .post('/api/lending/submit')
      .set('Authorization', `Bearer ${generateToken(VALID_USER_ADDRESS)}`)
      .send(submitRequestBody());

    expect(response.status).toBe(200);
    expect(response.body.returnValue).toBe('42');
    expect(mockSubmit).toHaveBeenCalledTimes(1);
  });

  it('allows only GET and HEAD on health endpoints', async () => {
    const response = await request(app).post('/api/health');

    expect(response.status).toBe(405);
    expect(response.headers.allow).toBe('GET, HEAD');
    expect(response.body.code).toBe('method_not_allowed');
  });

  it('rejects non-GET methods on the deep health endpoint too', async () => {
    const response = await request(app).post('/api/health/healthz');

    expect(response.status).toBe(405);
    expect(response.body.code).toBe('method_not_allowed');
  });

  it('returns a deterministic 404 for unknown health subpaths', async () => {
    const response = await request(app).get('/api/health/does-not-exist');

    expect(response.status).toBe(404);
    expect(response.body.code).toBe('health_route_not_found');
  });

  it('normalizes a health handler failure into a 503 without internals', async () => {
    mockHealthCheck.mockImplementation(() => {
      throw new Error('private health detail');
    });

    const response = await request(app).get('/api/health');

    expect(response.status).toBe(503);
    expect(response.body).toEqual({
      status: 'error',
      code: 'health_unavailable',
      message: 'Health check temporarily unavailable',
      requestId: expect.any(String),
    });
    expect(response.text).not.toContain('private health detail');
  });

  it('normalizes a rejected deep health probe into a 503', async () => {
    mockDeepHealthCheck.mockRejectedValue(new Error('rpc unreachable'));

    const response = await request(app).get('/api/health/healthz');

    expect(response.status).toBe(503);
    expect(response.body.code).toBe('health_unavailable');
    expect(response.text).not.toContain('rpc unreachable');
  });

  it('keeps independent per-client counters when TRUST_PROXY=1', async () => {
    process.env.TRUST_PROXY = '1';
    process.env.RATE_LIMIT_MAX_REQUESTS = '2';

    jest.resetModules();
    const proxiedApp = require('../app').default;

    try {
      const clientA = '198.51.100.10';
      const clientB = '203.0.113.20';

      await request(proxiedApp).get('/api/rate-limit-test').set('X-Forwarded-For', clientA);
      await request(proxiedApp).get('/api/rate-limit-test').set('X-Forwarded-For', clientA);

      const exhaustedA = await request(proxiedApp)
        .get('/api/rate-limit-test')
        .set('X-Forwarded-For', clientA);
      expect(exhaustedA.status).toBe(429);

      const allowedB = await request(proxiedApp)
        .get('/api/rate-limit-test')
        .set('X-Forwarded-For', clientB);
      expect(allowedB.status).not.toBe(429);
    } finally {
      delete process.env.TRUST_PROXY;
      delete process.env.RATE_LIMIT_MAX_REQUESTS;
    }
  });
});
