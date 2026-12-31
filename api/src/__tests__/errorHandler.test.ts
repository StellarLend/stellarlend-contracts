import { Request, Response, NextFunction } from 'express';

import { errorHandler } from '../middleware/errorHandler';
import logger from '../utils/logger';
import {
  ApiError,
  ContractError,
  ConflictError,
  ForbiddenError,
  InternalServerError,
  NotFoundError,
  ServiceUnavailableError,
  UnauthorizedError,
  ValidationError,
} from '../utils/errors';

jest.mock('../utils/logger', () => ({
  __esModule: true,
  default: { error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() },
}));

const REQUEST_ID = 'req-1';

describe('Error Handler Middleware', () => {
  let mockRequest: Partial<Request>;
  let mockResponse: Partial<Response>;
  let mockNext: NextFunction;

  beforeEach(() => {
    jest.clearAllMocks();
    mockRequest = { path: '/api/test', method: 'POST', id: REQUEST_ID } as Partial<Request>;
    mockResponse = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn().mockReturnThis(),
      headersSent: false,
    };
    mockNext = jest.fn();
  });

  describe('Error class mapping', () => {
    it.each([
      [new ValidationError('Invalid input'), 400, 'Invalid input'],
      [new UnauthorizedError(), 401, 'Unauthorized'],
      [new ForbiddenError('Address mismatch'), 403, 'Address mismatch'],
      [new NotFoundError('User not found'), 404, 'User not found'],
      [new ConflictError('Resource already exists'), 409, 'Resource already exists'],
      [new InternalServerError('Database connection failed'), 500, 'Database connection failed'],
      [
        new ServiceUnavailableError('Soroban RPC request failed'),
        503,
        'Soroban RPC request failed',
      ],
    ])('maps %p to its status code and safe message', (error, status, message) => {
      errorHandler(error, mockRequest as Request, mockResponse as Response, mockNext);

      expect(mockResponse.status).toHaveBeenCalledWith(status);
      expect(mockResponse.json).toHaveBeenCalledWith({
        success: false,
        error: message,
        requestId: REQUEST_ID,
      });
      expect(mockNext).not.toHaveBeenCalled();
    });

    it('keeps a custom ApiError status code and message', () => {
      errorHandler(
        new ApiError(418, "I'm a teapot"),
        mockRequest as Request,
        mockResponse as Response,
        mockNext
      );

      expect(mockResponse.status).toHaveBeenCalledWith(418);
      expect(mockResponse.json).toHaveBeenCalledWith({
        success: false,
        error: "I'm a teapot",
        requestId: REQUEST_ID,
      });
    });

    it.each([0, 100, 600, NaN])('falls back to 500 for status %p', (status) => {
      errorHandler(
        new ApiError(status, 'Out of range status'),
        mockRequest as Request,
        mockResponse as Response,
        mockNext
      );

      expect(mockResponse.status).toHaveBeenCalledWith(500);
      expect(mockResponse.json).toHaveBeenCalledWith({
        success: false,
        error: 'Out of range status',
        requestId: REQUEST_ID,
      });
    });

    it('falls back to a generic message for an empty ApiError message', () => {
      errorHandler(
        new ValidationError(''),
        mockRequest as Request,
        mockResponse as Response,
        mockNext
      );

      expect(mockResponse.status).toHaveBeenCalledWith(400);
      expect(mockResponse.json).toHaveBeenCalledWith({
        success: false,
        error: 'Internal server error',
        requestId: REQUEST_ID,
      });
    });

    it('reports typed contract errors with their code and discriminant', () => {
      errorHandler(
        new ContractError('InsufficientCollateral', 42),
        mockRequest as Request,
        mockResponse as Response,
        mockNext
      );

      expect(mockResponse.status).toHaveBeenCalledWith(400);
      expect(mockResponse.json).toHaveBeenCalledWith({
        success: false,
        error: 'Contract error: InsufficientCollateral (#42)',
        code: 'CONTRACT_ERROR',
        contractError: 'InsufficientCollateral',
        contractCode: 42,
        requestId: REQUEST_ID,
      });
    });

    it('honours a contract error status code within the client range', () => {
      errorHandler(
        new ContractError('RateLimited', 7, 429),
        mockRequest as Request,
        mockResponse as Response,
        mockNext
      );

      expect(mockResponse.status).toHaveBeenCalledWith(429);
    });

    it('falls back to 400 for an out-of-range contract error status code', () => {
      errorHandler(
        new ContractError('Weird', 1, 700),
        mockRequest as Request,
        mockResponse as Response,
        mockNext
      );

      expect(mockResponse.status).toHaveBeenCalledWith(400);
    });
  });

  describe('Transport-level failures', () => {
    it('reports an oversized payload as 413 with a stable body', () => {
      errorHandler(
        Object.assign(new Error('request entity too large'), { type: 'entity.too.large' }),
        mockRequest as Request,
        mockResponse as Response,
        mockNext
      );

      expect(mockResponse.status).toHaveBeenCalledWith(413);
      expect(mockResponse.json).toHaveBeenCalledWith({
        error: 'Payload too large',
        requestId: REQUEST_ID,
      });
    });

    it('reports a malformed JSON body as 400 without echoing it', () => {
      const error = Object.assign(new SyntaxError('Unexpected token } in JSON'), {
        body: '{"private-input-value": }',
      });

      errorHandler(error, mockRequest as Request, mockResponse as Response, mockNext);

      expect(mockResponse.status).toHaveBeenCalledWith(400);
      expect(mockResponse.json).toHaveBeenCalledWith({
        success: false,
        error: 'Malformed request body',
        requestId: REQUEST_ID,
      });
      expect(JSON.stringify((logger.error as jest.Mock).mock.calls)).not.toContain(
        'private-input-value'
      );
    });

    it('treats a SyntaxError without a body as a generic failure', () => {
      errorHandler(
        new SyntaxError('Bad syntax'),
        mockRequest as Request,
        mockResponse as Response,
        mockNext
      );

      expect(mockResponse.status).toHaveBeenCalledWith(500);
      expect(mockResponse.json).toHaveBeenCalledWith({
        success: false,
        error: 'Internal server error',
        requestId: REQUEST_ID,
      });
    });
  });

  describe('Degenerate error values', () => {
    it.each([
      ['null', null],
      ['undefined', undefined],
      ['a plain object', { statusCode: 400, message: 'Fake error' }],
      ['a TypeError', new TypeError('Cannot read property of undefined')],
      ['a ReferenceError', new ReferenceError('Variable is not defined')],
    ])('normalizes %s into a generic 500', (_label, error) => {
      errorHandler(
        error as Error,
        mockRequest as Request,
        mockResponse as Response,
        mockNext
      );

      expect(mockResponse.status).toHaveBeenCalledWith(500);
      expect(mockResponse.json).toHaveBeenCalledWith({
        success: false,
        error: 'Internal server error',
        requestId: REQUEST_ID,
      });
      expect(mockNext).not.toHaveBeenCalled();
    });

    it('never leaks internal details for generic errors', () => {
      errorHandler(
        new Error('DB: connection refused at 10.0.0.1'),
        mockRequest as Request,
        mockResponse as Response,
        mockNext
      );

      expect(mockResponse.json).toHaveBeenCalledWith({
        success: false,
        error: 'Internal server error',
        requestId: REQUEST_ID,
      });
      expect(JSON.stringify((mockResponse.json as jest.Mock).mock.calls)).not.toContain('10.0.0.1');
    });
  });

  describe('Logging and delegation', () => {
    it('logs exactly once with structured request context', () => {
      errorHandler(
        new ValidationError('Invalid input'),
        mockRequest as Request,
        mockResponse as Response,
        mockNext
      );

      expect(logger.error).toHaveBeenCalledTimes(1);
      expect(logger.error).toHaveBeenCalledWith('Error occurred:', {
        errorName: 'ValidationError',
        errorMessage: 'Invalid input',
        stack: expect.any(String),
        path: '/api/test',
        method: 'POST',
        requestId: REQUEST_ID,
      });
    });

    it('logs a missing stack as undefined', () => {
      const error = new ValidationError('Invalid input');
      error.stack = undefined;

      errorHandler(error, mockRequest as Request, mockResponse as Response, mockNext);

      expect(logger.error).toHaveBeenCalledWith('Error occurred:', {
        errorName: 'ValidationError',
        errorMessage: 'Invalid input',
        stack: undefined,
        path: '/api/test',
        method: 'POST',
        requestId: REQUEST_ID,
      });
    });

    it('delegates to Express after headers have been sent', () => {
      const error = new UnauthorizedError();
      mockResponse.headersSent = true;

      errorHandler(error, mockRequest as Request, mockResponse as Response, mockNext);

      expect(mockNext).toHaveBeenCalledWith(error);
      expect(mockResponse.status).not.toHaveBeenCalled();
      expect(mockResponse.json).not.toHaveBeenCalled();
      expect(logger.error).toHaveBeenCalledWith(
        'Error occurred after response headers were sent:',
        expect.objectContaining({ errorName: 'UnauthorizedError' })
      );
    });

    it('keeps repeated failures isolated', () => {
      errorHandler(
        new UnauthorizedError(),
        mockRequest as Request,
        mockResponse as Response,
        mockNext
      );
      errorHandler(
        new Error('private-input-value'),
        mockRequest as Request,
        mockResponse as Response,
        mockNext
      );

      expect((mockResponse.status as jest.Mock).mock.calls).toEqual([[401], [500]]);
      expect((mockResponse.json as jest.Mock).mock.calls[1][0]).toEqual({
        success: false,
        error: 'Internal server error',
        requestId: REQUEST_ID,
      });
    });
  });

  describe('Error class invariants', () => {
    it('exposes the documented status codes', () => {
      expect(new NotFoundError().statusCode).toBe(404);
      expect(new ConflictError('Already exists').statusCode).toBe(409);
      expect(new InternalServerError().statusCode).toBe(500);
      expect(new UnauthorizedError('Custom auth message').message).toBe('Custom auth message');
      expect(new ApiError(400, 'Test').isOperational).toBe(true);
      expect(new ApiError(500, 'Critical failure', false).isOperational).toBe(false);
    });

    it('keeps subclass instanceof dispatch working', () => {
      for (const error of [
        new ValidationError('test'),
        new UnauthorizedError(),
        new NotFoundError(),
        new ConflictError('test'),
        new InternalServerError(),
        new ServiceUnavailableError(),
        new ContractError('Err', 1),
      ]) {
        expect(error instanceof ApiError).toBe(true);
        expect(error instanceof Error).toBe(true);
      }
    });

    it('uses the documented contract error defaults', () => {
      const error = new ContractError('SomeError', 9);

      expect(error.code).toBe('CONTRACT_ERROR');
      expect(error.statusCode).toBe(400);
      expect(error.message).toBe('Contract error: SomeError (#9)');
      expect(new ContractError('Other', 3, 429, 'Custom message').message).toBe('Custom message');
    });
  });
});
