import Redis from 'ioredis';
import type { PriceCacheStatus, PriceCacheLike } from './cache.js';
import { PriceCache } from './cache.js';
import { logger } from '../utils/logger.js';

export type RedisPriceCacheClient = Pick<
    Redis,
    'status' | 'connect' | 'keys' | 'mget' | 'set' | 'del' | 'quit' | 'disconnect' | 'on'
>;

export interface RedisPriceCacheOptions {
    redisUrl?: string;
    client?: RedisPriceCacheClient;
}

interface PersistedPrice {
    price: string;
    updatedAt: number;
    ttlSeconds: number;
    staleExpiresAt: number;
}

const KEY_PREFIX = 'stellarlend:oracle:price:';

/**
 * Synchronous price-cache API backed by Redis and a process-local shadow.
 * The shadow keeps reads available during Redis outages.
 */
export class RedisPriceCache implements PriceCacheLike {
    private readonly shadow: PriceCache;
    private readonly client: RedisPriceCacheClient;
    private degraded = false;
    private closed = false;

    constructor(
        private readonly ttlSeconds: number = 30,
        private readonly staleTtlSeconds: number = 300,
        options: RedisPriceCacheOptions = {},
    ) {
        this.shadow = new PriceCache(ttlSeconds, staleTtlSeconds);
        this.client = options.client ?? new Redis(
            options.redisUrl ?? '',
            {
                lazyConnect: true,
                connectTimeout: 2000,
                maxRetriesPerRequest: 1,
                retryStrategy: (attempt) => Math.min(attempt * 250, 5000),
            },
        );
        this.client.on('error', (error: Error) => this.markDegraded(error));
        this.client.on('ready', () => {
            if (this.degraded) {
                this.degraded = false;
                logger.info('Redis price cache connection recovered');
            }
        });
    }

    async connect(): Promise<void> {
        if (this.closed) return;
        try {
            if (this.client.status === 'wait') {
                await this.client.connect();
            }
            const keys = await this.client.keys(`${KEY_PREFIX}*`);
            if (keys.length === 0) return;
            const values = await this.client.mget(...keys);
            for (let index = 0; index < keys.length; index++) {
                const serialized = values[index];
                if (!serialized) continue;
                this.restoreEntry(keys[index], serialized);
            }
        } catch (error) {
            this.markDegraded(error);
        }
    }

    getPrice(asset: string): bigint | undefined {
        return this.shadow.getPrice(asset);
    }

    getPriceWithState(asset: string) {
        return this.shadow.getPriceWithState(asset);
    }

    setPrice(asset: string, price: bigint, ttlSeconds?: number, updatedAt?: number): void {
        const ttl = ttlSeconds ?? this.ttlSeconds;
        const timestamp = updatedAt ?? Date.now();
        this.shadow.setPrice(asset, price, ttl, timestamp);

        const key = this.key(asset);
        const staleExpiresAt = timestamp + (ttl + this.staleTtlSeconds) * 1000;
        const expiresInSeconds = Math.ceil((staleExpiresAt - Date.now()) / 1000);
        if (expiresInSeconds <= 0) {
            void this.client.del(key).catch((error: unknown) => this.markDegraded(error));
            return;
        }
        const value: PersistedPrice = {
            price: price.toString(),
            updatedAt: timestamp,
            ttlSeconds: ttl,
            staleExpiresAt,
        };
        void this.client
            .set(key, JSON.stringify(value), 'EX', expiresInSeconds)
            .catch((error: unknown) => this.markDegraded(error));
    }

    setPriceIfNewer(asset: string, price: bigint, updatedAt: number, ttlSeconds?: number): boolean {
        if (!this.shadow.setPriceIfNewer(asset, price, updatedAt, ttlSeconds)) return false;
        this.persistShadowPrice(asset, price, updatedAt, ttlSeconds);
        return true;
    }

    hasPrice(asset: string): boolean {
        return this.shadow.hasPrice(asset);
    }

    recover(): number {
        return this.shadow.recover();
    }

    getStats() {
        return this.shadow.getStats();
    }

    clear(): void {
        this.shadow.clear();
        void this.client
            .keys(`${KEY_PREFIX}*`)
            .then((keys) => keys.length > 0 ? this.client.del(...keys) : 0)
            .catch((error: unknown) => this.markDegraded(error));
    }

    getStatus(): PriceCacheStatus {
        return { backend: 'redis', degraded: this.degraded };
    }

    async close(): Promise<void> {
        if (this.closed) return;
        this.closed = true;
        if (this.client.status !== 'ready') {
            this.client.disconnect();
            return;
        }
        try {
            await this.client.quit();
        } catch (error) {
            this.markDegraded(error);
            this.client.disconnect();
        }
    }

    private persistShadowPrice(asset: string, price: bigint, updatedAt: number, ttlSeconds?: number): void {
        const ttl = ttlSeconds ?? this.ttlSeconds;
        const staleExpiresAt = updatedAt + (ttl + this.staleTtlSeconds) * 1000;
        const expiresInSeconds = Math.ceil((staleExpiresAt - Date.now()) / 1000);
        if (expiresInSeconds <= 0) {
            void this.client.del(this.key(asset)).catch((error: unknown) => this.markDegraded(error));
            return;
        }
        const value: PersistedPrice = {
            price: price.toString(),
            updatedAt,
            ttlSeconds: ttl,
            staleExpiresAt,
        };
        void this.client
            .set(this.key(asset), JSON.stringify(value), 'EX', expiresInSeconds)
            .catch((error: unknown) => this.markDegraded(error));
    }

    private restoreEntry(key: string, serialized: string): void {
        try {
            const value: unknown = JSON.parse(serialized);
            if (!this.isPersistedPrice(value) || Date.now() > value.staleExpiresAt) return;
            const asset = key.slice(KEY_PREFIX.length);
            this.shadow.setPrice(asset, BigInt(value.price), value.ttlSeconds, value.updatedAt);
        } catch (error) {
            logger.warn('Ignoring invalid Redis price cache entry', {
                key,
                error: error instanceof Error ? error.message : String(error),
            });
        }
    }

    private isPersistedPrice(value: unknown): value is PersistedPrice {
        if (!value || typeof value !== 'object') return false;
        const entry = value as Partial<PersistedPrice>;
        return typeof entry.price === 'string'
            && /^-?\d+$/.test(entry.price)
            && Number.isFinite(entry.updatedAt)
            && Number.isFinite(entry.ttlSeconds)
            && entry.ttlSeconds! >= 0
            && Number.isFinite(entry.staleExpiresAt);
    }

    private key(asset: string): string {
        return `${KEY_PREFIX}${asset.toUpperCase()}`;
    }

    private markDegraded(error: unknown): void {
        if (this.degraded) return;
        this.degraded = true;
        logger.warn('Redis price cache unavailable; using in-memory shadow', {
            error: error instanceof Error ? error.message : String(error),
        });
    }
}
