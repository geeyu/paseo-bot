/**
 * Shared channel transport middleware powered by `p-retry`, `lru-cache`,
 * and Node 22 native `AbortSignal.timeout()` / `AbortSignal.any()`.
 * Eliminates hand-rolled backoff loops, manual AbortController timers,
 * and ad-hoc seen-message ring arrays across channel adapters.
 */
import { LRUCache } from "lru-cache";
import pRetry, { AbortError } from "p-retry";

export { AbortError };

export interface MessageDeduper {
  has(id: string): boolean;
  add(id: string): boolean;
  clear(): void;
}

export interface PersistentDeduper {
  has(id: string): boolean;
  add(id: string, timestampMs?: number): boolean;
  hydrateIds(ids: readonly string[]): void;
  hydrateMap(entries: Readonly<Record<string, number>>): void;
  snapshotIds(): string[];
  snapshotMap(): Record<string, number>;
  clear(): void;
}

/** O(1) bounded LRU message deduplicator powered by `lru-cache`. */
export function createMessageDeduper(max = 1_000, ttlMs = 10 * 60_000): MessageDeduper {
  const cache = new LRUCache<string, true>({ max, ttl: ttlMs });
  return {
    has(id: string): boolean {
      return Boolean(id) && cache.has(id);
    },
    add(id: string): boolean {
      if (!id) return true;
      if (cache.has(id)) return false;
      cache.set(id, true);
      return true;
    },
    clear(): void {
      cache.clear();
    },
  };
}

/** Persistent-snapshot-friendly O(1) LRU deduper backed by `lru-cache` (replaces manual ring arrays). */
export function createPersistentDeduper(max = 1_000, ttlMs?: number): PersistentDeduper {
  const cache = new LRUCache<string, number>(ttlMs ? { max, ttl: ttlMs } : { max });
  return {
    has(id: string): boolean {
      return Boolean(id) && cache.has(id);
    },
    add(id: string, timestampMs = Date.now()): boolean {
      if (!id) return true;
      if (cache.has(id)) return false;
      cache.set(id, timestampMs);
      return true;
    },
    hydrateIds(ids: readonly string[]): void {
      cache.clear();
      const now = Date.now();
      for (const id of ids.slice(-max)) {
        if (id) cache.set(id, now);
      }
    },
    hydrateMap(entries: Readonly<Record<string, number>>): void {
      cache.clear();
      const sorted = Object.entries(entries)
        .filter(([id, ts]) => Boolean(id) && typeof ts === "number" && Number.isFinite(ts))
        .sort((a, b) => a[1] - b[1])
        .slice(-max);
      for (const [id, ts] of sorted) {
        if (ttlMs && Date.now() - ts > ttlMs) continue;
        cache.set(id, ts);
      }
    },
    snapshotIds(): string[] {
      // Oldest -> newest for durable JSON compatibility
      return [...cache.keys()].reverse();
    },
    snapshotMap(): Record<string, number> {
      const out: Record<string, number> = {};
      for (const [id, ts] of cache.entries()) {
        out[id] = ts;
      }
      return out;
    },
    clear(): void {
      cache.clear();
    },
  };
}

/** Compose an optional parent AbortSignal with a native Node 22 timeout signal. */
export function timeoutSignal(timeoutMs: number, parent?: AbortSignal): AbortSignal {
  const timerSignal = AbortSignal.timeout(timeoutMs);
  return parent ? AbortSignal.any([parent, timerSignal]) : timerSignal;
}

/** Standard exponential-backoff + full-jitter retry wrapper backed by `p-retry`. */
export function withRetry<T>(
  operation: (attempt: number) => Promise<T>,
  options?: {
    retries?: number;
    minTimeoutMs?: number;
    maxTimeoutMs?: number;
    randomize?: boolean;
    signal?: AbortSignal;
    shouldRetry?: (error: unknown) => boolean;
    onFailedAttempt?: (info: { attemptNumber: number; retriesLeft: number; message: string }) => void;
  },
): Promise<T> {
  const shouldRetry = options?.shouldRetry;
  const wrappedOperation = shouldRetry
    ? async (attempt: number): Promise<T> => {
        try {
          return await operation(attempt);
        } catch (error) {
          if (error instanceof AbortError) throw error;
          if (!shouldRetry(error)) {
            throw error instanceof Error ? new AbortError(error) : new AbortError(String(error));
          }
          throw error;
        }
      }
    : operation;

  return pRetry(wrappedOperation, {
    retries: options?.retries ?? 3,
    minTimeout: options?.minTimeoutMs ?? 500,
    maxTimeout: options?.maxTimeoutMs ?? 8_000,
    randomize: options?.randomize ?? true,
    signal: options?.signal,
    onFailedAttempt: options?.onFailedAttempt
      ? (ctx) => {
          const message = ctx.error instanceof Error ? ctx.error.message : String(ctx.error);
          options.onFailedAttempt?.({
            attemptNumber: ctx.attemptNumber,
            retriesLeft: ctx.retriesLeft,
            message,
          });
        }
      : undefined,
  });
}
