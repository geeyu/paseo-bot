/**
 * Unified persistent Outbox + Full-Jitter retry + Dead Letter Queue (DLQ).
 *
 * Guarantees:
 *   - Persists every proactive outbound envelope into SQLite `outbound_queue` before sending.
 *   - Deduplicates by `dedupeKey` so already-delivered or ambiguous envelopes never double-send.
 *   - Routes delivery failures by `DeliveryErrorClass`:
 *       * `TRANSIENT` (within attempt & TTL budget) -> Full Jitter exponential backoff retry
 *       * `AMBIGUOUS` (or `res.uncertain === true`) -> `uncertain`, NEVER auto-retried
 *       * `PERMANENT` / `FORMAT_UNSUPPORTED` / `AUTH_REFRESHABLE` / exhausted / expired -> immediate `dead_letter`
 *   - Supports owner recovery actions: `replay` (same or new chat), `forward`, and `discard`.
 */
import type { OutboundCard } from "../shared/model.ts";
import {
  classifyDeliveryError,
  type ClassifiedDeliveryError,
  type DeliveryErrorClass,
} from "./channels/errors.ts";
import type {
  OutboundPayload,
  OutboundRecord,
  OutboundReplayAuditEntry,
  OutboundSource,
  OutboundStatus,
  RuntimeDb,
} from "./runtime-db.ts";

export type {
  DeliveryErrorClass,
  OutboundPayload,
  OutboundRecord,
  OutboundReplayAuditEntry,
  OutboundSource,
  OutboundStatus,
};

export interface OutboundEnvelope {
  dedupeKey: string;
  source: OutboundSource;
  sourceId?: string | null;
  sourceName?: string;
  botId: string;
  channel: string;
  chatId: string;
  text: string;
  card?: OutboundCard;
  threadId?: string;
  replyToId?: string;
  ttlMs?: number;
  maxAttempts?: number;
}

export interface OutboxDeliverResult {
  messageId?: string;
  uncertain?: boolean;
}

export interface EnqueueDeliverResult {
  record: OutboundRecord;
  deduplicated: boolean;
}

export interface OutboxReplayResult {
  ok: boolean;
  record: OutboundRecord | null;
  messageId?: string;
  uncertain?: boolean;
  error?: string;
}

export interface OutboxForwardResult {
  ok: boolean;
  record: OutboundRecord | null;
  error?: string;
}

export interface UnifiedOutboxDeps {
  db: RuntimeDb;
  deliver: (record: OutboundRecord) => Promise<OutboxDeliverResult>;
  isChannelReady: (botId: string) => boolean;
  onDeadLetter?: (record: OutboundRecord, classified: ClassifiedDeliveryError) => void | Promise<void>;
  onUncertain?: (record: OutboundRecord, detail: string) => void | Promise<void>;
  onDelivered?: (record: OutboundRecord) => void | Promise<void>;
  log?: (level: "info" | "warn" | "error", message: string) => void;
  sweepIntervalMs?: number;
  defaultTtlMs?: number;
  defaultMaxAttempts?: number;
  now?: () => number;
  random?: () => number;
}

/** Backoff cap ladder for TRANSIENT errors: 5s -> 30s -> 2m -> 10m. */
export const OUTBOX_BACKOFF_STEPS_MS = [5_000, 30_000, 120_000, 600_000] as const;

const DEFAULT_SWEEP_INTERVAL_MS = 5_000;
const OFFLINE_PARK_DELAY_MS = 60_000;
const DEFAULT_TTL_MS = 24 * 60 * 60 * 1_000;
const DEFAULT_MAX_ATTEMPTS = 5;

function isLocalAbortError(error: unknown): boolean {
  if (!error) return false;
  const obj = typeof error === "object" ? (error as Record<string, unknown>) : null;
  const name = error instanceof Error ? error.name : typeof obj?.name === "string" ? obj.name : "";
  const code = typeof obj?.code === "string" ? obj.code : "";
  const message = error instanceof Error ? error.message : String(error);
  return /\b(?:AbortError|ERR_ABORTED|aborted|canceled|cancelled|closed)\b/i.test(`${name} ${code} ${message}`);
}

/** Computes Full Jitter backoff delay (bounded by ladder cap, honoring larger `retryAfterMs`). */
export function computeFullJitterDelayMs(
  attemptNumber: number,
  retryAfterMs?: number,
  random: () => number = Math.random,
): number {
  const idx = Math.min(Math.max(0, attemptNumber - 1), OUTBOX_BACKOFF_STEPS_MS.length - 1);
  const capMs = OUTBOX_BACKOFF_STEPS_MS[idx]!;
  const r = Math.min(1, Math.max(0, random()));
  const minFloor = Math.min(500, capMs);
  const jittered = Math.max(minFloor, Math.round(r * capMs));
  if (typeof retryAfterMs === "number" && Number.isFinite(retryAfterMs) && retryAfterMs > 0) {
    return Math.max(jittered, Math.round(retryAfterMs));
  }
  return jittered;
}

function isTerminalOrNoAutoRetry(status: OutboundStatus): boolean {
  return (
    status === "delivered" ||
    status === "uncertain" ||
    status === "dead_letter" ||
    status === "replayed" ||
    status === "forwarded" ||
    status === "discarded"
  );
}

export class UnifiedOutbox {
  private readonly deps: UnifiedOutboxDeps;
  private readonly sweepIntervalMs: number;
  private readonly defaultTtlMs: number;
  private readonly defaultMaxAttempts: number;
  private readonly now: () => number;
  private readonly random: () => number;
  private readonly inFlight = new Set<string>();
  private readonly inFlightPromises = new Set<Promise<unknown>>();
  private readonly pendingWakeBots = new Set<string>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private stopped = false;
  private sweeping: Promise<number> | null = null;
  private resweepAll = false;

  constructor(deps: UnifiedOutboxDeps) {
    this.deps = deps;
    this.sweepIntervalMs = Math.max(200, deps.sweepIntervalMs ?? DEFAULT_SWEEP_INTERVAL_MS);
    this.defaultTtlMs = Math.max(1_000, deps.defaultTtlMs ?? DEFAULT_TTL_MS);
    this.defaultMaxAttempts = Math.max(1, Math.round(deps.defaultMaxAttempts ?? DEFAULT_MAX_ATTEMPTS));
    this.now = deps.now ?? Date.now;
    this.random = deps.random ?? Math.random;
  }

  start(): void {
    this.stopped = false;
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.sweepOnce().catch((err) => {
        this.deps.log?.("warn", `[outbox] 定时巡检异常：${err instanceof Error ? err.message : String(err)}`);
      });
    }, this.sweepIntervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.pendingWakeBots.clear();
    this.resweepAll = false;
  }

  /** Wait up to `timeoutMs` for all in-flight outbound deliveries/replays/forwards to settle. */
  async drainInFlight(timeoutMs = 800): Promise<void> {
    if (this.inFlightPromises.size === 0) return;
    const deadline = Math.max(0, timeoutMs);
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      await Promise.race([
        Promise.allSettled([...this.inFlightPromises]),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, deadline);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  }

  private trackInFlight<T>(promise: Promise<T>): Promise<T> {
    this.inFlightPromises.add(promise);
    const cleanup = () => {
      this.inFlightPromises.delete(promise);
    };
    promise.then(cleanup, cleanup);
    return promise;
  }

  /** Persist an outbound envelope to SQLite and immediately attempt first delivery. */
  async enqueueAndDeliver(envelope: OutboundEnvelope): Promise<EnqueueDeliverResult> {
    const now = this.now();
    const ttlMs = Math.max(1_000, envelope.ttlMs ?? this.defaultTtlMs);
    const maxAttempts = Math.max(1, Math.round(envelope.maxAttempts ?? this.defaultMaxAttempts));
    const payload: OutboundPayload = {
      text: envelope.text,
      ...(envelope.card !== undefined ? { card: envelope.card } : {}),
      ...(envelope.threadId !== undefined ? { threadId: envelope.threadId } : {}),
      ...(envelope.replyToId !== undefined ? { replyToId: envelope.replyToId } : {}),
    };

    const { record, existing } = this.deps.db.enqueueOutbound({
      dedupeKey: envelope.dedupeKey,
      source: envelope.source,
      sourceId: envelope.sourceId ?? null,
      sourceName: envelope.sourceName ?? "",
      botId: envelope.botId,
      channel: envelope.channel,
      chatId: envelope.chatId,
      payload,
      maxAttempts,
      nextAttemptAt: now + 60_000, // Lease during immediate delivery so poller won't double-claim
      expiresAt: now + ttlMs,
      now,
    });

    if (existing && isTerminalOrNoAutoRetry(record.status)) {
      return { record, deduplicated: true };
    }
    if (this.inFlight.has(record.id)) {
      return { record, deduplicated: existing };
    }

    const updated = await this.attemptDelivery(record);
    return { record: updated, deduplicated: false };
  }

  /** Immediately wake and deliver retryable records for a bot whose channel just came online. */
  async notifyChannelReady(botId: string): Promise<number> {
    if (this.stopped) return 0;
    this.deps.db.wakeOutboundForBot(botId, this.now());
    return this.sweepOnce(botId);
  }

  /** Single-flight sweep of due pending/retry records (optionally scoped to one bot). */
  async sweepOnce(botId?: string): Promise<number> {
    if (this.stopped) return 0;
    if (this.sweeping) {
      if (botId) {
        this.pendingWakeBots.add(botId);
      } else {
        this.resweepAll = true;
      }
      return this.sweeping;
    }

    const run = async (): Promise<number> => {
      let processed = 0;
      let targetBot: string | undefined = botId;
      while (!this.stopped) {
        processed += await this.runSingleSweep(targetBot);
        if (this.resweepAll) {
          this.resweepAll = false;
          this.pendingWakeBots.clear();
          targetBot = undefined;
          continue;
        }
        const nextBot = this.pendingWakeBots.values().next().value;
        if (nextBot) {
          this.pendingWakeBots.delete(nextBot);
          targetBot = nextBot;
          continue;
        }
        break;
      }
      return processed;
    };

    this.sweeping = run().finally(() => {
      this.sweeping = null;
    });
    return this.sweeping;
  }

  private async runSingleSweep(botId?: string): Promise<number> {
    const due = this.deps.db.claimDueOutbound(this.now(), { ...(botId ? { botId } : {}), limit: 20 });
    let count = 0;
    for (const record of due) {
      if (this.stopped) break;
      if (this.inFlight.has(record.id)) continue;
      await this.attemptDelivery(record);
      count += 1;
    }
    return count;
  }

  private attemptDelivery(record: OutboundRecord): Promise<OutboundRecord> {
    if (this.inFlight.has(record.id)) {
      return Promise.resolve(this.deps.db.getOutbound(record.id) ?? record);
    }
    this.inFlight.add(record.id);
    const task = (async (): Promise<OutboundRecord> => {
      try {
        const fresh = this.deps.db.getOutbound(record.id);
        if (!fresh) {
          return record;
        }
        if (isTerminalOrNoAutoRetry(fresh.status)) {
          return fresh;
        }

        const now = this.now();

        // Expired before sending -> immediate dead_letter
        if (now >= fresh.expiresAt) {
          const expiredErr: ClassifiedDeliveryError = {
            errorClass: "PERMANENT",
            code: "OUTBOX_EXPIRED",
            message: "消息已超过有效投递窗口（TTL），终止重试并转入死信队列",
            playbookHint: "可在控制台检查死信正文后按需手动重发或丢弃。",
          };
          const dead =
            this.deps.db.markOutboundDeadLetter(fresh.id, {
              errorClass: expiredErr.errorClass,
              errorCode: expiredErr.code,
              lastError: expiredErr.message,
              attempts: fresh.attempts,
              now,
            }) ?? fresh;
          await this.safeInvoke(() => this.deps.onDeadLetter?.(dead, expiredErr));
          return dead;
        }

        // Channel offline -> park in retry (60s cadence) without burning attempt budget; channel ready wakes immediately
        if (!this.deps.isChannelReady(fresh.botId)) {
          const nextAttemptAt = Math.min(fresh.expiresAt, now + OFFLINE_PARK_DELAY_MS);
          const parked =
            this.deps.db.markOutboundRetry(fresh.id, {
              errorClass: "TRANSIENT",
              errorCode: "CHANNEL_NOT_READY",
              lastError: "目标机器人通道尚未就绪，等待恢复后自动投递",
              nextAttemptAt,
              attempts: fresh.attempts,
              now,
            }) ?? fresh;
          return parked;
        }

        try {
          const res = await this.deps.deliver(fresh);
          const doneAt = this.now();
          if (res.uncertain) {
            const detail = "上游返回投递状态不确定（uncertain），为避免重复刷屏已禁止自动重试";
            const uncertain =
              this.deps.db.markOutboundUncertain(fresh.id, {
                errorClass: "AMBIGUOUS",
                errorCode: "DELIVERY_UNCERTAIN",
                lastError: detail,
                providerMsgId: res.messageId ?? null,
                attempts: fresh.attempts + 1,
                now: doneAt,
              }) ?? fresh;
            await this.safeInvoke(() => this.deps.onUncertain?.(uncertain, detail));
            return uncertain;
          }

          const delivered =
            this.deps.db.markOutboundDelivered(fresh.id, res.messageId ?? null, {
              attempts: fresh.attempts + 1,
              now: doneAt,
            }) ?? fresh;
          await this.safeInvoke(() => this.deps.onDelivered?.(delivered));
          return delivered;
        } catch (err) {
          const failAt = this.now();
          // Shutdown guard: local abort during stop() must NOT misclassify as AMBIGUOUS/uncertain or fire alerts
          if (this.stopped && isLocalAbortError(err)) {
            const nextAttemptAt = Math.min(fresh.expiresAt, failAt + OUTBOX_BACKOFF_STEPS_MS[0]);
            const parked =
              this.deps.db.markOutboundRetry(fresh.id, {
                errorClass: "TRANSIENT",
                errorCode: "SHUTDOWN_ABORTED",
                lastError: "服务停机导致本地发送中断，已安全回退至重试队列",
                nextAttemptAt,
                attempts: fresh.attempts,
                now: failAt,
              }) ?? fresh;
            return parked;
          }

          const classified = classifyDeliveryError(fresh.channel, err);
          const nextAttempts = fresh.attempts + 1;

          if (classified.errorClass === "AMBIGUOUS") {
            const detail = classified.message || "上游请求超时或连接中断，投递结果不确定，禁止自动重试";
            const uncertain =
              this.deps.db.markOutboundUncertain(fresh.id, {
                errorClass: classified.errorClass,
                errorCode: classified.code,
                lastError: detail,
                attempts: nextAttempts,
                now: failAt,
              }) ?? fresh;
            await this.safeInvoke(() => this.deps.onUncertain?.(uncertain, detail));
            return uncertain;
          }

          if (classified.errorClass === "TRANSIENT" && nextAttempts < fresh.maxAttempts && failAt < fresh.expiresAt) {
            const delayMs = computeFullJitterDelayMs(nextAttempts, classified.retryAfterMs, this.random);
            const nextAttemptAt = failAt + delayMs;
            if (nextAttemptAt < fresh.expiresAt) {
              const retried =
                this.deps.db.markOutboundRetry(fresh.id, {
                  errorClass: classified.errorClass,
                  errorCode: classified.code,
                  lastError: classified.message,
                  nextAttemptAt,
                  attempts: nextAttempts,
                  now: failAt,
                }) ?? fresh;
              return retried;
            }
          }

          const dead =
            this.deps.db.markOutboundDeadLetter(fresh.id, {
              errorClass: classified.errorClass,
              errorCode: classified.code,
              lastError: classified.message,
              attempts: nextAttempts,
              now: failAt,
            }) ?? fresh;
          await this.safeInvoke(() => this.deps.onDeadLetter?.(dead, classified));
          return dead;
        }
      } finally {
        this.inFlight.delete(record.id);
      }
    })();
    return this.trackInFlight(task);
  }

  /** Replay a dead-letter / uncertain / failed record to the original or an alternate chat. */
  async replay(id: string, opts?: { targetChatId?: string }): Promise<OutboxReplayResult> {
    const existing = this.deps.db.getOutbound(id);
    if (!existing) {
      return { ok: false, record: null, error: "未找到对应的出站记录" };
    }
    if (this.inFlight.has(id)) {
      return { ok: false, record: existing, error: "该出站记录正在投递中，请稍后重试" };
    }

    const targetChatId = opts?.targetChatId?.trim() || existing.chatId;
    const effectiveRecord: OutboundRecord =
      targetChatId !== existing.chatId ? { ...existing, chatId: targetChatId } : existing;

    this.inFlight.add(id);
    const task = (async (): Promise<OutboxReplayResult> => {
      try {
        const res = await this.deps.deliver(effectiveRecord);
        const now = this.now();
        if (res.uncertain) {
          const detail = "手动重发返回投递状态不确定（uncertain），请人工确认是否已送达";
          const uncertain =
            this.deps.db.markOutboundUncertain(id, {
              errorClass: "AMBIGUOUS",
              errorCode: "REPLAY_UNCERTAIN",
              lastError: detail,
              providerMsgId: res.messageId ?? null,
              attempts: existing.attempts + 1,
              now,
            }) ?? existing;
          return { ok: false, record: uncertain, uncertain: true, error: detail };
        }

        const audit: OutboundReplayAuditEntry = {
          action: "replay",
          at: now,
          targetChatId,
          targetBotId: existing.botId,
          providerMsgId: res.messageId ?? null,
          detail: targetChatId !== existing.chatId ? `改道重发至 ${targetChatId}` : "原路重发成功",
        };
        const updated =
          this.deps.db.markOutboundReplayed(id, audit, {
            status: "replayed",
            providerMsgId: res.messageId ?? null,
            now,
          }) ?? existing;
        await this.safeInvoke(() => this.deps.onDelivered?.(updated));
        return { ok: true, record: updated, messageId: res.messageId };
      } catch (err) {
        const now = this.now();
        const classified = classifyDeliveryError(existing.channel, err);
        if (classified.errorClass === "AMBIGUOUS") {
          const uncertain =
            this.deps.db.markOutboundUncertain(id, {
              errorClass: classified.errorClass,
              errorCode: classified.code,
              lastError: classified.message,
              attempts: existing.attempts + 1,
              now,
            }) ?? existing;
          return { ok: false, record: uncertain, uncertain: true, error: classified.message };
        }
        const updated =
          this.deps.db.markOutboundDeadLetter(id, {
            errorClass: classified.errorClass,
            errorCode: classified.code,
            lastError: classified.message,
            attempts: existing.attempts + 1,
            now,
          }) ?? existing;
        return { ok: false, record: updated, error: classified.message };
      } finally {
        this.inFlight.delete(id);
      }
    })();
    return this.trackInFlight(task);
  }

  /** Forward a dead-letter / failed record's content via an alternate delivery callback (e.g. owner DM). */
  async forward(
    id: string,
    forwardFn: (
      record: OutboundRecord,
    ) => Promise<{ messageId?: string; targetBotId?: string; targetChatId?: string; detail?: string } | void>,
  ): Promise<OutboxForwardResult> {
    const existing = this.deps.db.getOutbound(id);
    if (!existing) {
      return { ok: false, record: null, error: "未找到对应的出站记录" };
    }
    if (this.inFlight.has(id)) {
      return { ok: false, record: existing, error: "该出站记录正在处理中，请稍后重试" };
    }

    this.inFlight.add(id);
    const task = (async (): Promise<OutboxForwardResult> => {
      try {
        const res = await forwardFn(existing);
        const now = this.now();
        const audit: OutboundReplayAuditEntry = {
          action: "forward",
          at: now,
          ...(res?.targetBotId ? { targetBotId: res.targetBotId } : {}),
          ...(res?.targetChatId ? { targetChatId: res.targetChatId } : {}),
          providerMsgId: res?.messageId ?? null,
          detail: res?.detail ?? "已转发至主人私聊",
        };
        const updated =
          this.deps.db.markOutboundReplayed(id, audit, {
            status: "forwarded",
            providerMsgId: res?.messageId ?? null,
            now,
          }) ?? existing;
        return { ok: true, record: updated };
      } catch (err) {
        return {
          ok: false,
          record: existing,
          error: err instanceof Error ? err.message : String(err),
        };
      } finally {
        this.inFlight.delete(id);
      }
    })();
    return this.trackInFlight(task);
  }

  /** Mark an outbound / dead-letter record as discarded by the owner. */
  discard(id: string, reason?: string): OutboundRecord | null {
    return this.deps.db.discardOutbound(id, reason, this.now());
  }

  private async safeInvoke(fn: () => void | Promise<void>): Promise<void> {
    try {
      await fn();
    } catch (err) {
      this.deps.log?.("warn", `[outbox] 回调执行异常：${err instanceof Error ? err.message : String(err)}`);
    }
  }
}
