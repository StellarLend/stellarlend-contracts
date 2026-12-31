/**
 * Tests for the signed-challenge auth flow (issue #2615).
 */

// Mock the lending controller and stellar service so the test doesn't
// require a live RPC connection (same pattern as app.test.ts).
jest.mock('../controllers/lending.controller', () => ({
  deposit: jest.fn(),
  borrow: jest.fn(),
  repay: jest.fn(),
  withdraw: jest.fn(),
  processHook: jest.fn(),
  healthCheck: jest.fn(),
  deepHealthCheck: jest.fn(),
  getActivity: jest.fn(),
  getPosition: jest.fn(),
  submit: jest.fn(),
}));

process.env.SOROBAN_RPC_URL = 'https://soroban-testnet.stellar.org';
process.env.STELLAR_API_HOOK_SECRET = 'test-hook-secret';

import request from 'supertest';
import { Keypair } from '@stellar/stellar-sdk';
import app from '../app';
import {
  createChallenge,
  verifyChallenge,
  ChallengeError,
  defaultNonceStore,
  CHALLENGE_TTL_MS,
} from '../services/challenge.service';

// ── helpers ───────────────────────────────────────────────────────────────────

function signMessage(keypair: Keypair, message: string): string {
  return Buffer.from(keypair.sign(Buffer.from(message, 'utf8'))).toString('hex');
}

// ── challenge.service unit tests ──────────────────────────────────────────────

describe('challenge.service', () => {
  const kp = Keypair.random();
  const address = kp.publicKey();
  const network = 'testnet';

  it('createChallenge stores record and returns message', () => {
    const store = new Map<string, any>();
    const mockStore = {
      set: (k: string, v: any) => store.set(k, v),
      get: (k: string) => store.get(k),
      delete: (k: string) => store.delete(k),
    };

    const { nonce, message, expiresAt } = createChallenge(address, network, mockStore);
    expect(nonce).toHaveLength(64); // 32 bytes hex
    expect(message).toContain(address);
    expect(message).toContain(network);
    expect(message).toContain(nonce);
    expect(store.has(nonce)).toBe(true);
    expect(expiresAt).toBeGreaterThan(Date.now());
  });

  it('verifyChallenge succeeds and consumes the nonce', () => {
    const store = new Map<string, any>();
    const mockStore = {
      set: (k: string, v: any) => store.set(k, v),
      get: (k: string) => store.get(k),
      delete: (k: string) => store.delete(k),
    };

    const { nonce, message } = createChallenge(address, network, mockStore);
    const sig = signMessage(kp, message);
    verifyChallenge(address, network, nonce, sig, mockStore);
    // nonce consumed
    expect(store.has(nonce)).toBe(false);
  });

  it('rejects replayed (already-consumed) challenge', () => {
    const store = new Map<string, any>();
    const mockStore = {
      set: (k: string, v: any) => store.set(k, v),
      get: (k: string) => store.get(k),
      delete: (k: string) => store.delete(k),
    };

    const { nonce, message } = createChallenge(address, network, mockStore);
    const sig = signMessage(kp, message);
    verifyChallenge(address, network, nonce, sig, mockStore);

    // second use — nonce is gone
    expect(() => verifyChallenge(address, network, nonce, sig, mockStore)).toThrow(
      expect.objectContaining({ code: 'CHALLENGE_NOT_FOUND' }),
    );
  });

  it('rejects expired challenge', () => {
    const store = new Map<string, any>();
    const mockStore = {
      set: (k: string, v: any) => store.set(k, v),
      get: (k: string) => store.get(k),
      delete: (k: string) => store.delete(k),
    };

    const past = Date.now() - CHALLENGE_TTL_MS - 1000;
    const { nonce, message } = createChallenge(address, network, mockStore, CHALLENGE_TTL_MS, past);
    const sig = signMessage(kp, message);

    expect(() => verifyChallenge(address, network, nonce, sig, mockStore)).toThrow(
      expect.objectContaining({ code: 'CHALLENGE_EXPIRED' }),
    );
  });

  it('rejects signature by a different key', () => {
    const store = new Map<string, any>();
    const mockStore = {
      set: (k: string, v: any) => store.set(k, v),
      get: (k: string) => store.get(k),
      delete: (k: string) => store.delete(k),
    };

    const { nonce, message } = createChallenge(address, network, mockStore);
    const wrongKp = Keypair.random();
    const sig = signMessage(wrongKp, message);

    expect(() => verifyChallenge(address, network, nonce, sig, mockStore)).toThrow(
      expect.objectContaining({ code: 'CHALLENGE_INVALID_SIGNATURE' }),
    );
  });

  it('rejects challenge for wrong address', () => {
    const store = new Map<string, any>();
    const mockStore = {
      set: (k: string, v: any) => store.set(k, v),
      get: (k: string) => store.get(k),
      delete: (k: string) => store.delete(k),
    };

    const { nonce, message } = createChallenge(address, network, mockStore);
    const sig = signMessage(kp, message);
    const otherAddress = Keypair.random().publicKey();

    expect(() => verifyChallenge(otherAddress, network, nonce, sig, mockStore)).toThrow(
      expect.objectContaining({ code: 'CHALLENGE_ADDRESS_MISMATCH' }),
    );
  });

  it('rejects testnet challenge verified under public network', () => {
    const store = new Map<string, any>();
    const mockStore = {
      set: (k: string, v: any) => store.set(k, v),
      get: (k: string) => store.get(k),
      delete: (k: string) => store.delete(k),
    };

    const { nonce, message } = createChallenge(address, 'testnet', mockStore);
    const sig = signMessage(kp, message);

    expect(() => verifyChallenge(address, 'public', nonce, sig, mockStore)).toThrow(
      expect.objectContaining({ code: 'CHALLENGE_NETWORK_MISMATCH' }),
    );
  });

  it('ChallengeError has correct name and code', () => {
    const err = new ChallengeError('CHALLENGE_EXPIRED', 'expired');
    expect(err.name).toBe('ChallengeError');
    expect(err.code).toBe('CHALLENGE_EXPIRED');
    expect(err instanceof ChallengeError).toBe(true);
  });
});

// ── POST /api/lending/auth/challenge ─────────────────────────────────────────

describe('POST /api/lending/auth/challenge', () => {
  const kp = Keypair.random();

  it('returns nonce, message and expiresAt for a valid address', async () => {
    const res = await request(app)
      .post('/api/lending/auth/challenge')
      .send({ address: kp.publicKey(), network: 'testnet' });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      nonce: expect.any(String),
      message: expect.any(String),
      expiresAt: expect.any(Number),
    });
    expect(res.body.message as string).toContain(kp.publicKey());
  });

  it('returns 400 for a missing address', async () => {
    const res = await request(app)
      .post('/api/lending/auth/challenge')
      .send({ network: 'testnet' });

    expect(res.status).toBe(400);
  });

  it('returns 400 for a malformed address', async () => {
    const res = await request(app)
      .post('/api/lending/auth/challenge')
      .send({ address: 'not-a-stellar-address', network: 'testnet' });

    expect(res.status).toBe(400);
  });

  it('returns 400 for an invalid network', async () => {
    const res = await request(app)
      .post('/api/lending/auth/challenge')
      .send({ address: kp.publicKey(), network: 'unknownnet' });

    expect(res.status).toBe(400);
  });

  it('defaults to configured network when network is omitted', async () => {
    const res = await request(app)
      .post('/api/lending/auth/challenge')
      .send({ address: kp.publicKey() });

    expect(res.status).toBe(200);
    expect(res.body.message as string).toContain(kp.publicKey());
  });
});

// ── POST /api/lending/auth/token ─────────────────────────────────────────────

describe('POST /api/lending/auth/token', () => {
  const kp = Keypair.random();
  const address = kp.publicKey();
  const network = 'testnet';

  async function getChallenge() {
    const res = await request(app)
      .post('/api/lending/auth/challenge')
      .send({ address, network });
    return res.body as { nonce: string; message: string; expiresAt: number };
  }

  it('valid signature returns a JWT token', async () => {
    const { nonce, message } = await getChallenge();
    const sig = signMessage(kp, message);

    const res = await request(app)
      .post('/api/lending/auth/token')
      .send({ address, network, nonce, signedChallenge: sig });

    expect(res.status).toBe(200);
    expect(typeof res.body.token).toBe('string');
    expect(res.body.token.split('.').length).toBe(3); // JWT structure
  });

  it('reused nonce returns 401 with CHALLENGE_NOT_FOUND', async () => {
    const { nonce, message } = await getChallenge();
    const sig = signMessage(kp, message);

    // first use succeeds
    await request(app)
      .post('/api/lending/auth/token')
      .send({ address, network, nonce, signedChallenge: sig });

    // second use rejected
    const res = await request(app)
      .post('/api/lending/auth/token')
      .send({ address, network, nonce, signedChallenge: sig });

    expect(res.status).toBe(401);
    expect(res.body.error as string).toContain('CHALLENGE_NOT_FOUND');
  });

  it('signature by another key returns 401 with CHALLENGE_INVALID_SIGNATURE', async () => {
    const { nonce, message } = await getChallenge();
    const wrongSig = signMessage(Keypair.random(), message);

    const res = await request(app)
      .post('/api/lending/auth/token')
      .send({ address, network, nonce, signedChallenge: wrongSig });

    expect(res.status).toBe(401);
    expect(res.body.error as string).toContain('CHALLENGE_INVALID_SIGNATURE');
  });

  it('expired challenge returns 401 with CHALLENGE_EXPIRED', async () => {
    const expiredKp = Keypair.random();
    const expiredAddr = expiredKp.publicKey();
    const pastTime = Date.now() - CHALLENGE_TTL_MS - 1000;
    const { nonce, message } = createChallenge(
      expiredAddr, network, defaultNonceStore, CHALLENGE_TTL_MS, pastTime,
    );
    const sig = signMessage(expiredKp, message);

    const res = await request(app)
      .post('/api/lending/auth/token')
      .send({ address: expiredAddr, network, nonce, signedChallenge: sig });

    expect(res.status).toBe(401);
    expect(res.body.error as string).toContain('CHALLENGE_EXPIRED');
  });

  it('testnet challenge verified under public network returns 401 CHALLENGE_NETWORK_MISMATCH', async () => {
    const { nonce, message } = await getChallenge(); // issued for testnet
    const sig = signMessage(kp, message);

    const res = await request(app)
      .post('/api/lending/auth/token')
      .send({ address, network: 'public', nonce, signedChallenge: sig });

    expect(res.status).toBe(401);
    expect(res.body.error as string).toContain('CHALLENGE_NETWORK_MISMATCH');
  });

  it('returns 400 when nonce is missing', async () => {
    const res = await request(app)
      .post('/api/lending/auth/token')
      .send({ address, network, signedChallenge: 'aabbcc' });

    expect(res.status).toBe(400);
  });

  it('returns 400 when signedChallenge is missing', async () => {
    const res = await request(app)
      .post('/api/lending/auth/token')
      .send({ address, network, nonce: 'abc123' });

    expect(res.status).toBe(400);
  });
});

// ---------------------------------------------------------------------------
// Nonce store housekeeping and signature decoding guards
// ---------------------------------------------------------------------------

describe('challenge.service housekeeping', () => {
  const kp = Keypair.random();
  const address = kp.publicKey();

  it('deletes and sweeps nonce records deterministically', () => {
    const { nonce, expiresAt } = createChallenge(address, 'testnet', defaultNonceStore);

    expect(defaultNonceStore.get(nonce)).toBeDefined();
    defaultNonceStore.delete(nonce);
    expect(defaultNonceStore.get(nonce)).toBeUndefined();

    const stale = createChallenge(address, 'testnet', defaultNonceStore);
    defaultNonceStore.set(stale.nonce, {
      address,
      network: 'testnet',
      nonce: stale.nonce,
      expiresAt: Date.now() - 1,
    });
    defaultNonceStore.sweep(Date.now());
    expect(defaultNonceStore.get(stale.nonce)).toBeUndefined();
    expect(expiresAt).toBeGreaterThan(Date.now());
  });

  it('rejects signatures that are not hex or that are empty', () => {
    const { nonce } = createChallenge(address, 'testnet', defaultNonceStore);

    expect(() => verifyChallenge(address, 'testnet', nonce, 'not-hex')).toThrow(ChallengeError);
    expect(() => verifyChallenge(address, 'testnet', nonce, '')).toThrow(ChallengeError);
  });

  it('rejects verification for an address that is not a public key', () => {
    const { nonce } = createChallenge(address, 'testnet', defaultNonceStore);

    expect(() =>
      verifyChallenge('C-not-a-wallet-address', 'testnet', nonce, '00')
    ).toThrow(ChallengeError);
  });
});
