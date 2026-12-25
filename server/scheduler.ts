/**
 * Persistent Cron & One-Shot Scheduler powered by `croner`, `cronstrue`, and `chrono-node`.
 *
 * Supports:
 *   - `memory_consolidate`: nightly / on-demand curated memory distillation
 *   - `heartbeat`: periodic Space checklist (`HEARTBEAT.md`) evaluation
 *   - `reminder_text`: direct IM text push to a target chat
 *   - `agent_prompt`: scheduled agent run + optional IM delivery
 */
import { randomUUID } from "node:crypto";
import * as chrono from "chrono-node";
import { Cron } from "croner";
import cronstrue from "cronstrue/i18n";
import { z } from "zod";
import type { Connection, ScheduleEntry, ScheduleKind, ScheduleTrigger } from "../shared/config.ts";
import { resolveBotConfig, scheduleEntrySchema } from "../shared/config.ts";
import { UserFacingError } from "../shared/errors.ts";
import { atomicWrite, readJson, WriteChain } from "./files.ts";
import { schedulesPath } from "./paths.ts";
import type { ReapedScheduleRun, RuntimeDb } from "./runtime-db.ts";

const scheduleStoreSchema = z
  .object({
    version: z.literal(1).default(1),
    schedules: z.array(scheduleEntrySchema).default([]),
  })
  .strict();

const SCHEDULE_CONSECUTIVE_ERRORS_META_KEY = "schedule_consecutive_errors";
const DEFAULT_ONCE_MISFIRE_WINDOW_MS = 24 * 60 * 60_000;
const DEFAULT_CRON_MISFIRE_WINDOW_MS = 15 * 60_000;
const DEFAULT_CATCHUP_FALLBACK_TIMEOUT_MS = 45_000;
const DEFAULT_CIRCUIT_BREAKER_THRESHOLD = 5;

export interface ScheduleExecutionMeta {
  runId: string;
  triggerSource: "auto" | "manual" | "catchup";
  slotKey: string | null;
}

export interface ScheduleRunOutcome {
  status: "ok" | "error" | "skipped";
  delivered?: boolean;
  detail?: string | null;
  preview?: string | null;
  errorClass?: string | null;
  agentId?: string | null;
}

export interface ScheduleRunCompleteEvent {
  runId: string;
  entry: ScheduleEntry;
  triggerSource: "auto" | "manual" | "catchup";
  status: "ok" | "error" | "skipped";
  delivered: boolean;
  detail: string | null;
  preview: string | null;
  durationMs: number;
  startedAt: string;
  consecutiveErrors: number;
  circuitOpened?: boolean;
  persistedInDb: boolean;
}

export interface UpsertScheduleInput {
  id?: string;
  connectionId: string;
  chatId?: string | null;
  name: string;
  kind: ScheduleKind;
  trigger: ScheduleTrigger;
  payload?: string;
  enabled?: boolean;
  managed?: boolean;
}

export function managedConsolidationId(connectionId: string): string {
  return `managed:consolidate:${connectionId}`;
}

/** Compute the IANA timezone offset in minutes East of UTC (e.g. Asia/Shanghai -> +480). */
function getTimeZoneOffsetMinutes(timeZone: string, date: Date): number {
  const dtf = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
  const parts = dtf.formatToParts(date);
  const map: Record<string, string> = {};
  for (const part of parts) {
    if (part.type !== "literal") map[part.type] = part.value;
  }
  const asUtc = Date.UTC(
    Number(map.year),
    Number(map.month) - 1,
    Number(map.day),
    Number(map.hour),
    Number(map.minute),
    Number(map.second),
  );
  const truncMs = Math.floor(date.getTime() / 1_000) * 1_000;
  return Math.round((asUtc - truncMs) / 60_000);
}

/**
 * Parse a Chinese/English natural-language date/time expression calibrated to `timeZone`
 * so UTC/non-CST servers never shift wall-clock expressions like「明天上午9点」by 8 hours,
 * while preserving relative offsets like「30分钟后」「in 30 minutes」and explicit TZ suffixes.
 */
function parseNaturalDateInTimeZone(
  expression: string,
  referenceDate: Date,
  timeZone?: string,
): Date | null {
  const hostOffsetMin = -referenceDate.getTimezoneOffset();
  let targetOffsetMin = hostOffsetMin;
  const resolvedTz = timeZone?.trim() || undefined;
  if (resolvedTz) {
    try {
      targetOffsetMin = getTimeZoneOffsetMinutes(resolvedTz, referenceDate);
    } catch {
      targetOffsetMin = hostOffsetMin;
    }
  }
  const deltaMs = (targetOffsetMin - hostOffsetMin) * 60_000;
  const shiftedRef = new Date(referenceDate.getTime() + deltaMs);

  const parsed =
    chrono.zh.parse(expression, shiftedRef, { forwardDate: true })[0] ??
    chrono.en.parse(expression, shiftedRef, { forwardDate: true })[0];
  if (!parsed) return null;

  const dt = parsed.date();
  if (Number.isNaN(dt.getTime())) return null;

  const isRelative = parsed.tags().has("result/relativeDateAndTime");
  if (parsed.start.isCertain("timezoneOffset") && !isRelative) {
    const direct =
      chrono.zh.parseDate(expression, referenceDate, { forwardDate: true }) ??
      chrono.en.parseDate(expression, referenceDate, { forwardDate: true });
    return direct && !Number.isNaN(direct.getTime()) ? direct : dt;
  }
  if (isRelative) {
    return new Date(dt.getTime() - deltaMs);
  }

  let finalTargetOffset = targetOffsetMin;
  if (resolvedTz) {
    try {
      const rough = new Date(dt.getTime() - deltaMs);
      finalTargetOffset = getTimeZoneOffsetMinutes(resolvedTz, rough);
    } catch {
      // keep initial targetOffsetMin
    }
  }
  const finalHostOffset = -dt.getTimezoneOffset();
  return new Date(dt.getTime() - (finalTargetOffset - finalHostOffset) * 60_000);
}

/** Parse a naive ISO-like timestamp (`YYYY-MM-DD[T ]HH:mm[:ss]`, without explicit Z/offset) in `timeZone`. */
function parseIsoWithTimeZone(raw: string, timeZone?: string): Date | null {
  const trimmed = raw.trim();
  if (!/^\d{4}-\d{2}-\d{2}/.test(trimmed)) return null;
  const hasExplicitTz = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(trimmed);
  if (hasExplicitTz || !timeZone?.trim()) {
    const direct = new Date(trimmed);
    return Number.isNaN(direct.getTime()) ? null : direct;
  }
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?)?$/.exec(trimmed);
  if (!m) {
    const direct = new Date(trimmed);
    return Number.isNaN(direct.getTime()) ? null : direct;
  }
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4] ?? "0");
  const minute = Number(m[5] ?? "0");
  const second = Number(m[6] ?? "0");
  const ms = Number((m[7] ?? "0").padEnd(3, "0"));
  const wallUtcMs = Date.UTC(year, month - 1, day, hour, minute, second, ms);
  try {
    const guessOffset = getTimeZoneOffsetMinutes(timeZone.trim(), new Date(wallUtcMs));
    const rough = new Date(wallUtcMs - guessOffset * 60_000);
    const exactOffset = getTimeZoneOffsetMinutes(timeZone.trim(), rough);
    return new Date(wallUtcMs - exactOffset * 60_000);
  } catch {
    const direct = new Date(trimmed);
    return Number.isNaN(direct.getTime()) ? null : direct;
  }
}

function formatSlotMinuteIso(ms: number): string {
  const floored = Math.floor(ms / 60_000) * 60_000;
  return new Date(floored).toISOString().slice(0, 16);
}

/**
 * Parse a natural language date/time expression (Chinese or English) into a one-shot
 * ISO 8601 `ScheduleTrigger` using `chrono-node`, or validate a standard 5-field cron expression via `croner`.
 * Rejects 6-field second-level cron expressions to prevent high-frequency token DoS.
 */
export function parseNaturalTrigger(
  expression: string,
  options?: { timezone?: string; referenceDate?: Date },
): ScheduleTrigger {
  const trimmed = expression.trim();
  if (!trimmed) {
    throw new UserFacingError("请提供时间或 Cron 表达式。");
  }

  const timezone = options?.timezone?.trim() || "Asia/Shanghai";

  // 1. Standard 5-field Cron expression only (strictly reject 6-field second-level Cron)
  const fields = trimmed.split(/\s+/);
  if (fields.length === 6) {
    let looksLikeSixFieldCron = false;
    try {
      const probe = new Cron(trimmed, { timezone, paused: true });
      probe.stop();
      looksLikeSixFieldCron = true;
    } catch {
      looksLikeSixFieldCron = false;
    }
    if (looksLikeSixFieldCron) {
      throw new UserFacingError(
        `禁止使用 6 段秒级 Cron 表达式「${trimmed}」，请改用标准 5 段分钟级 Cron（分 时 日 月 周），以防高频触发失控。`,
      );
    }
  }

  if (fields.length === 5) {
    try {
      const probe = new Cron(trimmed, { timezone, paused: true });
      probe.stop();
      return { type: "cron", expr: trimmed, timezone };
    } catch {
      // Fall through to natural language date parser
    }
  }

  // Reject recurring natural-language phrases so they never silently turn into one-shot reminders.
  if (/(?:^|\s)(?:每天|每日|每周|每星期|每个?工作日|每月|每小时|每\s*\d+\s*(?:分钟|小时|天)|every\s+(?:day|weekday|week|monday|tuesday|wednesday|thursday|friday|saturday|sunday|hour|minute|\d+\s*(?:min|hour|day)))/i.test(trimmed)) {
    throw new UserFacingError(
      `「${trimmed}」看起来是周期性重复规则，请改用 5 段标准 Cron 表达式（例如每天 9 点传 "0 9 * * *"，工作日 9 点传 "0 9 * * 1-5"），避免误建为单次提醒。`,
    );
  }

  // 2. ISO 8601 direct timestamp (calibrated to target timezone if no offset suffix)
  const direct = parseIsoWithTimeZone(trimmed, timezone);
  if (direct) {
    return { type: "once", runAt: direct.toISOString() };
  }

  // 3. Natural language date/time powered by `chrono-node` (timezone-calibrated zh first, then en)
  const ref = options?.referenceDate ?? new Date();
  const parsed = parseNaturalDateInTimeZone(trimmed, ref, timezone);
  if (parsed && !Number.isNaN(parsed.getTime())) {
    return { type: "once", runAt: parsed.toISOString() };
  }

  throw new UserFacingError(`无法解析时间表达式「${trimmed}」，请使用 5 段标准 Cron（如 0 9 * * 1-5）、ISO 时间或自然语言（如「明天上午9点」「in 30 minutes」）。`);
}

/** Format a schedule trigger into human-readable Chinese/English using `cronstrue`. */
export function describeTriggerHuman(trigger: ScheduleTrigger, locale: "zh_CN" | "en" = "zh_CN"): string {
  if (trigger.type === "once") {
    const dt = new Date(trigger.runAt);
    return Number.isNaN(dt.getTime()) ? trigger.runAt : dt.toLocaleString(locale === "zh_CN" ? "zh-CN" : "en-US");
  }
  try {
    return cronstrue.toString(trigger.expr, { locale, use24HourTimeFormat: true });
  } catch {
    return trigger.expr;
  }
}

/** Validate a 5-field cron or one-shot trigger using `croner` (with timezone-calibrated `chrono-node` fallback) and return its next run ISO timestamp. */
export function validateAndPreviewTrigger(
  trigger: ScheduleTrigger,
  options?: { timezone?: string; referenceDate?: Date },
): string | null {
  if (trigger.type === "cron") {
    const expr = trigger.expr.trim();
    const fields = expr.split(/\s+/);
    if (fields.length === 6) {
      throw new UserFacingError(
        `无效的 Cron 表达式「${expr}」：禁止使用 6 段秒级 Cron，请改用标准 5 段分钟级 Cron（分 时 日 月 周）。`,
      );
    }
    if (fields.length !== 5) {
      throw new UserFacingError(
        `无效的 Cron 表达式「${expr}」：仅支持标准 5 段分钟级 Cron（分 时 日 月 周）。`,
      );
    }
    try {
      const probe = new Cron(expr, {
        timezone: trigger.timezone || options?.timezone || "Asia/Shanghai",
        paused: true,
      });
      const next = probe.nextRun()?.toISOString() ?? null;
      probe.stop();
      return next;
    } catch (error) {
      throw new UserFacingError(
        `无效的 Cron 表达式「${trigger.expr}」：${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  const timezone = options?.timezone?.trim() || "Asia/Shanghai";
  const targetDate = parseIsoWithTimeZone(trigger.runAt, timezone) ?? new Date(trigger.runAt);
  if (!Number.isNaN(targetDate.getTime())) {
    return targetDate.toISOString();
  }
  const natural = parseNaturalDateInTimeZone(trigger.runAt, options?.referenceDate ?? new Date(), timezone);
  if (natural && !Number.isNaN(natural.getTime())) {
    return natural.toISOString();
  }
  throw new UserFacingError(`无效的一次性时间格式「${trigger.runAt}」，请使用 ISO 8601 时间或自然语言时间。`);
}

interface PendingCatchUp {
  entry: ScheduleEntry;
  slotAtMs: number;
}

export class Scheduler {
  private readonly path: string;
  private readonly db?: RuntimeDb;
  private readonly deferCatchUp: boolean;
  private readonly execute: (entry: ScheduleEntry, meta: ScheduleExecutionMeta) => Promise<ScheduleRunOutcome>;
  private readonly onChange: (connectionId: string, reason: string) => void;
  private readonly onRunComplete: (event: ScheduleRunCompleteEvent) => void;
  private readonly onCircuitOpen?: (entry: ScheduleEntry, detail: string) => void | Promise<void>;
  private readonly onCrashedRunsReaped?: (runs: ReapedScheduleRun[]) => void | Promise<void>;
  private readonly log: (level: "info" | "warn" | "error", message: string) => void;
  private readonly now: () => number;
  private readonly chain = new WriteChain();
  private readonly jobs = new Map<string, Cron>();
  private readonly catchUpTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly pendingCatchUps = new Map<string, PendingCatchUp>();
  private readonly readyConnections = new Set<string>();
  private readonly runningIds = new Set<string>();
  private readonly consecutiveErrorCounts = new Map<string, number>();
  private catchUpFallbackTimer: ReturnType<typeof setTimeout> | null = null;
  private entries: ScheduleEntry[] = [];
  private started = false;
  private stopped = false;
  private readonly misfireWindowMs: number;
  private readonly cronMisfireWindowMs: number;
  private readonly catchUpDelayMs: number;
  private readonly readyCatchUpDelayMs: number;
  private readonly catchUpFallbackTimeoutMs: number;
  private readonly circuitBreakerThreshold: number;

  constructor(options: {
    path?: string;
    db?: RuntimeDb;
    deferCatchUp?: boolean;
    execute: (entry: ScheduleEntry, meta: ScheduleExecutionMeta) => Promise<ScheduleRunOutcome>;
    onChange?: (connectionId: string, reason: string) => void;
    onRunComplete?: (event: ScheduleRunCompleteEvent) => void;
    onCircuitOpen?: (entry: ScheduleEntry, detail: string) => void | Promise<void>;
    onCrashedRunsReaped?: (runs: ReapedScheduleRun[]) => void | Promise<void>;
    log?: (level: "info" | "warn" | "error", message: string) => void;
    catchUpDelayMs?: number;
    misfireWindowMs?: number;
    cronMisfireWindowMs?: number;
    catchUpFallbackTimeoutMs?: number;
    circuitBreakerThreshold?: number;
    now?: () => number;
  }) {
    this.path = options.path ?? schedulesPath();
    this.db = options.db;
    this.deferCatchUp = Boolean(options.deferCatchUp);
    this.execute = options.execute;
    this.onChange = options.onChange ?? (() => {});
    this.onRunComplete = options.onRunComplete ?? (() => {});
    this.onCircuitOpen = options.onCircuitOpen;
    this.onCrashedRunsReaped = options.onCrashedRunsReaped;
    this.log = options.log ?? (() => {});
    this.now = options.now ?? Date.now;
    this.misfireWindowMs = Math.max(1_000, options.misfireWindowMs ?? DEFAULT_ONCE_MISFIRE_WINDOW_MS);
    this.cronMisfireWindowMs = Math.max(1_000, options.cronMisfireWindowMs ?? DEFAULT_CRON_MISFIRE_WINDOW_MS);
    this.catchUpDelayMs = options.catchUpDelayMs ?? 5_000;
    this.readyCatchUpDelayMs = options.catchUpDelayMs !== undefined ? Math.min(options.catchUpDelayMs, 1_500) : 1_500;
    this.catchUpFallbackTimeoutMs = Math.max(50, options.catchUpFallbackTimeoutMs ?? DEFAULT_CATCHUP_FALLBACK_TIMEOUT_MS);
    this.circuitBreakerThreshold = Math.max(1, Math.round(options.circuitBreakerThreshold ?? DEFAULT_CIRCUIT_BREAKER_THRESHOLD));
  }

  private hydrateConsecutiveErrors(): void {
    this.consecutiveErrorCounts.clear();
    if (!this.db) return;
    const raw = this.db.getMeta(SCHEDULE_CONSECUTIVE_ERRORS_META_KEY);
    if (!raw) return;
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        for (const [id, count] of Object.entries(parsed)) {
          if (typeof count === "number" && Number.isInteger(count) && count > 0) {
            this.consecutiveErrorCounts.set(id, count);
          }
        }
      }
    } catch {
      // ignore malformed meta
    }
  }

  private persistConsecutiveErrorsSync(): void {
    if (!this.db) return;
    const obj: Record<string, number> = {};
    for (const [id, count] of this.consecutiveErrorCounts.entries()) {
      if (count > 0) obj[id] = count;
    }
    this.db.setMeta(SCHEDULE_CONSECUTIVE_ERRORS_META_KEY, JSON.stringify(obj));
  }

  async load(): Promise<void> {
    if (this.stopped) return;

    if (this.db) {
      // Boot Reaper: harvest any `running` schedule runs interrupted by a prior hard kill
      const reapedFinishedAt = new Date(this.now()).toISOString();
      const reaped = this.db.reapCrashedScheduleRuns(reapedFinishedAt);

      this.hydrateConsecutiveErrors();

      const rawRows = this.db.listSchedulesRaw();
      const parsed: ScheduleEntry[] = [];
      for (const raw of rawRows) {
        try {
          const result = scheduleEntrySchema.safeParse(JSON.parse(raw));
          if (result.success) {
            parsed.push(result.data);
          } else {
            this.log("warn", `跳过损坏的 SQLite 定时任务记录：${result.error.message}`);
          }
        } catch (error) {
          this.log("warn", `跳过无法解析的 SQLite 定时任务 JSON：${error instanceof Error ? error.message : String(error)}`);
        }
      }
      if (rawRows.length === 0 && !this.db.getMeta("schedules_migrated")) {
        const legacy = await readJson(this.path, scheduleStoreSchema.parse).catch((error) => {
          this.log("warn", `读取旧版 schedules.json 失败，已跳过自动导入：${error instanceof Error ? error.message : String(error)}`);
          return undefined;
        });
        if (this.stopped) return;
        if (legacy?.schedules.length) {
          this.entries = legacy.schedules;
          await this.chain.run(async () => {
            for (const entry of this.entries) {
              this.db!.upsertScheduleRaw({
                id: entry.id,
                connectionId: entry.connectionId,
                json: JSON.stringify(entry),
                updatedAt: entry.updatedAt,
              });
            }
          });
          this.log("info", `已从旧版 schedules.json 自动导入 ${this.entries.length} 条定时任务到 SQLite`);
        } else {
          this.entries = [];
          this.db.setMeta("schedules_migrated", "1");
        }
      } else {
        this.entries = parsed;
      }

      if (reaped.length > 0) {
        // Sync reaped interrupted runs back onto matching schedule entries (memory + SQLite)
        // so interrupted `once` jobs compute `:retry1` instead of colliding on the original slotKey.
        const updatedEntries: ScheduleEntry[] = [];
        const reapedBySchedule = new Map<string, ReapedScheduleRun>();
        for (const run of reaped) {
          reapedBySchedule.set(run.scheduleId, run);
        }
        let errorCountsChanged = false;
        for (const [scheduleId, run] of reapedBySchedule.entries()) {
          const entry = this.entries.find((item) => item.id === scheduleId);
          if (!entry) continue;
          const finishedAt = run.finishedAt ?? reapedFinishedAt;
          const finishedMs = Date.parse(finishedAt);
          const existingLastMs = entry.lastRunAt ? Date.parse(entry.lastRunAt) : Number.NaN;
          if (!entry.lastRunAt || Number.isNaN(existingLastMs) || (!Number.isNaN(finishedMs) && existingLastMs < finishedMs)) {
            entry.lastStatus = "error";
            entry.lastRunAt = finishedAt;
            entry.lastError = "进程重启中断，原运行已被收割";
            entry.updatedAt = finishedAt;
            const nextErrors = (this.consecutiveErrorCounts.get(entry.id) ?? 0) + 1;
            this.consecutiveErrorCounts.set(entry.id, nextErrors);
            errorCountsChanged = true;
            updatedEntries.push({ ...entry });
          }
        }
        if (updatedEntries.length > 0 || errorCountsChanged) {
          await this.chain.run(async () => {
            for (const snap of updatedEntries) {
              this.db!.upsertScheduleRaw({
                id: snap.id,
                connectionId: snap.connectionId,
                json: JSON.stringify(snap),
                updatedAt: snap.updatedAt,
              });
            }
            if (errorCountsChanged) {
              this.persistConsecutiveErrorsSync();
            }
          });
        }

        this.log(
          "warn",
          `启动收割 ${reaped.length} 条上次进程中断残留的定时任务运行记录：${reaped.map((r) => `${r.scheduleName}(${r.id})`).join(", ")}`,
        );
        try {
          await this.onCrashedRunsReaped?.(reaped);
        } catch (error) {
          this.log("warn", `onCrashedRunsReaped 回调异常：${error instanceof Error ? error.message : String(error)}`);
        }
      }
    } else {
      const stored = await readJson(this.path, scheduleStoreSchema.parse);
      this.entries = stored?.schedules ?? [];
    }

    if (this.stopped) return;

    this.started = true;
    for (const entry of this.entries) {
      this.arm(entry, { allowCatchUp: true });
    }
    if (this.deferCatchUp && this.pendingCatchUps.size > 0) {
      this.armCatchUpFallbackTimer();
    }
  }

  /** Stop all cron jobs and timers synchronously, then await pending persistence writes. */
  stop(): Promise<void> {
    this.stopped = true;
    this.started = false;
    for (const job of this.jobs.values()) {
      job.stop();
    }
    this.jobs.clear();
    for (const timer of this.catchUpTimers.values()) {
      clearTimeout(timer);
    }
    this.catchUpTimers.clear();
    this.pendingCatchUps.clear();
    this.readyConnections.clear();
    if (this.catchUpFallbackTimer) {
      clearTimeout(this.catchUpFallbackTimer);
      this.catchUpFallbackTimer = null;
    }
    this.consecutiveErrorCounts.clear();
    return this.chain.drain();
  }

  /** Wait for all queued persistence operations to settle before closing SQLite. */
  drain(): Promise<void> {
    return this.chain.drain();
  }

  private isCatchUpStillEligible(current: ScheduleEntry, slotAtMs: number): boolean {
    if (!current.enabled) return false;
    if ((this.consecutiveErrorCounts.get(current.id) ?? 0) >= this.circuitBreakerThreshold && !current.managed) {
      return false;
    }
    if (current.trigger.type === "once") {
      return current.lastStatus !== "ok";
    }
    if (current.kind === "heartbeat") return false;
    const lastRunMs = current.lastRunAt ? Date.parse(current.lastRunAt) : Number.NaN;
    return Number.isNaN(lastRunMs) || lastRunMs < slotAtMs;
  }

  /** Notify scheduler that a channel connection is ready to receive deferred missed catchups. */
  notifyConnectionReady(connectionId: string): void {
    this.readyConnections.add(connectionId);
    if (!this.started) return;
    for (const [id, pending] of [...this.pendingCatchUps.entries()]) {
      if (pending.entry.connectionId !== connectionId) continue;
      this.pendingCatchUps.delete(id);
      const current = this.entries.find((item) => item.id === id);
      if (!current || !this.isCatchUpStillEligible(current, pending.slotAtMs)) continue;
      this.log("info", `通道已就绪，触发补发定时任务「${current.name}」`);
      this.scheduleCatchUp(current, this.readyCatchUpDelayMs, pending.slotAtMs);
    }
    if (this.pendingCatchUps.size === 0 && this.catchUpFallbackTimer) {
      clearTimeout(this.catchUpFallbackTimer);
      this.catchUpFallbackTimer = null;
    }
  }

  /** Flush any remaining deferred missed catchups (e.g. safety fallback for connections that never signaled ready). */
  flushDeferredCatchUps(): void {
    if (this.catchUpFallbackTimer) {
      clearTimeout(this.catchUpFallbackTimer);
      this.catchUpFallbackTimer = null;
    }
    if (!this.started) {
      this.pendingCatchUps.clear();
      return;
    }
    for (const [id, pending] of [...this.pendingCatchUps.entries()]) {
      this.pendingCatchUps.delete(id);
      const current = this.entries.find((item) => item.id === id);
      if (!current || !this.isCatchUpStillEligible(current, pending.slotAtMs)) continue;
      this.log("info", `兜底补发延迟的定时任务「${current.name}」`);
      this.scheduleCatchUp(current, this.readyCatchUpDelayMs, pending.slotAtMs);
    }
  }

  private armCatchUpFallbackTimer(): void {
    if (this.catchUpFallbackTimer) {
      clearTimeout(this.catchUpFallbackTimer);
      this.catchUpFallbackTimer = null;
    }
    if (!this.started || !this.deferCatchUp || this.pendingCatchUps.size === 0) return;
    const timer = setTimeout(() => {
      this.catchUpFallbackTimer = null;
      this.flushDeferredCatchUps();
    }, this.catchUpFallbackTimeoutMs);
    timer.unref?.();
    this.catchUpFallbackTimer = timer;
  }

  private scheduleCatchUp(entry: ScheduleEntry, delayMs: number, slotAtMs: number): void {
    if (this.catchUpTimers.has(entry.id)) return;
    const timer = setTimeout(() => {
      this.catchUpTimers.delete(entry.id);
      void this.triggerRun(entry.id, "catchup", slotAtMs);
    }, delayMs);
    timer.unref?.();
    this.catchUpTimers.set(entry.id, timer);
  }

  private enqueueCatchUp(entry: ScheduleEntry, slotAtMs: number, overdueMs: number): void {
    const overdueSec = Math.max(0, Math.round(overdueMs / 1000));
    if (this.deferCatchUp && !this.readyConnections.has(entry.connectionId)) {
      this.log("info", `定时任务「${entry.name}」在休眠/重启期间错过触发点（延迟 ${overdueSec}s），等待通道就绪后补发`);
      this.pendingCatchUps.set(entry.id, { entry, slotAtMs });
      if (!this.catchUpFallbackTimer) {
        this.armCatchUpFallbackTimer();
      }
    } else {
      this.log("info", `定时任务「${entry.name}」在休眠/重启期间错过触发点（延迟 ${overdueSec}s），立即补发`);
      this.scheduleCatchUp(entry, this.deferCatchUp ? this.readyCatchUpDelayMs : this.catchUpDelayMs, slotAtMs);
    }
  }

  list(connectionId?: string): ScheduleEntry[] {
    const filtered = connectionId
      ? this.entries.filter((entry) => entry.connectionId === connectionId)
      : this.entries;
    return filtered.map((entry) => ({
      ...entry,
      nextRunAt: this.computeNextRun(entry),
    }));
  }

  get(id: string): ScheduleEntry | undefined {
    const found = this.entries.find((entry) => entry.id === id);
    return found ? { ...found, nextRunAt: this.computeNextRun(found) } : undefined;
  }

  private computeNextRun(entry: ScheduleEntry): string | null {
    if (!entry.enabled) return null;
    const live = this.jobs.get(entry.id);
    if (live) return live.nextRun()?.toISOString() ?? null;
    if (entry.trigger.type === "once") {
      if (this.catchUpTimers.has(entry.id) || this.pendingCatchUps.has(entry.id)) return entry.trigger.runAt;
      const dt = new Date(entry.trigger.runAt);
      if (Number.isNaN(dt.getTime()) || dt.getTime() <= this.now()) return null;
      return dt.toISOString();
    }
    try {
      return validateAndPreviewTrigger(entry.trigger);
    } catch {
      return null;
    }
  }

  private disarm(id: string): void {
    const existing = this.jobs.get(id);
    if (existing) {
      existing.stop();
      this.jobs.delete(id);
    }
    const timer = this.catchUpTimers.get(id);
    if (timer) {
      clearTimeout(timer);
      this.catchUpTimers.delete(id);
    }
    this.pendingCatchUps.delete(id);
  }

  private arm(entry: ScheduleEntry, options?: { allowCatchUp?: boolean }): void {
    this.disarm(entry.id);
    if (!this.started || !entry.enabled) return;
    const allowCatchUp = options?.allowCatchUp === true;

    const nowMs = this.now();

    if (entry.trigger.type === "once") {
      const target = new Date(entry.trigger.runAt);
      if (Number.isNaN(target.getTime())) {
        return;
      }
      const overdueMs = nowMs - target.getTime();
      if (overdueMs >= 0) {
        // Catch up unexecuted or previously-failed one-shot reminders missed within 24h (bounded by circuit breaker).
        const consecutiveErrors = this.consecutiveErrorCounts.get(entry.id) ?? 0;
        if (
          entry.lastStatus !== "ok" &&
          overdueMs <= this.misfireWindowMs &&
          consecutiveErrors < this.circuitBreakerThreshold
        ) {
          this.enqueueCatchUp(entry, target.getTime(), overdueMs);
        }
        return;
      }
      const job = new Cron(
        target,
        {
          protect: (protectedJob) => {
            this.log(
              "warn",
              `一次性定时任务「${entry.name}」触发重叠保护，已跳过重复执行（next=${protectedJob.nextRun()?.toISOString() ?? "-"}）`,
            );
          },
          catch: (err) => {
            this.log(
              "error",
              `一次性定时任务「${entry.name}」Croner 调度回调未捕获异常：${err instanceof Error ? err.message : String(err)}`,
            );
          },
        },
        () => {
          void this.triggerRun(entry.id, "auto", target.getTime());
        },
      );
      this.jobs.set(entry.id, job);
      return;
    }

    const expr = entry.trigger.expr.trim();
    if (expr.split(/\s+/).length !== 5) {
      this.log("warn", `定时任务「${entry.name}」仅允许标准 5 段 Cron 表达式，已跳过加载：${expr}`);
      return;
    }

    try {
      const job = new Cron(
        expr,
        {
          timezone: entry.trigger.timezone || "Asia/Shanghai",
          protect: (protectedJob) => {
            this.log(
              "warn",
              `定时任务「${entry.name}」触发重叠保护（上次执行尚未结束，已跳过本次 tick；next=${protectedJob.nextRun()?.toISOString() ?? "-"}）`,
            );
          },
          catch: (err) => {
            this.log(
              "error",
              `定时任务「${entry.name}」Croner 调度回调未捕获异常：${err instanceof Error ? err.message : String(err)}`,
            );
          },
        },
        () => {
          void this.triggerRun(entry.id, "auto", this.now());
        },
      );
      this.jobs.set(entry.id, job);

      // Cron 15-minute misfire coalescing catch-up (only on startup load, skip heartbeat)
      if (allowCatchUp && entry.kind !== "heartbeat") {
        const prevRun = job.previousRuns(1, new Date(nowMs + 1_000))[0];
        if (prevRun) {
          const prevMs = prevRun.getTime();
          const overdueMs = nowMs - prevMs;
          const createdMs = Date.parse(entry.createdAt);
          const lastRunMs = entry.lastRunAt ? Date.parse(entry.lastRunAt) : Number.NaN;
          const existedAtSlot = Number.isNaN(createdMs) || prevMs >= createdMs;
          const notYetRunForSlot = Number.isNaN(lastRunMs) || lastRunMs < prevMs;
          if (overdueMs >= 0 && overdueMs <= this.cronMisfireWindowMs && existedAtSlot && notYetRunForSlot) {
            this.enqueueCatchUp(entry, prevMs, overdueMs);
          }
        }
      }
    } catch (error) {
      this.log("warn", `定时任务「${entry.name}」调度表达式无效：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private persistUpsert(entry: ScheduleEntry): Promise<void> {
    const snapshot = { ...entry };
    return this.chain.run(async () => {
      if (this.db) {
        this.db.upsertScheduleRaw({
          id: snapshot.id,
          connectionId: snapshot.connectionId,
          json: JSON.stringify(snapshot),
          updatedAt: snapshot.updatedAt,
        });
        return;
      }
      await atomicWrite(this.path, { version: 1, schedules: this.entries });
    });
  }

  private persistDelete(id: string): Promise<void> {
    return this.chain.run(async () => {
      if (this.db) {
        this.db.deleteScheduleRaw(id);
        this.db.deleteScheduleRuns(id);
        this.persistConsecutiveErrorsSync();
        return;
      }
      await atomicWrite(this.path, { version: 1, schedules: this.entries });
    });
  }

  private persistDeleteForConnection(connectionId: string, removedIds: string[]): Promise<void> {
    return this.chain.run(async () => {
      if (this.db) {
        this.db.deleteSchedulesForConnection(connectionId);
        for (const id of removedIds) {
          this.db.deleteScheduleRuns(id);
        }
        this.persistConsecutiveErrorsSync();
        return;
      }
      await atomicWrite(this.path, { version: 1, schedules: this.entries });
    });
  }

  async upsert(input: UpsertScheduleInput): Promise<ScheduleEntry> {
    const normalizedTrigger: ScheduleTrigger =
      input.trigger.type === "once"
        ? { type: "once", runAt: validateAndPreviewTrigger(input.trigger) ?? input.trigger.runAt }
        : input.trigger;
    const nextRunAt = validateAndPreviewTrigger(normalizedTrigger);
    const now = new Date(this.now()).toISOString();
    const id = input.id?.trim() || `sched_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const existingIndex = this.entries.findIndex((entry) => entry.id === id);
    const existing = existingIndex >= 0 ? this.entries[existingIndex] : undefined;
    if (existing && existing.connectionId !== input.connectionId) {
      throw new UserFacingError("不允许跨机器人覆盖已有的定时任务 ID。");
    }

    const entry = scheduleEntrySchema.parse({
      id,
      connectionId: input.connectionId,
      chatId: input.chatId !== undefined ? input.chatId : (existing?.chatId ?? null),
      name: input.name.trim(),
      kind: input.kind,
      trigger: normalizedTrigger,
      payload: input.payload !== undefined ? input.payload : (existing?.payload ?? ""),
      enabled: input.enabled !== undefined ? input.enabled : (existing?.enabled ?? true),
      managed: input.managed !== undefined ? input.managed : (existing?.managed ?? false),
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
      lastRunAt: existing?.lastRunAt ?? null,
      lastStatus: existing?.lastStatus ?? null,
      lastError: existing?.lastError ?? null,
      lastOutputPreview: existing?.lastOutputPreview ?? null,
      nextRunAt: (input.enabled ?? existing?.enabled ?? true) ? nextRunAt : null,
    });

    // Re-enabling a paused/circuit-broken schedule resets its consecutive error counter
    if (existing && !existing.enabled && entry.enabled) {
      this.consecutiveErrorCounts.delete(entry.id);
      this.persistConsecutiveErrorsSync();
    }

    if (existingIndex >= 0) {
      this.entries[existingIndex] = entry;
    } else {
      this.entries.push(entry);
    }
    this.arm(entry, { allowCatchUp: false });
    entry.nextRunAt = this.computeNextRun(entry);
    await this.persistUpsert(entry);
    this.onChange(entry.connectionId, "schedule_updated");
    return { ...entry };
  }

  async remove(id: string): Promise<boolean> {
    const index = this.entries.findIndex((entry) => entry.id === id);
    if (index < 0) return false;
    const [removed] = this.entries.splice(index, 1);
    this.disarm(id);
    this.consecutiveErrorCounts.delete(id);
    await this.persistDelete(id);
    if (removed) this.onChange(removed.connectionId, "schedule_deleted");
    return true;
  }

  async removeForConnection(connectionId: string): Promise<void> {
    const toRemove = this.entries.filter((entry) => entry.connectionId === connectionId);
    if (!toRemove.length) return;
    const removedIds: string[] = [];
    for (const entry of toRemove) {
      this.disarm(entry.id);
      this.consecutiveErrorCounts.delete(entry.id);
      removedIds.push(entry.id);
    }
    this.entries = this.entries.filter((entry) => entry.connectionId !== connectionId);
    await this.persistDeleteForConnection(connectionId, removedIds);
    this.onChange(connectionId, "schedule_deleted");
  }

  /** Keep each bot's built-in nightly memory consolidation schedule aligned with `bot.memory`. */
  async syncManagedConsolidation(connection: Connection, hasSpace: boolean): Promise<void> {
    const id = managedConsolidationId(connection.id);
    const bot = resolveBotConfig(connection.bot);
    const cronExpr = bot.memory.consolidationCron.trim();
    const shouldExist = connection.enabled && bot.memory.enabled && Boolean(cronExpr) && hasSpace;

    if (!shouldExist) {
      const existing = this.entries.find((entry) => entry.id === id);
      if (existing) await this.remove(id);
      return;
    }

    const existing = this.entries.find((entry) => entry.id === id);
    if (
      existing &&
      existing.trigger.type === "cron" &&
      existing.trigger.expr === cronExpr &&
      existing.trigger.timezone === bot.memory.timezone
    ) {
      // Respect user pause/resume state when cron & timezone have not changed.
      return;
    }

    try {
      await this.upsert({
        id,
        connectionId: connection.id,
        chatId: null,
        name: "每日记忆整理",
        kind: "memory_consolidate",
        trigger: { type: "cron", expr: cronExpr, timezone: bot.memory.timezone || "Asia/Shanghai" },
        payload: "",
        enabled: existing ? existing.enabled : true,
        managed: true,
      });
    } catch (error) {
      this.log("warn", `同步夜间记忆整理计划失败（${connection.name}）：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  async runNow(id: string): Promise<{ ok: boolean; status: "ok" | "error" | "skipped"; delivered: boolean; detail: string | null }> {
    const entry = this.entries.find((item) => item.id === id);
    if (!entry) throw new UserFacingError("定时任务不存在。");
    return this.triggerRun(id, "manual");
  }

  private computeSlotKey(
    entry: ScheduleEntry,
    triggerSource: "auto" | "manual" | "catchup",
    startedMs: number,
    scheduledSlotMs?: number,
  ): string | null {
    if (triggerSource === "manual") return null;
    let baseMs = scheduledSlotMs;
    if (baseMs === undefined) {
      if (entry.trigger.type === "once") {
        const parsed = Date.parse(entry.trigger.runAt);
        baseMs = Number.isNaN(parsed) ? startedMs : parsed;
      } else {
        baseMs = startedMs;
      }
    }
    const slotIso = formatSlotMinuteIso(baseMs);
    if (entry.trigger.type === "once" && triggerSource === "catchup" && entry.lastStatus === "error") {
      const retryAttempt = Math.max(1, this.consecutiveErrorCounts.get(entry.id) ?? 1);
      return `${entry.id}:${slotIso}:retry${retryAttempt}`;
    }
    return `${entry.id}:${slotIso}`;
  }

  private async triggerRun(
    id: string,
    triggerSource: "auto" | "manual" | "catchup",
    scheduledSlotMs?: number,
  ): Promise<{ ok: boolean; status: "ok" | "error" | "skipped"; delivered: boolean; detail: string | null }> {
    const index = this.entries.findIndex((item) => item.id === id);
    if (index < 0) return { ok: false, status: "skipped", delivered: false, detail: "任务不存在" };
    if (this.runningIds.has(id)) {
      return { ok: false, status: "skipped", delivered: false, detail: "任务正在执行中，已跳过重叠触发" };
    }
    const snapshot = { ...this.entries[index]! };
    const runId = randomUUID();
    const startedMs = this.now();
    const startedAt = new Date(startedMs).toISOString();
    const slotKey = this.computeSlotKey(snapshot, triggerSource, startedMs, scheduledSlotMs);

    // Claim idempotent execution slot in SQLite BEFORE running to prevent duplicate dispatch across restarts/overlaps
    if (this.db) {
      const claimed = this.db.tryClaimScheduleSlot({
        id: runId,
        scheduleId: snapshot.id,
        botId: snapshot.connectionId,
        scheduleName: snapshot.name,
        kind: snapshot.kind,
        triggerSource,
        slotKey,
        startedAt,
      });
      if (!claimed) {
        this.log("info", `定时任务「${snapshot.name}」槽位 ${slotKey} 已被执行过，幂等跳过`);
        return { ok: true, status: "skipped", delivered: false, detail: `槽位已执行，幂等跳过（${slotKey}）` };
      }
    }

    this.runningIds.add(id);
    let status: "ok" | "error" | "skipped" = "ok";
    let delivered = false;
    let detail: string | null = null;
    let preview: string | null = null;
    let errorClass: string | null = null;
    let agentId: string | null = null;

    try {
      const outcome = await this.execute(snapshot, { runId, triggerSource, slotKey });
      status = outcome.status;
      delivered = Boolean(outcome.delivered);
      detail = outcome.detail ?? null;
      preview = outcome.preview ?? outcome.detail ?? null;
      errorClass = outcome.errorClass ?? null;
      agentId = outcome.agentId ?? null;
    } catch (error) {
      status = "error";
      delivered = false;
      detail = error instanceof Error ? error.message : String(error);
      this.log("error", `定时任务「${snapshot.name}」执行失败：${detail}`);
    } finally {
      this.runningIds.delete(id);
    }

    const finishedMs = this.now();
    const durationMs = Math.max(0, finishedMs - startedMs);
    if (this.db) {
      this.db.finishScheduleRun(runId, {
        status,
        delivered,
        detail,
        outputPreview: preview,
        durationMs,
        errorClass,
        agentId,
        finishedAt: new Date(finishedMs).toISOString(),
      });
    }

    if (!this.started && triggerSource !== "manual") {
      return { ok: status === "ok", status, delivered, detail };
    }

    let consecutiveErrors = this.consecutiveErrorCounts.get(id) ?? 0;
    if (status === "error") {
      consecutiveErrors += 1;
      this.consecutiveErrorCounts.set(id, consecutiveErrors);
      this.persistConsecutiveErrorsSync();
    } else if (status === "ok") {
      consecutiveErrors = 0;
      if (this.consecutiveErrorCounts.delete(id)) {
        this.persistConsecutiveErrorsSync();
      }
    }

    let circuitOpened = false;
    let circuitDetail = "";
    let circuitEntrySnapshot: ScheduleEntry | null = null;

    const currentIdx = this.entries.findIndex((item) => item.id === id);
    if (currentIdx >= 0) {
      const current = this.entries[currentIdx]!;
      current.lastRunAt = startedAt;
      current.lastStatus = status;
      current.lastError = status === "error" ? (detail ?? "").slice(0, 1_000) : null;
      current.lastOutputPreview = preview ? preview.slice(0, 500) : null;
      current.updatedAt = new Date(this.now()).toISOString();

      // Auto-disable one-shot triggers once completed or on PERMANENT delivery error
      // (transient failures stay enabled so retries/circuit-breaker can recover; failed content is preserved in Outbox DLQ).
      if (
        current.trigger.type === "once" &&
        (status === "ok" || errorClass === "PERMANENT") &&
        snapshot.trigger.type === "once" &&
        current.trigger.runAt === snapshot.trigger.runAt
      ) {
        current.enabled = false;
        this.disarm(current.id);
      } else if (
        status === "error" &&
        consecutiveErrors >= this.circuitBreakerThreshold &&
        !current.managed &&
        current.enabled
      ) {
        circuitOpened = true;
        current.enabled = false;
        this.disarm(current.id);
        circuitDetail = `已连续失败 ${consecutiveErrors} 次自动熔断暂停（最近错误：${(detail ?? "未知错误").slice(0, 300)}）`;
        current.lastError = circuitDetail.slice(0, 1_000);
        circuitEntrySnapshot = { ...current };
        this.log("warn", `定时任务「${current.name}」${circuitDetail}`);
      }

      current.nextRunAt = this.computeNextRun(current);
      await this.persistUpsert(current).catch(() => {});
      this.onChange(current.connectionId, circuitOpened ? "schedule_circuit_open" : "schedule_ran");
    }

    if (circuitOpened && circuitEntrySnapshot && this.onCircuitOpen) {
      try {
        await this.onCircuitOpen(circuitEntrySnapshot, circuitDetail);
      } catch (error) {
        this.log("warn", `onCircuitOpen 回调异常：${error instanceof Error ? error.message : String(error)}`);
      }
    }

    try {
      this.onRunComplete({
        runId,
        entry: snapshot,
        triggerSource,
        status,
        delivered,
        detail: circuitOpened ? circuitDetail : detail,
        preview,
        durationMs,
        startedAt,
        consecutiveErrors,
        ...(circuitOpened ? { circuitOpened: true } : {}),
        persistedInDb: Boolean(this.db),
      });
    } catch {
      // ignore observer errors
    }

    return { ok: status !== "error", status, delivered, detail: circuitOpened ? circuitDetail : detail };
  }
}
