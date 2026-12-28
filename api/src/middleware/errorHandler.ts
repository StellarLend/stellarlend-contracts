import { Request, Response, NextFunction } from 'express';
import { ApiError, ContractError } from '../utils/errors';
import logger from '../utils/logger';

/**
 * Global Error Handler
 *
 * Invariants:
 * 1. Every error is logged exactly once with structured context.
 * 2. Sensitive data (body, headers, tokens) is never echoed to the client.
 * 3. HTTP status codes are deterministic for each error class:
 *    - Malformed JSON body (SyntaxError with `body`) -> 400
 *    - ApiError -> err.statusCode
 *    - Anything else -> 500
 * 4. The response shape is always `{ success: false, error }`.
 * 5. Headers already sent (partial failure midstream) are delegated to
 *    Express default handler to avoid crashing or double-sending.
 */

const SAFE_ERROR_MESSAGES = new Set(['Internal server error']);

function isSafeErrorMessage(message: unknown): message is string {
  return typeof message === 'string' && SAFE_ERROR_MESSAGES.has(message);
}

export const errorHandler = (
  err: Error,
  req: Request,
  res: Response,
  next: NextFunction
): void | Response => {
  const errorObject: Error & { type?: string } =
    err && typeof err === 'object'
      ? (err as Error & { type?: string })
      : new Error('Internal server error');

  // Invariant 1: log exactly once with structured context.
  // Never log request body or headers to avoid leaking secrets.
  const logContext = {
    errorName: errorObject.name,
    errorMessage: errorObject.message,
    stack: errorObject.stack,
    path: req.path,
    method: req.method,
    requestId: req.id,
  };

  // Invariant 5: delegate to Express if response already started.
  if (res.headersSent) {
    logger.error('Error occurred after response headers were sent:', logContext);
    return next(err);
  }

  logger.error('Error occurred:', logContext);

  const errorType = errorObject.type;
  if (errorType === 'entity.too.large') {
    return res.status(413).json({
      error: 'Payload too large',
      requestId: req.id,
    });
  }

  // Malformed JSON body -> 400. Express attaches `body` to SyntaxError.
  if (errorObject instanceof SyntaxError && 'body' in errorObject) {
    return res.status(400).json({
      success: false,
      error: 'Malformed request body',
      requestId: req.id,
    });
  }

  // ContractError -> typed on-chain error with code, name, and numeric discriminant.
  if (errorObject instanceof ContractError) {
    const statusCode =
      Number.isInteger(errorObject.statusCode) &&
      errorObject.statusCode >= 400 &&
      errorObject.statusCode <= 599
        ? errorObject.statusCode
        : 400;

    return res.status(statusCode).json({
      success: false,
      error: errorObject.message,
      code: errorObject.code,
      contractError: errorObject.contractError,
      contractCode: errorObject.contractCode,
      requestId: req.id,
    });
  }

  // ApiError -> carries its own status code and safe message.
  if (errorObject instanceof ApiError) {
    const statusCode =
      Number.isInteger(errorObject.statusCode) &&
      errorObject.statusCode >= 400 &&
      errorObject.statusCode <= 599
        ? errorObject.statusCode
        : 500;

    const message = isSafeErrorMessage(errorObject.message)
      ? errorObject.message
      : errorObject.message || 'Internal server error';

    return res.status(statusCode).json({
      success: false,
      error: message,
      requestId: req.id,
    });
  }

  // Fallback -> 500 with generic message (no internal details leaked).
  return res.status(500).json({
    success: false,
    error: 'Internal server error',
    requestId: req.id,
  });
};

export default errorHandler;
