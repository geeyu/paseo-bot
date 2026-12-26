/**
 * Built-in Supervised Bot Console HTTP Server (`127.0.0.1:18794`).
 *
 * Replaces the external PM2 `bot-console` process with an in-process Hono server
 * started, monitored, and auto-restarted directly by `paseo-bot`:
 *   - Zero duplicate schedulers, zero shadow DBs, zero WebSocket RPC round-trips.
 *   - Full REST API + `GET /api/events` SSE live updates and self-contained Porcelain Light UI.
 *   - Strictly isolated on private loopback (`127.0.0.1:18794`), separate from
 *     the public callback/media port (`127.0.0.1:18791`).
 *   - Self-supervising lifecycle: listens for unexpected HTTP server `error`/`close`
 *     events with exponential backoff restart AND integrates with `HealthMonitor`.
 */
import { createAdaptorServer } from "@hono/node-server";
import { existsSync, readFileSync } from "node:fs";
import type { Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Hono } from "hono";
import { z } from "zod";
import {
  resolveBotConfig,
  spaceCapabilitiesSchema,
  type BotConfig,
  type Connection,
  type ScheduleEntry,
  type SpaceCapabilitiesConfig,
} from "../shared/config.ts";
import { triggerEnvelopeSchema, type TriggerEnvelopeInput } from "../shared/orchestration-policy.ts";
import { buildToolPolicyLocks, type ToolPolicyLocks } from "../shared/console-contract.ts";
import {
  memoryCategorySchema,
  schedulesUpsertRpc,
  spaceFileNameSchema,
  webhooksUpsertRpc,
  type AlertIncidentView,
  type ConnectionView,
  type ConsoleInfo,
  type ImEvent,
  type MemoryCategory,
  type MemoryDocumentView,
  type MemoryEntry,
  type MemoryHit,
  type MemoryOverviewSnapshot,
  type OutboundQueueItemView,
  type SpaceFileName,
  type SpaceFilesSnapshot,
} from "../shared/contracts.ts";
import { UserFacingError } from "../shared/errors.ts";
import type { SnapshotSummary } from "./config-snapshots.ts";
import { CONSOLE_APP_JS, CONSOLE_INDEX_HTML, CONSOLE_STYLES_CSS } from "./console-assets.ts";
import { atomicWrite } from "./files.ts";
import type { HealthSnapshot } from "./health-monitor.ts";
import { consoleConfigPath } from "./paths.ts";
import type { ActivityEvent, ScheduleRunRecord } from "./runtime-db.ts";
import type { UpsertScheduleInput } from "./scheduler.ts";
import type { TriggerIngressResult } from "./spi.ts";
import { resolveEffectiveToolPolicy } from "./tool-policy.ts";
import type { UpsertWebhookInput } from "./webhooks.ts";

export const DEFAULT_CONSOLE_HOST = "127.0.0.1";
export const DEFAULT_CONSOLE_PORT = 18794;
const INITIAL_BACKOFF_MS = 1_000;
const MAX_BACKOFF_MS = 30_000;
const SSE_PING_INTERVAL_MS = 25_000;

const consoleConfigSchema = z.object({
  enabled: z.boolean().default(true),
  host: z.string().trim().min(1).default(DEFAULT_CONSOLE_HOST),
  port: z.number().int().min(0).max(65535).default(DEFAULT_CONSOLE_PORT),
  publicUrl: z.string().trim().max(500).default(""),
});

export type ConsoleServerConfig = z.output<typeof consoleConfigSchema>;

function normalizePublicUrl(raw: string | undefined): string {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return "";
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new UserFacingError("外部访问地址格式无效，请填写以 http:// 或 https:// 开头的完整 URL。");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new UserFacingError("外部访问地址仅支持 http:// 或 https:// 协议。");
  }
  return trimmed.replace(/\/+$/, "");
}

function formatLocalConsoleUrl(host: string, port: number): string {
  const displayHost = host === "0.0.0.0" || host === "::" || host === "[::]" ? "127.0.0.1" : host;
  const wrapped = displayHost.includes(":") && !displayHost.startsWith("[") ? `[${displayHost}]` : displayHost;
  return `http://${wrapped}:${port}/`;
}

export interface ConsoleHandlers {
  list: () => Promise<{
    channels: { channel: string; connections: ConnectionView[] }[];
    internalBots: ConnectionView[];
  }>;
  getBotConfig?: (id: string) => BotConfig | null | undefined;
  saveEnabled: (id: string, enabled: boolean, revision?: number) => Promise<{ connection: Connection }>;
  listSchedules: (connectionId?: string) => { schedules: ScheduleEntry[] };
  listScheduleRuns: (options?: { scheduleId?: string; botId?: string; limit?: number }) => { runs: ScheduleRunRecord[] };
  upsertSchedule: (input: UpsertScheduleInput) => Promise<{ schedule: ScheduleEntry }>;
  deleteSchedule: (id: string) => Promise<{ removed: boolean }>;
  runScheduleNow: (
    id: string,
  ) => Promise<{ ok: boolean; status: "ok" | "error" | "skipped"; delivered: boolean; detail: string | null }>;
  getSpaceFiles: (id: string) => Promise<SpaceFilesSnapshot>;
  saveSpaceMarkdown: (
    id: string,
    file: SpaceFileName,
    content: string,
    options?: { bodyOnly?: boolean },
  ) => Promise<{ ok: boolean; spacePath: string }>;
  getSpaceCapabilities: (id: string) => Promise<{
    spacePath: string | null;
    exists: boolean;
    capabilities: SpaceCapabilitiesConfig;
    toolsMarkdown: string;
  }>;
  saveSpaceCapabilities: (
    id: string,
    capabilities: SpaceCapabilitiesConfig,
  ) => Promise<{
    ok: boolean;
    spacePath: string;
    capabilities: SpaceCapabilitiesConfig;
    toolsMarkdown: string;
  }>;
  getMemoryOverview: (id: string) => Promise<MemoryOverviewSnapshot>;
  searchMemory: (
    id: string,
    query: string,
    options?: { scope?: "all" | "private" | "shared"; limit?: number },
  ) => Promise<{ hits: MemoryHit[] }>;
  saveMemory: (
    id: string,
    input: { text: string; category?: MemoryCategory; supersedes?: string; dailyOnly?: boolean },
  ) => Promise<{ entry: MemoryEntry }>;
  forgetMemory: (id: string, entryId: string) => Promise<{ removed: boolean }>;
  consolidateMemory: (id: string) => Promise<{ ok: boolean; summary: string }>;
  readMemoryDocument: (id: string, uri: string) => Promise<MemoryDocumentView>;
  listRecentActivity: (options?: { botId?: string; limit?: number }) => { events: ActivityEvent[] };
  listBotActivity: (id: string, limit?: number) => { events: ActivityEvent[] };
  getHealthStatus: (refresh?: boolean) => Promise<HealthSnapshot>;
  listWebhooks: (connectionId?: string) => { publicBaseUrl: string | null; webhooks: unknown[] };
  upsertWebhook: (input: UpsertWebhookInput) => Promise<Record<string, unknown>>;
  deleteWebhook: (id: string) => Promise<{ deleted: boolean }>;
  testWebhook: (id: string, payload?: Record<string, unknown>) => Promise<unknown>;
  listSnapshots?: (limit?: number) => Promise<{ snapshots: SnapshotSummary[] }>;
  rollbackSnapshot?: (id: string) => Promise<{ rolledBack: boolean; botCount: number }>;
  getCompat?: () => import("../shared/contracts.ts").RuntimeCompat | null;
  isDaemonHealthy?: () => boolean;
  listOutbox?: (options?: { botId?: string; status?: string; limit?: number }) => { items: OutboundQueueItemView[] };
  replayOutbox?: (
    id: string,
    options?: { targetChatId?: string },
  ) => Promise<{ ok: boolean; record: OutboundQueueItemView | null; detail: string }>;
  forwardOutboxToOwner?: (id: string) => Promise<{ ok: boolean; detail: string }>;
  discardOutbox?: (id: string) => { ok: boolean; record: OutboundQueueItemView | null };
  listAlerts?: (options?: { state?: string; botId?: string; limit?: number }) => { alerts: AlertIncidentView[] };
  ackAlert?: (id: string) => { ok: boolean; alert: AlertIncidentView | null };
  ingestTrigger?: (envelope: TriggerEnvelopeInput) => Promise<TriggerIngressResult>;
  subscribeEvents: (listener: (event: ImEvent) => void) => () => void;
  eventSnapshot: (reason?: string, connectionId?: string | null) => ImEvent;
}

export interface BotConsoleServerOptions {
  handlers: ConsoleHandlers;
  config?: Partial<ConsoleServerConfig>;
  configPath?: string;
  home?: string;
  initialBackoffMs?: number;
  maxBackoffMs?: number;
  log?: (level: "info" | "warn" | "error", message: string) => void;
}

export function loadConsoleConfig(configPath?: string, home?: string): ConsoleServerConfig {
  const filePath = configPath ?? consoleConfigPath(home);
  let fileCfg: Record<string, unknown> = {};
  if (existsSync(filePath)) {
    try {
      const parsed = JSON.parse(readFileSync(filePath, "utf8")) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        fileCfg = parsed as Record<string, unknown>;
      }
    } catch {
      // Fall back to defaults on malformed optional config file.
    }
  }

  const rawEnabled = process.env.PASEO_BOT_CONSOLE_ENABLED ?? process.env.BOT_CONSOLE_ENABLED;
  const envEnabled =
    rawEnabled !== undefined ? !["0", "false", "off", "no"].includes(rawEnabled.trim().toLowerCase()) : undefined;
  const envHost = (process.env.PASEO_BOT_CONSOLE_HOST ?? process.env.BOT_CONSOLE_HOST)?.trim() || undefined;
  const rawPort = (process.env.PASEO_BOT_CONSOLE_PORT ?? process.env.BOT_CONSOLE_PORT)?.trim();
  const parsedPort = rawPort !== undefined && rawPort !== "" ? Number.parseInt(rawPort, 10) : Number.NaN;
  const envPort = Number.isInteger(parsedPort) && parsedPort >= 0 && parsedPort <= 65535 ? parsedPort : undefined;
  const envPublicUrl = (process.env.PASEO_BOT_CONSOLE_PUBLIC_URL ?? process.env.BOT_CONSOLE_PUBLIC_URL)?.trim();
  const rawPublicUrl =
    envPublicUrl !== undefined
      ? envPublicUrl
      : typeof fileCfg.publicUrl === "string"
        ? fileCfg.publicUrl.trim()
        : "";
  let safePublicUrl = "";
  if (rawPublicUrl) {
    try {
      safePublicUrl = normalizePublicUrl(rawPublicUrl);
    } catch {
      safePublicUrl = "";
    }
  }

  return consoleConfigSchema.parse({
    enabled: envEnabled ?? (typeof fileCfg.enabled === "boolean" ? fileCfg.enabled : true),
    host: envHost ?? (typeof fileCfg.host === "string" && fileCfg.host.trim() ? fileCfg.host.trim() : DEFAULT_CONSOLE_HOST),
    port: envPort ?? (typeof fileCfg.port === "number" ? fileCfg.port : DEFAULT_CONSOLE_PORT),
    publicUrl: safePublicUrl,
  });
}

function errMsg(err: unknown): string {
  if (err instanceof z.ZodError) {
    return err.issues.map((i) => `${i.path.join(".") || "input"}: ${i.message}`).join("; ");
  }
  return err instanceof Error ? err.message : String(err);
}

function parseIntQuery(raw: string | undefined, fallback: number, min: number, max: number): number {
  const n = raw ? Number.parseInt(raw, 10) : Number.NaN;
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

export function normalizeBotView(v: ConnectionView) {
  const status = !v.config.enabled
    ? "disabled"
    : v.lastError
      ? "error"
      : v.ready
        ? "connected"
        : v.running
          ? "connecting"
          : "disconnected";
  const botCfg = v.config.bot;
  return {
    id: v.config.id,
    name: v.config.name,
    channel: v.config.channel,
    enabled: v.config.enabled,
    revision: v.config.revision,
    status,
    error: v.lastError ?? null,
    spacePath: v.spacePath ?? botCfg?.spacePath ?? null,
    memoryCount: v.memoryCount ?? 0,
    scheduleCount: v.scheduleCount ?? 0,
    latestActivity: v.latestActivity ?? null,
    identity: {
      role: botCfg?.identity?.role ?? "",
      description: botCfg?.identity?.description ?? "",
      skills: botCfg?.identity?.skills ?? [],
      greeting: botCfg?.identity?.greeting ?? "",
    },
    memory: {
      enabled: botCfg?.memory?.enabled !== false,
      backend: botCfg?.memory?.backend ?? "local",
      inheritShared: botCfg?.memory?.inheritShared !== false,
      timezone: botCfg?.memory?.timezone ?? "Asia/Shanghai",
    },
    dlp: {
      enabled: botCfg?.dlp?.enabled !== false,
    },
    groups: v.groups ?? [],
    conversations: v.conversations ?? [],
  };
}

const CONSOLE_HTML_CSP =
  "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https: http:; connect-src 'self'; frame-ancestors 'self'; object-src 'none'; base-uri 'self'";

export class BotConsoleServer {
  readonly #options: BotConsoleServerOptions;
  readonly #app: Hono;
  readonly #sseCleanups = new Set<() => void>();
  #config: ConsoleServerConfig | null = null;
  #server: HttpServer | null = null;
  #boundPort: number | null = null;
  #active = false;
  #started = false;
  #stopping = false;
  #restarts = 0;
  #startedAt: number | null = null;
  #lastError: string | null = null;
  #backoffMs: number;
  #restartTimer: ReturnType<typeof setTimeout> | null = null;
  #binding: Promise<boolean> | null = null;

  constructor(options: BotConsoleServerOptions) {
    this.#options = options;
    this.#backoffMs = options.initialBackoffMs ?? INITIAL_BACKOFF_MS;
    this.#app = this.#buildApp();
  }

  get active(): boolean {
    return this.#active;
  }

  get boundPort(): number | null {
    return this.#boundPort;
  }

  get restarts(): number {
    return this.#restarts;
  }

  get lastError(): string | null {
    return this.#lastError;
  }

  get host(): string {
    return this.#config?.host ?? DEFAULT_CONSOLE_HOST;
  }

  get enabled(): boolean {
    return this.#config?.enabled ?? true;
  }

  /** Underlying Node HTTP server (exposed for supervision tests). */
  get rawServer(): HttpServer | null {
    return this.#server;
  }

  getInfo(): ConsoleInfo {
    const cfg = this.#config ?? loadConsoleConfig(this.#options.configPath, this.#options.home);
    const effectivePort = this.#boundPort ?? cfg.port;
    const localUrl = formatLocalConsoleUrl(cfg.host, effectivePort);
    const publicUrl = cfg.publicUrl?.trim() ? cfg.publicUrl.trim() : null;
    const compat = this.#options.handlers.getCompat?.() ?? undefined;
    return {
      enabled: cfg.enabled,
      active: this.#active,
      host: cfg.host,
      port: cfg.port,
      boundPort: this.#boundPort,
      localUrl,
      publicUrl,
      openUrl: publicUrl ?? localUrl,
      restarts: this.#restarts,
      lastError: this.#lastError,
      ...(compat ? { compat } : {}),
    };
  }

  /** Persist updated console settings to `console.json` and hot-apply (restart/stop) immediately. */
  async saveConfigAndReload(input: {
    enabled: boolean;
    host: string;
    port: number;
    publicUrl: string;
  }): Promise<ConsoleInfo> {
    const safePublicUrl = normalizePublicUrl(input.publicUrl);
    const nextCfg = consoleConfigSchema.parse({
      enabled: input.enabled,
      host: input.host.trim() || DEFAULT_CONSOLE_HOST,
      port: input.port,
      publicUrl: safePublicUrl,
    });
    const filePath = this.#options.configPath ?? consoleConfigPath(this.#options.home);
    await atomicWrite(filePath, nextCfg);

    const prev = this.#config;
    const needsRebind =
      !prev ||
      prev.enabled !== nextCfg.enabled ||
      prev.host !== nextCfg.host ||
      prev.port !== nextCfg.port ||
      (nextCfg.enabled && !this.#active);

    if (needsRebind) {
      await this.stop();
      this.#config = nextCfg;
      if (nextCfg.enabled) {
        this.#stopping = false;
        this.#started = true;
        const ok = await this.#bindOnce(false);
        if (!ok && !this.#stopping) {
          this.#scheduleRestart("配置变更后监听失败");
        }
      }
    } else {
      this.#config = nextCfg;
    }
    return this.getInfo();
  }

  probe(): { enabled: boolean; active: boolean; detail: string } {
    if (!this.enabled) {
      return { enabled: false, active: false, detail: "已禁用内置 Bot Console" };
    }
    if (this.#active && this.#boundPort !== null) {
      return {
        enabled: true,
        active: true,
        detail: `运行中 (http://${this.host}:${this.#boundPort} · 内置守护${this.#restarts > 0 ? `，已自愈 ${this.#restarts} 次` : ""})`,
      };
    }
    return {
      enabled: true,
      active: false,
      detail: this.#lastError ? `未就绪 (${this.#lastError})` : "等待插件守护拉起",
    };
  }

  async start(): Promise<boolean> {
    const base = loadConsoleConfig(this.#options.configPath, this.#options.home);
    const merged = consoleConfigSchema.parse({
      ...base,
      ...(this.#options.config ?? {}),
    });
    this.#config = merged;
    if (!merged.enabled) {
      this.#active = false;
      this.#options.log?.("info", "内置 Bot Console 已在配置中禁用");
      return false;
    }

    this.#stopping = false;
    this.#started = true;
    const ok = await this.#bindOnce(false);
    if (!ok && !this.#stopping) {
      this.#scheduleRestart("初始端口监听失败");
    }
    return ok;
  }

  /** Called by `HealthMonitor` to immediately attempt recovery if down. */
  async ensureHealthy(): Promise<void> {
    if (!this.#started || this.#stopping || !this.enabled || this.#active) return;
    if (this.#restartTimer) {
      clearTimeout(this.#restartTimer);
      this.#restartTimer = null;
    }
    const ok = await this.#bindOnce(true);
    if (!ok && !this.#stopping) {
      this.#scheduleRestart("健康巡检拉起失败");
    }
  }

  async stop(): Promise<void> {
    this.#stopping = true;
    this.#started = false;
    if (this.#restartTimer) {
      clearTimeout(this.#restartTimer);
      this.#restartTimer = null;
    }
    for (const cleanup of [...this.#sseCleanups]) {
      cleanup();
    }
    this.#sseCleanups.clear();

    const server = this.#server;
    this.#server = null;
    this.#active = false;
    this.#boundPort = null;
    if (!server) return;

    await new Promise<void>((resolveClose) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(forceTimer);
        resolveClose();
      };
      const forceTimer = setTimeout(finish, 1_500);
      forceTimer.unref?.();
      try {
        server.close(finish);
        const closable = server as HttpServer & {
          closeIdleConnections?: () => void;
          closeAllConnections?: () => void;
        };
        closable.closeIdleConnections?.();
        closable.closeAllConnections?.();
      } catch {
        finish();
      }
    });
  }

  async #bindOnce(isRecovery: boolean): Promise<boolean> {
    if (this.#stopping || !this.#config) return false;
    if (this.#active && this.#server) return true;
    if (this.#binding) return this.#binding;

    const cfg = this.#config;
    this.#binding = (async () => {
      const server = createAdaptorServer({ fetch: this.#app.fetch }) as HttpServer;
      const bound = await new Promise<boolean>((resolveBind) => {
        let settled = false;
        const onStartError = (err: Error) => {
          if (settled) return;
          settled = true;
          this.#lastError = err.message;
          this.#active = false;
          try {
            server.close();
          } catch {
            // ignore
          }
          this.#options.log?.("warn", `内置 Bot Console 监听 http://${cfg.host}:${cfg.port} 失败：${err.message}`);
          resolveBind(false);
        };
        const onListening = () => {
          if (settled) return;
          settled = true;
          server.off("error", onStartError);
          if (this.#stopping) {
            try {
              server.close();
            } catch {
              // ignore
            }
            resolveBind(false);
            return;
          }
          const addr = server.address() as AddressInfo | null;
          this.#server = server;
          this.#boundPort = addr?.port ?? cfg.port;
          this.#active = true;
          this.#startedAt = Date.now();
          this.#lastError = null;
          this.#backoffMs = this.#options.initialBackoffMs ?? INITIAL_BACKOFF_MS;
          if (isRecovery) {
            this.#restarts += 1;
          }
          this.#attachSupervision(server);
          this.#options.log?.(
            "info",
            `内置 Bot Console 已启动：http://${cfg.host}:${this.#boundPort}（插件内进程守护${isRecovery ? `，第 ${this.#restarts} 次自愈` : ""}）`,
          );
          resolveBind(true);
        };

        server.once("error", onStartError);
        server.once("listening", onListening);
        try {
          server.listen(cfg.port, cfg.host);
        } catch (err) {
          onStartError(err instanceof Error ? err : new Error(String(err)));
        }
      });
      return bound;
    })().finally(() => {
      this.#binding = null;
    });

    return this.#binding;
  }

  #attachSupervision(server: HttpServer): void {
    server.on("error", (err: Error) => {
      if (this.#stopping || this.#server !== server) return;
      this.#lastError = err.message;
      this.#active = false;
      this.#server = null;
      this.#boundPort = null;
      this.#options.log?.("error", `内置 Bot Console 运行异常（${err.message}），守护将自动重启`);
      try {
        server.close();
      } catch {
        // ignore
      }
      this.#scheduleRestart(err.message);
    });

    server.on("close", () => {
      if (this.#stopping || this.#server !== server) return;
      this.#active = false;
      this.#server = null;
      this.#boundPort = null;
      this.#lastError = "HTTP 服务意外关闭";
      this.#options.log?.("warn", "检测到内置 Bot Console 意外退出，守护正在自动重启");
      this.#scheduleRestart("server closed unexpectedly");
    });
  }

  #scheduleRestart(reason: string): void {
    if (this.#stopping || !this.#started || this.#restartTimer) return;
    const minDelay = Math.min(200, Math.max(20, Math.round(this.#backoffMs * 0.5)));
    const delay = Math.max(minDelay, Math.round(Math.random() * this.#backoffMs));
    const maxBackoff = this.#options.maxBackoffMs ?? MAX_BACKOFF_MS;
    this.#backoffMs = Math.min(maxBackoff, Math.max(minDelay, Math.round(this.#backoffMs * 2)));
    this.#options.log?.("warn", `内置 Bot Console 守护计划在 ${delay}ms 后重启（原因：${reason}）`);
    this.#restartTimer = setTimeout(() => {
      this.#restartTimer = null;
      if (this.#stopping || !this.#started) return;
      void this.#bindOnce(true).then((ok) => {
        if (!ok && !this.#stopping) {
          this.#scheduleRestart("重试监听失败");
        }
      });
    }, delay);
    this.#restartTimer.unref?.();
  }

  #buildApp(): Hono {
    const app = new Hono();
    const h = this.#options.handlers;

    // CSRF hardening: reject cross-site & same-site cross-port browser requests, verify Origin matches Host,
    // and enforce application/json for any mutating request carrying a body.
    app.use("/api/*", async (c, next) => {
      const method = c.req.method.toUpperCase();
      if (method !== "GET" && method !== "HEAD" && method !== "OPTIONS") {
        const secFetchSite = (c.req.header("sec-fetch-site") ?? "").trim().toLowerCase();
        if (secFetchSite && secFetchSite !== "same-origin" && secFetchSite !== "none") {
          return c.json({ ok: false, error: "拒绝跨站或跨端口请求（CSRF 防护）。" }, 403);
        }
        const origin = (c.req.header("origin") ?? "").trim();
        if (origin) {
          const expectedHost = (c.req.header("x-forwarded-host") || c.req.header("host") || "")
            .split(",")[0]
            ?.trim()
            .toLowerCase();
          try {
            const originHost = new URL(origin).host.toLowerCase();
            if (!expectedHost || originHost !== expectedHost) {
              return c.json({ ok: false, error: "拒绝非同源 Origin 请求（CSRF 防护）。" }, 403);
            }
          } catch {
            return c.json({ ok: false, error: "非法 Origin 请求头（CSRF 防护）。" }, 403);
          }
        }
        const contentLenRaw = c.req.header("content-length");
        const contentLen = contentLenRaw ? Number.parseInt(contentLenRaw, 10) : 0;
        const hasTransferEncoding = Boolean((c.req.header("transfer-encoding") ?? "").trim());
        const contentType = (c.req.header("content-type") ?? "").trim().toLowerCase();
        if ((contentLen > 0 || hasTransferEncoding) && !contentType.includes("application/json")) {
          return c.json({ ok: false, error: "仅接受 application/json 请求体。" }, 415);
        }
      }
      await next();
    });

    app.get("/healthz", (c) => {
      const compat = h.getCompat?.() ?? null;
      const daemonConnected = h.isDaemonHealthy ? Boolean(h.isDaemonHealthy()) : true;
      return c.json({
        ok: true,
        service: "paseo-bot-console",
        daemonConnected,
        embedded: true,
        supervised: true,
        restarts: this.#restarts,
        startedAt: this.#startedAt ? new Date(this.#startedAt).toISOString() : null,
        uptimeSec: this.#startedAt ? Math.max(0, Math.floor((Date.now() - this.#startedAt) / 1000)) : 0,
        version: compat?.pluginVersion ?? "0.2.0",
        ...(compat ? { compat } : {}),
      });
    });

    app.get("/api/bootstrap", async (c) => {
      try {
        const [listRes, healthRes] = await Promise.all([h.list(), h.getHealthStatus(false)]);
        const schedulesRes = h.listSchedules();
        const runsRes = h.listScheduleRuns({ limit: 40 });
        const webhooksRes = h.listWebhooks();
        const activityRes = h.listRecentActivity({ limit: 40 });
        const alerts = h.listAlerts?.({ state: "open", limit: 30 }).alerts ?? [];
        const deadLetters = h.listOutbox?.({ status: "dead_letter", limit: 30 }).items ?? [];

        const allViews: ConnectionView[] = [
          ...listRes.channels.flatMap((ch) => ch.connections),
          ...listRes.internalBots,
        ];
        const bots = allViews
          .map(normalizeBotView)
          .sort((a, b) => a.name.localeCompare(b.name, "zh-CN"));

        return c.json({
          ok: true,
          bots,
          schedules: schedulesRes.schedules ?? [],
          runs: runsRes.runs ?? [],
          webhooks: webhooksRes.webhooks ?? [],
          webhookBaseUrl: webhooksRes.publicBaseUrl ?? null,
          health: healthRes,
          activity: activityRes.events ?? [],
          alerts,
          deadLetters,
        });
      } catch (err) {
        return c.json({ ok: false, error: errMsg(err) }, 502);
      }
    });

    app.get("/api/events", (c) => {
      const encoder = new TextEncoder();
      let cleaned = false;
      let unsubscribe: (() => void) | null = null;
      let pingTimer: ReturnType<typeof setInterval> | null = null;
      let cleanup = () => {};

      const stream = new ReadableStream<Uint8Array>({
        start: (controller) => {
          cleanup = () => {
            if (cleaned) return;
            cleaned = true;
            this.#sseCleanups.delete(cleanup);
            if (pingTimer) {
              clearInterval(pingTimer);
              pingTimer = null;
            }
            unsubscribe?.();
            unsubscribe = null;
            try {
              controller.close();
            } catch {
              // ignore already closed stream
            }
          };

          this.#sseCleanups.add(cleanup);
          const sendEvent = (ev: ImEvent) => {
            if (cleaned) return;
            try {
              controller.enqueue(encoder.encode(`data: ${JSON.stringify(ev)}\n\n`));
            } catch {
              cleanup();
            }
          };

          sendEvent(h.eventSnapshot("connected", null));
          unsubscribe = h.subscribeEvents(sendEvent);
          pingTimer = setInterval(() => {
            if (cleaned) return;
            try {
              controller.enqueue(encoder.encode(": ping\n\n"));
            } catch {
              cleanup();
            }
          }, SSE_PING_INTERVAL_MS);
          pingTimer.unref?.();

          c.req.raw.signal.addEventListener("abort", cleanup, { once: true });
        },
        cancel: () => {
          cleanup();
        },
      });

      return new Response(stream, {
        status: 200,
        headers: {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache, no-store, must-revalidate",
          Connection: "keep-alive",
          "X-Accel-Buffering": "no",
        },
      });
    });

    // ── Schedules & Run History ───────────────────────────────────────────

    app.post("/api/schedules", async (c) => {
      try {
        const body = await c.req.json();
        const parsed = schedulesUpsertRpc.input.parse(body);
        const res = await h.upsertSchedule(parsed);
        return c.json({ ok: true, ...res });
      } catch (err) {
        return c.json({ ok: false, error: errMsg(err) }, 400);
      }
    });

    app.post("/api/schedules/:id/run", async (c) => {
      try {
        const res = await h.runScheduleNow(c.req.param("id"));
        return c.json({
          ...res,
          ...(res.ok === false ? { error: res.detail || "定时任务执行失败" } : {}),
        });
      } catch (err) {
        return c.json({ ok: false, error: errMsg(err) }, 400);
      }
    });

    app.delete("/api/schedules/:id", async (c) => {
      try {
        const res = await h.deleteSchedule(c.req.param("id"));
        return c.json({ ok: true, ...res });
      } catch (err) {
        return c.json({ ok: false, error: errMsg(err) }, 400);
      }
    });

    app.get("/api/schedules/:id/runs", (c) => {
      try {
        const limit = parseIntQuery(c.req.query("limit"), 25, 1, 100);
        const res = h.listScheduleRuns({ scheduleId: c.req.param("id"), limit });
        return c.json({ ok: true, runs: res.runs ?? [] });
      } catch (err) {
        return c.json({ ok: false, error: errMsg(err) }, 400);
      }
    });

    app.get("/api/schedule-runs", (c) => {
      try {
        const limit = parseIntQuery(c.req.query("limit"), 40, 1, 100);
        const botId = c.req.query("botId")?.trim() || undefined;
        const res = h.listScheduleRuns({ ...(botId ? { botId } : {}), limit });
        return c.json({ ok: true, runs: res.runs ?? [] });
      } catch (err) {
        return c.json({ ok: false, error: errMsg(err) }, 400);
      }
    });

    // ── Bot Enable/Disable, Space Files & Capabilities/Prompts ────────────

    app.patch("/api/bots/:id/enabled", async (c) => {
      try {
        const id = c.req.param("id");
        const body = (await c.req.json()) as { enabled?: unknown; revision?: unknown };
        const revision = typeof body.revision === "number" ? body.revision : undefined;
        const res = await h.saveEnabled(id, Boolean(body.enabled), revision);
        return c.json({ ok: true, connection: res.connection });
      } catch (err) {
        const status = err instanceof UserFacingError && err.message.includes("不存在") ? 404 : 400;
        return c.json({ ok: false, error: errMsg(err) }, status);
      }
    });

    app.get("/api/bots/:id/space", async (c) => {
      try {
        const res = await h.getSpaceFiles(c.req.param("id"));
        return c.json({ ok: true, ...res });
      } catch (err) {
        return c.json({ ok: false, error: errMsg(err) }, 400);
      }
    });

    app.put("/api/bots/:id/space/file", async (c) => {
      try {
        const body = (await c.req.json()) as { file?: unknown; content?: unknown; bodyOnly?: unknown };
        const file = spaceFileNameSchema.parse(body.file);
        const res = await h.saveSpaceMarkdown(c.req.param("id"), file, String(body.content ?? ""), {
          ...(body.bodyOnly ? { bodyOnly: true } : {}),
        });
        return c.json(res);
      } catch (err) {
        return c.json({ ok: false, error: errMsg(err) }, 400);
      }
    });

    app.get("/api/bots/:id/heartbeat", async (c) => {
      try {
        const res = await h.getSpaceFiles(c.req.param("id"));
        return c.json({ ok: true, heartbeat: res.files?.heartbeat ?? "", spacePath: res.spacePath ?? null });
      } catch (err) {
        return c.json({ ok: false, error: errMsg(err) }, 400);
      }
    });

    app.put("/api/bots/:id/heartbeat", async (c) => {
      try {
        const body = (await c.req.json()) as { content?: unknown };
        const res = await h.saveSpaceMarkdown(c.req.param("id"), "HEARTBEAT.md", String(body.content ?? ""));
        return c.json(res);
      } catch (err) {
        return c.json({ ok: false, error: errMsg(err) }, 400);
      }
    });

    const resolveToolPolicyLocks = async (id: string): Promise<ToolPolicyLocks> => {
      let botConfig: BotConfig | null | undefined;
      if (h.getBotConfig) {
        botConfig = h.getBotConfig(id);
      } else {
        const listRes = await h.list();
        const allViews: ConnectionView[] = [
          ...listRes.channels.flatMap((ch) => ch.connections),
          ...listRes.internalBots,
        ];
        botConfig = allViews.find((v) => v.config.id === id)?.config.bot;
      }
      const resolvedBot = resolveBotConfig(botConfig);
      const effectivePolicy = resolveEffectiveToolPolicy(resolvedBot);
      return buildToolPolicyLocks(
        effectivePolicy.profile,
        effectivePolicy,
        resolvedBot.knowledge.enabled ? resolvedBot.knowledge.namespaces : [],
      );
    };

    app.get("/api/bots/:id/capabilities", async (c) => {
      try {
        const id = c.req.param("id");
        const res = await h.getSpaceCapabilities(id);
        const toolPolicyLocks = await resolveToolPolicyLocks(id);
        return c.json({ ok: true, ...res, toolPolicyLocks });
      } catch (err) {
        return c.json({ ok: false, error: errMsg(err) }, 400);
      }
    });

    app.put("/api/bots/:id/capabilities", async (c) => {
      try {
        const id = c.req.param("id");
        const body = (await c.req.json()) as { capabilities?: unknown };
        const capabilities = spaceCapabilitiesSchema.parse(body.capabilities ?? body);
        const res = await h.saveSpaceCapabilities(id, capabilities);
        const toolPolicyLocks = await resolveToolPolicyLocks(id);
        return c.json({ ...res, toolPolicyLocks });
      } catch (err) {
        return c.json({ ok: false, error: errMsg(err) }, 400);
      }
    });

    // ── Memory (OpenViking + Local Space SSOT) ────────────────────────────

    app.get("/api/bots/:id/memory", async (c) => {
      try {
        const res = await h.getMemoryOverview(c.req.param("id"));
        return c.json({ ok: true, ...res });
      } catch (err) {
        return c.json({ ok: false, error: errMsg(err) }, 400);
      }
    });

    app.get("/api/bots/:id/memory/search", async (c) => {
      try {
        const query = c.req.query("q") || "";
        const rawScope = c.req.query("scope") || "all";
        const scope: "all" | "private" | "shared" =
          rawScope === "private" || rawScope === "shared" ? rawScope : "all";
        const limit = parseIntQuery(c.req.query("limit"), 15, 1, 30);
        const res = await h.searchMemory(c.req.param("id"), query, { scope, limit });
        return c.json({ ok: true, hits: res.hits ?? [] });
      } catch (err) {
        return c.json({ ok: false, error: errMsg(err) }, 400);
      }
    });

    app.post("/api/bots/:id/memory", async (c) => {
      try {
        const body = (await c.req.json()) as {
          text?: unknown;
          category?: unknown;
          supersedes?: unknown;
          dailyOnly?: unknown;
        };
        const text = String(body.text ?? "").trim();
        if (!text) return c.json({ ok: false, error: "记忆内容不能为空" }, 400);
        const category = body.category ? memoryCategorySchema.parse(body.category) : "fact";
        const res = await h.saveMemory(c.req.param("id"), {
          text,
          category,
          ...(body.supersedes ? { supersedes: String(body.supersedes).trim() } : {}),
          ...(body.dailyOnly ? { dailyOnly: true } : {}),
        });
        return c.json({ ok: true, ...res });
      } catch (err) {
        return c.json({ ok: false, error: errMsg(err) }, 400);
      }
    });

    app.delete("/api/bots/:id/memory/:entryId", async (c) => {
      try {
        const res = await h.forgetMemory(c.req.param("id"), c.req.param("entryId"));
        return c.json({ ok: true, ...res });
      } catch (err) {
        return c.json({ ok: false, error: errMsg(err) }, 400);
      }
    });

    app.post("/api/bots/:id/memory/consolidate", async (c) => {
      try {
        const res = await h.consolidateMemory(c.req.param("id"));
        return c.json({
          ...res,
          ...(res.ok === false ? { error: res.summary || "记忆整理失败" } : {}),
        });
      } catch (err) {
        return c.json({ ok: false, error: errMsg(err) }, 400);
      }
    });

    app.get("/api/bots/:id/memory/doc", async (c) => {
      try {
        const uri = c.req.query("uri") || "";
        if (!uri) return c.json({ ok: false, error: "缺少 uri 参数" }, 400);
        const res = await h.readMemoryDocument(c.req.param("id"), uri);
        return c.json({ ok: true, ...res });
      } catch (err) {
        return c.json({ ok: false, error: errMsg(err) }, 400);
      }
    });

    // ── Activity, Health & Webhooks ───────────────────────────────────────

    app.get("/api/activity", (c) => {
      try {
        const limit = parseIntQuery(c.req.query("limit"), 40, 1, 100);
        const botId = c.req.query("botId")?.trim() || undefined;
        const res = h.listRecentActivity({ ...(botId ? { botId } : {}), limit });
        return c.json({ ok: true, events: res.events ?? [] });
      } catch (err) {
        return c.json({ ok: false, error: errMsg(err) }, 400);
      }
    });

    app.get("/api/bots/:id/activity", (c) => {
      try {
        const limit = parseIntQuery(c.req.query("limit"), 40, 1, 100);
        const res = h.listBotActivity(c.req.param("id"), limit);
        return c.json({ ok: true, events: res.events ?? [] });
      } catch (err) {
        return c.json({ ok: false, error: errMsg(err) }, 400);
      }
    });

    app.post("/api/health/refresh", async (c) => {
      try {
        const res = await h.getHealthStatus(true);
        return c.json({ ok: true, health: res });
      } catch (err) {
        return c.json({ ok: false, error: errMsg(err) }, 500);
      }
    });

    app.post("/api/webhooks", async (c) => {
      try {
        const body = await c.req.json();
        const parsed = webhooksUpsertRpc.input.parse(body);
        const res = await h.upsertWebhook(parsed);
        return c.json({ ok: true, ...res });
      } catch (err) {
        return c.json({ ok: false, error: errMsg(err) }, 400);
      }
    });

    app.delete("/api/webhooks/:id", async (c) => {
      try {
        const res = await h.deleteWebhook(c.req.param("id"));
        return c.json({ ok: true, ...res });
      } catch (err) {
        return c.json({ ok: false, error: errMsg(err) }, 400);
      }
    });

    app.post("/api/webhooks/:id/test", async (c) => {
      try {
        const body = (await c.req.json().catch(() => ({}))) as { payload?: Record<string, unknown> };
        const res = await h.testWebhook(
          c.req.param("id"),
          body.payload && typeof body.payload === "object" ? body.payload : undefined,
        );
        return c.json({ ok: true, ...(typeof res === "object" && res ? (res as Record<string, unknown>) : { result: res }) });
      } catch (err) {
        return c.json({ ok: false, error: errMsg(err) }, 400);
      }
    });

    app.get("/api/console/info", (c) => {
      return c.json({ ok: true, console: this.getInfo() });
    });

    app.get("/api/snapshots", async (c) => {
      try {
        if (!h.listSnapshots) return c.json({ ok: true, snapshots: [] });
        const limit = parseIntQuery(c.req.query("limit"), 20, 1, 50);
        const res = await h.listSnapshots(limit);
        return c.json({ ok: true, snapshots: res.snapshots ?? [] });
      } catch (err) {
        return c.json({ ok: false, error: errMsg(err) }, 400);
      }
    });

    app.post("/api/snapshots/:id/rollback", async (c) => {
      try {
        if (!h.rollbackSnapshot) return c.json({ ok: false, error: "当前实例未启用快照回滚" }, 400);
        const res = await h.rollbackSnapshot(c.req.param("id"));
        return c.json({ ok: true, ...res });
      } catch (err) {
        return c.json({ ok: false, error: errMsg(err) }, 400);
      }
    });

    // ── Outbox Dead-Letters & Owner Alerts ────────────────────────────────

    app.get("/api/outbox", (c) => {
      try {
        if (!h.listOutbox) return c.json({ ok: true, items: [] });
        const botId = c.req.query("botId")?.trim() || undefined;
        const status = c.req.query("status")?.trim() || undefined;
        const limit = parseIntQuery(c.req.query("limit"), 30, 1, 100);
        const res = h.listOutbox({
          ...(botId ? { botId } : {}),
          ...(status ? { status } : {}),
          limit,
        });
        return c.json({ ok: true, items: res.items ?? [] });
      } catch (err) {
        return c.json({ ok: false, error: errMsg(err) }, 400);
      }
    });

    app.post("/api/outbox/:id/replay", async (c) => {
      try {
        if (!h.replayOutbox) return c.json({ ok: false, error: "当前实例未启用出站队列重发" }, 400);
        const body = (await c.req.json().catch(() => ({}))) as { targetChatId?: unknown };
        const targetChatId =
          typeof body?.targetChatId === "string" && body.targetChatId.trim()
            ? body.targetChatId.trim()
            : undefined;
        const res = await h.replayOutbox(
          c.req.param("id"),
          targetChatId ? { targetChatId } : undefined,
        );
        return c.json({
          ...res,
          ...(res.ok === false ? { error: res.detail || "重发失败" } : {}),
        });
      } catch (err) {
        return c.json({ ok: false, error: errMsg(err) }, 400);
      }
    });

    app.post("/api/outbox/:id/forward", async (c) => {
      try {
        if (!h.forwardOutboxToOwner) return c.json({ ok: false, error: "当前实例未启用死信转发" }, 400);
        const res = await h.forwardOutboxToOwner(c.req.param("id"));
        return c.json({
          ...res,
          ...(res.ok === false ? { error: res.detail || "转发给主人失败" } : {}),
        });
      } catch (err) {
        return c.json({ ok: false, error: errMsg(err) }, 400);
      }
    });

    app.post("/api/outbox/:id/discard", (c) => {
      try {
        if (!h.discardOutbox) return c.json({ ok: false, error: "当前实例未启用死信丢弃" }, 400);
        const res = h.discardOutbox(c.req.param("id"));
        return c.json({
          ...res,
          ...(res.ok === false ? { error: "丢弃出站记录失败" } : {}),
        });
      } catch (err) {
        return c.json({ ok: false, error: errMsg(err) }, 400);
      }
    });

    app.get("/api/alerts", (c) => {
      try {
        if (!h.listAlerts) return c.json({ ok: true, alerts: [] });
        const state = c.req.query("state")?.trim() || undefined;
        const botId = c.req.query("botId")?.trim() || undefined;
        const limit = parseIntQuery(c.req.query("limit"), 30, 1, 100);
        const res = h.listAlerts({
          ...(state ? { state } : {}),
          ...(botId ? { botId } : {}),
          limit,
        });
        return c.json({ ok: true, alerts: res.alerts ?? [] });
      } catch (err) {
        return c.json({ ok: false, error: errMsg(err) }, 400);
      }
    });

    app.post("/api/alerts/:id/ack", (c) => {
      try {
        if (!h.ackAlert) return c.json({ ok: false, error: "当前实例未启用告警确认" }, 400);
        const res = h.ackAlert(c.req.param("id"));
        return c.json({
          ...res,
          ...(res.ok === false ? { error: "告警确认失败" } : {}),
        });
      } catch (err) {
        return c.json({ ok: false, error: errMsg(err) }, 400);
      }
    });

    // ── Loopback TriggerEnvelope Ingress (TriggerBus) ─────────────────────

    app.post("/api/triggers", async (c) => {
      try {
        if (!h.ingestTrigger) {
          return c.json({ ok: false, error: "当前实例未启用 TriggerBus 入口" }, 503);
        }
        const rawSourceHeader = c.req.header("x-paseo-trigger-source")?.trim();
        if (rawSourceHeader && !/^[a-z0-9._-]{1,64}$/i.test(rawSourceHeader)) {
          return c.json({ ok: false, error: "X-Paseo-Trigger-Source 请求头格式无效" }, 400);
        }
        const body = await c.req.json();
        const envelope = triggerEnvelopeSchema.parse(body);
        const res = await h.ingestTrigger(envelope);
        return c.json({
          ok: true,
          accepted: res.accepted,
          deduplicated: res.deduplicated,
          eventId: res.eventId,
          action: res.action,
          wokenButler: res.wokenButler,
        });
      } catch (err) {
        return c.json({ ok: false, error: errMsg(err) }, 400);
      }
    });

    // ── Embedded Porcelain Light Standalone UI ────────────────────────────

    const htmlHeaders = {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-cache, no-store, must-revalidate",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": CONSOLE_HTML_CSP,
    };
    const assetHeaders = (contentType: string) => ({
      "Content-Type": contentType,
      "Cache-Control": "no-cache, no-store, must-revalidate",
      "X-Content-Type-Options": "nosniff",
    });

    app.get("/", (c) => c.body(CONSOLE_INDEX_HTML, 200, htmlHeaders));
    app.get("/index.html", (c) => c.body(CONSOLE_INDEX_HTML, 200, htmlHeaders));
    app.get("/styles.css", (c) => c.body(CONSOLE_STYLES_CSS, 200, assetHeaders("text/css; charset=utf-8")));
    app.get("/app.js", (c) => c.body(CONSOLE_APP_JS, 200, assetHeaders("application/javascript; charset=utf-8")));

    return app;
  }
}
