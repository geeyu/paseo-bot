/**
 * Event-Driven Inbound Webhook Engine (Alert Auto-Triage).
 *
 * Anti-NIH architecture:
 *   - Storm protection powered by `rate-limiter-flexible` (`RateLimiterMemory`).
 *   - Alert fingerprint cooldown deduplication powered by `lru-cache`.
 *   - Zero plaintext token storage: stores SHA-256 `secretHash` only, checked via `timingSafeEqual`.
 *   - Multi-source parsers for Grafana Alertmanager, Aliyun SLS/CMS, GitHub, and generic JSON.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { LRUCache } from "lru-cache";
import { RateLimiterMemory } from "rate-limiter-flexible";
import { z } from "zod";
import { webhookEntrySchema, type WebhookEntry, type WebhookSource } from "../shared/config.ts";
import { UserFacingError } from "../shared/errors.ts";
import { atomicWrite, readJson, WriteChain } from "./files.ts";
import { webhooksPath } from "./paths.ts";
import type { RuntimeDb } from "./runtime-db.ts";

const webhookStoreSchema = z
  .object({
    version: z.literal(1).default(1),
    webhooks: z.array(webhookEntrySchema).default([]),
  })
  .strict();

export interface UpsertWebhookInput {
  id?: string;
  name: string;
  connectionId: string;
  chatId: string;
  source?: WebhookSource;
  enabled?: boolean;
  promptTemplate?: string;
  cooldownSec?: number;
  rotateSecret?: boolean;
}

export interface NormalizedAlertEvent {
  title: string;
  severity: "critical" | "warning" | "info" | "resolved";
  fingerprint: string;
  summary: string;
  prompt: string;
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function constantTimeHexEqual(a: string, b: string): boolean {
  if (!a || !b || a.length !== b.length) return false;
  return timingSafeEqual(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
}

/** Normalize Grafana / SLS / GitHub / generic JSON webhook payloads into a structured alert & prompt. */
export function normalizeWebhookPayload(
  source: WebhookSource,
  rawPayload: Record<string, unknown>,
  promptTemplate = "",
): NormalizedAlertEvent {
  let title = "外部告警事件";
  let severity: NormalizedAlertEvent["severity"] = "warning";
  let summary = "";
  let fingerprintSeed = "";

  if (source === "grafana" && Array.isArray(rawPayload.alerts)) {
    const alerts = rawPayload.alerts as Array<{
      status?: string;
      fingerprint?: string;
      labels?: Record<string, string>;
      annotations?: Record<string, string>;
    }>;
    const first = alerts[0];
    const alertName = first?.labels?.alertname || String(rawPayload.title || "Grafana Alert");
    const status = String(rawPayload.status || first?.status || "firing").toLowerCase();
    severity = status === "resolved" ? "resolved" : first?.labels?.severity === "critical" ? "critical" : "warning";
    title = `[Grafana/${status}] ${alertName}（共 ${alerts.length} 条）`;
    summary = alerts
      .slice(0, 5)
      .map((a) => {
        const name = a.labels?.alertname || "alert";
        const svc = a.labels?.service || a.labels?.pod || a.labels?.instance || "";
        const desc = a.annotations?.summary || a.annotations?.description || "";
        return `- ${name}${svc ? ` (${svc})` : ""}: ${desc || JSON.stringify(a.labels ?? {})}`;
      })
      .join("\n");
    fingerprintSeed = first?.fingerprint || `${alertName}:${status}:${first?.labels?.service ?? ""}`;
  } else if (source === "sls") {
    const alertName = String(rawPayload.alertName || rawPayload.alert_name || rawPayload.title || "SLS 日志告警");
    const sevRaw = String(rawPayload.severity ?? "warning").toLowerCase();
    severity = sevRaw === "10" || sevRaw === "8" || sevRaw === "critical" ? "critical" : sevRaw === "resolved" ? "resolved" : "warning";
    title = `[SLS] ${alertName}`;
    const results = rawPayload.results ?? rawPayload.fire_results ?? rawPayload.detail ?? rawPayload.summary;
    summary = typeof results === "string" ? results : JSON.stringify(results ?? rawPayload, null, 2).slice(0, 1500);
    fingerprintSeed = String(rawPayload.alertId || rawPayload.fingerprint || `${alertName}:${sevRaw}`);
  } else if (source === "github") {
    const repo = (rawPayload.repository as { full_name?: string } | undefined)?.full_name || "repo";
    const workflow = (rawPayload.workflow_run as { name?: string; conclusion?: string; html_url?: string } | undefined);
    if (workflow) {
      severity = workflow.conclusion === "failure" ? "critical" : "info";
      title = `[GitHub CI] ${repo} · ${workflow.name ?? "workflow"} (${workflow.conclusion ?? "event"})`;
      summary = `仓库：${repo}\n流水线：${workflow.name ?? "-"}\n结果：${workflow.conclusion ?? "-"}\n链接：${workflow.html_url ?? "-"}`;
      fingerprintSeed = `${repo}:${workflow.name}:${workflow.conclusion}`;
    } else {
      const action = String(rawPayload.action || "event");
      title = `[GitHub] ${repo} · ${action}`;
      summary = JSON.stringify(rawPayload, null, 2).slice(0, 1200);
      fingerprintSeed = `${repo}:${action}`;
    }
  } else {
    title = String(rawPayload.title || rawPayload.alertName || rawPayload.event || "通用事件通知");
    const sev = String(rawPayload.severity || rawPayload.level || "info").toLowerCase();
    severity = sev === "critical" || sev === "error" || sev === "high"
      ? "critical"
      : sev === "resolved"
        ? "resolved"
        : sev === "warn" || sev === "warning"
          ? "warning"
          : "info";
    const body = rawPayload.summary ?? rawPayload.message ?? rawPayload.description ?? rawPayload;
    summary = typeof body === "string" ? body : JSON.stringify(body, null, 2).slice(0, 1500);
    fingerprintSeed = String(rawPayload.fingerprint || rawPayload.id || `${title}:${severity}`);
  }

  const fingerprint = sha256Hex(fingerprintSeed).slice(0, 16);
  const customInstruction = promptTemplate.trim()
    ? `${promptTemplate.trim()}\n\n`
    : "请基于以下收到的外部事件/告警，在你的授权数据与日志白名单范围内完成快速初诊，给出：1) 影响面与是否持续；2) 关键日志/数据证据；3) 建议排查动作（严格遵守脱敏与只读红线）。\n\n";

  const prompt = `${customInstruction}【触发来源】${source}\n【事件标题】${title}\n【严重等级】${severity}\n【事件摘要】\n${summary}`;
  return { title, severity, fingerprint, summary, prompt };
}

export interface WebhookDispatchHandler {
  (entry: WebhookEntry, event: NormalizedAlertEvent): Promise<{ ok: boolean; summary?: string }>;
}

export class WebhookManager {
  private readonly path: string;
  private readonly db?: RuntimeDb;
  private readonly dispatch: WebhookDispatchHandler;
  private readonly log: (level: "info" | "warn" | "error", message: string) => void;
  private readonly chain = new WriteChain();
  private readonly rateLimiter: RateLimiterMemory;
  private readonly dedupeCache = new LRUCache<string, number>({ max: 2_000 });
  private entries: WebhookEntry[] = [];

  constructor(options: {
    path?: string;
    db?: RuntimeDb;
    dispatch: WebhookDispatchHandler;
    log?: (level: "info" | "warn" | "error", message: string) => void;
    maxRequestsPerMinute?: number;
  }) {
    this.path = options.path ?? webhooksPath();
    this.db = options.db;
    this.dispatch = options.dispatch;
    this.log = options.log ?? (() => {});
    this.rateLimiter = new RateLimiterMemory({
      points: options.maxRequestsPerMinute ?? 10,
      duration: 60,
    });
  }

  async load(): Promise<void> {
    if (this.db) {
      const rawRows = this.db.listWebhooksRaw();
      const parsed: WebhookEntry[] = [];
      for (const raw of rawRows) {
        try {
          const result = webhookEntrySchema.safeParse(JSON.parse(raw));
          if (result.success) {
            parsed.push(result.data);
          } else {
            this.log("warn", `跳过损坏的 SQLite Webhook 记录：${result.error.message}`);
          }
        } catch (error) {
          this.log("warn", `跳过无法解析的 SQLite Webhook JSON：${error instanceof Error ? error.message : String(error)}`);
        }
      }
      if (rawRows.length === 0 && !this.db.getMeta("webhooks_migrated")) {
        const legacy = await readJson(this.path, webhookStoreSchema.parse).catch((error) => {
          this.log("warn", `读取旧版 webhooks.json 失败，已跳过自动导入：${error instanceof Error ? error.message : String(error)}`);
          return undefined;
        });
        if (legacy?.webhooks.length) {
          this.entries = legacy.webhooks;
          await this.chain.run(async () => {
            for (const entry of this.entries) {
              this.db!.upsertWebhookRaw({
                id: entry.id,
                connectionId: entry.connectionId,
                json: JSON.stringify(entry),
                updatedAt: entry.updatedAt,
              });
            }
          });
          this.log("info", `已从旧版 webhooks.json 自动导入 ${this.entries.length} 条 Webhook 到 SQLite`);
        } else {
          this.entries = [];
          this.db.setMeta("webhooks_migrated", "1");
        }
      } else {
        this.entries = parsed;
      }
      return;
    }

    const stored = await readJson(this.path, webhookStoreSchema.parse);
    this.entries = stored?.webhooks ?? [];
  }

  list(connectionId?: string): WebhookEntry[] {
    return connectionId
      ? this.entries.filter((e) => e.connectionId === connectionId)
      : [...this.entries];
  }

  get(id: string): WebhookEntry | undefined {
    return this.entries.find((e) => e.id === id);
  }

  async upsert(input: UpsertWebhookInput): Promise<{ webhook: WebhookEntry; rawToken?: string }> {
    let saved!: WebhookEntry;
    let rawToken: string | undefined;
    await this.chain.run(async () => {
      const now = new Date().toISOString();
      const existing = input.id ? this.entries.find((e) => e.id === input.id) : undefined;
      let secretHash = existing?.secretHash ?? "";

      if (!existing || !secretHash || input.rotateSecret) {
        rawToken = `whk_${randomBytes(24).toString("hex")}`;
        secretHash = sha256Hex(rawToken);
      }

      saved = webhookEntrySchema.parse({
        id: existing?.id ?? `wh_${randomBytes(6).toString("hex")}`,
        name: input.name,
        connectionId: input.connectionId,
        chatId: input.chatId,
        source: input.source ?? existing?.source ?? "generic",
        enabled: input.enabled ?? existing?.enabled ?? true,
        promptTemplate: input.promptTemplate ?? existing?.promptTemplate ?? "",
        cooldownSec: input.cooldownSec ?? existing?.cooldownSec ?? 120,
        secretHash,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
        lastTriggeredAt: existing?.lastTriggeredAt ?? null,
        lastStatus: existing?.lastStatus ?? null,
        lastSummary: existing?.lastSummary ?? null,
      });

      const idx = this.entries.findIndex((e) => e.id === saved.id);
      if (idx >= 0) this.entries[idx] = saved;
      else this.entries.push(saved);
      await this.persistUpsertUnlocked(saved);
    });

    return { webhook: saved, ...(rawToken ? { rawToken } : {}) };
  }

  async remove(id: string): Promise<boolean> {
    let removed = false;
    await this.chain.run(async () => {
      const before = this.entries.length;
      this.entries = this.entries.filter((e) => e.id !== id);
      removed = this.entries.length !== before;
      if (removed) {
        if (this.db) {
          this.db.deleteWebhookRaw(id);
        } else {
          await atomicWrite(this.path, { version: 1, webhooks: this.entries });
        }
      }
    });
    return removed;
  }

  async removeForConnection(connectionId: string): Promise<void> {
    await this.chain.run(async () => {
      const before = this.entries.length;
      this.entries = this.entries.filter((e) => e.connectionId !== connectionId);
      if (this.db) {
        this.db.deleteWebhooksForConnection(connectionId);
      } else if (this.entries.length !== before) {
        await atomicWrite(this.path, { version: 1, webhooks: this.entries });
      }
    });
  }

  async deleteByConnection(connectionId: string): Promise<void> {
    await this.removeForConnection(connectionId);
  }

  /** Verify incoming HTTP bearer/header token and trigger alert triage with rate-limit & dedup guards. */
  async handleIncoming(
    hookId: string,
    rawBody: string,
    headers: Record<string, string | string[] | undefined>,
    options?: { skipAuth?: boolean },
  ): Promise<{ status: number; body: Record<string, unknown> }> {
    const entry = this.entries.find((e) => e.id === hookId);
    if (!entry) return { status: 404, body: { ok: false, error: "webhook not found" } };
    if (!entry.enabled) return { status: 403, body: { ok: false, error: "webhook disabled" } };

    if (!options?.skipAuth) {
      const authHeader = String(headers.authorization ?? headers.Authorization ?? "");
      const bearer = authHeader.toLowerCase().startsWith("bearer ") ? authHeader.slice(7).trim() : "";
      const tokenHeader = String(headers["x-webhook-token"] ?? headers["X-Webhook-Token"] ?? "").trim();
      const supplied = bearer || tokenHeader;
      if (!supplied || !constantTimeHexEqual(sha256Hex(supplied), entry.secretHash)) {
        return { status: 401, body: { ok: false, error: "invalid webhook token" } };
      }
    }

    try {
      await this.rateLimiter.consume(entry.id, 1);
    } catch {
      this.updateStatsInMemory(entry.id, "rate_limited", "触发频次超限");
      return { status: 429, body: { ok: false, error: "rate limit exceeded" } };
    }

    let payload: Record<string, unknown>;
    try {
      const parsed = JSON.parse(rawBody || "{}");
      payload = parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : { value: parsed };
    } catch {
      return { status: 400, body: { ok: false, error: "invalid json payload" } };
    }

    const event = normalizeWebhookPayload(entry.source, payload, entry.promptTemplate);

    if (entry.cooldownSec > 0) {
      const dedupeKey = `${entry.id}:${event.fingerprint}`;
      const lastTs = this.dedupeCache.get(dedupeKey);
      const now = Date.now();
      if (lastTs !== undefined && now - lastTs < entry.cooldownSec * 1_000) {
        this.updateStatsInMemory(entry.id, "deduped", `冷却期内去重：${event.title}`);
        return { status: 202, body: { ok: true, status: "deduped", fingerprint: event.fingerprint } };
      }
      this.dedupeCache.set(dedupeKey, now);
    }

    // Fire asynchronously so alert callers receive immediate 202 acknowledgement.
    void this.dispatch(entry, event)
      .then(async (res) => {
        if (this.stopped) return;
        await this.updateStats(entry.id, res.ok ? "ok" : "error", (res.summary || event.title).slice(0, 480));
      })
      .catch(async (error) => {
        if (this.stopped) return;
        const msg = error instanceof Error ? error.message : String(error);
        this.log("error", `Webhook 排查执行失败（${entry.name}）：${msg}`);
        await this.updateStats(entry.id, "error", msg.slice(0, 480));
      });

    return {
      status: 202,
      body: { ok: true, status: "accepted", hookId: entry.id, title: event.title, fingerprint: event.fingerprint },
    };
  }

  private stopped = false;

  stop(): void {
    this.stopped = true;
    this.dedupeCache.clear();
  }

  private updateStatsInMemory(
    id: string,
    status: NonNullable<WebhookEntry["lastStatus"]>,
    summary: string,
  ): void {
    const target = this.entries.find((e) => e.id === id);
    if (!target) return;
    target.lastTriggeredAt = new Date().toISOString();
    target.lastStatus = status;
    target.lastSummary = summary.slice(0, 480);
  }

  private async updateStats(
    id: string,
    status: NonNullable<WebhookEntry["lastStatus"]>,
    summary: string,
  ): Promise<void> {
    if (this.stopped) return;
    await this.chain.run(async () => {
      if (this.stopped) return;
      const target = this.entries.find((e) => e.id === id);
      if (!target) return;
      target.lastTriggeredAt = new Date().toISOString();
      target.lastStatus = status;
      target.lastSummary = summary.slice(0, 480);
      await this.persistUpsertUnlocked(target);
    });
  }

  private async persistUpsertUnlocked(entry: WebhookEntry): Promise<void> {
    if (this.db) {
      this.db.upsertWebhookRaw({
        id: entry.id,
        connectionId: entry.connectionId,
        json: JSON.stringify(entry),
        updatedAt: entry.updatedAt,
      });
      return;
    }
    await atomicWrite(this.path, { version: 1, webhooks: this.entries });
  }
}
