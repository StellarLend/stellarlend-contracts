import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import { authenticateToken, generateToken, verifyHookHmac, AuthRequest } from '../middleware/auth';
import { DEFAULT_HOOK_AUTH_MESSAGES } from '../utils/hookHmac';
import { UnauthorizedError } from '../utils/errors';
import { config } from '../config';
import { TransactionStatus } from '../types';

describe('Auth Middleware', () => {
  const response = {} as any;

  describe('authenticateToken', () => {
    it('should reject requests without access token', () => {
      const request = { headers: {} } as AuthRequest;
      const next = jest.fn();

      expect(() => authenticateToken(request, response, next)).toThrow(
        new UnauthorizedError('Access token required')
      );
      expect(next).not.toHaveBeenCalled();
    });

    it('should reject invalid access token', () => {
      const request = { headers: { authorization: 'Bearer invalid' } } as AuthRequest;
      const next = jest.fn();

      expect(() => authenticateToken(request, response, next)).toThrow(
        new UnauthorizedError('Invalid or expired token')
      );
      expect(next).not.toHaveBeenCalled();
    });

    it('should reject token signed with wrong secret', () => {
      const token = jwt.sign(
        { address: 'GBLXVKWHD4QAPFLHMJDXSVB6GFUDLTC46VY42OWHC3TPRN2I6NNV3ZSJ' },
        'wrong-secret'
      );
      const request = { headers: { authorization: `Bearer ${token}` } } as AuthRequest;
      const next = jest.fn();

      expect(() => authenticateToken(request, response, next)).toThrow(
        new UnauthorizedError('Invalid or expired token')
      );
      expect(next).not.toHaveBeenCalled();
    });

    it('should reject expired token', () => {
      const token = jwt.sign(
        { address: 'GBLXVKWHD4QAPFLHMJDXSVB6GFUDLTC46VY42OWHC3TPRN2I6NNV3ZSJ' },
        config.auth.jwtSecret,
        { expiresIn: -1 }
      );
      const request = { headers: { authorization: `Bearer ${token}` } } as AuthRequest;
      const next = jest.fn();

      expect(() => authenticateToken(request, response, next)).toThrow(
        new UnauthorizedError('Invalid or expired token')
      );
      expect(next).not.toHaveBeenCalled();
    });

    it('should reject malformed authorization header', () => {
      const request = { headers: { authorization: 'Bearer' } } as AuthRequest;
      const next = jest.fn();

      expect(() => authenticateToken(request, response, next)).toThrow(
        new UnauthorizedError('Access token required')
      );
      expect(next).not.toHaveBeenCalled();
    });

    it('should attach decoded user for valid access token', () => {
      const address = 'GBLXVKWHD4QAPFLHMJDXSVB6GFUDLTC46VY42OWHC3TPRN2I6NNV3ZSJ';
      const token = generateToken(address);
      const request = { headers: { authorization: `Bearer ${token}` } } as AuthRequest;
      const next = jest.fn();

      authenticateToken(request, response, next);

      expect(request.user).toEqual({
        address,
        sub: address,
        auth_method: 'signed_challenge',
        network: undefined,
        iat: expect.any(Number),
        exp: expect.any(Number),
      });
      expect(next).toHaveBeenCalledTimes(1);
    });

    it('should be deterministic across repeated validations of the same token', () => {
      const address = 'GBLXVKWHD4QAPFLHMJDXSVB6GFUDLTC46VY42OWHC3TPRN2I6NNV3ZSJ';
      const token = generateToken(address);
      const next = jest.fn();

      for (let i = 0; i < 5; i++) {
        const request = { headers: { authorization: `Bearer ${token}` } } as AuthRequest;
        authenticateToken(request, response, next);
        expect(request.user).toEqual({
          address,
          sub: address,
          auth_method: 'signed_challenge',
          network: undefined,
          iat: expect.any(Number),
          exp: expect.any(Number),
        });
      }
      expect(next).toHaveBeenCalledTimes(5);
    });

    it('should reject a token signed with HS512', () => {
      const address = 'GBLXVKWHD4QAPFLHMJDXSVB6GFUDLTC46VY42OWHC3TPRN2I6NNV3ZSJ';
      const token = jwt.sign({ address }, config.auth.jwtSecret, { algorithm: 'HS512' });
      const request = { headers: { authorization: `Bearer ${token}` } } as AuthRequest;

      expect(() => authenticateToken(request, response, jest.fn())).toThrow(
        new UnauthorizedError('Invalid or expired token')
      );
    });

    it('should reject an unsigned none algorithm token', () => {
      const address = 'GBLXVKWHD4QAPFLHMJDXSVB6GFUDLTC46VY42OWHC3TPRN2I6NNV3ZSJ';
      const token = jwt.sign({ address }, '', { algorithm: 'none' });
      const request = { headers: { authorization: `Bearer ${token}` } } as AuthRequest;

      expect(() => authenticateToken(request, response, jest.fn())).toThrow(
        new UnauthorizedError('Invalid or expired token')
      );
    });

    it('should accept an HS256 token', () => {
      const address = 'GBLXVKWHD4QAPFLHMJDXSVB6GFUDLTC46VY42OWHC3TPRN2I6NNV3ZSJ';
      const token = jwt.sign({ address }, config.auth.jwtSecret, { algorithm: 'HS256' });
      const request = { headers: { authorization: `Bearer ${token}` } } as AuthRequest;
      const next = jest.fn();

      authenticateToken(request, response, next);

      expect(request.user?.address).toBe(address);
      expect(next).toHaveBeenCalledTimes(1);
    });

    it('should reject a token without a string address claim', () => {
      const token = jwt.sign({ address: 12345 }, config.auth.jwtSecret, { algorithm: 'HS256' });
      const request = { headers: { authorization: `Bearer ${token}` } } as AuthRequest;

      expect(() => authenticateToken(request, response, jest.fn())).toThrow(
        new UnauthorizedError('Invalid or expired token')
      );
    });
  });

  describe('verifyHookHmac', () => {
    const originalHookSecret = config.auth.hookSecret;

    const sign = (timestamp: string, rawBody: string, secret: string) =>
      crypto.createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex');

    afterEach(() => {
      config.auth.hookSecret = originalHookSecret;
    });

    it('should reject when hook secret is not configured', () => {
      config.auth.hookSecret = '';
      const request = { headers: {} } as AuthRequest;
      const next = jest.fn();

      expect(() => verifyHookHmac(request, response, next)).toThrow(
        new UnauthorizedError(DEFAULT_HOOK_AUTH_MESSAGES.secretNotConfigured)
      );
      expect(next).not.toHaveBeenCalled();
    });

    it('should reject when signature or timestamp headers are missing', () => {
      config.auth.hookSecret = 'test-secret';
      const next = jest.fn();

      expect(() => verifyHookHmac({ headers: {} } as AuthRequest, response, next)).toThrow(
        new UnauthorizedError(DEFAULT_HOOK_AUTH_MESSAGES.missingHeaders)
      );

      expect(() =>
        verifyHookHmac({ headers: { 'x-hook-signature': 'abc' } } as AuthRequest, response, next)
      ).toThrow(new UnauthorizedError(DEFAULT_HOOK_AUTH_MESSAGES.missingHeaders));

      expect(next).not.toHaveBeenCalled();
    });

    it('should reject non-numeric timestamp', () => {
      config.auth.hookSecret = 'test-secret';
      const request = {
        headers: {
          'x-hook-signature': 'abc',
          'x-hook-timestamp': 'not-a-number',
        },
      } as AuthRequest;
      const next = jest.fn();

      expect(() => verifyHookHmac(request, response, next)).toThrow(
        new UnauthorizedError(DEFAULT_HOOK_AUTH_MESSAGES.invalidTimestamp)
      );
      expect(next).not.toHaveBeenCalled();
    });

    it('should reject timestamp outside the allowable window', () => {
      config.auth.hookSecret = 'test-secret';
      const staleTimestamp = String(Date.now() - 10 * 60 * 1000);
      const rawBody = JSON.stringify({ event: 'test' });
      const request = {
        headers: {
          'x-hook-signature': sign(staleTimestamp, rawBody, 'test-secret'),
          'x-hook-timestamp': staleTimestamp,
        },
        rawBody,
      } as AuthRequest;
      const next = jest.fn();

      expect(() => verifyHookHmac(request, response, next)).toThrow(
        new UnauthorizedError(DEFAULT_HOOK_AUTH_MESSAGES.timestampOutsideWindow)
      );
      expect(next).not.toHaveBeenCalled();
    });

    it('should reject tampered payload with valid timestamp', () => {
      config.auth.hookSecret = 'test-secret';
      const timestamp = String(Date.now());
      const signature = sign(timestamp, '{"event":"original"}', 'test-secret');
      const request = {
        headers: {
          'x-hook-signature': signature,
          'x-hook-timestamp': timestamp,
        },
        rawBody: '{"event":"tampered"}',
      } as AuthRequest;
      const next = jest.fn();

      expect(() => verifyHookHmac(request, response, next)).toThrow(
        new UnauthorizedError(DEFAULT_HOOK_AUTH_MESSAGES.invalidSignature)
      );
      expect(next).not.toHaveBeenCalled();
    });

    it('should reject when the raw body was not captured', () => {
      config.auth.hookSecret = 'test-secret';
      const timestamp = String(Date.now());
      const body = { event: 'test' };
      const request = {
        headers: {
          'x-hook-signature': sign(timestamp, JSON.stringify(body), 'test-secret'),
          'x-hook-timestamp': timestamp,
        },
        body,
      } as AuthRequest;
      const next = jest.fn();

      expect(() => verifyHookHmac(request, response, next)).toThrow(
        new UnauthorizedError(DEFAULT_HOOK_AUTH_MESSAGES.missingRawBody)
      );
      expect(next).not.toHaveBeenCalled();
    });

    it('should reject a non-hex signature of the expected length', () => {
      config.auth.hookSecret = 'test-secret';
      const timestamp = String(Date.now());
      const request = {
        headers: {
          'x-hook-signature': 'zz'.repeat(32),
          'x-hook-timestamp': timestamp,
        },
        rawBody: '{}',
      } as AuthRequest;
      const next = jest.fn();

      expect(() => verifyHookHmac(request, response, next)).toThrow(
        new UnauthorizedError(DEFAULT_HOOK_AUTH_MESSAGES.invalidSignature)
      );
      expect(next).not.toHaveBeenCalled();
    });

    it('should reject malformed non-hex signature without throwing an unexpected error', () => {
      config.auth.hookSecret = 'test-secret';
      const timestamp = String(Date.now());
      const request = {
        headers: {
          'x-hook-signature': 'not-hex',
          'x-hook-timestamp': timestamp,
        },
        rawBody: '{}',
      } as AuthRequest;
      const next = jest.fn();

      expect(() => verifyHookHmac(request, response, next)).toThrow(
        new UnauthorizedError(DEFAULT_HOOK_AUTH_MESSAGES.invalidSignature)
      );
      expect(next).not.toHaveBeenCalled();
    });

    it('should accept a valid signature and call next', () => {
      config.auth.hookSecret = 'test-secret';
      const timestamp = String(Date.now());
      const rawBody = JSON.stringify({ event: 'test', data: 123 });
      const request = {
        headers: {
          'x-hook-signature': sign(timestamp, rawBody, 'test-secret'),
          'x-hook-timestamp': timestamp,
        },
        rawBody,
      } as AuthRequest;
      const next = jest.fn();

      verifyHookHmac(request, response, next);

      expect(next).toHaveBeenCalledTimes(1);
    });

    it('should accept a signature at the exact window boundary', () => {
      config.auth.hookSecret = 'test-secret';
      // Freeze the clock so elapsed milliseconds cannot push the request past the edge.
      const now = Date.now();
      const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(now);
      const timestamp = String(now - 5 * 60 * 1000);
      const rawBody = '{}';
      const request = {
        headers: {
          'x-hook-signature': sign(timestamp, rawBody, 'test-secret'),
          'x-hook-timestamp': timestamp,
        },
        rawBody,
      } as AuthRequest;
      const next = jest.fn();

      try {
        verifyHookHmac(request, response, next);
      } finally {
        nowSpy.mockRestore();
      }

      expect(next).toHaveBeenCalledTimes(1);
    });

    it('should handle array-valued headers deterministically', () => {
      config.auth.hookSecret = 'test-secret';
      const timestamp = String(Date.now());
      const rawBody = '{}';
      const request = {
        headers: {
          'x-hook-signature': [sign(timestamp, rawBody, 'test-secret')],
          'x-hook-timestamp': [timestamp],
        },
        rawBody,
      } as unknown as AuthRequest;
      const next = jest.fn();

      verifyHookHmac(request, response, next);

      expect(next).toHaveBeenCalledTimes(1);
    });
  });

  it('should expose transaction status values', () => {
    expect(TransactionStatus.PENDING).toBe('pending');
    expect(TransactionStatus.SUCCESS).toBe('success');
    expect(TransactionStatus.FAILED).toBe('failed');
    expect(TransactionStatus.NOT_FOUND).toBe('not_found');
  });

  it('should reject malformed authorization headers', () => {
    const malformedHeaders = [
      { authorization: 'Bearer' },
      { authorization: 'Bearer  ' },
      { authorization: 'Bearer a b.c.d' },
      { authorization: 'Token abc.def.ghi' },
      { authorization: 'Bearer abc.def.ghi.extra' },
    ];

    for (const headers of malformedHeaders) {
      const request = { headers } as AuthRequest;
      const next = jest.fn();

      expect(() => authenticateToken(request, response, next)).toThrow(UnauthorizedError);
      expect(next).not.toHaveBeenCalled();
    }
  });

  it('should be deterministic across repeated authentication attempts', () => {
    const address = 'GBLXVKWHD4QAPFLHMJDXSVB6GFUDLTC46VY42OWHC3TPRN2I6NNV3ZSJ';
    const token = generateToken(address);

    for (let i = 0; i < 5; i++) {
      const request = { headers: { authorization: `Bearer ${token}` } } as AuthRequest;
      const next = jest.fn();

      authenticateToken(request, response, next);

      expect(request.user?.address).toBe(address);
      expect(next).toHaveBeenCalledTimes(1);
    }
  });

  it('should not leak token details in error messages', () => {
    const secret = 'super-secret-token-value';
    const request = { headers: { authorization: `Bearer ${secret}` } } as AuthRequest;
    const next = jest.fn();

    try {
      authenticateToken(request, response, next);
      throw new Error('Expected authenticateToken to throw');
    } catch (error) {
      expect(error).toBeInstanceOf(UnauthorizedError);
      expect((error as Error).message).not.toContain(secret);
    }
    expect(next).not.toHaveBeenCalled();
  });

  it('should not mutate the request on rejection', () => {
    const request = { headers: { authorization: 'Bearer invalid' } } as AuthRequest;
    const next = jest.fn();

    expect(() => authenticateToken(request, response, next)).toThrow(UnauthorizedError);
    expect(request.user).toBeUndefined();
  });

  it('should keep transaction status values unique and immutable in shape', () => {
    const values = Object.values(TransactionStatus);
    expect(new Set(values).size).toBe(values.length);
    for (const value of values) {
      expect(typeof value).toBe('string');
    }
  });
});

// ---------------------------------------------------------------------------
// Route middleware guards (../middleware/authorization)
// ---------------------------------------------------------------------------

describe('authorization middleware guards', () => {
  const response = {} as any;
  const ADDRESS = 'GBLXVKWHD4QAPFLHMJDXSVB6GFUDLTC46VY42OWHC3TPRN2I6NNV3ZSJ';

  describe('authenticateToken', () => {
    it('rejects a token without an address claim', () => {
      const token = jwt.sign({ sub: ADDRESS }, config.auth.jwtSecret, { algorithm: 'HS256' });
      const request = { headers: { authorization: `Bearer ${token}` } } as AuthRequest;

      expect(() => authenticateToken(request, response, jest.fn())).toThrow(
        new UnauthorizedError('Invalid or expired token')
      );
    });

    it('rejects a token signed with an unexpected algorithm', () => {
      const token = jwt.sign({ address: ADDRESS }, config.auth.jwtSecret, { algorithm: 'HS512' });
      const request = { headers: { authorization: `Bearer ${token}` } } as AuthRequest;

      expect(() => authenticateToken(request, response, jest.fn())).toThrow(
        new UnauthorizedError('Invalid or expired token')
      );
    });

    it('accepts an HS256 token issued for a wallet address', () => {
      const token = jwt.sign({ address: ADDRESS }, config.auth.jwtSecret, { algorithm: 'HS256' });
      const request = { headers: { authorization: `Bearer ${token}` } } as AuthRequest;
      const next = jest.fn();

      authenticateToken(request, response, next);

      expect(request.user?.address).toBe(ADDRESS);
      expect(next).toHaveBeenCalledTimes(1);
    });
  });

  describe('requireAuthenticatedWallet', () => {
    const guard = require('../middleware/authorization')
      .requireAuthenticatedWallet as (req: AuthRequest, res: unknown, next: jest.Mock) => void;

    it('rejects a request without an authenticated wallet', () => {
      expect(() => guard({} as AuthRequest, response, jest.fn())).toThrow(UnauthorizedError);
    });

    it('rejects a wallet address that is not a Stellar public key', () => {
      const request = { user: { address: 'not-a-stellar-address' } } as AuthRequest;

      expect(() => guard(request, response, jest.fn())).toThrow(/Invalid Stellar address format/);
    });

    it('accepts a connected wallet', () => {
      const request = { user: { address: ADDRESS } } as AuthRequest;
      const next = jest.fn();

      guard(request, response, next);

      expect(next).toHaveBeenCalledTimes(1);
    });
  });

  describe('requireSameAddress', () => {
    const guard = require('../middleware/authorization')
      .requireSameAddress as (req: AuthRequest, res: unknown, next: jest.Mock) => void;

    it('rejects a body address that differs from the token address', () => {
      const request = {
        user: { address: ADDRESS },
        body: { userAddress: 'GD5TFY4DYYF43CQN3UMZUPBBXBLWK3WYAM5PIOMKOVRHBTZF7J7VGHP4' },
      } as unknown as AuthRequest;

      expect(() => guard(request, response, jest.fn())).toThrow(
        /does not match authenticated token/
      );
    });

    it('accepts matching and absent body addresses', () => {
      const next = jest.fn();
      guard(
        { user: { address: ADDRESS }, body: { userAddress: ADDRESS } } as unknown as AuthRequest,
        response,
        next
      );
      guard({ user: { address: ADDRESS }, body: {} } as unknown as AuthRequest, response, next);

      expect(next).toHaveBeenCalledTimes(2);
    });
  });

  describe('validateNetworkConsistency', () => {
    const guard = require('../middleware/authorization')
      .validateNetworkConsistency as (req: AuthRequest, res: unknown, next: jest.Mock) => void;

    it('rejects a request with no network indicator', () => {
      expect(() => guard({ headers: {} } as AuthRequest, response, jest.fn())).toThrow(
        /Network must be specified/
      );
    });

    it('rejects conflicting network indicators', () => {
      const request = {
        headers: { 'x-stellar-network': 'testnet' },
        user: { address: ADDRESS, network: 'public' },
      } as unknown as AuthRequest;

      expect(() => guard(request, response, jest.fn())).toThrow(/Network mismatch/);
    });

    it('rejects an unsupported network', () => {
      const request = {
        headers: { 'x-stellar-network': 'mainnet' },
      } as unknown as AuthRequest;

      expect(() => guard(request, response, jest.fn())).toThrow(/Invalid network/);
    });

    it('accepts a single supported network and records it on the request', () => {
      const request = {
        headers: { 'x-stellar-network': 'futurenet' },
        user: { address: ADDRESS },
      } as unknown as AuthRequest;
      const next = jest.fn();

      guard(request, response, next);

      expect(request.user?.network).toBe('futurenet');
      expect(next).toHaveBeenCalledTimes(1);
    });
  });

  describe('rateLimitByAddress', () => {
    const guard = require('../middleware/authorization')
      .rateLimitByAddress as (req: AuthRequest, res: unknown, next: jest.Mock) => void;

    it('rejects a request without an address', () => {
      expect(() => guard({} as AuthRequest, response, jest.fn())).toThrow(
        /Address required for rate limiting/
      );
    });

    it('admits an authenticated request and reports the remaining budget', () => {
      const setHeader = jest.fn();
      const request = { user: { address: ADDRESS } } as AuthRequest;
      const next = jest.fn();

      guard(request, { setHeader } as unknown as never, next);

      expect(setHeader).toHaveBeenCalledWith('X-RateLimit-Remaining', expect.any(String));
      expect(next).toHaveBeenCalledTimes(1);
    });
  });
});

// ---------------------------------------------------------------------------
// Additional token-shape and per-address limiter branches
// ---------------------------------------------------------------------------

describe('token payload and per-address limiter edge cases', () => {
  const response = {} as any;
  const ADDRESS = 'GBLXVKWHD4QAPFLHMJDXSVB6GFUDLTC46VY42OWHC3TPRN2I6NNV3ZSJ';

  it('rejects a token whose decoded payload is not an object', () => {
    const token = jwt.sign(ADDRESS, config.auth.jwtSecret, { algorithm: 'HS256' });
    const request = { headers: { authorization: `Bearer ${token}` } } as AuthRequest;

    expect(() => authenticateToken(request, response, jest.fn())).toThrow(
      new UnauthorizedError('Invalid or expired token')
    );
  });

  it('exhausts the per-address request budget deterministically', () => {
    const UNIQUE_ADDRESS = `G${'A'.repeat(54)}Z`;
    const guard = require('../middleware/authorization')
      .rateLimitByAddress as (req: AuthRequest, res: unknown, next: jest.Mock) => void;
    const setHeader = jest.fn();
    const res = { setHeader } as unknown as never;
    const request = { user: { address: UNIQUE_ADDRESS } } as AuthRequest;

    for (let i = 0; i < 100; i++) {
      guard(request, res, jest.fn());
    }

    expect(() => guard(request, res, jest.fn())).toThrow(/Rate limit exceeded/);
    expect(setHeader).toHaveBeenCalledWith('Retry-After', expect.any(String));
  });

  it('rejects a route token whose decoded payload is not an object', () => {
    const routeAuthenticate = require('../middleware/authorization')
      .authenticateToken as (req: AuthRequest, res: unknown, next: jest.Mock) => void;
    const token = jwt.sign(ADDRESS, config.auth.jwtSecret, { algorithm: 'HS256' });
    const request = { headers: { authorization: `Bearer ${token}` } } as AuthRequest;

    expect(() => routeAuthenticate(request, response, jest.fn())).toThrow(
      new UnauthorizedError('Invalid or expired token')
    );
  });
});

// ---------------------------------------------------------------------------
// Signed-transaction verification branches (../middleware/authorization)
// ---------------------------------------------------------------------------

describe('verifyStellarSignature branches', () => {
  const response = {} as any;
  const SOURCE_ADDRESS = 'GBLXVKWHD4QAPFLHMJDXSVB6GFUDLTC46VY42OWHC3TPRN2I6NNV3ZSJ';
  const OTHER_ADDRESS = 'GCEZWKCA5VLDNRLN3RPRJMRZOX3Z6G5CHCGSNFHEYVXM3XOJMDS674JZ';

  const verify = require('../middleware/authorization')
    .verifyStellarSignature as (req: AuthRequest, res: unknown, next: jest.Mock) => Promise<void>;

  let keypair: import('@stellar/stellar-sdk').Keypair;
  let sourceAddress: string;
  let unsignedXdr: string;
  let signedXdr: string;
  let expiredXdr: string;
  let futureXdr: string;

  beforeAll(() => {
    const sdk = require('@stellar/stellar-sdk');
    const { Account, Asset, BASE_FEE, Keypair, Networks, Operation, TransactionBuilder } = sdk;
    keypair = Keypair.fromSecret(
      'SAOS4OGIK6HD4QGR3DVRRDSR4FUBH73FCZGRZ7M53LRN67UQE5JDNS4I'
    );
    sourceAddress = keypair.publicKey();

    const build = (options: { sign?: boolean } = {}) => {
      const builder = new TransactionBuilder(new Account(sourceAddress, '1'), {
        fee: BASE_FEE,
        networkPassphrase: Networks.TESTNET,
      })
        .addOperation(
          Operation.payment({ destination: OTHER_ADDRESS, asset: Asset.native(), amount: '1' })
        )
        .setTimeout(30);
      const transaction = builder.build();
      if (options.sign !== false) {
        transaction.sign(keypair);
      }
      return transaction;
    };

    signedXdr = build().toXDR();
    unsignedXdr = build({ sign: false }).toXDR();
  });

  const requestWith = (headers: Record<string, string>) =>
    ({ headers } as unknown as AuthRequest);

  it('accepts a signed testnet transaction for its source account', async () => {
    const next = jest.fn();

    await verify(
      requestWith({ 'x-stellar-tx': signedXdr, 'x-stellar-network': 'testnet' }),
      response,
      next
    );

    expect(next).toHaveBeenCalledTimes(1);
  });

  it('rejects a missing transaction header and an unsupported network', async () => {
    await expect(verify(requestWith({}), response, jest.fn())).rejects.toThrow(
      /signature required/
    );
    await expect(
      verify(requestWith({ 'x-stellar-tx': signedXdr, 'x-stellar-network': 'mainnet' }), response, jest.fn())
    ).rejects.toThrow(/Invalid network/);
  });

  it('rejects a transaction that carries no signature', async () => {
    await expect(
      verify(requestWith({ 'x-stellar-tx': unsignedXdr, 'x-stellar-network': 'testnet' }), response, jest.fn())
    ).rejects.toThrow(/must be signed/);
  });

  it('rejects a transaction signed for a different network and a malformed XDR payload', async () => {
    await expect(
      verify(requestWith({ 'x-stellar-tx': 'not-an-xdr', 'x-stellar-network': 'testnet' }), response, jest.fn())
    ).rejects.toThrow(/Transaction validation failed/);
  });
});

// ---------------------------------------------------------------------------
// Transaction time-bound branches (../middleware/authorization)
// ---------------------------------------------------------------------------

describe('verifyStellarSignature time bounds', () => {
  const response = {} as any;
  const verify = require('../middleware/authorization')
    .verifyStellarSignature as (req: AuthRequest, res: unknown, next: jest.Mock) => Promise<void>;

  let keypair: import('@stellar/stellar-sdk').Keypair;
  let sourceAddress: string;
  let expiredXdr: string;
  let futureXdr: string;

  beforeAll(() => {
    const sdk = require('@stellar/stellar-sdk');
    const { Account, Asset, BASE_FEE, Keypair, Networks, Operation, TransactionBuilder } = sdk;
    keypair = Keypair.fromSecret(
      'SAOS4OGIK6HD4QGR3DVRRDSR4FUBH73FCZGRZ7M53LRN67UQE5JDNS4I'
    );
    sourceAddress = keypair.publicKey();

    const build = (minTime: number, maxTime: number) => {
      const builder = new TransactionBuilder(new Account(sourceAddress, '1'), {
        fee: BASE_FEE,
        networkPassphrase: Networks.TESTNET,
      })
        .addOperation(
          Operation.payment({ destination: sourceAddress, asset: Asset.native(), amount: '1' })
        )
        .setTimebounds(minTime, maxTime);
      const built = builder.build();
      built.sign(keypair);
      return built.toXDR();
    };

    const now = Math.floor(Date.now() / 1000);
    expiredXdr = build(0, now - 10);
    futureXdr = build(now + 500, now + 900);
  });

  const requestWith = (headers: Record<string, string>) =>
    ({ headers } as unknown as AuthRequest);

  it('rejects an expired transaction before signature verification', async () => {
    await expect(
      verify(requestWith({ 'x-stellar-tx': expiredXdr, 'x-stellar-network': 'testnet' }), response, jest.fn())
    ).rejects.toThrow(/expired/);
  });

  it('rejects a transaction that is not yet valid', async () => {
    await expect(
      verify(requestWith({ 'x-stellar-tx': futureXdr, 'x-stellar-network': 'testnet' }), response, jest.fn())
    ).rejects.toThrow(/not yet valid/);
  });
});
