import crypto from 'crypto';
import request from 'supertest';
import { z } from 'zod';
import {
  validateBody,
  lendingRequestSchema,
  submitRequestSchema,
  depositValidation,
  borrowValidation,
  repayValidation,
  withdrawValidation,
} from '../middleware/validation';
import { generateToken } from '../middleware/auth';
import { I128String, PositiveI128String, StellarAddress } from '../utils/validators';
import { ValidationError } from '../utils/errors';
import logger from '../utils/logger';

const mockStellarService = {
  buildDepositTransaction: jest.fn(),
  buildBorrowTransaction: jest.fn(),
  buildRepayTransaction: jest.fn(),
  buildWithdrawTransaction: jest.fn(),
  submitTransaction: jest.fn(),
};

jest.mock('../services/stellar.service', () => ({
  StellarService: jest.fn(() => mockStellarService),
}));

const app = require('../app').default;

const VALID_USER_ADDRESS = 'GBLXVKWHD4QAPFLHMJDXSVB6GFUDLTC46VY42OWHC3TPRN2I6NNV3ZSJ';
const VALID_CONTRACT_ADDRESS = 'CBQ4OAIKSIQS4XHACA4KH4TKQAZX4WLEARB5HWZRZPXAKMLLRRZTWI5R';
const VALID_ASSET_ADDRESS = 'GD5TFY4DYYF43CQN3UMZUPBBXBLWK3WYAM5PIOMKOVRHBTZF7J7VGHP4';
const VALID_USER_SECRET = 'SAOS4OGIK6HD4QGR3DVRRDSR4FUBH73FCZGRZ7M53LRN67UQE5JDNS4I';
const I128_MAX = '170141183460469231731687303715884105727';
const I128_MIN = '-170141183460469231731687303715884105728';
const I128_OVERFLOW = '170141183460469231731687303715884105728';
const I128_UNDERFLOW = '-170141183460469231731687303715884105729';

// Lending routes authenticate before validating, so every request carries a token.
const postLending = (path: string, body: object) =>
  request(app)
    .post(path)
    .set('Authorization', `Bearer ${generateToken(VALID_USER_ADDRESS)}`)
    .send(body);

describe('Validation Middleware', () => {
  beforeEach(() => {
    jest.clearAllMocks();

    mockStellarService.buildDepositTransaction.mockResolvedValue('mock_deposit_tx');
    mockStellarService.buildBorrowTransaction.mockResolvedValue('mock_borrow_tx');
    mockStellarService.buildRepayTransaction.mockResolvedValue('mock_repay_tx');
    mockStellarService.buildWithdrawTransaction.mockResolvedValue('mock_withdraw_tx');

    mockStellarService.submitTransaction.mockResolvedValue({
      success: false,
      status: 'failed',
      error: 'mock transaction failure',
    });
  });

  describe('Shared Validators', () => {
    describe('StellarAddress', () => {
      it('should accept valid Stellar account public keys', () => {
        expect(StellarAddress.safeParse(VALID_USER_ADDRESS).success).toBe(true);
      });

      it('should accept valid Stellar contract addresses', () => {
        expect(StellarAddress.safeParse(VALID_CONTRACT_ADDRESS).success).toBe(true);
      });

      it('should trim surrounding whitespace from valid addresses', () => {
        const result = StellarAddress.safeParse(`  ${VALID_USER_ADDRESS}  `);
        expect(result.success).toBe(true);
        if (result.success) {
          expect(result.data).toBe(VALID_USER_ADDRESS);
        }
      });

      it('should reject malformed Stellar addresses', () => {
        expect(StellarAddress.safeParse('GXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX').success).toBe(false);
        expect(StellarAddress.safeParse('invalid_address').success).toBe(false);
        expect(StellarAddress.safeParse('G123').success).toBe(false);
        expect(StellarAddress.safeParse('').success).toBe(false);
        expect(StellarAddress.safeParse('   ').success).toBe(false);
      });

      it('should reject non-string types for StellarAddress', () => {
        expect(StellarAddress.safeParse(12345).success).toBe(false);
        expect(StellarAddress.safeParse(null).success).toBe(false);
        expect(StellarAddress.safeParse(undefined).success).toBe(false);
        expect(StellarAddress.safeParse({}).success).toBe(false);
      });
    });

    describe('I128String', () => {
      it('should accept signed i128 integer strings at range limits', () => {
        expect(I128String.safeParse(I128_MAX).success).toBe(true);
        expect(I128String.safeParse(I128_MIN).success).toBe(true);
        expect(I128String.safeParse('0').success).toBe(true);
        expect(I128String.safeParse('1').success).toBe(true);
        expect(I128String.safeParse('-1').success).toBe(true);
      });

      it('should trim whitespace from integer strings', () => {
        const result = I128String.safeParse('  1000000  ');
        expect(result.success).toBe(true);
        if (result.success) {
          expect(result.data).toBe('1000000');
        }
      });

      it('should reject non-integer, floating point, and non-numeric strings', () => {
        expect(I128String.safeParse('1.5').success).toBe(false);
        expect(I128String.safeParse('0.0001').success).toBe(false);
        expect(I128String.safeParse('1e18').success).toBe(false);
        expect(I128String.safeParse('0x10').success).toBe(false);
        expect(I128String.safeParse('abc').success).toBe(false);
        expect(I128String.safeParse('').success).toBe(false);
        expect(I128String.safeParse('   ').success).toBe(false);
      });

      it('should reject out-of-range i128 strings', () => {
        expect(I128String.safeParse(I128_OVERFLOW).success).toBe(false);
        expect(I128String.safeParse(I128_UNDERFLOW).success).toBe(false);
      });

      it('should reject non-string types for I128String', () => {
        expect(I128String.safeParse(100).success).toBe(false);
        expect(I128String.safeParse(null).success).toBe(false);
        expect(I128String.safeParse(undefined).success).toBe(false);
      });
    });

    describe('PositiveI128String', () => {
      it('should accept positive values within i128 range', () => {
        expect(PositiveI128String.safeParse('1').success).toBe(true);
        expect(PositiveI128String.safeParse('1000000').success).toBe(true);
        expect(PositiveI128String.safeParse(I128_MAX).success).toBe(true);
      });

      it('should reject zero and negative values', () => {
        expect(PositiveI128String.safeParse('0').success).toBe(false);
        expect(PositiveI128String.safeParse('-1').success).toBe(false);
        expect(PositiveI128String.safeParse(I128_MIN).success).toBe(false);
      });
    });
  });

  describe('validateBody Middleware Invariants', () => {
    it('should replace req.body with parsed output on successful validation', () => {
      const schema = z.object({
        name: z.string().trim(),
        age: z.number(),
      });

      const req = {
        body: {
          name: '  Alice  ',
          age: 30,
          unexpectedField: 'strip-me',
        },
      } as any;
      const next = jest.fn();

      validateBody(schema)(req, {} as any, next);

      expect(next).toHaveBeenCalledWith();
      expect(req.body).toEqual({ name: 'Alice', age: 30 });
      expect(req.body.unexpectedField).toBeUndefined();
    });

    it('should NOT mutate req.body on validation failure', () => {
      const schema = z.object({
        name: z.string(),
        count: z.number(),
      });

      const initialBody = { name: 'Alice', count: 'not-a-number' };
      const req = { body: { ...initialBody } } as any;
      const next = jest.fn();

      validateBody(schema)(req, {} as any, next);

      expect(next).toHaveBeenCalledTimes(1);
      expect(next.mock.calls[0][0]).toBeInstanceOf(Error);
      expect(req.body).toEqual(initialBody);
    });

    it('should accept the exact i128 minimum boundary', () => {
      expect(I128String.safeParse(I128_MIN).success).toBe(true);
    });

    it('should reject values below the i128 minimum boundary', () => {
      expect(I128String.safeParse('-170141183460469231731687303715884105729').success).toBe(false);
    });

    it('should reject non-integer and out-of-range i128 strings', () => {
      expect(I128String.safeParse('1.5').success).toBe(false);
      expect(I128String.safeParse('abc').success).toBe(false);
      expect(I128String.safeParse(I128_OVERFLOW).success).toBe(false);
    });

    it('should pass non-zod validator errors to next middleware', async () => {
      const error = new Error('custom parser failure');
      const schema = {
        parse: jest.fn(() => {
          throw error;
        }),
      } as unknown as z.ZodSchema;
      const request = { body: { userAddress: VALID_USER_ADDRESS } } as any;
      const next = jest.fn();

      await validateBody(schema)(request, {} as any, next);

      expect(next).toHaveBeenCalledWith(error);
    });

    it('should handle asynchronous Zod schemas resolving successfully', async () => {
      const asyncSchema = z.object({
        asyncField: z.string().refine(async val => val === 'valid', 'Must be valid'),
      });

      const req = { body: { asyncField: 'valid' } } as any;
      const next = jest.fn();

      validateBody(asyncSchema)(req, {} as any, next);

      await new Promise(resolve => setImmediate(resolve));

      expect(next).toHaveBeenCalledWith();
      expect(req.body).toEqual({ asyncField: 'valid' });
    });

    it('should handle asynchronous Zod schemas rejecting with ValidationError', async () => {
      const asyncSchema = z.object({
        asyncField: z.string().refine(async val => val === 'valid', 'Async verification failed'),
      });

      const req = { body: { asyncField: 'invalid' } } as any;
      const next = jest.fn();

      validateBody(asyncSchema)(req, {} as any, next);

      await new Promise(resolve => setImmediate(resolve));

      expect(next).toHaveBeenCalledTimes(1);
      const passedError = next.mock.calls[0][0];
      expect(passedError).toBeInstanceOf(Error);
      expect(passedError.message).toContain('Async verification failed');
    });

    it('should handle null or undefined body gracefully without crashing', () => {
      const schema = z.object({ field: z.string() });
      const next = jest.fn();

      validateBody(schema)({ body: undefined } as any, {} as any, next);
      expect(next).toHaveBeenCalledTimes(1);
      expect(next.mock.calls[0][0]).toBeInstanceOf(Error);

      next.mockClear();
      validateBody(schema)({ body: null } as any, {} as any, next);
      expect(next).toHaveBeenCalledTimes(1);
      expect(next.mock.calls[0][0]).toBeInstanceOf(Error);
    });

    it('should handle primitive body types (string, number, array) safely', () => {
      const schema = z.object({ field: z.string() });
      const next = jest.fn();

      validateBody(schema)({ body: 'invalid-string' } as any, {} as any, next);
      expect(next).toHaveBeenCalledTimes(1);
      expect(next.mock.calls[0][0]).toBeInstanceOf(Error);

      next.mockClear();
      validateBody(schema)({ body: [1, 2, 3] } as any, {} as any, next);
      expect(next).toHaveBeenCalledTimes(1);
      expect(next.mock.calls[0][0]).toBeInstanceOf(Error);
    });

    it('should log diagnostic warning without leaking sensitive fields on failure', () => {
      const warnSpy = jest.spyOn(logger, 'warn').mockImplementation(() => logger);
      const schema = z.object({
        userSecret: z.string().min(10, 'Secret too short'),
      });

      const req = {
        method: 'POST',
        path: '/api/lending/deposit',
        body: { userSecret: 'shh' },
      } as any;
      const next = jest.fn();

      validateBody(schema)(req, {} as any, next);

      expect(warnSpy).toHaveBeenCalledWith(
        'Request validation failed',
        expect.objectContaining({
          path: '/api/lending/deposit',
          field: 'userSecret',
        })
      );
      expect(JSON.stringify(warnSpy.mock.calls)).not.toContain('shh');

      warnSpy.mockRestore();
    });

    it('should reject duplicate keys by validating the parsed body deterministically', () => {
      const schema = z.object({ userAddress: StellarAddress }).strict();
      const request = {
        body: { userAddress: VALID_USER_ADDRESS, extra: 'unexpected' },
      } as any;
      const next = jest.fn();

      validateBody(schema)(request, {} as any, next);

      expect(next).toHaveBeenCalledWith(expect.any(Error));
    });
  });

  describe('Deposit Validation Endpoint (/api/lending/deposit)', () => {
    it('should reject empty userAddress', async () => {
      const response = await postLending('/api/lending/deposit', {
        amount: '1000000',
      });

      expect(response.status).toBe(400);
      expect(response.body.success).toBe(false);
      expect(response.body.error).toContain('userAddress');
      expect(mockStellarService.buildDepositTransaction).not.toHaveBeenCalled();
    });

    it('should reject malformed userAddress before controller execution', async () => {
      const response = await postLending('/api/lending/deposit', {
        userAddress: 'invalid_address',
        amount: '1000000',
      });

      expect(response.status).toBe(400);
      expect(response.body.success).toBe(false);
      expect(response.body.error).toContain('valid Stellar');
      expect(mockStellarService.buildDepositTransaction).not.toHaveBeenCalled();
    });

    it('should accept a contract userAddress in validation but require it to match the token', async () => {
      const response = await postLending('/api/lending/deposit', {
        userAddress: VALID_CONTRACT_ADDRESS,
        amount: '1000000',
      });

      expect(response.status).toBe(403);
      expect(mockStellarService.buildDepositTransaction).not.toHaveBeenCalled();
    });

    it('should reject zero amount', async () => {
      const response = await postLending('/api/lending/deposit', {
        userAddress: VALID_USER_ADDRESS,
        amount: '0',
      });

      expect(response.status).toBe(400);
      expect(response.body.error).toContain('greater than zero');
      expect(mockStellarService.buildDepositTransaction).not.toHaveBeenCalled();
    });

    it('should reject negative amount', async () => {
      const response = await postLending('/api/lending/deposit', {
        userAddress: VALID_USER_ADDRESS,
        amount: '-1000',
      });

      expect(response.status).toBe(400);
      expect(mockStellarService.buildDepositTransaction).not.toHaveBeenCalled();
    });

    it('should reject non-integer amount', async () => {
      const response = await postLending('/api/lending/deposit', {
        userAddress: VALID_USER_ADDRESS,
        amount: '1.5',
      });

      expect(response.status).toBe(400);
      expect(response.body.error).toContain('integer string');
      expect(mockStellarService.buildDepositTransaction).not.toHaveBeenCalled();
    });

    it('should reject i128 amount overflow', async () => {
      const response = await postLending('/api/lending/deposit', {
        userAddress: VALID_USER_ADDRESS,
        amount: I128_OVERFLOW,
      });

      expect(response.status).toBe(400);
      expect(response.body.error).toContain('signed 128-bit');
      expect(mockStellarService.buildDepositTransaction).not.toHaveBeenCalled();
    });

    it('should accept boundary amount equal to 1', async () => {
      const response = await postLending('/api/lending/deposit', {
        userAddress: VALID_USER_ADDRESS,
        amount: '1',
      });

      expect(response.status).toBe(200);
      expect(response.body).toBe('mock_deposit_tx');
      expect(mockStellarService.buildDepositTransaction).toHaveBeenCalledWith(
        VALID_USER_ADDRESS,
        undefined,
        '1'
      );
    });

    it('should accept boundary amount equal to i128::MAX', async () => {
      const response = await postLending('/api/lending/deposit', {
        userAddress: VALID_USER_ADDRESS,
        amount: I128_MAX,
      });

      expect(response.status).toBe(200);
      expect(response.body).toBe('mock_deposit_tx');
      expect(mockStellarService.buildDepositTransaction).toHaveBeenCalledWith(
        VALID_USER_ADDRESS,
        undefined,
        I128_MAX
      );
    });

    it('should reject unauthenticated requests', async () => {
      const response = await request(app)
        .post('/api/lending/deposit')
        .send({ userAddress: VALID_USER_ADDRESS, amount: '1000000' });

      expect(response.status).toBe(401);
      expect(mockStellarService.buildDepositTransaction).not.toHaveBeenCalled();
    });

    it('should reject a userSecret field without leaking its value', async () => {
      const response = await postLending('/api/lending/deposit', {
        userAddress: VALID_USER_ADDRESS,
        amount: '1000000',
        userSecret: VALID_USER_SECRET,
      });

      expect(response.status).toBe(400);
      expect(response.body.error).toContain('userSecret');
      expect(JSON.stringify(response.body)).not.toContain(VALID_USER_SECRET);
      expect(mockStellarService.buildDepositTransaction).not.toHaveBeenCalled();
    });

    it('should allow valid body with optional assetAddress', async () => {
      const response = await postLending('/api/lending/deposit', {
        userAddress: VALID_USER_ADDRESS,
        assetAddress: VALID_ASSET_ADDRESS,
        amount: '1000000',
      });

      expect(response.status).toBe(200);
      expect(response.body).toBe('mock_deposit_tx');
      expect(mockStellarService.buildDepositTransaction).toHaveBeenCalledWith(
        VALID_USER_ADDRESS,
        VALID_ASSET_ADDRESS,
        '1000000'
      );
    });

    it('should normalize empty string assetAddress to undefined', async () => {
      const response = await postLending('/api/lending/deposit', {
        userAddress: VALID_USER_ADDRESS,
        assetAddress: '',
        amount: '1000000',
      });

      expect(response.status).toBe(200);
      expect(mockStellarService.buildDepositTransaction).toHaveBeenCalledWith(
        VALID_USER_ADDRESS,
        undefined,
        '1000000'
      );
    });

    it('should reject whitespace-only assetAddress', async () => {
      const response = await postLending('/api/lending/deposit', {
        userAddress: VALID_USER_ADDRESS,
        assetAddress: '   ',
        amount: '1000000',
      });

      expect(response.status).toBe(400);
      expect(response.body.error).toContain('assetAddress');
      expect(mockStellarService.buildDepositTransaction).not.toHaveBeenCalled();
    });

    it('should reject malformed assetAddress when provided', async () => {
      const response = await postLending('/api/lending/deposit', {
        userAddress: VALID_USER_ADDRESS,
        assetAddress: 'invalid_asset_address',
        amount: '1000000',
      });

      expect(response.status).toBe(400);
      expect(response.body.error).toContain('assetAddress');
      expect(mockStellarService.buildDepositTransaction).not.toHaveBeenCalled();
    });

    it('should reject unexpected/extraneous fields in payload', async () => {
      const response = await postLending('/api/lending/deposit', {
        userAddress: VALID_USER_ADDRESS,
        amount: '1000000',
        maliciousField: 'attack_payload',
      });

      expect(response.status).toBe(400);
      expect(response.body.error).toContain('maliciousField');
      expect(JSON.stringify(response.body)).not.toContain('attack_payload');
      expect(mockStellarService.buildDepositTransaction).not.toHaveBeenCalled();
    });
  });

  describe('Borrow Validation Endpoint (/api/lending/borrow)', () => {
    it('should reject empty request body', async () => {
      const response = await postLending('/api/lending/borrow', {});

      expect(response.status).toBe(400);
      expect(response.body.success).toBe(false);
      expect(mockStellarService.buildBorrowTransaction).not.toHaveBeenCalled();
    });

    it('should validate and forward valid borrow request', async () => {
      const response = await postLending('/api/lending/borrow', {
        userAddress: VALID_USER_ADDRESS,
        assetAddress: VALID_ASSET_ADDRESS,
        amount: '500000',
      });

      expect(response.status).toBe(200);
      expect(response.body).toBe('mock_borrow_tx');
      expect(mockStellarService.buildBorrowTransaction).toHaveBeenCalledWith(
        VALID_USER_ADDRESS,
        VALID_ASSET_ADDRESS,
        '500000'
      );
    });

    it('should reject invalid amount in borrow request', async () => {
      const response = await postLending('/api/lending/borrow', {
        userAddress: VALID_USER_ADDRESS,
        amount: '0',
      });

      expect(response.status).toBe(400);
      expect(mockStellarService.buildBorrowTransaction).not.toHaveBeenCalled();
    });

    it('should reject malformed userAddress before controller execution', async () => {
      const response = await postLending('/api/lending/borrow', {
        userAddress: 'invalid_address',
        amount: '1000000',
      });

      expect(response.status).toBe(400);
      expect(response.body.success).toBe(false);
    });
  });

  describe('Repay Validation Endpoint (/api/lending/repay)', () => {
    it('should reject empty request body', async () => {
      const response = await postLending('/api/lending/repay', {});

      expect(response.status).toBe(400);
      expect(response.body.success).toBe(false);
      expect(mockStellarService.buildRepayTransaction).not.toHaveBeenCalled();
    });

    it('should validate and forward valid repay request', async () => {
      const response = await postLending('/api/lending/repay', {
        userAddress: VALID_USER_ADDRESS,
        amount: '250000',
      });

      expect(response.status).toBe(200);
      expect(response.body).toBe('mock_repay_tx');
      expect(mockStellarService.buildRepayTransaction).toHaveBeenCalledWith(
        VALID_USER_ADDRESS,
        undefined,
        '250000'
      );
    });

    it('should reject invalid userAddress in repay request', async () => {
      const response = await postLending('/api/lending/repay', {
        userAddress: 'bad_address',
        amount: '250000',
      });

      expect(response.status).toBe(400);
      expect(mockStellarService.buildRepayTransaction).not.toHaveBeenCalled();
    });

    it('should reject i128 amount overflow', async () => {
      const response = await postLending('/api/lending/repay', {
        userAddress: VALID_USER_ADDRESS,
        amount: I128_OVERFLOW,
      });

      expect(response.status).toBe(400);
    });
  });

  describe('Withdraw Validation Endpoint (/api/lending/withdraw)', () => {
    it('should reject empty request body', async () => {
      const response = await postLending('/api/lending/withdraw', {});

      expect(response.status).toBe(400);
      expect(response.body.success).toBe(false);
      expect(mockStellarService.buildWithdrawTransaction).not.toHaveBeenCalled();
    });

    it('should validate and forward valid withdraw request', async () => {
      const response = await postLending('/api/lending/withdraw', {
        userAddress: VALID_USER_ADDRESS,
        assetAddress: VALID_ASSET_ADDRESS,
        amount: '100000',
      });

      expect(response.status).toBe(200);
      expect(response.body).toBe('mock_withdraw_tx');
      expect(mockStellarService.buildWithdrawTransaction).toHaveBeenCalledWith(
        VALID_USER_ADDRESS,
        VALID_ASSET_ADDRESS,
        '100000'
      );
    });

    it('should reject a userSecret field in withdraw request', async () => {
      const response = await postLending('/api/lending/withdraw', {
        userAddress: VALID_USER_ADDRESS,
        amount: '100000',
        userSecret: VALID_USER_SECRET,
      });

      expect(response.status).toBe(400);
      expect(response.body.error).toContain('userSecret');
      expect(mockStellarService.buildWithdrawTransaction).not.toHaveBeenCalled();
    });
  });

  describe('Adverse Conditions: Retries, Concurrency, and Determinism', () => {
    it('should produce deterministic rejection across repeated retries with identical invalid payload', async () => {
      const invalidPayload = {
        userAddress: 'invalid_address',
        amount: '-10',
      };

      const responses = await Promise.all(
        Array.from({ length: 5 }, () =>
          postLending('/api/lending/deposit', invalidPayload)
        )
      );

      const firstStatus = responses[0].status;
      const firstError = responses[0].body.error;

      expect(firstStatus).toBe(400);
      for (const res of responses) {
        expect(res.status).toBe(firstStatus);
        expect(res.body.error).toBe(firstError);
      }
      expect(mockStellarService.buildDepositTransaction).not.toHaveBeenCalled();
    });

    it('should produce deterministic success across repeated retries with identical valid payload', async () => {
      const validPayload = {
        userAddress: VALID_USER_ADDRESS,
        amount: '1000000',
      };

      const responses = await Promise.all(
        Array.from({ length: 5 }, () =>
          postLending('/api/lending/deposit', validPayload)
        )
      );

      for (const res of responses) {
        expect(res.status).toBe(200);
        expect(res.body).toBe('mock_deposit_tx');
      }
      expect(mockStellarService.buildDepositTransaction).toHaveBeenCalledTimes(5);
    });

    it('should execute concurrent mixed valid and invalid requests in complete isolation', async () => {
      const validPayload = {
        userAddress: VALID_USER_ADDRESS,
        amount: '1000000',
      };
      const invalidPayload = {
        userAddress: 'bad_address',
        amount: '0',
      };

      const requests = Array.from({ length: 20 }, (_, idx) => {
        const isValid = idx % 2 === 0;
        return postLending('/api/lending/deposit', isValid ? validPayload : invalidPayload)
          .then(res => ({ idx, isValid, status: res.status, body: res.body }));
      });

      const results = await Promise.all(requests);

      for (const r of results) {
        if (r.isValid) {
          expect(r.status).toBe(200);
          expect(r.body).toBe('mock_deposit_tx');
        } else {
          expect(r.status).toBe(400);
          expect(r.body.error).toContain('userAddress');
        }
      }

      // Exactly 10 valid requests reached the controller
      expect(mockStellarService.buildDepositTransaction).toHaveBeenCalledTimes(10);
    });
  });

  describe('Exported Validation Arrays Compatibility', () => {
    it('should export depositValidation, borrowValidation, repayValidation, withdrawValidation arrays', () => {
      expect(Array.isArray(depositValidation)).toBe(true);
      expect(depositValidation.length).toBe(1);
      expect(typeof depositValidation[0]).toBe('function');

      expect(Array.isArray(borrowValidation)).toBe(true);
      expect(borrowValidation.length).toBe(1);
      expect(typeof borrowValidation[0]).toBe('function');

      expect(Array.isArray(repayValidation)).toBe(true);
      expect(repayValidation.length).toBe(1);
      expect(typeof repayValidation[0]).toBe('function');

      expect(Array.isArray(withdrawValidation)).toBe(true);
      expect(withdrawValidation.length).toBe(1);
      expect(typeof withdrawValidation[0]).toBe('function');
    });

    it('should export lendingRequestSchema and validators', () => {
      expect(lendingRequestSchema).toBeDefined();
      expect(typeof lendingRequestSchema.parse).toBe('function');
      expect(I128String).toBeDefined();
      expect(PositiveI128String).toBeDefined();
      expect(StellarAddress).toBeDefined();
    });

    it('should reject zero amount', async () => {
      const response = await postLending('/api/lending/withdraw', {
        userAddress: VALID_USER_ADDRESS,
        amount: '0',
      });

      expect(response.status).toBe(400);
    });
  });

  describe('Authorization credential and normalization regressions', () => {
    it('rejects a non-string userSecret credential without leaking its value', async () => {
      const response = await postLending('/api/lending/deposit', {
        userAddress: VALID_USER_ADDRESS,
        amount: '1000000',
        userSecret: 123456789,
      });

      expect(response.status).toBe(400);
      expect(response.body.error).toContain('userSecret');
      // Credential values must never be echoed back to the caller.
      expect(JSON.stringify(response.body)).not.toContain('123456789');
      expect(mockStellarService.buildDepositTransaction).not.toHaveBeenCalled();
    });

    it('trims surrounding whitespace from userAddress and amount before forwarding', async () => {
      const response = await postLending('/api/lending/deposit', {
        userAddress: `  ${VALID_USER_ADDRESS}  `,
        amount: ' 1000000 ',
      });

      expect(response.status).toBe(200);
      expect(mockStellarService.buildDepositTransaction).toHaveBeenCalledWith(
        VALID_USER_ADDRESS,
        undefined,
        '1000000'
      );
    });

    it('rejects a null assetAddress', async () => {
      const response = await postLending('/api/lending/deposit', {
        userAddress: VALID_USER_ADDRESS,
        assetAddress: null,
        amount: '1000000',
      });

      expect(response.status).toBe(400);
      expect(response.body.error).toContain('assetAddress');
      expect(mockStellarService.buildDepositTransaction).not.toHaveBeenCalled();
    });
  });
});

describe('Hook HMAC Validation', () => {
  const mockReq = {
    headers: {},
    body: {},
    rawBody: '{}',
  } as any;
  const mockRes = {} as any;
  const next = jest.fn();

  beforeEach(() => {
    process.env.STELLAR_API_HOOK_SECRET = 'validation-hook-secret';
  });

  it('rejects missing hook headers', () => {
    jest.isolateModules(() => {
      const { verifyHookHmac } = require('../middleware/auth');
      expect(() => verifyHookHmac(mockReq, mockRes, next)).toThrow(
        'Hook signature and timestamp headers are required'
      );
    });
  });

  it('rejects invalid hook timestamp', () => {
    jest.isolateModules(() => {
      const { verifyHookHmac } = require('../middleware/auth');
      const req = {
        headers: {
          'x-hook-timestamp': 'not-a-number',
          'x-hook-signature': 'abcd',
        },
        body: {},
        rawBody: '{}',
      } as any;

      expect(() => verifyHookHmac(req, mockRes, next)).toThrow(
        'Invalid hook timestamp'
      );
    });
  });

  it('rejects a stale hook timestamp outside the replay window', () => {
    jest.isolateModules(() => {
      const { verifyHookHmac } = require('../middleware/auth');
      const staleTimestamp = String(Date.now() - 3600 * 1000);
      const req = {
        headers: {
          'x-hook-timestamp': staleTimestamp,
          'x-hook-signature': 'abcd',
        },
        body: {},
        rawBody: '{}',
      } as any;

      expect(() => verifyHookHmac(req, mockRes, next)).toThrow();
    });
  });

  it('accepts a valid hook signature and rejects a tampered body', () => {
    jest.isolateModules(() => {
      const { verifyHookHmac } = require('../middleware/auth');
      const secret = process.env.STELLAR_API_HOOK_SECRET as string;
      const timestamp = String(Date.now());
      const rawBody = JSON.stringify({ event: 'deposit', amount: '1000000' });
      const signature = crypto
        .createHmac('sha256', secret)
        .update(`${timestamp}.${rawBody}`)
        .digest('hex');

      const validReq = {
        headers: {
          'x-hook-timestamp': timestamp,
          'x-hook-signature': signature,
        },
        body: JSON.parse(rawBody),
        rawBody,
      } as any;
      expect(() => verifyHookHmac(validReq, mockRes, next)).not.toThrow();

      const tamperedReq = {
        ...validReq,
        rawBody: JSON.stringify({ event: 'deposit', amount: '9999999' }),
      } as any;
      expect(() => verifyHookHmac(tamperedReq, mockRes, next)).toThrow();
    });
  });
});

describe('validateBody error shaping', () => {
  const makeRes = () => ({}) as any;

  it('labels a root-level schema failure as "body"', () => {
    const next = jest.fn();
    // A non-object payload produces a Zod issue with an empty path, which must
    // still be reported with a usable field label.
    validateBody(lendingRequestSchema)(
      { body: 'not-an-object' } as any,
      makeRes(),
      next
    );

    const error = next.mock.calls[0][0];
    expect(error).toBeInstanceOf(ValidationError);
    expect(error.message).toMatch(/^body: /);
  });

  it('reports the dotted path for a nested field failure', () => {
    const next = jest.fn();

    validateBody(lendingRequestSchema)(
      { body: { userAddress: VALID_USER_ADDRESS, amount: '1', userSecret: 's', assetAddress: 'bad' } } as any,
      makeRes(),
      next
    );

    expect(next.mock.calls[0][0].message).toMatch(/assetAddress: /);
  });

  it('passes a non-Zod failure straight through', () => {
    const next = jest.fn();
    const boom = new Error('schema exploded');
    const exploding = {
      parse: () => {
        throw boom;
      },
    };

    validateBody(exploding as any)({ body: {} } as any, makeRes(), next);

    expect(next).toHaveBeenCalledWith(boom);
  });
});

describe('Prepare-and-Submit Schema Validation', () => {
  it('lendingRequestSchema accepts { userAddress, assetAddress?, amount } without userSecret', () => {
    const res = lendingRequestSchema.safeParse({
      userAddress: VALID_USER_ADDRESS,
      assetAddress: VALID_ASSET_ADDRESS,
      amount: '1000000',
    });
    expect(res.success).toBe(true);
  });

  it('lendingRequestSchema rejects requests containing userSecret', () => {
    const res = lendingRequestSchema.safeParse({
      userAddress: VALID_USER_ADDRESS,
      amount: '1000000',
      userSecret: VALID_USER_SECRET,
    });
    expect(res.success).toBe(false);
  });

  it('submitRequestSchema accepts non-empty xdr and rejects empty or unknown fields', () => {
    expect(submitRequestSchema.safeParse({ xdr: 'AAAA...' }).success).toBe(true);
    expect(submitRequestSchema.safeParse({}).success).toBe(false);
    expect(submitRequestSchema.safeParse({ xdr: '   ' }).success).toBe(false);
    expect(submitRequestSchema.safeParse({ xdr: 'AAAA...', userSecret: 'S...' }).success).toBe(false);
  });
});
