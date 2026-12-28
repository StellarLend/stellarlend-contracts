import axios from 'axios';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BasePriceProvider } from '../src/providers/base-provider.js';
import type { ProviderConfig, RawPriceData } from '../src/types/index.js';
import { logger } from '../src/utils/logger.js';

vi.mock('axios', async () => {
    const { createAxiosMock } = await import('./helpers/axios-mock.js');
    return { default: createAxiosMock() };
});

class TestProvider extends BasePriceProvider {
    readonly requestedAssets: string[] = [];
    readonly sleeps: number[] = [];
    readonly failures = new Map<string, unknown>();
    failNextSleep = false;

    constructor(rateLimit = { maxRequests: 10, windowMs: 100 }) {
        const config: ProviderConfig = {
            name: 'test-provider',
            enabled: true,
            priority: 1,
            weight: 1,
            baseUrl: 'https://mock.api',
            rateLimit,
        };
        super(config);
    }

    async fetchPrice(asset: string): Promise<RawPriceData> {
        this.requestedAssets.push(asset);
        if (this.failures.has(asset)) {
            throw this.failures.get(asset);
        }

        return {
            asset,
            price: 1,
            timestamp: Math.floor(Date.now() / 1000),
            source: this.name,
        };
    }

    reserveRateLimitSlot(): Promise<void> {
        return this.enforceRateLimit();
    }

    rateLimitState(): { count: number; windowStart: number; lastRequest: number } {
        return {
            count: this.requestCount,
            windowStart: this.windowStartTime,
            lastRequest: this.lastRequestTime,
        };
    }

    makeRequest<T>(url: string, options?: { headers?: Record<string, string> }): Promise<T> {
        return this.request<T>(url, options);
    }

    protected override sleep(ms: number): Promise<void> {
        this.sleeps.push(ms);
        if (this.failNextSleep) {
            this.failNextSleep = false;
            return Promise.reject(new Error('wait failed'));
        }
        return super.sleep(ms);
    }
}

const mockedAxios = vi.mocked(axios);

describe('BasePriceProvider', () => {
    beforeEach(() => {
        vi.useRealTimers();
        vi.clearAllMocks();
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    it('treats the cooldown end time as no longer cooled down', () => {
        vi.useFakeTimers();
        vi.setSystemTime(1_000);
        const provider = new TestProvider();
        provider.cooldownUntil = 2_000;

        expect(provider.isCooledDown).toBe(true);
        vi.setSystemTime(2_000);
        expect(provider.isCooledDown).toBe(false);
    });

    it('returns no results for an empty batch and deduplicates around partial failures', async () => {
        const provider = new TestProvider();
        provider.failures.set('BAD', new Error('unavailable'));
        const logError = vi.spyOn(logger, 'error').mockImplementation(() => logger);

        await expect(provider.fetchPrices([])).resolves.toEqual([]);
        const results = await provider.fetchPrices(['XLM', 'XLM', 'BAD', 'BTC']);

        expect(results.map(({ asset }) => asset)).toEqual(['XLM', 'BTC']);
        expect(provider.requestedAssets).toEqual(['XLM', 'BAD', 'BTC']);
        expect(logError).toHaveBeenCalledTimes(1);
    });

    it('reports successful health checks and normalizes non-Error failures', async () => {
        const provider = new TestProvider();
        const healthy = await provider.healthCheck();

        expect(healthy).toMatchObject({ provider: 'test-provider', healthy: true });
        expect(healthy.latencyMs).toBeGreaterThanOrEqual(0);

        provider.failures.set('XLM', 'offline');
        const unhealthy = await provider.healthCheck();

        expect(unhealthy).toMatchObject({
            provider: 'test-provider',
            healthy: false,
            error: 'Unknown error',
        });
    });

    it('reserves concurrent requests in order across exact rate-limit window boundaries', async () => {
        vi.useFakeTimers();
        vi.setSystemTime(1_000);
        const provider = new TestProvider({ maxRequests: 1, windowMs: 100 });

        const reservations = Promise.all([
            provider.reserveRateLimitSlot(),
            provider.reserveRateLimitSlot(),
            provider.reserveRateLimitSlot(),
        ]);
        await vi.runAllTimersAsync();
        await reservations;

        expect(provider.sleeps).toEqual([100, 100]);
        expect(provider.rateLimitState()).toEqual({
            count: 1,
            windowStart: 1_200,
            lastRequest: 1_200,
        });
    });

    it('allows later reservations after a rate-limit wait fails', async () => {
        vi.useFakeTimers();
        vi.setSystemTime(1_000);
        const provider = new TestProvider({ maxRequests: 1, windowMs: 100 });
        await provider.reserveRateLimitSlot();
        provider.failNextSleep = true;

        await expect(provider.reserveRateLimitSlot()).rejects.toThrow('wait failed');
        const retry = provider.reserveRateLimitSlot();
        await vi.runAllTimersAsync();
        await retry;

        expect(provider.rateLimitState()).toEqual({
            count: 1,
            windowStart: 1_100,
            lastRequest: 1_100,
        });
    });

    it('forwards request headers and propagates HTTP failures', async () => {
        const provider = new TestProvider();
        mockedAxios.get.mockResolvedValueOnce({ data: { ok: true } } as never);
        await expect(
            provider.makeRequest('https://mock.api/prices', {
                headers: { Authorization: 'Bearer test-token' },
            }),
        ).resolves.toEqual({ ok: true });
        expect(mockedAxios.get).toHaveBeenCalledWith(
            'https://mock.api/prices',
            expect.objectContaining({
                headers: {
                    'Content-Type': 'application/json',
                    Authorization: 'Bearer test-token',
                },
                timeout: 30_000,
            }),
        );

        const failure = new Error('network unavailable');
        mockedAxios.get.mockRejectedValueOnce(failure);
        await expect(provider.makeRequest('https://mock.api/prices')).rejects.toBe(failure);
    });

    it('validates constructor config, asset normalization, raw prices, and disabled health checks', async () => {
        expect(() => new TestProvider({ maxRequests: 0, windowMs: 100 })).toThrow(RangeError);
        expect(() => new TestProvider({ maxRequests: 1, windowMs: 0 })).toThrow(RangeError);

        const disabled = new (class extends BasePriceProvider {
            constructor() {
                super({
                    name: 'disabled',
                    enabled: false,
                    priority: 5,
                    weight: -1,
                    baseUrl: 'https://mock.api',
                    rateLimit: { maxRequests: 1, windowMs: 100 },
                });
            }
            async fetchPrice(asset: string): Promise<RawPriceData> {
                return { asset, price: 1, timestamp: 1, source: 'disabled' };
            }
            callNormalize(v: unknown) {
                return this.normalizeAsset(v);
            }
            callValidate(a: string, d: RawPriceData) {
                return this.validateRawPrice(a, d);
            }
            callRequest<T>(url: string) {
                return this.request<T>(url);
            }
        })();

        expect(disabled.priority).toBe(5);
        expect(disabled.weight).toBe(0);
        expect((await disabled.healthCheck()).healthy).toBe(false);
        expect(disabled.callNormalize(' xlm ')).toBe('XLM');
        expect(() => disabled.callNormalize(123)).toThrow();
        expect(() => disabled.callNormalize('')).toThrow();
        expect(() => disabled.callNormalize('bad asset!')).toThrow();
        expect(() => disabled.callValidate('XLM', null as unknown as RawPriceData)).toThrow();
        expect(() =>
            disabled.callValidate('XLM', { asset: 'XLM', price: -1, timestamp: 1, source: 'd' }),
        ).toThrow();
        expect(() =>
            disabled.callValidate('XLM', { asset: 'BTC', price: 1, timestamp: 1, source: 'd' }),
        ).toThrow();
        expect(
            disabled.callValidate('XLM', { asset: 'XLM', price: 1, timestamp: 1, source: 'd' }).price,
        ).toBe(1);
        await expect(disabled.callRequest('')).rejects.toThrow(/Invalid request URL/);
        await expect(disabled.fetchPrices('not-an-array' as unknown as string[])).resolves.toEqual([]);
        await expect(disabled.fetchPrices(['', 'A'.repeat(40)])).resolves.toEqual([]);
    });

    it('retries transient axios errors and applies cooldown on 429/503', async () => {
        vi.useFakeTimers();
        const provider = new TestProvider();
        const networkErr = Object.assign(new Error('network reset'), { isAxiosError: true });
        mockedAxios.get
            .mockRejectedValueOnce(networkErr)
            .mockResolvedValueOnce({ data: { retried: true } } as never);

        const req = provider.makeRequest('https://mock.api/prices');
        await vi.runAllTimersAsync();
        await expect(req).resolves.toEqual({ retried: true });
        expect(mockedAxios.get).toHaveBeenCalledTimes(2);

        const rateLimitErr = Object.assign(new Error('too many'), {
            isAxiosError: true,
            response: { status: 429, headers: { 'retry-after': '10' } },
        });
        mockedAxios.get.mockRejectedValueOnce(rateLimitErr);
        await expect(provider.makeRequest('https://mock.api/prices')).rejects.toBe(rateLimitErr);
        expect(provider.isCooledDown).toBe(true);
    });
});
