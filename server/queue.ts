import PQueue from "p-queue";

/** Keyed concurrency-1 queue backed by `p-queue`. Requests sharing a key execute
 * strictly sequentially; distinct keys execute concurrently; AbortSignal cancels
 * queued tasks immediately without blocking subsequent tasks. */
export class AgentQueue {
  private readonly queues = new Map<string, PQueue>();

  private queueFor(key: string): PQueue {
    let queue = this.queues.get(key);
    if (!queue) {
      queue = new PQueue({ concurrency: 1 });
      this.queues.set(key, queue);
    }
    return queue;
  }

  run<T>(
    key: string,
    operation: (signal: AbortSignal) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    if (signal?.aborted) {
      return Promise.reject(signal.reason instanceof Error ? signal.reason : new Error("已中止"));
    }
    const queue = this.queueFor(key);
    const task = queue.add(
      ({ signal: taskSignal }) => operation(taskSignal ?? new AbortController().signal),
      signal ? { signal } : undefined,
    );
    void task.catch(() => {}).finally(() => {
      if (queue.size === 0 && queue.pending === 0 && this.queues.get(key) === queue) {
        this.queues.delete(key);
      }
    });
    return task as Promise<T>;
  }

  isBusy(key: string): boolean {
    const queue = this.queues.get(key);
    return Boolean(queue && (queue.pending > 0 || queue.size > 0));
  }

  pendingCount(key: string): number {
    const queue = this.queues.get(key);
    return queue ? queue.pending + queue.size : 0;
  }

  size(): number {
    let total = 0;
    for (const queue of this.queues.values()) {
      total += queue.size + queue.pending;
    }
    return total;
  }

  async idle(): Promise<void> {
    await Promise.all([...this.queues.values()].map((queue) => queue.onIdle()));
  }
}
