import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import type { AgentToolDefinition } from "@getpaseo/plugin/server";
import { LRUCache } from "lru-cache";
import pTimeout from "p-timeout";
import type { PaseoApi } from "./paseo-types.ts";
import type { BotConfig, Connection, Policy, ScheduleEntry, SpaceCapabilitiesConfig, Target } from "../shared/config.ts";
import { botMemoryConfigSchema, connectionSchema, emptyPolicy, resolveBotConfig } from "../shared/config.ts";
import { UserFacingError } from "../shared/errors.ts";
import type {
  Choices,
  ConnectionView,
  ImEvent,
  MemoryCategory,
  MemoryDocumentView,
  MemoryEntry,
  MemoryHit,
  MemoryOverviewEntry,
  MemoryOverviewSnapshot,
  OpenVikingGlobalState,
  PeerBotCard,
  SharedMemoryNode,
  SpaceFileName,
  SpaceFilesSnapshot,
} from "../shared/contracts.ts";
import { CHANNEL_SPECS, SECRET_KEYS } from "../shared/channels.ts";
import { CHANNEL_IDS, type BotChannelId, type ChannelId, type OutboundCard, type OutboundCardAction } from "../shared/model.ts";
import { imSettings, type ImSettings } from "../shared/settings.ts";
import { A2aRouter, type A2aAskResult } from "./a2a.ts";
import { waitForTask } from "./agents.ts";
import { Bridge } from "./bridge.ts";
import { CallbackServer, type CallbackContext, type CardActionSpec } from "./callback-server.ts";
import {
  detectRuntimeCompatibility,
  evaluateRuntimeCompatibility,
  type RuntimeCompatibilityReport,
} from "./compat.ts";
import { BotConsoleServer } from "./console-server.ts";
import { botTemplateSchema, ConfigSnapshotStore, exportBotTemplate, type SnapshotSummary } from "./config-snapshots.ts";
import { connectLocalDaemon, type DaemonConnection } from "./daemon.ts";
import { DeferredRegistry } from "./deferred.ts";
import { redactOutboundText } from "./dlp.ts";
import { sleep, WriteChain } from "./files.ts";
import { HealthMonitor, type HealthSnapshot } from "./health-monitor.ts";
import { decodeDataImageUri } from "./channels/yach/cards.ts";
import {
  type StudioGeneratePayload,
  type StudioJobSnapshot,
  type StudioSessionRecord,
} from "./image-studio.ts";
import {
  resolveContainedSpaceFile,
  runGeminiImageSubagent,
  SUBAGENT_ROLE_LABEL,
  type GenerateImageSubagentInput,
  type GenerateImageSubagentResult,
  type ImageSubagentDeps,
} from "./image-subagent.ts";
import {
  appendDailyLog,
  clearMemoryCaches,
  ensureSpaceScaffold,
  forgetMemoryEntry,
  parseMemoryEntries,
  readSpaceSnapshot,
  saveMemoryEntry,
  saveSpaceFile,
  searchSpaceMemory,
  syncSoulFrontmatter,
  testMemoryBackend as probeMemoryBackend,
} from "./memory.ts";
import {
  loadSharedOpenVikingConfig,
  OpenVikingMemoryAdapter,
  openVikingConfigFromMemory,
  resolveOpenVikingNamespace,
  saveSharedOpenVikingConfig,
  type SharedOpenVikingConfig,
} from "./memory-openviking.ts";
import { RuntimeDb, type ActivityEvent, type ScheduleRunRecord } from "./runtime-db.ts";
import { deliverCollectedImages, prepareOutboundImages } from "./channels/card-renderer.ts";
import type { AdapterContext, ChannelAdapter, ChannelDefinition, PairingSession } from "./channels/types.ts";
import { AgentQueue } from "./queue.ts";
import { Registry } from "./registry.ts";
import { SecretStore } from "./secret-store.ts";
import { A2A_TRACE_LABEL, CONNECTION_LABEL, CONVERSATION_LABEL, migrateBindingTargets, Router, SPACE_LABEL, TARGET_CHAT_LABEL } from "./routing.ts";
import { Scheduler, type ScheduleRunOutcome, type UpsertScheduleInput } from "./scheduler.ts";
import { readSpaceCapabilities, saveSpaceCapabilities } from "./space-config.ts";
import { StateStore } from "./state-store.ts";
import { buildBotAgentTools, type SendCardToolInput, type SendCardToolResult } from "./tools.ts";
import { fetchPaseoOverview, runPaseoPluginControl } from "./paseo-admin.ts";
import { WebhookManager, type NormalizedAlertEvent, type UpsertWebhookInput } from "./webhooks.ts";
import { CHANNEL_DEFINITIONS } from "./channels/registry.ts";
import { mapProjectChoices, mapProviderChoices, mapWorkspaceChoices, readAgentProfiles } from "./choices.ts";
import { connectionRoot, openVikingConfigPath, resolveDataRoot, resolvePaseoHome } from "./paths.ts";

export interface ConnectInput {
  channel: BotChannelId;
  name: string;
  fields?: Record<string, string>;
  target?: Target | null;
  policy?: Policy;
  bot?: BotConfig;
}

interface ActiveConnection {
  adapter: ChannelAdapter | null;
  bridge: Bridge | null;
  state: StateStore;
  controller: AbortController;
  startTask: Promise<void>;
}

function expandTildePath(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed === "~") return homedir();
  if (trimmed.startsWith("~/")) return join(homedir(), trimmed.slice(2));
  return trimmed;
}

interface PairingAttempt {
  channel: ChannelId;
  connectionId: string;
  session: PairingSession;
  expiresAt: number;
}

const pairingTtlMs = 30 * 60_000;

/**
 * Extract the channel-native `chatId` from a normalized `conversationKey` (`dm:<chatId>` or `group:<chatId>[:<threadId>]`).
 * Preserves channel-scoped prefixes that contain a colon, such as Yach `user:<uid>` / `group:<cid>` or QQ `c2c:<id>` / `group:<id>`.
 */
export function extractChatIdFromConvKey(conversationKey?: string): string | null {
  if (!conversationKey) return null;
  let rest: string;
  if (conversationKey.startsWith("dm:")) {
    rest = conversationKey.slice(3);
  } else if (conversationKey.startsWith("group:")) {
    rest = conversationKey.slice(6);
  } else {
    return null;
  }
  if (!rest) return null;
  const sub = rest.split(":");
  if (sub.length >= 2 && (sub[0] === "user" || sub[0] === "group" || sub[0] === "c2c")) {
    return sub[1] ? `${sub[0]}:${sub[1]}` : null;
  }
  return sub[0] || null;
}

/** Owns the plugin lifetime: registry, daemon link, per-connection adapters and
 * bridges, Space memory vault, `croner` scheduler, A2A router, pairing attempts,
 * and the RPC surface consumed by the client. */
export class Manager {
  readonly registry = new Registry();
  readonly secrets = new SecretStore();
  readonly runtimeDb = new RuntimeDb();
  readonly scheduler: Scheduler;
  readonly a2a: A2aRouter;
  readonly callbackServer: CallbackServer;
  readonly consoleServer: BotConsoleServer;
  readonly webhooks: WebhookManager;
  readonly healthMonitor: HealthMonitor;
  readonly snapshots: ConfigSnapshotStore;

  private readonly active = new Map<string, ActiveConnection>();
  private readonly connChains = new Map<string, WriteChain>();
  private readonly attempts = new Map<string, PairingAttempt>();
  private readonly errors = new Map<string, string>();
  private readonly ready = new Set<string>();
  private readonly queue = new AgentQueue();
  private readonly controller = new AbortController();
  private readonly deferred: DeferredRegistry;
  private readonly spacePathCache = new Map<string, string>();
  private readonly memoryCountCache = new Map<string, number>();
  private readonly openVikingKeyCache = new Map<string, string>();
  private readonly studioJobs = new Map<string, StudioJobSnapshot>();
  private daemonConnection: DaemonConnection | null = null;
  private daemonPromise: Promise<PaseoApi> | null = null;
  private hostApi: PaseoApi | null = null;
  private stopPromise: Promise<void> | null = null;
  private readSettings: () => Promise<ImSettings> = async () => imSettings.schema.parse({});
  private readonly events = new EventEmitter();
  private eventVersion = 0;
  private readonly choicesCache = new LRUCache<string, Choices>({ max: 4, ttl: 15_000 });
  private serverIdCache: string | null | undefined;
  private sharedOpenVikingCache: SharedOpenVikingConfig | null | undefined;
  private compatReport: RuntimeCompatibilityReport = evaluateRuntimeCompatibility({
    nodeVersion: process.version,
    paseoVersion: null,
  });

  readonly home: string;
  readonly root: string;

  constructor(home: string = resolvePaseoHome(), root: string = resolveDataRoot()) {
    this.home = home;
    this.root = root;
    this.events.setMaxListeners(100);
    this.deferred = new DeferredRegistry({
      sweep: (jobId) => this.sweepDeferred(jobId),
      intervalMs: 60_000,
    });
    this.scheduler = new Scheduler({
      execute: (entry) => this.executeSchedule(entry),
      onChange: (connectionId, reason) => this.emitChange(reason, connectionId),
      onRunComplete: (ev) => {
        this.runtimeDb.recordScheduleRun({
          scheduleId: ev.entry.id,
          botId: ev.entry.connectionId,
          scheduleName: ev.entry.name,
          kind: ev.entry.kind,
          triggerSource: ev.triggerSource,
          status: ev.status,
          delivered: ev.delivered,
          detail: ev.detail,
          outputPreview: ev.preview,
          durationMs: ev.durationMs,
          startedAt: ev.startedAt,
        });
        const srcTag = ev.triggerSource === "manual" ? "手动" : ev.triggerSource === "catchup" ? "补发" : "定时";
        const deliverTag =
          ev.entry.kind === "memory_consolidate"
            ? ""
            : ev.delivered
              ? " · 已送达"
              : ev.status === "ok"
                ? " · 无需打扰"
                : " · 未送达";
        this.runtimeDb.record({
          botId: ev.entry.connectionId,
          kind: "schedule",
          title: `${srcTag}执行：${ev.entry.name}`,
          summary: `${ev.detail ?? ev.preview ?? ev.status}${deliverTag}`.trim(),
          status: ev.status === "error" ? "error" : ev.status === "ok" ? "ok" : "info",
          durationMs: ev.durationMs,
        });
        this.emitChange("activity", ev.entry.connectionId);
        if (ev.status === "error" && ev.consecutiveErrors >= 2) {
          const botName = this.registry.get(ev.entry.connectionId)?.name ?? "机器人";
          console.warn(
            `[paseo-bot scheduler] 定时任务连续失败 · ${botName} / ${ev.entry.name}（连续 ${ev.consecutiveErrors} 次）：${ev.detail ?? "未知错误"}`,
          );
        }
      },
      log: (level, message) => console[level === "info" ? "log" : level](`[paseo-bot scheduler] ${message}`),
    });
    this.a2a = new A2aRouter({
      listConnections: () => this.registry.list(),
      isReady: (id) => this.ready.has(id),
      resolveSpacePath: (connection) => this.resolveSpacePath(connection),
      db: this.runtimeDb,
      runOnBot: (target, ctx) =>
        this.runBotPrompt(target, {
          prompt: [
            `[来自同伴机器人「${ctx.fromBot.name}」的协作委派 · Trace ${ctx.traceId}]`,
            ctx.prompt,
            "（请直接给出清晰、可复用的答复结果。）",
          ].join("\n\n"),
          conversationKey: `a2a:${ctx.fromBot.id}:${ctx.traceId}`,
          title: `协作 · ${ctx.fromBot.name}`,
          background: true,
          persistConversation: false,
          extraLabels: { [A2A_TRACE_LABEL]: ctx.trace.join(",") },
          signal: ctx.signal,
        }),
      onEvent: (botId, reason) => this.emitChange(reason, botId),
      log: (level, message) => console[level === "info" ? "log" : level](`[paseo-bot a2a] ${message}`),
    });
    this.snapshots = new ConfigSnapshotStore();
    this.webhooks = new WebhookManager({
      dispatch: (entry, event) => this.dispatchWebhook(entry, event),
      log: (level, message) => console[level === "info" ? "log" : level](`[paseo-bot webhook] ${message}`),
    });
    this.callbackServer = new CallbackServer({
      onAction: (spec, ctx) => this.handleCardCallbackAction(spec, ctx),
      onWebhook: (hookId, rawBody, headers) => this.webhooks.handleIncoming(hookId, rawBody, headers),
      onStudioGenerate: (session, payload) => this.handleStudioGenerate(session, payload),
      onStudioJobStatus: (session, jobId) => this.getStudioJobStatus(session, jobId),
      log: (level, message) => console[level === "info" ? "log" : level](`[paseo-bot callback] ${message}`),
    });
    this.consoleServer = new BotConsoleServer({
      home: this.home,
      handlers: {
        list: () => this.list(),
        saveEnabled: async (id, enabled, revision) => {
          const current = this.registry.get(id);
          if (!current) throw new UserFacingError("机器人不存在。");
          return this.save({ id, revision: revision ?? current.revision, enabled });
        },
        listSchedules: (connectionId) => this.listSchedules(connectionId),
        listScheduleRuns: (opts) => this.listScheduleRuns(opts),
        upsertSchedule: (input) => this.upsertSchedule(input),
        deleteSchedule: (id) => this.deleteSchedule(id),
        runScheduleNow: (id) => this.runScheduleNow(id),
        getSpaceFiles: (id) => this.getSpaceFiles(id),
        saveSpaceMarkdown: (id, file, content, opts) => this.saveSpaceMarkdown(id, file, content, opts),
        getSpaceCapabilities: (id) => this.getSpaceCapabilities(id),
        saveSpaceCapabilities: (id, capabilities) => this.saveSpaceCapabilitiesConfig(id, capabilities),
        getMemoryOverview: (id) => this.getMemoryOverview(id),
        searchMemory: (id, query, opts) => this.searchMemory(id, query, opts),
        saveMemory: (id, input) => this.saveMemory(id, input),
        forgetMemory: (id, entryId) => this.forgetMemory(id, entryId),
        consolidateMemory: (id) => this.consolidateMemory(id),
        readMemoryDocument: (id, uri) => this.readMemoryDocument(id, uri),
        listRecentActivity: (opts) => this.listRecentActivity(opts),
        listBotActivity: (id, limit) => this.listBotActivity(id, limit),
        getHealthStatus: (refresh) => this.getHealthStatus(refresh),
        listWebhooks: (connectionId) => this.listWebhooks(connectionId),
        upsertWebhook: (input) => this.upsertWebhook(input),
        deleteWebhook: (id) => this.deleteWebhook(id),
        testWebhook: (id, payload) => this.testWebhook(id, payload),
        listSnapshots: (limit) => this.listConfigSnapshots(limit),
        rollbackSnapshot: (id) => this.rollbackConfigSnapshot(id),
        getCompat: () => this.compatReport,
        subscribeEvents: (listener) => this.subscribeEvents(listener),
        eventSnapshot: (reason, connectionId) => this.eventSnapshot(reason, connectionId),
      },
      log: (level, message) => console[level === "info" ? "log" : level](`[paseo-bot console] ${message}`),
    });
    this.healthMonitor = new HealthMonitor({
      listChannelProbes: () =>
        this.registry.list().map((c) => {
          const err = this.errors.get(c.id) ?? null;
          const isReady = this.ready.has(c.id);
          const isActive = this.active.has(c.id);
          const status = !c.enabled ? "disabled" : err ? "error" : isReady ? "connected" : isActive ? "connecting" : "disconnected";
          return { botId: c.id, name: c.name, channel: c.channel, enabled: c.enabled, status, error: err };
        }),
      reconnectChannel: async (botId) => {
        const conn = this.registry.get(botId);
        if (!conn || !conn.enabled) return;
        await this.deactivate(botId).catch(() => {});
        await this.activate(conn);
      },
      probeOpenViking: async () => {
        const shared = this.resolveSharedOpenViking();
        if (!shared?.enabled) return { configured: false, ok: true, detail: "未配置全局 OpenViking" };
        const res = await probeMemoryBackend(
          "health-probe",
          botMemoryConfigSchema.parse({ backend: "openviking", openVikingUrl: shared.url }),
          shared.apiKey,
        );
        return { configured: true, ok: res.ok, detail: res.detail };
      },
      probeCallback: () => ({
        active: this.callbackServer.active,
        detail: this.callbackServer.active ? `就绪 (${this.callbackServer.publicBaseUrl})` : "未启用公网回调",
      }),
      probeConsole: () => this.consoleServer.probe(),
      recoverConsole: () => this.consoleServer.ensureHealthy(),
      onHealthEvent: (botId, title, summary, status) => {
        this.runtimeDb.record({ botId, kind: "health", title, summary, status });
        this.emitChange("health_alert", botId);
      },
      log: (level, message) => console[level === "info" ? "log" : level](message),
    });
  }

  setSettingsReader(read: () => Promise<ImSettings>): void {
    this.readSettings = read;
  }

  /** Capture the host-injected PaseoApi from RPC/hook contexts (works seamlessly on desktop/remote hosts). */
  provideHostApi(api: PaseoApi | undefined | null): void {
    if (!api) return;
    this.hostApi = api;
    if (this.daemonConnection) {
      const old = this.daemonConnection;
      this.daemonConnection = null;
      this.daemonPromise = null;
      void old.close().catch(() => {});
    }
  }

  /** Subscribe to live connection/group/conversation/memory/schedule/A2A changes (backs `im.events`). */
  subscribeEvents(listener: (event: ImEvent) => void): () => void {
    this.events.on("change", listener);
    return () => {
      this.events.off("change", listener);
    };
  }

  eventSnapshot(reason = "connected", connectionId: string | null = null): ImEvent {
    return {
      version: this.eventVersion,
      reason,
      connectionId,
      at: new Date().toISOString(),
    };
  }

  private emitChange(reason: string, connectionId: string | null = null): void {
    this.eventVersion += 1;
    const event = this.eventSnapshot(reason, connectionId);
    this.events.emit("change", event);
  }

  private makeLogger(connection: Connection): (level: "info" | "warn" | "error", message: string) => void {
    return (level, message) =>
      console[level === "info" ? "log" : level](`[paseo-bot ${connection.channel}/${connection.name}] ${message}`);
  }

  private resolveServerId(): string | null {
    if (this.serverIdCache !== undefined) return this.serverIdCache;
    try {
      const file = join(this.home || resolvePaseoHome(), "server-id");
      const value = readFileSync(file, "utf8").trim();
      this.serverIdCache = value || null;
    } catch {
      this.serverIdCache = null;
    }
    return this.serverIdCache;
  }

  private paseoUrlForAgent(agentId?: string | null): string | undefined {
    const serverId = this.resolveServerId();
    if (!serverId) return undefined;
    const trimmedAgent = agentId?.trim();
    return trimmedAgent ? `paseo://h/${serverId}/agent/${trimmedAgent}` : `paseo://h/${serverId}`;
  }

  private latestBotAgentId(connectionId: string): string | null {
    const state = this.active.get(connectionId)?.state.get();
    if (!state) return null;
    const recent = Object.values(state.conversations)
      .filter((entry) => Boolean(entry.agentId))
      .sort((a, b) => b.updatedAt - a.updatedAt)[0];
    return recent?.agentId ?? null;
  }

  private formatLocalTimestamp(timeZone?: string, date = new Date()): string {
    try {
      return new Intl.DateTimeFormat("zh-CN", {
        timeZone: timeZone || "Asia/Shanghai",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        hour12: false,
      }).format(date);
    } catch {
      return date.toLocaleString("zh-CN", { hour12: false });
    }
  }

  settings(): Promise<ImSettings> {
    return this.readSettings();
  }

  start(): void {
    void this.run().catch((error) => {
      console.error(`[paseo-bot] 启动异常：${error instanceof Error ? error.message : String(error)}`);
    });
  }

  private async run(): Promise<void> {
    if (this.controller.signal.aborted) return;
    this.compatReport = await detectRuntimeCompatibility().catch(() => this.compatReport);
    if (!this.compatReport.ok) {
      for (const warning of this.compatReport.warnings) {
        console.warn(`[paseo-bot compat] ⚠️ ${warning}`);
      }
    } else {
      console.log(
        `[paseo-bot] compat ok · plugin=${this.compatReport.pluginVersion} node=${this.compatReport.nodeVersion} paseo=${this.compatReport.paseoVersion ?? "unknown"} (requires Node ${this.compatReport.requiredNode}, Paseo ${this.compatReport.requiredPaseo})`,
      );
    }
    await this.registry.load();
    await this.scheduler.load();
    await this.webhooks.load().catch(() => {});
    if (this.controller.signal.aborted) return;
    await this.callbackServer.start().catch(() => {});
    await this.consoleServer.start().catch(() => {});
    if (this.controller.signal.aborted) return;
    this.sharedOpenVikingCache = loadSharedOpenVikingConfig(openVikingConfigPath(this.home));
    for (const connection of this.registry.list()) {
      if (this.controller.signal.aborted) return;
      await this.readOpenVikingApiKey(connection.id).catch(() => {});
      const spacePath = await this.resolveSpacePath(connection).catch(() => null);
      if (spacePath) {
        await this.refreshMemoryCount(connection.id, spacePath).catch(() => {});
      }
      await this.scheduler.syncManagedConsolidation(connection, Boolean(spacePath)).catch(() => {});
      if (connection.enabled && !this.controller.signal.aborted) {
        void this.activate(connection).catch((error) => {
          console.error(`[paseo-bot ${connection.channel}/${connection.name}] 启动失败：${(error as Error).message}`);
        });
      }
    }
    if (!this.controller.signal.aborted) {
      this.healthMonitor.start();
    }
  }

  stop(): Promise<void> {
    if (!this.stopPromise) {
      this.stopPromise = this.performStop();
    }
    return this.stopPromise;
  }

  private async performStop(): Promise<void> {
    this.controller.abort();
    this.healthMonitor.stop();
    this.scheduler.stop();
    this.webhooks.stop();
    this.deferred.stop();
    this.a2a.close();
    await this.consoleServer.stop().catch(() => {});
    await this.callbackServer.stop().catch(() => {});
    for (const attempt of this.attempts.values()) await attempt.session.stop().catch(() => {});
    this.attempts.clear();
    for (const id of [...this.active.keys()]) await this.deactivate(id).catch(() => {});
    await this.daemonConnection?.close().catch(() => {});
    this.daemonConnection = null;
    this.daemonPromise = null;
    this.hostApi = null;
    this.choicesCache.clear();
    this.studioJobs.clear();
    this.spacePathCache.clear();
    this.memoryCountCache.clear();
    this.openVikingKeyCache.clear();
    this.errors.clear();
    this.ready.clear();
    this.connChains.clear();
    clearMemoryCaches();
    this.runtimeDb.close();
    this.events.removeAllListeners();
  }

  /** Bounded retry; prefers host-injected PaseoApi, falls back to local daemon client. */
  daemon(): Promise<PaseoApi> {
    if (this.hostApi) return Promise.resolve(this.hostApi);
    if (!this.daemonPromise) {
      this.daemonPromise = this.connectDaemon();
    }
    return this.daemonPromise;
  }

  private async connectDaemon(): Promise<PaseoApi> {
    const home = this.home || process.env.PASEO_HOME || "";
    const deadline = Date.now() + 60_000;
    let lastError: Error | null = null;
    while (!this.controller.signal.aborted && Date.now() < deadline) {
      try {
        const conn = await connectLocalDaemon(home);
        if (this.controller.signal.aborted) {
          await conn.close().catch(() => {});
          throw new UserFacingError("插件正在停止，无法连接本地 Paseo daemon。");
        }
        this.daemonConnection = conn;
        return conn.api;
      } catch (error) {
        if (error instanceof UserFacingError && this.controller.signal.aborted) {
          this.daemonPromise = null;
          throw error;
        }
        lastError = error as Error;
        await sleep(5000, this.controller.signal).catch(() => {
          throw new UserFacingError("插件正在停止，无法连接本地 Paseo daemon。");
        });
      }
    }
    this.daemonPromise = null;
    throw new UserFacingError(`无法连接本地 Paseo daemon：${lastError?.message ?? "超时"}`);
  }

  private definition(channel: ChannelId): ChannelDefinition {
    const definition = CHANNEL_DEFINITIONS[channel];
    if (!definition) throw new UserFacingError(`未实现的渠道：${channel}`);
    return definition;
  }

  /** 同渠道同名多实例会竞速同一渠道会话（如双写同一凭据目录或争抢长连接）。
   * 注册与启动时显式报错，不静默放行。 */
  private assertNoDuplicateChannelInstance(channel: BotChannelId, name: string, selfId: string | null): void {
    const clash = this.registry
      .list()
      .find((entry) => entry.enabled && entry.id !== selfId && entry.channel === channel && entry.name === name);
    if (clash) {
      throw new UserFacingError(
        `已存在同渠道同名的启用机器人「${clash.name}」（${clash.id.slice(0, 8)}）；请先改名或停用原机器人。`,
      );
    }
  }

  /** Resolve effective Space directory path for a bot (explicit override > space target > project/workspace dir). */
  async resolveSpacePath(connection: Connection): Promise<string | null> {
    const explicit = connection.bot?.spacePath?.trim();
    if (explicit) {
      const normalized = resolve(expandTildePath(explicit));
      this.spacePathCache.set(connection.id, normalized);
      return normalized;
    }
    if (connection.target?.kind === "space") {
      const normalized = resolve(expandTildePath(connection.target.path));
      this.spacePathCache.set(connection.id, normalized);
      return normalized;
    }
    if (connection.target?.kind === "project" || connection.target?.kind === "workspace") {
      const target = connection.target;
      const cached = this.spacePathCache.get(connection.id);
      if (cached) return cached;
      try {
        const choices = await this.choices();
        if (target.kind === "project") {
          const project = choices.projects.find((entry) => entry.id === target.projectId);
          if (project?.path) {
            const normalized = resolve(project.path);
            this.spacePathCache.set(connection.id, normalized);
            return normalized;
          }
        } else {
          const workspace = choices.workspaces.find((entry) => entry.id === target.workspaceId);
          if (workspace?.directory) {
            const normalized = resolve(workspace.directory);
            this.spacePathCache.set(connection.id, normalized);
            return normalized;
          }
        }
      } catch {
        // Daemon might still be starting up.
      }
    }
    return null;
  }

  private syncSpacePathFromConfig(connection: Connection): string | null {
    const explicit = connection.bot?.spacePath?.trim();
    if (explicit) {
      const normalized = resolve(expandTildePath(explicit));
      this.spacePathCache.set(connection.id, normalized);
      return normalized;
    }
    if (connection.target?.kind === "space") {
      const normalized = resolve(expandTildePath(connection.target.path));
      this.spacePathCache.set(connection.id, normalized);
      return normalized;
    }
    return this.spacePathCache.get(connection.id) ?? null;
  }

  private async refreshMemoryCount(connectionId: string, spacePath: string | null): Promise<number> {
    if (!spacePath || !existsSync(spacePath)) {
      this.memoryCountCache.set(connectionId, 0);
      return 0;
    }
    try {
      const content = await readFile(join(spacePath, "MEMORY.md"), "utf8");
      const count = parseMemoryEntries(content).length;
      this.memoryCountCache.set(connectionId, count);
      return count;
    } catch {
      this.memoryCountCache.set(connectionId, 0);
      return 0;
    }
  }

  findBotBySpacePath(cwd: string): Connection | undefined {
    if (!cwd?.trim()) return undefined;
    const normalizedCwd = resolve(cwd);
    const all = this.registry.list();
    for (const connection of all) {
      const space = this.syncSpacePathFromConfig(connection);
      if (space && resolve(space) === normalizedCwd) return connection;
    }
    return undefined;
  }

  /** Build Paseo native agent tools for `agent.open.before` whenever a session belongs to a Bot Space. */
  buildToolsForSessionOpen(request: {
    cwd: string;
    labels: Readonly<Record<string, string>>;
    tools: AgentToolDefinition[];
  }): AgentToolDefinition[] | null {
    // Ephemeral subagents (e.g. Gemini image generator) stay strictly isolated from bot business tools.
    if (request.labels[SUBAGENT_ROLE_LABEL]) return null;
    const existingNames = new Set(request.tools.map((tool) => tool.name));
    if (existingNames.has("im_memory_search") && existingNames.has("im_bot_ask")) {
      return null;
    }
    const labelBotId = request.labels[CONNECTION_LABEL];
    const bot =
      (labelBotId ? this.registry.get(labelBotId) : undefined) ?? this.findBotBySpacePath(request.cwd);
    if (!bot || !bot.enabled) return null;

    const spacePath =
      request.labels[SPACE_LABEL] ||
      this.syncSpacePathFromConfig(bot) ||
      (request.cwd?.trim() ? resolve(request.cwd) : null);
    const defaultChatId =
      request.labels[TARGET_CHAT_LABEL]?.trim() ||
      extractChatIdFromConvKey(request.labels[CONVERSATION_LABEL]);
    const a2aTrace = (request.labels[A2A_TRACE_LABEL] ?? "")
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean);

    const injected = buildBotAgentTools({
      bot,
      spacePath,
      defaultChatId,
      a2aTrace,
      scheduler: this.scheduler,
      a2a: this.a2a,
      mediaPublisher: this.callbackServer,
      sendCard: (cardInput) => this.sendBotCard({ id: bot.id, ...cardInput }),
      generateImages: (imgInput) => this.generateBotImages({ id: bot.id, ...imgInput }),
      openImageStudio: (studioInput) => this.openBotImageStudio({ id: bot.id, ...studioInput }),
      openVikingApiKey: this.getCachedOpenVikingApiKey(bot.id),
      onMemoryChanged: (botId) => {
        if (spacePath) void this.refreshMemoryCount(botId, spacePath);
        this.emitChange("memory_updated", botId);
      },
      onSecurityAudit: (title, summary, status = "info") => {
        this.runtimeDb.record({ botId: bot.id, kind: "security", title, summary, status });
      },
    }).filter((tool) => !existingNames.has(tool.name));

    return injected.length ? injected : null;
  }

  private resolveSharedOpenViking(): SharedOpenVikingConfig | null {
    if (this.sharedOpenVikingCache === undefined) {
      this.sharedOpenVikingCache = loadSharedOpenVikingConfig(openVikingConfigPath(this.home));
    }
    return this.sharedOpenVikingCache;
  }

  private getCachedOpenVikingApiKey(id: string): string | undefined {
    const perBot = this.openVikingKeyCache.get(id)?.trim();
    if (perBot) return perBot;
    return this.resolveSharedOpenViking()?.apiKey;
  }

  private applyDefaultMemoryBackend(bot?: BotConfig): BotConfig | undefined {
    const shared = this.resolveSharedOpenViking();
    if (!shared?.enabled || !shared.url) return bot;
    const resolved = resolveBotConfig(bot);
    const isUntouchedDefault =
      resolved.memory.backend === "local" &&
      (!resolved.memory.openVikingUrl || resolved.memory.openVikingUrl === "http://127.0.0.1:1933");
    if (!isUntouchedDefault) return bot;
    return {
      ...resolved,
      memory: {
        ...resolved.memory,
        backend: "openviking",
        openVikingUrl: shared.url,
      },
    };
  }

  async connect(input: ConnectInput): Promise<{ id: string; detail: string | null }> {
    this.assertNoDuplicateChannelInstance(input.channel, input.name, null);
    const resolvedBot = this.applyDefaultMemoryBackend(input.bot);

    if (input.channel === "internal") {
      const candidate = {
        id: randomUUID(),
        channel: "internal" as const,
        name: input.name,
        enabled: true,
        target: input.target ?? null,
        policy: input.policy ?? emptyPolicy(),
        bindings: {},
        ...(resolvedBot ? { bot: resolvedBot } : {}),
        revision: 0,
      };
      const connection = connectionSchema.parse(candidate) as Connection;
      await this.registry.add(connection);
      const spacePath = await this.resolveSpacePath(connection);
      if (spacePath) {
        const botCfg = resolveBotConfig(connection.bot);
        await ensureSpaceScaffold(spacePath, {
          name: connection.name,
          role: botCfg.identity.role,
          description: botCfg.identity.description,
          skills: botCfg.identity.skills,
          greeting: botCfg.identity.greeting,
        }).catch(() => {});
        await this.refreshMemoryCount(connection.id, spacePath).catch(() => {});
      }
      await this.scheduler.syncManagedConsolidation(connection, Boolean(spacePath));
      if (connection.enabled) {
        await this.activate(connection).catch(() => {});
      }
      this.emitChange("connected", connection.id);
      return { id: connection.id, detail: null };
    }

    const definition = this.definition(input.channel);
    definition.checkPlatform?.();
    const rawFields = input.fields ?? {};
    const isPendingPairing = Boolean(definition.pairing) && Object.keys(rawFields).length === 0;
    const configured = isPendingPairing ? { config: {}, secrets: {} } : definition.configure(rawFields);
    const candidate = {
      id: randomUUID(),
      channel: input.channel,
      name: input.name,
      enabled: !isPendingPairing,
      target: input.target ?? null,
      policy: input.policy ?? emptyPolicy(),
      bindings: {},
      ...(resolvedBot ? { bot: resolvedBot } : {}),
      revision: 0,
      ...configured.config,
    };
    const connection = connectionSchema.parse(candidate) as Connection;
    await this.registry.add(connection);
    if (Object.keys(configured.secrets).length > 0) {
      await this.secrets.write(connection.id, configured.secrets);
    }
    const spacePath = await this.resolveSpacePath(connection);
    if (spacePath) {
      const botCfg = resolveBotConfig(connection.bot);
      await ensureSpaceScaffold(spacePath, {
        name: connection.name,
        role: botCfg.identity.role,
        description: botCfg.identity.description,
        skills: botCfg.identity.skills,
        greeting: botCfg.identity.greeting,
      }).catch(() => {});
      await this.refreshMemoryCount(connection.id, spacePath).catch(() => {});
    }
    await this.scheduler.syncManagedConsolidation(connection, Boolean(spacePath));
    this.emitChange("connected", connection.id);
    if (connection.enabled) {
      void this.activate(connection).catch(() => {});
    }
    return { id: connection.id, detail: isPendingPairing ? "已创建待扫码连接，请扫描二维码完成配对。" : null };
  }

  async save(input: {
    id: string;
    revision: number;
    name?: string;
    enabled?: boolean;
    target?: Connection["target"];
    bindings?: Record<string, Target>;
    policy?: Connection["policy"];
    bot?: BotConfig;
  }): Promise<{ connection: Connection }> {
    const current = this.registry.get(input.id);
    if (!current) throw new UserFacingError("连接不存在。");
    const normalizedBot = (() => {
      if (input.bot === undefined) return undefined;
      const shared = this.resolveSharedOpenViking();
      if (
        shared?.url &&
        input.bot.memory?.backend === "openviking" &&
        (!input.bot.memory.openVikingUrl || input.bot.memory.openVikingUrl === "http://127.0.0.1:1933")
      ) {
        return {
          ...input.bot,
          memory: { ...input.bot.memory, openVikingUrl: shared.url },
        };
      }
      return input.bot;
    })();
    const next = connectionSchema.parse({
      ...current,
      ...(input.name !== undefined ? { name: input.name } : {}),
      ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
      ...(input.target !== undefined ? { target: input.target } : {}),
      ...(input.bindings !== undefined ? { bindings: input.bindings } : {}),
      ...(input.policy !== undefined ? { policy: input.policy } : {}),
      ...(normalizedBot !== undefined ? { bot: normalizedBot } : {}),
      revision: input.revision,
    }) as Connection;

    if (next.enabled) {
      this.assertNoDuplicateChannelInstance(next.channel, next.name, next.id);
    }
    const previousAgent = current.target?.kind === "agent" ? current.target.agentId : null;
    const nextAgent = next.target?.kind === "agent" ? next.target.agentId : null;
    if (input.target !== undefined && previousAgent && previousAgent !== nextAgent) {
      next.bindings = migrateBindingTargets(next.bindings, previousAgent, next.target);
    }
    await this.snapshots.capture(this.registry.snapshot(), `save:${current.name} (v${current.revision})`).catch(() => {});
    const saved = await this.registry.replace(next);

    // Clear stale space cache when target or bot config changed, then re-resolve & scaffold.
    if (input.target !== undefined || input.bot !== undefined) {
      this.spacePathCache.delete(saved.id);
    }
    const spacePath = await this.resolveSpacePath(saved);
    if (spacePath) {
      const botCfg = resolveBotConfig(saved.bot);
      await ensureSpaceScaffold(spacePath, {
        name: saved.name,
        role: botCfg.identity.role,
        description: botCfg.identity.description,
        skills: botCfg.identity.skills,
        greeting: botCfg.identity.greeting,
      }).catch(() => {});
      if (input.name !== undefined || input.bot !== undefined) {
        await syncSoulFrontmatter(spacePath, {
          name: saved.name,
          role: botCfg.identity.role,
          description: botCfg.identity.description,
          skills: botCfg.identity.skills,
          greeting: botCfg.identity.greeting,
        }).catch(() => {});
      }
    }
    await this.refreshMemoryCount(saved.id, spacePath).catch(() => {});
    await this.scheduler.syncManagedConsolidation(saved, Boolean(spacePath));

    if (input.target !== undefined || input.bindings !== undefined) {
      const sharedAgentId =
        saved.target?.kind === "agent" && saved.target.sharedHistory !== false ? saved.target.agentId : null;
      const singleAgentId =
        saved.target?.kind === "agent" && saved.target.sharedHistory === false ? saved.target.agentId : null;
      let singleAgentClaimed = false;
      const live = this.active.get(saved.id);
      let state = live?.state;
      if (!state) {
        state = new StateStore(saved.id);
        await state.load();
      }
      await state.mutate((draft) => {
        for (const [key, conversation] of Object.entries(draft.conversations)) {
          const explicit = saved.bindings[key];
          let expected: string | null = null;
          if (explicit?.kind === "agent") {
            expected = explicit.agentId;
          } else if (sharedAgentId) {
            expected = sharedAgentId;
          } else if (singleAgentId && conversation.agentId === singleAgentId && !singleAgentClaimed) {
            expected = singleAgentId;
            singleAgentClaimed = true;
          }
          if (conversation.agentId !== expected) conversation.agentId = expected;
        }
      });
    }
    const entry = this.active.get(saved.id);
    if (saved.enabled && !entry) {
      void this.activate(saved).catch(() => {});
    } else if (!saved.enabled && entry) {
      await this.deactivate(saved.id);
    }
    this.emitChange("saved", saved.id);
    return { connection: saved };
  }

  async disconnect(id: string): Promise<{ removed: boolean }> {
    for (const [attemptId, attempt] of [...this.attempts.entries()]) {
      if (attempt.connectionId === id) {
        this.attempts.delete(attemptId);
        await attempt.session.stop().catch(() => {});
      }
    }
    await this.deactivate(id).catch(() => {});
    await this.scheduler.removeForConnection(id).catch(() => {});
    await this.webhooks.deleteByConnection(id).catch(() => {});
    const removed = await this.registry.remove(id);
    await this.secrets.remove(id);
    if (removed) {
      await rm(connectionRoot(id), { recursive: true, force: true }).catch(() => {});
      this.runtimeDb.clearBot(id);
      this.errors.delete(id);
      this.ready.delete(id);
      this.spacePathCache.delete(id);
      this.memoryCountCache.delete(id);
      this.openVikingKeyCache.delete(id);
      this.connChains.delete(id);
      clearMemoryCaches();
      this.emitChange("disconnected", id);
    }
    return { removed };
  }

  /** Attach or replace an external IM channel on an existing bot without losing Space, Memory, Schedules, or A2A ID. */
  async bindChannel(input: {
    id: string;
    channel: ChannelId;
    fields: Record<string, string>;
  }): Promise<{ connection: Connection }> {
    const current = this.registry.get(input.id);
    if (!current) throw new UserFacingError("机器人不存在。");
    const definition = this.definition(input.channel);
    definition.checkPlatform?.();
    this.assertNoDuplicateChannelInstance(input.channel, current.name, current.id);
    const rawFields = input.fields ?? {};
    const isPendingPairing = Boolean(definition.pairing) && Object.keys(rawFields).length === 0;
    const configured = isPendingPairing ? { config: {}, secrets: {} } : definition.configure(rawFields);

    await this.deactivate(current.id).catch(() => {});
    const oldChannelSecretKeys = current.channel === "internal" ? [] : SECRET_KEYS[current.channel];
    const nextChannelSecretKeys = SECRET_KEYS[input.channel];
    const keysToClear = Array.from(new Set([...oldChannelSecretKeys, ...nextChannelSecretKeys]));
    await this.secrets.deleteKeys(current.id, keysToClear).catch(() => {});

    const candidate = connectionSchema.parse({
      id: current.id,
      name: current.name,
      enabled: isPendingPairing ? false : current.enabled,
      target: current.target,
      policy: current.policy,
      bindings: current.bindings,
      ...(current.bot ? { bot: current.bot } : {}),
      revision: current.revision,
      channel: input.channel,
      ...configured.config,
    }) as Connection;

    const saved = await this.registry.replace(candidate);
    if (Object.keys(configured.secrets).length > 0) {
      await this.secrets.merge(saved.id, configured.secrets);
    }
    this.errors.delete(saved.id);
    if (saved.enabled) {
      void this.activate(saved).catch(() => {});
    }
    this.runtimeDb.record({
      botId: saved.id,
      kind: "channel",
      title: `已挂载通道：${CHANNEL_SPECS[input.channel].title}`,
      status: "ok",
    });
    this.emitChange("channel_bound", saved.id);
    return { connection: saved };
  }

  /** Detach an external IM channel, converting the bot cleanly back into a standalone Space bot. */
  async unbindChannel(id: string): Promise<{ connection: Connection }> {
    const current = this.registry.get(id);
    if (!current) throw new UserFacingError("机器人不存在。");
    if (current.channel === "internal") return { connection: current };

    await this.deactivate(current.id).catch(() => {});
    await this.secrets.deleteKeys(current.id, SECRET_KEYS[current.channel]).catch(() => {});
    const candidate = connectionSchema.parse({
      id: current.id,
      name: current.name,
      enabled: current.enabled,
      target: current.target,
      policy: current.policy,
      bindings: current.bindings,
      ...(current.bot ? { bot: current.bot } : {}),
      revision: current.revision,
      channel: "internal",
    }) as Connection;

    const saved = await this.registry.replace(candidate);
    this.errors.delete(saved.id);
    if (saved.enabled) {
      await this.activate(saved).catch(() => {});
    }
    this.runtimeDb.record({
      botId: saved.id,
      kind: "channel",
      title: "已解绑外部通道（转为本地 Space 机器人）",
      status: "info",
    });
    this.emitChange("channel_unbound", saved.id);
    return { connection: saved };
  }

  async revoke(id: string, chatId: string): Promise<{ revoked: boolean }> {
    const state = this.active.get(id)?.state;
    if (!state) return { revoked: false };
    await state.mutate((draft) => {
      delete draft.groups[chatId];
    });
    await this.registry.mutate(id, (entry) => ({
      ...entry,
      bindings: Object.fromEntries(
        Object.entries(entry.bindings).filter(([key]) => key !== chatId && extractChatIdFromConvKey(key) !== chatId),
      ),
    }) as Connection);
    await this.active.get(id)?.adapter?.leaveChat?.(chatId).catch(() => {});
    this.emitChange("group_revoked", id);
    return { revoked: true };
  }

  async review(id: string, chatId: string, approve: boolean): Promise<{ approved: boolean }> {
    const state = this.active.get(id)?.state;
    if (!state) throw new UserFacingError("连接未运行，无法审批。");
    const pending = state.get().pendingGroups[chatId];
    if (!pending) return { approved: false };
    await state.mutate((draft) => {
      delete draft.pendingGroups[chatId];
      if (approve) draft.groups[chatId] = pending;
    });
    if (!approve) {
      await this.active.get(id)?.adapter?.leaveChat?.(chatId).catch(() => {});
    }
    this.emitChange("group_reviewed", id);
    return { approved: approve };
  }

  async pairingStart(channel: ChannelId, connectionId?: string, _mode?: "qr" | "owner"): Promise<{ attemptId: string; code?: string }> {
    const definition = this.definition(channel);
    if (!definition.pairing) {
      throw new UserFacingError("该渠道无需扫码配对，请直接填写凭据。");
    }
    let connection: Connection;
    if (connectionId) {
      const existing = this.registry.get(connectionId);
      if (!existing || existing.channel !== channel) throw new UserFacingError("连接不存在或渠道不匹配。");
      connection = existing;
      if (existing.enabled && this.active.has(existing.id)) {
        await this.deactivate(existing.id);
      }
    } else {
      const orphan = [...this.registry.list()]
        .reverse()
        .find((entry) => entry.channel === channel && !entry.enabled && entry.target === null);
      const orphanSecrets = orphan ? await this.secrets.read(orphan.id).catch(() => undefined) : undefined;
      if (orphan && Object.keys(orphanSecrets ?? {}).length === 0) {
        connection = orphan;
      } else {
        const created = connectionSchema.parse({
          id: randomUUID(),
          channel,
          name: `${CHANNEL_SPECS[channel].title} 配对`,
          enabled: false,
          target: null,
          policy: emptyPolicy(),
          bindings: {},
          revision: 0,
        }) as Connection;
        await this.registry.add(created);
        connection = created;
      }
    }
    for (const [oldAttemptId, oldAttempt] of [...this.attempts.entries()]) {
      if (oldAttempt.connectionId === connection.id) {
        await oldAttempt.session.stop().catch(() => {});
        this.attempts.delete(oldAttemptId);
      }
    }
    definition.checkPlatform?.();
    const attemptId = randomUUID().replace(/-/g, "").slice(0, 24);
    const session = definition.pairing?.(connection.id, connectionRoot(connection.id));
    if (!session) throw new UserFacingError("该渠道无需扫码配对，请直接填写凭据。");
    await session.start();
    this.attempts.set(attemptId, {
      channel,
      connectionId: connection.id,
      session,
      expiresAt: Date.now() + pairingTtlMs,
    });
    return { attemptId };
  }

  async pairingPoll(attemptId: string): Promise<{
    status: "pending" | "scanned" | "ok" | "expired" | "failed" | "none";
    qrDataUrl?: string;
    detail?: string | null;
    connectionId?: string;
    ownerId?: string;
  }> {
    const attempt = this.attempts.get(attemptId);
    if (!attempt) return { status: "expired", detail: "配对会话不存在或已失效，请重新发起。" };
    if (Date.now() > attempt.expiresAt) {
      this.attempts.delete(attemptId);
      await attempt.session.stop().catch(() => {});
      return { status: "expired" };
    }
    const status = await attempt.session.poll();
    if (status.status === "ok") {
      this.attempts.delete(attemptId);
      const definition = this.definition(attempt.channel);
      const configured = definition.configure(status.fields);
      const current = this.registry.get(attempt.connectionId);
      if (current) {
        await this.secrets.merge(current.id, configured.secrets);
        const saved = await this.registry.mutate(
          current.id,
          (entry) => connectionSchema.parse({ ...entry, ...configured.config, enabled: true }) as Connection,
        );
        if (saved) {
          this.errors.delete(saved.id);
          await this.activate(saved).catch(() => {});
          this.emitChange("paired", saved.id);
        }
      }
      await attempt.session.stop().catch(() => {});
      return { status: "ok", connectionId: attempt.connectionId, detail: status.detail ?? null };
    }
    if (status.status === "failed") {
      this.attempts.delete(attemptId);
      await attempt.session.stop().catch(() => {});
      return { status: "failed", detail: status.detail };
    }
    if (status.status === "expired") {
      this.attempts.delete(attemptId);
      await attempt.session.stop().catch(() => {});
      return { status: "expired" };
    }
    if (status.status === "scanned") return { status: "scanned" };
    return { status: "pending", qrDataUrl: status.qrDataUrl, detail: status.detail ?? null };
  }

  async test(id: string): Promise<{ ok: boolean; detail: string | null }> {
    const connection = this.registry.get(id);
    if (!connection) throw new UserFacingError("连接不存在。");

    if (connection.channel === "internal") {
      if (!connection.enabled) throw new UserFacingError("该机器人已停用，请先启用后再测试。");
      const spacePath = await this.resolveSpacePath(connection);
      if (!connection.target) {
        return { ok: false, detail: "尚未绑定 Space 目录或模型去向。" };
      }
      if (spacePath && !existsSync(spacePath)) {
        return { ok: false, detail: `Space 目录不存在：${spacePath}` };
      }
      await this.daemon();
      return {
        ok: true,
        detail: spacePath ? `Space 机器人就绪（${spacePath}）` : "内部机器人就绪",
      };
    }

    let entry = this.active.get(id);
    if (!entry) {
      if (!connection.enabled) throw new UserFacingError("连接已停用，请先启用后再测试。");
      await this.activate(connection);
      entry = this.active.get(id);
      if (!entry) throw new UserFacingError("连接启动失败，请查看错误信息。");
      await entry.startTask.catch(() => {});
    }
    if (!entry.adapter?.testConnection) {
      return { ok: this.ready.has(id), detail: this.errors.get(id) ?? null };
    }
    const result = await entry.adapter.testConnection();
    return { ok: result.ok, detail: result.detail ?? null };
  }

  private chainForConnection(id: string): WriteChain {
    let chain = this.connChains.get(id);
    if (!chain) {
      chain = new WriteChain();
      this.connChains.set(id, chain);
    }
    return chain;
  }

  private activate(connection: Connection): Promise<void> {
    return this.chainForConnection(connection.id).run(() => this.activateUnlocked(connection));
  }

  private async activateUnlocked(connection: Connection): Promise<void> {
    if (this.controller.signal.aborted) return;
    await this.deactivateUnlocked(connection.id).catch(() => {});
    this.assertNoDuplicateChannelInstance(connection.channel, connection.name, connection.id);
    const state = new StateStore(connection.id);
    await state.load();
    const connController = new AbortController();
    const connSignal = AbortSignal.any([this.controller.signal, connController.signal]);

    if (connection.channel === "internal") {
      const spacePath = await this.resolveSpacePath(connection).catch(() => null);
      if (spacePath) {
        const botCfg = resolveBotConfig(connection.bot);
        await ensureSpaceScaffold(spacePath, {
          name: connection.name,
          role: botCfg.identity.role,
          description: botCfg.identity.description,
          skills: botCfg.identity.skills,
          greeting: botCfg.identity.greeting,
        }).catch(() => {});
      }
      this.active.set(connection.id, {
        adapter: null,
        bridge: null,
        state,
        controller: connController,
        startTask: Promise.resolve(),
      });
      this.ready.add(connection.id);
      this.errors.delete(connection.id);
      this.emitChange("ready", connection.id);
      return;
    }

    const definition = this.definition(connection.channel);
    definition.checkPlatform?.();
    const secrets = (await this.secrets.read(connection.id)) ?? {};
    let adapter: ChannelAdapter | null = null;
    const bridge = new Bridge(
      {
        connectionId: connection.id,
        config: () => this.registry.get(connection.id) ?? connection,
        adapter: () => {
          if (!adapter) throw new UserFacingError("适配器尚未就绪。");
          return adapter;
        },
        state,
        queue: this.queue,
        daemon: () => this.daemon(),
        settings: () => this.settings(),
        deferred: { track: (id) => this.deferred.track(id), resolve: (id) => this.deferred.resolve(id) },
        signal: connSignal,
        log: (level, message) =>
          console[level === "info" ? "log" : level](`[paseo-bot ${connection.channel}/${connection.name}] ${message}`),
        onActivity: (event) => {
          this.runtimeDb.record({
            botId: connection.id,
            kind: event.kind,
            title: event.title,
            summary: event.summary,
            status: event.status,
            agentId: event.agentId ?? null,
            durationMs: event.durationMs ?? null,
          });
          this.emitChange("activity", connection.id);
        },
        paseoUrlForAgent: (agentId) => this.paseoUrlForAgent(agentId),
        cardActions: this.callbackServer,
        mediaPublisher: this.callbackServer,
        resolveSpacePath: () => this.syncSpacePathFromConfig(this.registry.get(connection.id) ?? connection),
        openImageStudio: (studioInput) => this.openBotImageStudio({ id: connection.id, ...studioInput }),
      },
      new Router(() => this.daemon(), this.makeLogger(connection)),
    );
    let entry!: ActiveConnection;
    const context: AdapterContext = {
      connectionId: connection.id,
      config: connection,
      secrets,
      dataDir: connectionRoot(connection.id),
      mediaDir: join(connectionRoot(connection.id), "media"),
      signal: connSignal,
      settings: () => this.settings(),
      log: (level, message) =>
        console[level === "info" ? "log" : level](`[paseo-bot ${connection.channel}/${connection.name}] ${message}`),
      onMessage: (message) => {
        if (this.active.get(connection.id) !== entry) return;
        void bridge
          .handle(message)
          .then(() => this.emitChange("message", connection.id))
          .catch((error) => {
            console.error(`[paseo-bot ${connection.channel}] 处理消息失败：${(error as Error).message}`);
          });
      },
      onGroups: (events) => {
        if (this.active.get(connection.id) !== entry) return;
        void this.onGroupEvents(connection.id, events);
      },
      onError: (error) => {
        if (this.active.get(connection.id) !== entry) return;
        this.errors.set(connection.id, error.message);
        this.ready.delete(connection.id);
        this.emitChange("error", connection.id);
        console.error(`[paseo-bot ${connection.channel}/${connection.name}] ${error.message}`);
      },
      updateConfig: async (fields) => {
        if (this.active.get(connection.id) !== entry) return;
        await this.registry.mutate(connection.id, (current) => ({ ...current, ...fields }) as Connection);
        this.emitChange("config_updated", connection.id);
      },
    };
    adapter = definition.create(context);
    entry = { adapter, bridge, state, controller: connController, startTask: Promise.resolve() };
    this.active.set(connection.id, entry);
    entry.startTask = adapter
      .start()
      .then(() => {
        if (this.active.get(connection.id) !== entry) return;
        this.ready.add(connection.id);
        this.errors.delete(connection.id);
        this.emitChange("ready", connection.id);
        this.resumeOrphanJobs(connection, entry);
      })
      .catch((error) => {
        if (this.active.get(connection.id) !== entry) return;
        this.errors.set(connection.id, (error as Error).message);
        this.ready.delete(connection.id);
        this.emitChange("error", connection.id);
        console.error(`[paseo-bot ${connection.channel}/${connection.name}] 启动失败：${(error as Error).message}`);
      });
  }

  private resumeOrphanJobs(connection: Connection, entry: ActiveConnection): void {
    if (!entry.bridge) return;
    const orphans = entry.state.resumableJobs();
    if (!orphans.length) return;
    console.log(`[paseo-bot ${connection.channel}/${connection.name}] 恢复 ${orphans.length} 条中断的在途回复。`);
    for (const job of orphans) {
      void entry.bridge.rerunQueued(job.messageId).catch((error) => {
        console.error(`[paseo-bot ${connection.channel}/${connection.name}] 恢复失败（${job.messageId}）：${(error as Error).message}`);
      });
    }
  }

  private deactivate(id: string): Promise<void> {
    return this.chainForConnection(id).run(() => this.deactivateUnlocked(id));
  }

  private async deactivateUnlocked(id: string): Promise<void> {
    const entry = this.active.get(id);
    if (!entry) return;
    this.active.delete(id);
    this.ready.delete(id);
    entry.controller.abort();
    await entry.adapter?.stop().catch(() => {});
    await entry.state.drain().catch(() => {});
    await entry.startTask.catch(() => {});
  }

  private async onGroupEvents(connectionId: string, events: { chatId: string; title?: string; added: boolean }[]): Promise<void> {
    const connection = this.registry.get(connectionId);
    const state = this.active.get(connectionId)?.state;
    if (!connection || !state) return;
    const admission = connection.policy.groupAdmission;
    await state.mutate((draft) => {
      for (const event of events) {
        if (!event.added) {
          delete draft.groups[event.chatId];
          delete draft.pendingGroups[event.chatId];
          continue;
        }
        if (admission === "everyone") {
          draft.groups[event.chatId] = { title: event.title ?? null };
        } else if (!draft.groups[event.chatId]) {
          draft.pendingGroups[event.chatId] = { title: event.title ?? null };
        }
      }
    });
    this.emitChange("groups", connectionId);
  }

  private async sweepDeferred(jobId: string): Promise<boolean> {
    for (const entry of this.active.values()) {
      if (!entry.bridge) continue;
      const job = entry.state.job(jobId);
      if (!job) continue;
      if (job.delivery === "done") return true;
      if (job.deadlineAt && Date.now() < job.deadlineAt) return false;
      return entry.bridge.resumeDeferred(jobId);
    }
    return true;
  }

  onPermissionRequested(agentId: string, cwd: string, request: { id?: string; kind?: string; name?: string; title?: string }): void {
    const bot = this.findBotBySpacePath(cwd);
    if (!bot) return;
    this.runtimeDb.record({
      botId: bot.id,
      kind: "security",
      title: "Agent 触发权限审批请求",
      summary: `${request.title || request.name || request.kind || "unknown"} (${request.id ?? "-"})`,
      status: "info",
      agentId,
    });
  }

  async onPermissionResolved(agentId: string, requestId: string): Promise<void> {
    for (const entry of this.active.values()) {
      await entry.bridge?.onPermissionResolved(agentId, requestId).catch(() => {});
    }
  }

  // ---------------------------------------------------------------------------
  // Space Files, Memory Vault, Consolidation, Scheduler & A2A Execution
  // ---------------------------------------------------------------------------

  private async requireSpacePath(id: string): Promise<{ connection: Connection; spacePath: string }> {
    const connection = this.registry.get(id);
    if (!connection) throw new UserFacingError("机器人不存在。");
    const spacePath = await this.resolveSpacePath(connection);
    if (!spacePath) {
      throw new UserFacingError("该机器人尚未绑定 Space 目录或项目，请先在「路由与大脑」中配置 Space 目录。");
    }
    return { connection, spacePath };
  }

  async getSpaceFiles(id: string): Promise<SpaceFilesSnapshot> {
    const connection = this.registry.get(id);
    if (!connection) throw new UserFacingError("机器人不存在。");
    const spacePath = await this.resolveSpacePath(connection);
    if (spacePath) {
      const botCfg = resolveBotConfig(connection.bot);
      await ensureSpaceScaffold(spacePath, {
        name: connection.name,
        role: botCfg.identity.role,
        description: botCfg.identity.description,
        skills: botCfg.identity.skills,
        greeting: botCfg.identity.greeting,
      }).catch(() => {});
    }
    const snapshot = await readSpaceSnapshot(spacePath);
    this.memoryCountCache.set(connection.id, snapshot.memoryEntries.length);
    return snapshot;
  }

  async saveSpaceMarkdown(
    id: string,
    file: SpaceFileName,
    content: string,
    options?: { bodyOnly?: boolean },
  ): Promise<{ ok: boolean; spacePath: string }> {
    const { connection, spacePath } = await this.requireSpacePath(id);
    const savedRoot = await saveSpaceFile(spacePath, file, content, options);
    if (file === "MEMORY.md") {
      await this.refreshMemoryCount(connection.id, savedRoot);
    }
    if (file === "SOUL.md" || file === "IDENTITY.md" || file === "TOOLS.md") {
      await this.registry.mutate(connection.id, (cur) => ({ ...cur, revision: cur.revision + 1 }));
    }
    this.emitChange("space_saved", connection.id);
    return { ok: true, spacePath: savedRoot };
  }

  async getSpaceCapabilities(id: string): Promise<{
    spacePath: string | null;
    exists: boolean;
    capabilities: SpaceCapabilitiesConfig;
    toolsMarkdown: string;
  }> {
    const connection = this.registry.get(id);
    if (!connection) throw new UserFacingError("机器人不存在。");
    const spacePath = await this.resolveSpacePath(connection);
    const botCfg = resolveBotConfig(connection.bot);
    return readSpaceCapabilities(spacePath, connection.name, botCfg);
  }

  async saveSpaceCapabilitiesConfig(
    id: string,
    capabilities: SpaceCapabilitiesConfig,
  ): Promise<{
    ok: boolean;
    spacePath: string;
    capabilities: SpaceCapabilitiesConfig;
    toolsMarkdown: string;
  }> {
    const { connection, spacePath } = await this.requireSpacePath(id);
    const saved = await saveSpaceCapabilities(spacePath, connection.name, capabilities);
    await this.registry.mutate(connection.id, (cur) => ({ ...cur, revision: cur.revision + 1 }));
    this.emitChange("space_saved", connection.id);
    return { ok: true, ...saved };
  }

  private async readOpenVikingApiKey(id: string): Promise<string | undefined> {
    const cached = this.openVikingKeyCache.get(id);
    if (cached !== undefined) return cached || this.resolveSharedOpenViking()?.apiKey;
    const secrets = await this.secrets.read(id).catch(() => undefined);
    const key = secrets?.openVikingApiKey?.trim() ?? "";
    this.openVikingKeyCache.set(id, key);
    return key || this.resolveSharedOpenViking()?.apiKey;
  }

  async searchMemory(
    id: string,
    query: string,
    options?: { includeShared?: boolean; scope?: "all" | "private" | "shared"; limit?: number },
  ): Promise<{ hits: MemoryHit[] }> {
    const { connection, spacePath } = await this.requireSpacePath(id);
    const botCfg = resolveBotConfig(connection.bot);
    const openVikingApiKey =
      botCfg.memory.backend === "openviking" ? await this.readOpenVikingApiKey(connection.id) : undefined;
    const hits = await searchSpaceMemory(spacePath, {
      query,
      includeShared: options?.includeShared ?? botCfg.memory.inheritShared,
      scope: options?.scope,
      limit: options?.limit ?? 12,
      openViking:
        botCfg.memory.backend === "openviking"
          ? { botId: connection.id, memory: botCfg.memory, apiKey: openVikingApiKey }
          : undefined,
    });
    return { hits };
  }

  async saveMemory(
    id: string,
    input: { text: string; category?: MemoryCategory; supersedes?: string; dailyOnly?: boolean },
  ): Promise<{ entry: MemoryEntry }> {
    const { connection, spacePath } = await this.requireSpacePath(id);
    const botCfg = resolveBotConfig(connection.bot);
    const openVikingApiKey =
      botCfg.memory.backend === "openviking" ? await this.readOpenVikingApiKey(connection.id) : undefined;
    const entry = await saveMemoryEntry(spacePath, {
      text: input.text,
      category: input.category,
      supersedes: input.supersedes,
      dailyOnly: input.dailyOnly,
      timeZone: botCfg.memory.timezone,
      openViking:
        botCfg.memory.backend === "openviking"
          ? { botId: connection.id, memory: botCfg.memory, apiKey: openVikingApiKey }
          : undefined,
      seed: {
        name: connection.name,
        role: botCfg.identity.role,
        description: botCfg.identity.description,
        skills: botCfg.identity.skills,
        greeting: botCfg.identity.greeting,
      },
    });
    await this.refreshMemoryCount(connection.id, spacePath);
    this.runtimeDb.record({
      botId: connection.id,
      kind: "memory",
      title: `新增长期记忆（${entry.category}）`,
      summary: entry.text,
      status: "ok",
    });
    this.emitChange("memory_saved", connection.id);
    return { entry };
  }

  async forgetMemory(id: string, entryId: string): Promise<{ removed: boolean }> {
    const { connection, spacePath } = await this.requireSpacePath(id);
    const botCfg = resolveBotConfig(connection.bot);
    const openVikingApiKey =
      botCfg.memory.backend === "openviking" ? await this.readOpenVikingApiKey(connection.id) : undefined;
    const removed = await forgetMemoryEntry(
      spacePath,
      entryId,
      botCfg.memory.backend === "openviking"
        ? { botId: connection.id, memory: botCfg.memory, apiKey: openVikingApiKey }
        : undefined,
    );
    if (removed) {
      await this.refreshMemoryCount(connection.id, spacePath);
      this.emitChange("memory_deleted", connection.id);
    }
    return { removed };
  }

  async testMemoryBackend(input: {
    id: string;
    url?: string;
    apiKey?: string;
    saveKey?: boolean;
  }): Promise<{ ok: boolean; backend: "local" | "openviking"; detail: string }> {
    const connection = this.registry.get(input.id);
    if (!connection) throw new UserFacingError("机器人不存在。");
    const botCfg = resolveBotConfig(connection.bot);
    const memoryCfg = input.url?.trim()
      ? { ...botCfg.memory, backend: "openviking" as const, openVikingUrl: input.url.trim() }
      : botCfg.memory;
    let apiKey = input.apiKey?.trim();
    if (input.saveKey && apiKey !== undefined) {
      await this.secrets.merge(connection.id, { openVikingApiKey: apiKey });
      this.openVikingKeyCache.set(connection.id, apiKey);
    }
    if (!apiKey) {
      apiKey = await this.readOpenVikingApiKey(connection.id);
    }
    return probeMemoryBackend(connection.id, memoryCfg, apiKey);
  }

  async getMemoryOverview(id: string): Promise<MemoryOverviewSnapshot> {
    const connection = this.registry.get(id);
    if (!connection) throw new UserFacingError("机器人不存在。");
    const botCfg = resolveBotConfig(connection.bot);
    const spacePath = await this.resolveSpacePath(connection);
    const snapshot = await readSpaceSnapshot(spacePath);
    const localEntries: MemoryOverviewEntry[] = snapshot.memoryEntries.map((entry) => ({
      ...entry,
      source: "local",
    }));

    if (botCfg.memory.backend !== "openviking") {
      return {
        engine: "local",
        connected: true,
        endpoint: "本地 Markdown + Orama",
        namespace: spacePath || "未绑定 Space",
        error: null,
        inheritShared: botCfg.memory.inheritShared,
        privateEntries: localEntries,
        sharedNodes: [],
        layeredSummary: null,
      };
    }

    const apiKey = await this.readOpenVikingApiKey(connection.id);
    const ovCfg = openVikingConfigFromMemory(connection.id, botCfg.memory, apiKey);
    const adapter = new OpenVikingMemoryAdapter(ovCfg);
    const namespace = resolveOpenVikingNamespace(connection.id, botCfg.memory.openVikingNamespace);

    const probe = await adapter.testConnection();
    if (!probe.ok) {
      return {
        engine: "openviking",
        connected: false,
        endpoint: adapter.baseUrl,
        namespace,
        error: probe.detail,
        inheritShared: botCfg.memory.inheritShared,
        privateEntries: localEntries,
        sharedNodes: [],
        layeredSummary: null,
      };
    }

    const [remotePrivate, sharedNodes, layeredSummary] = await Promise.all([
      adapter.listPrivateEntries().catch(() => [] as MemoryOverviewEntry[]),
      botCfg.memory.inheritShared
        ? adapter.listSharedNodes().catch(() => [] as SharedMemoryNode[])
        : Promise.resolve([] as SharedMemoryNode[]),
      adapter
        .loadLayeredSummary(3600, { includeShared: botCfg.memory.inheritShared })
        .catch(() => null),
    ]);

    const seenIds = new Set<string>();
    const mergedPrivate: MemoryOverviewEntry[] = [];
    for (const item of [...remotePrivate, ...localEntries]) {
      if (seenIds.has(item.id)) continue;
      seenIds.add(item.id);
      mergedPrivate.push(item);
    }

    this.memoryCountCache.set(connection.id, mergedPrivate.length);
    return {
      engine: "openviking",
      connected: true,
      endpoint: adapter.baseUrl,
      namespace,
      error: null,
      inheritShared: botCfg.memory.inheritShared,
      privateEntries: mergedPrivate,
      sharedNodes,
      layeredSummary,
    };
  }

  async readMemoryDocument(id: string, uri: string): Promise<MemoryDocumentView> {
    const connection = this.registry.get(id);
    if (!connection) throw new UserFacingError("机器人不存在。");
    const botCfg = resolveBotConfig(connection.bot);
    if (botCfg.memory.backend !== "openviking") {
      throw new UserFacingError("当前机器人处于本地降级模式，不支持读取 OpenViking URI。");
    }
    const apiKey = await this.readOpenVikingApiKey(connection.id);
    const adapter = new OpenVikingMemoryAdapter(openVikingConfigFromMemory(connection.id, botCfg.memory, apiKey));
    return adapter.readDocument(uri, { allowShared: botCfg.memory.inheritShared });
  }

  async getGlobalOpenViking(): Promise<OpenVikingGlobalState> {
    this.sharedOpenVikingCache = loadSharedOpenVikingConfig(openVikingConfigPath(this.home));
    const shared = this.sharedOpenVikingCache;
    if (!shared) {
      return {
        enabled: false,
        url: "http://127.0.0.1:1933",
        hasApiKey: false,
        ok: false,
        detail: "尚未配置全局 OpenViking 服务地址",
        latencyMs: null,
      };
    }
    const started = Date.now();
    const adapter = new OpenVikingMemoryAdapter({
      botId: "global-probe",
      baseUrl: shared.url,
      apiKey: shared.apiKey,
    });
    const probe = await adapter.testConnection();
    return {
      enabled: shared.enabled,
      url: shared.url,
      hasApiKey: Boolean(shared.apiKey),
      ok: probe.ok,
      detail: probe.ok
        ? `已连通 OpenViking（${shared.url}），私域与共享知识库读写正常`
        : probe.detail,
      latencyMs: Date.now() - started,
    };
  }

  async saveGlobalOpenViking(input: {
    enabled: boolean;
    url: string;
    apiKey?: string;
    syncExistingBots?: boolean;
  }): Promise<OpenVikingGlobalState & { syncedBots: number }> {
    const prevUrl = this.resolveSharedOpenViking()?.url ?? "http://127.0.0.1:1933";
    const saved = await saveSharedOpenVikingConfig(input, openVikingConfigPath(this.home));
    this.sharedOpenVikingCache = saved;

    let syncedBots = 0;
    if (saved?.enabled && saved.url && input.syncExistingBots !== false) {
      for (const conn of this.registry.list()) {
        const botCfg = resolveBotConfig(conn.bot);
        const shouldSync =
          botCfg.memory.backend === "openviking" &&
          (!botCfg.memory.openVikingUrl ||
            botCfg.memory.openVikingUrl === prevUrl ||
            botCfg.memory.openVikingUrl === "http://127.0.0.1:1933");
        if (shouldSync && botCfg.memory.openVikingUrl !== saved.url) {
          await this.registry.mutate(conn.id, (current) => ({
            ...current,
            bot: {
              ...resolveBotConfig(current.bot),
              memory: {
                ...resolveBotConfig(current.bot).memory,
                backend: "openviking",
                openVikingUrl: saved.url,
              },
            },
          }));
          syncedBots += 1;
        }
      }
    }

    this.emitChange("openviking_global_saved");
    const status = await this.getGlobalOpenViking();
    return { ...status, syncedBots };
  }

  private async runBotPrompt(
    connection: Connection,
    options: {
      prompt: string;
      conversationKey: string;
      title: string;
      background?: boolean;
      persistConversation?: boolean;
      extraLabels?: Record<string, string>;
      signal?: AbortSignal;
    },
  ): Promise<string> {
    if (!connection.target) {
      throw new UserFacingError(`机器人「${connection.name}」尚未配置 Space 或模型去向。`);
    }
    let state = this.active.get(connection.id)?.state;
    if (!state) {
      state = new StateStore(connection.id);
      await state.load();
    }
    const router = new Router(() => this.daemon(), this.makeLogger(connection));
    const prepared = await router.prepare(connection, state, options.conversationKey, options.title, {
      background: options.background,
      persistConversation: options.persistConversation,
      extraLabels: options.extraLabels,
    });
    const combinedSignal = options.signal
      ? AbortSignal.any([this.controller.signal, options.signal])
      : this.controller.signal;
    return this.queue.run(
      `agent:${prepared.agentId}`,
      async () => {
        const api = await this.daemon();
        const agent = api.agents.ref(prepared.agentId);
        await agent.send(options.prompt, { activeTurnBehavior: "steer" });
        const result = await waitForTask(agent, combinedSignal);
        if (result.status === "idle") {
          return result.lastMessage?.trim() ?? "";
        }
        if (result.status === "error") {
          throw new UserFacingError(result.error?.trim() || "后台 Agent 执行失败。");
        }
        if (result.status === "permission") {
          throw new UserFacingError("后台任务触发了权限审批，未能自动完成。");
        }
        throw new UserFacingError(`后台任务未完成（状态：${result.status}）。`);
      },
      combinedSignal,
    );
  }

  private async deliverOutboundText(
    connection: Connection,
    explicitChatId: string | null,
    text: string,
    card?: OutboundCard,
  ): Promise<{ delivered: boolean; chatId: string | null; messageId?: string }> {
    const cleaned = text.trim();
    if (!cleaned) return { delivered: false, chatId: null };
    if (connection.channel === "internal") {
      const spacePath = await this.resolveSpacePath(connection);
      if (spacePath) {
        const safeLog = (await redactOutboundText(cleaned, resolveBotConfig(connection.bot).dlp)).text;
        await appendDailyLog(spacePath, safeLog.slice(0, 800), "schedule", resolveBotConfig(connection.bot).memory.timezone);
      }
      return { delivered: true, chatId: null };
    }
    const entry = this.active.get(connection.id);
    if (!entry?.adapter) return { delivered: false, chatId: null };
    const targetChatId = this.resolveTargetChatIdForSchedule(connection, explicitChatId);
    if (!targetChatId) return { delivered: false, chatId: null };

    const botCfg = resolveBotConfig(connection.bot);
    const spacePath = await this.resolveSpacePath(connection).catch(() => botCfg.spacePath ?? null);
    const prepared = await prepareOutboundImages(cleaned, {
      baseDir: spacePath,
      enforceLocalContainment: botCfg.toolPolicy.profile !== "personal_admin",
      mediaPublisher: this.callbackServer,
      replaceInlineWithLink: true,
      stripUnresolved: true,
    });
    const textForSend = prepared.text.trim() || (prepared.images.length > 0 ? "图片已发送。" : cleaned);
    const safeText = (await redactOutboundText(textForSend, botCfg.dlp)).text;

    const res = await entry.adapter.sendText({
      chatId: targetChatId,
      text: safeText,
      ...(card ? { card } : {}),
    });
    if (prepared.images.length > 0) {
      await deliverCollectedImages(
        entry.adapter,
        { chatId: targetChatId },
        prepared.images,
        { signal: this.controller.signal, log: this.makeLogger(connection) },
      );
    }
    return { delivered: true, chatId: targetChatId, messageId: res.messageId };
  }

  private resolveTargetChatIdForSchedule(connection: Connection, explicitChatId: string | null): string | null {
    const entry = this.active.get(connection.id);
    if (!entry?.adapter) return null;
    const state = entry.state.get();
    let trimmedExplicit = explicitChatId?.trim() || "";
    if (trimmedExplicit.startsWith("playground:")) {
      trimmedExplicit = "";
    } else if (trimmedExplicit.startsWith("dm:") || trimmedExplicit.startsWith("group:")) {
      trimmedExplicit = extractChatIdFromConvKey(trimmedExplicit) ?? "";
    }
    const isBrokenBarePrefix =
      trimmedExplicit === "user" || trimmedExplicit === "group" || trimmedExplicit === "c2c";
    let targetChatId = (!isBrokenBarePrefix && trimmedExplicit) || state.ownerChatId || null;
    if (!targetChatId) {
      const recentDm = Object.entries(state.conversations)
        .filter(([key]) => key.startsWith("dm:"))
        .sort((a, b) => b[1].updatedAt - a[1].updatedAt)[0];
      if (recentDm) targetChatId = extractChatIdFromConvKey(recentDm[0]);
    }
    if (!targetChatId) {
      const recentGroup = Object.entries(state.conversations)
        .filter(([key]) => key.startsWith("group:"))
        .sort((a, b) => b[1].updatedAt - a[1].updatedAt)[0];
      if (recentGroup) targetChatId = extractChatIdFromConvKey(recentGroup[0]);
    }
    return targetChatId;
  }

  private async handleCardCallbackAction(spec: CardActionSpec, ctx: CallbackContext): Promise<void> {
    const active = this.active.get(spec.connectionId);
    if (!active) return;

    if (spec.kind === "question_choice") {
      await active.bridge?.handleCardQuestionChoice(spec, ctx);
      return;
    }
    if (spec.kind === "permission_decision") {
      await active.bridge?.handleCardPermissionDecision(spec, ctx);
      return;
    }

    const connection = this.registry.get(spec.connectionId);
    const botName = connection?.name ?? "机器人";
    const adapter = active.adapter;

    if (spec.kind === "reminder_ack") {
      if (ctx.messageId && adapter?.updateCard) {
        await adapter.updateCard(ctx.messageId, spec.chatId, spec.cardBody, {
          kind: "notice",
          title: `✅ 已确认 · ${spec.scheduleName}`,
          fields: [
            { label: "机器人", value: botName },
            { label: "状态", value: `${ctx.actorUserName || "你"}已确认收到` },
          ],
          ...(spec.actionUrl ? { actionUrl: spec.actionUrl, actionLabel: "在 Paseo 中打开" } : {}),
          footer: "Paseo Bot 定时调度",
        });
      }
      return;
    }

    if (spec.kind === "reminder_snooze") {
      const nextAt = new Date(Date.now() + spec.snoozeMinutes * 60_000);
      const tz = connection ? resolveBotConfig(connection.bot).memory.timezone : "Asia/Shanghai";
      await this.scheduler.upsert({
        connectionId: spec.connectionId,
        chatId: spec.chatId,
        name: `${spec.scheduleName}（延后）`,
        kind: "reminder_text",
        trigger: { type: "once", runAt: nextAt.toISOString() },
        payload: spec.reminderText,
        enabled: true,
      });
      const nextLabel = this.formatLocalTimestamp(tz, nextAt);
      if (ctx.messageId && adapter?.updateCard) {
        await adapter.updateCard(ctx.messageId, spec.chatId, spec.cardBody, {
          kind: "reminder",
          title: `⏰ 已延后 ${spec.snoozeMinutes} 分钟 · ${spec.scheduleName}`,
          fields: [
            { label: "机器人", value: botName },
            { label: "下次提醒", value: nextLabel },
          ],
          ...(spec.actionUrl ? { actionUrl: spec.actionUrl, actionLabel: "在 Paseo 中打开" } : {}),
          footer: "已自动排入定时队列",
        });
      }
    }
  }

  async consolidateMemory(id: string): Promise<{ ok: boolean; summary: string }> {
    const { connection, spacePath } = await this.requireSpacePath(id);
    const botCfg = resolveBotConfig(connection.bot);
    await ensureSpaceScaffold(spacePath, {
      name: connection.name,
      role: botCfg.identity.role,
      description: botCfg.identity.description,
      skills: botCfg.identity.skills,
      greeting: botCfg.identity.greeting,
    });
    const snapshot = await readSpaceSnapshot(spacePath);
    if (!snapshot.dailyLogs.length && !snapshot.memoryEntries.length) {
      return { ok: true, summary: "当前尚无待整理的每日记录，已确认 Space 记忆库初始化正常。" };
    }
    if (!connection.target) {
      await appendDailyLog(spacePath, "记忆整理检查完成（未配置模型去向，已跳过 AI 提炼）。", "consolidate", botCfg.memory.timezone);
      return { ok: true, summary: "未配置模型去向，已刷新索引并跳过 AI 提炼。" };
    }

    const recentDailySummary = snapshot.dailyLogs
      .slice(0, 3)
      .map((item) => `### ${item.date}\n${item.preview}`)
      .join("\n\n");

    const prompt = [
      "请执行本 Space 的例行记忆整理（Memory Consolidation）。",
      "严格纪律：",
      "1. 只提炼值得跨会话长期保留的完整陈述句（用户偏好、明确决策、关键项目事实、踩坑教训）。",
      "2. 严禁转存原始聊天流水账，严禁拆碎成无主语三元组，严禁改写 OpenViking 共享知识层（preferences/entities/experiences/events）与 preferences/owner.md。",
      "3. 优先调用 `im_memory_save` 写入新记忆（若取代旧条目请传 `supersedes`）；若无需新增，只简短说明原因。",
      "",
      "当前 MEMORY.md 已有条数：" + snapshot.memoryEntries.length,
      recentDailySummary ? `最近每日记录摘要：\n${recentDailySummary}` : "（暂无近期每日记录）",
    ].join("\n");

    const reply = await this.runBotPrompt(connection, {
      prompt,
      conversationKey: `consolidate:${Date.now().toString(36)}`,
      title: "记忆整理",
      background: true,
      persistConversation: false,
    });

    await appendDailyLog(
      spacePath,
      `完成一次记忆整理：${reply.replace(/\s+/g, " ").slice(0, 240)}`,
      "consolidate",
      botCfg.memory.timezone,
    );
    await this.refreshMemoryCount(connection.id, spacePath);
    // Optional OpenViking session commit for server-side L0/L1 extraction.
    if (botCfg.memory.backend === "openviking" && snapshot.dailyLogs.length) {
      const apiKey = await this.readOpenVikingApiKey(connection.id);
      const ov = new OpenVikingMemoryAdapter(openVikingConfigFromMemory(connection.id, botCfg.memory, apiKey));
      await ov.commitNotesToSession(snapshot.dailyLogs.slice(0, 3).map((d) => `[${d.date}] ${d.preview}`)).catch(() => {});
    }
    // Warm local Orama index so UI search reflects latest files immediately.
    await searchSpaceMemory(spacePath, { query: "", includeShared: false, limit: 1 }).catch(() => {});
    this.emitChange("memory_consolidated", connection.id);
    return { ok: true, summary: reply || "记忆整理完成。" };
  }

  private async executeSchedule(entry: ScheduleEntry): Promise<ScheduleRunOutcome> {
    const connection = this.registry.get(entry.connectionId);
    if (!connection || !connection.enabled) {
      return { status: "skipped", detail: "机器人不存在或已停用" };
    }

    if (entry.kind === "memory_consolidate") {
      const result = await this.consolidateMemory(connection.id);
      return { status: result.ok ? "ok" : "error", delivered: false, detail: result.summary, preview: result.summary };
    }

    const botCfg = resolveBotConfig(connection.bot);
    const tz = entry.trigger.type === "cron" ? entry.trigger.timezone : botCfg.memory.timezone;
    const triggerTime = this.formatLocalTimestamp(tz);
    const actionUrl = this.paseoUrlForAgent(this.latestBotAgentId(connection.id));

    if (entry.kind === "reminder_text") {
      const text = entry.payload.trim() || `⏰ 定时提醒：${entry.name}`;
      const cardTitle = `⏰ 定时提醒 · ${entry.name}`;
      const targetChatId = this.resolveTargetChatIdForSchedule(connection, entry.chatId);
      const adapter = this.active.get(connection.id)?.adapter;
      const actions: OutboundCardAction[] = [];
      let groupId: string | null = null;
      if (targetChatId && adapter?.capabilities.interactiveCards && this.callbackServer.active) {
        groupId = this.callbackServer.createGroupId();
        const expectedUserId = targetChatId.startsWith("user:") ? targetChatId.slice("user:".length) : undefined;
        const ackReg = this.callbackServer.registerAction(groupId, {
          kind: "reminder_ack",
          connectionId: connection.id,
          chatId: targetChatId,
          expectedUserId,
          scheduleName: entry.name,
          cardTitle,
          cardBody: text,
          actionUrl,
        });
        const snoozeReg = this.callbackServer.registerAction(groupId, {
          kind: "reminder_snooze",
          connectionId: connection.id,
          chatId: targetChatId,
          expectedUserId,
          scheduleName: entry.name,
          reminderText: text,
          snoozeMinutes: 10,
          cardTitle,
          cardBody: text,
          actionUrl,
        });
        if (ackReg) {
          actions.push({
            id: "ack_reminder",
            label: "✅ 已收到",
            style: "primary",
            callbackUrl: ackReg.callbackUrl,
            extra: ackReg.extra,
            clickedLabel: "已收到",
          });
        }
        if (snoozeReg) {
          actions.push({
            id: "snooze_10m",
            label: "⏰ 10分钟后再提醒",
            style: "secondary",
            callbackUrl: snoozeReg.callbackUrl,
            extra: snoozeReg.extra,
            clickedLabel: "已延后10分钟",
          });
        }
      }

      const result = await this.deliverOutboundText(connection, entry.chatId, text, {
        kind: "reminder",
        title: cardTitle,
        fields: [
          { label: "机器人", value: connection.name },
          { label: "触发时间", value: triggerTime },
        ],
        ...(actions.length ? { actions, mutuallyExclusive: true } : {}),
        ...(actionUrl ? { actionUrl, actionLabel: "在 Paseo 中打开" } : {}),
        footer: "Paseo Bot 定时调度",
      });
      if (groupId && result.messageId) {
        this.callbackServer.attachMessageId(groupId, result.messageId);
      }
      const safePreview = (await redactOutboundText(text, botCfg.dlp)).text.slice(0, 200);
      return {
        status: result.delivered ? "ok" : "error",
        delivered: result.delivered,
        detail: result.delivered
          ? `提醒已送达${result.chatId ? `（${result.chatId}）` : ""}`
          : "未找到可投递的目标会话（请在定时任务中选择目标会话，或先发起一次私聊）",
        preview: safePreview,
      };
    }

    if (entry.kind === "heartbeat") {
      const spacePath = await this.resolveSpacePath(connection);
      const heartbeatFile = spacePath ? await readFile(join(spacePath, "HEARTBEAT.md"), "utf8").catch(() => "") : "";
      const instructions = entry.payload.trim() || heartbeatFile.trim() || "检查近期状态；如一切正常请严格回复 HEARTBEAT_OK。";
      const reply = await this.runBotPrompt(connection, {
        prompt: `[定时心跳巡检 · ${entry.name}]\n\n${instructions}\n\n若没有需要通知用户的异常或待办，请严格只回复 HEARTBEAT_OK。`,
        conversationKey: `heartbeat:${entry.id}`,
        title: `心跳 · ${entry.name}`,
        background: true,
        persistConversation: false,
      });
      if (!reply || /^HEARTBEAT_OK\b/i.test(reply.trim())) {
        return { status: "ok", delivered: false, detail: "HEARTBEAT_OK（一切正常，未打扰用户）", preview: "HEARTBEAT_OK" };
      }
      const delivery = await this.deliverOutboundText(connection, entry.chatId, reply, {
        kind: "alert",
        title: `🩺 心跳巡检提醒 · ${entry.name}`,
        fields: [
          { label: "机器人", value: connection.name },
          { label: "巡检时间", value: triggerTime },
        ],
        ...(actionUrl ? { actionUrl, actionLabel: "在 Paseo 中查看" } : {}),
        footer: "Paseo Bot 心跳巡检",
      });
      const safePreview = (await redactOutboundText(reply, botCfg.dlp)).text.slice(0, 200);
      return {
        status: delivery.delivered ? "ok" : "error",
        delivered: delivery.delivered,
        detail: delivery.delivered
          ? "检测到需关注事项并已送达"
          : "巡检发现待关注事项，但未能送达目标会话（请检查目标会话或通道状态）",
        preview: safePreview,
      };
    }

    // agent_prompt
    const targetChatId = this.resolveTargetChatIdForSchedule(connection, entry.chatId);
    const promptText = entry.payload.trim() || entry.name;
    const reply = await this.runBotPrompt(connection, {
      prompt: `[定时任务 · ${entry.name}]\n\n${promptText}`,
      conversationKey: `schedule:${entry.id}`,
      title: `定时 · ${entry.name}`,
      background: true,
      persistConversation: false,
      ...(targetChatId ? { extraLabels: { [TARGET_CHAT_LABEL]: targetChatId } } : {}),
    });
    if (!reply) {
      return { status: "ok", delivered: false, detail: "定时 Agent 任务已完成（无输出内容）", preview: "" };
    }
    // If the agent already sent a rich cover card directly via `im_card_send` and replied CARD_SENT, do not duplicate.
    if (/^CARD_SENT\b/i.test(reply.trim())) {
      return {
        status: "ok",
        delivered: true,
        detail: `定时任务已通过富卡片送达${targetChatId ? `（${targetChatId}）` : ""}`,
        preview: reply.trim().slice(0, 200),
      };
    }
    const shareUrlMatch = /https?:\/\/[^\s)>"'\]`]+\/s\/[A-Za-z0-9_-]+/.exec(reply);
    const cardActionUrl = shareUrlMatch?.[0] ?? actionUrl;
    const cardActionLabel = shareUrlMatch ? "查看完整报告" : "在 Paseo 中查看";
    const spacePath = await this.resolveSpacePath(connection).catch(() => botCfg.spacePath ?? null);
    const preImages = await prepareOutboundImages(reply, {
      baseDir: spacePath,
      enforceLocalContainment: botCfg.toolPolicy.profile !== "personal_admin",
      mediaPublisher: this.callbackServer,
      replaceInlineWithLink: false,
      stripUnresolved: false,
    });
    const firstCover = preImages.images[0];
    const delivery = await this.deliverOutboundText(connection, entry.chatId, reply, {
      kind: "notice",
      ...(shareUrlMatch || firstCover ? { style: "action_card" as const } : {}),
      title: `🗓️ ${entry.name}`,
      ...(firstCover?.hostedUrl
        ? { coverImageUrl: firstCover.hostedUrl }
        : firstCover?.kind === "remote"
          ? { coverImageUrl: firstCover.source }
          : firstCover?.kind === "local"
            ? { coverImagePath: firstCover.source }
            : {}),
      fields: [
        { label: "机器人", value: connection.name },
        { label: "完成时间", value: triggerTime },
      ],
      ...(cardActionUrl ? { actionUrl: cardActionUrl, actionLabel: cardActionLabel } : {}),
      footer: "Paseo Bot 定时任务",
    });
    const safePreview = (await redactOutboundText(reply, botCfg.dlp)).text.slice(0, 200);
    return {
      status: delivery.delivered ? "ok" : "error",
      delivered: delivery.delivered,
      detail: delivery.delivered
        ? `定时任务执行完成并已送达${delivery.chatId ? `（${delivery.chatId}）` : ""}`
        : "AI 已生成汇报内容，但未能送达目标会话（请检查目标会话或通道状态）",
      preview: safePreview,
    };
  }

  /** Send a structured rich card (with optional cover image & jump action URL) proactively from a bot. */
  async sendBotCard(
    input: { id: string } & Omit<SendCardToolInput, "chatId"> & { chatId?: string | null },
  ): Promise<SendCardToolResult> {
    const connection = this.registry.get(input.id);
    if (!connection) throw new UserFacingError("机器人不存在。");
    const botCfg = resolveBotConfig(connection.bot);
    const spacePath = await this.resolveSpacePath(connection).catch(() => botCfg.spacePath ?? null);

    let coverImageUrl: string | undefined;
    let coverImagePath: string | undefined;
    const rawCover = input.coverImage?.trim();
    if (rawCover) {
      if (/^https?:\/\//i.test(rawCover)) {
        coverImageUrl = rawCover;
      } else {
        const enforceSpace = botCfg.toolPolicy.profile !== "personal_admin";
        let candidate: string | null = null;
        if (enforceSpace) {
          if (!spacePath) {
            throw new UserFacingError("当前机器人未绑定 Space 目录，无法读取本地封面图。");
          }
          candidate =
            (await resolveContainedSpaceFile(spacePath, rawCover)) ??
            (await resolveContainedSpaceFile(join(connectionRoot(connection.id), "media"), rawCover));
          if (!candidate) {
            throw new UserFacingError("封面图路径必须位于当前机器人的 Space 目录内。");
          }
        } else {
          candidate = isAbsolute(rawCover) || !spacePath ? rawCover : resolve(spacePath, rawCover);
        }
        if (candidate && existsSync(candidate)) {
          // Prefer built-in media gateway hosting directly (avoid unnecessary OSS/COS upload attempts).
          const published = await this.callbackServer.publishFile(candidate).catch(() => null);
          if (published?.url) {
            coverImageUrl = published.url;
          } else {
            coverImagePath = candidate;
          }
        }
      }
    }

    const rawActionUrl = input.actionUrl?.trim();
    const safeActionUrl = rawActionUrl && /^(?:https?|paseo):\/\//i.test(rawActionUrl) ? rawActionUrl : undefined;
    if (rawActionUrl && !safeActionUrl) {
      throw new UserFacingError("卡片跳转链接仅支持 https://、http:// 或 paseo:// 协议。");
    }

    const safeTitle = (await redactOutboundText(input.title, botCfg.dlp)).text;
    const safeSubtitle = input.subtitle ? (await redactOutboundText(input.subtitle, botCfg.dlp)).text : undefined;
    const safeFooter = input.footer ? (await redactOutboundText(input.footer, botCfg.dlp)).text : undefined;
    const safeSummary = (await redactOutboundText(input.summary, botCfg.dlp)).text;
    const safeFields = input.fields
      ? await Promise.all(
          input.fields.slice(0, 6).map(async (f) => ({
            label: (await redactOutboundText(f.label, botCfg.dlp)).text,
            value: (await redactOutboundText(f.value, botCfg.dlp)).text,
          })),
        )
      : undefined;

    const card: OutboundCard = {
      kind: input.kind ?? "notice",
      style: input.style ?? "action_card",
      title: safeTitle,
      ...(safeSubtitle ? { subtitle: safeSubtitle } : {}),
      ...(coverImageUrl ? { coverImageUrl } : {}),
      ...(coverImagePath ? { coverImagePath } : {}),
      ...(safeFields?.length ? { fields: safeFields } : {}),
      ...(safeActionUrl
        ? {
            actionUrl: safeActionUrl,
            actionLabel: input.actionLabel?.trim() || "查看完整报告",
          }
        : {}),
      ...(safeFooter ? { footer: safeFooter } : {}),
    };

    const delivery = await this.deliverOutboundText(connection, input.chatId ?? null, input.summary, card);
    this.runtimeDb.record({
      botId: connection.id,
      kind: "im_out",
      title: `发送富卡片：${safeTitle.slice(0, 48)}`,
      summary: `${delivery.chatId ?? "未送达"} · ${safeSummary.slice(0, 140)}`,
      status: delivery.delivered ? "ok" : "error",
    });
    this.emitChange("card_sent", connection.id);
    return {
      delivered: delivery.delivered,
      chatId: delivery.chatId,
      messageId: delivery.messageId ?? null,
      coverImageUrl: coverImageUrl ?? null,
    };
  }

  /** Invoke an isolated Gemini (`antigravity/gemini-*`) Paseo subagent to generate images,
   * store them under `<spacePath>/generated-images/<YYYY-MM-DD>/<slug>-<id>/`, and host
   * both direct image URLs and a `.zip` archive download URL via built-in `CallbackServer`. */
  async generateBotImages(
    input: { id: string } & GenerateImageSubagentInput,
    hooks?: { onProgress?: ImageSubagentDeps["onProgress"] },
  ): Promise<GenerateImageSubagentResult> {
    const { connection, spacePath } = await this.requireSpacePath(input.id);
    const result = await runGeminiImageSubagent(connection, spacePath, input, {
      daemon: () => this.daemon(),
      mediaPublisher: this.callbackServer,
      allowedRefDirs: [join(connectionRoot(connection.id), "media")],
      paseoUrlForAgent: (agentId) => this.paseoUrlForAgent(agentId),
      onProgress: hooks?.onProgress,
      signal: this.controller.signal,
      log: this.makeLogger(connection),
    });
    this.runtimeDb.record({
      botId: connection.id,
      kind: "a2a",
      title: `Gemini 子 Agent 生图完成（${result.images.length} 张）`,
      summary: `${result.provider} · ${result.relativeOutputDir}${result.archive ? ` · ${result.archive.downloadName}` : ""}`,
      status: "ok",
      agentId: result.subagentId,
    });
    this.emitChange("images_generated", connection.id);
    return result;
  }

  /** Send an interactive sidebar Image Studio `action_card` (`pc_slide=true`) into a bot's chat
   * so users can paste/upload 1–4 reference images + prompt and trigger Gemini subagent generation. */
  async openBotImageStudio(input: {
    id: string;
    chatId?: string | null;
    initialPrompt?: string;
    title?: string;
  }): Promise<{ delivered: boolean; chatId: string | null; messageId: string | null; studioUrl: string | null }> {
    const connection = this.registry.get(input.id);
    if (!connection) throw new UserFacingError("机器人不存在。");
    if (!this.callbackServer.active) {
      throw new UserFacingError("公网回调与媒体服务未就绪（请先配置 callback.json 的 publicBaseUrl），无法打开生图工作台。");
    }
    const targetChatId = this.resolveTargetChatIdForSchedule(connection, input.chatId ?? null);
    if (!targetChatId) {
      return { delivered: false, chatId: null, messageId: null, studioUrl: null };
    }
    const session = this.callbackServer.registerStudioSession({
      botId: connection.id,
      botName: connection.name,
      chatId: targetChatId,
      ...(input.initialPrompt?.trim() ? { initialPrompt: input.initialPrompt.trim() } : {}),
    });
    if (!session) {
      throw new UserFacingError("无法生成生图工作台会话地址。");
    }

    const title = input.title?.trim() || `🎨 ${connection.name} · 生图工作台`;
    const shortPrompt = input.initialPrompt?.trim().slice(0, 60) ?? "";
    const summary = shortPrompt
      ? `侧边栏上传参考图并生成配图（已预填：${shortPrompt}${input.initialPrompt!.trim().length > 60 ? "…" : ""}）。`
      : "点击下方在侧边栏粘贴或上传参考图，生成后自动回发本群。";

    const delivery = await this.deliverOutboundText(connection, targetChatId, summary, {
      kind: "notice",
      style: "action_card",
      title,
      actionUrl: session.url,
      actionLabel: "打开生图工作台",
    });

    this.runtimeDb.record({
      botId: connection.id,
      kind: "im_out",
      title: "发送交互式生图工作台卡片",
      summary: `${targetChatId} · ${session.url}`,
      status: delivery.delivered ? "ok" : "error",
    });
    return {
      delivered: delivery.delivered,
      chatId: delivery.chatId,
      messageId: delivery.messageId ?? null,
      studioUrl: session.url,
    };
  }

  private async handleStudioGenerate(
    session: StudioSessionRecord,
    payload: StudioGeneratePayload,
  ): Promise<{ jobId: string; status: "running" }> {
    const { connection, spacePath } = await this.requireSpacePath(session.botId);
    const jobId = `st_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const startedAt = Date.now();

    // Save uploaded reference images strictly inside `<spacePath>/generated-images/refs/<YYYY-MM-DD>/<jobId>/`
    const savedRefPaths: string[] = [];
    if (payload.references.length > 0) {
      const now = new Date();
      const dateDir = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
      const refsDir = resolve(spacePath, "generated-images", "refs", dateDir, jobId);
      await mkdir(refsDir, { recursive: true, mode: 0o700 });
      for (let i = 0; i < payload.references.length; i += 1) {
        const decoded = decodeDataImageUri(payload.references[i]!.dataUri);
        if (!decoded) continue;
        const dest = join(refsDir, `ref-${String(i + 1).padStart(2, "0")}${decoded.ext}`);
        await writeFile(dest, decoded.buffer, { mode: 0o600 });
        savedRefPaths.push(dest);
      }
    }

    if (this.studioJobs.size >= 100) {
      const oldest = this.studioJobs.keys().next().value;
      if (oldest) this.studioJobs.delete(oldest);
    }
    const job: StudioJobSnapshot = {
      jobId,
      token: session.token,
      botId: connection.id,
      chatId: session.chatId,
      status: "running",
      phase: "saving_refs",
      phaseMessage: "正在保存参考图并连接 Paseo…",
      startedAt,
      elapsedMs: 0,
    };
    this.studioJobs.set(jobId, job);

    const updateJob = (patch: Partial<StudioJobSnapshot>) => {
      const current = this.studioJobs.get(jobId) ?? job;
      this.studioJobs.set(jobId, { ...current, ...patch, elapsedMs: Date.now() - startedAt });
    };

    void (async () => {
      try {
        const studioUrl = this.callbackServer.publicBaseUrl
          ? `${this.callbackServer.publicBaseUrl}/studio/${session.token}`
          : undefined;
        const result = await this.generateBotImages(
          {
            id: connection.id,
            prompt: payload.prompt,
            count: payload.count,
            aspectRatio: payload.aspectRatio,
            bundleName: payload.bundleName,
            visibleInPaseo: payload.visibleInPaseo !== false,
            ...(studioUrl ? { studioUrl } : {}),
            ...(savedRefPaths.length ? { referenceImages: savedRefPaths } : {}),
          },
          {
            onProgress: (ev) => {
              updateJob({
                phase: ev.phase,
                phaseMessage: ev.message,
                ...(ev.subagentId ? { subagentId: ev.subagentId } : {}),
                ...(ev.provider ? { provider: ev.provider } : {}),
                ...(ev.paseoUrl ? { paseoUrl: ev.paseoUrl } : {}),
              });
            },
          },
        );
        const paseoUrl = this.paseoUrlForAgent(result.subagentId);
        updateJob({
          phase: "delivering",
          phaseMessage: "正在回发配图卡片到群聊…",
          subagentId: result.subagentId,
          provider: result.provider,
          ...(paseoUrl ? { paseoUrl } : {}),
        });
        const finishedAt = Date.now();
        const firstUrl = result.images.find((img) => img.url)?.url ?? undefined;
        const galleryUrl = result.galleryUrl ?? undefined;
        const shortName = payload.bundleName?.trim().slice(0, 22);
        const cardTitle = shortName
          ? `🎨 ${shortName}（${result.images.length} 张）`
          : `🎨 生图完成（${result.images.length} 张）`;
        const metaParts = [
          payload.aspectRatio,
          savedRefPaths.length ? `已融合 ${savedRefPaths.length} 张参考图` : null,
        ].filter(Boolean);
        const conciseBody = `${metaParts.join(" · ")}，点击查看全部高清图并按需下载。`;
        const targetJumpUrl = galleryUrl ?? firstUrl ?? result.archive?.url;

        const delivery = await this.deliverOutboundText(connection, session.chatId, conciseBody, {
          kind: "notice",
          style: "action_card",
          title: cardTitle,
          ...(firstUrl ? { coverImageUrl: firstUrl } : {}),
          ...(targetJumpUrl
            ? {
                actionUrl: targetJumpUrl,
                actionLabel: galleryUrl ? "查看配图详情" : "查看高清原图",
              }
            : {}),
        });

        this.runtimeDb.record({
          botId: connection.id,
          kind: "im_out",
          title: `回发配图卡片（${result.images.length} 张）`,
          summary: `${session.chatId} · msg=${delivery.messageId ?? "-"} · ${galleryUrl ?? firstUrl ?? ""}`.trim(),
          status: delivery.delivered ? "ok" : "error",
          agentId: result.subagentId,
          durationMs: finishedAt - startedAt,
        });
        this.emitChange("activity", connection.id);

        updateJob({
          status: "done",
          phase: "done",
          phaseMessage: delivery.delivered ? "生成完成，已同步配图卡片到群聊" : "生成完成",
          subagentId: result.subagentId,
          provider: result.provider,
          ...(paseoUrl ? { paseoUrl } : {}),
          finishedAt,
          elapsedMs: finishedAt - startedAt,
          cardDelivered: delivery.delivered,
          messageId: delivery.messageId ?? null,
          result: {
            provider: result.provider,
            relativeOutputDir: result.relativeOutputDir,
            galleryUrl: result.galleryUrl ?? null,
            images: result.images.map(({ filename, relativePath, url, size }) => ({
              filename,
              relativePath,
              url,
              size,
            })),
            archive: result.archive,
          },
        });
      } catch (error) {
        const finishedAt = Date.now();
        updateJob({
          status: "error",
          phase: "error",
          phaseMessage: "生成失败",
          finishedAt,
          elapsedMs: finishedAt - startedAt,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    })();

    return { jobId, status: "running" };
  }

  private getStudioJobStatus(session: StudioSessionRecord, jobId: string): StudioJobSnapshot | null {
    const job = this.studioJobs.get(jobId);
    if (!job || job.token !== session.token) return null;
    if (job.status === "running") {
      return { ...job, elapsedMs: Date.now() - job.startedAt };
    }
    return job;
  }

  listSchedules(connectionId?: string): { schedules: ScheduleEntry[] } {
    return { schedules: this.scheduler.list(connectionId) };
  }

  listScheduleRuns(options?: { scheduleId?: string; botId?: string; limit?: number }): { runs: ScheduleRunRecord[] } {
    return { runs: this.runtimeDb.listScheduleRuns(options) };
  }

  async upsertSchedule(input: UpsertScheduleInput): Promise<{ schedule: ScheduleEntry }> {
    const connection = this.registry.get(input.connectionId);
    if (!connection) throw new UserFacingError("关联的机器人不存在。");
    const schedule = await this.scheduler.upsert(input);
    return { schedule };
  }

  async deleteSchedule(id: string): Promise<{ removed: boolean }> {
    const removed = await this.scheduler.remove(id);
    return { removed };
  }

  async runScheduleNow(
    id: string,
  ): Promise<{ ok: boolean; status: "ok" | "error" | "skipped"; delivered: boolean; detail: string | null }> {
    return this.scheduler.runNow(id);
  }

  /** Live in-studio playground chat: sends a real message to this bot's Space Agent with full SOUL + MEMORY + tools. */
  async chatWithBot(input: {
    id: string;
    message: string;
    reset?: boolean;
  }): Promise<{ reply: string; agentId: string; durationMs: number }> {
    const connection = this.registry.get(input.id);
    if (!connection) throw new UserFacingError("机器人不存在。");
    if (!connection.target) {
      throw new UserFacingError(`机器人「${connection.name}」尚未关联 Space 与模型，请先完成基础绑定。`);
    }
    const startedAt = Date.now();
    let state = this.active.get(connection.id)?.state;
    if (!state) {
      state = new StateStore(connection.id);
      await state.load();
    }
    const convKey = "playground:main";
    if (input.reset) {
      await state.mutate((draft) => {
        delete draft.conversations[convKey];
      });
    }
    const router = new Router(() => this.daemon(), this.makeLogger(connection));
    const prepared = await router.prepare(connection, state, convKey, `${connection.name} 试聊`, {
      background: false,
      persistConversation: true,
    });
    const result = await this.queue.run(
      `agent:${prepared.agentId}`,
      async () => {
        const api = await this.daemon();
        const agent = api.agents.ref(prepared.agentId);
        await agent.send(input.message, { activeTurnBehavior: "steer" });
        return waitForTask(agent, this.controller.signal);
      },
      this.controller.signal,
    );
    const durationMs = Date.now() - startedAt;
    if (result.status === "idle") {
      const cleanedReply = (result.lastMessage?.trim() || "（机器人已处理，但未返回文本内容）")
        .replace(/§\d+§\s*/g, "")
        .trim();
      const plainSummary = cleanedReply
        .replace(/```[\s\S]*?```/g, "[代码块]")
        .replace(/`([^`]+)`/g, "$1")
        .replace(/\*\*([^*]+)\*\*/g, "$1")
        .replace(/__([^_]+)__/g, "$1")
        .replace(/^[#>*\-\s]+/gm, "")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 220);
      this.runtimeDb.record({
        botId: connection.id,
        kind: "chat",
        title: `试聊：${input.message.slice(0, 48)}`,
        summary: plainSummary,
        status: "ok",
        agentId: prepared.agentId,
        durationMs,
      });
      this.emitChange("activity", connection.id);
      return { reply: cleanedReply, agentId: prepared.agentId, durationMs };
    }
    const errText =
      result.status === "error"
        ? result.error?.trim() || "Agent 执行失败"
        : result.status === "permission"
          ? "触发了权限确认，请点击「在 Paseo 中对话」处理"
          : `对话未完成（${result.status}）`;
    this.runtimeDb.record({
      botId: connection.id,
      kind: "chat",
      title: `试聊中断：${input.message.slice(0, 48)}`,
      summary: errText,
      status: "error",
      agentId: prepared.agentId,
      durationMs,
    });
    this.emitChange("activity", connection.id);
    throw new UserFacingError(errText);
  }

  /** Ensure this bot has a live Paseo conversation agent and return its agentId for instant one-click navigation. */
  async openBotChat(id: string): Promise<{ agentId: string }> {
    const connection = this.registry.get(id);
    if (!connection) throw new UserFacingError("机器人不存在。");
    if (!connection.target) {
      throw new UserFacingError(`机器人「${connection.name}」尚未关联 Space 与模型，请先选择 Space 和模型。`);
    }
    let state = this.active.get(connection.id)?.state;
    if (!state) {
      state = new StateStore(connection.id);
      await state.load();
    }
    const convKey = "playground:main";
    const router = new Router(() => this.daemon(), this.makeLogger(connection));
    const prepared = await router.prepare(connection, state, convKey, `${connection.name} 对话`, {
      background: false,
      persistConversation: true,
    });
    this.emitChange("conversation_opened", connection.id);
    return { agentId: prepared.agentId };
  }

  listBotActivity(id: string, limit = 30): { events: ActivityEvent[] } {
    return { events: this.runtimeDb.list(id, limit) };
  }

  listRecentActivity(options?: { botId?: string; limit?: number }): { events: ActivityEvent[] } {
    const limit = options?.limit ?? 40;
    const events = options?.botId ? this.runtimeDb.list(options.botId, limit) : this.runtimeDb.listAllActivity(limit);
    return { events };
  }

  async getA2aSnapshot(options?: { botId?: string; limit?: number }): Promise<{
    peers: PeerBotCard[];
    logs: Awaited<ReturnType<A2aRouter["readLogs"]>>;
  }> {
    const [peers, logs] = await Promise.all([
      this.a2a.listAllPeers(options?.botId),
      this.a2a.readLogs(options),
    ]);
    return { peers, logs };
  }

  async askPeerBot(input: {
    fromBotId: string;
    toBotId: string;
    prompt: string;
    mode?: "sync" | "notify";
  }): Promise<A2aAskResult> {
    const res = await this.a2a.ask(input);
    const peer = this.registry.get(input.toBotId);
    this.runtimeDb.record({
      botId: input.fromBotId,
      kind: "a2a",
      title: `向「${peer?.name ?? input.toBotId.slice(0, 8)}」发起协作`,
      summary: res.ok ? (res.reply ?? "").slice(0, 200) : (res.error ?? res.status),
      status: res.ok ? "ok" : "error",
      durationMs: res.durationMs,
    });
    return res;
  }

  private buildConnectionView(connection: Connection): ConnectionView {
    const entry = this.active.get(connection.id);
    const state = entry?.state ?? null;
    const jobs = state?.get().jobs ?? {};
    const conversations = Object.entries(state?.get().conversations ?? {})
      .sort((a, b) => b[1].updatedAt - a[1].updatedAt)
      .slice(0, 50)
      .map(([key, value]) => ({
        key,
        title: value.title,
        agentId: value.agentId,
        workspaceId: value.workspaceId,
        current: false,
        active: Boolean(entry && value.agentId),
      }));
    const groups = Object.entries(state?.get().groups ?? {}).map(([id, value]) => ({ id, title: value.title }));
    const pendingGroups = Object.entries(state?.get().pendingGroups ?? {}).map(([id, value]) => ({
      id,
      title: value.title,
    }));
    const spacePath = this.syncSpacePathFromConfig(connection);
    const scheduleCount = this.scheduler.list(connection.id).filter((item) => item.enabled).length;
    const latestActivity = this.runtimeDb.list(connection.id, 1)[0] ?? null;

    return {
      config: connection,
      running: connection.channel === "internal" ? connection.enabled : Boolean(entry) && this.ready.has(connection.id),
      lastError: this.errors.get(connection.id) ?? null,
      ready: connection.channel === "internal" ? connection.enabled : this.ready.has(connection.id),
      queued: Object.values(jobs).filter((job) => !job.delivery && !job.failure).length,
      ownerPaired: true,
      spacePath,
      memoryCount: this.memoryCountCache.get(connection.id) ?? 0,
      scheduleCount,
      latestActivity,
      conversations,
      groups,
      pendingGroups,
    };
  }

  async list(): Promise<{
    channels: { channel: ChannelId; connections: ConnectionView[] }[];
    internalBots: ConnectionView[];
  }> {
    const views: Partial<Record<ChannelId, ConnectionView[]>> = {};
    const internalBots: ConnectionView[] = [];
    for (const connection of this.registry.list()) {
      const view = this.buildConnectionView(connection);
      if (connection.channel === "internal") {
        internalBots.push(view);
      } else {
        (views[connection.channel] ??= []).push(view);
      }
    }
    return {
      channels: CHANNEL_IDS.map((channel) => ({
        channel,
        connections: views[channel] ?? [],
      })),
      internalBots,
    };
  }

  async choices(options?: { refresh?: boolean }): Promise<Choices> {
    if (!options?.refresh) {
      const cached = this.choicesCache.get("default");
      if (cached) return cached;
    }
    const api = await this.daemon();
    const [projectList, agentProfiles, agentList, workspaceList, providerSnapshot] = await pTimeout(
      Promise.all([
        api.projects?.list?.().catch(() => null) ?? Promise.resolve(null),
        readAgentProfiles(api, this.home || process.env.PASEO_HOME || "").catch(() => []),
        api.agents.list().catch(() => null),
        api.workspaces.list().catch(() => null),
        api.providers.snapshot().catch(() => null),
      ]),
      { milliseconds: 12_000, message: "读取 Paseo 项目与模型列表超时" },
    );
    const projectEntries = (projectList as { projects?: unknown[] } | null)?.projects ?? [];
    const agentEntries = agentList?.entries ?? [];
    const workspaceEntries = workspaceList?.entries ?? [];
    const providerEntries = (providerSnapshot as { entries?: unknown[] } | null)?.entries ?? [];

    const result: Choices = {
      projects: mapProjectChoices(projectEntries, { filterExisting: true }),
      agentProfiles,
      agents: agentEntries.map((entry) => {
        const agent = (entry as {
          agent: { id: string; title?: string | null; workspaceId?: string | null; status?: string | null };
        }).agent;
        return {
          id: agent.id,
          title: agent.title ?? agent.id,
          workspaceId: agent.workspaceId ?? null,
          status: agent.status ?? null,
        };
      }),
      workspaces: mapWorkspaceChoices(workspaceEntries),
      providers: mapProviderChoices(providerEntries),
    };
    this.choicesCache.set("default", result);
    return result;
  }

  // ---------------------------------------------------------------------------
  // Event-Driven Webhooks, Health Monitor, Config Snapshots/Templates & Paseo Admin
  // ---------------------------------------------------------------------------

  listWebhooks(connectionId?: string) {
    return {
      publicBaseUrl: this.callbackServer.publicBaseUrl,
      webhooks: this.webhooks.list(connectionId),
    };
  }

  async upsertWebhook(input: UpsertWebhookInput) {
    if (!this.registry.get(input.connectionId)) {
      throw new UserFacingError("目标机器人不存在。");
    }
    const res = await this.webhooks.upsert(input);
    this.emitChange("webhook_updated", input.connectionId);
    return {
      webhook: res.webhook,
      url: this.callbackServer.webhookUrl(res.webhook.id),
      ...(res.rawToken ? { rawToken: res.rawToken } : {}),
    };
  }

  async deleteWebhook(id: string): Promise<{ deleted: boolean }> {
    const existing = this.webhooks.get(id);
    const deleted = await this.webhooks.remove(id);
    if (deleted) this.emitChange("webhook_deleted", existing?.connectionId ?? null);
    return { deleted };
  }

  async testWebhook(id: string, payload?: Record<string, unknown>) {
    const sample = payload ?? {
      title: "演练告警：Webhook 联调测试触发",
      severity: "info",
      summary: "来自控制台的手工 Webhook 联调测试，请确认已收到事件并回复收到即可。",
      fingerprint: `test-${Date.now()}`,
    };
    return this.webhooks.handleIncoming(id, JSON.stringify(sample), {}, { skipAuth: true });
  }

  private async dispatchWebhook(
    entry: import("../shared/config.ts").WebhookEntry,
    event: NormalizedAlertEvent,
  ): Promise<{ ok: boolean; summary?: string }> {
    const bot = this.registry.get(entry.connectionId);
    if (!bot || !bot.enabled) {
      return { ok: false, summary: "目标机器人未启用或不存在" };
    }
    const startedAt = Date.now();
    this.runtimeDb.record({
      botId: bot.id,
      kind: "webhook",
      title: `收到告警 Webhook：${entry.name}`,
      summary: event.title,
      status: "info",
    });

    const botCfg = resolveBotConfig(bot.bot);
    const rawReply = await this.runBotPrompt(bot, {
      prompt: event.prompt,
      conversationKey: `webhook:${entry.id}:${event.fingerprint}`,
      title: `告警排查 · ${event.title.slice(0, 40)}`,
      background: true,
      persistConversation: false,
    });
    const safeReply = (await redactOutboundText(rawReply, botCfg.dlp)).text;
    await this.deliverOutboundText(bot, entry.chatId, rawReply, {
      kind: event.severity === "critical" ? "error" : event.severity === "resolved" ? "notice" : "alert",
      title: `🚨 ${event.title}`,
      fields: [
        { label: "告警源", value: `${entry.name} (${entry.source})` },
        { label: "等级", value: event.severity },
        { label: "耗时", value: `${Math.max(1, Math.round((Date.now() - startedAt) / 1000))}s` },
      ],
      footer: "事件驱动 Webhook 自动排查（已过 DLP 脱敏）",
    });
    this.runtimeDb.record({
      botId: bot.id,
      kind: "webhook",
      title: `告警自动排查完成：${entry.name}`,
      summary: safeReply.slice(0, 200),
      status: "ok",
      durationMs: Date.now() - startedAt,
    });
    this.emitChange("webhook_ran", bot.id);
    return { ok: true, summary: safeReply.slice(0, 200) };
  }

  async getHealthStatus(refresh = false): Promise<HealthSnapshot> {
    if (refresh || this.healthMonitor.getSnapshot().components.length === 0) {
      return this.healthMonitor.checkOnce();
    }
    return this.healthMonitor.getSnapshot();
  }

  async listConfigSnapshots(limit = 30): Promise<{ snapshots: SnapshotSummary[] }> {
    return { snapshots: await this.snapshots.list(limit) };
  }

  async rollbackConfigSnapshot(id: string): Promise<{ rolledBack: boolean; botCount: number }> {
    const targetDoc = await this.snapshots.load(id);
    await this.snapshots.capture(this.registry.snapshot(), `pre-rollback:${id}`).catch(() => {});
    await this.registry.restore(targetDoc);

    // Reconcile live connections & caches with restored snapshot
    this.spacePathCache.clear();
    this.memoryCountCache.clear();
    this.openVikingKeyCache.clear();
    clearMemoryCaches();
    const restoredIds = new Set(targetDoc.connections.map((c) => c.id));
    for (const activeId of [...this.active.keys()]) {
      if (!restoredIds.has(activeId)) {
        await this.deactivate(activeId).catch(() => {});
      }
    }
    for (const conn of targetDoc.connections) {
      await this.deactivate(conn.id).catch(() => {});
      const spacePath = await this.resolveSpacePath(conn).catch(() => null);
      await this.scheduler.syncManagedConsolidation(conn, Boolean(spacePath)).catch(() => {});
      if (conn.enabled) {
        void this.activate(conn).catch(() => {});
      }
    }
    this.emitChange("config_rollback", null);
    return { rolledBack: true, botCount: targetDoc.connections.length };
  }

  exportBotTemplateById(id: string): { template: Record<string, unknown> } {
    const conn = this.registry.get(id);
    if (!conn) throw new UserFacingError("机器人不存在。");
    return { template: exportBotTemplate(conn) as unknown as Record<string, unknown> };
  }

  async importBotTemplateConfig(input: {
    template: Record<string, unknown>;
    name?: string;
    spacePath?: string;
  }): Promise<{ connection: Connection }> {
    const tpl = botTemplateSchema.parse(input.template);
    const name = input.name?.trim() || `${tpl.name} (克隆)`;
    const spacePath = input.spacePath?.trim();
    const target: Target | null =
      spacePath && tpl.profile
        ? { kind: "space", path: spacePath, profile: tpl.profile }
        : null;
    await this.snapshots.capture(this.registry.snapshot(), `import-template:${name}`).catch(() => {});
    const created = await this.connect({
      channel: "internal",
      name,
      target,
      policy: tpl.policy,
      bot: {
        ...tpl.bot,
        ...(spacePath ? { spacePath } : {}),
      },
    });
    const connection = this.registry.get(created.id);
    if (!connection) throw new UserFacingError("导入模板后未能读取新建机器人。");
    return { connection };
  }

  async getPaseoOverview() {
    const snap = await fetchPaseoOverview();
    return {
      projects: snap.projects as unknown as Record<string, unknown>[],
      plugins: snap.plugins as unknown as Record<string, unknown>[],
      agents: snap.agents as unknown as Record<string, unknown>[],
      fetchedAt: snap.fetchedAt,
    };
  }

  async controlPaseoPlugin(input: {
    action: "list" | "logs" | "init" | "reload" | "enable" | "disable" | "install";
    pluginId?: string;
    directory?: string;
    source?: string;
  }): Promise<{ ok: boolean; output: string }> {
    const res = await runPaseoPluginControl(input);
    return { ok: res.ok, output: res.output };
  }

  getConsoleInfo() {
    return this.consoleServer.getInfo();
  }

  async saveConsoleConfig(input: {
    enabled: boolean;
    host: string;
    port: number;
    publicUrl: string;
  }) {
    const info = await this.consoleServer.saveConfigAndReload(input);
    this.emitChange("console_config_saved", null);
    return info;
  }
}
