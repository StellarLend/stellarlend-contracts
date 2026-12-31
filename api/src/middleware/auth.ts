import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import { config } from '../config';
import { UnauthorizedError } from '../utils/errors';
import { assertHookHmac } from '../utils/hookHmac';

export interface AuthRequest extends Request {
  user?: {
    address: string;
    network?: string;
    auth_method?: string;
  };
  rawBody?: string;
}

export const authenticateToken = (
  req: AuthRequest,
  res: Response,
  next: NextFunction
) => {
  const authHeader = req.headers['authorization'];
  const token = authHeader && authHeader.split(' ')[1];

  if (!token) {
    throw new UnauthorizedError('Access token required');
  }

  try {
    const decoded = jwt.verify(token, config.auth.jwtSecret, {
      algorithms: ['HS256'],
    });

    if (
      typeof decoded !== 'object' ||
      decoded === null ||
      typeof (decoded as jwt.JwtPayload).address !== 'string'
    ) {
      throw new UnauthorizedError('Invalid or expired token');
    }

    req.user = decoded as {
      address: string;
      network?: string;
      auth_method?: string;
    };
    next();
  } catch (error) {
    throw new UnauthorizedError('Invalid or expired token');
  }
};

/**
 * Issue a JWT for a verified address.
 *
 * Claims include:
 *   sub           — the Stellar G-address
 *   address       — same value (kept for backward compatibility)
 *   network       — the Stellar network passphrase alias ("testnet" | "public" | "futurenet")
 *   auth_method   — always "signed_challenge" for tokens issued via the challenge flow
 */
export const generateToken = (address: string, network?: string): string => {
  return jwt.sign(
    {
      sub: address,
      address,
      network,
      auth_method: 'signed_challenge',
    },
    config.auth.jwtSecret,
    { expiresIn: config.auth.jwtExpiresIn } as jwt.SignOptions,
  );
};

export const verifyHookHmac = (
  req: AuthRequest,
  _res: Response,
  next: NextFunction
) => {
  assertHookHmac({
    headers: req.headers,
    rawBody: req.rawBody,
    secret: config.auth.hookSecret,
  });
  next();
};
