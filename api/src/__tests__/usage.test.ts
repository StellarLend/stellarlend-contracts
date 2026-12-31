import axios from 'axios';
import {
  authenticate,
  borrowAssets,
  checkHealth,
  completeLendingCycle,
  depositCollateral,
  errorHandlingExamples,
  repayDebt,
  submitSignedTransaction,
  withdrawCollateral,
} from '../../examples/usage';

const PREPARED = { xdr: 'prepared_tx_xdr', networkPassphrase: 'Test SDF Network ; September 2015' };
const SUBMITTED = {
  success: true,
  status: 'success' as const,
  transactionHash: 'tx-1',
  ledger: 4242,
};

describe('API usage examples', () => {
  let getSpy: jest.SpyInstance;
  let postSpy: jest.SpyInstance;
  let consoleErrorSpy: jest.SpyInstance;
  let consoleLogSpy: jest.SpyInstance;

  beforeEach(() => {
    getSpy = jest.spyOn(axios, 'get').mockResolvedValue({ data: { status: 'healthy' } });
    postSpy = jest.spyOn(axios, 'post').mockResolvedValue({ data: PREPARED });
    consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    consoleLogSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it.each([
    ['deposit', depositCollateral],
    ['borrow', borrowAssets],
    ['repay', repayDebt],
    ['withdraw', withdrawCollateral],
  ])('prepares a %s transaction and returns the unsigned envelope', async (_operation, request) => {
    await expect(request('G-user', '1')).resolves.toEqual(PREPARED);

    expect(postSpy).toHaveBeenCalledTimes(1);
    expect(postSpy).toHaveBeenCalledWith(
      expect.stringMatching(/\/lending\/(deposit|borrow|repay|withdraw)$/),
      expect.objectContaining({ userAddress: 'G-user', amount: '1' })
    );
    expect(JSON.stringify((postSpy as jest.Mock).mock.calls)).not.toContain('userSecret');
  });

  it('forwards an optional asset address with the request', async () => {
    await depositCollateral('G-user', '1', 'C-asset');

    expect(postSpy).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ assetAddress: 'C-asset' })
    );
  });

  it.each(['', '0', '-1', '1.5', '1e3', ' 1'])(
    'rejects invalid amount %j without a request',
    async (amount) => {
      await expect(depositCollateral('G-user', amount)).rejects.toThrow(
        'Amount must be a positive whole number of stroops'
      );
      expect(postSpy).not.toHaveBeenCalled();
    }
  );

  it('accepts the maximum supported amount without numeric coercion', async () => {
    const amount = '9223372036854775807';

    await depositCollateral('G-user', amount);

    expect(postSpy).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ amount }));
  });

  it('rejects amounts above the supported maximum', async () => {
    await expect(depositCollateral('G-user', '9223372036854775808')).rejects.toThrow(
      'Amount exceeds the maximum allowed stroops'
    );
    expect(postSpy).not.toHaveBeenCalled();
  });

  it.each([
    ['', '1'],
    ['G-user', ''],
  ])('rejects missing required values before sending', async (address, amount) => {
    await expect(depositCollateral(address, amount)).rejects.toThrow();
    expect(postSpy).not.toHaveBeenCalled();
  });

  describe('submitSignedTransaction', () => {
    it('relays the signed XDR with the bearer token', async () => {
      postSpy.mockResolvedValueOnce({ data: SUBMITTED });

      await expect(submitSignedTransaction('signed_xdr', 'jwt-token')).resolves.toEqual(SUBMITTED);

      expect(postSpy).toHaveBeenCalledTimes(1);
      expect(postSpy).toHaveBeenCalledWith(
        expect.stringMatching(/\/lending\/submit$/),
        { xdr: 'signed_xdr' },
        { headers: { Authorization: 'Bearer jwt-token' } }
      );
    });

    it('rejects a missing XDR or token before sending', async () => {
      await expect(submitSignedTransaction('', 'jwt-token')).rejects.toThrow(
        'Signed transaction XDR is required'
      );
      await expect(submitSignedTransaction('signed_xdr', '')).rejects.toThrow(
        'Auth token is required'
      );
      expect(postSpy).not.toHaveBeenCalled();
    });

    it('logs the HTTP status without exposing API error payloads', async () => {
      const axiosError = Object.assign(new Error('request failed'), {
        isAxiosError: true,
        response: { status: 400, data: { error: 'S-sensitive-value' } },
      });
      jest.spyOn(axios, 'isAxiosError').mockReturnValue(true);
      postSpy.mockRejectedValueOnce(axiosError);

      await expect(submitSignedTransaction('signed_xdr', 'jwt-token')).rejects.toBe(axiosError);

      expect(consoleErrorSpy).toHaveBeenCalledWith('❌ Submit failed with HTTP 400');
      expect(consoleErrorSpy).not.toHaveBeenCalledWith(expect.stringContaining('S-sensitive-value'));
    });
  });

  describe('challenge authentication helpers', () => {
    it('exchanges the signed challenge for a bearer token', async () => {
      postSpy.mockResolvedValueOnce({ data: { token: 'jwt-token' } });

      await expect(authenticate('G-user', 'n-1', 'sig')).resolves.toBe('jwt-token');

      expect(postSpy).toHaveBeenCalledTimes(1);
      expect(postSpy).toHaveBeenCalledWith(
        expect.stringMatching(/\/lending\/auth\/token$/),
        { address: 'G-user', network: 'testnet', nonce: 'n-1', signedChallenge: 'sig' }
      );
    });
  });

  it('reports unhealthy status as a failure', async () => {
    getSpy.mockResolvedValueOnce({ data: { status: 'degraded' } });

    await expect(checkHealth()).rejects.toThrow('API health check failed');
    expect(consoleErrorSpy).toHaveBeenCalled();
  });

  it('completes the prepare-only lending cycle', async () => {
    await expect(completeLendingCycle()).resolves.toBeUndefined();

    expect(getSpy).toHaveBeenCalledTimes(1);
    expect(postSpy).toHaveBeenCalledTimes(4);
  });

  it('aborts the lending cycle when a prepare step fails', async () => {
    postSpy.mockRejectedValueOnce(new Error('network unavailable'));

    await expect(completeLendingCycle()).rejects.toThrow('network unavailable');
    expect(postSpy).toHaveBeenCalledTimes(1);
    expect(consoleErrorSpy).toHaveBeenCalledWith('❌ Deposit failed');
    expect(consoleLogSpy).not.toHaveBeenCalledWith(expect.stringContaining('private detail'));
  });

  it('keeps concurrent prepare requests independent', async () => {
    postSpy
      .mockResolvedValueOnce({ data: { ...PREPARED, xdr: 'xdr-a' } })
      .mockResolvedValueOnce({ data: { ...PREPARED, xdr: 'xdr-b' } });

    const results = await Promise.all([
      depositCollateral('G-a', '1'),
      depositCollateral('G-b', '2'),
    ]);

    expect(results.map(({ xdr }) => xdr)).toEqual(['xdr-a', 'xdr-b']);
    expect(postSpy).toHaveBeenCalledTimes(2);
  });

  it('keeps the documented error-handling example non-fatal', async () => {
    postSpy.mockRejectedValue(new Error('rejected extra field'));

    await expect(errorHandlingExamples()).resolves.toBeUndefined();
    expect(postSpy).toHaveBeenCalled();
  });
});
