/**
 * Oracle Configuration Management, Validation and Failure-Path Tests
 *
 * Tests the current `OracleService` / `validateOracleConfig` contract in
 * `src/index.ts` and the `AdminServer` `/reload-config` zod schema validation
 * in `src/services/admin-server.ts`.
 *
 * Note: `validateOracleServiceConfig`, `ConfigValidationError`, and
 * `SUPPORTED_PROVIDER_NAMES` from an earlier unmerged branch are no longer part
 * of `src/config.ts`; `tests/index.test.ts` and
 * `tests/oracle-integration.failure.test.ts` pin the current
 * `validateOracleConfig` behavior in `src/index.ts`.
 */

import http from 'node:http';
import crypto from 'node:crypto';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { StrKey } from '@stellar/stellar-sdk';
import { OracleService, validateOracleConfig } from '../src/index.js';
import { AdminServer } from '../src/services/admin-server.js';
import { PriceValidator } from '../src/services/price-validator.js';
import type { OracleServiceConfig, ProviderConfig } from '../src/types/index.js';

const updatePricesMock = vi.fn().mockResolvedValue([
    { success: true, asset: 'XLM', price: 150000n, timestamp: 1_700_000_000 },
]);
const createContractUpdaterMock = vi.fn(() => ({
    updatePrices: updatePricesMock,
    healthCheck: vi.fn().mockResolvedValue(true),
    getAdminPublicKey: vi.fn().mockReturnValue('GTEST123'),
}));

vi.mock('../src/services/contract-updater.js', () => ({
    createContractUpdater: (...args: unknown[]) => createContractUpdaterMock(...args),
    ContractUpdater: vi.fn(),
}));

const coingeckoFetchPrice = vi.fn();
const binanceFetchPrice = vi.fn();

function providerTimestamp(ageSeconds = 0): number {
    return Math.floor(Date.now() / 1000) - ageSeconds;
}

function setProviderPrice(
    mock: typeof coingeckoFetchPrice,
    source: string,
    price: number,
    ageSeconds = 0,
): void {
    mock.mockImplementation(() =>
        Promise.resolve({
            asset: 'XLM',
            price,
            timestamp: providerTimestamp(ageSeconds),
            source,
        }),
    );
}

function setProviderFailure(mock: typeof coingeckoFetchPrice, message: string): void {
    mock.mockImplementation(() => Promise.reject(new Error(message)));
}

function providerDouble(name: string) {
    return {
        name,
        isEnabled: true,
        priority: name === 'coingecko' ? 1 : 2,
        weight: name === 'coingecko' ? 0.6 : 0.4,
        getSupportedAssets: () => ['XLM', 'BTC', 'ETH', 'USDC'],
        fetchPrice: name === 'coingecko' ? coingeckoFetchPrice : binanceFetchPrice,
        healthCheck: vi.fn().mockResolvedValue({ provider: name, healthy: true, lastCheck: 0 }),
    };
}

const createCoinGeckoProviderMock = vi.fn(() => providerDouble('coingecko'));
const createBinanceProviderMock = vi.fn(() => providerDouble('binance'));

vi.mock('../src/providers/coingecko.js', () => ({
    createCoinGeckoProvider: (...args: unknown[]) => createCoinGeckoProviderMock(...args),
    CoinGeckoProvider: vi.fn(),
}));

vi.mock('../src/providers/binance.js', () => ({
    createBinanceProvider: (...args: unknown[]) => createBinanceProviderMock(...args),
    BinanceProvider: vi.fn(),
}));

const createdServices: OracleService[] = [];

function buildService(config: unknown): OracleService {
    const service = new OracleService(config as OracleServiceConfig);
    createdServices.push(service);
    return service;
}

function coingeckoProvider(overrides: Partial<ProviderConfig> = {}): ProviderConfig {
    return {
        name: 'coingecko',
        enabled: true,
        priority: 1,
        weight: 0.6,
        baseUrl: 'https://api.coingecko.com/api/v3',
        rateLimit: { maxRequests: 10, windowMs: 60_000 },
        ...overrides,
    };
}

function binanceProvider(overrides: Partial<ProviderConfig> = {}): ProviderConfig {
    return {
        name: 'binance',
        enabled: true,
        priority: 2,
        weight: 0.4,
        baseUrl: 'https://api.binance.com/api/v3',
        rateLimit: { maxRequests: 1200, windowMs: 60_000 },
        ...overrides,
    };
}

const VALID_ASSET_CONTRACT = StrKey.encodeContract(Buffer.alloc(32, 9));

describe('Oracle Configuration Management', () => {
    let baseConfig: OracleServiceConfig;

    beforeEach(() => {
        vi.clearAllMocks();
        coingeckoFetchPrice.mockReset();
        binanceFetchPrice.mockReset();
        setProviderPrice(coingeckoFetchPrice, 'coingecko', 0.15);
        setProviderPrice(binanceFetchPrice, 'binance', 0.152);

        createContractUpdaterMock.mockImplementation(() => ({
            updatePrices: updatePricesMock,
            healthCheck: vi.fn().mockResolvedValue(true),
            getAdminPublicKey: vi.fn().mockReturnValue('GTEST123'),
        }));
        createCoinGeckoProviderMock.mockImplementation(() => providerDouble('coingecko'));
        createBinanceProviderMock.mockImplementation(() => providerDouble('binance'));

        baseConfig = {
            stellarNetwork: 'testnet',
            stellarRpcUrl: 'https://soroban-testnet.stellar.org',
            contractId: 'CTEST123',
            adminSecretKey: 'STEST123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ123456',
            updateIntervalMs: 60_000,
            maxPriceDeviationPercent: 10,
            madZScoreThreshold: 3.5,
            priceStaleThresholdSeconds: 300,
            cacheTtlSeconds: 30,
            logLevel: 'error',
            providers: [coingeckoProvider(), binanceProvider()],
        };
    });

    afterEach(async () => {
        while (createdServices.length > 0) {
            const service = createdServices.pop();
            if (service) {
                await service.stop();
            }
        }
        vi.clearAllMocks();
    });

    describe('successful initialization', () => {
        it('accepts a complete valid configuration', () => {
            const service = buildService(baseConfig);

            const status = service.getStatus();
            expect(status.network).toBe('testnet');
            expect(status.contractId).toBe('CTEST123');
            expect(status.isRunning).toBe(false);
            expect(status.providers).toHaveLength(2);
            expect(status.aggregatorStats).toBeDefined();
        });

        it('accepts both testnet and mainnet networks', () => {
            for (const stellarNetwork of ['testnet', 'mainnet'] as const) {
                expect(buildService({ ...baseConfig, stellarNetwork }).getStatus().network).toBe(
                    stellarNetwork,
                );
            }
        });

        it('accepts every supported log level', () => {
            for (const logLevel of ['debug', 'info', 'warn', 'error'] as const) {
                expect(buildService({ ...baseConfig, logLevel })).toBeDefined();
            }
        });

        it('does not construct a disabled provider', () => {
            buildService({
                ...baseConfig,
                providers: [coingeckoProvider({ enabled: false }), binanceProvider()],
            });

            expect(createCoinGeckoProviderMock).not.toHaveBeenCalled();
            expect(createBinanceProviderMock).toHaveBeenCalledTimes(1);
        });

        it('constructs a provider for every enabled entry', () => {
            buildService(baseConfig);

            expect(createCoinGeckoProviderMock).toHaveBeenCalledTimes(1);
            expect(createBinanceProviderMock).toHaveBeenCalledTimes(1);
            expect(createContractUpdaterMock).toHaveBeenCalledTimes(1);
        });

        it('skips unknown provider names without throwing', () => {
            const service = buildService({
                ...baseConfig,
                providers: [
                    coingeckoProvider(),
                    { ...binanceProvider(), name: 'kraken', priority: 3 },
                ],
            });

            expect(service).toBeInstanceOf(OracleService);
            expect(createCoinGeckoProviderMock).toHaveBeenCalledTimes(1);
        });

        it('passes the admin secret to the contract updater only', () => {
            const service = buildService(baseConfig);

            expect(createContractUpdaterMock).toHaveBeenCalledWith(
                expect.objectContaining({
                    network: 'testnet',
                    rpcUrl: 'https://soroban-testnet.stellar.org',
                    contractId: 'CTEST123',
                    adminSecretKey: baseConfig.adminSecretKey,
                }),
            );
            expect(JSON.stringify(service.getStatus())).not.toContain(baseConfig.adminSecretKey);
        });

        it('normalizes a single provider weight to 1.0', () => {
            const service = buildService({
                ...baseConfig,
                providers: [coingeckoProvider({ weight: 0.6 })],
            });

            expect(service.getStatus().providers).toHaveLength(1);
            expect(service.getStatus().providers[0].weight).toBe(1.0);
        });

        it('accepts optional redisUrl forms', () => {
            expect(buildService({ ...baseConfig })).toBeDefined();
            expect(buildService({ ...baseConfig, redisUrl: '' })).toBeDefined();
            expect(buildService({ ...baseConfig, redisUrl: 'redis://localhost:6379' })).toBeDefined();
            expect(
                buildService({ ...baseConfig, redisUrl: 'rediss://user:pass@cache:6380' }),
            ).toBeDefined();
        });

        it('normalizes assetAddresses keys to uppercase', () => {
            const service = buildService({
                ...baseConfig,
                assetAddresses: { xlm: VALID_ASSET_CONTRACT },
            });
            expect(service).toBeInstanceOf(OracleService);
        });
    });

    describe('validateOracleConfig rejections', () => {
        it.each([null, undefined, 'xlm', 42])('rejects non-object config %o', (config) => {
            expect(() => validateOracleConfig(config as unknown as OracleServiceConfig)).toThrow(
                /non-null object/,
            );
        });

        it.each(['devnet', 'futurenet', 'local', 'TESTNET', ''])(
            'rejects invalid stellarNetwork %o',
            (stellarNetwork) => {
                expect(() =>
                    validateOracleConfig({
                        ...baseConfig,
                        stellarNetwork,
                    } as unknown as OracleServiceConfig),
                ).toThrow(/stellarNetwork/);
            },
        );

        it.each(['not-a-url', '', 'ftp://soroban-testnet.stellar.org', 'javascript:alert(1)'])(
            'rejects invalid stellarRpcUrl %o',
            (stellarRpcUrl) => {
                expect(() => validateOracleConfig({ ...baseConfig, stellarRpcUrl })).toThrow(
                    /stellarRpcUrl/,
                );
            },
        );

        it.each(['http://localhost:8000', 'https://soroban-mainnet.stellar.org'])(
            'accepts valid stellarRpcUrl %o',
            (stellarRpcUrl) => {
                expect(() => validateOracleConfig({ ...baseConfig, stellarRpcUrl })).not.toThrow();
            },
        );

        it.each(['', '   '])('rejects blank contractId %o', (contractId) => {
            expect(() => validateOracleConfig({ ...baseConfig, contractId })).toThrow(/contractId/);
        });

        it('rejects adminApiPort without adminHmacSecret', () => {
            expect(() =>
                validateOracleConfig({ ...baseConfig, adminApiPort: 9123 }),
            ).toThrow(/ADMIN_HMAC_SECRET/);
        });

        it('accepts disabled admin API (port 0) without secret', () => {
            expect(() =>
                validateOracleConfig({ ...baseConfig, adminApiPort: 0 }),
            ).not.toThrow();
        });

        it.each([-1, 11, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
            'rejects invalid maxRetries %o',
            (maxRetries) => {
                expect(() =>
                    validateOracleConfig({ ...baseConfig, maxRetries }),
                ).toThrow(/maxRetries/);
            },
        );

        it.each([0, -1, 1.5, Number.NaN])('rejects invalid retryDelayMs %o', (retryDelayMs) => {
            expect(() =>
                validateOracleConfig({ ...baseConfig, retryDelayMs }),
            ).toThrow(/retryDelayMs/);
        });

        it('rejects malformed or non-redis redisUrl', () => {
            expect(() =>
                validateOracleConfig({ ...baseConfig, redisUrl: 'not-a-url' }),
            ).toThrow(/redisUrl/);
            expect(() =>
                validateOracleConfig({ ...baseConfig, redisUrl: 'https://example.com' }),
            ).toThrow(/redis:\/\//);
        });

        it('requires redisUrl when recoveryPolicy.statePersistence is redis', () => {
            expect(() =>
                new OracleService({
                    ...baseConfig,
                    recoveryPolicy: {
                        enabled: true,
                        preserveUserIntent: true,
                        idempotentRetries: true,
                        resumeFromPersistedState: true,
                        statePersistence: 'redis',
                        timeoutSeconds: 60,
                    },
                }),
            ).toThrow(/redisUrl is required/);
        });

        it('rejects invalid assetAddresses entries', () => {
            expect(() =>
                validateOracleConfig({
                    ...baseConfig,
                    assetAddresses: { '': VALID_ASSET_CONTRACT },
                }),
            ).toThrow(/non-empty/);
            expect(() =>
                validateOracleConfig({
                    ...baseConfig,
                    assetAddresses: { XLM: 'not-a-contract' },
                }),
            ).toThrow(/Stellar contract address/);
            expect(() =>
                validateOracleConfig({
                    ...baseConfig,
                    assetAddresses: [] as unknown as Record<string, string>,
                }),
            ).toThrow(/assetAddresses must be an object/);
        });

        it('throws when requireAssetAddresses is true and default assets are missing', () => {
            expect(() =>
                new OracleService({
                    ...baseConfig,
                    requireAssetAddresses: true,
                    assetAddresses: { XLM: VALID_ASSET_CONTRACT },
                }),
            ).toThrow(/Missing asset contract address/);
        });
    });

    describe('configured parameters take effect at runtime', () => {
        it('produces an aggregated price from a valid configuration', async () => {
            const service = buildService(baseConfig);
            const price = await service.fetchPrice('XLM');

            expect(price).not.toBeNull();
            expect(price?.asset).toBe('XLM');
            expect(price?.price).toBeGreaterThan(0n);
        });

        it('submits the aggregated price to the contract updater', async () => {
            const service = buildService(baseConfig);
            await service.updatePrices(['XLM']);

            expect(updatePricesMock).toHaveBeenCalledTimes(1);
            const submitted = updatePricesMock.mock.calls[0][0] as Array<{
                asset: string;
                price: bigint;
            }>;
            expect(submitted[0].asset).toBe('XLM');
            expect(submitted[0].price).toBeGreaterThan(0n);
        });

        it('aggregates from enabled providers only', async () => {
            const service = buildService({
                ...baseConfig,
                providers: [coingeckoProvider({ enabled: false }), binanceProvider()],
            });

            const price = await service.fetchPrice('XLM');
            expect(price).not.toBeNull();
            expect(price?.sources.map((s) => s.source)).not.toContain('coingecko');
        });

        it('rejects provider data older than the configured staleness threshold', async () => {
            setProviderPrice(coingeckoFetchPrice, 'coingecko', 0.15, 3_600);
            setProviderPrice(binanceFetchPrice, 'binance', 0.152, 3_600);

            const service = buildService({ ...baseConfig, priceStaleThresholdSeconds: 60 });
            await expect(service.fetchPrice('XLM')).resolves.toBeNull();
        });

        it('accepts provider data inside the configured staleness threshold', async () => {
            setProviderPrice(coingeckoFetchPrice, 'coingecko', 0.15, 30);
            setProviderPrice(binanceFetchPrice, 'binance', 0.152, 30);

            const service = buildService({ ...baseConfig, priceStaleThresholdSeconds: 3_600 });
            await expect(service.fetchPrice('XLM')).resolves.not.toBeNull();
        });

        it('returns null and skips contract submission when every provider fails', async () => {
            setProviderFailure(coingeckoFetchPrice, 'coingecko unavailable');
            setProviderFailure(binanceFetchPrice, 'binance unavailable');

            const service = buildService(baseConfig);
            await expect(service.fetchPrice('XLM')).resolves.toBeNull();
            await expect(service.updatePrices(['XLM'])).resolves.toEqual([]);
            expect(updatePricesMock).not.toHaveBeenCalled();
        });

        it('rejects a price outside the configured asset bounds', async () => {
            const service = buildService({
                ...baseConfig,
                priceBounds: { XLM: { minPrice: 1, maxPrice: 2 } },
            } as unknown as OracleServiceConfig);

            await expect(service.fetchPrice('XLM')).resolves.toBeNull();
        });

        it('exposes no configuration mutation surface on OracleService', () => {
            const service = buildService(baseConfig);
            for (const method of [
                'updateConfig',
                'setProviders',
                'modifyAdminKey',
                'configureOracle',
                'setOracleProvider',
                'reloadConfig',
            ]) {
                expect(typeof (service as unknown as Record<string, unknown>)[method]).toBe(
                    'undefined',
                );
            }
        });
    });

    describe('state transitions', () => {
        it('transitions cleanly across start and stop', async () => {
            const service = buildService(baseConfig);
            expect(service.getStatus().isRunning).toBe(false);

            await service.start(['XLM']);
            expect(service.getStatus().isRunning).toBe(true);

            await service.stop();
            expect(service.getStatus().isRunning).toBe(false);
        });

        it('treats repeated start and stop calls as idempotent', async () => {
            const service = buildService(baseConfig);
            await service.start(['XLM']);
            await service.start(['XLM']);
            expect(service.getStatus().isRunning).toBe(true);

            await service.stop();
            await expect(service.stop()).resolves.toBeUndefined();
            expect(service.getStatus().isRunning).toBe(false);
        });

        it('does not construct providers or updater when validation fails', () => {
            expect(() => new OracleService({ ...baseConfig, stellarNetwork: 'bad' as 'testnet' })).toThrow();
            expect(createCoinGeckoProviderMock).not.toHaveBeenCalled();
            expect(createBinanceProviderMock).not.toHaveBeenCalled();
            expect(createContractUpdaterMock).not.toHaveBeenCalled();
        });
    });

    describe('AdminServer /reload-config schema validation', () => {
        let server: AdminServer;
        let validator: PriceValidator;
        let port: number;
        const secret = 'test-secret-key-for-hmac-32chars';

        beforeEach(async () => {
            validator = new PriceValidator();
            server = new AdminServer({ port: 0, hmacSecret: secret, validator });
            await server.start();
            const httpServer = (server as unknown as { server: http.Server }).server;
            const addr = httpServer.address();
            if (!addr || typeof addr === 'string') throw new Error('Expected TCP address');
            port = addr.port;
        });

        afterEach(async () => {
            await server.stop();
        });

        const sendReload = async (payload: unknown) => {
            const body = Buffer.from(JSON.stringify(payload));
            const timestamp = Date.now();
            const signature = crypto
                .createHmac('sha256', secret)
                .update(`${timestamp}.${body.toString('utf8')}`)
                .digest('hex');
            return new Promise<{ status: number; body: any }>((resolve, reject) => {
                const req = http.request(
                    {
                        hostname: '127.0.0.1',
                        port,
                        path: '/reload-config',
                        method: 'POST',
                        headers: {
                            'Content-Type': 'application/json',
                            Connection: 'close',
                            'x-timestamp': String(timestamp),
                            'x-signature': signature,
                            'Content-Length': body.length,
                        },
                    },
                    (res) => {
                        let data = '';
                        res.on('data', (chunk) => (data += chunk));
                        res.on('end', () =>
                            resolve({ status: res.statusCode ?? 0, body: JSON.parse(data) }),
                        );
                    },
                );
                req.on('error', reject);
                req.write(body);
                req.end();
            });
        };

        it('rejects bounds with negative minPrice with 400', async () => {
            const res = await sendReload({ bounds: { BTC: { minPrice: -1, maxPrice: 2 } } });
            expect(res.status).toBe(400);
            expect(res.body.error).toContain('bounds.BTC.minPrice');
        });

        it('rejects bounds with infinite maxPrice with 400', async () => {
            const res = await sendReload({ bounds: { BTC: { minPrice: 1, maxPrice: 1e999 } } });
            expect(res.status).toBe(400);
            expect(res.body.error).toContain('bounds.BTC.maxPrice');
        });

        it('rejects validatorConfig with negative maxDeviationPercent with 400', async () => {
            const res = await sendReload({ validatorConfig: { maxDeviationPercent: -5 } });
            expect(res.status).toBe(400);
            expect(res.body.error).toContain('validatorConfig.maxDeviationPercent');
        });
    });
});
