import fs from 'fs';
import path from 'path';
import axios from 'axios';
import { Request, Response, NextFunction } from 'express';
import { xdr } from '@stellar/stellar-sdk';
import { Server as SorobanServer } from '@stellar/stellar-sdk/rpc';
import {
  LENDING_ERROR_NAMES,
  getContractErrorStatus,
  parseContractError,
} from '../contractErrors';
import { ContractError, ServiceUnavailableError } from '../errors';
import { errorHandler } from '../../middleware/errorHandler';
import { StellarService } from '../../services/stellar.service';
import { config } from '../../config';
import CircuitBreaker from '../circuitBreaker';

jest.mock('axios');
jest.mock('../logger', () => ({
  __esModule: true,
  default: { error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() },
}));

const mockedAxios = axios as jest.Mocked<typeof axios>;

const ERROR_CODES_MD_PATH = path.resolve(
  __dirname,
  '../../../../stellar-lend/contracts/common/ERROR_CODES.md'
);
const VALID_USER_ADDRESS = 'GBLXVKWHD4QAPFLHMJDXSVB6GFUDLTC46VY42OWHC3TPRN2I6NNV3ZSJ';
const VALID_CONTRACT_ID = 'CBQ4OAIKSIQS4XHACA4KH4TKQAZX4WLEARB5HWZRZPXAKMLLRRZTWI5R';

function parseErrorCodesMarkdown(markdown: string): Record<number, string> {
  const table: Record<number, string> = {};
  const rowRegex = /^\|\s*`(\d+)`\s*\|\s*`([A-Za-z0-9_]+)`\s*\|/gm;
  let match: RegExpExecArray | null;
  while ((match = rowRegex.exec(markdown)) !== null) {
    table[Number(match[1])] = match[2];
  }
  return table;
}

function makeDiagnosticContractEvent(
  code: number,
  placement: 'data' | 'topic' = 'data'
): xdr.DiagnosticEvent {
  const scErrorVal = xdr.ScVal.scvError(xdr.ScError.sceContract(code));
  const topics =
    placement === 'topic'
      ? [xdr.ScVal.scvSymbol('error'), scErrorVal]
      : [xdr.ScVal.scvSymbol('error')];
  const data = placement === 'data' ? scErrorVal : xdr.ScVal.scvVoid();

  return new xdr.DiagnosticEvent({
    inSuccessfulContractCall: false,
    event: new xdr.ContractEvent({
      ext: new xdr.ExtensionPoint(0),
      type: xdr.ContractEventType.diagnostic(),
      body: new xdr.ContractEventBody(
        0,
        new xdr.ContractEventV0({
          topics,
          data,
        })
      ),
    }),
  });
}

// Representative captured Soroban RPC simulation error message formats.
const CAPTURED_INSUFFICIENT_COLLATERAL_MSG = [
  'HostError: Error(Contract, #2007)',
  '',
  'Event log (newest first):',
  '   0: [Diagnostic Event] contract:CBQ4OAIKSIQS4XHACA4KH4TKQAZX4WLEARB5HWZRZPXAKMLLRRZTWI5R, topics:[error, Error(Contract, #2007)], data:"escalating error to VM trap from failed host function call: call"',
  '   1: [Diagnostic Event] contract:CBQ4OAIKSIQS4XHACA4KH4TKQAZX4WLEARB5HWZRZPXAKMLLRRZTWI5R, topics:[error, Error(Contract, #2007)], data:"escalating error to VM trap"',
].join('\n');

const CAPTURED_LTV_EXCEEDED_MSG = 'HostError: Error(Contract,#2019)';

describe('ERROR_CODES.md synchronization', () => {
  it('LENDING_ERROR_NAMES matches every code and variant in ERROR_CODES.md', () => {
    const markdown = fs.readFileSync(ERROR_CODES_MD_PATH, 'utf8');
    const parsedFromDocs = parseErrorCodesMarkdown(markdown);

    expect(Object.keys(parsedFromDocs).length).toBeGreaterThan(0);
    expect(LENDING_ERROR_NAMES).toEqual(parsedFromDocs);
  });
});

describe('parseContractError', () => {
  it('decodes captured simulation error payload with #2007 to InsufficientCollateral (400)', () => {
    const err = new Error(CAPTURED_INSUFFICIENT_COLLATERAL_MSG);
    expect(parseContractError(err)).toEqual({
      contractCode: 2007,
      contractError: 'InsufficientCollateral',
      statusCode: 400,
      message: 'Contract error: InsufficientCollateral (#2007)',
    });
  });

  it('decodes compact Error(Contract,#2019) string to LtvExceeded (400)', () => {
    expect(parseContractError(CAPTURED_LTV_EXCEEDED_MSG)).toEqual({
      contractCode: 2019,
      contractError: 'LtvExceeded',
      statusCode: 400,
      message: 'Contract error: LtvExceeded (#2019)',
    });
  });

  it('decodes simulation error object with error field (#1012 RepayAmountTooHigh)', () => {
    const simError = {
      error: 'HostError: Error(Contract, #1012)\nEvent log (newest first):',
      events: [],
    };
    expect(parseContractError(simError)).toEqual({
      contractCode: 1012,
      contractError: 'RepayAmountTooHigh',
      statusCode: 400,
      message: 'Contract error: RepayAmountTooHigh (#1012)',
    });
  });

  it('maps unknown contract codes to Unknown with numeric code and HTTP 400', () => {
    expect(parseContractError(new Error('HostError: Error(Contract, #9999)'))).toEqual({
      contractCode: 9999,
      contractError: 'Unknown',
      statusCode: 400,
      message: 'Contract error: Unknown (#9999)',
    });
  });

  it.each([
    [1003, 'Unauthorized', 403],
    [1016, 'UnauthorizedSender', 403],
    [2021, 'OperationDisabledDuringShutdown', 403],
    [2022, 'ActionBlockedInRecovery', 403],
    [1010, 'AlreadyInitialized', 409],
    [2017, 'FlashLoanReentrancy', 409],
    [4005, 'ProposalAlreadyExecuted', 409],
    [5005, 'OracleReplay', 409],
    [2007, 'InsufficientCollateral', 400],
  ])('maps #%i (%s) to HTTP %i', (code, name, expectedStatus) => {
    expect(getContractErrorStatus(code)).toBe(expectedStatus);
    expect(parseContractError(`Error(Contract, #${code})`)).toEqual({
      contractCode: code,
      contractError: name,
      statusCode: expectedStatus,
      message: `Contract error: ${name} (#${code})`,
    });
  });

  it('extracts contract error code from DiagnosticEvent XDR data', () => {
    const event = makeDiagnosticContractEvent(2007, 'data');
    expect(parseContractError({ events: [event] })).toEqual({
      contractCode: 2007,
      contractError: 'InsufficientCollateral',
      statusCode: 400,
      message: 'Contract error: InsufficientCollateral (#2007)',
    });
  });

  it('extracts contract error code from DiagnosticEvent XDR topics', () => {
    const event = makeDiagnosticContractEvent(2019, 'topic');
    expect(parseContractError({ events: [event] })).toEqual({
      contractCode: 2019,
      contractError: 'LtvExceeded',
      statusCode: 400,
      message: 'Contract error: LtvExceeded (#2019)',
    });
  });

  it('extracts contract error code from base64-encoded DiagnosticEvent XDR string', () => {
    const b64 = makeDiagnosticContractEvent(1003, 'data').toXDR('base64');
    expect(parseContractError({ events: [b64] })).toEqual({
      contractCode: 1003,
      contractError: 'Unauthorized',
      statusCode: 403,
      message: 'Contract error: Unauthorized (#1003)',
    });
  });

  it('extracts contract error code from plain-text diagnostic event strings', () => {
    const ev =
      '[Diagnostic Event] contract:C..., topics:[error, Error(Contract, #2017)], data:"trap"';
    expect(parseContractError({ events: [ev] })).toEqual({
      contractCode: 2017,
      contractError: 'FlashLoanReentrancy',
      statusCode: 409,
      message: 'Contract error: FlashLoanReentrancy (#2017)',
    });
  });

  it('ignores non-contract ScError diagnostic events and malformed events', () => {
    const wasmVmErr = new xdr.DiagnosticEvent({
      inSuccessfulContractCall: false,
      event: new xdr.ContractEvent({
        ext: new xdr.ExtensionPoint(0),
        type: xdr.ContractEventType.diagnostic(),
        body: new xdr.ContractEventBody(
          0,
          new xdr.ContractEventV0({
            topics: [xdr.ScVal.scvSymbol('error')],
            data: xdr.ScVal.scvError(xdr.ScError.sceWasmVm(xdr.ScErrorCode.scecInvalidAction())),
          })
        ),
      }),
    });

    expect(parseContractError({ events: [wasmVmErr, 'not-xdr!!!', null, {}] })).toBeNull();
  });

  it.each([
    null,
    undefined,
    42,
    new Error('timeout of 5000ms exceeded'),
    new Error('ECONNRESET'),
    new Error('HostError: Error(WasmVm, InvalidAction)'),
    { message: 'network error' },
    {},
  ])('returns null for non-contract error %p', (input) => {
    expect(parseContractError(input)).toBeNull();
  });
});

describe('ContractError and errorHandler integration', () => {
  it('returns CONTRACT_ERROR payload with contractError, contractCode, and HTTP status', () => {
    const err = new ContractError('InsufficientCollateral', 2007, 400);
    const req = { path: '/api/lending/borrow', method: 'POST', id: 'req-123' } as Request;
    const res = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn().mockReturnThis(),
      headersSent: false,
    } as unknown as Response;
    const next: NextFunction = jest.fn();

    errorHandler(err, req, res, next);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith({
      success: false,
      error: 'Contract error: InsufficientCollateral (#2007)',
      code: 'CONTRACT_ERROR',
      contractError: 'InsufficientCollateral',
      contractCode: 2007,
      requestId: 'req-123',
    });
    expect(next).not.toHaveBeenCalled();
  });

  it('preserves 403 and 409 status codes on ContractError responses', () => {
    const err = new ContractError('FlashLoanReentrancy', 2017, 409);
    const req = { path: '/api/lending/borrow', method: 'POST', id: 'req-456' } as Request;
    const res = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn().mockReturnThis(),
      headersSent: false,
    } as unknown as Response;

    errorHandler(err, req, res, jest.fn());

    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json).toHaveBeenCalledWith({
      success: false,
      error: 'Contract error: FlashLoanReentrancy (#2017)',
      code: 'CONTRACT_ERROR',
      contractError: 'FlashLoanReentrancy',
      contractCode: 2017,
      requestId: 'req-456',
    });
  });

  it('falls back to status 400 if ContractError statusCode is out of range', () => {
    const err = new ContractError('InsufficientCollateral', 2007, 200);
    const req = { path: '/api/lending/borrow', method: 'POST', id: 'req-789' } as Request;
    const res = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn().mockReturnThis(),
      headersSent: false,
    } as unknown as Response;

    errorHandler(err, req, res, jest.fn());

    expect(res.status).toHaveBeenCalledWith(400);
  });
});

describe('CircuitBreaker with isFailure classifier', () => {
  it('does not open when contract errors are classified as non-failures', async () => {
    const cb = new CircuitBreaker({
      windowMs: 60000,
      failureThreshold: 0.5,
      minRequests: 3,
      openMs: 30000,
    });

    for (let i = 0; i < 10; i++) {
      await expect(
        cb.exec(
          async () => {
            throw new Error(CAPTURED_INSUFFICIENT_COLLATERAL_MSG);
          },
          { isFailure: (err) => parseContractError(err) === null }
        )
      ).rejects.toThrow();
    }

    expect(cb.getState()).toBe('CLOSED');
    expect(cb.getMetrics().failures).toBe(0);
    expect(cb.getMetrics().total).toBe(10);
  });
});

describe('StellarService contract error decoding and breaker accounting', () => {
  let service: StellarService;
  let prepareSpy: jest.SpyInstance;
  const originalBreaker = { ...config.circuitBreaker };

  beforeEach(() => {
    jest.restoreAllMocks();
    jest.clearAllMocks();
    config.circuitBreaker.minRequests = 2;
    config.circuitBreaker.failureThreshold = 0.5;
    config.circuitBreaker.windowMs = 60000;
    config.circuitBreaker.openMs = 30000;

    mockedAxios.get.mockResolvedValue({
      data: { id: VALID_USER_ADDRESS, sequence: '1' },
    });
    prepareSpy = jest.spyOn(SorobanServer.prototype, 'prepareTransaction');
    service = new StellarService('https://rpc.example.com', VALID_CONTRACT_ID);
  });

  afterEach(() => {
    Object.assign(config.circuitBreaker, originalBreaker);
    jest.restoreAllMocks();
  });

  it('decodes #2007 into ContractError across all four builders', async () => {
    prepareSpy.mockRejectedValue(new Error(CAPTURED_INSUFFICIENT_COLLATERAL_MSG));

    const builders = [
      () => service.buildDepositTransaction(VALID_USER_ADDRESS, undefined, '100'),
      () => service.buildBorrowTransaction(VALID_USER_ADDRESS, undefined, '100'),
      () => service.buildRepayTransaction(VALID_USER_ADDRESS, undefined, '100'),
      () => service.buildWithdrawTransaction(VALID_USER_ADDRESS, undefined, '100'),
    ];

    for (const run of builders) {
      await expect(run()).rejects.toMatchObject({
        name: 'ContractError',
        statusCode: 400,
        code: 'CONTRACT_ERROR',
        contractError: 'InsufficientCollateral',
        contractCode: 2007,
      });
    }
  });

  it('10 consecutive contract errors do not open the circuit breaker', async () => {
    prepareSpy.mockRejectedValue(new Error(CAPTURED_LTV_EXCEEDED_MSG));

    for (let i = 0; i < 10; i++) {
      await expect(
        service.buildBorrowTransaction(VALID_USER_ADDRESS, undefined, '1000000')
      ).rejects.toMatchObject({
        name: 'ContractError',
        contractError: 'LtvExceeded',
        contractCode: 2019,
        statusCode: 400,
      });
    }

    // Breaker remains CLOSED so RPC calls still happen (never rejected as circuit open).
    expect(prepareSpy).toHaveBeenCalledTimes(10);
  });

  it('maps RPC timeout to 503 ServiceUnavailableError and trips the circuit breaker', async () => {
    prepareSpy.mockRejectedValue(new Error('timeout of 5000ms exceeded'));

    await expect(
      service.buildBorrowTransaction(VALID_USER_ADDRESS, undefined, '100')
    ).rejects.toMatchObject({
      statusCode: 503,
      message: 'Soroban RPC request failed',
    });

    await expect(
      service.buildBorrowTransaction(VALID_USER_ADDRESS, undefined, '100')
    ).rejects.toMatchObject({
      statusCode: 503,
      message: 'Soroban RPC request failed',
    });

    prepareSpy.mockClear();

    // Circuit is now OPEN -> fast-fails with 503 without calling RPC.
    await expect(
      service.buildBorrowTransaction(VALID_USER_ADDRESS, undefined, '100')
    ).rejects.toMatchObject({
      statusCode: 503,
      message: 'Soroban RPC circuit breaker is open',
    });
    expect(prepareSpy).not.toHaveBeenCalled();

    // Verify instanceof ServiceUnavailableError as well.
    await expect(
      service.buildDepositTransaction(VALID_USER_ADDRESS, undefined, '100')
    ).rejects.toBeInstanceOf(ServiceUnavailableError);
  });
});
