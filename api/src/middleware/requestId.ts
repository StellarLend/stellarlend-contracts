import { randomUUID } from 'crypto';
import { NextFunction, Request, Response } from 'express';

export const MAX_REQUEST_ID_LENGTH = 128;
export const SAFE_REQUEST_ID_PATTERN = /^[A-Za-z0-9-]+$/;

export function requestId(req: Request, res: Response, next: NextFunction): void {
  const incoming = req.header('X-Request-Id');
  const isSafe =
    typeof incoming === 'string' &&
    incoming.length <= MAX_REQUEST_ID_LENGTH &&
    SAFE_REQUEST_ID_PATTERN.test(incoming);

  const id = isSafe ? incoming : randomUUID();
  req.id = id;
  res.setHeader('X-Request-Id', id);
  next();
}

export default requestId;
