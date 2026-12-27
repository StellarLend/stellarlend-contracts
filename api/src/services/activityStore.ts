/**
 * ActivityStore — interface and in-memory implementation.
 *
 * The store accepts batches of lending events pushed by an external indexer and
 * exposes paginated reads that the controller merges with live RPC data.
 *
 * Key invariants:
 * - Events are keyed by `id` for idempotent ingestion (replaying a batch is a
 *   no-op).
 * - Batches are all-or-nothing: a single invalid event rejects the whole batch
 *   and nothing is stored.
 * - Ordering by (ledgerSequence, eventIndex) is preserved so cursor-based
 *   pagination remains stable across store and RPC sources.
 * - Capacity is bounded: when `maxSize` is reached, the oldest ledger's events
 *   are evicted to stay within the limit.
 */

import { z } from 'zod';

// ---------------------------------------------------------------------------
// Zod schema
// ---------------------------------------------------------------------------

/** Maximum events accepted in a single POST batch. */
export const HOOK_MAX_BATCH_SIZE = 500;
/** Maximum byte length of the JSON-serialised batch body. */
export const HOOK_MAX_BODY_BYTES = 512 * 1024; // 512 KiB

const LENDING_EVENT_TYPES = [
  'borrow',
  'repay',
  'deposit',
  'withdraw',
  'liquidate',
] as const;

export const hookEventSchema = z.object({
  id: z.string().min(1).max(256),
  ledgerSequence: z.number().int().min(1),
  eventIndex: z.number().int().min(0),
  txHash: z.string().min(1).max(256),
  topic: z.array(z.string()).min(1),
  value: z.string().min(1),
  // Human-readable event type derived by the indexer
  type: z.enum(LENDING_EVENT_TYPES),
  user: z.string().min(1).max(256),
  amount: z.string().min(1).max(42),
  asset: z.string().max(256),
  timestamp: z.string().min(1),
});

export const hookBatchSchema = z
  .array(hookEventSchema)
  .min(1)
  .max(HOOK_MAX_BATCH_SIZE);

export type HookEvent = z.infer<typeof hookEventSchema>;

// ---------------------------------------------------------------------------
// Stored event shape
// ---------------------------------------------------------------------------

export interface StoredActivityEvent {
  id: string;
  type: 'borrow' | 'repay' | 'deposit' | 'withdraw' | 'liquidate';
  user: string;
  amount: string;
  asset: string;
  ledgerSequence: number;
  eventIndex: number;
  timestamp: string;
  txHash: string;
}

// ---------------------------------------------------------------------------
// Interface
// ---------------------------------------------------------------------------

export interface IngestResult {
  stored: number;
  duplicates: number;
}

export interface ActivityStoreQuery {
  startLedger: number | null;
  startEventIndex: number | null;
  limit: number;
  userAddress?: string;
}

export interface ActivityStoreReadResult {
  events: StoredActivityEvent[];
  hasMore: boolean;
}

/**
 * ActivityStore contract.
 *
 * Implementations must be thread-safe (or single-threaded — Node.js satisfies
 * this by default) and idempotent.
 */
export interface IActivityStore {
  /**
   * Ingest a validated batch of events.  Returns the number of newly stored
   * events and the number of duplicates skipped.
   */
  ingest(events: StoredActivityEvent[]): IngestResult;

  /**
   * Return up to `query.limit` events starting from the cursor position,
   * ordered by (ledgerSequence ASC, eventIndex ASC).
   */
  query(query: ActivityStoreQuery): ActivityStoreReadResult;

  /**
   * Whether the store has any events at or after `ledgerSequence`.
   * Used by the controller to decide whether to fall back to RPC.
   */
  coversLedger(ledgerSequence: number): boolean;

  /** Minimum ledger sequence held in the store, or null when empty. */
  readonly minLedger: number | null;

  /** Maximum ledger sequence held in the store, or null when empty. */
  readonly maxLedger: number | null;
}

// ---------------------------------------------------------------------------
// In-memory implementation
// ---------------------------------------------------------------------------

/** Default maximum number of events held in memory. */
export const DEFAULT_MAX_SIZE = 50_000;

export class InMemoryActivityStore implements IActivityStore {
  /**
   * Primary storage: sorted array of events keyed by (ledgerSequence,
   * eventIndex).  A sorted array gives O(log n) binary-search access and O(1)
   * append (amortised), which is good enough for the bounded sizes we expect.
   */
  private events: StoredActivityEvent[] = [];
  /** Deduplication index: id → true */
  private seen = new Set<string>();
  private readonly maxSize: number;

  constructor(maxSize = DEFAULT_MAX_SIZE) {
    if (!Number.isInteger(maxSize) || maxSize < 1) {
      throw new Error('maxSize must be a positive integer');
    }
    this.maxSize = maxSize;
  }

  get minLedger(): number | null {
    return this.events.length > 0 ? this.events[0].ledgerSequence : null;
  }

  get maxLedger(): number | null {
    return this.events.length > 0
      ? this.events[this.events.length - 1].ledgerSequence
      : null;
  }

  ingest(incoming: StoredActivityEvent[]): IngestResult {
    let stored = 0;
    let duplicates = 0;

    // Collect only new events first so we can insert them all at once and
    // maintain sorted order with a single pass.
    const toInsert: StoredActivityEvent[] = [];
    for (const ev of incoming) {
      if (this.seen.has(ev.id)) {
        duplicates++;
      } else {
        toInsert.push(ev);
      }
    }

    if (toInsert.length === 0) {
      return { stored: 0, duplicates };
    }

    // Merge-sort new events into the existing sorted array.
    for (const ev of toInsert) {
      this.insertSorted(ev);
      this.seen.add(ev.id);
      stored++;
    }

    // Enforce capacity by evicting whole oldest ledger(s) until within limit.
    this.evictIfNeeded();

    return { stored, duplicates };
  }

  query(q: ActivityStoreQuery): ActivityStoreReadResult {
    const { startLedger, startEventIndex, limit, userAddress } = q;

    // Find the start position using binary search.
    let lo = 0;
    if (startLedger !== null) {
      lo = this.lowerBound(startLedger, startEventIndex ?? 0);
    }

    const collected: StoredActivityEvent[] = [];
    for (let i = lo; i < this.events.length; i++) {
      const ev = this.events[i];
      if (userAddress && ev.user.toLowerCase() !== userAddress.toLowerCase()) {
        continue;
      }
      collected.push(ev);
      if (collected.length === limit + 1) break;
    }

    const hasMore = collected.length > limit;
    return {
      events: hasMore ? collected.slice(0, limit) : collected,
      hasMore,
    };
  }

  coversLedger(ledgerSequence: number): boolean {
    if (this.events.length === 0) return false;
    return this.events[0].ledgerSequence <= ledgerSequence;
  }

  // -------------------------------------------------------------------------
  // Private helpers
  // -------------------------------------------------------------------------

  /**
   * Binary-search insert to keep `this.events` sorted by
   * (ledgerSequence, eventIndex).
   */
  private insertSorted(ev: StoredActivityEvent): void {
    let lo = 0;
    let hi = this.events.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      const m = this.events[mid];
      if (
        m.ledgerSequence < ev.ledgerSequence ||
        (m.ledgerSequence === ev.ledgerSequence && m.eventIndex < ev.eventIndex)
      ) {
        lo = mid + 1;
      } else {
        hi = mid;
      }
    }
    this.events.splice(lo, 0, ev);
  }

  /**
   * Binary search for the first event at or after (ledger, eventIndex).
   */
  private lowerBound(ledger: number, eventIndex: number): number {
    let lo = 0;
    let hi = this.events.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      const m = this.events[mid];
      if (
        m.ledgerSequence < ledger ||
        (m.ledgerSequence === ledger && m.eventIndex < eventIndex)
      ) {
        lo = mid + 1;
      } else {
        hi = mid;
      }
    }
    return lo;
  }

  /**
   * Evict the oldest ledger's events until the store is within `maxSize`.
   * Whole-ledger eviction keeps the store's contiguous coverage guarantee
   * intact: a cursor landing mid-ledger will still find all events for that
   * ledger or none at all.
   */
  private evictIfNeeded(): void {
    while (this.events.length > this.maxSize && this.events.length > 0) {
      const oldestLedger = this.events[0].ledgerSequence;
      // Find the last index with the same ledger.
      let end = 1;
      while (end < this.events.length && this.events[end].ledgerSequence === oldestLedger) {
        end++;
      }
      // Remove the ids from the dedup set.
      for (let i = 0; i < end; i++) {
        this.seen.delete(this.events[i].id);
      }
      this.events.splice(0, end);
    }
  }
}
