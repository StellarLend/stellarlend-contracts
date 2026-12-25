import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { RedisPriceCache, type RedisPriceCacheClient } from '../src/services/redis-cache.js';
import { createPriceCache } from '../src/services/cache.js';
import { logger } from '../src/utils/logger.js';

class RedisStub extends EventEmitter {
    status = 'wait';
    values = new Map<string, string>();
    failWrites = false;

    async connect(): Promise<void> {
        this.status = 'ready';
        this.emit('ready');
    }

    async keys(pattern: string): Promise<string[]> {
        const prefix = pattern.slice(0, -1);
        return [...this.values.keys()].filter((key) => key.startsWith(prefix));
    }

    async mget(...keys: string[]): Promise<Array<string | null>> {
        return keys.map((key) => this.values.get(key) ?? null);
    }

    async set(key: string, value: string): Promise<string> {
        if (this.failWrites) throw new Error('Redis unavailable');
        this.values.set(key, value);
        return 'OK';
    }

    async del(...keys: string[]): Promise<number> {
        return keys.filter((key) => this.values.delete(key)).length;
    }

    async quit(): Promise<string> {
        this.status = 'end';
        return 'OK';
    }

    disconnect(): void {
        this.status = 'end';
    }

    asClient(): RedisPriceCacheClient {
        return this as unknown as RedisPriceCacheClient;
    }
}

describe('RedisPriceCache', () => {
    it('persists bigint prices as decimal strings and hydrates them after restart', async () => {
        const client = new RedisStub();
        const firstCache = createPriceCache(60, 300, {
            redisUrl: 'redis://localhost:6379',
            client: client.asClient(),
        });
        expect(firstCache).toBeInstanceOf(RedisPriceCache);
        await firstCache.connect();

        firstCache.setPrice('xlm', 123456789012345678901234567890n);
        await Promise.resolve();

        const stored = [...client.values.values()][0];
        expect(JSON.parse(stored).price).toBe('123456789012345678901234567890');

        const restartedCache = new RedisPriceCache(60, 300, {
            redisUrl: 'redis://localhost:6379',
            client: client.asClient(),
        });
        await restartedCache.connect();

        expect(restartedCache.getPrice('XLM')).toBe(123456789012345678901234567890n);
        expect(restartedCache.getStatus()).toEqual({ backend: 'redis', degraded: false });
        await firstCache.close();
        await restartedCache.close();
    });

    it('serves stale prices only until the configured stale TTL expires', () => {
        vi.useFakeTimers();
        try {
            const cache = new RedisPriceCache(1, 2, {
                redisUrl: 'redis://localhost:6379',
                client: new RedisStub().asClient(),
            });
            cache.setPrice('XLM', 7n);

            vi.advanceTimersByTime(1_001);
            expect(cache.getPriceWithState('XLM')).toMatchObject({ price: 7n, isStale: true });

            vi.advanceTimersByTime(2_001);
            expect(cache.getPrice('XLM')).toBeUndefined();
        } finally {
            vi.useRealTimers();
        }
    });

    it('serves from its shadow and logs once while Redis is unavailable', async () => {
        const client = new RedisStub();
        const cache = new RedisPriceCache(60, 300, {
            redisUrl: 'redis://localhost:6379',
            client: client.asClient(),
        });
        await cache.connect();
        client.failWrites = true;
        const warning = vi.spyOn(logger, 'warn');

        cache.setPrice('BTC', 42n);
        cache.setPrice('ETH', 43n);
        await Promise.resolve();
        await Promise.resolve();

        expect(cache.getPrice('BTC')).toBe(42n);
        expect(cache.getStatus().degraded).toBe(true);
        expect(warning).toHaveBeenCalledTimes(1);
        warning.mockRestore();
        await cache.close();
    });
});
