/**
 * Authentication routes — signed challenge flow (issue #2615).
 *
 * POST /api/lending/auth/challenge  — issue a single-use nonce
 * POST /api/lending/auth/token      — verify signature, return JWT
 */

import { Router, Request, Response, NextFunction } from 'express';
import { Keypair, Networks } from '@stellar/stellar-sdk';
import { createChallenge, verifyChallenge, ChallengeError } from '../services/challenge.service';
import { generateToken } from '../middleware/auth';
import { UnauthorizedError, ValidationError } from '../utils/errors';
import { config } from '../config';

const router = Router();

const ALLOWED_NETWORKS: Record<string, string> = {
  testnet: Networks.TESTNET,
  public: Networks.PUBLIC,
  futurenet: Networks.FUTURENET,
};

function validateStellarAddress(address: unknown): string {
  if (typeof address !== 'string' || !address.startsWith('G') || address.length !== 56) {
    throw new ValidationError('address must be a 56-character Stellar G-address');
  }
  try {
    Keypair.fromPublicKey(address);
  } catch {
    throw new ValidationError('address is not a valid Stellar public key');
  }
  return address;
}

function validateNetwork(network: unknown): string {
  const net = typeof network === 'string' ? network : config.stellar.network;
  if (!ALLOWED_NETWORKS[net]) {
    throw new ValidationError(
      `network must be one of: ${Object.keys(ALLOWED_NETWORKS).join(', ')}`,
    );
  }
  return net;
}

/**
 * POST /api/lending/auth/challenge
 *
 * Body: { address: string, network?: string }
 *
 * Returns:
 *   { nonce: string, message: string, expiresAt: number }
 *
 * The client must sign `message` with the ed25519 key for `address`
 * and present the hex-encoded signature to POST /auth/token.
 */
router.post('/challenge', (req: Request, res: Response, next: NextFunction): void => {
  try {
    const address = validateStellarAddress((req.body as Record<string, unknown>).address);
    const network = validateNetwork((req.body as Record<string, unknown>).network);

    const { nonce, message, expiresAt } = createChallenge(address, network);

    res.status(200).json({ nonce, message, expiresAt });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/lending/auth/token
 *
 * Body: { address: string, nonce: string, signedChallenge: string, network?: string }
 *   signedChallenge — hex-encoded ed25519 signature of the challenge message
 *
 * Returns:
 *   { token: string }
 *
 * Error codes (HTTP 401):
 *   CHALLENGE_NOT_FOUND       — nonce unknown or already consumed
 *   CHALLENGE_EXPIRED         — challenge TTL elapsed
 *   CHALLENGE_ADDRESS_MISMATCH — nonce was issued for a different address
 *   CHALLENGE_NETWORK_MISMATCH — nonce was issued for a different network
 *   CHALLENGE_INVALID_SIGNATURE — ed25519 verification failed
 */
router.post('/token', (req: Request, res: Response, next: NextFunction): void => {
  try {
    const body = req.body as Record<string, unknown>;
    const address = validateStellarAddress(body.address);
    const network = validateNetwork(body.network);

    if (typeof body.nonce !== 'string' || !body.nonce) {
      throw new ValidationError('nonce is required');
    }
    if (typeof body.signedChallenge !== 'string' || !body.signedChallenge) {
      throw new ValidationError('signedChallenge is required');
    }

    verifyChallenge(address, network, body.nonce, body.signedChallenge);

    const token = generateToken(address, network);
    res.status(200).json({ token });
  } catch (err) {
    if (err instanceof ChallengeError) {
      next(new UnauthorizedError(`${err.code}: ${err.message}`));
      return;
    }
    next(err);
  }
});

export default router;
