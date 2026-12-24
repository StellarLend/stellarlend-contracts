import type { AddressInfo } from 'node:net';
import { Account, Keypair, xdr } from '@stellar/stellar-sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../src/config.js';
import { OracleService, type OracleServiceConfig } from '../src/index.js';
import type { BasePriceProvider } from '../src/providers/index.js';
import {
    AdminServer,
    METRICS_SIGNED_MESSAGE,
    signRequest,
} from '../src/services/admin-server.js';
import { createPriceCache } from '../src/services/cache.js';
import {
    ContractUpdater,
    type ContractUpdaterAdapter,
} from '../src/services/contract-updater.js';
import { createAggregator } from '../src/services/price-aggregator.js';
import { createValidator } from '../src/services/price-validator.js';
import {
    SorobanAdapter,
    SorobanAdapterError,
    type SorobanRpcServerLike,
} from '../src/services/soroban-adapter.js';
import {
    Counter,
    Gauge,
    Histogram,
    METRICS_CONTENT_TYPE,
    MetricsRegistry,
    OracleMetrics,
} from '../src/utils/metrics.js';

const CONTRACT_ID = 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC';
const HMAC_SECRET = 'test-metrics-secret-of-32-characters';

const SAMPLE_LINE =
    /^[a-zA-Z_:][a-zA-Z0-9_:]*(\{[a-zA-Z_]\w*="(?:[^"\\\n]|\\["\\n])*"(,[a-zA-Z_]\w*="(?:[^"\\\n]|\\["\\n])*")*\})? (-?\d+(\.\d+)?(e[+-]?\d+)?|\+Inf|-Inf|NaN)$/;

/** Parse exposition text into `name{labels}` -> value, failing on malformed lines. */
function parse(text: string): Map<string, number> {
    expect(text.endsWith('\n')).toBe(true);
    const samples = new Map<string, number>();
    for (const line of text.slice(0, -1).split('\n')) {
        if (line.startsWith('#')) {
            expect(line).toMatch(/^# (HELP \w+ .+|TYPE \w+ (counter|gauge|histogram))$/);
            continue;
        }
        expect(line).toMatch(SAMPLE_LINE);
        const split = line.lastIndexOf(' ');
        const key = line.slice(0, split);
        expect(samples.has(key)).toBe(false);
        samples.set(key, Number(line.slice(split + 1)));
    }
    return samples;
}

function makeMetrics(): OracleMetrics {
    return new OracleMetrics({ assets: ['XLM', 'BTC'], providers: ['coingecko', 'binance'] });
}

function nowSeconds(): number {
    return Math.floor(Date.now() / 1000);
}

function fakeProvider(
    name: string,
    fetchPrice: (asset: string) => Promise<unknown>,
    isCooledDown = false,
): BasePriceProvider {
    return {
        name,
        isEnabled: true,
        priority: 1,
        weight: 1,
        isCooledDown,
        fetchPrice,
    } as unknown as BasePriceProvider;
}

function priced(source: string, price: number) {
    return async (asset: string) => ({ asset, price, timestamp: nowSeconds(), source });
}

describe('registry exposition', () => {
    it('renders counters, gauges and cumulative histograms', () => {
        const registry = new MetricsRegistry();
        const counter = registry.register(new Counter('c_total', 'A counter', ['l']));
        const gauge = registry.register(new Gauge('g', 'A gauge'));
        const histogram = registry.register(new Histogram('h', 'A histogram', [1, 5]));
        counter.inc('a');
        counter.inc('a');
        gauge.set(1.5);
        [0.5, 1, 3, 10].forEach((value) => histogram.observe(value));

        expect(registry.expose()).toBe(
            [
                '# HELP c_total A counter',
                '# TYPE c_total counter',
                'c_total{l="a"} 2',
                '# HELP g A gauge',
                '# TYPE g gauge',
                'g 1.5',
                '# HELP h A histogram',
                '# TYPE h histogram',
                'h_bucket{le="1"} 2',
                'h_bucket{le="5"} 3',
                'h_bucket{le="+Inf"} 4',
                'h_sum 14.5',
                'h_count 4',
                '',
            ].join('\n'),
        );
    });

    it('escapes label values and rejects duplicate names', () => {
        const registry = new MetricsRegistry();
        registry.register(new Counter('c_total', 'help', ['l'])).inc('a"b\\c\nd');
        expect(registry.expose()).toContain('c_total{l="a\\"b\\\\c\\nd"} 1');
        parse(registry.expose());
        expect(() => registry.register(new Counter('c_total', 'help'))).toThrow(/already/);
    });
});

describe('label bounds', () => {
    it('collapses unknown assets, providers and reasons into "other"', () => {
        const metrics = makeMetrics();
        for (let i = 0; i < 50; i++) {
            metrics.recordProviderRequest(`p${i}`, 'error', 1);
            metrics.recordPriceRejected(`A${i}`, [`R${i}`]);
            metrics.recordSubmission(`A${i}`, 'confirmed');
        }
        metrics.recordSubmission(undefined as unknown as string, 'rejected');

        const samples = parse(metrics.expose());
        expect(samples.get('oracle_provider_requests_total{provider="other",outcome="error"}')).toBe(50);
        expect(samples.get('oracle_price_rejected_total{asset="other",reason="other"}')).toBe(50);
        expect(samples.get('oracle_submissions_total{asset="other",outcome="confirmed"}')).toBe(50);
        expect(samples.get('oracle_submissions_total{asset="other",outcome="rejected"}')).toBe(1);
        const assets = new Set(
            [...samples.keys()].flatMap((key) => key.match(/asset="([^"]*)"/)?.[1] ?? []),
        );
        expect(assets).toEqual(new Set(['XLM', 'BTC', 'other']));
    });

    it('exposes configured counters at zero but no last-success until one happens', () => {
        const text = makeMetrics().expose();
        expect(
            parse(text).get('oracle_provider_requests_total{provider="binance",outcome="error"}'),
        ).toBe(0);
        expect(text).not.toContain('oracle_last_success_timestamp{');
    });
});

describe('aggregator metrics', () => {
    it('counts provider success, each failed attempt, and cooldown skips', async () => {
        const metrics = makeMetrics();
        const aggregator = createAggregator(
            [
                fakeProvider('coingecko', async () => {
                    throw new Error('down');
                }),
                fakeProvider('binance', priced('binance', 0.1)),
                fakeProvider('binance', priced('binance', 0.1), true),
            ],
            createValidator(),
            createPriceCache(30),
            { providerRetries: 1, retryBackoffMs: 1 },
            metrics,
        );

        expect((await aggregator.getPrice('XLM'))?.price).toBe(100_000n);

        const samples = parse(metrics.expose());
        const requests = (provider: string, outcome: string) =>
            samples.get(`oracle_provider_requests_total{provider="${provider}",outcome="${outcome}"}`);
        expect(requests('coingecko', 'error')).toBe(2);
        expect(requests('coingecko', 'success')).toBe(0);
        expect(requests('binance', 'success')).toBe(1);
        expect(requests('binance', 'skipped')).toBe(1);
        expect(samples.get('oracle_provider_latency_seconds_count{provider="coingecko"}')).toBe(2);
        expect(samples.get('oracle_provider_latency_seconds_count{provider="binance"}')).toBe(1);
    });

    it.each([
        { minSources: 1, rejected: 1 },
        // Dropping the outlier would leave too few sources, so it is kept.
        { minSources: 4, rejected: 0 },
    ])('counts outliers only when dropped (minSources $minSources)', async ({ minSources, rejected }) => {
        const metrics = makeMetrics();
        const aggregator = createAggregator(
            [1, 1.01, 1.02, 5].map((price, i) => fakeProvider(`p${i}`, priced(`p${i}`, price))),
            createValidator({ maxDeviationPercent: 1000 }),
            createPriceCache(30),
            { minSources },
            metrics,
        );

        expect((await aggregator.getPrice('XLM'))?.sources).toHaveLength(4 - rejected);
        expect(
            parse(metrics.expose()).get('oracle_price_rejected_total{asset="XLM",reason="mad_outlier"}'),
        ).toBe(rejected);
    });
});

describe('validator metrics', () => {
    const rejected = (metrics: OracleMetrics, reason: string) =>
        parse(metrics.expose()).get(`oracle_price_rejected_total{asset="XLM",reason="${reason}"}`);
    const raw = (price: number, timestamp = nowSeconds()) => ({
        asset: 'xlm',
        price,
        timestamp,
        source: 'coingecko',
    });

    it('counts a deviated price under its reason and ignores accepted ones', () => {
        const metrics = makeMetrics();
        const validator = createValidator({}, {}, {}, undefined, metrics);
        expect(validator.validate(raw(0.1)).isValid).toBe(true);
        expect(rejected(metrics, 'price_deviation_too_high')).toBe(0);
        expect(validator.validate(raw(0.2)).isValid).toBe(false);
        expect(rejected(metrics, 'price_deviation_too_high')).toBe(1);
        expect(rejected(metrics, 'price_stale')).toBe(0);
    });

    it('counts each distinct reason once per price', () => {
        const metrics = makeMetrics();
        const validator = createValidator({}, {}, {}, undefined, metrics);
        // Zero price raises PRICE_ZERO twice, plus PRICE_BELOW_MIN and PRICE_STALE.
        validator.validate(raw(0, nowSeconds() - 10_000));
        expect(rejected(metrics, 'price_zero')).toBe(1);
        expect(rejected(metrics, 'price_below_min')).toBe(1);
        expect(rejected(metrics, 'price_stale')).toBe(1);
    });

    it('counts signature failures and prices that cannot be scaled', () => {
        const metrics = makeMetrics();
        const validator = createValidator({}, {}, { coingecko: ['GSIGNER'] }, undefined, metrics);
        expect(validator.validate(raw(0.1)).isValid).toBe(false);
        expect(rejected(metrics, 'source_unavailable')).toBe(1);
        expect(() => validator.validate(raw(Number.NaN))).toThrow(/finite/);
        expect(rejected(metrics, 'price_zero')).toBe(1);
    });
});

describe('submission metrics', () => {
    const update = (overrides = {}) => ({
        asset: 'XLM',
        price: 100_000n,
        source: 'coingecko',
        observedAt: Date.now(),
        ...overrides,
    });
    const setup = (submit: ContractUpdaterAdapter['submit']) => {
        const metrics = makeMetrics();
        const updater = new ContractUpdater(
            { submit, getLatestUpdate: async () => null },
            { maxRetries: 1, retryDelayMs: 1, retryCapMs: 1, metrics },
        );
        const count = (outcome: string) =>
            parse(metrics.expose()).get(`oracle_submissions_total{asset="XLM",outcome="${outcome}"}`);
        return { metrics, updater, count };
    };

    afterEach(() => {
        vi.useRealTimers();
    });

    it('records confirmed once with a timestamp, then unchanged for a duplicate', async () => {
        const { metrics, updater, count } = setup(async () => ({ txHash: 'hash' }));
        const before = Date.now() / 1000;
        await updater.submitPriceUpdate(update());
        const key = 'oracle_last_success_timestamp{asset="XLM"}';
        const lastSuccess = parse(metrics.expose()).get(key);
        expect(lastSuccess).toBeGreaterThanOrEqual(before);

        await updater.submitPriceUpdate(update({ observedAt: Date.now() - 1000 }));
        expect(count('confirmed')).toBe(1);
        expect(count('unchanged')).toBe(1);
        expect(parse(metrics.expose()).get(key)).toBe(lastSuccess);
    });

    it.each([
        ['TX_POLL_TIMEOUT', 'timeout', 2],
        ['RPC_ERROR', 'failed', 2],
        ['INVALID_ASSET', 'rejected', 1],
    ] as const)('records %s as one %s after retries', async (code, outcome, attempts) => {
        const submit = vi.fn().mockRejectedValue(new SorobanAdapterError(code, 'boom'));
        const { metrics, updater, count } = setup(submit);
        await expect(updater.submitPriceUpdate(update())).rejects.toThrow('boom');
        expect(submit).toHaveBeenCalledTimes(attempts);
        expect(count(outcome)).toBe(1);
        expect(metrics.expose()).not.toContain('oracle_last_success_timestamp{');
    });

    it('records timeout when the submission deadline passes', async () => {
        vi.useFakeTimers({ toFake: ['Date'] });
        const { updater, count } = setup(async () => {
            vi.setSystemTime(Date.now() + 200_000);
            throw new Error('slow');
        });
        await expect(updater.submitPriceUpdate(update())).rejects.toThrow('slow');
        expect(count('timeout')).toBe(1);
    });

    it('records stale input as rejected', async () => {
        const { updater, count } = setup(async () => ({ txHash: 'hash' }));
        await expect(updater.submitPriceUpdate(update({ observedAt: 1 }))).rejects.toThrow('PRICE_STALE');
        expect(count('rejected')).toBe(1);
    });

    it('observes adapter latency for successful and failed attempts', async () => {
        const metrics = makeMetrics();
        const server = {
            getAccount: async (address: string) => new Account(address, '1'),
            prepareTransaction: async (tx: unknown) => tx,
            sendTransaction: vi
                .fn()
                .mockResolvedValueOnce({ status: 'PENDING', hash: 'hash' })
                .mockResolvedValueOnce({ status: 'ERROR', hash: 'hash' }),
            getTransaction: async () => ({ status: 'SUCCESS' }),
            simulateTransaction: async () => ({ result: { retval: xdr.ScVal.scvVoid() } }),
        } as unknown as SorobanRpcServerLike;
        const adapter = new SorobanAdapter({
            network: 'testnet',
            rpcUrl: 'http://localhost',
            contractId: CONTRACT_ID,
            adminSecretKey: Keypair.random().secret(),
            assetAddresses: { XLM: CONTRACT_ID },
            server,
            metrics,
        });
        const submission = {
            ...update(),
            id: 'id',
            idempotencyKey: 'id',
            createdAt: 0,
            status: 'PENDING' as const,
            attempts: 1,
            expiresAt: 0,
        };

        await adapter.submit(submission);
        await expect(adapter.submit(submission)).rejects.toThrow('sendTransaction failed');
        expect(parse(metrics.expose()).get('oracle_submission_latency_seconds_count')).toBe(2);
    });
});

describe('GET /metrics', () => {
    let server: AdminServer | undefined;

    afterEach(async () => {
        await server?.stop();
        server = undefined;
    });

    async function start(options: { host?: string; metrics?: OracleMetrics }): Promise<string> {
        server = new AdminServer({
            port: 0,
            hmacSecret: HMAC_SECRET,
            validator: createValidator(),
            ...options,
        });
        await server.start();
        const { port } = (
            server as unknown as { server: { address(): AddressInfo } }
        ).server.address();
        return `http://127.0.0.1:${port}/metrics`;
    }

    it('serves Prometheus text without authentication on loopback', async () => {
        const metrics = makeMetrics();
        metrics.recordProviderRequest('coingecko', 'success', 0.2);
        const url = await start({ metrics });

        const response = await fetch(url);
        expect(response.status).toBe(200);
        expect(response.headers.get('content-type')).toBe(METRICS_CONTENT_TYPE);
        const samples = parse(await response.text());
        expect(
            samples.get('oracle_provider_requests_total{provider="coingecko",outcome="success"}'),
        ).toBe(1);

        expect((await fetch(url, { method: 'POST' })).status).toBe(404);
    });

    it('requires a valid timestamped signature when bound beyond loopback', async () => {
        const url = await start({ host: '0.0.0.0', metrics: makeMetrics() });
        const status = async (timestamp: number, signature: string) =>
            (
                await fetch(url, {
                    headers: { 'x-timestamp': String(timestamp), 'x-signature': signature },
                })
            ).status;
        const sign = (timestamp: number) =>
            signRequest(HMAC_SECRET, timestamp, METRICS_SIGNED_MESSAGE);
        const now = Date.now();
        const old = now - 10 * 60_000;

        expect((await fetch(url)).status).toBe(401);
        expect(await status(now, 'zz')).toBe(403);
        expect(await status(now, sign(now - 1))).toBe(403);
        expect(await status(old, sign(old))).toBe(401);
        expect(await status(now, sign(now))).toBe(200);
    });

    it('returns 404 when metrics are disabled', async () => {
        expect((await fetch(await start({}))).status).toBe(404);
    });
});

describe('configuration', () => {
    const env = { CONTRACT_ID, ADMIN_SECRET_KEY: Keypair.random().secret() };

    it('enables metrics by default and honours METRICS_ENABLED', () => {
        expect(loadConfig(env).metricsEnabled).toBe(true);
        expect(loadConfig({ ...env, METRICS_ENABLED: 'false' }).metricsEnabled).toBe(false);
    });

    it.each([true, false])('wires the service when metricsEnabled is %s', (metricsEnabled) => {
        const config: OracleServiceConfig = {
            ...loadConfig(env),
            adminApiPort: 9464,
            adminHmacSecret: HMAC_SECRET,
            metricsEnabled,
        };
        const { adminServer } = new OracleService(config) as unknown as {
            adminServer: { metrics?: OracleMetrics };
        };
        expect(adminServer.metrics !== undefined).toBe(metricsEnabled);
        if (adminServer.metrics) {
            expect(adminServer.metrics.expose()).toContain('provider="coingecko"');
            expect(adminServer.metrics.expose()).toContain('asset="USDT"');
        }
    });
});
