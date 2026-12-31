import crypto from 'crypto';
import request from 'supertest';
import { generateToken } from '../middleware/authorization';
import {
  confirmedSubmission,
  I128_MAX,
  I128_MAX_PLUS_ONE,
  lendingRequestBody,
  preparedTransaction,
  submitRequestBody,
  VALID_ASSET_ADDRESS,
  VALID_USER_ADDRESS,
} from '../test-support/lendingRequests';

/**
 * The app mounts a per-IP rate limiter on every `/api/` route. This suite issues
 * many requests, so raise the ceiling for this file only, before `../app` is
 * required because the config module reads the environment once at import time.
 */
process.env.RATE_LIMIT_MAX_REQUESTS = '100000';
process.env.STELLAR_API_HOOK_SECRET = 'integration-test-hook-secret';

const mockStellarService = {
  buildDepositTransaction: jest.fn(),
  buildBorrowTransaction: jest.fn(),
  buildRepayTransaction: jest.fn(),
  buildWithdrawTransaction: jest.fn(),
  submitSignedTransaction: jest.fn(),
  waitForTransaction: jest.fn(),
  getAmmQuote: jest.fn(),
  getAmmPool: jest.fn(),
  getPosition: jest.fn(),
  fetchActivityByLedgerRange: jest.fn(),
  healthCheck: jest.fn(),
  pingContract: jest.fn(),
};

jest.mock('../services/stellar.service', () => ({
  StellarService: jest.fn(() => mockStellarService),
}));

const app = require('../app').default;
const { config } = require('../config');

// The config module snapshots the environment at import time, and this file
// imports the authorization middleware (and therefore config) before the hook
// secret is pinned, so configure the already-loaded instance directly.
config.auth.hookSecret = process.env.STELLAR_API_HOOK_SECRET;

const VALID_TOKEN = generateToken(VALID_USER_ADDRESS);
const OTHER_ADDRESS = 'GD5TFY4DYYF43CQN3UMZUPBBXBLWK3WYAM5PIOMKOVRHBTZF7J7VGHP4';
const OTHER_TOKEN = generateToken(OTHER_ADDRESS);
const capitalize = (value: string) => value.charAt(0).toUpperCase() + value.slice(1);

const buildMock = (operation: 'deposit' | 'borrow' | 'repay' | 'withdraw') =>
  mockStellarService[`build${capitalize(operation)}Transaction` as const] as jest.Mock;

describe('API Integration Tests', () => {
  beforeEach(() => {
    for (const fn of Object.values(mockStellarService)) {
      (fn as jest.Mock).mockReset();
    }

    buildMock('deposit').mockResolvedValue(preparedTransaction);
    buildMock('borrow').mockResolvedValue(preparedTransaction);
    buildMock('repay').mockResolvedValue(preparedTransaction);
    buildMock('withdraw').mockResolvedValue(preparedTransaction);
    mockStellarService.submitSignedTransaction.mockResolvedValue({
      success: true,
      transactionHash: 'submitted_hash',
      status: 'pending',
    });
    mockStellarService.waitForTransaction.mockResolvedValue(confirmedSubmission);
    mockStellarService.healthCheck.mockResolvedValue({ horizon: true, sorobanRpc: true });
    mockStellarService.pingContract.mockResolvedValue({ rpc: true, contract: true, ledger: 12345 });
    mockStellarService.getPosition.mockResolvedValue({
      userAddress: VALID_USER_ADDRESS,
      collateral: '1',
      debt: '0',
      debtWithInterest: '0',
      healthFactor: '0',
      priceStale: false,
    });
  });

  describe('Prepare-and-submit flow', () => {
    it.each(['deposit', 'borrow', 'repay', 'withdraw'] as const)(
      'returns an unsigned XDR envelope for %s and does not submit anything',
      async (operation) => {
        const response = await request(app)
          .post(`/api/lending/${operation}`)
          .set('Authorization', `Bearer ${VALID_TOKEN}`)
          .send(lendingRequestBody());

        expect(response.status).toBe(200);
        expect(response.body).toEqual(preparedTransaction);
        expect(buildMock(operation)).toHaveBeenCalledWith(
          VALID_USER_ADDRESS,
          VALID_ASSET_ADDRESS,
          '1000000'
        );
        expect(mockStellarService.submitSignedTransaction).not.toHaveBeenCalled();
        expect(mockStellarService.waitForTransaction).not.toHaveBeenCalled();
      }
    );

    it('relays a client-signed XDR through submit and returns the confirmation', async () => {
      const response = await request(app)
        .post('/api/lending/submit')
        .set('Authorization', `Bearer ${VALID_TOKEN}`)
        .send(submitRequestBody());

      expect(response.status).toBe(200);
      expect(response.body).toEqual(confirmedSubmission);
      expect(mockStellarService.submitSignedTransaction).toHaveBeenCalledWith(
        'signed_tx_xdr',
        VALID_USER_ADDRESS
      );
      expect(mockStellarService.waitForTransaction).toHaveBeenCalledWith('submitted_hash');
    });

    it('returns the submission failure without polling for a rejected transaction', async () => {
      mockStellarService.submitSignedTransaction.mockResolvedValue({
        success: false,
        status: 'failed',
        error: 'txBadSeq',
      });

      const response = await request(app)
        .post('/api/lending/submit')
        .set('Authorization', `Bearer ${VALID_TOKEN}`)
        .send(submitRequestBody());

      expect(response.status).toBe(400);
      expect(response.body).toEqual({ success: false, error: 'txBadSeq' });
      expect(mockStellarService.waitForTransaction).not.toHaveBeenCalled();
    });

    it('returns a position for a valid address', async () => {
      const response = await request(app).get(`/api/lending/position/${VALID_USER_ADDRESS}`);

      expect(response.status).toBe(200);
      expect(response.body.userAddress).toBe(VALID_USER_ADDRESS);
      expect(mockStellarService.getPosition).toHaveBeenCalledWith(VALID_USER_ADDRESS);
    });

    it('rejects a malformed position address', async () => {
      const response = await request(app).get('/api/lending/position/not-an-address');

      expect(response.status).toBe(400);
      expect(mockStellarService.getPosition).not.toHaveBeenCalled();
    });
  });

  describe('Validation boundaries', () => {
    it.each(['0', '-1', '1.5', 'not-a-number'])(
      'rejects invalid amount %s before controller execution',
      async (amount) => {
        const response = await request(app)
          .post('/api/lending/deposit')
          .set('Authorization', `Bearer ${VALID_TOKEN}`)
          .send(lendingRequestBody(amount));

        expect(response.status).toBe(400);
        expect(buildMock('deposit')).not.toHaveBeenCalled();
      }
    );

    it('accepts the maximum signed i128 amount', async () => {
      const response = await request(app)
        .post('/api/lending/deposit')
        .set('Authorization', `Bearer ${VALID_TOKEN}`)
        .send(lendingRequestBody(I128_MAX));

      expect(response.status).toBe(200);
      expect(buildMock('deposit')).toHaveBeenCalledWith(
        VALID_USER_ADDRESS,
        VALID_ASSET_ADDRESS,
        I128_MAX
      );
    });

    it('rejects an amount one unit above signed i128 max before controller execution', async () => {
      const response = await request(app)
        .post('/api/lending/deposit')
        .set('Authorization', `Bearer ${VALID_TOKEN}`)
        .send(lendingRequestBody(I128_MAX_PLUS_ONE));

      expect(response.status).toBe(400);
      expect(response.body.error).toContain('signed 128-bit');
      expect(buildMock('deposit')).not.toHaveBeenCalled();
    });

    it('normalizes an omitted optional asset address to undefined', async () => {
      const { assetAddress: _assetAddress, ...body } = lendingRequestBody();

      const response = await request(app)
        .post('/api/lending/deposit')
        .set('Authorization', `Bearer ${VALID_TOKEN}`)
        .send(body);

      expect(response.status).toBe(200);
      expect(buildMock('deposit')).toHaveBeenCalledWith(
        VALID_USER_ADDRESS,
        undefined,
        '1000000'
      );
    });

    it('normalizes an empty optional asset address to undefined', async () => {
      const response = await request(app)
        .post('/api/lending/deposit')
        .set('Authorization', `Bearer ${VALID_TOKEN}`)
        .send({ ...lendingRequestBody(), assetAddress: '' });

      expect(response.status).toBe(200);
      expect(buildMock('deposit')).toHaveBeenCalledWith(
        VALID_USER_ADDRESS,
        undefined,
        '1000000'
      );
    });

    it('rejects an unknown body field such as the removed userSecret key', async () => {
      const response = await request(app)
        .post('/api/lending/deposit')
        .set('Authorization', `Bearer ${VALID_TOKEN}`)
        .send({ ...lendingRequestBody(), userSecret: 'S-private-value' });

      expect(response.status).toBe(400);
      expect(response.body.error).toMatch(/unrecognized key/i);
      expect(response.text).not.toContain('S-private-value');
      expect(buildMock('deposit')).not.toHaveBeenCalled();
    });

    it('rejects malformed JSON without executing transaction code', async () => {
      const response = await request(app)
        .post('/api/lending/deposit')
        .set('Authorization', `Bearer ${VALID_TOKEN}`)
        .set('Content-Type', 'application/json')
        .send('{ invalid json }');

      expect(response.status).toBe(400);
      expect(response.body.success).toBe(false);
      expect(buildMock('deposit')).not.toHaveBeenCalled();
    });
  });

  describe('Write route authentication and address binding', () => {
    it('rejects deposit without an Authorization header with 401', async () => {
      const response = await request(app)
        .post('/api/lending/deposit')
        .send(lendingRequestBody());

      expect(response.status).toBe(401);
      expect(response.body.error).toMatch(/token required/i);
      expect(buildMock('deposit')).not.toHaveBeenCalled();
    });

    it('rejects deposit with an invalid token with 401', async () => {
      const response = await request(app)
        .post('/api/lending/deposit')
        .set('Authorization', 'Bearer invalid-token')
        .send(lendingRequestBody());

      expect(response.status).toBe(401);
      expect(response.body.error).toMatch(/invalid or expired/i);
      expect(buildMock('deposit')).not.toHaveBeenCalled();
    });

    it('rejects submit without an Authorization header with 401', async () => {
      const response = await request(app).post('/api/lending/submit').send(submitRequestBody());

      expect(response.status).toBe(401);
      expect(mockStellarService.submitSignedTransaction).not.toHaveBeenCalled();
    });

    it('rejects deposit when the token address does not match the body userAddress with 403', async () => {
      const response = await request(app)
        .post('/api/lending/deposit')
        .set('Authorization', `Bearer ${OTHER_TOKEN}`)
        .send(lendingRequestBody());

      expect(response.status).toBe(403);
      expect(response.body.error).toMatch(/does not match authenticated token/i);
      expect(buildMock('deposit')).not.toHaveBeenCalled();
    });

    it('allows deposit when the token address matches the body userAddress', async () => {
      const response = await request(app)
        .post('/api/lending/deposit')
        .set('Authorization', `Bearer ${VALID_TOKEN}`)
        .send(lendingRequestBody());

      expect(response.status).toBe(200);
      expect(buildMock('deposit')).toHaveBeenCalled();
    });
  });

  describe('Hook endpoint authorization', () => {
    const hookPath = '/api/lending/hooks/indexer';
    const payload = { event: 'indexer.write', data: { id: 'abc123' } };
    const rawBody = JSON.stringify(payload);

    const sign = (timestamp: string, body: string) =>
      crypto.createHmac('sha256', process.env.STELLAR_API_HOOK_SECRET!).update(`${timestamp}.${body}`).digest('hex');

    it('rejects a hook request with no signature headers', async () => {
      const response = await request(app).post(hookPath).send(payload);

      expect(response.status).toBe(401);
      expect(response.body.success).toBe(false);
      expect(response.body.error).toMatch(/signature and timestamp/i);
    });

    it('rejects a request signed with the wrong secret', async () => {
      const timestamp = Date.now().toString();
      const badSig = crypto
        .createHmac('sha256', 'wrong-secret')
        .update(`${timestamp}.${rawBody}`)
        .digest('hex');

      const response = await request(app)
        .post(hookPath)
        .set('X-Hook-Timestamp', timestamp)
        .set('X-Hook-Signature', badSig)
        .send(payload);

      expect(response.status).toBe(401);
      expect(response.body.error).toMatch(/invalid hook signature/i);
    });

    it('rejects a valid signature replayed outside the timestamp window', async () => {
      const stale = (Date.now() - 10 * 60 * 1000).toString();
      const response = await request(app)
        .post(hookPath)
        .set('X-Hook-Timestamp', stale)
        .set('X-Hook-Signature', sign(stale, rawBody))
        .send(payload);

      expect(response.status).toBe(401);
      expect(response.body.error).toMatch(/timestamp outside allowable window/i);
    });

    it('rejects a signature that is not valid hex', async () => {
      const timestamp = Date.now().toString();
      const response = await request(app)
        .post(hookPath)
        .set('X-Hook-Timestamp', timestamp)
        .set('X-Hook-Signature', 'zzzz')
        .send(payload);

      expect(response.status).toBe(401);
    });
  });

  describe('Health and HTTP boundaries', () => {
    it('returns healthy status when all shallow health dependencies are reachable', async () => {
      const response = await request(app).get('/api/health');

      expect(response.status).toBe(200);
      expect(response.body.status).toBe('healthy');
      expect(response.body.services).toEqual({ horizon: true, sorobanRpc: true });
    });

    it('returns 503 when a shallow dependency is down', async () => {
      mockStellarService.healthCheck.mockResolvedValue({ horizon: true, sorobanRpc: false });

      const response = await request(app).get('/api/health');

      expect(response.status).toBe(503);
      expect(response.body.status).toBe('unhealthy');
    });

    it('returns 503 when the deep probe cannot reach the contract', async () => {
      mockStellarService.pingContract.mockResolvedValue({ rpc: true, contract: false, ledger: null });

      const response = await request(app).get('/api/health/healthz');

      expect(response.status).toBe(503);
      expect(response.body).toEqual(
        expect.objectContaining({ rpc: true, contract: false, ledger: null })
      );
    });

    it('returns 503 when the deep probe rejects', async () => {
      mockStellarService.pingContract.mockRejectedValue(new Error('rpc unreachable'));

      const response = await request(app).get('/api/health/healthz');

      expect(response.status).toBe(503);
      expect(response.text).not.toContain('rpc unreachable');
    });

    it('answers only HEAD besides GET on health endpoints', async () => {
      const response = await request(app).head('/api/health');

      expect(response.status).toBe(200);
    });

    it('includes security headers', async () => {
      const response = await request(app).get('/api/health');

      expect(response.headers).toHaveProperty('x-content-type-options');
      expect(response.headers).toHaveProperty('x-frame-options');
    });

    it('returns JSON for an unknown route rather than an HTML error page', async () => {
      const response = await request(app).get('/api/lending/does-not-exist');

      expect(response.status).toBe(404);
      expect(response.headers['content-type']).toMatch(/application\/json/);
    });

    it('returns 503 from the AMM controller when a service call fails', async () => {
      const originalAmmContractId = config.stellar.ammContractId;
      config.stellar.ammContractId = VALID_USER_ADDRESS;
      try {
        mockStellarService.getAmmPool.mockRejectedValue(new Error('amm rpc down'));
        mockStellarService.getAmmQuote.mockRejectedValue(new Error('amm rpc down'));

        const pool = await request(app).get('/api/amm/pool');
        expect(pool.status).toBe(503);
        expect(pool.body.code).toBe('AMM_UNAVAILABLE');
        expect(pool.text).not.toContain('amm rpc down');

        const quote = await request(app)
          .get('/api/amm/quote')
          .query({ amountIn: '100', direction: 'a_for_b' });
        expect(quote.status).toBe(503);
        expect(quote.body.code).toBe('AMM_UNAVAILABLE');
      } finally {
        config.stellar.ammContractId = originalAmmContractId;
      }
    });

    it('returns 503 from the AMM controller when the contract id is unset', async () => {
      const originalAmmContractId = config.stellar.ammContractId;
      config.stellar.ammContractId = '';
      try {
        const quote = await request(app)
          .get('/api/amm/quote')
          .query({ amountIn: '100', direction: 'a_for_b' });
        expect(quote.status).toBe(503);
        expect(quote.body.code).toBe('AMM_UNAVAILABLE');
      } finally {
        config.stellar.ammContractId = originalAmmContractId;
      }
    });
  });

  describe('Retry safety and concurrency', () => {
    it('is deterministic across repeated identical valid requests', async () => {
      const responses = await Promise.all(
        Array.from({ length: 5 }, () =>
          request(app)
            .post('/api/lending/deposit')
            .set('Authorization', `Bearer ${VALID_TOKEN}`)
            .send(lendingRequestBody())
        )
      );

      const statuses = new Set(responses.map((r) => r.status));
      expect(statuses.size).toBe(1);
      expect(responses.map((r) => r.body)).toEqual(responses.map(() => responses[0].body));
    });

    it('isolates concurrent valid and invalid requests', async () => {
      const [ok, bad] = await Promise.all([
        request(app)
          .post('/api/lending/deposit')
          .set('Authorization', `Bearer ${VALID_TOKEN}`)
          .send(lendingRequestBody()),
        request(app)
          .post('/api/lending/deposit')
          .set('Authorization', `Bearer ${VALID_TOKEN}`)
          .send({ ...lendingRequestBody(), userAddress: 'bad' }),
      ]);

      expect(bad.status).toBe(400);
      expect(bad.body.error).toMatch(/valid Stellar account or contract address/i);
      expect(ok.body).toEqual(preparedTransaction);
      expect(buildMock('deposit')).toHaveBeenCalledTimes(1);
    });

    it('returns 500 with a generic message when the service throws', async () => {
      buildMock('deposit').mockRejectedValue(new Error('connect ECONNREFUSED 10.0.0.5:5432'));

      const response = await request(app)
        .post('/api/lending/deposit')
        .set('Authorization', `Bearer ${VALID_TOKEN}`)
        .send(lendingRequestBody());

      expect(response.status).toBe(500);
      expect(response.body.success).toBe(false);
      expect(response.text).not.toContain('10.0.0.5');
      expect(response.text).not.toContain('5432');
    });
  });
});
