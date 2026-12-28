/**
 * Prometheus metrics for the oracle service.
 *
 * A small dependency-free registry (counters, gauges, histograms) with text
 * exposition, plus `OracleMetrics`, the recorder injected into the services.
 *
 * Invariants:
 *   - Label values are bounded: assets and providers come from configuration,
 *     outcomes and reasons from fixed enums. Anything else becomes "other".
 *   - Recording never throws, so instrumentation cannot alter price handling.
 */

/** Label value used for anything outside the configured or enumerated set. */
export const OTHER_LABEL = 'other';

export const METRICS_CONTENT_TYPE = 'text/plain; version=0.0.4; charset=utf-8';

/** `skipped` means the provider was not called because it is in cooldown. */
export const PROVIDER_OUTCOMES = ['success', 'error', 'skipped'] as const;
export type ProviderOutcome = (typeof PROVIDER_OUTCOMES)[number];

/**
 * Terminal outcome of a price submission, after retries.
 *   - confirmed: the price is on-chain
 *   - unchanged: deduplicated, nothing was sent
 *   - timeout:   confirmation polling or the submission deadline expired
 *   - rejected:  refused as invalid or stale, not retryable
 *   - failed:    any other error once retries were exhausted
 */
export const SUBMISSION_OUTCOMES = [
    'confirmed',
    'unchanged',
    'timeout',
    'rejected',
    'failed',
] as const;
export type SubmissionOutcome = (typeof SUBMISSION_OUTCOMES)[number];

/** Lower-cased validator error codes, plus the aggregator's outlier filter. */
export const REJECTION_REASONS = [
    'price_zero',
    'price_stale',
    'price_deviation_too_high',
    'price_below_min',
    'price_above_max',
    'source_unavailable',
    'mad_outlier',
    OTHER_LABEL,
] as const;
export type RejectionReason = (typeof REJECTION_REASONS)[number];

const PROVIDER_LATENCY_BUCKETS = [0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30];
const SUBMISSION_LATENCY_BUCKETS = [0.5, 1, 2.5, 5, 10, 20, 30, 60, 120];

type LabelValues = readonly string[];

function escapeHelp(value: string): string {
    return value.replace(/\\/g, '\\\\').replace(/\n/g, '\\n');
}

function escapeLabelValue(value: string): string {
    return escapeHelp(value).replace(/"/g, '\\"');
}

function formatSample(
    name: string,
    labelNames: readonly string[],
    labelValues: LabelValues,
    value: number,
): string {
    const labels = labelNames
        .map((label, i) => `${label}="${escapeLabelValue(labelValues[i])}"`)
        .join(',');
    return `${name}${labels ? `{${labels}}` : ''} ${value}`;
}

abstract class Metric<T> {
    protected readonly series = new Map<string, { labels: LabelValues; value: T }>();

    constructor(
        readonly name: string,
        readonly help: string,
        readonly type: 'counter' | 'gauge' | 'histogram',
        readonly labelNames: readonly string[],
    ) {}

    protected abstract initial(): T;
    protected abstract samples(labels: LabelValues, value: T): string[];

    /** Get or create a series; creating it up front exposes it at zero. */
    touch(...labels: string[]): { labels: LabelValues; value: T } {
        const key = JSON.stringify(labels);
        let entry = this.series.get(key);
        if (!entry) {
            entry = { labels, value: this.initial() };
            this.series.set(key, entry);
        }
        return entry;
    }

    expose(): string[] {
        return [
            `# HELP ${this.name} ${escapeHelp(this.help)}`,
            `# TYPE ${this.name} ${this.type}`,
            ...Array.from(this.series.values()).flatMap(({ labels, value }) =>
                this.samples(labels, value),
            ),
        ];
    }
}

export class Counter extends Metric<number> {
    constructor(name: string, help: string, labelNames: readonly string[] = []) {
        super(name, help, 'counter', labelNames);
    }

    inc(...labels: string[]): void {
        this.touch(...labels).value += 1;
    }

    protected initial(): number {
        return 0;
    }

    protected samples(labels: LabelValues, value: number): string[] {
        return [formatSample(this.name, this.labelNames, labels, value)];
    }
}

export class Gauge extends Metric<number> {
    constructor(name: string, help: string, labelNames: readonly string[] = []) {
        super(name, help, 'gauge', labelNames);
    }

    set(value: number, ...labels: string[]): void {
        this.touch(...labels).value = value;
    }

    protected initial(): number {
        return 0;
    }

    protected samples(labels: LabelValues, value: number): string[] {
        return [formatSample(this.name, this.labelNames, labels, value)];
    }
}

interface HistogramValue {
    /** Observations per bucket (not cumulative). */
    counts: number[];
    sum: number;
    count: number;
}

export class Histogram extends Metric<HistogramValue> {
    constructor(
        name: string,
        help: string,
        private readonly buckets: readonly number[],
        labelNames: readonly string[] = [],
    ) {
        super(name, help, 'histogram', labelNames);
    }

    observe(value: number, ...labels: string[]): void {
        if (!Number.isFinite(value)) return;
        const state = this.touch(...labels).value;
        const bucket = this.buckets.findIndex((limit) => value <= limit);
        if (bucket !== -1) state.counts[bucket] += 1;
        state.sum += value;
        state.count += 1;
    }

    protected initial(): HistogramValue {
        return { counts: this.buckets.map(() => 0), sum: 0, count: 0 };
    }

    protected samples(labels: LabelValues, value: HistogramValue): string[] {
        const bucketLabels = [...this.labelNames, 'le'];
        let cumulative = 0;
        const lines = this.buckets.map((limit, i) => {
            cumulative += value.counts[i];
            return formatSample(
                `${this.name}_bucket`,
                bucketLabels,
                [...labels, String(limit)],
                cumulative,
            );
        });
        return [
            ...lines,
            formatSample(`${this.name}_bucket`, bucketLabels, [...labels, '+Inf'], value.count),
            formatSample(`${this.name}_sum`, this.labelNames, labels, value.sum),
            formatSample(`${this.name}_count`, this.labelNames, labels, value.count),
        ];
    }
}

export class MetricsRegistry {
    private readonly metrics = new Map<string, Metric<unknown>>();

    register<M extends Metric<unknown>>(metric: M): M {
        if (this.metrics.has(metric.name)) {
            throw new Error(`Metric ${metric.name} is already registered`);
        }
        this.metrics.set(metric.name, metric);
        return metric;
    }

    /** Render every metric in the Prometheus text exposition format. */
    expose(): string {
        return `${Array.from(this.metrics.values())
            .flatMap((metric) => metric.expose())
            .join('\n')}\n`;
    }
}

/** Recording interface injected into the services. */
export interface MetricsRecorder {
    /** `latencySeconds` is omitted when no request was made. */
    recordProviderRequest(
        provider: string,
        outcome: ProviderOutcome,
        latencySeconds?: number,
    ): void;
    /** Counts each distinct reason once per rejected price. */
    recordPriceRejected(asset: string, reasons: readonly string[]): void;
    /** A `confirmed` outcome also updates the asset's last-success timestamp. */
    recordSubmission(asset: string, outcome: SubmissionOutcome): void;
    observeSubmissionLatency(latencySeconds: number): void;
}

export const NOOP_METRICS: MetricsRecorder = {
    recordProviderRequest: () => undefined,
    recordPriceRejected: () => undefined,
    recordSubmission: () => undefined,
    observeSubmissionLatency: () => undefined,
};

/** Seconds elapsed since a `performance.now()` reading. */
export function secondsSince(startedAt: number): number {
    return Math.max(0, performance.now() - startedAt) / 1000;
}

function boundedLabel(allowed: ReadonlySet<string>, value: string): string {
    return allowed.has(value) ? value : OTHER_LABEL;
}

export interface OracleMetricsOptions {
    /** Configured asset symbols. */
    assets: readonly string[];
    /** Configured provider names. */
    providers: readonly string[];
}

export class OracleMetrics implements MetricsRecorder {
    private readonly registry = new MetricsRegistry();
    private readonly assets: ReadonlySet<string>;
    private readonly providers: ReadonlySet<string>;
    private readonly reasons: ReadonlySet<string> = new Set(REJECTION_REASONS);

    private readonly providerRequests = this.registry.register(
        new Counter(
            'oracle_provider_requests_total',
            'Price requests per provider, counting each retry; skipped means in cooldown.',
            ['provider', 'outcome'],
        ),
    );
    private readonly providerLatency = this.registry.register(
        new Histogram(
            'oracle_provider_latency_seconds',
            'Duration of each provider price request.',
            PROVIDER_LATENCY_BUCKETS,
            ['provider'],
        ),
    );
    private readonly priceRejected = this.registry.register(
        new Counter(
            'oracle_price_rejected_total',
            'Prices rejected by validation or outlier filtering, per reason.',
            ['asset', 'reason'],
        ),
    );
    private readonly submissions = this.registry.register(
        new Counter(
            'oracle_submissions_total',
            'Price submissions by terminal outcome, after retries.',
            ['asset', 'outcome'],
        ),
    );
    private readonly submissionLatency = this.registry.register(
        new Histogram(
            'oracle_submission_latency_seconds',
            'Duration of each on-chain submission attempt, including confirmation polling.',
            SUBMISSION_LATENCY_BUCKETS,
        ),
    );
    private readonly lastSuccess = this.registry.register(
        new Gauge(
            'oracle_last_success_timestamp',
            'Unix time in seconds of the last confirmed submission; absent until the first.',
            ['asset'],
        ),
    );

    constructor(options: OracleMetricsOptions) {
        this.assets = new Set(options.assets.map((asset) => asset.trim().toUpperCase()));
        this.providers = new Set(options.providers.map((name) => name.trim().toLowerCase()));

        // Expose known series at zero so increase() sees the first event.
        for (const provider of this.providers) {
            for (const outcome of PROVIDER_OUTCOMES) this.providerRequests.touch(provider, outcome);
            this.providerLatency.touch(provider);
        }
        for (const asset of this.assets) {
            for (const reason of REJECTION_REASONS) this.priceRejected.touch(asset, reason);
            for (const outcome of SUBMISSION_OUTCOMES) this.submissions.touch(asset, outcome);
        }
        this.submissionLatency.touch();
    }

    recordProviderRequest(
        provider: string,
        outcome: ProviderOutcome,
        latencySeconds?: number,
    ): void {
        const label = boundedLabel(this.providers, String(provider).toLowerCase());
        this.providerRequests.inc(label, outcome);
        if (latencySeconds !== undefined) this.providerLatency.observe(latencySeconds, label);
    }

    recordPriceRejected(asset: string, reasons: readonly string[]): void {
        const label = this.assetLabel(asset);
        const bounded = new Set(
            reasons.map((reason) => boundedLabel(this.reasons, String(reason).toLowerCase())),
        );
        for (const reason of bounded) this.priceRejected.inc(label, reason);
    }

    recordSubmission(asset: string, outcome: SubmissionOutcome): void {
        const label = this.assetLabel(asset);
        this.submissions.inc(label, outcome);
        if (outcome === 'confirmed') this.lastSuccess.set(Date.now() / 1000, label);
    }

    observeSubmissionLatency(latencySeconds: number): void {
        this.submissionLatency.observe(latencySeconds);
    }

    /** Render all metrics in the Prometheus text exposition format. */
    expose(): string {
        return this.registry.expose();
    }

    private assetLabel(asset: string): string {
        return boundedLabel(this.assets, String(asset).toUpperCase());
    }
}
