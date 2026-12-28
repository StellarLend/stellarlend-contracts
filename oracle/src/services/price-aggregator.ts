/**
 * Price Aggregator Service
 * 
 * Fetches prices from multiple providers and aggregates them
 * using weighted median calculation.
 */

import type {
    RawPriceData,
    PriceData,
    AggregatedPrice,
} from '../types/index.js';
import { BasePriceProvider } from '../providers/base-provider.js';
import { PriceValidator } from './price-validator.js';
import type { PriceCacheLike } from './cache.js';
import { scalePrice, MAD_Z_SCORE_THRESHOLD } from '../config.js';
import { logger } from '../utils/logger.js';
import { NOOP_METRICS, secondsSince, type MetricsRecorder } from '../utils/metrics.js';

/**
 * Aggregator configuration
 */
export interface AggregatorConfig {
    minSources: number;
    useWeightedMedian: boolean;
    /** MAD z-score threshold; prices beyond this are rejected as outliers (0 = disabled). */
    madZScoreThreshold: number;
    /** Max age of a cached price in milliseconds before it is considered stale. */
    maxStalenessMs: number;
    /** Max age of a stale price in milliseconds that may be used if refresh fails. */
    maxFallbackAgeMs: number;
    /** Number of retries for transient provider failures. */
    providerRetries: number;
    /** Base backoff in milliseconds between provider retries. */
    retryBackoffMs: number;
}

/**
 * Default aggregator configuration
 */
const DEFAULT_CONFIG: Required<AggregatorConfig> = {
    minSources: 1,
    useWeightedMedian: true,
    madZScoreThreshold: MAD_Z_SCORE_THRESHOLD,
    maxStalenessMs: 30_000,
    maxFallbackAgeMs: 300_000,
    providerRetries: 2,
    retryBackoffMs: 100,
};

/**
 * Price Aggregator
 */
export class PriceAggregator {
    private providers: BasePriceProvider[];
    private validator: PriceValidator;
    private cache: PriceCacheLike;
    private config: AggregatorConfig;
    private cacheTimestamps: Map<string, number> = new Map();
    private pendingRequests: Map<string, Promise<AggregatedPrice | null>> = new Map();

    constructor(
        providers: BasePriceProvider[],
        validator: PriceValidator,
        cache: PriceCacheLike,
        config: Partial<AggregatorConfig> = {},
        private readonly metrics: MetricsRecorder = NOOP_METRICS,
    ) {
        this.providers = providers
            .filter((p) => p.isEnabled)
            .sort((a, b) => a.priority - b.priority);

        this.validator = validator;
        this.cache = cache;
        const resolvedConfig: Required<AggregatorConfig> = { ...DEFAULT_CONFIG, ...config } as Required<AggregatorConfig>;

        if (!Number.isInteger(resolvedConfig.minSources) || resolvedConfig.minSources < 1) {
            throw new Error('minSources must be a positive integer');
        }
        if (resolvedConfig.maxStalenessMs < 0) {
            throw new Error('maxStalenessMs cannot be negative');
        }
        if (resolvedConfig.maxFallbackAgeMs < 0) {
            throw new Error('maxFallbackAgeMs cannot be negative');
        }
        if (!Number.isInteger(resolvedConfig.providerRetries) || resolvedConfig.providerRetries < 0) {
            throw new Error('providerRetries must be a non-negative integer');
        }

        this.config = resolvedConfig;

        logger.info('Price aggregator initialized', {
            enabledProviders: this.providers.map((p) => p.name),
            minSources: this.config.minSources,
        });
    }

    /**
     * Fetch and aggregate price for a single asset
     */
    async getPrice(asset: string): Promise<AggregatedPrice | null> {
        const upperAsset = asset.toUpperCase();
        const now = Date.now();
        const cachedPrice = this.cache.getPrice(upperAsset);
        const cachedAt = this.cacheTimestamps.get(upperAsset);

        if (cachedPrice !== undefined && cachedAt !== undefined) {
            const ageMs = now - cachedAt;
            if (ageMs >= 0 && ageMs < this.config.maxStalenessMs) {
                logger.debug(`Using fresh cached price for ${upperAsset}`, { ageMs });
                return this.formatCachedPrice(upperAsset, cachedPrice, cachedAt);
            }
        }

        const pending = this.pendingRequests.get(upperAsset);
        if (pending) {
            logger.debug(`Reusing in-flight price request for ${upperAsset}`);
            return await pending;
        }

        const request = this.refreshPrice(upperAsset, cachedPrice, cachedAt);
        this.pendingRequests.set(upperAsset, request);

        try {
            return await request;
        } catch (error) {
            logger.error(`Unexpected failure refreshing price for ${upperAsset}`, { error });
            return null;
        } finally {
            if (this.pendingRequests.get(upperAsset) === request) {
                this.pendingRequests.delete(upperAsset);
            }
        }
    }

    /**
     * Refresh a price and update the cache atomically from this aggregator's
     * perspective. A failed refresh falls back to a stale cached value only
     * when that value is known and still within the fallback age window.
     */
    private async refreshPrice(
        asset: string,
        cachedPrice: bigint | undefined,
        cachedAt: number | undefined,
    ): Promise<AggregatedPrice | null> {
        const validPrices = await this.fetchWithFallback(asset);

        if (validPrices.length >= this.config.minSources) {
            const aggregated = this.aggregate(asset, validPrices);
            this.cache.setPrice(asset, aggregated.price);
            this.cacheTimestamps.set(asset, Date.now());
            return aggregated;
        }

        if (cachedPrice !== undefined && cachedAt !== undefined) {
            const ageMs = Date.now() - cachedAt;
            if (ageMs >= 0 && ageMs < this.config.maxFallbackAgeMs) {
                logger.warn(`Returning stale cached price for ${asset} after refresh failure`, {
                    ageMs,
                    validSources: validPrices.length,
                });
                const confidence = Math.max(
                    0,
                    Math.round(100 * (1 - ageMs / this.config.maxFallbackAgeMs)),
                );
                return this.formatCachedPrice(asset, cachedPrice, cachedAt, confidence);
            }
        }

        logger.error(`No usable price for ${asset}`, {
            got: validPrices.length,
            required: this.config.minSources,
        });
        return null;
    }

    /**
     * Format a cached price as an AggregatedPrice.
     */
    private formatCachedPrice(
        asset: string,
        price: bigint,
        timestamp: number,
        confidence = 100,
    ): AggregatedPrice {
        return {
            asset,
            price,
            sources: [],
            timestamp: Math.floor(timestamp / 1000),
            confidence,
        };
    }

    /**
     * Fetch prices for multiple assets
     */
    async getPrices(assets: string[]): Promise<Map<string, AggregatedPrice>> {
        const results = new Map<string, AggregatedPrice>();

        if (!Array.isArray(assets) || assets.length === 0) {
            return results;
        }

        const uniqueAssets = Array.from(
            new Set(
                assets
                    .filter((asset): asset is string => typeof asset === 'string')
                    .map((asset) => asset.trim().toUpperCase())
                    .filter((asset) => asset.length > 0),
            ),
        );

        const promises = uniqueAssets.map(async (asset) => {
            const price = await this.getPrice(asset);
            if (price) {
                results.set(asset, price);
            }
        });

        await Promise.allSettled(promises);

        return results;
    }

    /**
     * Fetch price from providers with fallback logic
     */
    private async fetchWithFallback(asset: string): Promise<PriceData[]> {
        const validPrices: PriceData[] = [];
        const errors: Map<string, Error> = new Map();

        for (const provider of this.providers) {
            if (provider.isCooledDown) {
                logger.warn(`Skipping provider ${provider.name} due to active cooldown`);
                this.metrics.recordProviderRequest(provider.name, 'skipped');
                continue;
            }

            const maxAttempts = this.config.providerRetries + 1;
            for (let attempt = 1; attempt <= maxAttempts; attempt++) {
                try {
                    const startedAt = performance.now();
                    let rawPrice: RawPriceData;
                    try {
                        rawPrice = await provider.fetchPrice(asset);
                    } catch (error) {
                        this.metrics.recordProviderRequest(provider.name, 'error', secondsSince(startedAt));
                        throw error;
                    }
                    this.metrics.recordProviderRequest(provider.name, 'success', secondsSince(startedAt));
                    const validation = this.validator.validate(rawPrice);

                    if (validation.isValid && validation.price && validation.price.price > 0n) {
                        validPrices.push(validation.price);
                        logger.debug(`Got valid price from ${provider.name} for ${asset}`, {
                            price: validation.price.price.toString(),
                        });
                        break;
                    }

                    logger.warn(`Invalid price from ${provider.name} for ${asset}`, {
                        errors: validation.errors,
                    });
                    break;
                } catch (error) {
                    if (attempt < maxAttempts) {
                        const backoffMs = this.config.retryBackoffMs * attempt;
                        logger.warn(
                            `Provider ${provider.name} failed for ${asset}; retrying in ${backoffMs}ms`,
                            { attempt, error },
                        );
                        await new Promise((resolve) => setTimeout(resolve, backoffMs));
                        continue;
                    }

                    errors.set(provider.name, error instanceof Error ? error : new Error(String(error)));
                    logger.warn(`Provider ${provider.name} failed for ${asset}`, { error, attempt });
                }
            }
        }

        if (validPrices.length === 0 && errors.size > 0) {
            logger.error(`All providers failed for ${asset}`, {
                providers: Array.from(errors.keys()),
            });
        }

        return validPrices;
    }

    /**
     * Aggregate prices from multiple sources
     */
    private aggregate(asset: string, prices: PriceData[]): AggregatedPrice {
        const now = Math.floor(Date.now() / 1000);

        if (prices.length === 1) {
            return {
                asset,
                price: prices[0].price,
                sources: prices,
                timestamp: now,
                confidence: prices[0].confidence,
            };
        }

        const filtered =
            this.config.madZScoreThreshold > 0
                ? filterOutliersByMAD(prices, this.config.madZScoreThreshold)
                : prices;
        const activePrices = filtered.length >= this.config.minSources ? filtered : prices;

        if (filtered.length < prices.length) {
            logger.warn(`MAD filter removed ${prices.length - filtered.length} outlier(s) for ${asset}`, {
                removed: prices
                    .filter((p) => !filtered.includes(p))
                    .map((p) => ({ source: p.source, price: p.price.toString() })),
            });
            // Outliers are kept when dropping them would leave too few sources.
            if (activePrices === filtered) {
                for (let i = filtered.length; i < prices.length; i++) {
                    this.metrics.recordPriceRejected(asset, ['mad_outlier']);
                }
            }
        }

        const aggregatedPrice = this.config.useWeightedMedian
            ? this.weightedMedian(activePrices)
            : this.simpleMedian(activePrices);

        const totalWeight = activePrices.reduce(
            (sum, p) => sum + this.getSourceWeight(p),
            0,
        );
        const weightedConfidence =
            totalWeight > 0 && Number.isFinite(totalWeight)
                ? activePrices.reduce(
                      (sum, p) => sum + p.confidence * this.getSourceWeight(p),
                      0,
                  ) / totalWeight
                : activePrices.reduce((sum, p) => sum + p.confidence, 0) / activePrices.length;

        return {
            asset,
            price: aggregatedPrice,
            sources: activePrices,
            timestamp: now,
            confidence: Math.round(weightedConfidence),
        };
    }

    /**
     * Calculate weighted median of prices.
     *
     * Weight selection (in priority order):
     *  1. `price.volume24h` – 24-hour quote volume supplied by the provider (e.g. Binance).
     *     A higher volume means the pair is more liquid and its price is more reliable.
     *  2. Static `provider.weight` – configured priority fraction used when no volume is available.
     *
     * Using volume as the weight means thin/illiquid pairs automatically carry less influence
     * during aggregation without any manual tuning.
     */
    private weightedMedian(prices: PriceData[]): bigint {
        const sorted = [...prices].sort((a, b) =>
            a.price < b.price ? -1 : a.price > b.price ? 1 : 0
        );

        // Derive a numeric weight for each price point.
        const weights = sorted.map((p) => this.getSourceWeight(p));

        const totalWeight = weights.reduce((a, b) => a + b, 0);
        const halfWeight = totalWeight / 2;

        let cumWeight = 0;
        for (let i = 0; i < sorted.length; i++) {
            cumWeight += weights[i];
            if (cumWeight >= halfWeight) {
                return sorted[i].price;
            }
        }

        return sorted[sorted.length - 1].price;
    }

    /**
     * Calculate simple median of prices
     */
    private simpleMedian(prices: PriceData[]): bigint {
        const sorted = [...prices].sort((a, b) =>
            a.price < b.price ? -1 : a.price > b.price ? 1 : 0
        );

        const mid = Math.floor(sorted.length / 2);

        if (sorted.length % 2 === 0) {
            const avg = (sorted[mid - 1].price + sorted[mid].price) / 2n;
            return avg;
        }

        return sorted[mid].price;
    }

    /**
     * Determine the numeric weight for a price point.
     *
     * Uses `volume24h` when available; otherwise falls back to the provider's
     * configured static weight. This keeps confidence weighting consistent with
     * weighted-median price selection.
     */
    private getSourceWeight(price: PriceData): number {
        if (price.volume24h !== undefined && price.volume24h > 0n) {
            // Convert bigint volume to a Number for weight arithmetic.
            // Precision loss is acceptable here: we only need relative ordering.
            return Number(price.volume24h);
        }
        const provider = this.providers.find((pr) => pr.name === price.source);
        return provider?.weight ?? 0.1;
    }

    /**
     * Get list of enabled providers
     */
    getProviders(): string[] {
        return this.providers.map((p) => p.name);
    }

    /**
     * Get aggregator statistics
     */
    getStats() {
        return {
            enabledProviders: this.providers.length,
            cacheStats: this.cache.getStats(),
        };
    }
}

/**
 * Create a price aggregator
 */
export function createAggregator(
    providers: BasePriceProvider[],
    validator: PriceValidator,
    cache: PriceCacheLike,
    config?: Partial<AggregatorConfig>,
    metrics?: MetricsRecorder,
): PriceAggregator {
    return new PriceAggregator(providers, validator, cache, config, metrics);
}

/**
 * Filter outlier prices using the Median Absolute Deviation (MAD) method.
 *
 * For each price p_i, compute a modified z-score:
 *   z_i = |p_i - median| / (1.4826 * MAD)
 * where MAD = median(|p_i - median|).
 * The constant 1.4826 makes MAD a consistent estimator of σ for Gaussian data.
 *
 * Any price with z_i > zMax is rejected as an outlier.
 *
 * Special cases:
 * - <= 2 prices: return all (not enough data to reject reliably).
 * - MAD == 0 (all prices identical, or a single unique value): return all.
 * - zMax <= 0: filter disabled, return all.
 *
 * @param prices  Validated price data points.
 * @param zMax    Maximum modified z-score to accept (e.g. 3.5). 0 disables filtering.
 * @returns       Prices with outliers removed.
 */
export function filterOutliersByMAD(prices: PriceData[], zMax: number): PriceData[] {
    if (zMax <= 0 || prices.length <= 2) return prices;

    const sorted = [...prices].map((p) => p.price).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

    const med = bigintMedian(sorted);
    const deviations = sorted.map((p) => (p > med ? p - med : med - p));
    const mad = bigintMedian([...deviations].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)));

    // When MAD is 0 all prices are identical (or only one unique value); nothing to reject.
    if (mad === 0n) return prices;

    // Scale factor: 1.4826 represented as 14826 / 10000 to stay in integer arithmetic.
    // threshold = zMax * 1.4826 * MAD  =>  price is outlier if |p - med| * 10000 > zMax * 14826 * MAD
    const zMaxScaled = BigInt(Math.round(zMax * 14826));

    return prices.filter((p) => {
        const dev = p.price > med ? p.price - med : med - p.price;
        return dev * 10000n <= zMaxScaled * mad;
    });
}

/** Return the median of a sorted array of bigints. */
function bigintMedian(sorted: bigint[]): bigint {
    const mid = Math.floor(sorted.length / 2);
    if (sorted.length % 2 === 1) return sorted[mid];
    return (sorted[mid - 1] + sorted[mid]) / 2n;
}
