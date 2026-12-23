/**
 * Challenge service for the signed-auth flow (issue #2615).
 *
 * Flow:
 *   1. Client calls POST /api/lending/auth/challenge { address }
 *      → server stores a single-use nonce bound to address+network+expiry
 *        and returns the nonce and the message the client must sign.
 *
 *   2. Client signs the message with its Stellar keypair and calls
 *      POST /api/lending/auth/token { address, signedChallenge }
 *      → server verifies signature, consumes the nonce, issues a JWT.
 *
 * The nonce store is in-process for now. The `NonceStore` interface
 * is designed so it can be swapped for a Redis-backed implementation
 * without changing the service or route code.
 */

import { Keypair } from '@stellar/stellar-sdk';
import crypto from 'crypto';

// ── Types ─────────────────────────────────────────────────────────────────────

export interface ChallengeRecord {
  address: string;
  network: string;
  nonce: string;
  expiresAt: number; // Unix ms
}

export interface NonceStore {
  set(nonce: string, record: ChallengeRecord): void;
  get(nonce: string): ChallengeRecord | undefined;
  delete(nonce: string): void;
}

// ── Default TTL ───────────────────────────────────────────────────────────────

/** Challenges expire after 5 minutes by default. */
export const CHALLENGE_TTL_MS = 5 * 60 * 1000;

// ── Domain prefix ─────────────────────────────────────────────────────────────

/**
 * Domain prefix prepended to every challenge message.
 * Binds the signature to this application so it cannot be replayed
 * against a different StellarLend instance.
 */
export const CHALLENGE_DOMAIN = 'stellarlend-auth';

// ── In-memory nonce store ─────────────────────────────────────────────────────

class InMemoryNonceStore implements NonceStore {
  private readonly store = new Map<string, ChallengeRecord>();

  set(nonce: string, record: ChallengeRecord): void {
    this.store.set(nonce, record);
  }

  get(nonce: string): ChallengeRecord | undefined {
    return this.store.get(nonce);
  }

  delete(nonce: string): void {
    this.store.delete(nonce);
  }

  /** Remove expired records. Called by the sweep timer. */
  sweep(now = Date.now()): void {
    for (const [nonce, record] of this.store.entries()) {
      if (now > record.expiresAt) {
        this.store.delete(nonce);
      }
    }
  }
}

export const defaultNonceStore: InMemoryNonceStore = new InMemoryNonceStore();

// Sweep expired nonces every minute. unref() so the timer never keeps
// the process (or a jest runner) alive past the last test.
const sweepTimer = setInterval(() => defaultNonceStore.sweep(), 60_000);
if (typeof sweepTimer.unref === 'function') sweepTimer.unref();

// ── Service functions ─────────────────────────────────────────────────────────

/**
 * Build the canonical challenge message string.
 *
 * Format:
 *   stellarlend-auth:{domain}:{address}:{network}:{nonce}:{expiresAt}
 *
 * All fields are colon-separated so the message is unambiguous and
 * deterministic. Clients sign exactly this string with their Stellar keypair.
 */
export function buildChallengeMessage(
  address: string,
  network: string,
  nonce: string,
  expiresAt: number,
): string {
  return `${CHALLENGE_DOMAIN}:${address}:${network}:${nonce}:${expiresAt}`;
}

/**
 * Create a new single-use challenge for `address` on `network`.
 *
 * Stores the record in `store` and returns the message the client must sign.
 */
export function createChallenge(
  address: string,
  network: string,
  store: NonceStore = defaultNonceStore,
  ttlMs = CHALLENGE_TTL_MS,
  now = Date.now(),
): { nonce: string; message: string; expiresAt: number } {
  const nonce = crypto.randomBytes(32).toString('hex');
  const expiresAt = now + ttlMs;

  const record: ChallengeRecord = { address, network, nonce, expiresAt };
  store.set(nonce, record);

  const message = buildChallengeMessage(address, network, nonce, expiresAt);
  return { nonce, message, expiresAt };
}

// ── Error codes ───────────────────────────────────────────────────────────────

export type ChallengeErrorCode =
  | 'CHALLENGE_NOT_FOUND'
  | 'CHALLENGE_EXPIRED'
  | 'CHALLENGE_ADDRESS_MISMATCH'
  | 'CHALLENGE_NETWORK_MISMATCH'
  | 'CHALLENGE_INVALID_SIGNATURE';

export class ChallengeError extends Error {
  constructor(
    public readonly code: ChallengeErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'ChallengeError';
    Object.setPrototypeOf(this, ChallengeError.prototype);
  }
}

// ── Verification ──────────────────────────────────────────────────────────────

/**
 * Verify a signed challenge and consume the nonce (single-use).
 *
 * @param address        Stellar G-address claiming to have signed.
 * @param network        Network the client claims to be on.
 * @param nonce          The nonce returned by `createChallenge`.
 * @param signatureHex   Hex-encoded ed25519 signature of the challenge message.
 * @param store          Nonce store to look up and consume from.
 * @param now            Current time in ms (injectable for testing).
 *
 * @throws {ChallengeError} with a distinct code for each failure mode.
 */
export function verifyChallenge(
  address: string,
  network: string,
  nonce: string,
  signatureHex: string,
  store: NonceStore = defaultNonceStore,
  now = Date.now(),
): void {
  const record = store.get(nonce);

  if (!record) {
    throw new ChallengeError('CHALLENGE_NOT_FOUND', 'Challenge not found or already used');
  }

  // Consume immediately (single-use): delete before any further checks so a
  // concurrent request with the same nonce is always rejected.
  store.delete(nonce);

  if (now > record.expiresAt) {
    throw new ChallengeError('CHALLENGE_EXPIRED', 'Challenge has expired');
  }

  if (record.address !== address) {
    throw new ChallengeError(
      'CHALLENGE_ADDRESS_MISMATCH',
      'Challenge was issued for a different address',
    );
  }

  if (record.network !== network) {
    throw new ChallengeError(
      'CHALLENGE_NETWORK_MISMATCH',
      'Challenge was issued for a different network',
    );
  }

  const message = buildChallengeMessage(address, network, nonce, record.expiresAt);
  const messageBuffer = Buffer.from(message, 'utf8');

  let signatureBuffer: Buffer;
  try {
    signatureBuffer = Buffer.from(signatureHex, 'hex');
  } catch {
    throw new ChallengeError('CHALLENGE_INVALID_SIGNATURE', 'Signature is not valid hex');
  }

  if (signatureBuffer.length === 0) {
    throw new ChallengeError('CHALLENGE_INVALID_SIGNATURE', 'Signature must not be empty');
  }

  let isValid = false;
  try {
    const keypair = Keypair.fromPublicKey(address);
    isValid = keypair.verify(messageBuffer, signatureBuffer);
  } catch {
    throw new ChallengeError('CHALLENGE_INVALID_SIGNATURE', 'Invalid signature');
  }

  if (!isValid) {
    throw new ChallengeError('CHALLENGE_INVALID_SIGNATURE', 'Signature verification failed');
  }
}
