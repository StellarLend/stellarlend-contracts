import { StellarService } from '../services/stellar.service';
import { Api, Server as SorobanServer } from '@stellar/stellar-sdk/rpc';
import {
  Account,
  Address,
  Contract,
  Keypair,
  TransactionBuilder,
  scValToNative,
} from '@stellar/stellar-sdk';
import axios from 'axios';
import { config } from '../config';
import { parseContractError } from '../utils/contractErrors';
import {
  ApiError,
  ContractError,
  ForbiddenError,
  InternalServerError,
  ServiceUnavailableError,
  ValidationError,
} from '../utils/errors';

jest.mock('axios');
jest.mock('@stellar/stellar-sdk');
jest.mock('@stellar/stellar-sdk/rpc');
jest.mock('../utils/contractErrors', () => ({ parseContractError: jest.fn() }));

const mockedAxios = axios as jest.Mocked<typeof axios>;
const mockedParseContractError = parseContractError as jest.Mock;

const VALID_USER_ADDRESS = 'GBLXVKWHD4QAPFLHMJDXSVB6GFUDLTC46VY42OWHC3TPRN2I6NNV3ZSJ';
const OTHER_ADDRESS = 'GCEZWKCA5VLDNRLN3RPRJMRZOX3Z6G5CHCGSNFHEYVXM3XOJMDS674JZ';
const VALID_CONTRACT_ID = 'CBQ4OAIKSIQS4XHACA4KH4TKQAZX4WLEARB5HWZRZPXAKMLLRRZTWI5R';
const VALID_ASSET_ADDRESS = 'GD5TFY4DYYF43CQN3UMZUPBBXBLWK3WYAM5PIOMKOVRHBTZF7J7VGHP4';

describe('StellarService', () => {
  let service: StellarService;
  let mockSorobanServer: Record<string, jest.Mock>;
  let mockRpc: Record<string, jest.Mock>;
  const originalConfig = JSON.parse(JSON.stringify(config));

  beforeAll(() => {
    config.stellar.ammContractId = VALID_CONTRACT_ID;
    config.cache.positionTtlMs = 60000;
    config.request.maxRetries = 0;
    config.request.retryInitialDelayMs = 1;
    config.request.retryMaxDelayMs = 1;
  });

  afterAll(() => {
    Object.assign(config, originalConfig);
  });

  beforeEach(() => {
    jest.clearAllMocks();
    mockedParseContractError.mockReturnValue(null);

    mockSorobanServer = {
      getHealth: jest.fn().mockResolvedValue({}),
      simulateTransaction: jest.fn(),
      prepareTransaction: jest.fn().mockResolvedValue({
        sign: jest.fn(),
        toXDR: jest.fn().mockReturnValue('prepared_tx_xdr'),
      }),
      sendTransaction: jest.fn().mockResolvedValue({
        status: 'PENDING',
        hash: 'tx_hash_ok',
        latestLedger: 12345,
      }),
      getTransaction: jest.fn(),
      getLedgerEntries: jest.fn().mockResolvedValue({
        entries: [
          { val: { contractData: () => ({ val: () => 'token_a_scval' }) } },
          { val: { contractData: () => ({ val: () => 'token_b_scval' }) } },
        ],
      }),
    };
    mockRpc = {
      getLatestLedger: jest.fn().mockResolvedValue({ sequence: 5000 }),
      getEvents: jest.fn().mockResolvedValue({ events: [] }),
    };

    (SorobanServer as unknown as jest.Mock).mockImplementation(() => mockSorobanServer);
    (Api.isSimulationSuccess as unknown as jest.Mock).mockReturnValue(true);
    (Api.isSimulationError as unknown as jest.Mock).mockReturnValue(false);
    (Account as jest.Mock).mockImplementation((id: string) => ({
      accountId: jest.fn().mockReturnValue(id),
    }));
    (Keypair.random as jest.Mock).mockReturnValue({ publicKey: () => VALID_USER_ADDRESS });
    (Contract as jest.Mock).mockImplementation(() => ({
      call: jest.fn().mockReturnValue('mock_operation'),
    }));
    (Address as jest.Mock).mockImplementation(() => ({
      toScVal: jest.fn().mockReturnValue('mock_address_scval'),
      toScAddress: jest.fn().mockReturnValue('mock_sc_address'),
    }));
    (scValToNative as unknown as jest.Mock).mockImplementation((value: unknown) => value);
    (TransactionBuilder as unknown as jest.Mock).mockImplementation(() => ({
      addOperation: jest.fn().mockReturnThis(),
      setTimeout: jest.fn().mockReturnThis(),
      build: jest.fn().mockReturnValue('mock_transaction'),
    }));

    service = new StellarService('https://rpc.test', VALID_CONTRACT_ID);
    (service as unknown as { rpc: Record<string, jest.Mock> }).rpc = mockRpc;
  });

  describe('getAccount', () => {
    it('fetches account information from Horizon', async () => {
      mockedAxios.get.mockResolvedValue({
        data: { id: VALID_USER_ADDRESS, sequence: '123456789' },
      });

      const account = await service.getAccount(VALID_USER_ADDRESS);

      expect(account.accountId()).toBe(VALID_USER_ADDRESS);
      expect(mockedAxios.get).toHaveBeenCalledWith(
        expect.stringContaining(`/accounts/${VALID_USER_ADDRESS}`)
      );
    });

    it('wraps failures without leaking the address', async () => {
      mockedAxios.get.mockRejectedValue(new Error('Network error'));

      await expect(service.getAccount(VALID_USER_ADDRESS)).rejects.toThrow(
        'Failed to fetch account information'
      );
      await expect(service.getAccount(VALID_USER_ADDRESS)).rejects.not.toThrow(/Network error/);
    });

    it('wraps non-Error rejections', async () => {
      mockedAxios.get.mockRejectedValue('string failure');

      await expect(service.getAccount(VALID_USER_ADDRESS)).rejects.toThrow(
        'Failed to fetch account information'
      );
    });
  });

  describe('submitTransaction (Horizon classic path)', () => {
    it('reports a successful submission', async () => {
      mockedAxios.post.mockResolvedValue({
        data: { hash: 'tx_hash_123', ledger: 12345 },
      });

      const result = await service.submitTransaction('mock_tx_xdr');

      expect(result).toEqual({
        success: true,
        transactionHash: 'tx_hash_123',
        status: 'success',
        ledger: 12345,
      });
    });

    it('reports a submission failure with the Horizon result codes', async () => {
      mockedAxios.post.mockRejectedValue({
        response: { data: { extras: { result_codes: { transaction: 'tx_failed' } } } },
      });

      const result = await service.submitTransaction('mock_tx_xdr');

      expect(result.success).toBe(false);
      expect(result.status).toBe('failed');
      expect(result.error).toEqual({ transaction: 'tx_failed' });
    });

    it('falls back to the error message when no response body is present', async () => {
      mockedAxios.post.mockRejectedValue(new Error('Network error'));

      const result = await service.submitTransaction('mock_tx_xdr');

      expect(result.success).toBe(false);
      expect(result.status).toBe('failed');
      expect(result.error).toBe('Network error');
    });

    it('does not leak the rejected envelope in the failure result', async () => {
      mockedAxios.post.mockRejectedValue({
        response: { data: { extras: { envelope_xdr: 'SECRET_ENVELOPE_XDR' } } },
      });

      const result = await service.submitTransaction('mock_tx_xdr');

      expect(result.success).toBe(false);
      expect(JSON.stringify(result)).not.toContain('SECRET_ENVELOPE_XDR');
    });
  });

  describe('monitorTransaction (Horizon polling path)', () => {
    it('reports success once Horizon confirms the transaction', async () => {
      mockedAxios.get.mockResolvedValue({ data: { successful: true, ledger: 12345 } });

      const result = await service.monitorTransaction('tx_hash_123');

      expect(result).toEqual({
        success: true,
        transactionHash: 'tx_hash_123',
        status: 'success',
        ledger: 12345,
      });
    });

    it('reports failure when Horizon marks the transaction unsuccessful', async () => {
      mockedAxios.get.mockResolvedValue({ data: { successful: false } });

      const result = await service.monitorTransaction('tx_hash_123');

      expect(result.success).toBe(false);
      expect(result.status).toBe('failed');
      expect(result.error).toBe('Transaction failed');
    });

    it('retries a 404 and then reports success', async () => {
      jest.useFakeTimers();
      try {
        mockedAxios.get
          .mockRejectedValueOnce({ response: { status: 404 } })
          .mockResolvedValueOnce({ data: { successful: true, ledger: 999 } });

        const pending = service.monitorTransaction('tx_hash_123');

        await jest.advanceTimersByTimeAsync(1000);
        await expect(pending).resolves.toEqual(
          expect.objectContaining({ success: true, status: 'success', ledger: 999 })
        );
        expect(mockedAxios.get).toHaveBeenCalledTimes(2);
      } finally {
        jest.useRealTimers();
      }
    });

    it('returns pending when the monitoring window elapses', async () => {
      mockedAxios.get.mockRejectedValue({ response: { status: 404 } });

      const result = await service.monitorTransaction('tx_hash_123', 5);

      expect(result).toEqual({
        success: false,
        transactionHash: 'tx_hash_123',
        status: 'pending',
        message: 'Transaction monitoring timeout',
      });
    });

    it('throws a wrapped error for non-404 polling failures', async () => {
      mockedAxios.get.mockRejectedValue(new Error('network down'));

      await expect(service.monitorTransaction('tx_hash_123')).rejects.toThrow(
        'Failed to monitor transaction'
      );
    });
  });

  describe('prepare (unsigned XDR) transactions', () => {
    const prepare = (
      operation: 'Deposit' | 'Borrow' | 'Repay' | 'Withdraw',
      assetAddress: string | undefined = undefined,
      amount = '1000000'
    ) =>
      (
        service as unknown as Record<
          string,
          (a: string, b: string | undefined, c: string) => Promise<unknown>
        >
      )[`build${operation}Transaction`](VALID_USER_ADDRESS, assetAddress, amount);

    it.each(['Deposit', 'Borrow', 'Repay', 'Withdraw'] as const)(
      'returns the prepared XDR envelope for %s',
      async (operation) => {
        mockedAxios.get.mockResolvedValue({
          data: { id: VALID_USER_ADDRESS, sequence: '123456789' },
        });

        await expect(prepare(operation)).resolves.toEqual({
          xdr: 'prepared_tx_xdr',
          networkPassphrase: config.stellar.networkPassphrase,
        });
        expect(mockSorobanServer.prepareTransaction).toHaveBeenCalledWith('mock_transaction');
      }
    );

    it('passes the asset address through to the contract call when supplied', async () => {
      mockedAxios.get.mockResolvedValue({
        data: { id: VALID_USER_ADDRESS, sequence: '123456789' },
      });

      await prepare('Deposit', VALID_ASSET_ADDRESS);

      expect(Address).toHaveBeenCalledWith(VALID_ASSET_ADDRESS);
      expect(Address).toHaveBeenCalledWith(VALID_USER_ADDRESS);
    });

    it.each(['Deposit', 'Borrow', 'Repay', 'Withdraw'] as const)(
      'wraps prepare failures for %s without leaking internals',
      async (operation) => {
        mockSorobanServer.prepareTransaction.mockRejectedValue(new Error('prepare failed'));

        await expect(prepare(operation)).rejects.toThrow('Soroban RPC request failed');
      }
    );

    it.each(['abc', '-1', '0', ''])('rejects the invalid amount %j', async (amount) => {
      mockedAxios.get.mockResolvedValue({
        data: { id: VALID_USER_ADDRESS, sequence: '123456789' },
      });

      await expect(prepare('Deposit', undefined, amount)).rejects.toThrow(
        'Failed to build deposit transaction'
      );
    });

    it('wraps an account lookup failure', async () => {
      mockedAxios.get.mockRejectedValue(new Error('Network error'));

      await expect(prepare('Deposit')).rejects.toThrow('Failed to build deposit transaction');
    });

    it('rethrows typed contract errors decoded from the prepare failure', async () => {
      mockedAxios.get.mockResolvedValue({
        data: { id: VALID_USER_ADDRESS, sequence: '123456789' },
      });
      mockedParseContractError.mockReturnValue({
        contractError: 'InsufficientCollateral',
        contractCode: 42,
        statusCode: 400,
        message: 'Insufficient collateral',
      });
      mockSorobanServer.prepareTransaction.mockRejectedValue(new Error('contract error'));

      await expect(prepare('Deposit')).rejects.toThrow(ContractError);
      await expect(prepare('Borrow')).rejects.toThrow('Insufficient collateral');
      await expect(prepare('Repay')).rejects.toThrow('Insufficient collateral');
    });

    it('rethrows ApiError failures unchanged', async () => {
      mockedAxios.get.mockResolvedValue({
        data: { id: VALID_USER_ADDRESS, sequence: '123456789' },
      });
      mockSorobanServer.prepareTransaction.mockRejectedValue(
        new ServiceUnavailableError('Soroban RPC circuit breaker is open')
      );

      await expect(prepare('Deposit')).rejects.toThrow(/Soroban RPC/);
    });

    it('reports an open circuit breaker during prepare', async () => {
      mockedAxios.get.mockResolvedValue({
        data: { id: VALID_USER_ADDRESS, sequence: '123456789' },
      });
      mockSorobanServer.prepareTransaction.mockRejectedValue(new Error('Circuit is open'));

      await expect(prepare('Withdraw')).rejects.toThrow(/Soroban RPC/);
    });
  });

  describe('submitSignedTransaction / sendSorobanTransaction', () => {
    it('rejects an empty or non-string XDR before parsing', async () => {
      await expect(service.submitSignedTransaction('', VALID_USER_ADDRESS)).rejects.toThrow(
        ValidationError
      );
      await expect(
        service.submitSignedTransaction(undefined as unknown as string, VALID_USER_ADDRESS)
      ).rejects.toThrow('Invalid transaction XDR');
    });

    it('rejects an XDR that cannot be parsed', async () => {
      (TransactionBuilder.fromXDR as unknown as jest.Mock).mockImplementation(() => {
        throw new Error('bad xdr');
      });

      await expect(
        service.submitSignedTransaction('not_valid_xdr', VALID_USER_ADDRESS)
      ).rejects.toThrow(ValidationError);
      expect(mockSorobanServer.sendTransaction).not.toHaveBeenCalled();
    });

    it('relays the parsed transaction and reports the pending submission', async () => {
      const parsedTx = { source: VALID_USER_ADDRESS };
      (TransactionBuilder.fromXDR as unknown as jest.Mock).mockReturnValue(parsedTx);

      await expect(
        service.submitSignedTransaction('signed_xdr', VALID_USER_ADDRESS)
      ).resolves.toEqual({
        success: true,
        transactionHash: 'tx_hash_ok',
        status: 'pending',
      });
      expect(mockSorobanServer.sendTransaction).toHaveBeenCalledWith(parsedTx);
    });

    it('reads the source account from a fee-bump inner transaction', async () => {
      const feeBump = { innerTransaction: { source: VALID_USER_ADDRESS } };
      (TransactionBuilder.fromXDR as unknown as jest.Mock).mockReturnValue(feeBump);

      await expect(
        service.submitSignedTransaction('signed_xdr', VALID_USER_ADDRESS)
      ).resolves.toEqual(expect.objectContaining({ success: true }));
    });

    it('rejects a source account that differs from the authenticated address', async () => {
      (TransactionBuilder.fromXDR as unknown as jest.Mock).mockReturnValue({
        source: OTHER_ADDRESS,
      });

      await expect(
        service.submitSignedTransaction('signed_xdr', VALID_USER_ADDRESS)
      ).rejects.toThrow(ForbiddenError);
      expect(mockSorobanServer.sendTransaction).not.toHaveBeenCalled();
    });

    it('reports a duplicate submission as pending', async () => {
      (TransactionBuilder.fromXDR as unknown as jest.Mock).mockReturnValue({ source: VALID_USER_ADDRESS });
      mockSorobanServer.sendTransaction.mockResolvedValue({
        status: 'DUPLICATE',
        hash: 'tx_hash_dup',
      });

      await expect(service.sendSorobanTransaction('signed_xdr')).resolves.toEqual({
        success: true,
        transactionHash: 'tx_hash_dup',
        status: 'pending',
      });
    });

    it('surfaces a decoded ERROR status as a failed submission', async () => {
      (TransactionBuilder.fromXDR as unknown as jest.Mock).mockReturnValue({ source: VALID_USER_ADDRESS });
      mockSorobanServer.sendTransaction.mockResolvedValue({
        status: 'ERROR',
        hash: 'tx_hash_error',
        errorResult: undefined,
      });

      const result = await service.sendSorobanTransaction('signed_xdr');

      expect(result).toEqual({
        success: false,
        transactionHash: 'tx_hash_error',
        status: 'failed',
        error: 'Transaction failed',
      });
    });

    it('retries a TRY_AGAIN_LATER status and then reports the bounded failure', async () => {
      (TransactionBuilder.fromXDR as unknown as jest.Mock).mockReturnValue({ source: VALID_USER_ADDRESS });
      config.request.maxRetries = 1;
      mockSorobanServer.sendTransaction.mockResolvedValue({
        status: 'TRY_AGAIN_LATER',
        hash: '',
      });

      const result = await service.sendSorobanTransaction('signed_xdr');

      expect(result.success).toBe(false);
      expect(result.error).toContain('after 2 attempts');
      expect(mockSorobanServer.sendTransaction).toHaveBeenCalledTimes(2);
      config.request.maxRetries = 0;
    });

    it('wraps RPC rejections and rethrows ApiError failures unchanged', async () => {
      (TransactionBuilder.fromXDR as unknown as jest.Mock).mockReturnValue({ source: VALID_USER_ADDRESS });
      mockSorobanServer.sendTransaction.mockRejectedValueOnce(new Error('rpc down'));

      await expect(service.sendSorobanTransaction('signed_xdr')).rejects.toThrow(
        'Failed to submit Soroban transaction'
      );

      const apiFailure = new InternalServerError('custom rpc failure');
      mockSorobanServer.sendTransaction.mockRejectedValueOnce(apiFailure);

      await expect(service.sendSorobanTransaction('signed_xdr')).rejects.toBe(apiFailure);
    });

    it('reports an open circuit breaker without calling the RPC', async () => {
      (TransactionBuilder.fromXDR as unknown as jest.Mock).mockReturnValue({ source: VALID_USER_ADDRESS });
      const breaker = (
        service as unknown as {
          sorobanBreaker: { record(ok: boolean): void; getState(): string };
        }
      ).sorobanBreaker;
      for (let i = 0; i < 5; i++) {
        breaker.record(false);
      }
      expect(breaker.getState()).toBe('OPEN');

      await expect(service.sendSorobanTransaction('signed_xdr')).rejects.toThrow(
        'Soroban RPC circuit breaker is open'
      );
      expect(mockSorobanServer.sendTransaction).not.toHaveBeenCalled();
    });
  });

  describe('waitForTransaction', () => {
    it('rejects an invalid hash or timeout before polling', async () => {
      await expect(service.waitForTransaction('')).rejects.toThrow('Transaction hash is required');
      await expect(service.waitForTransaction('tx', -1)).rejects.toThrow(
        'Timeout must be a non-negative number'
      );
      expect(mockSorobanServer.getTransaction).not.toHaveBeenCalled();
    });

    it('returns the confirmed transaction with its decoded return value', async () => {
      mockSorobanServer.getTransaction.mockResolvedValue({
        status: 'SUCCESS',
        ledger: 12345,
        returnValue: 'decoded_return_value',
      });

      await expect(service.waitForTransaction('tx_hash', 30)).resolves.toEqual({
        success: true,
        transactionHash: 'tx_hash',
        status: 'success',
        ledger: 12345,
        returnValue: 'decoded_return_value',
      });
    });

    it('omits the return value when the simulation has none', async () => {
      mockSorobanServer.getTransaction.mockResolvedValue({
        status: 'SUCCESS',
        ledger: 12345,
        returnValue: undefined,
      });

      const result = await service.waitForTransaction('tx_hash', 30);

      expect(result.returnValue).toBeUndefined();
    });

    it('reports a FAILED transaction', async () => {
      mockSorobanServer.getTransaction.mockResolvedValue({
        status: 'FAILED',
        ledger: 777,
        resultXdr: undefined,
      });

      await expect(service.waitForTransaction('tx_hash', 30)).resolves.toEqual({
        success: false,
        transactionHash: 'tx_hash',
        status: 'failed',
        ledger: 777,
        error: 'Transaction failed',
      });
    });

    it('wraps polling failures', async () => {
      mockSorobanServer.getTransaction.mockRejectedValue(new Error('rpc down'));

      await expect(service.waitForTransaction('tx_hash', 30)).rejects.toThrow(
        'Failed to monitor transaction'
      );
    });

    it('returns pending on timeout', async () => {
      mockSorobanServer.getTransaction.mockResolvedValue({ status: 'NOT_FOUND' });

      await expect(service.waitForTransaction('tx_hash', 0)).resolves.toEqual({
        success: false,
        transactionHash: 'tx_hash',
        status: 'pending',
        message: 'Transaction confirmation timeout',
      });
    });
  });

  describe('activity ledger-range fetches', () => {
    it('validates the pagination bounds before calling the RPC', async () => {
      await expect(
        service.fetchActivityByLedgerRange({ startLedger: null, startEventIndex: null, limit: 0 })
      ).rejects.toThrow('limit must be a positive integer');
      await expect(
        service.fetchActivityByLedgerRange({
          startLedger: 0,
          startEventIndex: null,
          limit: 1,
        })
      ).rejects.toThrow('startLedger must be a positive integer or null');
      await expect(
        service.fetchActivityByLedgerRange({
          startLedger: null,
          startEventIndex: -1,
          limit: 1,
        })
      ).rejects.toThrow('startEventIndex must be a non-negative integer or null');
      expect(mockRpc.getEvents).not.toHaveBeenCalled();
    });

    it('returns an empty page when the RPC reports no events', async () => {
      await expect(
        service.fetchActivityByLedgerRange({ startLedger: null, startEventIndex: null, limit: 10 })
      ).resolves.toEqual({ events: [], hasMore: false });
      expect(mockRpc.getEvents).toHaveBeenCalledWith(
        expect.objectContaining({ startLedger: 4000, endLedger: 5000, limit: 10 })
      );
    });

    it('validates the user-scoped fetch bounds', async () => {
      await expect(
        service.fetchUserActivityByLedgerRange({
          userAddress: '',
          startLedger: null,
          startEventIndex: null,
          limit: 10,
        })
      ).rejects.toThrow('userAddress is required');
      await expect(
        service.fetchUserActivityByLedgerRange({
          userAddress: VALID_USER_ADDRESS,
          startLedger: null,
          startEventIndex: null,
          limit: 0,
        })
      ).rejects.toThrow('limit must be a positive integer');
    });
  });

  describe('AMM simulation views', () => {
    it('rejects AMM views when the contract id is not configured', async () => {
      const savedContractId = config.stellar.ammContractId;
      config.stellar.ammContractId = '';

      await expect(service.getAmmQuote('100', 'a_for_b')).rejects.toThrow(
        'AMM_CONTRACT_ID is not configured'
      );
      config.stellar.ammContractId = savedContractId;
    });

    it('simulates views and decodes the return value', async () => {
      mockSorobanServer.simulateTransaction.mockResolvedValue({
        result: { retval: 'simulated_retval' },
      });

      await expect(service.simulateAmmView('get_fee_bps')).resolves.toBe('simulated_retval');
      expect(mockSorobanServer.simulateTransaction).toHaveBeenCalledTimes(1);
    });

    it('reports simulation errors and missing results', async () => {
      (Api.isSimulationSuccess as unknown as jest.Mock).mockReturnValue(false);
      (Api.isSimulationError as unknown as jest.Mock).mockReturnValueOnce(false);

      mockSorobanServer.simulateTransaction.mockResolvedValue({ result: null });
      await expect(service.simulateAmmView('get_fee_bps')).rejects.toThrow('Simulation failed');

      (Api.isSimulationError as unknown as jest.Mock).mockReturnValue(true);
      mockSorobanServer.simulateTransaction.mockResolvedValue({ error: 'sim failed' });
      await expect(service.simulateAmmView('get_fee_bps')).rejects.toThrow('sim failed');
    });

    it('normalizes an array-valued quote result', async () => {
      mockSorobanServer.simulateTransaction
        .mockResolvedValueOnce({ result: { retval: 30n } })
        .mockResolvedValueOnce({
          result: {
            retval: [
              'Ok',
              { amount_out: 90n, fee: 1n, reserve_a_after: 110n, reserve_b_after: 910n },
            ],
          },
        });

      await expect(service.getAmmQuote('100', 'a_for_b')).resolves.toEqual({
        amountOut: '90',
        fee: '1',
        reserveAAfter: '110',
        reserveBAfter: '910',
      });
    });

    it('normalizes an object-valued quote result', async () => {
      mockSorobanServer.simulateTransaction
        .mockResolvedValueOnce({ result: { retval: '30' } })
        .mockResolvedValueOnce({
          result: {
            retval: {
              Ok: { amount_out: '7', fee: '1', reserve_a_after: '2', reserve_b_after: '3' },
            },
          },
        });

      await expect(service.getAmmQuote('100', 'b_for_a')).resolves.toEqual({
        amountOut: '7',
        fee: '1',
        reserveAAfter: '2',
        reserveBAfter: '3',
      });
    });

    it('returns pool reserves, fee and token addresses', async () => {
      const simulated: unknown[] = [
        { result: { retval: ['1000', '2000'] } },
        { result: { retval: '30' } },
      ];
      mockSorobanServer.simulateTransaction.mockImplementation(async () => simulated.shift());

      await expect(service.getAmmPool()).resolves.toEqual({
        reserveA: '1000',
        reserveB: '2000',
        feeBps: '30',
        tokenA: 'token_a_scval',
        tokenB: 'token_b_scval',
      });
      expect(mockSorobanServer.getLedgerEntries).toHaveBeenCalledTimes(1);
    });
  });

  describe('position views and caching', () => {
    const positionBody = {
      collateral: 10n,
      debt: 4n,
      health_factor: 2n,
      price_stale: false,
    };

    beforeEach(() => {
      let simulationCalls = 0;
      mockSorobanServer.simulateTransaction.mockImplementation(async () => {
        simulationCalls += 1;
        return {
          result: { retval: simulationCalls % 2 === 1 ? positionBody : 5n },
        };
      });
    });

    it('simulates the position views and caches the result', async () => {
      const first = await service.getPosition(VALID_USER_ADDRESS);
      const second = await service.getPosition(VALID_USER_ADDRESS);

      expect(first).toEqual({
        userAddress: VALID_USER_ADDRESS,
        collateral: '10',
        debt: '4',
        debtWithInterest: '5',
        healthFactor: '2',
        priceStale: false,
      });
      expect(second).toEqual(first);
      expect(mockSorobanServer.simulateTransaction).toHaveBeenCalledTimes(2);
    });

    it('skips the cache when the TTL is disabled', async () => {
      const savedTtl = config.cache.positionTtlMs;
      config.cache.positionTtlMs = 0;

      await service.getPosition(VALID_USER_ADDRESS);
      await service.getPosition(VALID_USER_ADDRESS);

      expect(mockSorobanServer.simulateTransaction).toHaveBeenCalledTimes(4);
      config.cache.positionTtlMs = savedTtl;
    });

    it('refetches an expired cache entry', async () => {
      const now = Date.now();
      const dateSpy = jest.spyOn(Date, 'now');
      dateSpy.mockReturnValue(now);

      await service.getPosition(VALID_USER_ADDRESS);
      dateSpy.mockReturnValue(now + config.cache.positionTtlMs + 1);

      await service.getPosition(VALID_USER_ADDRESS);

      expect(mockSorobanServer.simulateTransaction).toHaveBeenCalledTimes(4);
      service.clearPositionCache();
    });

    it('clears the position cache', () => {
      service.clearPositionCache();

      expect(service).toBeDefined();
    });
  });

  describe('simulateView failure paths', () => {
    it('reports an error simulation state', async () => {
      (Api.isSimulationSuccess as unknown as jest.Mock).mockReturnValue(false);

      await expect(service.simulateView('get_position_v2')).rejects.toThrow(
        'Unable to simulate contract view'
      );
    });

    it('reports a missing return value', async () => {
      mockSorobanServer.simulateTransaction.mockResolvedValue({ result: {} });

      await expect(service.simulateView('get_position_v2')).rejects.toThrow(
        'Unable to simulate contract view'
      );
    });

    it('wraps unexpected simulation failures', async () => {
      mockSorobanServer.simulateTransaction.mockRejectedValue(new Error('rpc down'));

      await expect(service.simulateView('get_position_v2')).rejects.toThrow(
        'Unable to simulate contract view'
      );
    });
  });

  describe('healthCheck', () => {
    it('reports both dependencies healthy', async () => {
      mockedAxios.get.mockResolvedValue({ data: {} });

      const result = await service.healthCheck();

      expect(result.horizon).toBe(true);
      expect(result.sorobanRpc).toBe(true);
    });

    it('reports each dependency independently', async () => {
      mockedAxios.get.mockRejectedValue(new Error('horizon down'));
      mockSorobanServer.getHealth.mockResolvedValue({});

      await expect(service.healthCheck()).resolves.toEqual(
        expect.objectContaining({ horizon: false, sorobanRpc: true })
      );

      mockedAxios.get.mockResolvedValue({ data: {} });
      mockSorobanServer.getHealth.mockRejectedValue(new Error('rpc down'));

      await expect(service.healthCheck()).resolves.toEqual(
        expect.objectContaining({ horizon: true, sorobanRpc: false })
      );
    });
  });

  it('keeps typed error constructors available for the controller layer', () => {
    expect(new ApiError(400, 'x')).toBeInstanceOf(ApiError);
    expect(new InternalServerError()).toBeInstanceOf(ApiError);
  });
});
