/**
 * Minimal, high-reliability Owner Alert Router backed by SQLite `alert_incidents`.
 *
 * Guarantees:
 *   - Persists & deduplicates incidents by `dedupeKey` with a 15-minute cross-restart cooldown.
 *   - Eliminates self-loops by excluding the faulted channel/chat domain from candidate IM sinks.
 *   - Fires Paseo host notifications in parallel best-effort mode — NEVER skips healthy IM sinks
 *     when host notifications succeed, and NEVER blocks IM delivery when host notifications fail.
 *   - Marks undeliverable alerts `pending_notify = 1` and flushes them as soon as any healthy
 *     channel comes back online.
 *   - Sends concise recovery notices when previously notified open incidents resolve.
 */
import type { OutboundCard, OutboundCardField } from "../shared/model.ts";
import type {
  AlertIncidentRecord,
  AlertSeverity,
  RuntimeDb,
} from "./runtime-db.ts";

export type { AlertIncidentRecord, AlertSeverity };

export interface AlertSink {
  botId: string;
  botName: string;
  channel: string;
  chatId: string;
}

export interface QuietHoursConfig {
  enabled: boolean;
  start: string;
  end: string;
  timezone: string;
  /** Whether critical alerts penetrate quiet hours (default true). */
  allowCritical?: boolean;
}

export interface AlertEmitInput {
  dedupeKey: string;
  severity: AlertSeverity;
  category: string;
  title: string;
  detail: string;
  playbookHint?: string;
  sourceBotId?: string | null;
  sourceBotName?: string | null;
  sourceChatId?: string | null;
  deadLetterId?: string | null;
  contentPreview?: string | null;
}

export interface AlertEmitResult {
  incident: AlertIncidentRecord;
  notified: boolean;
  notifiedVia: string | null;
  suppressedReason?: "cooldown" | "quiet_hours" | "acked" | "no_healthy_sink" | "reentrant";
}

export interface AlertResolveOutcome {
  resolved: boolean;
  notified: boolean;
  incident?: AlertIncidentRecord;
}

export interface OwnerAlertRouterDeps {
  db: RuntimeDb;
  resolvePrimarySink: () => Promise<AlertSink | null>;
  listFallbackSinks: () => Promise<AlertSink[]>;
  sendImAlert: (sink: { botId: string; chatId: string }, text: string, card: OutboundCard) => Promise<boolean>;
  sendHostNotification?: (payload: { title: string; body: string; key: string }) => Promise<void>;
  getQuietHours?: () => Promise<QuietHoursConfig | null>;
  consoleUrl?: () => string | null;
  log?: (level: "info" | "warn" | "error", message: string) => void;
  cooldownMs?: number;
  now?: () => number;
}

const DEFAULT_COOLDOWN_MS = 15 * 60 * 1_000;
const CHANNEL_LEVEL_CATEGORIES = new Set(["channel_down", "auth_expired"]);

function parseHhMm(value: string): number | null {
  const match = /^(\d{1,2}):(\d{2})$/.exec(value.trim());
  if (!match) return null;
  const h = Number(match[1]);
  const m = Number(match[2]);
  if (h < 0 || h > 23 || m < 0 || m > 59) return null;
  return h * 60 + m;
}

/** Evaluates whether `nowMs` falls within configured quiet hours in the target timezone. */
export function isWithinQuietHours(config: QuietHoursConfig | null | undefined, nowMs: number): boolean {
  if (!config || !config.enabled) return false;
  const startMin = parseHhMm(config.start);
  const endMin = parseHhMm(config.end);
  if (startMin === null || endMin === null || startMin === endMin) return false;

  let currentMin: number;
  try {
    const parts = new Intl.DateTimeFormat("en-GB", {
      timeZone: config.timezone || "Asia/Shanghai",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).formatToParts(new Date(nowMs));
    const rawHour = Number(parts.find((p) => p.type === "hour")?.value ?? "0");
    const hour = rawHour === 24 ? 0 : rawHour;
    const minute = Number(parts.find((p) => p.type === "minute")?.value ?? "0");
    currentMin = hour * 60 + minute;
  } catch {
    const dt = new Date(nowMs);
    currentMin = dt.getUTCHours() * 60 + dt.getUTCMinutes();
  }

  if (startMin < endMin) {
    return currentMin >= startMin && currentMin < endMin;
  }
  return currentMin >= startMin || currentMin < endMin;
}

function severityLabel(severity: AlertSeverity): string {
  switch (severity) {
    case "critical":
      return "🚨 严重告警";
    case "warning":
      return "⚠️ 异常告警";
    default:
      return "ℹ️ 运行提醒";
  }
}

function formatSinkVia(sink: AlertSink): string {
  return `${sink.channel}:${sink.botId}:${sink.chatId}`;
}

function normalizeFaultChatIdForCompare(channel: string, chatId: string): string {
  const trimmed = chatId.trim();
  const ch = channel.trim().toLowerCase();
  if (ch === "yach" && trimmed.startsWith("user:")) {
    return trimmed.slice("user:".length).trim();
  }
  if (ch === "qq" && trimmed.startsWith("c2c:")) {
    return trimmed.slice("c2c:".length).trim();
  }
  return trimmed;
}

export class OwnerAlertRouter {
  private readonly deps: OwnerAlertRouterDeps;
  private readonly cooldownMs: number;
  private readonly now: () => number;
  private readonly activeKeys = new Set<string>();
  private flushing: Promise<{ attempted: number; flushed: number }> | null = null;

  constructor(deps: OwnerAlertRouterDeps) {
    this.deps = deps;
    this.cooldownMs = Math.max(0, deps.cooldownMs ?? DEFAULT_COOLDOWN_MS);
    this.now = deps.now ?? Date.now;
  }

  async emit(input: AlertEmitInput): Promise<AlertEmitResult> {
    const now = this.now();
    const { incident, reopened } = this.deps.db.upsertAlertIncident({
      dedupeKey: input.dedupeKey,
      severity: input.severity,
      category: input.category,
      botId: input.sourceBotId ?? null,
      chatId: input.sourceChatId ?? null,
      title: input.title,
      detail: input.detail,
      playbookHint: input.playbookHint ?? "",
      deadLetterId: input.deadLetterId ?? null,
      now,
    });

    if (this.activeKeys.has(input.dedupeKey)) {
      return { incident, notified: false, notifiedVia: null, suppressedReason: "reentrant" };
    }
    if (incident.state === "acked") {
      return { incident, notified: false, notifiedVia: null, suppressedReason: "acked" };
    }
    if (!reopened && incident.lastNotifiedAt !== null && now - incident.lastNotifiedAt < this.cooldownMs) {
      return { incident, notified: false, notifiedVia: null, suppressedReason: "cooldown" };
    }

    this.activeKeys.add(input.dedupeKey);
    try {
      const quiet = await this.checkQuietHours(input.severity, now);
      if (quiet) {
        return { incident, notified: false, notifiedVia: null, suppressedReason: "quiet_hours" };
      }

      const { text, card, hostTitle, hostBody } = this.buildAlertMessage(incident, {
        sourceBotName: input.sourceBotName,
        contentPreview: input.contentPreview,
      });

      // Parallel best-effort Paseo host notification: never blocks IM routing and never counts as IM delivery.
      this.fireHostNotification({ title: hostTitle, body: hostBody, key: incident.dedupeKey });

      const deliveredVia = await this.deliverToHealthyImSink(
        {
          category: incident.category,
          sourceBotId: input.sourceBotId ?? incident.botId,
          sourceChatId: input.sourceChatId ?? incident.chatId,
        },
        text,
        card,
      );

      if (deliveredVia) {
        const updated =
          this.deps.db.markAlertNotified(incident.id, {
            notifiedVia: deliveredVia,
            pendingNotify: false,
            notifiedAt: now,
            now,
          }) ?? incident;
        return { incident: updated, notified: true, notifiedVia: deliveredVia };
      }

      const pending =
        this.deps.db.markAlertNotified(incident.id, {
          pendingNotify: true,
          now,
        }) ?? incident;
      return { incident: pending, notified: false, notifiedVia: null, suppressedReason: "no_healthy_sink" };
    } finally {
      this.activeKeys.delete(input.dedupeKey);
    }
  }

  /** Flush previously undeliverable (`pending_notify = 1`) open alerts when any IM channel becomes healthy. */
  async flushPendingAlerts(): Promise<{ attempted: number; flushed: number }> {
    if (this.flushing) return this.flushing;
    this.flushing = this.runFlushPendingAlerts().finally(() => {
      this.flushing = null;
    });
    return this.flushing;
  }

  private async runFlushPendingAlerts(): Promise<{ attempted: number; flushed: number }> {
    const pendingList = this.deps.db.listPendingNotifyAlerts(50);
    let attempted = 0;
    let flushed = 0;
    for (const incident of pendingList) {
      const now = this.now();
      if (await this.checkQuietHours(incident.severity, now)) continue;
      attempted += 1;
      const { text, card } = this.buildAlertMessage(incident, { delayedFlush: true });
      const deliveredVia = await this.deliverToHealthyImSink(
        {
          category: incident.category,
          sourceBotId: incident.botId,
          sourceChatId: incident.chatId,
        },
        text,
        card,
      );
      if (deliveredVia) {
        this.deps.db.markAlertNotified(incident.id, {
          notifiedVia: deliveredVia,
          pendingNotify: false,
          notifiedAt: now,
          now,
        });
        flushed += 1;
      }
    }
    return { attempted, flushed };
  }

  /** Resolve an incident by dedupeKey and emit a concise recovery notice if it was open and notified. */
  async resolve(dedupeKey: string, summary?: string): Promise<AlertResolveOutcome> {
    const result = this.deps.db.resolveAlertIncident(dedupeKey, this.now());
    if (!result || result.previousState === "resolved") {
      return { resolved: false, notified: false };
    }
    if (result.previousState === "open" && result.wasNotified) {
      const notified = await this.sendRecoveryNotice(result.incident, summary);
      return { resolved: true, notified, incident: result.incident };
    }
    return { resolved: true, notified: false, incident: result.incident };
  }

  /** Resolve all non-resolved incidents whose dedupeKey starts with `prefix`. */
  async resolveByPrefix(
    prefix: string,
    summary?: string,
  ): Promise<{ resolvedCount: number; notifiedCount: number }> {
    const resolved = this.deps.db.resolveAlertsByPrefix(prefix, this.now());
    let notifiedCount = 0;
    for (const item of resolved) {
      if (item.previousState === "open" && item.wasNotified) {
        const ok = await this.sendRecoveryNotice(item.incident, summary);
        if (ok) notifiedCount += 1;
      }
    }
    return { resolvedCount: resolved.length, notifiedCount };
  }

  /** Resolve all non-resolved incidents linked to a specific dead-letter outbox ID. */
  async resolveByDeadLetterId(
    deadLetterId: string,
    summary?: string,
    options?: { notify?: boolean },
  ): Promise<{ resolvedCount: number; notifiedCount: number }> {
    const resolved = this.deps.db.resolveAlertByDeadLetterId(deadLetterId, this.now());
    let notifiedCount = 0;
    if (options?.notify !== false) {
      for (const item of resolved) {
        if (item.previousState === "open" && item.wasNotified) {
          const ok = await this.sendRecoveryNotice(item.incident, summary);
          if (ok) notifiedCount += 1;
        }
      }
    }
    return { resolvedCount: resolved.length, notifiedCount };
  }

  private async sendRecoveryNotice(incident: AlertIncidentRecord, summary?: string): Promise<boolean> {
    const title = `✅ 已恢复 · ${incident.title}`;
    const note = summary?.trim() || "相关通道或任务已恢复正常。";
    const consoleUrl = this.safeConsoleUrl();
    const lines = [title, `恢复说明：${note}`];
    if (incident.botId) lines.push(`关联主体：${incident.botId}`);
    if (consoleUrl) lines.push(`控制台：${consoleUrl}`);
    const text = lines.join("\n");

    const fields: OutboundCardField[] = [{ label: "恢复说明", value: note }];
    if (incident.botId) fields.push({ label: "关联主体", value: incident.botId });
    const card: OutboundCard = {
      kind: "notice",
      style: "action_card",
      title,
      fields,
      ...(consoleUrl ? { actionUrl: consoleUrl, actionLabel: "查看控制台" } : {}),
      footer: incident.dedupeKey,
    };

    this.fireHostNotification({ title, body: note, key: `${incident.dedupeKey}:resolved` });
    const deliveredVia = await this.deliverToHealthyImSink(null, text, card);
    return deliveredVia !== null;
  }

  private async checkQuietHours(severity: AlertSeverity, nowMs: number): Promise<boolean> {
    if (!this.deps.getQuietHours) return false;
    try {
      const config = await this.deps.getQuietHours();
      if (!isWithinQuietHours(config, nowMs)) return false;
      const allowCritical = config?.allowCritical !== false;
      if (severity === "critical" && allowCritical) return false;
      return true;
    } catch {
      return false;
    }
  }

  private async deliverToHealthyImSink(
    faultDomain: { category: string; sourceBotId: string | null; sourceChatId: string | null } | null,
    text: string,
    card: OutboundCard,
  ): Promise<string | null> {
    const candidates: AlertSink[] = [];
    const seen = new Set<string>();

    const addCandidate = (sink: AlertSink | null | undefined): void => {
      if (!sink || !sink.botId || !sink.chatId) return;
      const key = `${sink.botId}:${sink.chatId}`;
      if (seen.has(key)) return;
      if (faultDomain && this.isExcludedByFaultDomain(sink, faultDomain)) return;
      seen.add(key);
      candidates.push(sink);
    };

    try {
      addCandidate(await this.deps.resolvePrimarySink());
    } catch (err) {
      this.deps.log?.("warn", `[alerts] 解析主告警接收端失败：${err instanceof Error ? err.message : String(err)}`);
    }

    try {
      const fallbacks = await this.deps.listFallbackSinks();
      for (const sink of fallbacks) {
        addCandidate(sink);
      }
    } catch (err) {
      this.deps.log?.("warn", `[alerts] 枚举备用告警接收端失败：${err instanceof Error ? err.message : String(err)}`);
    }

    for (const sink of candidates) {
      try {
        const ok = await this.deps.sendImAlert({ botId: sink.botId, chatId: sink.chatId }, text, card);
        if (ok) {
          return formatSinkVia(sink);
        }
      } catch (err) {
        this.deps.log?.(
          "warn",
          `[alerts] 告警推送至 ${sink.botName || sink.botId}（${sink.channel}）失败：${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    return null;
  }

  private isExcludedByFaultDomain(
    sink: AlertSink,
    fault: { category: string; sourceBotId: string | null; sourceChatId: string | null },
  ): boolean {
    if (!fault.sourceBotId) return false;
    if (sink.botId === fault.sourceBotId && CHANNEL_LEVEL_CATEGORIES.has(fault.category)) {
      return true;
    }
    if (fault.sourceChatId && sink.botId === fault.sourceBotId) {
      const normalizedSinkChat = normalizeFaultChatIdForCompare(sink.channel, sink.chatId);
      const normalizedFaultChat = normalizeFaultChatIdForCompare(sink.channel, fault.sourceChatId);
      if (normalizedSinkChat === normalizedFaultChat) {
        return true;
      }
    }
    return false;
  }

  private fireHostNotification(payload: { title: string; body: string; key: string }): void {
    if (!this.deps.sendHostNotification) return;
    try {
      const res = this.deps.sendHostNotification(payload);
      void Promise.resolve(res).catch((err) => {
        this.deps.log?.(
          "warn",
          `[alerts] 宿主通知发送失败（不影响 IM 告警）：${err instanceof Error ? err.message : String(err)}`,
        );
      });
    } catch (err) {
      this.deps.log?.(
        "warn",
        `[alerts] 宿主通知调用异常（不影响 IM 告警）：${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  private safeConsoleUrl(): string | null {
    try {
      const raw = this.deps.consoleUrl?.();
      return raw && raw.trim() ? raw.trim() : null;
    } catch {
      return null;
    }
  }

  private buildAlertMessage(
    incident: AlertIncidentRecord,
    opts?: { sourceBotName?: string | null; contentPreview?: string | null; delayedFlush?: boolean },
  ): { text: string; card: OutboundCard; hostTitle: string; hostBody: string } {
    const badge = severityLabel(incident.severity);
    const title = `${badge} · ${incident.title}${opts?.delayedFlush ? "（离线补推）" : ""}`;
    const subjectParts: string[] = [];
    if (opts?.sourceBotName) subjectParts.push(opts.sourceBotName);
    else if (incident.botId) subjectParts.push(incident.botId);
    if (incident.chatId) subjectParts.push(incident.chatId);
    const subject = subjectParts.join(" / ");
    const consoleUrl = this.safeConsoleUrl();
    const preview = opts?.contentPreview?.replace(/\s+/g, " ").trim().slice(0, 180) || "";

    const lines: string[] = [title];
    if (subject) lines.push(`故障主体：${subject}`);
    lines.push(`错误归因：${incident.detail}`);
    if (incident.occurrences > 1) lines.push(`累计次数：${incident.occurrences}`);
    if (incident.playbookHint) lines.push(`修复指引：${incident.playbookHint}`);
    if (incident.deadLetterId) lines.push(`关联死信：${incident.deadLetterId}`);
    if (preview) lines.push(`内容摘要：${preview}`);
    if (consoleUrl) lines.push(`控制台：${consoleUrl}`);

    const fields: OutboundCardField[] = [];
    if (subject) fields.push({ label: "故障主体", value: subject });
    fields.push({ label: "错误归因", value: incident.detail });
    if (incident.occurrences > 1) fields.push({ label: "累计次数", value: `${incident.occurrences} 次` });
    if (incident.playbookHint) fields.push({ label: "修复指引", value: incident.playbookHint });
    if (incident.deadLetterId) fields.push({ label: "关联死信", value: incident.deadLetterId });
    if (preview) fields.push({ label: "内容摘要", value: preview });

    const card: OutboundCard = {
      kind: "alert",
      style: "action_card",
      title,
      ...(subject ? { subtitle: subject } : {}),
      fields,
      ...(consoleUrl ? { actionUrl: consoleUrl, actionLabel: "打开控制台处理" } : {}),
      footer: incident.dedupeKey,
    };

    const hostBodyParts = [incident.detail];
    if (incident.playbookHint) hostBodyParts.push(`建议：${incident.playbookHint}`);
    if (incident.deadLetterId) hostBodyParts.push(`死信：${incident.deadLetterId}`);

    return {
      text: lines.join("\n"),
      card,
      hostTitle: title,
      hostBody: hostBodyParts.join(" | "),
    };
  }
}
