import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Account, Keypair, xdr } from '@stellar/stellar-sdk';
import {
  ContractUpdater,
  SorobanAdapter,
  calculateJitterDelay,
  createContractUpdater,
  idFor,
} from '../src/services/contract-updater';

describe('ContractUpdater deterministic fallback idempotency', () => {
  it('produces a stable id for identical requests', () => {
    const request = {
      asset: 'XLM',
      price: 100,
      source: 'test',
      observedAt: 1700000000000,
    };

    expect(idFor(request)).toBe(idFor({ ...request }));
  });

  it('changes the id when the price changes', () => {
    const request = {
      asset: 'XLM',
      price: 100,
      source: 'test',
      observedAt: 1700000000000,
    };

    expect(idFor(request)).not.toBe(idFor({ ...request, price: 101 }));
  });

  it('deduplicates identical requests without an explicit idempotencyKey', async () => {
    const adapter = {
      getLatestUpdate: vi.fn().mockResolvedValue(null),
      submit: vi.fn().mockResolvedValue({ txHash: 'tx-fallback' }),
    };
    const updater = new ContractUpdater(adapter);
    const request = {
      asset: 'XLM',
      price: 100,
      source: 'test',
      observedAt: Date.now(),
    };

    const first = await updater.submitPriceUpdate(request);
    const second = await updater.submitPriceUpdate(request);

    expect(first).toBe(second);
    expect(first.id).toBe(idFor(request));
    expect(adapter.submit).toHaveBeenCalledTimes(1);
  });
});

describe('Oracle ContractUpdater Backoff & Jitter Distribution', () => {
  const rng = () => 0.5;

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('keeps the jitter result within the exponential bound', () => {
    const base = 1000;
    const cap = 10000;

    expect(calculateJitterDelay(0, base, cap, rng)).toBeGreaterThanOrEqual(0);
    expect(calculateJitterDelay(0, base, cap, rng)).toBeLessThanOrEqual(base);
    expect(calculateJitterDelay(1, base, cap, rng)).toBeLessThanOrEqual(base * 2);
    expect(calculateJitterDelay(2, base, cap, rng)).toBeLessThanOrEqual(base * 4);
  });

  it('does not exceed the cap after the exponential bound saturates', () => {
    const base = 1000;
    const cap = 2000;

    expect(calculateJitterDelay(4, base, cap, rng)).toBeGreaterThanOrEqual(0);
    expect(calculateJitterDelay(4, base, cap, rng)).toBeLessThanOrEqual(cap);
    expect(calculateJitterDelay(10, base, cap, rng)).toBeLessThanOrEqual(cap);
  });

  it('uses the injected rng for full jitter', () => {
    expect(calculateJitterDelay(3, 250, 8000, () => 0.5)).toBe(1000);
    expect(calculateJitterDelay(3, 250, 8000, () => 0.999)).toBeLessThan(8000);
  });

  it('returns zero for non-finite attempts', () => {
    expect(calculateJitterDelay(NaN, 250, 8000, rng)).toBe(0);
    expect(calculateJitterDelay(Infinity, 250, 8000, rng)).toBe(0);
    expect(calculateJitterDelay(NaN, 250, 8000, () => 0)).toBe(
      calculateJitterDelay(0, 250, 8000, () => 0),
    );
  });
});

describe('ContractUpdater failure paths and boundaries', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  const request = (overrides = {}) => ({
    asset: 'XLM',
    price: 100,
    source: 'test',
    observedAt: Date.now(),
    idempotencyKey: 'update-1',
    ...overrides,
  });

  const aggregatedPrice = (asset: string, price: bigint) => ({
    asset,
    price,
    timestamp: Math.floor(Date.now() / 1000),
    confidence: 95,
    sources: [],
  });

  it('updatePrice_never_throws', async () => {
    const adapter = {
      getLatestUpdate: vi.fn().mockResolvedValue(null),
      submit: vi.fn().mockRejectedValue(
        Object.assign(new Error('submission rejected'), {
          code: 'INVALID_ASSET',
        }),
      ),
    };
    const updater = new ContractUpdater(adapter);

    await expect(
      updater.updatePrice(aggregatedPrice('XLM', 100n)),
    ).resolves.toMatchObject({
      success: false,
      asset: 'XLM',
      error: 'submission rejected',
    });
  });

  it('updatePrices_continues_after_one_asset_fails', async () => {
    const adapter = {
      getLatestUpdate: vi.fn().mockResolvedValue(null),
      submit: vi.fn()
        .mockRejectedValueOnce(
          Object.assign(new Error('first asset rejected'), {
            code: 'INVALID_ASSET',
          }),
        )
        .mockResolvedValueOnce({ txHash: 'tx-second' }),
    };
    const updater = new ContractUpdater(adapter);

    const results = await updater.updatePrices([
      aggregatedPrice('FAIL', 100n),
      aggregatedPrice('BTC', 200n),
    ]);

    expect(results.map(({ success }) => success)).toEqual([false, true]);
    expect(results[0].error).toBe('first asset rejected');
    expect(results[1].transactionHash).toBe('tx-second');
    expect(adapter.submit).toHaveBeenCalledTimes(2);
  });

  it('rejects stale and future requests before touching the adapter', async () => {
    const adapter = { getLatestUpdate: vi.fn(), submit: vi.fn() };
    const updater = new ContractUpdater(adapter);

    await expect(updater.submitPriceUpdate(request({ observedAt: Date.now() - 300001 }))).rejects.toThrow('stale');
    await expect(updater.submitPriceUpdate(request({ observedAt: Date.now() + 5001 }))).rejects.toThrow('stale');
    expect(adapter.getLatestUpdate).not.toHaveBeenCalled();
    expect(adapter.submit).not.toHaveBeenCalled();
  });

  it('rejects non-retryable adapter errors without retrying', async () => {
    const error = Object.assign(new Error('asset is invalid'), { code: 'INVALID_ASSET' });
    const adapter = {
      getLatestUpdate: vi.fn().mockResolvedValue(null),
      submit: vi.fn().mockRejectedValue(error),
    };
    const updater = new ContractUpdater(adapter);

    await expect(updater.submitPriceUpdate(request())).rejects.toThrow('asset is invalid');
    expect(adapter.submit).toHaveBeenCalledTimes(1);
    expect(updater.subs.get('update-1')).toMatchObject({ status: 'REJECTED', attempts: 1, error: 'asset is invalid' });
    expect(updater.latest.has('XLM')).toBe(false);
  });

  it('recovers from a retryable failure and confirms on the next attempt', async () => {
    vi.useFakeTimers();
    const adapter = {
      getLatestUpdate: vi.fn().mockResolvedValue(null),
      submit: vi.fn()
        .mockRejectedValueOnce(new Error('temporary outage'))
        .mockResolvedValueOnce({ txHash: 'tx-2' }),
    };
    const updater = new ContractUpdater(adapter);

    const update = updater.submitPriceUpdate(request());
    await vi.runAllTimersAsync();
    await expect(update).resolves.toMatchObject({ status: 'CONFIRMED', attempts: 2, txHash: 'tx-2' });

    expect(adapter.submit).toHaveBeenCalledTimes(2);
    expect(updater.subs.get('update-1')).toMatchObject({ status: 'CONFIRMED', attempts: 2, txHash: 'tx-2' });
    expect(updater.latest.get('XLM')).toBe(updater.subs.get('update-1'));
  });

  it('does not submit a duplicate confirmed price', async () => {
    const adapter = {
      getLatestUpdate: vi.fn().mockResolvedValue(null),
      submit: vi.fn().mockResolvedValue({ txHash: 'tx-1' }),
    };
    const updater = new ContractUpdater(adapter);

    await updater.submitPriceUpdate(request());
    await updater.submitPriceUpdate(request({ idempotencyKey: 'update-2' }));

    expect(adapter.submit).toHaveBeenCalledTimes(1);
  });

  it('serializes updates for the same asset', async () => {
    let releaseFirst: (() => void) | undefined;
    const firstComplete = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const order: string[] = [];
    const adapter = {
      getLatestUpdate: vi.fn().mockResolvedValue(null),
      submit: vi.fn().mockImplementation(async (submission) => {
        order.push(submission.id);
        if (submission.id === 'update-1') await firstComplete;
        return { txHash: submission.id };
      }),
    };
    const updater = new ContractUpdater(adapter);

    const first = updater.submitPriceUpdate(request());
    const second = updater.submitPriceUpdate(request({ idempotencyKey: 'update-2', price: 101 }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(order).toEqual(['update-1']);

    releaseFirst?.();
    await Promise.all([first, second]);
    expect(order).toEqual(['update-1', 'update-2']);
  });

  it('createContractUpdater wires SorobanAdapter when given RPC config', async () => {
    const admin = Keypair.random();
    const server = {
      getAccount: vi.fn().mockImplementation(async (address: string) => new Account(address, '10')),
      prepareTransaction: vi.fn().mockImplementation(async (tx) => tx),
      sendTransaction: vi.fn().mockResolvedValue({ status: 'PENDING', hash: 'tx-soroban-1' }),
      getTransaction: vi.fn().mockResolvedValue({ status: 'SUCCESS' }),
      simulateTransaction: vi.fn().mockResolvedValue({
        result: { retval: xdr.ScVal.scvVoid() },
      }),
    };

    const updater = createContractUpdater({
      network: 'testnet',
      rpcUrl: 'https://soroban-testnet.stellar.org',
      contractId: 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC',
      adminSecretKey: admin.secret(),
      txPollTimeoutMs: 5_000,
      pollIntervalMs: 1,
      assetAddresses: {
        XLM: 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM',
      },
      server,
    });

    expect(updater.adapter).toBeInstanceOf(SorobanAdapter);
    expect(
      (updater.adapter as unknown as { assetAddresses: Record<string, string> })
        .assetAddresses.XLM,
    ).toBe('CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM');

    const result = await updater.updatePrice(aggregatedPrice('XLM', 1_500_000n));
    expect(result).toMatchObject({
      success: true,
      asset: 'XLM',
      transactionHash: 'tx-soroban-1',
    });
    expect(server.sendTransaction).toHaveBeenCalledTimes(1);
    expect(server.getTransaction).toHaveBeenCalledWith('tx-soroban-1');
  });
});

describe('ContractUpdater retry option handling', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  const request = () => ({
    asset: 'XLM',
    price: 100,
    source: 'test',
    observedAt: Date.now(),
    idempotencyKey: 'retry-update',
  });

  it('maxRetries: 0 makes a single attempt on failure', async () => {
    const adapter = {
      getLatestUpdate: vi.fn().mockResolvedValue(null),
      submit: vi.fn().mockRejectedValue(new Error('temporary outage')),
    };
    const updater = new ContractUpdater(adapter, { maxRetries: 0 });

    await expect(updater.submitPriceUpdate(request())).rejects.toThrow(
      'temporary outage',
    );
    expect(adapter.submit).toHaveBeenCalledTimes(1);
    expect(updater.subs.get('retry-update')).toMatchObject({
      status: 'FAILED',
      attempts: 1,
    });
  });

  it('maxRetries: 2 makes three attempts on failure', async () => {
    vi.useFakeTimers();
    const adapter = {
      getLatestUpdate: vi.fn().mockResolvedValue(null),
      submit: vi.fn().mockRejectedValue(new Error('temporary outage')),
    };
    const updater = new ContractUpdater(adapter, {
      maxRetries: 2,
      retryDelayMs: 1,
    });

    const assertion = expect(
      updater.submitPriceUpdate(request()),
    ).rejects.toThrow('temporary outage');
    await vi.runAllTimersAsync();
    await assertion;
    expect(adapter.submit).toHaveBeenCalledTimes(3);
    expect(adapter.getLatestUpdate).toHaveBeenCalledTimes(3);
  });

  it('rejects invalid retry options at construction', () => {
    const adapter = {
      getLatestUpdate: vi.fn().mockResolvedValue(null),
      submit: vi.fn(),
    };

    for (const maxRetries of [-1, 11, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(
        () => new ContractUpdater(adapter, { maxRetries }),
      ).toThrow(/maxRetries/);
    }
    for (const retryDelayMs of [0, -1, 1.5, Number.NaN]) {
      expect(
        () => new ContractUpdater(adapter, { retryDelayMs }),
      ).toThrow(/retryDelayMs/);
    }
    expect(
      () => new ContractUpdater(adapter, { retryDelayMs: 100, retryCapMs: 99 }),
    ).toThrow(/retryCapMs/);
    expect(
      () => new ContractUpdater(adapter, { retryDelayMs: 100, retryCapMs: 100.5 }),
    ).toThrow(/retryCapMs/);

    expect(
      () =>
        createContractUpdater({
          network: 'testnet',
          rpcUrl: 'https://soroban-testnet.stellar.org',
          contractId: 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC',
          adminSecretKey: Keypair.random().secret(),
          maxRetries: 11,
        }),
    ).toThrow(/maxRetries/);
  });

  it('uses configured base and cap for jitter delay', async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    const adapter = {
      getLatestUpdate: vi.fn().mockResolvedValue(null),
      submit: vi
        .fn()
        .mockRejectedValueOnce(new Error('temporary outage'))
        .mockResolvedValueOnce({ txHash: 'tx-retry' }),
    };
    const updater = new ContractUpdater(adapter, {
      maxRetries: 1,
      retryDelayMs: 100,
      retryCapMs: 150,
    });

    const update = updater.submitPriceUpdate(request());
    await vi.advanceTimersByTimeAsync(0);
    expect(adapter.submit).toHaveBeenCalledTimes(1);

    // floor(0.5 * min(150, 100 * 2^0)) = 50ms.
    await vi.advanceTimersByTimeAsync(49);
    expect(adapter.submit).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await expect(update).resolves.toMatchObject({
      status: 'CONFIRMED',
      attempts: 2,
      txHash: 'tx-retry',
    });
  });
});
