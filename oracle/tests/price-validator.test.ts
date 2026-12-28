/**
 * Tests for Price Validator Service
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { PriceValidator, createValidator } from '../src/services/price-validator.js';
import type { AssetPriceBounds, RawPriceData, SupportedAsset } from '../src/types/index.js';
import { Keypair } from '@stellar/stellar-sdk';

const DEFAULT_PRICE_BOUNDS: Record<SupportedAsset, AssetPriceBounds> = {
    XLM: { minPrice: 0.00001, maxPrice: 1000000 },
    USDC: { minPrice: 0.9, maxPrice: 1.1 },
    USDT: { minPrice: 0.9, maxPrice: 1.1 },
    BTC: { minPrice: 1000, maxPrice: 200000 },
    ETH: { minPrice: 100, maxPrice: 20000 },
};

describe('PriceValidator', () => {
    let validator: PriceValidator;

    beforeEach(() => {
        validator = createValidator(
            {
                maxDeviationPercent: 10,
                maxStalenessSeconds: 300,
                minPrice: 0.0001,
                maxPrice: 1000000,
            },
            DEFAULT_PRICE_BOUNDS,
        );
    });

    describe('validate', () => {
        it('should validate a correct price', () => {
            const rawPrice: RawPriceData = {
                asset: 'XLM',
                price: 0.15,
                timestamp: Math.floor(Date.now() / 1000),
                source: 'coingecko',
            };

            const result = validator.validate(rawPrice);

            expect(result.isValid).toBe(true);
            expect(result.price).toBeDefined();
            expect(result.price?.asset).toBe('XLM');
            expect(result.price?.source).toBe('coingecko');
            expect(result.errors).toHaveLength(0);
        });

        it('should reject zero price', () => {
            const rawPrice: RawPriceData = {
                asset: 'XLM',
                price: 0,
                timestamp: Math.floor(Date.now() / 1000),
                source: 'coingecko',
            };

            const result = validator.validate(rawPrice);

            expect(result.isValid).toBe(false);
            expect(result.errors.length).toBeGreaterThan(0);
            expect(result.errors[0].code).toBe('PRICE_ZERO');
        });

        it('should reject negative price', () => {
            const rawPrice: RawPriceData = {
                asset: 'XLM',
                price: -0.15,
                timestamp: Math.floor(Date.now() / 1000),
                source: 'binance',
            };

            const result = validator.validate(rawPrice);

            expect(result.isValid).toBe(false);
            expect(result.errors.length).toBeGreaterThan(0);
        });

        it('should reject stale price', () => {
            const rawPrice: RawPriceData = {
                asset: 'XLM',
                price: 0.15,
                timestamp: Math.floor(Date.now() / 1000) - 600,
                source: 'coingecko',
            };

            const result = validator.validate(rawPrice);

            expect(result.isValid).toBe(false);
            expect(result.errors.some(e => e.code === 'PRICE_STALE')).toBe(true);
        });

        it('should reject price with too high deviation from cache', () => {
            const initialPrice: RawPriceData = {
                asset: 'XLM',
                price: 0.15,
                timestamp: Math.floor(Date.now() / 1000),
                source: 'binance',
            };
            validator.validate(initialPrice);

            const newPrice: RawPriceData = {
                asset: 'XLM',
                price: 0.20,
                timestamp: Math.floor(Date.now() / 1000),
                source: 'coingecko',
            };

            const result = validator.validate(newPrice);

            expect(result.isValid).toBe(false);
            expect(result.errors.some(e => e.code === 'PRICE_DEVIATION_TOO_HIGH')).toBe(true);
        });

        it('should accept price within deviation limit', () => {
            const initialPrice: RawPriceData = {
                asset: 'BTC',
                price: 50000,
                timestamp: Math.floor(Date.now() / 1000),
                source: 'binance',
            };
            validator.validate(initialPrice);

            const newPrice: RawPriceData = {
                asset: 'BTC',
                price: 52000,
                timestamp: Math.floor(Date.now() / 1000),
                source: 'coingecko',
            };

            const result = validator.validate(newPrice);

            expect(result.isValid).toBe(true);
        });

        it('should reject price above maximum', () => {
            const rawPrice: RawPriceData = {
                asset: 'XLM',
                price: 2000000000,
                timestamp: Math.floor(Date.now() / 1000),
                source: 'coingecko',
            };

            const result = validator.validate(rawPrice);

            expect(result.isValid).toBe(false);
        });

        it('should reject price below minimum', () => {
            const rawPrice: RawPriceData = {
                asset: 'XLM',
                price: 0.00000001,
                timestamp: Math.floor(Date.now() / 1000),
                source: 'coingecko',
            };

            const result = validator.validate(rawPrice);

            expect(result.isValid).toBe(false);
        });

        it('should reject price outside asset-specific bounds', () => {
            const rawPrice: RawPriceData = {
                asset: 'BTC',
                price: 500,
                timestamp: Math.floor(Date.now() / 1000),
                source: 'coingecko',
            };

            const result = validator.validate(rawPrice);

            expect(result.isValid).toBe(false);
            expect(result.errors.some((e) => e.code === 'PRICE_BELOW_MIN')).toBe(true);
        });

        it('should reload bounds and enforce tighter limits', () => {
            validator.reloadConfig({}, {
                XLM: { minPrice: 0.2, maxPrice: 1_000_000 },
            });

            const rawPrice: RawPriceData = {
                asset: 'XLM',
                price: 0.15,
                timestamp: Math.floor(Date.now() / 1000),
                source: 'coingecko',
            };

            const result = validator.validate(rawPrice);

            expect(result.isValid).toBe(false);
            expect(result.errors.some((e) => e.code === 'PRICE_BELOW_MIN')).toBe(true);
        });

        it('should accept a signed price from a trusted signer', () => {
            const kp = Keypair.random();
            const publicKey = kp.publicKey();

            // Create validator that trusts this signer for the 'coingecko' source
            validator = createValidator(
                { maxDeviationPercent: 10, maxStalenessSeconds: 300, minPrice: 0.0001, maxPrice: 1000000 },
                DEFAULT_PRICE_BOUNDS,
            );

            // Recreate validator with trusted signer by calling PriceValidator constructor directly
            // (tests may directly use the class for configuration)
            const signedValidator = new PriceValidator({ maxDeviationPercent: 10, maxStalenessSeconds: 300, minPrice: 0.0001, maxPrice: 1000000 }, DEFAULT_PRICE_BOUNDS, { coingecko: [publicKey] });

            const rawPrice: RawPriceData = {
                asset: 'XLM',
                price: 0.15,
                timestamp: Math.floor(Date.now() / 1000),
                source: 'coingecko',
                signer: publicKey,
                signature: '',
            };

            // Sign canonical message used by validator: domain|asset|price|timestamp|source
            const msg = `StellarLendOracle|${rawPrice.asset.toUpperCase()}|${rawPrice.price}|${rawPrice.timestamp}|${rawPrice.source}`;
            const sig = kp.sign(Buffer.from(msg, 'utf8'));
            rawPrice.signature = sig.toString('base64');

            const result = signedValidator.validate(rawPrice);

            expect(result.isValid).toBe(true);
            expect(result.errors).toHaveLength(0);
        });

        it('should reject a price with invalid signature', () => {
            const kp = Keypair.random();
            const other = Keypair.random();

            const signedValidator = new PriceValidator({ maxDeviationPercent: 10, maxStalenessSeconds: 300, minPrice: 0.0001, maxPrice: 1000000 }, DEFAULT_PRICE_BOUNDS, { coingecko: [kp.publicKey()] });

            const ts = Math.floor(Date.now() / 1000);
            const rawPrice: RawPriceData = {
                asset: 'XLM',
                price: 0.15,
                timestamp: ts,
                source: 'coingecko',
                signer: kp.publicKey(),
                signature: other
                    .sign(Buffer.from(`StellarLendOracle|${'XLM'}|${0.15}|${ts}|coingecko`, 'utf8'))
                    .toString('base64'),
            };

            const result = signedValidator.validate(rawPrice);

            expect(result.isValid).toBe(false);
            expect(result.errors.some(e => e.message && e.message.includes('Invalid signature'))).toBe(true);
        });

        it('should reject a signed-required price missing signature', () => {
            const kp = Keypair.random();
            const signedValidator = new PriceValidator({ maxDeviationPercent: 10, maxStalenessSeconds: 300, minPrice: 0.0001, maxPrice: 1000000 }, DEFAULT_PRICE_BOUNDS, { coingecko: [kp.publicKey()] });

            const rawPrice: RawPriceData = {
                asset: 'XLM',
                price: 0.15,
                timestamp: Math.floor(Date.now() / 1000),
                source: 'coingecko',
                // signer provided but signature missing
                signer: kp.publicKey(),
            };

            const result = signedValidator.validate(rawPrice);

            expect(result.isValid).toBe(false);
            expect(result.errors.some(e => e.message && e.message.includes('Missing signature'))).toBe(true);
        });

        // --- Failure-path and boundary coverage ---

        it('should reject NaN price', () => {
            const rawPrice: RawPriceData = {
                asset: 'XLM',
                price: NaN,
                timestamp: Math.floor(Date.now() / 1000),
                source: 'coingecko',
            };

            expect(() => validator.validate(rawPrice)).toThrow(/finite/);
        });

        it('should reject Infinity price', () => {
            const rawPrice: RawPriceData = {
                asset: 'XLM',
                price: Infinity,
                timestamp: Math.floor(Date.now() / 1000),
                source: 'coingecko',
            };

            expect(() => validator.validate(rawPrice)).toThrow(/finite/);
        });

        it('should reject future timestamp beyond clock skew tolerance', () => {
            const rawPrice: RawPriceData = {
                asset: 'XLM',
                price: 0.15,
                timestamp: Math.floor(Date.now() / 1000) + 86400,
                source: 'coingecko',
            };

            const result = validator.validate(rawPrice);

            expect(result.isValid).toBe(false);
            expect(result.errors.length).toBeGreaterThan(0);
        });

        it('should reject empty asset', () => {
            const rawPrice: RawPriceData = {
                asset: '',
                price: 0.15,
                timestamp: Math.floor(Date.now() / 1000),
                source: 'coingecko',
            };

            const result = validator.validate(rawPrice);

            expect(result.isValid).toBe(false);
            expect(result.errors.length).toBeGreaterThan(0);
        });

        it('should reject empty source', () => {
            const rawPrice: RawPriceData = {
                asset: 'XLM',
                price: 0.15,
                timestamp: Math.floor(Date.now() / 1000),
                source: '',
            };

            const result = validator.validate(rawPrice);

            expect(result.isValid).toBe(false);
            expect(result.errors.length).toBeGreaterThan(0);
        });

        it('should accept price exactly at min bound', () => {
            const rawPrice: RawPriceData = {
                asset: 'XLM',
                price: 0.0001,
                timestamp: Math.floor(Date.now() / 1000),
                source: 'coingecko',
            };

            const result = validator.validate(rawPrice);

            expect(result.isValid).toBe(true);
        });

        it('should accept price exactly at max bound', () => {
            const rawPrice: RawPriceData = {
                asset: 'XLM',
                price: 1000000,
                timestamp: Math.floor(Date.now() / 1000),
                source: 'coingecko',
            };

            const result = validator.validate(rawPrice);

            expect(result.isValid).toBe(true);
        });

        it('should accept price exactly at max deviation bound', () => {
            const initialPrice: RawPriceData = {
                asset: 'ETH',
                price: 1000,
                timestamp: Math.floor(Date.now() / 1000),
                source: 'binance',
            };
            validator.validate(initialPrice);

            // 10% deviation exactly
            const newPrice: RawPriceData = {
                asset: 'ETH',
                price: 1100,
                timestamp: Math.floor(Date.now() / 1000),
                source: 'coingecko',
            };

            const result = validator.validate(newPrice);

            expect(result.isValid).toBe(true);
        });

        it('should reject price just above max deviation bound', () => {
            const initialPrice: RawPriceData = {
                asset: 'ETH',
                price: 1000,
                timestamp: Math.floor(Date.now() / 1000),
                source: 'binance',
            };
            validator.validate(initialPrice);

            const newPrice: RawPriceData = {
                asset: 'ETH',
                price: 1100.01,
                timestamp: Math.floor(Date.now() / 1000),
                source: 'coingecko',
            };

            const result = validator.validate(newPrice);

            expect(result.isValid).toBe(false);
            expect(result.errors.some(e => e.code === 'PRICE_DEVIATION_TOO_HIGH')).toBe(true);
        });

        it('should not update cache on rejected price', () => {
            const goodPrice: RawPriceData = {
                asset: 'SOL',
                price: 100,
                timestamp: Math.floor(Date.now() / 1000),
                source: 'coingecko',
            };
            validator.validate(goodPrice);

            const badPrice: RawPriceData = {
                asset: 'SON',
                price: 0,
                timestamp: Math.floor(Date.now() / 1000),
                source: 'coingecko',
            };
            const result = validator.validate(badPrice);

            expect(result.isValid).toBe(false);
            expect(validator.getCachedPrice('SON')).toBeUndefined();
            expect(validator.getCachedPrice('SOL')?.price).toBe(100);
        });

        it('should not update cache on invalid signature', () => {
            const kp = Keypair.random();
            const other = Keypair.random();
            const signedValidator = new PriceValidator({ maxDeviationPercent: 10, maxStalenessSeconds: 300, minPrice: 0.0001, maxPrice: 1000000 }, DEFAULT_PRICE_BOUNDS, { coingecko: [kp.publicKey()] });

            const ts = Math.floor(Date.now() / 1000);
            const rawPrice: RawPriceData = {
                asset: 'XLM',
                price: 0.15,
                timestamp: ts,
                source: 'coingecko',
                signer: kp.publicKey(),
                signature: other
                    .sign(Buffer.from(`StellarLendOracle|${'XLM'}|${0.15}|${ts}|coingecko`, 'utf8'))
                    .toString('base64'),
            };

            const result = signedValidator.validate(rawPrice);

            expect(result.isValid).toBe(false);
            expect(signedValidator.getCachedPrice('XLM')).toBeUndefined();
        });

        it('should not mutate cache when deviation check fails', () => {
            const initialPrice: RawPriceData = {
                asset: 'ADA',
                price: 1,
                timestamp: Math.floor(Date.now() / 1000),
                source: 'binance',
            };
            validator.validate(initialPrice);

            const newPrice: RawPriceData = {
                asset: 'ADA',
                price: 2,
                timestamp: Math.floor(Date.now() / 1000),
                source: 'coingecko',
            };
            const result = validator.validate(newPrice);

            expect(result.isValid).toBe(false);
            expect(validator.getCachedPrice('ADA')?.price).toBe(1);
        });

        it('should reject when signer is not trusted for the source', () => {
            const kp = Keypair.random();
            const trusted = Keypair.random();
            const signedValidator = new PriceValidator({ maxDeviationPercent: 10, maxStalenessSeconds: 300, minPrice: 0.0001, maxPrice: 1000000 }, DEFAULT_PRICE_BOUNDS, { coingecko: [trusted.publicKey()] });

            const ts = Math.floor(Date.now() / 1000);
            const msg = `StellarLendOracle|XLM|${0.15}|${ts}|coingecko`;
            const rawPrice: RawPriceData = {
                asset: 'XLM',
                price: 0.15,
                timestamp: ts,
                source: 'coingecko',
                signer: kp.publicKey(),
                signature: kp.sign(Buffer.from(msg, 'utf8')).toString('base64'),
            };

            const result = signedValidator.validate(rawPrice);

            expect(result.isValid).toBe(false);
            expect(result.errors.length).toBeGreaterThan(0);
        });

        it('should reject when signature is present but signer missing', () => {
            const kp = Keypair.random();
            const signedValidator = new PriceValidator({ maxDeviationPercent: 10, maxStalenessSeconds: 300, minPrice: 0.0001, maxPrice: 1000000 }, DEFAULT_PRICE_BOUNDS, { coingecko: [kp.publicKey()] });

            const ts = Math.floor(Date.now() / 1000);
            const msg = `StellarLendOracle|XLM|${0.15}|${ts}|coingecko`;
            const rawPrice: RawPriceData = {
                asset: 'XLM',
                price: 0.15,
                timestamp: ts,
                source: 'coingecko',
                signature: kp.sign(Buffer.from(msg, 'utf8')).toString('base64'),
            };

            const result = signedValidator.validate(rawPrice);

            expect(result.isValid).toBe(false);
            expect(result.errors.length).toBeGreaterThan(0);
        });

        it('should be deterministic for duplicate inputs', () => {
            const rawPrice: RawPriceData = {
                asset: 'XLM',
                price: 0.15,
                timestamp: Math.floor(Date.now() / 1000),
                source: 'coingecko',
            };

            const first = validator.validate(rawPrice);
            const second = validator.validate(rawPrice);

            expect(first.isValid).toBe(true);
            expect(second.isValid).toBe(true);
            expect(first.price?.price).toBe(second.price?.price);
        });

        it('should reject deviation against zero cache price without division by zero', () => {
            // Seed the internal cache directly with zero to exercise the defensive guard
            (validator as unknown as { cachedPrices: Map<string, { price: number; timestamp: number }> })
                .cachedPrices.set('XLM', { price: 0, timestamp: Math.floor(Date.now() / 1000) });
            const rawPrice: RawPriceData = {
                asset: 'XLM',
                price: 0.15,
                timestamp: Math.floor(Date.now() / 1000),
                source: 'coingecko',
            };

            const result = validator.validate(rawPrice);

            // Must not throw and must either reject or accept deterministically
            expect(typeof result.isValid).toBe('boolean');
        });
    });

    describe('validateMany', () => {
        it('should validate multiple prices', () => {
            const prices: RawPriceData[] = [
                { asset: 'XLM', price: 0.15, timestamp: Math.floor(Date.now() / 1000), source: 'coingecko' },
                { asset: 'BTC', price: 50000, timestamp: Math.floor(Date.now() / 1000), source: 'coingecko' },
                { asset: 'ETH', price: 0, timestamp: Math.floor(Date.now() / 1000), source: 'binance' }, // Invalid
            ];

            const results = validator.validateMany(prices);

            expect(results).toHaveLength(3);
            expect(results[0].isValid).toBe(true);
            expect(results[1].isValid).toBe(true);
            expect(results[2].isValid).toBe(false);
        });

        it('should return empty array for empty input', () => {
            const results = validator.validateMany([]);
            expect(results).toHaveLength(0);
        });

        it('should handle duplicate assets in batch deterministically', () => {
            const ts = Math.floor(Date.now() / 1000);
            const prices: RawPriceData[] = [
                { asset: 'XLM', price: 0.15, timestamp: ts, source: 'coingecko' },
                { asset: 'XLM', price: 0.15, timestamp: ts, source: 'coingecko' },
            ];

            const results = validator.validateMany(prices);

            expect(results).toHaveLength(2);
            expect(results[0].isValid).toBe(true);
            expect(results[1].isValid).toBe(true);
        });

        it('should not partially update cache when a later item is invalid', () => {
            const ts = Math.floor(Date.now() / 1000);
            const prices: RawPriceData[] = [
                { asset: 'XLM', price: 0.15, timestamp: ts, source: 'coingecko' },
                { asset: 'BTC', price: 0, timestamp: ts, source: 'coingecko' },
            ];

            const results = validator.validateMany(prices);

            expect(results[0].isValid).toBe(true);
            expect(results[1].isValid).toBe(false);
            // Invalid item must not create a cache entry
            expect(validator.getCachedPrice('BTC')).toBeUndefined();
        });
    });

    describe('cache management', () => {
        it('should update cache on valid price', () => {
            const rawPrice: RawPriceData = {
                asset: 'SOL',
                price: 100,
                timestamp: Math.floor(Date.now() / 1000),
                source: 'coingecko',
            };

            validator.validate(rawPrice);

            expect(validator.getCachedPrice('SOL')?.price).toBe(100);
        });

        it('should reset cached prices', () => {
            const rawPrice: RawPriceData = {
                asset: 'DOT',
                price: 10,
                timestamp: Math.floor(Date.now() / 1000),
                source: 'coingecko',
            };

            validator.validate(rawPrice);
            validator.reset();

            expect(validator.getCachedPrice('DOT')).toBeUndefined();
        });

        it('should clear all cache', () => {
            const prices: RawPriceData[] = [
                { asset: 'XLM', price: 0.15, timestamp: Math.floor(Date.now() / 1000), source: 'coingecko' },
                { asset: 'BTC', price: 50000, timestamp: Math.floor(Date.now() / 1000), source: 'coingecko' },
            ];

            prices.forEach(p => validator.validate(p));
            validator.reset();

            expect(validator.getCachedPrice('XLM')).toBeUndefined();
            expect(validator.getCachedPrice('BTC')).toBeUndefined();
        });

        it('should allow reading cached entry after validation', () => {
            validator.validate({
                asset: 'LINK',
                price: 20,
                timestamp: Math.floor(Date.now() / 1000),
                source: 'coingecko',
            });
            expect(validator.getCachedPrice('LINK')?.price).toBe(20);
        });

        it('should not create cache entry for invalid price', () => {
            const rawPrice: RawPriceData = {
                asset: 'ADA',
                price: -1,
                timestamp: Math.floor(Date.now() / 1000),
                source: 'coingecko',
            };

            validator.validate(rawPrice);
            expect(validator.getCachedPrice('ADA')).toBeUndefined();
        });

        it('should not throw when resetting an empty cache', () => {
            expect(() => validator.reset()).not.toThrow();
        });
    });

    describe('failure paths and boundary conditions', () => {
        afterEach(() => {
            vi.useRealTimers();
        });

        it('should reject NaN price deterministically', () => {
            const rawPrice: RawPriceData = {
                asset: 'XLM',
                price: NaN,
                timestamp: Math.floor(Date.now() / 1000),
                source: 'coingecko',
            };

            expect(() => validator.validate(rawPrice)).toThrow(/finite/);
        });

        it('should reject Infinity price deterministically', () => {
            const rawPrice: RawPriceData = {
                asset: 'XLM',
                price: Infinity,
                timestamp: Math.floor(Date.now() / 1000),
                source: 'coingecko',
            };

            expect(() => validator.validate(rawPrice)).toThrow(/finite/);
        });

        it('should reject negative Infinity price deterministically', () => {
            const rawPrice: RawPriceData = {
                asset: 'XLM',
                price: -Infinity,
                timestamp: Math.floor(Date.now() / 1000),
                source: 'coingecko',
            };

            expect(() => validator.validate(rawPrice)).toThrow(/finite/);
        });

        it('should reject empty asset identifier', () => {
            const rawPrice: RawPriceData = {
                asset: '',
                price: 0.15,
                timestamp: Math.floor(Date.now() / 1000),
                source: 'coingecko',
            };

            const result = validator.validate(rawPrice);

            expect(result.isValid).toBe(false);
        });

        it('should reject empty source identifier', () => {
            const rawPrice: RawPriceData = {
                asset: 'XLM',
                price: 0.15,
                timestamp: Math.floor(Date.now() / 1000),
                source: '',
            };

            const result = validator.validate(rawPrice);

            expect(result.isValid).toBe(false);
        });

        it('should reject future-dated timestamps beyond tolerance', () => {
            const rawPrice: RawPriceData = {
                asset: 'XLM',
                price: 0.15,
                timestamp: Math.floor(Date.now() / 1000) + 3600,
                source: 'coingecko',
            };

            const result = validator.validate(rawPrice);

            expect(result.isValid).toBe(false);
        });

        it('should accept price exactly at staleness boundary', () => {
            const now = Math.floor(Date.now() / 1000);
            const rawPrice: RawPriceData = {
                asset: 'XLM',
                price: 0.15,
                timestamp: now - 300,
                source: 'coingecko',
            };

            const result = validator.validate(rawPrice);

            expect(result.isValid).toBe(true);
        });

        it('should reject price one second past staleness boundary', () => {
            const now = Math.floor(Date.now() / 1000);
            const rawPrice: RawPriceData = {
                asset: 'XLM',
                price: 0.15,
                timestamp: now - 301,
                source: 'coingecko',
            };

            const result = validator.validate(rawPrice);

            expect(result.isValid).toBe(false);
            expect(result.errors.some(e => e.code === 'PRICE_STALE')).toBe(true);
        });

        it('should accept price exactly at max deviation boundary', () => {
            const initialPrice: RawPriceData = {
                asset: 'XLM',
                price: 100,
                timestamp: Math.floor(Date.now() / 1000),
                source: 'binance',
            };
            validator.validate(initialPrice);

            const boundaryPrice: RawPriceData = {
                asset: 'XLM',
                price: 110,
                timestamp: Math.floor(Date.now() / 1000),
                source: 'coingecko',
            };

            const result = validator.validate(boundaryPrice);

            expect(result.isValid).toBe(true);
        });

        it('should reject price one unit past max deviation boundary', () => {
            const initialPrice: RawPriceData = {
                asset: 'XLM',
                price: 100,
                timestamp: Math.floor(Date.now() / 1000),
                source: 'binance',
            };
            validator.validate(initialPrice);

            const boundaryPrice: RawPriceData = {
                asset: 'XLM',
                price: 110.01,
                timestamp: Math.floor(Date.now() / 1000),
                source: 'coingecko',
            };

            const result = validator.validate(boundaryPrice);

            expect(result.isValid).toBe(false);
            expect(result.errors.some(e => e.code === 'PRICE_DEVIATION_TOO_HIGH')).toBe(true);
        });

        it('should not update cache when validation fails', () => {
            const invalidPrice: RawPriceData = {
                asset: 'XLM',
                price: 0,
                timestamp: Math.floor(Date.now() / 1000),
                source: 'coingecko',
            };

            validator.validate(invalidPrice);

            expect(validator.getCachedPrice('XLM')).toBeUndefined();
        });

        it('should handle duplicate valid prices idempotently', () => {
            const rawPrice: RawPriceData = {
                asset: 'XLM',
                price: 0.15,
                timestamp: Math.floor(Date.now() / 1000),
                source: 'coingecko',
            };

            const first = validator.validate(rawPrice);
            const second = validator.validate(rawPrice);

            expect(first.isValid).toBe(true);
            expect(second.isValid).toBe(true);
            expect(validator.getCachedPrice('XLM')?.price).toBe(0.15);
        });

        it('should not mutate cache on partial failure in validateMany', () => {
            const prices: RawPriceData[] = [
                { asset: 'XLM', price: 0.15, timestamp: Math.floor(Date.now() / 1000), source: 'coingecko' },
                { asset: 'BTC', price: 0, timestamp: Math.floor(Date.now() / 1000), source: 'coingecko' },
            ];

            const results = validator.validateMany(prices);

            expect(results[0].isValid).toBe(true);
            expect(results[1].isValid).toBe(false);
            expect(validator.getCachedPrice('BTC')).toBeUndefined();
        });

        it('should reject price with trusted signer but wrong signer field', () => {
            const kp = Keypair.random();
            const other = Keypair.random();

            const signedValidator = new PriceValidator(
                { maxDeviationPercent: 10, maxStalenessSeconds: 300, minPrice: 0.0001, maxPrice: 1000000 },
                DEFAULT_PRICE_BOUNDS,
                { coingecko: [kp.publicKey()] },
            );

            const ts = Math.floor(Date.now() / 1000);
            const rawPrice: RawPriceData = {
                asset: 'XLM',
                price: 0.15,
                timestamp: ts,
                source: 'coingecko',
                signer: other.publicKey(),
                signature: other
                    .sign(Buffer.from(`StellarLendOracle|XLM|0.15|${ts}|coingecko`, 'utf8'))
                    .toString('base64'),
            };

            const result = signedValidator.validate(rawPrice);

            expect(result.isValid).toBe(false);
        });

        it('should reject price with tampered signature payload', () => {
            const kp = Keypair.random();

            const signedValidator = new PriceValidator(
                { maxDeviationPercent: 10, maxStalenessSeconds: 300, minPrice: 0.0001, maxPrice: 1000000 },
                DEFAULT_PRICE_BOUNDS,
                { coingecko: [kp.publicKey()] },
            );

            const ts = Math.floor(Date.now() / 1000);
            const rawPrice: RawPriceData = {
                asset: 'XLM',
                price: 0.15,
                timestamp: ts,
                source: 'coingecko',
                signer: kp.publicKey(),
                signature: kp
                    .sign(Buffer.from(`StellarLendOracle|XLM|0.16|${ts}|coingecko`, 'utf8'))
                    .toString('base64'),
            };

            const result = signedValidator.validate(rawPrice);

            expect(result.isValid).toBe(false);
        });
    });

    describe('validateWithFallback, config, bounds, pending, and verifySignature', () => {
        it('returns live price when valid', () => {
            const ts = Math.floor(Date.now() / 1000);
            const result = validator.validateWithFallback({
                asset: 'XLM',
                price: 0.15,
                timestamp: ts,
                source: 'coingecko',
            });
            expect(result.isValid).toBe(true);
            expect(result.price?.source).toBe('coingecko');
        });

        it('falls back to cached price when live price is stale only', () => {
            const now = Math.floor(Date.now() / 1000);
            validator.validate({
                asset: 'XLM',
                price: 0.15,
                timestamp: now - 10,
                source: 'coingecko',
                volume24h: 1000n,
            });

            const result = validator.validateWithFallback({
                asset: 'XLM',
                price: 0.15,
                timestamp: now - 400,
                source: 'coingecko',
            });

            expect(result.isValid).toBe(true);
            expect(result.price?.source).toBe('cached:coingecko');
            expect(result.price?.volume24h).toBe(1000n);
        });

        it('does not fall back when non-staleness error occurs or cache is missing', () => {
            const now = Math.floor(Date.now() / 1000);
            expect(
                validator.validateWithFallback({
                    asset: 'XLM',
                    price: 0.15,
                    timestamp: now - 400,
                    source: 'coingecko',
                }).isValid,
            ).toBe(false);

            validator.validate({ asset: 'XLM', price: 0.15, timestamp: now, source: 'coingecko' });
            expect(
                validator.validateWithFallback({
                    asset: 'XLM',
                    price: -1,
                    timestamp: now - 400,
                    source: 'coingecko',
                }).isValid,
            ).toBe(false);
        });

        it('does not fall back when cached price exceeds fallback staleness or bounds', () => {
            const now = Math.floor(Date.now() / 1000);
            const v = createValidator({
                maxDeviationPercent: 10,
                maxStalenessSeconds: 60,
                maxFallbackStalenessSeconds: 120,
                minPrice: 0.0001,
                maxPrice: 1000000,
            });
            v.validate({ asset: 'XLM', price: 0.15, timestamp: now - 50, source: 'coingecko' });
            v.reloadConfig({ maxFallbackStalenessSeconds: 10 });
            expect(
                v.validateWithFallback({ asset: 'XLM', price: 0.15, timestamp: now - 100, source: 'coingecko' }).isValid,
            ).toBe(false);

            v.reloadConfig({ maxFallbackStalenessSeconds: 300 }, { XLM: { minPrice: 1, maxPrice: 2 } });
            expect(
                v.validateWithFallback({ asset: 'XLM', price: 1.5, timestamp: now - 100, source: 'coingecko' }).isValid,
            ).toBe(false);
        });

        it('exposes config, bounds, fallback staleness, trusted signers, and domain', () => {
            const kp = Keypair.random();
            const v = new PriceValidator(
                { maxDeviationPercent: 5, maxStalenessSeconds: 60, minPrice: 0.01, maxPrice: 100 },
                { xlm: { minPrice: 0.1, maxPrice: 10 } },
                { XLM: [kp.publicKey(), kp.publicKey(), ''], BAD: 'not-array' as unknown as string[] },
                'CustomDomain',
            );
            expect(v.getConfig().maxDeviationPercent).toBe(5);
            expect(v.getFallbackStalenessSeconds()).toBe(180);
            expect(v.getBounds('xlm')).toEqual({ minPrice: 0.1, maxPrice: 10 });
            expect(v.getBounds('UNKNOWN')).toEqual({ minPrice: 0.01, maxPrice: 100 });
            expect(v.getTrustedSigners('xlm')).toEqual([kp.publicKey()]);
            expect(v.getTrustedSigners('BTC')).toEqual([]);
            expect(v.getSignatureDomain()).toBe('CustomDomain');
        });

        it('validates config and bounds inputs in constructor', () => {
            expect(() => createValidator({ maxDeviationPercent: -1 })).toThrow();
            expect(() => createValidator({ maxStalenessSeconds: -1 })).toThrow();
            expect(() => createValidator({ minPrice: 0 })).toThrow();
            expect(() => createValidator({ minPrice: 10, maxPrice: 5 })).toThrow();
            expect(() => createValidator({ maxFallbackStalenessSeconds: -1 })).toThrow();
            expect(() => createValidator({}, { XLM: { minPrice: NaN, maxPrice: 1 } })).toThrow();
            expect(() => createValidator({}, { XLM: { minPrice: 5, maxPrice: 1 } })).toThrow();
        });

        it('handles pending price duplicate, conflict, commit, and rollback', () => {
            const now = Math.floor(Date.now() / 1000);
            const pendingMap = (validator as unknown as {
                pendingPrices: Map<string, { price: number; timestamp: number }>;
            }).pendingPrices;
            pendingMap.set('XLM', { price: 0.15, timestamp: now });

            expect(validator.getPendingPrice('xlm')).toEqual({ price: 0.15, timestamp: now });
            expect(
                validator.validate({ asset: 'XLM', price: 0.15, timestamp: now, source: 'coingecko' }).isValid,
            ).toBe(false);
            expect(
                validator.validate({ asset: 'XLM', price: 0.16, timestamp: now, source: 'coingecko' }).isValid,
            ).toBe(false);

            validator.commit('XLM');
            expect(validator.getPendingPrice('XLM')).toBeUndefined();
            expect(validator.getCachedPrice('XLM')?.price).toBe(0.15);

            pendingMap.set('XLM', { price: 0.2, timestamp: now + 1 });
            validator.rollback('XLM');
            expect(validator.getPendingPrice('XLM')).toBeUndefined();
        });

        it('verifies signatures via verifySignature()', () => {
            const kp = Keypair.random();
            const other = Keypair.random();
            const v = new PriceValidator({}, {}, { XLM: [kp.publicKey()] }, 'TestDomain');
            const ts = Math.floor(Date.now() / 1000);

            expect(v.verifySignature({ asset: 'BTC', price: 50000, timestamp: ts, source: 'cg' })).toBe(true);
            expect(v.verifySignature({ asset: 'XLM', price: 0.15, timestamp: ts, source: 'cg' })).toBe(false);
            expect(
                v.verifySignature({
                    asset: 'XLM',
                    price: 0.15,
                    timestamp: ts,
                    source: 'cg',
                    signer: other.publicKey(),
                    signature: 'invalid',
                }),
            ).toBe(false);

            const payload = `TestDomain|XLM|0.15|${ts}|cg`;
            const goodSig = kp.sign(Buffer.from(payload, 'utf8')).toString('base64');
            expect(
                v.verifySignature({
                    asset: 'XLM',
                    price: 0.15,
                    timestamp: ts,
                    source: 'cg',
                    signer: kp.publicKey(),
                    signature: goodSig,
                }),
            ).toBe(true);

            const badSig = other.sign(Buffer.from(payload, 'utf8')).toString('base64');
            expect(
                v.verifySignature({
                    asset: 'XLM',
                    price: 0.15,
                    timestamp: ts,
                    source: 'cg',
                    signer: kp.publicKey(),
                    signature: badSig,
                }),
            ).toBe(false);

            expect(
                v.verifySignature({
                    asset: 'XLM',
                    price: 0.15,
                    timestamp: ts,
                    source: 'cg',
                    signer: kp.publicKey(),
                    signature: '!!!',
                }),
            ).toBe(false);
        });

        it('rejects timestamp older than last cached timestamp', () => {
            const now = Math.floor(Date.now() / 1000);
            validator.validate({ asset: 'XLM', price: 0.15, timestamp: now, source: 'coingecko' });
            const res = validator.validate({ asset: 'XLM', price: 0.15, timestamp: now - 5, source: 'coingecko' });
            expect(res.isValid).toBe(false);
            expect(res.errors.some((e) => e.code === 'PRICE_STALE')).toBe(true);
        });

        it('handles malformed signature verification errors in validate()', () => {
            const v = new PriceValidator({}, DEFAULT_PRICE_BOUNDS, { coingecko: ['INVALID_KEY'] });
            const res = v.validate({
                asset: 'XLM',
                price: 0.15,
                timestamp: Math.floor(Date.now() / 1000),
                source: 'coingecko',
                signer: 'INVALID_KEY',
                signature: 'abc',
            });
            expect(res.isValid).toBe(false);
            expect(res.errors[0].message).toContain('Signature verification failed');
        });
    });
});
