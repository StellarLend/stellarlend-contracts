import {
  Account,
  Asset,
  BASE_FEE,
  nativeToScVal,
  Networks,
  Operation,
  TransactionBuilder,
  xdr,
} from '@stellar/stellar-sdk';
import { Server as SorobanServer } from '@stellar/stellar-sdk/rpc';
import { StellarService } from '../stellar.service';
import { config } from '../../config';

const VALID_USER_ADDRESS = 'GBLXVKWHD4QAPFLHMJDXSVB6GFUDLTC46VY42OWHC3TPRN2I6NNV3ZSJ';
const OTHER_ADDRESS = 'GCEZWKCA5VLDNRLN3RPRJMRZOX3Z6G5CHCGSNFHEYVXM3XOJMDS674JZ';
const VALID_CONTRACT_ID = 'CBQ4OAIKSIQS4XHACA4KH4TKQAZX4WLEARB5HWZRZPXAKMLLRRZTWI5R';

function makeSignedTx(source = VALID_USER_ADDRESS): string {
  return new TransactionBuilder(new Account(source, '1'), {
    fee: BASE_FEE,
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(
      Operation.payment({
        destination: OTHER_ADDRESS,
        asset: Asset.native(),
        amount: '1',
      })
    )
    .setTimeout(30)
    .build()
    .toXDR();
}

function txErrorResult(result: xdr.TransactionResultResult): xdr.TransactionResult {
  return new xdr.TransactionResult({
    feeCharged: BigInt(100),
    result,
    ext: xdr.TransactionResultExt.fromXDR(Buffer.from([0, 0, 0, 0]), 'raw'),
  });
}

describe('Soroban transaction submission', () => {
  let service: StellarService;
  let sendSpy: jest.SpyInstance;
  let getSpy: jest.SpyInstance;
  let signedXdr: string;

  const originalStellar = { ...config.stellar };
  const originalRequest = { ...config.request };
  const originalBreaker = { ...config.circuitBreaker };

  beforeEach(() => {
    jest.restoreAllMocks();
    config.stellar.transactionPollIntervalMs = 5;
    config.stellar.transactionTimeoutMs = 200;
    config.request.maxRetries = 3;
    config.request.retryInitialDelayMs = 1;
    config.request.retryMaxDelayMs = 4;

    sendSpy = jest.spyOn(SorobanServer.prototype, 'sendTransaction');
    getSpy = jest.spyOn(SorobanServer.prototype, 'getTransaction');
    service = new StellarService('https://rpc.example.com', VALID_CONTRACT_ID);
    signedXdr = makeSignedTx();
  });

  afterEach(() => {
    Object.assign(config.stellar, originalStellar);
    Object.assign(config.request, originalRequest);
    Object.assign(config.circuitBreaker, originalBreaker);
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('submits a signed transaction and returns hash and ledger after SUCCESS', async () => {
    sendSpy.mockResolvedValue({
      status: 'PENDING',
      hash: 'tx_hash_success',
      latestLedger: 100,
    });
    getSpy
      .mockResolvedValueOnce({ status: 'NOT_FOUND' })
      .mockResolvedValueOnce({
        status: 'SUCCESS',
        ledger: 12345,
        returnValue: nativeToScVal(4200n, { type: 'i128' }),
      });

    const submitted = await service.sendSorobanTransaction(signedXdr);
    expect(submitted).toEqual({
      success: true,
      transactionHash: 'tx_hash_success',
      status: 'pending',
    });

    const result = await service.waitForTransaction(submitted.transactionHash!);
    expect(result).toEqual({
      success: true,
      transactionHash: 'tx_hash_success',
      status: 'success',
      ledger: 12345,
      returnValue: 4200n,
    });
    expect(sendSpy).toHaveBeenCalledTimes(1);
    expect(getSpy).toHaveBeenCalledTimes(2);
    expect(getSpy).toHaveBeenCalledWith('tx_hash_success');
  });

  it('accepts DUPLICATE submissions as pending', async () => {
    sendSpy.mockResolvedValue({
      status: 'DUPLICATE',
      hash: 'tx_hash_dup',
      latestLedger: 101,
    });

    const result = await service.sendSorobanTransaction(signedXdr);
    expect(result).toEqual({
      success: true,
      transactionHash: 'tx_hash_dup',
      status: 'pending',
    });
  });

  it('decodes ERROR result codes and reports submission failure', async () => {
    sendSpy.mockResolvedValue({
      status: 'ERROR',
      hash: 'tx_hash_error',
      errorResult: txErrorResult(xdr.TransactionResultResult.txBadSeq()),
    });

    const result = await service.sendSorobanTransaction(signedXdr);
    expect(result).toEqual({
      success: false,
      transactionHash: 'tx_hash_error',
      status: 'failed',
      error: 'txBadSeq',
    });
  });

  it('decodes invokeHostFunction failure codes inside txFailed', async () => {
    const op = xdr.OperationResult.opInner(
      xdr.OperationResultTr.invokeHostFunction(
        xdr.InvokeHostFunctionResult.invokeHostFunctionTrapped()
      )
    );
    sendSpy.mockResolvedValue({
      status: 'ERROR',
      hash: 'tx_hash_trapped',
      errorResult: txErrorResult(xdr.TransactionResultResult.txFailed([op])),
    });

    const result = await service.sendSorobanTransaction(signedXdr);
    expect(result.success).toBe(false);
    expect(result.error).toBe('txFailed: invokeHostFunctionTrapped');
  });

  it('retries TRY_AGAIN_LATER with backoff and then succeeds', async () => {
    sendSpy
      .mockResolvedValueOnce({ status: 'TRY_AGAIN_LATER', hash: '', latestLedger: 1 })
      .mockResolvedValueOnce({ status: 'TRY_AGAIN_LATER', hash: '', latestLedger: 2 })
      .mockResolvedValueOnce({ status: 'PENDING', hash: 'tx_hash_retry', latestLedger: 3 });

    const result = await service.sendSorobanTransaction(signedXdr);
    expect(result).toEqual({
      success: true,
      transactionHash: 'tx_hash_retry',
      status: 'pending',
    });
    expect(sendSpy).toHaveBeenCalledTimes(3);
  });

  it('bounds TRY_AGAIN_LATER retries to MAX_RETRIES', async () => {
    sendSpy.mockResolvedValue({ status: 'TRY_AGAIN_LATER', hash: '', latestLedger: 1 });

    const result = await service.sendSorobanTransaction(signedXdr);
    expect(result.success).toBe(false);
    expect(result.status).toBe('failed');
    expect(result.error).toContain('after 4 attempts');
    expect(sendSpy).toHaveBeenCalledTimes(4);
  });

  it('returns pending with the hash on polling timeout instead of throwing', async () => {
    getSpy.mockResolvedValue({ status: 'NOT_FOUND' });

    const result = await service.waitForTransaction('tx_hash_pending', 30);
    expect(result).toEqual({
      success: false,
      transactionHash: 'tx_hash_pending',
      status: 'pending',
      message: 'Transaction confirmation timeout',
    });
    expect(getSpy).toHaveBeenCalled();
  });

  it('uses the default 30s polling timeout from config', async () => {
    let now = 0;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    jest.spyOn(global, 'setTimeout').mockImplementation(((cb: () => void) => {
      cb();
      return 0 as unknown as NodeJS.Timeout;
    }) as typeof setTimeout);
    config.stellar.transactionTimeoutMs = 30000;
    config.stellar.transactionPollIntervalMs = 1000;
    const freshService = new StellarService('https://rpc.example.com', VALID_CONTRACT_ID);
    getSpy.mockImplementation(async () => {
      now += 1000;
      return { status: 'NOT_FOUND' };
    });

    const result = await freshService.waitForTransaction('tx_hash_default_timeout');

    expect(result.status).toBe('pending');
    expect(result.transactionHash).toBe('tx_hash_default_timeout');
    expect(getSpy).toHaveBeenCalledTimes(30);
  });

  it('reports FAILED transactions with decoded error and ledger', async () => {
    getSpy.mockResolvedValue({
      status: 'FAILED',
      ledger: 777,
      resultXdr: txErrorResult(xdr.TransactionResultResult.txBadSeq()),
    });

    const result = await service.waitForTransaction('tx_hash_failed', 30);
    expect(result).toEqual({
      success: false,
      transactionHash: 'tx_hash_failed',
      status: 'failed',
      ledger: 777,
      error: 'txBadSeq',
    });
  });

  it('fails when the source account does not match the expected address', async () => {
    await expect(
      service.submitSignedTransaction(signedXdr, OTHER_ADDRESS)
    ).rejects.toThrow('Transaction source account does not match authenticated user address');
    expect(sendSpy).not.toHaveBeenCalled();
  });

  it('fails fast when the circuit breaker is open', async () => {
    config.circuitBreaker.minRequests = 1;
    config.circuitBreaker.failureThreshold = 0.5;
    const breakerService = new StellarService('https://rpc.example.com', VALID_CONTRACT_ID);
    sendSpy.mockRejectedValue(new Error('rpc down'));

    await expect(breakerService.sendSorobanTransaction(signedXdr)).rejects.toThrow(
      'Failed to submit Soroban transaction'
    );
    sendSpy.mockClear();

    await expect(breakerService.sendSorobanTransaction(signedXdr)).rejects.toThrow(
      'Soroban RPC circuit breaker is open'
    );
    expect(sendSpy).not.toHaveBeenCalled();
  });

  it('maps an RPC ERROR failure to HTTP 400 in the submit controller', async () => {
    let submitHandler: any;
    jest.isolateModules(() => {
      jest.doMock('../../services/stellar.service', () => ({
        StellarService: jest.fn(() => ({
          submitSignedTransaction: jest.fn().mockResolvedValue({
            success: false,
            transactionHash: 'tx_hash_error',
            status: 'failed',
            error: 'txBadSeq',
          }),
          waitForTransaction: jest.fn(),
        })),
      }));
      const controller = require('../../controllers/lending.controller');
      submitHandler = controller.submit;
    });
    jest.dontMock('../../services/stellar.service');

    const status = jest.fn().mockReturnThis();
    const json = jest.fn();
    const next = jest.fn();

    await submitHandler(
      { user: { address: VALID_USER_ADDRESS }, body: { xdr: signedXdr } },
      { status, json },
      next
    );

    expect(next).not.toHaveBeenCalled();
    expect(status).toHaveBeenCalledWith(400);
    expect(json).toHaveBeenCalledWith({ success: false, error: 'txBadSeq' });
  });
});

// ---------------------------------------------------------------------------
// Return-value and error-decoding branches
// ---------------------------------------------------------------------------

describe('return-value and error decoding branches', () => {
  let service: StellarService;

  beforeEach(() => {
    jest.restoreAllMocks();
    service = new StellarService('https://rpc.example.com', VALID_CONTRACT_ID);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('returns undefined when the decoded return value cannot be converted', async () => {
    const getSpy = jest.spyOn(SorobanServer.prototype, 'getTransaction');
    getSpy.mockResolvedValue({
      status: 'SUCCESS',
      ledger: 11,
      returnValue: { not: 'an-scval' },
    });

    const result = await service.waitForTransaction('tx_hash_bad_retval', 30);

    expect(result).toEqual({
      success: true,
      transactionHash: 'tx_hash_bad_retval',
      status: 'success',
      ledger: 11,
    });
  });

  it('decodes an ERROR status described only by a base64 result XDR', async () => {
    const sendSpy = jest.spyOn(SorobanServer.prototype, 'sendTransaction');
    const failedResult = txErrorResult(xdr.TransactionResultResult.txFailed([]));
    sendSpy.mockResolvedValue({
      status: 'ERROR',
      hash: 'tx_hash_xdr',
      errorResultXdr: failedResult.toXDR('base64'),
    });

    const result = await service.sendSorobanTransaction(makeSignedTx());

    expect(result.success).toBe(false);
    expect(result.error).toBe('txFailed');
  });

  it('falls back to the generic failure message for an undecodable result payload', async () => {
    const sendSpy = jest.spyOn(SorobanServer.prototype, 'sendTransaction');
    sendSpy.mockResolvedValue({
      status: 'ERROR',
      hash: 'tx_hash_plain',
      errorResult: {
        result: () => ({ switch: () => ({ name: 'txFailed' }), results: () => [] }),
      },
    });

    const result = await service.sendSorobanTransaction(makeSignedTx());

    expect(result.success).toBe(false);
    expect(result.error).toBe('txFailed');
  });

  it('reports the generic failure message when the result payload cannot be parsed', async () => {
    const sendSpy = jest.spyOn(SorobanServer.prototype, 'sendTransaction');
    sendSpy.mockResolvedValue({
      status: 'ERROR',
      hash: 'tx_hash_bad_xdr',
      errorResultXdr: 'not-valid-base64-result-xdr',
    });

    const result = await service.sendSorobanTransaction(makeSignedTx());

    expect(result.success).toBe(false);
    expect(result.error).toBe('Transaction failed');
  });
});
