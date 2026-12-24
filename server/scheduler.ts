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
import type { RuntimeDb } from "./runtime-db.ts";

const scheduleStoreSchema = z
  .object({
    version: z.literal(1).default(1),
    schedules: z.array(scheduleEntrySchema).default([]),
  })
  .strict();

export interface ScheduleRunOutcome {
  status: "ok" | "error" | "skipped";
  delivered?: boolean;
  detail?: string | null;
  preview?: string | null;
}

export interface ScheduleRunCompleteEvent {
  entry: ScheduleEntry;
  triggerSource: "auto" | "manual" | "catchup";
  status: "ok" | "error" | "skipped";
  delivered: boolean;
  detail: string | null;
  preview: string | null;
  durationMs: number;
  startedAt: string;
  consecutiveErrors: number;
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

/**
 * Parse a natural language date/time expression (Chinese or English) into a one-shot
 * ISO 8601 `ScheduleTrigger` using `chrono-node`, or validate a 5-field cron expression via `croner`.
 */
export function parseNaturalTrigger(
  expression: string,
  options?: { timezone?: string; referenceDate?: Date },
): ScheduleTrigger {
  const trimmed = expression.trim();
  if (!trimmed) {
    throw new UserFacingError("请提供时间或 Cron 表达式。");
  }

  // 1. Standard 5- or 6-field Cron expression
  const fields = trimmed.split(/\s+/);
  if (fields.length === 5 || fields.length === 6) {
    try {
      const probe = new Cron(trimmed, { timezone: options?.timezone || "Asia/Shanghai", paused: true });
      probe.stop();
      return { type: "cron", expr: trimmed, timezone: options?.timezone || "Asia/Shanghai" };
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

  // 2. ISO 8601 direct timestamp
  const direct = new Date(trimmed);
  if (!Number.isNaN(direct.getTime()) && /^\d{4}-\d{2}-\d{2}/.test(trimmed)) {
    return { type: "once", runAt: direct.toISOString() };
  }

  // 3. Natural language date/time powered by `chrono-node` (zh first, then en)
  const ref = options?.referenceDate ?? new Date();
  const parsed =
    chrono.zh.parseDate(trimmed, ref, { forwardDate: true }) ??
    chrono.en.parseDate(trimmed, ref, { forwardDate: true });
  if (parsed && !Number.isNaN(parsed.getTime())) {
    return { type: "once", runAt: parsed.toISOString() };
  }

  throw new UserFacingError(`无法解析时间表达式「${trimmed}」，请使用 Cron（如 0 9 * * 1-5）、ISO 时间或自然语言（如「明天上午9点」「in 30 minutes」）。`);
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

/** Validate a cron or one-shot trigger using `croner` (with `chrono-node` fallback for NL once expressions) and return its next run ISO timestamp. */
export function validateAndPreviewTrigger(trigger: ScheduleTrigger): string | null {
  if (trigger.type === "cron") {
    try {
      const probe = new Cron(trigger.expr, {
        timezone: trigger.timezone || "Asia/Shanghai",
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
  const targetDate = new Date(trigger.runAt);
  if (!Number.isNaN(targetDate.getTime())) {
    return targetDate.toISOString();
  }
  const natural =
    chrono.zh.parseDate(trigger.runAt, new Date(), { forwardDate: true }) ??
    chrono.en.parseDate(trigger.runAt, new Date(), { forwardDate: true });
  if (natural && !Number.isNaN(natural.getTime())) {
    return natural.toISOString();
  }
  throw new UserFacingError(`无效的一次性时间格式「${trigger.runAt}」，请使用 ISO 8601 时间或自然语言时间。`);
}

export class Scheduler {
  private readonly path: string;
  private readonly db?: RuntimeDb;
  private readonly deferCatchUp: boolean;
  private readonly execute: (entry: ScheduleEntry) => Promise<ScheduleRunOutcome>;
  private readonly onChange: (connectionId: string, reason: string) => void;
  private readonly onRunComplete: (event: ScheduleRunCompleteEvent) => void;
  private readonly log: (level: "info" | "warn" | "error", message: string) => void;
  private readonly chain = new WriteChain();
  private readonly jobs = new Map<string, Cron>();
  private readonly catchUpTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly pendingCatchUps = new Map<string, ScheduleEntry>();
  private readonly readyConnections = new Set<string>();
  private readonly runningIds = new Set<string>();
  private readonly consecutiveErrorCounts = new Map<string, number>();
  private catchUpFallbackTimer: ReturnType<typeof setTimeout> | null = null;
  private entries: ScheduleEntry[] = [];
  private started = false;
  private readonly misfireWindowMs = 24 * 60 * 60_000;
  private readonly catchUpDelayMs: number;
  private readonly readyCatchUpDelayMs: number;

  constructor(options: {
    path?: string;
    db?: RuntimeDb;
    deferCatchUp?: boolean;
    execute: (entry: ScheduleEntry) => Promise<ScheduleRunOutcome>;
    onChange?: (connectionId: string, reason: string) => void;
    onRunComplete?: (event: ScheduleRunCompleteEvent) => void;
    log?: (level: "info" | "warn" | "error", message: string) => void;
    catchUpDelayMs?: number;
  }) {
    this.path = options.path ?? schedulesPath();
    this.db = options.db;
    this.deferCatchUp = Boolean(options.deferCatchUp);
    this.execute = options.execute;
    this.onChange = options.onChange ?? (() => {});
    this.onRunComplete = options.onRunComplete ?? (() => {});
    this.log = options.log ?? (() => {});
    this.catchUpDelayMs = options.catchUpDelayMs ?? 5_000;
    this.readyCatchUpDelayMs = options.catchUpDelayMs !== undefined ? Math.min(options.catchUpDelayMs, 1_500) : 1_500;
  }

  async load(): Promise<void> {
    if (this.db) {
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
        if (legacy?.schedules.length) {
          this.entries = legacy.schedules;
          await this.persist();
          this.log("info", `已从旧版 schedules.json 自动导入 ${this.entries.length} 条定时任务到 SQLite`);
        } else {
          this.entries = [];
        }
      } else {
        this.entries = parsed;
      }
    } else {
      const stored = await readJson(this.path, scheduleStoreSchema.parse);
      this.entries = stored?.schedules ?? [];
    }

    this.started = true;
    for (const entry of this.entries) {
      this.arm(entry);
    }
    if (this.deferCatchUp && this.pendingCatchUps.size > 0) {
      this.armCatchUpFallbackTimer();
    }
  }

  stop(): void {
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
  }

  /** Notify scheduler that a channel connection is ready to receive deferred missed one-shot catchups. */
  notifyConnectionReady(connectionId: string): void {
    this.readyConnections.add(connectionId);
    if (!this.started) return;
    for (const [id, entry] of [...this.pendingCatchUps.entries()]) {
      if (entry.connectionId !== connectionId) continue;
      this.pendingCatchUps.delete(id);
      const current = this.entries.find((item) => item.id === id);
      if (!current || !current.enabled || current.lastRunAt) continue;
      this.log("info", `通道已就绪，触发补发定时任务「${current.name}」`);
      this.scheduleCatchUp(current, this.readyCatchUpDelayMs);
    }
    if (this.pendingCatchUps.size === 0 && this.catchUpFallbackTimer) {
      clearTimeout(this.catchUpFallbackTimer);
      this.catchUpFallbackTimer = null;
    }
  }

  /** Flush any remaining deferred missed one-shot catchups (e.g. safety fallback for connections that never signaled ready). */
  flushDeferredCatchUps(): void {
    if (this.catchUpFallbackTimer) {
      clearTimeout(this.catchUpFallbackTimer);
      this.catchUpFallbackTimer = null;
    }
    if (!this.started) {
      this.pendingCatchUps.clear();
      return;
    }
    for (const [id] of [...this.pendingCatchUps.entries()]) {
      this.pendingCatchUps.delete(id);
      const current = this.entries.find((item) => item.id === id);
      if (!current || !current.enabled || current.lastRunAt) continue;
      this.log("info", `兜底补发延迟的定时任务「${current.name}」`);
      this.scheduleCatchUp(current, this.readyCatchUpDelayMs);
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
    }, 30_000);
    timer.unref?.();
    this.catchUpFallbackTimer = timer;
  }

  private scheduleCatchUp(entry: ScheduleEntry, delayMs: number): void {
    if (this.catchUpTimers.has(entry.id)) return;
    const timer = setTimeout(() => {
      this.catchUpTimers.delete(entry.id);
      void this.triggerRun(entry.id, "catchup");
    }, delayMs);
    timer.unref?.();
    this.catchUpTimers.set(entry.id, timer);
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
      if (Number.isNaN(dt.getTime()) || dt.getTime() <= Date.now()) return null;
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

  private arm(entry: ScheduleEntry): void {
    this.disarm(entry.id);
    if (!this.started || !entry.enabled) return;

    if (entry.trigger.type === "once") {
      const target = new Date(entry.trigger.runAt);
      if (Number.isNaN(target.getTime())) {
        return;
      }
      const overdueMs = Date.now() - target.getTime();
      if (overdueMs >= 0) {
        // Catch up unexecuted one-shot reminders missed during sleep/restart within 24h.
        if (!entry.lastRunAt && overdueMs <= this.misfireWindowMs) {
          if (this.deferCatchUp && !this.readyConnections.has(entry.connectionId)) {
            this.log("info", `定时任务「${entry.name}」在休眠/重启期间错过触发点（延迟 ${Math.round(overdueMs / 1000)}s），等待通道就绪后补发`);
            this.pendingCatchUps.set(entry.id, entry);
            if (!this.catchUpFallbackTimer) {
              this.armCatchUpFallbackTimer();
            }
          } else {
            this.log("info", `定时任务「${entry.name}」在休眠/重启期间错过触发点（延迟 ${Math.round(overdueMs / 1000)}s），立即补发`);
            this.scheduleCatchUp(entry, this.deferCatchUp ? this.readyCatchUpDelayMs : this.catchUpDelayMs);
          }
        }
        return;
      }
      const job = new Cron(target, { protect: true }, () => {
        void this.triggerRun(entry.id, "auto");
      });
      this.jobs.set(entry.id, job);
      return;
    }

    try {
      const job = new Cron(
        entry.trigger.expr,
        {
          timezone: entry.trigger.timezone || "Asia/Shanghai",
          protect: true,
        },
        () => {
          void this.triggerRun(entry.id, "auto");
        },
      );
      this.jobs.set(entry.id, job);
    } catch (error) {
      this.log("warn", `定时任务「${entry.name}」调度表达式无效：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private persist(): Promise<void> {
    return this.chain.run(async () => {
      if (this.db) {
        this.db.replaceSchedulesRaw(
          this.entries.map((entry) => ({
            id: entry.id,
            connectionId: entry.connectionId,
            json: JSON.stringify(entry),
            updatedAt: entry.updatedAt,
          })),
        );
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
    const now = new Date().toISOString();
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

    if (existingIndex >= 0) {
      this.entries[existingIndex] = entry;
    } else {
      this.entries.push(entry);
    }
    this.arm(entry);
    entry.nextRunAt = this.computeNextRun(entry);
    await this.persist();
    this.onChange(entry.connectionId, "schedule_updated");
    return { ...entry };
  }

  async remove(id: string): Promise<boolean> {
    const index = this.entries.findIndex((entry) => entry.id === id);
    if (index < 0) return false;
    const [removed] = this.entries.splice(index, 1);
    this.disarm(id);
    this.consecutiveErrorCounts.delete(id);
    await this.persist();
    if (removed) this.onChange(removed.connectionId, "schedule_deleted");
    return true;
  }

  async removeForConnection(connectionId: string): Promise<void> {
    const toRemove = this.entries.filter((entry) => entry.connectionId === connectionId);
    if (!toRemove.length) return;
    for (const entry of toRemove) {
      this.disarm(entry.id);
      this.consecutiveErrorCounts.delete(entry.id);
    }
    this.entries = this.entries.filter((entry) => entry.connectionId !== connectionId);
    await this.persist();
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

  private async triggerRun(
    id: string,
    triggerSource: "auto" | "manual" | "catchup",
  ): Promise<{ ok: boolean; status: "ok" | "error" | "skipped"; delivered: boolean; detail: string | null }> {
    const index = this.entries.findIndex((item) => item.id === id);
    if (index < 0) return { ok: false, status: "skipped", delivered: false, detail: "任务不存在" };
    if (this.runningIds.has(id)) {
      return { ok: false, status: "skipped", delivered: false, detail: "任务正在执行中，已跳过重叠触发" };
    }
    const snapshot = { ...this.entries[index]! };
    this.runningIds.add(id);
    const startedMs = Date.now();
    const startedAt = new Date(startedMs).toISOString();
    let status: "ok" | "error" | "skipped" = "ok";
    let delivered = false;
    let detail: string | null = null;
    let preview: string | null = null;

    try {
      const outcome = await this.execute(snapshot);
      status = outcome.status;
      delivered = Boolean(outcome.delivered);
      detail = outcome.detail ?? null;
      preview = outcome.preview ?? outcome.detail ?? null;
    } catch (error) {
      status = "error";
      delivered = false;
      detail = error instanceof Error ? error.message : String(error);
      this.log("error", `定时任务「${snapshot.name}」执行失败：${detail}`);
    } finally {
      this.runningIds.delete(id);
    }

    const durationMs = Math.max(0, Date.now() - startedMs);
    if (!this.started && triggerSource !== "manual") {
      return { ok: status === "ok", status, delivered, detail };
    }
    const consecutiveErrors = status === "error" ? (this.consecutiveErrorCounts.get(id) ?? 0) + 1 : 0;
    if (consecutiveErrors > 0) this.consecutiveErrorCounts.set(id, consecutiveErrors);
    else this.consecutiveErrorCounts.delete(id);

    const currentIdx = this.entries.findIndex((item) => item.id === id);
    if (currentIdx >= 0) {
      const current = this.entries[currentIdx]!;
      current.lastRunAt = startedAt;
      current.lastStatus = status;
      current.lastError = status === "error" ? (detail ?? "").slice(0, 1_000) : null;
      current.lastOutputPreview = preview ? preview.slice(0, 500) : null;
      current.updatedAt = new Date().toISOString();
      // Auto-disable one-shot triggers only after a successful run whose runAt was not rescheduled during execution
      if (
        current.trigger.type === "once" &&
        status === "ok" &&
        snapshot.trigger.type === "once" &&
        current.trigger.runAt === snapshot.trigger.runAt
      ) {
        current.enabled = false;
        this.disarm(current.id);
      }
      current.nextRunAt = this.computeNextRun(current);
      await this.persist().catch(() => {});
      this.onChange(current.connectionId, "schedule_ran");
    }

    try {
      this.onRunComplete({
        entry: snapshot,
        triggerSource,
        status,
        delivered,
        detail,
        preview,
        durationMs,
        startedAt,
        consecutiveErrors,
      });
    } catch {
      // ignore observer errors
    }

    return { ok: status !== "error", status, delivered, detail };
  }
}
