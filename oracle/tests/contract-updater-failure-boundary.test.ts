/**
 * Failure-Path and Boundary Coverage for contract-updater.ts & soroban-adapter.ts
 *
 * Maps to invariants documented in the source modules:
 *   I-1  Input validation – empty asset, zero/negative price, bad observedAt / timestamp
 *   I-2  Secret-key sanitization – never appears in error messages or logs
 *   I-3  Retry loop – exponential jitter back-off, exhaustion after maxRetries
 *   I-4  Transaction-poll timeout – bounded loop, does not spin forever
 *   I-5  Batch failure isolation – one bad asset does not abort the rest
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Keypair, StrKey, xdr } from '@stellar/stellar-sdk';
import {
    ContractUpdater,
    SorobanAdapter,
    createContractUpdater,
    MAX_ASSET_SYMBOL_BYTES,
    DEFAULT_TX_POLL_TIMEOUT_MS,
} from '../src/services/contract-updater.js';
import type { AggregatedPrice } from '../src/types/index.js';
import {
    createMockSorobanServer,
    resetMockSorobanServer,
    type MockSorobanServer,
} from './helpers/soroban-server-mock.js';

const CONTRACT_ID = StrKey.encodeContract(Buffer.alloc(32, 1));
const XLM_ADDRESS = StrKey.encodeContract(Buffer.alloc(32, 2));
const BTC_ADDRESS = StrKey.encodeContract(Buffer.alloc(32, 3));
const ETH_ADDRESS = StrKey.encodeContract(Buffer.alloc(32, 4));
const USDC_ADDRESS = StrKey.encodeContract(Buffer.alloc(32, 5));
const USDT_ADDRESS = StrKey.encodeContract(Buffer.alloc(32, 6));
const ADMIN_KEYPAIR = Keypair.random();

const ASSET_ADDRESSES: Record<string, string> = {
    XLM: XLM_ADDRESS,
    BTC: BTC_ADDRESS,
    ETH: ETH_ADDRESS,
    USDC: USDC_ADDRESS,
    USDT: USDT_ADDRESS,
};

let mockServer: MockSorobanServer;

const BASE_CONFIG = {
    network: 'testnet' as const,
    rpcUrl: 'https://soroban-testnet.stellar.org',
    contractId: CONTRACT_ID,
    adminSecretKey: ADMIN_KEYPAIR.secret(),
    maxRetries: 2,
    retryDelayMs: 5,
    retryCapMs: 20,
    txPollTimeoutMs: 200,
    pollIntervalMs: 5,
    assetAddresses: ASSET_ADDRESSES,
};

function makeUpdater(overrides: Partial<typeof BASE_CONFIG> = {}): ContractUpdater {
    return createContractUpdater({
        ...BASE_CONFIG,
        server: mockServer,
        ...overrides,
    });
}

function makeAggregatedPrice(
    asset: string,
    price: bigint,
    timestamp = Math.floor(Date.now() / 1000),
): AggregatedPrice {
    return { asset, price, timestamp, sources: [], confidence: 95 };
}

describe('ContractUpdater – Failure-Path & Boundary Coverage', () => {
    beforeEach(() => {
        mockServer = createMockSorobanServer();
        resetMockSorobanServer(mockServer);
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    describe('I-1: Input Validation', () => {
        describe('asset parameter', () => {
            it('rejects an empty string asset', async () => {
                const updater = makeUpdater();
                const result = await updater.updatePrice(makeAggregatedPrice('', 100_000n));

                expect(result.success).toBe(false);
                expect(result.error).toMatch(/INVALID_ASSET/i);
            });

            it('rejects an unmapped asset symbol', async () => {
                const updater = makeUpdater({ maxRetries: 0 });
                const result = await updater.updatePrice(makeAggregatedPrice('UNKNOWN', 100_000n));

                expect(result.success).toBe(false);
                expect(result.error).toMatch(/unmapped asset/i);
            });

            it('does not make any network call when asset is invalid', async () => {
                const updater = makeUpdater();
                await updater.updatePrice(makeAggregatedPrice('', 100_000n));

                expect(mockServer.getAccount).not.toHaveBeenCalled();
                expect(mockServer.simulateTransaction).not.toHaveBeenCalled();
                expect(mockServer.sendTransaction).not.toHaveBeenCalled();
            });
        });

        describe('price parameter', () => {
            it('rejects price === 0n', async () => {
                const updater = makeUpdater();
                const result = await updater.updatePrice(makeAggregatedPrice('XLM', 0n));

                expect(result.success).toBe(false);
                expect(result.error).toMatch(/INVALID_PRICE/i);
            });

            it('rejects negative price (-1n)', async () => {
                const updater = makeUpdater();
                const result = await updater.updatePrice(makeAggregatedPrice('XLM', -1n));

                expect(result.success).toBe(false);
                expect(result.error).toMatch(/INVALID_PRICE/i);
            });

            it('rejects very large negative price', async () => {
                const updater = makeUpdater();
                const result = await updater.updatePrice(makeAggregatedPrice('XLM', -999_999_999_999n));

                expect(result.success).toBe(false);
                expect(result.error).toMatch(/INVALID_PRICE/i);
            });

            it('accepts price === 1n (minimum valid positive)', async () => {
                const updater = makeUpdater();
                const result = await updater.updatePrice(makeAggregatedPrice('XLM', 1n));

                expect(result.success).toBe(true);
            });

            it('accepts maximum realistic price value', async () => {
                const maxPrice = 999_999_999_999_999_999n;
                const updater = makeUpdater();
                const result = await updater.updatePrice(makeAggregatedPrice('BTC', maxPrice));

                expect(result.success).toBe(true);
                expect(result.price).toBe(maxPrice);
            });

            it('does not make any network call when price is invalid', async () => {
                const updater = makeUpdater();
                await updater.updatePrice(makeAggregatedPrice('XLM', 0n));

                expect(mockServer.getAccount).not.toHaveBeenCalled();
            });
        });

        describe('timestamp parameter', () => {
            it('rejects timestamp === 0 (stale)', async () => {
                const updater = makeUpdater();
                const result = await updater.updatePrice(makeAggregatedPrice('XLM', 100_000n, 0));

                expect(result.success).toBe(false);
                expect(result.error).toMatch(/stale/i);
            });

            it('rejects negative timestamp (stale)', async () => {
                const updater = makeUpdater();
                const result = await updater.updatePrice(makeAggregatedPrice('XLM', 100_000n, -1));

                expect(result.success).toBe(false);
                expect(result.error).toMatch(/stale/i);
            });

            it('rejects NaN timestamp', async () => {
                const updater = makeUpdater();
                const result = await updater.updatePrice(makeAggregatedPrice('XLM', 100_000n, NaN));

                expect(result.success).toBe(false);
                expect(result.error).toMatch(/INVALID_OBSERVED_AT|stale/i);
            });

            it('rejects Infinity timestamp', async () => {
                const updater = makeUpdater();
                const result = await updater.updatePrice(makeAggregatedPrice('XLM', 100_000n, Infinity));

                expect(result.success).toBe(false);
                expect(result.error).toMatch(/INVALID_OBSERVED_AT|stale/i);
            });

            it('accepts a current epoch timestamp', async () => {
                const updater = makeUpdater();
                const result = await updater.updatePrice(makeAggregatedPrice('XLM', 100_000n));

                expect(result.success).toBe(true);
            });

            it('does not make any network call when timestamp is invalid', async () => {
                const updater = makeUpdater();
                await updater.updatePrice(makeAggregatedPrice('XLM', 100_000n, 0));

                expect(mockServer.getAccount).not.toHaveBeenCalled();
            });
        });

        describe('result shape for invalid inputs', () => {
            it('returns the original asset/price/timestamp even on validation failure', async () => {
                const updater = makeUpdater();
                const result = await updater.updatePrice(makeAggregatedPrice('', 0n, -1));

                expect(result.asset).toBe('');
                expect(result.price).toBe(0n);
                expect(result.timestamp).toBe(-1);
                expect(result.success).toBe(false);
                expect(result.error).toBeDefined();
            });

            it('handles null/non-object price update without throwing', async () => {
                const updater = makeUpdater();
                const result = await updater.updatePrice(null as unknown as AggregatedPrice);

                expect(result.success).toBe(false);
                expect(result.error).toMatch(/invalid price update/i);
            });
        });
    });

    describe('I-2: Secret-Key Sanitization', () => {
        it('does not expose the secret key via adapter.getAdminPublicKey()', () => {
            const updater = makeUpdater();
            const adapter = updater.adapter as SorobanAdapter;
            const publicKey = adapter.getAdminPublicKey();

            expect(publicKey).toBe(ADMIN_KEYPAIR.publicKey());
            expect(publicKey).not.toContain(BASE_CONFIG.adminSecretKey);
        });

        it('redacts the secret key when it appears in an RPC error message', async () => {
            mockServer.getAccount.mockRejectedValue(
                new Error(`auth rejected for key ${BASE_CONFIG.adminSecretKey}`),
            );

            const updater = makeUpdater({ maxRetries: 0 });
            const result = await updater.updatePrice(makeAggregatedPrice('XLM', 100_000n));

            expect(result.success).toBe(false);
            expect(result.error).not.toContain(BASE_CONFIG.adminSecretKey);
            expect(result.error).toContain('[REDACTED]');
        });

        it('does not expose the secret key when all retries are exhausted', async () => {
            mockServer.getAccount.mockRejectedValue(
                new Error(`key=${BASE_CONFIG.adminSecretKey} not found on ledger`),
            );

            const updater = makeUpdater({ maxRetries: 1 });
            const result = await updater.updatePrice(makeAggregatedPrice('XLM', 100_000n));

            expect(result.success).toBe(false);
            expect(result.error).not.toContain(BASE_CONFIG.adminSecretKey);
            expect(result.error).toContain('[REDACTED]');
        });
    });

    describe('I-3: Retry Loop', () => {
        it('succeeds on the second attempt after a transient failure', async () => {
            let calls = 0;
            mockServer.sendTransaction.mockImplementation(async () => {
                calls++;
                if (calls === 1) throw new Error('transient network error');
                return { status: 'PENDING', hash: 'mock-tx-hash-retry' };
            });

            const updater = makeUpdater({ maxRetries: 2 });
            const result = await updater.updatePrice(makeAggregatedPrice('XLM', 100_000n));

            expect(result.success).toBe(true);
            expect(result.transactionHash).toBe('mock-tx-hash-retry');
            expect(calls).toBe(2);
        });

        it('returns failure after all maxRetries are exhausted', async () => {
            mockServer.sendTransaction.mockRejectedValue(new Error('persistent network failure'));

            const updater = makeUpdater({ maxRetries: 2 });
            const result = await updater.updatePrice(makeAggregatedPrice('XLM', 100_000n));

            expect(result.success).toBe(false);
            expect(result.error).toMatch(/persistent network failure/i);
            // maxRetries = 2 => initial attempt + 2 retries = 3 total attempts
            expect(mockServer.sendTransaction).toHaveBeenCalledTimes(3);
        });

        it('makes exactly 1 attempt when maxRetries === 0', async () => {
            mockServer.sendTransaction.mockRejectedValue(new Error('fail'));

            const updater = makeUpdater({ maxRetries: 0 });
            await updater.updatePrice(makeAggregatedPrice('XLM', 100_000n));

            expect(mockServer.sendTransaction).toHaveBeenCalledTimes(1);
        });

        it('never throws – always resolves to a ContractUpdateResult', async () => {
            mockServer.getAccount.mockRejectedValue(new Error('total meltdown'));

            const updater = makeUpdater({ maxRetries: 1 });
            await expect(
                updater.updatePrice(makeAggregatedPrice('BTC', 50_000_000_000n)),
            ).resolves.toMatchObject({ success: false });
        });

        it('non-Error rejection is coerced to a string error message', async () => {
            mockServer.sendTransaction.mockRejectedValue('raw string rejection');

            const updater = makeUpdater({ maxRetries: 0 });
            const result = await updater.updatePrice(makeAggregatedPrice('XLM', 100_000n));

            expect(result.success).toBe(false);
            expect(typeof result.error).toBe('string');
            expect(result.error!.length).toBeGreaterThan(0);
        });
    });

    describe('I-4: Transaction-Poll Timeout', () => {
        it('returns failure when the poll loop exceeds txPollTimeoutMs', async () => {
            mockServer.getTransaction.mockResolvedValue({ status: 'NOT_FOUND' });

            const updater = makeUpdater({
                maxRetries: 0,
                retryDelayMs: 5,
                txPollTimeoutMs: 30,
                pollIntervalMs: 5,
            });

            const result = await updater.updatePrice(makeAggregatedPrice('XLM', 100_000n));

            expect(result.success).toBe(false);
            expect(result.error).toMatch(/timed out/i);
        });

        it('succeeds when the tx confirms before txPollTimeoutMs', async () => {
            mockServer.getTransaction
                .mockResolvedValueOnce({ status: 'NOT_FOUND' })
                .mockResolvedValueOnce({ status: 'SUCCESS' });

            const updater = makeUpdater({ txPollTimeoutMs: 1_000, pollIntervalMs: 5 });
            const result = await updater.updatePrice(makeAggregatedPrice('XLM', 100_000n));

            expect(result.success).toBe(true);
        });

        it('DEFAULT_TX_POLL_TIMEOUT_MS is exported and equals 60 000 ms', () => {
            expect(DEFAULT_TX_POLL_TIMEOUT_MS).toBe(60_000);
        });

        it('poll-timeout error message does not contain the secret key', async () => {
            mockServer.getTransaction.mockResolvedValue({ status: 'NOT_FOUND' });

            const updater = makeUpdater({
                maxRetries: 0,
                txPollTimeoutMs: 25,
                pollIntervalMs: 5,
            });
            const result = await updater.updatePrice(makeAggregatedPrice('XLM', 100_000n));

            expect(result.error).not.toContain(BASE_CONFIG.adminSecretKey);
        });
    });

    describe('I-5: Batch Failure Isolation', () => {
        it('continues processing remaining assets after one fails a network call', async () => {
            let call = 0;
            mockServer.sendTransaction.mockImplementation(async () => {
                call++;
                if (call === 1) throw new Error('first asset fails');
                return { status: 'PENDING', hash: 'mock-tx-hash-btc' };
            });

            const prices: AggregatedPrice[] = [
                makeAggregatedPrice('XLM', 100n),
                makeAggregatedPrice('BTC', 50_000_000_000n),
            ];

            const updater = makeUpdater({ maxRetries: 0 });
            const results = await updater.updatePrices(prices);

            expect(results).toHaveLength(2);
            expect(results[0].success).toBe(false);
            expect(results[0].asset).toBe('XLM');
            expect(results[1].success).toBe(true);
            expect(results[1].asset).toBe('BTC');
        });

        it('returns all successes when no assets fail', async () => {
            const prices: AggregatedPrice[] = [
                makeAggregatedPrice('XLM', 150_000n),
                makeAggregatedPrice('BTC', 50_000_000_000n),
                makeAggregatedPrice('ETH', 3_000_000_000n),
            ];

            const updater = makeUpdater();
            const results = await updater.updatePrices(prices);

            expect(results).toHaveLength(3);
            results.forEach((r) => expect(r.success).toBe(true));
        });

        it('returns all failures when every network call fails', async () => {
            mockServer.sendTransaction.mockRejectedValue(new Error('rpc down'));

            const prices: AggregatedPrice[] = [
                makeAggregatedPrice('XLM', 150_000n),
                makeAggregatedPrice('BTC', 50_000_000_000n),
            ];

            const updater = makeUpdater({ maxRetries: 0 });
            const results = await updater.updatePrices(prices);

            expect(results).toHaveLength(2);
            results.forEach((r) => expect(r.success).toBe(false));
        });

        it('handles an empty price array and returns an empty results array', async () => {
            const updater = makeUpdater();
            const results = await updater.updatePrices([]);

            expect(results).toHaveLength(0);
        });

        it('validates each asset individually – invalid input does not abort batch', async () => {
            const prices: AggregatedPrice[] = [
                makeAggregatedPrice('XLM', 150_000n),
                makeAggregatedPrice('BAD', 0n),
                makeAggregatedPrice('BTC', 50_000_000_000n),
            ];

            const updater = makeUpdater();
            const results = await updater.updatePrices(prices);

            expect(results).toHaveLength(3);
            expect(results[0].success).toBe(true);
            expect(results[1].success).toBe(false);
            expect(results[1].error).toMatch(/INVALID_PRICE/i);
            expect(results[2].success).toBe(true);
        });

        it('preserves result order matching the input order', async () => {
            const assets = ['XLM', 'BTC', 'ETH', 'USDC', 'USDT'];
            const prices = assets.map((a) => makeAggregatedPrice(a, 100_000n));

            const updater = makeUpdater();
            const results = await updater.updatePrices(prices);

            results.forEach((r, i) => {
                expect(r.asset).toBe(assets[i]);
            });
        });
    });

    describe('Network Error Scenarios', () => {
        it('returns failure when getAccount throws', async () => {
            mockServer.getAccount.mockRejectedValue(new Error('Account not found'));

            const updater = makeUpdater({ maxRetries: 0 });
            const result = await updater.updatePrice(makeAggregatedPrice('XLM', 150_000n));

            expect(result.success).toBe(false);
            expect(result.error).toMatch(/Account not found/i);
        });

        it('returns failure when sendTransaction returns ERROR status', async () => {
            mockServer.sendTransaction.mockResolvedValue({
                status: 'ERROR',
                errorResult: 'op_bad_auth',
                hash: '',
            });

            const updater = makeUpdater({ maxRetries: 0 });
            const result = await updater.updatePrice(makeAggregatedPrice('XLM', 150_000n));

            expect(result.success).toBe(false);
            expect(result.error).toMatch(/sendTransaction failed/i);
        });

        it('returns failure when the on-chain transaction is FAILED', async () => {
            mockServer.getTransaction.mockResolvedValue({ status: 'FAILED' });

            const updater = makeUpdater({ maxRetries: 0 });
            const result = await updater.updatePrice(makeAggregatedPrice('XLM', 150_000n));

            expect(result.success).toBe(false);
            expect(result.error).toMatch(/failed on-chain/i);
        });

        it('returns failure when sendTransaction throws ECONNREFUSED', async () => {
            mockServer.sendTransaction.mockRejectedValue(
                new Error('connect ECONNREFUSED 127.0.0.1:8000'),
            );

            const updater = makeUpdater({ maxRetries: 0 });
            const result = await updater.updatePrice(makeAggregatedPrice('XLM', 150_000n));

            expect(result.success).toBe(false);
            expect(result.error).toMatch(/ECONNREFUSED/i);
        });

        it('rejects malformed adapter response without retrying', async () => {
            const badAdapter = {
                getLatestUpdate: vi.fn().mockResolvedValue(null),
                submit: vi.fn().mockResolvedValue({ txHash: 123 as unknown as string }),
            };
            const updater = new ContractUpdater(badAdapter, { maxRetries: 2 });
            const result = await updater.updatePrice(makeAggregatedPrice('XLM', 150_000n));

            expect(result.success).toBe(false);
            expect(result.error).toMatch(/INVALID_ADAPTER_RESPONSE/i);
            expect(badAdapter.submit).toHaveBeenCalledTimes(1);
        });

        it('confirms without resubmitting when on-chain latest update already matches', async () => {
            const ts = Math.floor(Date.now() / 1000);
            mockServer.simulateTransaction.mockResolvedValue({
                result: {
                    retval: xdr.ScVal.scvMap([
                        new xdr.ScMapEntry({
                            key: xdr.ScVal.scvSymbol('price'),
                            val: xdr.ScVal.scvI128(new xdr.Int128Parts({ hi: 0, lo: 150_000 })),
                        }),
                        new xdr.ScMapEntry({
                            key: xdr.ScVal.scvSymbol('timestamp'),
                            val: xdr.ScVal.scvU64(xdr.Uint64.fromString(String(ts + 5))),
                        }),
                    ]),
                },
            });

            const updater = makeUpdater();
            const result = await updater.updatePrice(makeAggregatedPrice('XLM', 150_000n, ts));

            expect(result.success).toBe(true);
            expect(mockServer.sendTransaction).not.toHaveBeenCalled();
        });
    });

    describe('Success Path Invariants', () => {
        it('returns transactionHash on success', async () => {
            const updater = makeUpdater();
            const result = await updater.updatePrice(makeAggregatedPrice('XLM', 150_000n));

            expect(result.success).toBe(true);
            expect(result.transactionHash).toBe('mock-tx-hash-123456');
        });

        it('echoes back the correct asset, price, and timestamp', async () => {
            const updater = makeUpdater();
            const ts = Math.floor(Date.now() / 1000);
            const result = await updater.updatePrice(makeAggregatedPrice('USDC', 1_000_000n, ts));

            expect(result.asset).toBe('USDC');
            expect(result.price).toBe(1_000_000n);
            expect(result.timestamp).toBe(ts);
        });

        it('succeeds for all five standard assets', async () => {
            const updater = makeUpdater();
            for (const asset of ['XLM', 'BTC', 'ETH', 'USDC', 'USDT']) {
                const result = await updater.updatePrice(makeAggregatedPrice(asset, 100_000n));
                expect(result.success).toBe(true);
                expect(result.asset).toBe(asset);
            }
        });
    });

    describe('Constructor & Configuration', () => {
        it('selects testnet network passphrase without throwing', () => {
            expect(() => makeUpdater({ network: 'testnet' })).not.toThrow();
        });

        it('selects mainnet network passphrase without throwing', () => {
            expect(() => makeUpdater({ network: 'mainnet' })).not.toThrow();
        });

        it('createContractUpdater() factory produces a ContractUpdater instance', () => {
            const updater = makeUpdater();
            expect(updater).toBeInstanceOf(ContractUpdater);
            expect(updater.adapter).toBeInstanceOf(SorobanAdapter);
        });

        it('MAX_ASSET_SYMBOL_BYTES is exported and equals 12', () => {
            expect(MAX_ASSET_SYMBOL_BYTES).toBe(12);
        });

        it('throws on default no-adapter submit()', async () => {
            const updater = new ContractUpdater();
            const result = await updater.updatePrice(makeAggregatedPrice('XLM', 100_000n));

            expect(result.success).toBe(false);
            expect(result.error).toMatch(/no adapter/i);
        });
    });

    describe('Concurrency & Idempotency', () => {
        it('handles concurrent updatePrice calls for the same asset', async () => {
            const updater = makeUpdater();
            const ts = Math.floor(Date.now() / 1000);

            const results = await Promise.all(
                Array.from({ length: 5 }, (_, i) =>
                    updater.updatePrice(makeAggregatedPrice('XLM', BigInt(100_000 + i), ts)),
                ),
            );

            results.forEach((r, i) => {
                expect(r.success).toBe(true);
                expect(r.price).toBe(BigInt(100_000 + i));
            });
        });

        it('handles concurrent updatePrice calls for different assets', async () => {
            const updater = makeUpdater();
            const assets = ['XLM', 'BTC', 'ETH', 'USDC', 'USDT'];

            const results = await Promise.all(
                assets.map((asset) => updater.updatePrice(makeAggregatedPrice(asset, 100_000n))),
            );

            results.forEach((r, i) => {
                expect(r.success).toBe(true);
                expect(r.asset).toBe(assets[i]);
            });
        });

        it('submitting the same price twice is idempotent', async () => {
            const updater = makeUpdater();
            const ts = Math.floor(Date.now() / 1000);

            const r1 = await updater.updatePrice(makeAggregatedPrice('XLM', 150_000n, ts));
            const r2 = await updater.updatePrice(makeAggregatedPrice('XLM', 150_000n, ts));

            expect(r1.success).toBe(true);
            expect(r2.success).toBe(true);
            expect(mockServer.sendTransaction).toHaveBeenCalledTimes(1);
        });
    });
});
