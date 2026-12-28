/**
 * Contract Updater Service
 *
 * Submits price updates through an adapter (defaulting to SorobanAdapter when
 * constructed via createContractUpdater with RPC config).
 * Public updatePrice/updatePrices methods return results instead of throwing;
 * submitPriceUpdate remains the lower-level adapter-based method that throws on failure.
 */

import { createHash } from 'node:crypto';
import type {
  AggregatedPrice,
  ContractUpdateResult,
  ContractUpdaterOptions,
} from '../types/index.js';
import {
  DEFAULT_TX_POLL_TIMEOUT_MS,
  SorobanAdapter,
  SorobanAdapterError,
  type SorobanAdapterConfig,
  type SorobanRpcServerLike,
} from './soroban-adapter.js';
import {
  NOOP_METRICS,
  type MetricsRecorder,
  type SubmissionOutcome,
} from '../utils/metrics.js';

export {
  DEFAULT_TX_POLL_TIMEOUT_MS,
  SorobanAdapter,
  SorobanAdapterError,
  type SorobanAdapterConfig,
  type SorobanRpcServerLike,
};

export const MAX_RETRIES = 3;
export const BASE_MS = 250;
export const CAP_MS = 8000;
export const TIMEOUT_MS = 120000;
export const STALE_MS = 300000;
export const FUTURE_SKEW_MS = 5000;
export const MAX_ASSET_SYMBOL_BYTES = 12;

const TERMINAL_STATUSES = ['FAILED', 'REJECTED', 'CANCELLED'] as const;
const NON_RETRYABLE_CODES = ['PRICE_STALE', 'INVALID_ASSET', 'SOURCE_UNAVAILABLE'] as const;

export type SubmissionStatus = 'PENDING' | 'CONFIRMED' | 'FAILED' | 'REJECTED' | 'CANCELLED';

export interface UpdateRequest {
  asset: string;
  price: number | bigint;
  source: string;
  observedAt: number;
  idempotencyKey?: string;
}

export interface NormalizedRequest extends UpdateRequest {
  idempotencyKey?: string;
}

export interface UpdateSubmission extends UpdateRequest {
  id: string;
  idempotencyKey: string;
  createdAt: number;
  status: SubmissionStatus;
  attempts: number;
  error?: string;
  expiresAt: number;
  lastAttemptAt?: number;
  txHash?: string;
}

export interface LatestUpdate {
  price: number | bigint;
  timestamp: number;
  txHash?: string;
}

export interface ContractUpdaterAdapter {
  submit(submission: UpdateSubmission): Promise<{ txHash: string }>;
  getLatestUpdate(asset: string): Promise<LatestUpdate | null>;
}

export interface ContractUpdaterConfig extends ContractUpdaterOptions {
  txPollTimeoutMs?: number;
  pollIntervalMs?: number;
  assetAddresses?: Record<string, string>;
  server?: SorobanRpcServerLike;
  metrics?: MetricsRecorder;
}

export function calculateJitterDelay(
  attempt: number,
  base = BASE_MS,
  cap = CAP_MS,
  rng: () => number = Math.random,
): number {
  if (!Number.isFinite(attempt)) return 0;
  const safeAttempt = attempt >= 0 ? Math.floor(attempt) : 0;
  const capped = Math.min(cap, base * Math.pow(2, safeAttempt));
  return Math.floor(rng() * capped);
}

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

function isRetryable(error: unknown): boolean {
  if (!error || typeof error !== 'object' || !('code' in error)) return true;
  const code = (error as { code?: unknown }).code;
  return (
    typeof code !== 'string' ||
    !NON_RETRYABLE_CODES.includes(code as (typeof NON_RETRYABLE_CODES)[number])
  );
}

function failureOutcome(error: unknown, expiresAt: number): SubmissionOutcome {
  if (!isRetryable(error)) return 'rejected';
  const code = (error as { code?: unknown } | null | undefined)?.code;
  return code === 'TX_POLL_TIMEOUT' || Date.now() >= expiresAt
    ? 'timeout'
    : 'failed';
}

export function idFor(request: UpdateRequest): string {
  return createHash('sha256')
    .update(
      `${request.asset}:${request.price}:${request.source}:${request.observedAt}`,
    )
    .digest('hex');
}

function validateInput(input: UpdateRequest): void {
  if (!input || typeof input !== 'object') throw new Error('invalid input');
  const { asset, price, source } = input;
  if (typeof asset !== 'string' || asset.length === 0) {
    throw new Error('INVALID_ASSET');
  }
  if (typeof source !== 'string' || source.length === 0) {
    throw new Error('INVALID_SOURCE');
  }
  if (
    (typeof price !== 'number' && typeof price !== 'bigint') ||
    (typeof price === 'number' && !Number.isFinite(price)) ||
    price <= 0
  ) {
    const error = new Error('INVALID_PRICE');
    Object.assign(error, { code: 'INVALID_ASSET' });
    throw error;
  }
}

function normalizeRequest(input: UpdateRequest): NormalizedRequest {
  const { observedAt } = input;
  if (typeof observedAt !== 'number' || !Number.isFinite(observedAt)) {
    throw new Error('INVALID_OBSERVED_AT');
  }
  return {
    asset: input.asset,
    price: input.price,
    source: input.source,
    observedAt,
    ...(typeof input.idempotencyKey === 'string'
      ? { idempotencyKey: input.idempotencyKey }
      : {}),
  };
}

export interface RetryOptions {
  maxRetries?: number;
  retryDelayMs?: number;
  retryCapMs?: number;
}

function resolveRetryOptions(options: RetryOptions = {}): {
  maxRetries: number;
  retryDelayMs: number;
  retryCapMs: number;
} {
  const maxRetries = options.maxRetries ?? MAX_RETRIES;
  const retryDelayMs = options.retryDelayMs ?? BASE_MS;
  const retryCapMs = options.retryCapMs ?? CAP_MS;

  if (!Number.isInteger(maxRetries) || maxRetries < 0 || maxRetries > 10) {
    throw new Error('maxRetries must be an integer between 0 and 10');
  }
  if (!Number.isInteger(retryDelayMs) || retryDelayMs < 1) {
    throw new Error('retryDelayMs must be an integer >= 1');
  }
  if (!Number.isInteger(retryCapMs) || retryCapMs < retryDelayMs) {
    throw new Error('retryCapMs must be an integer >= retryDelayMs');
  }
  return { maxRetries, retryDelayMs, retryCapMs };
}

export class ContractUpdater {
  readonly adapter: ContractUpdaterAdapter;
  readonly subs = new Map<string, UpdateSubmission>();
  readonly latest = new Map<string, UpdateSubmission>();
  readonly chains = new Map<string, Promise<void>>();
  readonly maxRetries: number;
  readonly retryDelayMs: number;
  readonly retryCapMs: number;
  private readonly metrics: MetricsRecorder;

  constructor(
    adapter?: ContractUpdaterAdapter,
    options: RetryOptions & { metrics?: MetricsRecorder } = {},
  ) {
    this.metrics = options.metrics ?? NOOP_METRICS;
    const retry = resolveRetryOptions(options);
    this.maxRetries = retry.maxRetries;
    this.retryDelayMs = retry.retryDelayMs;
    this.retryCapMs = retry.retryCapMs;
    this.adapter = adapter ?? {
      submit: async () => {
        throw new Error('no adapter');
      },
      getLatestUpdate: async () => null,
    };
  }

  async updatePrice(price: AggregatedPrice): Promise<ContractUpdateResult> {
    const result: ContractUpdateResult = {
      success: false,
      asset: typeof price?.asset === 'string' ? price.asset : '',
      price: typeof price?.price === 'bigint' ? price.price : 0n,
      timestamp:
        typeof price?.timestamp === 'number' && Number.isFinite(price.timestamp)
          ? price.timestamp
          : 0,
    };

    try {
      if (!price || typeof price !== 'object') {
        throw new Error('invalid price update');
      }

      const source = Array.isArray(price.sources)
        ? price.sources
            .map((item) => item.source)
            .filter((item) => typeof item === 'string' && item.length > 0)
            .join(',') || 'aggregated'
        : 'aggregated';
      const submission = await this.submitPriceUpdate({
        asset: price.asset,
        price: price.price,
        source,
        observedAt: price.timestamp * 1000,
      });

      result.success = submission.status === 'CONFIRMED';
      result.transactionHash = submission.txHash;
      result.idempotencyKey = submission.idempotencyKey;
      if (!result.success) {
        result.error = submission.error ?? 'Price update was not confirmed';
      }
    } catch (error) {
      result.error = error instanceof Error ? error.message : String(error);
    }

    return result;
  }

  async updatePrices(
    prices: AggregatedPrice[],
  ): Promise<ContractUpdateResult[]> {
    const results: ContractUpdateResult[] = [];
    for (const price of prices) {
      results.push(await this.updatePrice(price));
    }
    return results;
  }

  async submitPriceUpdate(input: UpdateRequest): Promise<UpdateSubmission> {
    let request: NormalizedRequest;
    try {
      validateInput(input);
      request = normalizeRequest(input);
      const now = Date.now();
      if (request.observedAt > now + FUTURE_SKEW_MS) {
        throw new Error('PRICE_STALE: observedAt is in the future (stale)');
      }
      if (request.observedAt < now - STALE_MS) {
        throw new Error('PRICE_STALE: observedAt is too old (stale)');
      }
    } catch (error) {
      this.metrics.recordSubmission(input?.asset, 'rejected');
      throw error;
    }
    return this.enqueue(request.asset, () => this.process(request));
  }

  enqueue(
    asset: string,
    task: () => Promise<UpdateSubmission>,
  ): Promise<UpdateSubmission> {
    const previous = this.chains.get(asset) ?? Promise.resolve();
    const next = previous.then(task, task);
    this.chains.set(
      asset,
      next.then(
        () => undefined,
        () => undefined,
      ),
    );
    return next;
  }

  async process(request: NormalizedRequest): Promise<UpdateSubmission> {
    const id = request.idempotencyKey || idFor(request);
    const existing = this.subs.get(id);
    if (
      existing &&
      !TERMINAL_STATUSES.includes(
        existing.status as (typeof TERMINAL_STATUSES)[number],
      )
    ) {
      this.metrics.recordSubmission(request.asset, 'unchanged');
      return existing;
    }

    const last = this.latest.get(request.asset);
    if (
      last &&
      last.status === 'CONFIRMED' &&
      last.price === request.price
    ) {
      this.metrics.recordSubmission(request.asset, 'unchanged');
      return last;
    }

    const submission: UpdateSubmission = {
      ...request,
      id,
      idempotencyKey: id,
      createdAt: Date.now(),
      status: 'PENDING',
      attempts: existing?.status === 'FAILED' ? existing.attempts : 0,
      error: existing?.error,
      expiresAt: Date.now() + TIMEOUT_MS,
    };
    this.subs.set(id, submission);

    try {
      await this.execute(submission);
      this.latest.set(request.asset, submission);
      this.metrics.recordSubmission(request.asset, 'confirmed');
      return submission;
    } catch (error) {
      const current = this.latest.get(request.asset);
      if (current === submission) this.latest.delete(request.asset);
      throw error;
    }
  }

  async execute(submission: UpdateSubmission): Promise<UpdateSubmission> {
    while (
      submission.attempts <= this.maxRetries &&
      Date.now() < submission.expiresAt
    ) {
      submission.attempts++;
      submission.lastAttemptAt = Date.now();
      try {
        const latest = await this.adapter.getLatestUpdate(submission.asset);
        if (
          latest &&
          latest.price === submission.price &&
          latest.timestamp >= submission.observedAt
        ) {
          submission.status = 'CONFIRMED';
          submission.txHash = latest.txHash;
          return submission;
        }

        const response = await this.adapter.submit(submission);
        if (!response || typeof response.txHash !== 'string') {
          const error = new Error('INVALID_ADAPTER_RESPONSE');
          Object.assign(error, { code: 'INVALID_ASSET' });
          throw error;
        }
        submission.status = 'CONFIRMED';
        submission.txHash = response.txHash;
        return submission;
      } catch (error) {
        submission.error =
          error instanceof Error ? error.message : String(error);
        const retry = isRetryable(error);
        if (
          !retry ||
          submission.attempts > this.maxRetries ||
          Date.now() >= submission.expiresAt
        ) {
          submission.status = retry ? 'FAILED' : 'REJECTED';
          this.metrics.recordSubmission(
            submission.asset,
            failureOutcome(error, submission.expiresAt),
          );
          throw new Error(submission.error);
        }
        await sleep(
          calculateJitterDelay(
            submission.attempts - 1,
            this.retryDelayMs,
            this.retryCapMs,
          ),
        );
      }
    }

    submission.status = 'FAILED';
    this.metrics.recordSubmission(
      submission.asset,
      Date.now() >= submission.expiresAt ? 'timeout' : 'failed',
    );
    throw new Error(submission.error ?? 'timeout');
  }
}

export function createContractUpdater(
  optionsOrAdapter?: ContractUpdaterConfig | ContractUpdaterAdapter,
): ContractUpdater {
  if (!optionsOrAdapter || typeof optionsOrAdapter !== 'object') {
    return new ContractUpdater();
  }
  if ('submit' in optionsOrAdapter || 'getLatestUpdate' in optionsOrAdapter) {
    return new ContractUpdater(optionsOrAdapter as ContractUpdaterAdapter);
  }
  const retryOptions = resolveRetryOptions(optionsOrAdapter as RetryOptions);
  const adapter = new SorobanAdapter(optionsOrAdapter as SorobanAdapterConfig);
  return new ContractUpdater(adapter, {
    ...retryOptions,
    metrics: (optionsOrAdapter as ContractUpdaterConfig).metrics,
  });
}
