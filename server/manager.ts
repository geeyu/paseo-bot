import { randomBytes, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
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
  MemoryOverviewSnapshot,
  OpenVikingGlobalState,
  PeerBotCard,
  SpaceFileName,
  SpaceFilesSnapshot,
} from "../shared/contracts.ts";
import { CHANNEL_SPECS, SECRET_KEYS } from "../shared/channels.ts";
import { CHANNEL_IDS, type BotChannelId, type ChannelId, type OutboundCard, type OutboundCardAction } from "../shared/model.ts";
import { resolveOrchestrationPolicy } from "../shared/orchestration-policy.ts";
import { imSettings, type ImSettings } from "../shared/settings.ts";
import { A2aRouter, type A2aAskResult } from "./a2a.ts";
import { waitForTask } from "./agents.ts";
import { OwnerAlertRouter, type AlertEmitInput, type AlertIncidentRecord, type AlertSink } from "./alerts.ts";
import { Bridge } from "./bridge.ts";
import {
  CallbackServer,
  hasLegacyInlineCallbackSecret,
  stripInlineCallbackSecret,
  type CallbackContext,
  type CardActionSpec,
} from "./callback-server.ts";
import {
  detectRuntimeCompatibility,
  evaluateRuntimeCompatibility,
  type RuntimeCompatibilityReport,
} from "./compat.ts";
import { BotConsoleServer } from "./console-server.ts";
import { ConfigSnapshotStore, type SnapshotSummary } from "./config-snapshots.ts";
import { connectLocalDaemon, readDaemonLock, type DaemonConnection } from "./daemon.ts";
import { DeferredRegistry } from "./deferred.ts";
import { redactOutboundText } from "./dlp.ts";
import { ReadOnlyVerificationGate } from "./evaluator.ts";
import { sleep, WriteChain } from "./files.ts";
import { HealthMonitor, type HealthSnapshot } from "./health-monitor.ts";
import {
  DaemonApiProvider,
  HostClientResolver,
  parseTurnOriginFromMessageId,
  PermissionGateAdapter,
  SdkDispatchPort,
  taggedMessageIdentity,
} from "./host-adapters.ts";
import {
  SUBAGENT_ROLE_LABEL,
  type GenerateImageSubagentInput,
  type GenerateImageSubagentResult,
  type ImageSubagentDeps,
} from "./image-subagent.ts";
import { ManagerMemoryService } from "./manager-memory.ts";
import { ManagerOpsService } from "./manager-ops.ts";
import { ManagerSpaceService } from "./manager-space.ts";
import { ManagerStudioService } from "./manager-studio.ts";
import {
  appendDailyLog,
  clearMemoryCaches,
  ensureSpaceScaffold,
  parseMemoryEntries,
  resolveSessionToolAvailability,
  syncSoulFrontmatter,
  testMemoryBackend as probeMemoryBackend,
} from "./memory.ts";
import type { SharedOpenVikingConfig } from "./memory-openviking.ts";
import {
  UnifiedOutbox,
  type OutboundRecord,
  type OutboundSource,
  type OutboundStatus,
} from "./outbox.ts";
import { RuntimeDb, type ActivityEvent, type AlertState, type ScheduleRunRecord } from "./runtime-db.ts";
import {
  deliverCollectedImages,
  prepareOutboundImages,
  type ExtractedMarkdownImage,
} from "./channels/card-renderer.ts";
import { isGroupTarget, normalizeChannelTarget } from "./channels/errors.ts";
import type { AdapterContext, ChannelAdapter, ChannelDefinition, PairingSession } from "./channels/types.ts";
import { AgentQueue } from "./queue.ts";
import { Registry } from "./registry.ts";
import { SecretStore } from "./secret-store.ts";
import {
  A2A_TRACE_LABEL,
  CONNECTION_LABEL,
  CONVERSATION_LABEL,
  migrateBindingTargets,
  OWNER_MAIN_CONVERSATION_KEY,
  resolveCanonicalConversationKey,
  Router,
  SPACE_LABEL,
  TARGET_CHAT_LABEL,
} from "./routing.ts";
import { Scheduler, type ScheduleExecutionMeta, type ScheduleRunOutcome, type UpsertScheduleInput } from "./scheduler.ts";
import { readSpaceCapabilitiesSync } from "./space-config.ts";
import type { OwnerDeliveryMessage, OwnerDeliveryReceipt, OwnerDeliveryRouter, OwnerDeliveryTarget } from "./spi.ts";
import { StateStore } from "./state-store.ts";
import { isInternalToolImageMessage, isSilentControlToken, sanitizeAssistantOutput } from "./stream-relay.ts";
import { buildBotAgentTools, type SendCardToolInput, type SendCardToolResult } from "./tools.ts";
import { TriggerBus, type HookAgentLike, type HookTurnOutcomeLike } from "./trigger-bus.ts";
import { WebhookManager, type UpsertWebhookInput } from "./webhooks.ts";
import { CHANNEL_DEFINITIONS } from "./channels/registry.ts";
import { mapProjectChoices, mapProviderChoices, mapWorkspaceChoices, readAgentProfiles } from "./choices.ts";
import { connectionRoot, resolveDataRoot, resolvePaseoHome } from "./paths.ts";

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
  orphansResumed: boolean;
}

export type HostNotifier = (payload: { title: string; body: string; key: string }) => Promise<void>;

async function withTimeoutBudget(promise: Promise<unknown>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    await Promise.race([
      promise,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, ms);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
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
const WEIXIN_REPLY_WINDOW_MS = 23.5 * 60 * 60_000;
const DAEMON_DRAIN_MS = 15_000;
const STOP_OUTBOX_DRAIN_BUDGET_MS = 350;
const STOP_PARALLEL_BUDGET_MS = 950;
const STOP_SCHEDULER_DRAIN_BUDGET_MS = 180;

/**
 * Extract the channel-native `chatId` from a normalized `conversationKey` (`dm:<chatId>` or `group:<chatId>[:<threadId>]`).
 * Preserves channel-scoped prefixes that contain a colon, such as Yach `user:<uid>` / `group:<cid>` or QQ `c2c:<id>` / `group:<id>`.
 * Rejects internal synthetic conversation keys (`playground:`, `schedule:`, `heartbeat:`, `webhook:`, `a2a:`, `consolidate:`).
 */
export function extractChatIdFromConvKey(
  conversationKey?: string,
  channel?: BotChannelId | string,
): string | null {
  if (!conversationKey) return null;
  const trimmed = conversationKey.trim();
  if (!trimmed || (!trimmed.startsWith("dm:") && !trimmed.startsWith("group:"))) {
    return null;
  }
  if (channel) {
    return normalizeChannelTarget(channel, trimmed);
  }
  let rest: string;
  if (trimmed.startsWith("dm:")) {
    rest = trimmed.slice(3);
  } else {
    rest = trimmed.slice(6);
  }
  if (!rest) return null;
  const sub = rest.split(":");
  if (sub.length >= 2 && (sub[0] === "user" || sub[0] === "group" || sub[0] === "c2c" || sub[0] === "guild" || sub[0] === "channel")) {
    return sub[1] ? `${sub[0]}:${sub[1]}` : null;
  }
  const head = sub[0]?.trim() || "";
  if (!head || head === "user" || head === "group" || head === "c2c" || head === "dm" || head === "guild" || head === "channel") return null;
  return head;
}

/** Owns the plugin lifetime: registry, daemon link, per-connection adapters and
 * bridges, Space memory vault, `croner` scheduler, unified outbox, owner alert router,
 * A2A router, pairing attempts, and the RPC surface consumed by the client. */
export class Manager {
  readonly registry: Registry;
  readonly secrets: SecretStore;
  readonly runtimeDb: RuntimeDb;
  readonly outbox: UnifiedOutbox;
  readonly alerts: OwnerAlertRouter;
  readonly scheduler: Scheduler;
  readonly a2a: A2aRouter;
  readonly callbackServer: CallbackServer;
  readonly consoleServer: BotConsoleServer;
  readonly webhooks: WebhookManager;
  readonly healthMonitor: HealthMonitor;
  readonly snapshots: ConfigSnapshotStore;
  readonly hostResolver: HostClientResolver;
  readonly dispatchPort: SdkDispatchPort;
  readonly verificationGate: ReadOnlyVerificationGate;
  readonly permissionGate: PermissionGateAdapter;
  readonly deliveryRouter: OwnerDeliveryRouter;
  readonly triggerBus: TriggerBus;
  readonly readyPromise: Promise<void>;

  private readonly daemonApiProvider: DaemonApiProvider;
  private hasRemoteHostsCache = false;
  private projectNotesEnabledCache: { value: boolean; checkedAt: number } | null = null;
  private resolveReady!: () => void;
  private readySettled = false;
  private hostNotifier: HostNotifier | null = null;
  private readonly active = new Map<string, ActiveConnection>();
  private readonly states = new Map<string, Promise<StateStore>>();
  private readonly loadedStates = new Map<string, StateStore>();
  private readonly sentCardSessions = new LRUCache<string, number>({ max: 500, ttl: 60 * 60_000 });
  private readonly transientOutboxImages = new LRUCache<string, ExtractedMarkdownImage[]>({
    max: 200,
    ttl: 24 * 60 * 60_000,
  });
  private readonly routers = new Map<string, Router>();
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
  private readonly drainingDaemonConnections = new Set<DaemonConnection>();
  private readonly drainingDaemonTimers = new Set<ReturnType<typeof setTimeout>>();
  private readonly spaceService: ManagerSpaceService;
  private readonly memoryService: ManagerMemoryService;
  private readonly studioService: ManagerStudioService;
  private readonly opsService: ManagerOpsService;
  private daemonConnection: DaemonConnection | null = null;
  private daemonPromise: Promise<PaseoApi> | null = null;
  private hostApi: PaseoApi | null = null;
  private stopPromise: Promise<void> | null = null;
  private readSettings: () => Promise<ImSettings> = async () => imSettings.schema.parse({});
  private readonly events = new EventEmitter();
  private eventVersion = 0;
  private readonly choicesCache = new LRUCache<string, Choices>({ max: 4, ttl: 15_000 });
  private serverIdCache: string | null | undefined;
  private compatReport: RuntimeCompatibilityReport = evaluateRuntimeCompatibility({
    nodeVersion: process.version,
    paseoVersion: null,
  });

  readonly home: string;
  readonly root: string;

  constructor(home: string = resolvePaseoHome(), root: string = join(home, "plugin-data", "paseo-bot")) {
    this.home = home;
    this.root = root || resolveDataRoot();
    this.registry = new Registry(join(this.root, "connections.json"));
    this.secrets = new SecretStore(join(this.root, "secrets"));
    this.runtimeDb = new RuntimeDb(join(this.root, "runtime.sqlite"));
    this.events.setMaxListeners(100);
    this.readyPromise = new Promise<void>((resolveReady) => {
      this.resolveReady = () => {
        if (this.readySettled) return;
        this.readySettled = true;
        resolveReady();
      };
    });
    this.deferred = new DeferredRegistry({
      sweep: (jobId) => this.sweepDeferred(jobId),
      intervalMs: 60_000,
    });
    this.daemonApiProvider = new DaemonApiProvider(() => this.daemonLocalFallback());
    this.hostResolver = new HostClientResolver(() => this.daemon());
    this.permissionGate = new PermissionGateAdapter(this.runtimeDb);
    this.dispatchPort = new SdkDispatchPort({
      hostResolver: this.hostResolver,
      runtimeDb: this.runtimeDb,
    });
    this.verificationGate = new ReadOnlyVerificationGate({
      resolveClient: (serverId) => this.hostResolver.resolve(serverId),
      log: (level, message) => console[level === "info" ? "log" : level](message),
    });
    this.deliveryRouter = {
      resolveOwnerTarget: (preferredBotId) => this.resolveFreshestOwnerDeliveryTarget(preferredBotId),
      deliverToOwner: (message) => this.deliverToOwnerViaRouter(message),
    };
    this.triggerBus = new TriggerBus({
      db: this.runtimeDb,
      resolvePolicy: (botId) => {
        const bot = this.registry.get(botId);
        const spacePath = bot ? this.syncSpacePathFromConfig(bot) : null;
        const caps = readSpaceCapabilitiesSync(spacePath);
        return resolveOrchestrationPolicy(caps?.orchestration);
      },
      deliveryRouter: this.deliveryRouter,
      dispatchPort: this.dispatchPort,
      verificationGate: this.verificationGate,
      resolveClient: (serverId) => this.hostResolver.resolve(serverId),
      resolveDefaultButlerBotId: () => this.resolveDefaultButlerBotId(),
      wakeButler: ({ botId, brief, dedupeKey }) => this.wakeButlerWithBrief(botId, brief, dedupeKey),
      log: (level, message) => console[level === "info" ? "log" : level](message),
    });
    this.alerts = new OwnerAlertRouter({
      db: this.runtimeDb,
      resolvePrimarySink: () => this.resolvePrimaryAlertSink(),
      listFallbackSinks: () => this.listFallbackAlertSinks(),
      sendImAlert: async (sink, text, card) => {
        const conn = this.registry.get(sink.botId);
        if (!conn || !conn.enabled || conn.channel === "internal") return false;
        const res = await this.deliverOutboundText(conn, sink.chatId, text, card, {
          skipOutbox: true,
          isAlert: true,
        });
        return res.delivered;
      },
      sendHostNotification: async (payload) => {
        if (this.hostNotifier) {
          await this.hostNotifier(payload);
        }
      },
      getQuietHours: async () => {
        const s = (await this.settings().catch(() => ({}))) as Record<string, unknown>;
        if (s.alertQuietHoursEnabled !== true) return null;
        const start =
          typeof s.alertQuietHoursStart === "string" && s.alertQuietHoursStart.trim()
            ? s.alertQuietHoursStart.trim()
            : "23:00";
        const end =
          typeof s.alertQuietHoursEnd === "string" && s.alertQuietHoursEnd.trim()
            ? s.alertQuietHoursEnd.trim()
            : "08:00";
        return { enabled: true, start, end, timezone: "Asia/Shanghai", allowCritical: true };
      },
      consoleUrl: () => {
        const info = this.consoleServer.getInfo();
        return info.publicUrl || info.openUrl || null;
      },
      log: (level, message) => console[level === "info" ? "log" : level](message),
    });
    this.outbox = new UnifiedOutbox({
      db: this.runtimeDb,
      isChannelReady: (botId) => {
        const conn = this.registry.get(botId);
        if (!conn || !conn.enabled) return false;
        if (conn.channel === "internal") return true;
        return this.active.has(botId) && this.ready.has(botId) && !this.errors.has(botId);
      },
      deliver: (record) => this.deliverOutboxRecord(record),
      onDeadLetter: async (record, classified) => {
        this.transientOutboxImages.delete(record.dedupeKey);
        const bot = this.registry.get(record.botId);
        this.runtimeDb.record({
          botId: record.botId,
          kind: "im_out",
          title: `出站投递转入死信：${record.sourceName || record.source}`,
          summary: `[${classified.errorClass}${classified.code ? `:${classified.code}` : ""}] ${classified.message}`.slice(0, 300),
          status: "error",
        });
        this.emitChange("outbox_dead_letter", record.botId);
        await this.alerts.emit({
          dedupeKey: `outbox_dlq:${record.botId}:${record.chatId}:${classified.code ?? classified.errorClass}`,
          severity: classified.errorClass === "PERMANENT" ? "critical" : "warning",
          category: "delivery_failed",
          title: `消息投递失败（死信）· ${record.sourceName || bot?.name || record.source}`,
          detail: `[${classified.errorClass}${classified.code ? ` / ${classified.code}` : ""}] ${classified.message}`,
          playbookHint: classified.playbookHint,
          sourceBotId: record.botId,
          sourceBotName: bot?.name ?? null,
          sourceChatId: record.chatId,
          deadLetterId: record.id,
          contentPreview: record.payload.text.slice(0, 180),
        });
      },
      onUncertain: async (record, detail) => {
        this.transientOutboxImages.delete(record.dedupeKey);
        const bot = this.registry.get(record.botId);
        this.runtimeDb.record({
          botId: record.botId,
          kind: "im_out",
          title: `出站投递结果不确定：${record.sourceName || record.source}`,
          summary: detail.slice(0, 300),
          status: "error",
        });
        this.emitChange("outbox_uncertain", record.botId);
        await this.alerts.emit({
          dedupeKey: `outbox_uncertain:${record.botId}:${record.chatId}:${record.sourceId ?? record.id}`,
          severity: "warning",
          category: "delivery_uncertain",
          title: `消息投递状态不确定 · ${record.sourceName || bot?.name || record.source}`,
          detail,
          playbookHint: "对方可能已收到该消息，系统已禁止自动重试防刷屏；请核实聊天记录后在控制台决定是否重发。",
          sourceBotId: record.botId,
          sourceBotName: bot?.name ?? null,
          sourceChatId: record.chatId,
          deadLetterId: record.id,
          contentPreview: record.payload.text.slice(0, 180),
        });
      },
      onDelivered: async (record) => {
        this.transientOutboxImages.delete(record.dedupeKey);
        this.emitChange("outbox_delivered", record.botId);
        const note =
          record.status === "replayed"
            ? `死信记录 ${record.id} 已手动重发成功（${record.sourceName || record.source}）`
            : `目标投递已恢复送达（${record.sourceName || record.source}）`;
        let totalResolved = 0;
        if (record.status === "replayed") {
          const exact = await this.alerts
            .resolveByDeadLetterId(record.id, note)
            .catch(() => ({ resolvedCount: 0, notifiedCount: 0 }));
          totalResolved += exact.resolvedCount;
        }
        // Only bulk-resolve channel/chat prefix alerts when NO other unresolved dead_letter/uncertain records remain for this target.
        const remainingDlq = this.runtimeDb.countUnresolvedOutbound(record.botId, record.chatId, ["dead_letter"]);
        if (remainingDlq === 0) {
          const dlqRes = await this.alerts
            .resolveByPrefix(`outbox_dlq:${record.botId}:${record.chatId}:`, note)
            .catch(() => ({ resolvedCount: 0, notifiedCount: 0 }));
          totalResolved += dlqRes.resolvedCount;
        }
        const remainingUnc = this.runtimeDb.countUnresolvedOutbound(record.botId, record.chatId, ["uncertain"]);
        if (remainingUnc === 0) {
          const uncRes = await this.alerts
            .resolveByPrefix(`outbox_uncertain:${record.botId}:${record.chatId}:`, note)
            .catch(() => ({ resolvedCount: 0, notifiedCount: 0 }));
          totalResolved += uncRes.resolvedCount;
        }
        if (totalResolved > 0) {
          this.emitChange("alerts_changed", record.botId);
        }
      },
      log: (level, message) => console[level === "info" ? "log" : level](message),
    });
    this.scheduler = new Scheduler({
      db: this.runtimeDb,
      deferCatchUp: true,
      execute: (entry, meta) => this.executeSchedule(entry, meta),
      onChange: (connectionId, reason) => this.emitChange(reason, connectionId),
      onCrashedRunsReaped: async (runs) => {
        const names = [...new Set(runs.map((r) => r.scheduleName))].slice(0, 5).join("、");
        await this.alerts
          .emit({
            dedupeKey: "scheduler:boot_reaped",
            severity: "warning",
            category: "schedule_interrupted",
            title: `启动收割 ${runs.length} 条中断定时任务`,
            detail: `上次进程异常退出时中断了 ${runs.length} 条运行中定时任务（${names}），已标记为失败收割。`,
            playbookHint: "可在控制台定时任务历史中查看中断记录并按需手动重跑。",
            sourceBotId: runs[0]?.botId ?? null,
          })
          .catch(() => {});
      },
      onCircuitOpen: async (entry, detail) => {
        const bot = this.registry.get(entry.connectionId);
        await this.alerts
          .emit({
            dedupeKey: `schedule_circuit:${entry.id}`,
            severity: "critical",
            category: "schedule_circuit_open",
            title: `定时任务已连续失败自动熔断 · ${entry.name}`,
            detail,
            playbookHint: "该定时任务已自动暂停，请排查目标会话/模型配置后在控制台手动重新启用。",
            sourceBotId: entry.connectionId,
            sourceBotName: bot?.name ?? null,
            sourceChatId: entry.chatId,
          })
          .catch(() => {});
      },
      onRunComplete: (ev) => {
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
        if (ev.status === "ok") {
          void this.alerts
            .resolve(`schedule_exec:${ev.entry.id}`, `定时任务「${ev.entry.name}」已恢复正常执行`)
            .catch(() => {});
        } else if (ev.status === "error" && ev.consecutiveErrors >= 2) {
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
    this.snapshots = new ConfigSnapshotStore(join(this.root, "snapshots"));
    this.webhooks = new WebhookManager({
      db: this.runtimeDb,
      dispatch: (entry, event) => this.opsService.dispatchWebhook(entry, event),
      log: (level, message) => console[level === "info" ? "log" : level](`[paseo-bot webhook] ${message}`),
    });
    this.callbackServer = new CallbackServer({
      db: this.runtimeDb,
      onAction: (spec, ctx) => this.handleCardCallbackAction(spec, ctx),
      onWebhook: (hookId, rawBody, headers) => this.webhooks.handleIncoming(hookId, rawBody, headers),
      onStudioGenerate: (session, payload) => this.studioService.handleStudioGenerate(session, payload),
      onStudioJobStatus: (session, jobId) => this.studioService.getStudioJobStatus(session, jobId),
      log: (level, message) => console[level === "info" ? "log" : level](`[paseo-bot callback] ${message}`),
    });
    this.consoleServer = new BotConsoleServer({
      home: this.home,
      handlers: {
        list: () => this.list(),
        getBotConfig: (id) => this.registry.get(id)?.bot,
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
        isDaemonHealthy: () => this.isDaemonHealthy(),
        listOutbox: (opts) => this.listOutbox(opts),
        replayOutbox: (id, opts) => this.replayOutbox(id, opts),
        forwardOutboxToOwner: (id) => this.forwardOutboxToOwner(id),
        discardOutbox: (id) => this.discardOutbox(id),
        listAlerts: (opts) => this.listAlerts(opts),
        ackAlert: (id) => this.ackAlert(id),
        ingestTrigger: (envelope) => this.triggerBus.ingest(envelope),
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
          return {
            botId: c.id,
            name: c.name,
            channel: c.channel,
            enabled: c.enabled,
            status,
            error: err,
            selfHealingReconnect: c.channel === "yach",
          };
        }),
      reconnectChannel: async (botId) => {
        const conn = this.registry.get(botId);
        if (!conn || !conn.enabled) return;
        await this.deactivate(botId).catch(() => {});
        await this.activate(conn);
      },
      probeDaemon: async () => {
        if (this.hostApi) {
          return { ok: true, detail: "宿主注入 Paseo API 在线" };
        }
        const current = this.daemonConnection;
        if (current) {
          const stale = await current.isStale().catch(() => true);
          if (!stale) {
            return { ok: true, detail: `本地 Daemon 在线 (pid=${current.pid})` };
          }
          if (this.daemonConnection === current) {
            this.daemonConnection = null;
            this.daemonPromise = null;
            void current.close().catch(() => {});
          }
          return { ok: false, detail: `本地 Daemon 实例已重启或切换 (原 pid=${current.pid})` };
        }
        try {
          const lock = await readDaemonLock(this.home || process.env.PASEO_HOME || "");
          return { ok: true, detail: `本地 Daemon 就绪 (pid=${lock.pid})` };
        } catch (err) {
          return { ok: false, detail: err instanceof Error ? err.message : "未检测到运行中的 Paseo Daemon" };
        }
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
        enabled: Boolean(this.callbackServer.publicBaseUrl),
        active: this.callbackServer.active,
        detail: this.callbackServer.active ? `就绪 (${this.callbackServer.publicBaseUrl})` : "未启用公网回调",
      }),
      probeConsole: () => this.consoleServer.probe(),
      recoverConsole: () => this.consoleServer.ensureHealthy(),
      onAlert: async (ev) => {
        const bot = ev.botId ? this.registry.get(ev.botId) : undefined;
        await this.alerts.emit({
          dedupeKey: ev.dedupeKey,
          severity: ev.severity,
          category: ev.category,
          title: ev.title,
          detail: ev.detail,
          playbookHint: ev.playbookHint,
          sourceBotId: ev.botId ?? null,
          sourceBotName: bot?.name ?? null,
        });
      },
      onResolved: async (dedupeKey, summary) => {
        await this.alerts.resolve(dedupeKey, summary);
      },
      onHealthEvent: (botId, title, summary, status) => {
        this.runtimeDb.record({ botId, kind: "health", title, summary, status });
        this.emitChange("health_alert", botId);
      },
      log: (level, message) => console[level === "info" ? "log" : level](message),
    });
    this.spaceService = new ManagerSpaceService({
      registry: this.registry,
      resolveSpacePath: (conn) => this.resolveSpacePath(conn),
      refreshMemoryCount: (id, sp) => this.refreshMemoryCount(id, sp),
      setMemoryCount: (id, count) => {
        this.memoryCountCache.set(id, count);
      },
      emitChange: (reason, id) => this.emitChange(reason, id),
    });
    this.memoryService = new ManagerMemoryService({
      home: this.home,
      registry: this.registry,
      secrets: this.secrets,
      runtimeDb: this.runtimeDb,
      openVikingKeyCache: this.openVikingKeyCache,
      requireSpacePath: (id) => this.spaceService.requireSpacePath(id),
      resolveSpacePath: (conn) => this.resolveSpacePath(conn),
      refreshMemoryCount: (id, sp) => this.refreshMemoryCount(id, sp),
      setMemoryCount: (id, count) => {
        this.memoryCountCache.set(id, count);
      },
      runBotPrompt: (conn, opts) => this.runBotPrompt(conn, opts),
      emitChange: (reason, id) => this.emitChange(reason, id),
    });
    this.studioService = new ManagerStudioService({
      registry: this.registry,
      runtimeDb: this.runtimeDb,
      callbackServer: this.callbackServer,
      signal: this.controller.signal,
      daemon: () => this.daemon(),
      requireSpacePath: (id) => this.spaceService.requireSpacePath(id),
      resolveSpacePath: (conn) => this.resolveSpacePath(conn),
      resolveTargetChatIdForSchedule: (conn, explicit) => this.resolveTargetChatIdForSchedule(conn, explicit),
      deliverOutboundText: (conn, explicit, text, card, options) =>
        this.deliverOutboundText(conn, explicit, text, card, options),
      paseoUrlForAgent: (agentId) => this.paseoUrlForAgent(agentId),
      makeLogger: (conn) => this.makeLogger(conn),
      emitChange: (reason, id) => this.emitChange(reason, id),
    });
    this.opsService = new ManagerOpsService({
      registry: this.registry,
      runtimeDb: this.runtimeDb,
      scheduler: this.scheduler,
      webhooks: this.webhooks,
      snapshots: this.snapshots,
      healthMonitor: this.healthMonitor,
      callbackServer: this.callbackServer,
      listActiveIds: () => [...this.active.keys()],
      activate: (conn) => this.activate(conn),
      deactivate: (id) => this.deactivate(id),
      clearCachesOnRollback: () => {
        this.spacePathCache.clear();
        this.memoryCountCache.clear();
        this.openVikingKeyCache.clear();
        this.memoryService.clearCaches();
      },
      resolveSpacePath: (conn) => this.resolveSpacePath(conn),
      connectInternal: (input) =>
        this.connect({
          channel: "internal",
          name: input.name,
          target: input.target,
          policy: input.policy,
          bot: input.bot,
        }),
      runBotPrompt: (conn, opts) => this.runBotPrompt(conn, opts),
      deliverOutboundText: (conn, explicit, text, card, options) =>
        this.deliverOutboundText(conn, explicit, text, card, options),
      emitAlert: async (input: AlertEmitInput) => {
        await this.alerts.emit(input);
      },
      emitChange: (reason, id) => this.emitChange(reason, id),
    });
  }

  setSettingsReader(read: () => Promise<ImSettings>): void {
    this.readSettings = read;
  }

  /** Register Paseo host notification sender for parallel best-effort owner alerting. */
  setHostNotifier(notifier: HostNotifier | null): void {
    this.hostNotifier = notifier;
  }

  /** Report whether a Paseo daemon API (host-injected or live local client) is available. */
  isDaemonHealthy(): boolean {
    return Boolean(this.hostApi || this.daemonConnection);
  }

  /** Capture the host-injected PaseoApi from RPC/hook contexts (draining any prior local client gently over 15s). */
  provideHostApi(api: PaseoApi | undefined | null): void {
    if (!api) return;
    this.hostApi = api;
    this.daemonApiProvider.provide(api);
    if (this.daemonConnection) {
      const old = this.daemonConnection;
      this.daemonConnection = null;
      this.daemonPromise = null;
      this.drainingDaemonConnections.add(old);
      const timer = setTimeout(() => {
        this.drainingDaemonTimers.delete(timer);
        this.drainingDaemonConnections.delete(old);
        void old.close().catch(() => {});
      }, DAEMON_DRAIN_MS);
      timer.unref?.();
      this.drainingDaemonTimers.add(timer);
    }
  }

  private async getOrLoadState(connectionId: string): Promise<StateStore> {
    const live = this.active.get(connectionId)?.state;
    if (live) {
      this.loadedStates.set(connectionId, live);
      return live;
    }
    let pending = this.states.get(connectionId);
    if (!pending) {
      const store = new StateStore(connectionId, join(this.root, "connections", connectionId));
      pending = store
        .load()
        .then(() => {
          this.loadedStates.set(connectionId, store);
          return store;
        })
        .catch((err) => {
          this.states.delete(connectionId);
          throw err;
        });
      this.states.set(connectionId, pending);
    }
    return pending;
  }

  private parseProjectNotesEnabledFromConfig(raw: unknown): boolean | null {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const obj = raw as Record<string, unknown>;
    const root =
      obj.config && typeof obj.config === "object" && !Array.isArray(obj.config)
        ? (obj.config as Record<string, unknown>)
        : obj;
    if (root.pluginsEnabled === false) return false;
    const plugins = root.plugins;
    if (plugins && typeof plugins === "object" && !Array.isArray(plugins)) {
      const entry = (plugins as Record<string, unknown>)["paseo-project-notes"];
      if (entry && typeof entry === "object" && !Array.isArray(entry)) {
        return (entry as Record<string, unknown>).enabled !== false;
      }
      return false;
    }
    return null;
  }

  private isProjectNotesEnabledSync(): boolean {
    const now = Date.now();
    if (this.projectNotesEnabledCache && now - this.projectNotesEnabledCache.checkedAt < 15_000) {
      return this.projectNotesEnabledCache.value;
    }
    let value = false;
    try {
      const cfgPath = join(this.home || resolvePaseoHome(), "config.json");
      if (existsSync(cfgPath)) {
        const parsed = JSON.parse(readFileSync(cfgPath, "utf8")) as unknown;
        value = this.parseProjectNotesEnabledFromConfig(parsed) === true;
      }
    } catch {
      value = false;
    }
    this.projectNotesEnabledCache = { value, checkedAt: now };
    return value;
  }

  private async refreshProjectNotesEnabled(): Promise<boolean> {
    const now = Date.now();
    try {
      const api = await this.daemon();
      const cfgApi = (api as unknown as { config?: { get?: () => Promise<unknown> } }).config;
      if (typeof cfgApi?.get === "function") {
        const raw = await cfgApi.get();
        const parsed = this.parseProjectNotesEnabledFromConfig(raw);
        if (parsed !== null) {
          this.projectNotesEnabledCache = { value: parsed, checkedAt: now };
          return parsed;
        }
      }
    } catch {
      // Fallback to local config.json probe below.
    }
    this.projectNotesEnabledCache = null;
    return this.isProjectNotesEnabledSync();
  }

  /** Pick the default enabled personal_admin / unifiedOwnerSession butler bot for external triggers omitting botId. */
  private resolveDefaultButlerBotId(): string | null {
    const candidates = this.registry
      .list()
      .filter((conn) => {
        if (!conn.enabled || !conn.target) return false;
        const cfg = resolveBotConfig(conn.bot);
        return cfg.unifiedOwnerSession || cfg.toolPolicy.profile === "personal_admin";
      })
      .sort((a, b) => {
        const cfgA = resolveBotConfig(a.bot);
        const cfgB = resolveBotConfig(b.bot);
        const scoreA =
          (cfgA.unifiedOwnerSession ? 0 : 4) +
          (cfgA.toolPolicy.profile === "personal_admin" ? 0 : 2) +
          (a.channel === "internal" ? 1 : 0);
        const scoreB =
          (cfgB.unifiedOwnerSession ? 0 : 4) +
          (cfgB.toolPolicy.profile === "personal_admin" ? 0 : 2) +
          (b.channel === "internal" ? 1 : 0);
        return scoreA - scoreB;
      });
    return candidates[0]?.id ?? null;
  }

  private isChannelHealthyForAlert(conn: Connection): boolean {
    return (
      conn.enabled &&
      conn.channel !== "internal" &&
      this.active.has(conn.id) &&
      this.ready.has(conn.id) &&
      !this.errors.has(conn.id)
    );
  }

  private async resolveOwnerDmTarget(conn: Connection): Promise<string | null> {
    if (conn.channel === "internal") return null;
    const state = (await this.getOrLoadState(conn.id).catch(() => null))?.get();
    const ownerChat = normalizeChannelTarget(conn.channel, state?.ownerChatId);
    if (ownerChat && !isGroupTarget(conn.channel, ownerChat)) {
      if (conn.channel === "weixin" && !this.hasFreshWeixinDm(state)) return null;
      return ownerChat;
    }
    if (conn.channel === "weixin") {
      if (!this.hasFreshWeixinDm(state)) return null;
      const wxOwner = normalizeChannelTarget("weixin", conn.ownerUserId);
      if (wxOwner && !isGroupTarget("weixin", wxOwner)) return wxOwner;
    }
    const firstOperator = conn.policy.operators[0]?.trim();
    if (firstOperator) {
      const opCandidate =
        conn.channel === "yach"
          ? normalizeChannelTarget("yach", firstOperator.startsWith("user:") ? firstOperator : `user:${firstOperator}`)
          : conn.channel === "qq"
            ? normalizeChannelTarget("qq", firstOperator.startsWith("c2c:") ? firstOperator : `c2c:${firstOperator}`)
            : normalizeChannelTarget(conn.channel, firstOperator);
      if (opCandidate && !isGroupTarget(conn.channel, opCandidate)) {
        return opCandidate;
      }
    }
    // Security privacy boundary: NEVER fall back to an arbitrary external DM on an open (`directMessages !== "operators"`) bot.
    // Only consider `recentDm` when DM access is strictly restricted to configured `operators` and the peer is in `operators`.
    if (conn.policy.directMessages === "operators" && conn.policy.operators.length > 0) {
      const operatorSet = new Set(
        conn.policy.operators
          .map((op) => normalizeChannelTarget(conn.channel, op)?.replace(/^(?:user|c2c):/, "") ?? "")
          .filter(Boolean),
      );
      const recentOperatorDm = Object.entries(state?.conversations ?? {})
        .filter(([key]) => key.startsWith("dm:"))
        .sort((a, b) => b[1].updatedAt - a[1].updatedAt)
        .find(([key]) => {
          const normalized = normalizeChannelTarget(conn.channel, key);
          if (!normalized || isGroupTarget(conn.channel, normalized)) return false;
          const bare = normalized.replace(/^(?:user|c2c):/, "");
          return operatorSet.has(bare);
        });
      if (recentOperatorDm) {
        if (conn.channel === "weixin" && Date.now() - recentOperatorDm[1].updatedAt > WEIXIN_REPLY_WINDOW_MS) {
          return null;
        }
        const dmTarget = normalizeChannelTarget(conn.channel, recentOperatorDm[0]);
        if (dmTarget && !isGroupTarget(conn.channel, dmTarget)) return dmTarget;
      }
    }
    return null;
  }

  private hasFreshWeixinDm(state: ReturnType<StateStore["get"]> | undefined): boolean {
    if (!state) return false;
    const latestDm = Object.entries(state.conversations)
      .filter(([key]) => key.startsWith("dm:"))
      .sort((a, b) => b[1].updatedAt - a[1].updatedAt)[0];
    return Boolean(latestDm && Date.now() - latestDm[1].updatedAt <= WEIXIN_REPLY_WINDOW_MS);
  }

  private alertBotPriority(conn: Connection): number {
    const channelScore =
      conn.channel === "yach" ? 0 : conn.channel === "feishu" ? 10 : conn.channel === "qq" ? 20 : 30;
    const isPersonalAdmin = resolveBotConfig(conn.bot).toolPolicy.profile === "personal_admin" ? 0 : 1;
    const isOwnerDmOnly = conn.policy.directMessages === "operators" ? 0 : 1;
    const hasOperators = conn.policy.operators.length > 0 ? 0 : 1;
    return channelScore + isPersonalAdmin * 4 + isOwnerDmOnly * 2 + hasOperators;
  }

  private async resolvePrimaryAlertSink(): Promise<AlertSink | null> {
    const rawSettings = (await this.settings().catch(() => ({}))) as Record<string, unknown>;
    const configuredBotId = typeof rawSettings.ownerAlertBotId === "string" ? rawSettings.ownerAlertBotId.trim() : "";
    const configuredChatId =
      typeof rawSettings.ownerAlertChatId === "string" ? rawSettings.ownerAlertChatId.trim() : "";

    if (configuredBotId) {
      const explicit = this.registry.get(configuredBotId);
      if (explicit && this.isChannelHealthyForAlert(explicit)) {
        const explicitTarget =
          normalizeChannelTarget(explicit.channel, configuredChatId) ?? (await this.resolveOwnerDmTarget(explicit));
        if (explicitTarget) {
          return {
            botId: explicit.id,
            botName: explicit.name,
            channel: explicit.channel,
            chatId: explicitTarget,
          };
        }
      }
    }

    // Default primary owner alert sink: healthy Yach DM bot (preferring personal_admin & operator-DM bots)
    const yachCandidates = this.registry
      .list()
      .filter((conn) => conn.channel === "yach" && this.isChannelHealthyForAlert(conn))
      .sort((a, b) => this.alertBotPriority(a) - this.alertBotPriority(b));

    for (const conn of yachCandidates) {
      const chatId = await this.resolveOwnerDmTarget(conn);
      if (chatId) {
        return {
          botId: conn.id,
          botName: conn.name,
          channel: conn.channel,
          chatId,
        };
      }
    }
    return null;
  }

  private async listFallbackAlertSinks(): Promise<AlertSink[]> {
    const candidates = this.registry
      .list()
      .filter((conn) => this.isChannelHealthyForAlert(conn))
      .sort((a, b) => this.alertBotPriority(a) - this.alertBotPriority(b));
    const sinks: AlertSink[] = [];
    for (const conn of candidates) {
      const chatId = await this.resolveOwnerDmTarget(conn);
      if (chatId) {
        sinks.push({
          botId: conn.id,
          botName: conn.name,
          channel: conn.channel,
          chatId,
        });
      }
    }
    return sinks;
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
    try {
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
      await this.webhooks.load().catch(() => {});
      if (this.controller.signal.aborted) return;
      // Start Outbox BEFORE Scheduler loads so any boot misfire catchups can enqueue cleanly
      this.outbox.start();
      await this.scheduler.load();
      try {
        this.runtimeDb.pruneOutbound();
      } catch {
        // ignore retention prune failure on boot
      }
    } finally {
      this.resolveReady();
    }
    if (this.controller.signal.aborted) return;

    // Transparently migrate legacy inline callback.json secret into SecretStore (`0o600`),
    // or persist a generated stable secret on first boot so SQLite interaction tokens survive reloads.
    let callbackSecret = (await this.secrets.readGlobal("callback").catch(() => undefined))?.secret?.trim();
    const legacyCallbackSecret = hasLegacyInlineCallbackSecret();
    if (!callbackSecret && legacyCallbackSecret) {
      await this.secrets.writeGlobal("callback", { secret: legacyCallbackSecret }).catch(() => {});
      await stripInlineCallbackSecret().catch(() => {});
      callbackSecret = legacyCallbackSecret;
    }
    if (!callbackSecret && !process.env.PASEO_BOT_CALLBACK_SECRET?.trim()) {
      const generated = randomBytes(32).toString("hex");
      await this.secrets.writeGlobal("callback", { secret: generated }).catch(() => {});
      callbackSecret = generated;
    }
    if (this.controller.signal.aborted) return;
    await this.callbackServer.start(callbackSecret).catch(() => {});
    if (this.controller.signal.aborted) return;
    await this.consoleServer.start().catch(() => {});
    if (this.controller.signal.aborted) return;
    await this.memoryService.hydrateSharedOpenViking().catch(() => {});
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
      this.triggerBus.start();
      void this.hostResolver
        .hasRemoteHosts()
        .then((has) => {
          this.hasRemoteHostsCache = has;
        })
        .catch(() => {});
      void this.refreshProjectNotesEnabled().catch(() => {});
    }
  }

  stop(): Promise<void> {
    if (!this.stopPromise) {
      this.stopPromise = this.performStop();
    }
    return this.stopPromise;
  }

  private async performStop(): Promise<void> {
    const stopStartedAt = Date.now();
    this.resolveReady();

    // 1. Immediately stop accepting new work & halt timers
    this.controller.abort();
    this.healthMonitor.stop();
    this.triggerBus.stop();
    this.outbox.stop();
    const schedulerStopPromise = this.scheduler.stop();
    this.webhooks.stop();
    this.deferred.stop();
    this.a2a.close();

    for (const timer of this.drainingDaemonTimers) {
      clearTimeout(timer);
    }
    this.drainingDaemonTimers.clear();

    // 1b. Brief grace window (<= 350ms, 0ms when idle) for any in-flight outbox HTTP request to finish & commit to SQLite
    await withTimeoutBudget(this.outbox.drainInFlight(STOP_OUTBOX_DRAIN_BUDGET_MS), STOP_OUTBOX_DRAIN_BUDGET_MS);

    // 2. Parallel shutdown of HTTP servers, pairing sessions, active channels, and daemon links within 950ms budget
    const parallelCloseTasks: Promise<unknown>[] = [
      this.consoleServer.stop().catch(() => {}),
      this.callbackServer.stop().catch(() => {}),
      ...[...this.attempts.values()].map((attempt) => attempt.session.stop().catch(() => {})),
      ...[...this.active.keys()].map((id) => this.deactivate(id).catch(() => {})),
      ...[...this.drainingDaemonConnections].map((conn) => conn.close().catch(() => {})),
    ];
    if (this.daemonConnection) {
      parallelCloseTasks.push(this.daemonConnection.close().catch(() => {}));
    }
    this.attempts.clear();
    this.drainingDaemonConnections.clear();

    await withTimeoutBudget(Promise.allSettled(parallelCloseTasks), STOP_PARALLEL_BUDGET_MS);

    // 3. Drain scheduler write queue within 180ms budget before checkpointing SQLite
    await withTimeoutBudget(
      Promise.allSettled([schedulerStopPromise, this.scheduler.drain()]),
      STOP_SCHEDULER_DRAIN_BUDGET_MS,
    );

    this.daemonConnection = null;
    this.daemonPromise = null;
    this.hostApi = null;
    this.daemonApiProvider.clear();
    this.choicesCache.clear();
    this.studioService.clearJobs();
    this.spacePathCache.clear();
    this.memoryCountCache.clear();
    this.openVikingKeyCache.clear();
    this.sentCardSessions.clear();
    this.transientOutboxImages.clear();
    this.routers.clear();
    this.states.clear();
    this.loadedStates.clear();
    this.memoryService.clearCaches();
    this.errors.clear();
    this.ready.clear();
    this.connChains.clear();
    clearMemoryCaches();
    this.runtimeDb.checkpointAndClose();
    this.events.removeAllListeners();
    const stopElapsedMs = Date.now() - stopStartedAt;
    console.log(`[paseo-bot] 优雅停机完成（耗时 ${stopElapsedMs}ms，WAL 已 checkpoint 关闭）`);
  }

  private getRouter(connection: Connection): Router {
    let router = this.routers.get(connection.id);
    if (!router) {
      router = new Router(() => this.daemon(), this.makeLogger(connection), {
        hasMediaPublisher: () => this.callbackServer.active,
      });
      this.routers.set(connection.id, router);
    }
    return router;
  }

  /** Bounded retry with daemon-drift self-healing; prefers host-injected PaseoApi, falls back to local daemon client. */
  async daemon(): Promise<PaseoApi> {
    if (this.hostApi) return this.hostApi;
    return this.daemonApiProvider.resolve();
  }

  private async daemonLocalFallback(): Promise<PaseoApi> {
    if (this.hostApi) return this.hostApi;
    const current = this.daemonConnection;
    if (current) {
      const stale = await current.isStale().catch(() => true);
      if (stale && this.daemonConnection === current) {
        this.daemonConnection = null;
        this.daemonPromise = null;
        console.warn(
          `[paseo-bot daemon] 检测到本地 Paseo daemon 实例漂移（pid=${current.pid}, endpoint=${current.endpoint}），正在自动重建连接`,
        );
        void current.close().catch(() => {});
      }
    }
    if (this.hostApi) return this.hostApi;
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
      if (this.hostApi) {
        this.daemonPromise = null;
        return this.hostApi;
      }
      try {
        const conn = await connectLocalDaemon(home);
        if (this.controller.signal.aborted) {
          await conn.close().catch(() => {});
          throw new UserFacingError("插件正在停止，无法连接本地 Paseo daemon。");
        }
        if (this.hostApi) {
          await conn.close().catch(() => {});
          this.daemonPromise = null;
          return this.hostApi;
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
    agentId?: string;
    cwd: string;
    background?: boolean;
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
    const convKey = request.labels[CONVERSATION_LABEL]?.trim() || "";
    const defaultChatId =
      normalizeChannelTarget(bot.channel, request.labels[TARGET_CHAT_LABEL]) ??
      extractChatIdFromConvKey(convKey, bot.channel);
    const a2aTrace = (request.labels[A2A_TRACE_LABEL] ?? "")
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean);

    const recordCardSentFact = (res: SendCardToolResult): void => {
      if (!res.delivered && !res.queued) return;
      const ts = Date.now();
      if (request.agentId) {
        this.sentCardSessions.set(`agent:${request.agentId}`, ts);
      }
      if (convKey) {
        this.sentCardSessions.set(`conv:${bot.id}:${convKey}`, ts);
      }
    };

    const avail = resolveSessionToolAvailability(bot.bot, {
      channel: bot.channel,
      hasSpace: Boolean(spacePath),
      hasMediaPublisher: this.callbackServer.active,
    });

    const injected = buildBotAgentTools({
      bot,
      spacePath,
      defaultChatId,
      a2aTrace,
      scheduler: this.scheduler,
      a2a: this.a2a,
      ...(avail.hasMediaPublisher ? { mediaPublisher: this.callbackServer } : {}),
      ...(avail.hasSendCard
        ? {
            sendCard: async (cardInput) => this.sendBotCard({ id: bot.id, ...cardInput }),
            onCardSent: (res) => {
              recordCardSentFact(res);
            },
          }
        : {}),
      ...(avail.hasGenerateImages
        ? {
            generateImages: (imgInput) =>
              this.generateBotImages({
                id: bot.id,
                ...(request.agentId ? { parentAgentId: request.agentId } : {}),
                ...imgInput,
              }),
          }
        : {}),
      ...(avail.hasOpenImageStudio
        ? { openImageStudio: (studioInput) => this.openBotImageStudio({ id: bot.id, ...studioInput }) }
        : {}),
      openVikingApiKey: this.getCachedOpenVikingApiKey(bot.id),
      existingToolNames: existingNames,
      projectNotesInstalled: this.isProjectNotesEnabledSync(),
      sessionBackground: Boolean(request.background),
      sessionLabels: request.labels,
      hasRemoteHosts: this.hasRemoteHostsCache,
      dispatchPort: this.dispatchPort,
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
    return this.memoryService.resolveSharedOpenViking();
  }

  private getCachedOpenVikingApiKey(id: string): string | undefined {
    return this.memoryService.getCachedOpenVikingApiKey(id);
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
          botConfig: botCfg,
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
        botConfig: botCfg,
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
        botConfig: botCfg,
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
      const targetChanged =
        input.target !== undefined && JSON.stringify(current.target ?? null) !== JSON.stringify(saved.target ?? null);
      const sharedAgentId =
        saved.target?.kind === "agent" && saved.target.sharedHistory !== false ? saved.target.agentId : null;
      const singleAgentId =
        saved.target?.kind === "agent" && saved.target.sharedHistory === false ? saved.target.agentId : null;
      let singleAgentClaimed = false;
      const state = await this.getOrLoadState(saved.id);
      await state.mutate((draft) => {
        for (const [key, conversation] of Object.entries(draft.conversations)) {
          const prevBinding = current.bindings[key] ?? null;
          const nextBinding = saved.bindings[key] ?? null;
          const bindingChanged = JSON.stringify(prevBinding) !== JSON.stringify(nextBinding);
          // Only touch conversations whose effective target actually changed (never wipe unrelated chats)
          if (!bindingChanged && !targetChanged) continue;
          if (!bindingChanged && targetChanged && prevBinding) continue;

          let expected: string | null = null;
          if (nextBinding?.kind === "agent") {
            expected = nextBinding.agentId;
          } else if (!nextBinding && sharedAgentId) {
            expected = sharedAgentId;
          } else if (!nextBinding && singleAgentId && conversation.agentId === singleAgentId && !singleAgentClaimed) {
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
      const cachedState = this.loadedStates.get(id);
      await cachedState?.drain().catch(() => {});
      this.states.delete(id);
      this.loadedStates.delete(id);
      await rm(connectionRoot(id), { recursive: true, force: true }).catch(() => {});
      this.runtimeDb.clearBot(id);
      this.errors.delete(id);
      this.ready.delete(id);
      this.spacePathCache.delete(id);
      this.memoryCountCache.delete(id);
      this.openVikingKeyCache.delete(id);
      this.routers.delete(id);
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
        Object.entries(entry.bindings).filter(
          ([key]) =>
            key !== chatId &&
            extractChatIdFromConvKey(key, entry.channel) !== chatId &&
            extractChatIdFromConvKey(key) !== chatId,
        ),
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
    const state = await this.getOrLoadState(connection.id);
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
          botConfig: botCfg,
        }).catch(() => {});
      }
      this.active.set(connection.id, {
        adapter: null,
        bridge: null,
        state,
        controller: connController,
        startTask: Promise.resolve(),
        orphansResumed: true,
      });
      this.ready.add(connection.id);
      this.errors.delete(connection.id);
      this.scheduler.notifyConnectionReady(connection.id);
      void this.outbox.notifyChannelReady(connection.id).catch(() => {});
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
        readOpenVikingApiKey: () => this.readOpenVikingApiKey(connection.id),
        runtimeDb: this.runtimeDb,
        openImageStudio: (studioInput) => this.openBotImageStudio({ id: connection.id, ...studioInput }),
      },
      this.getRouter(connection),
    );
    let entry!: ActiveConnection;
    const markReadyAndRecover = (): void => {
      if (this.active.get(connection.id) !== entry) return;
      const wasReady = this.ready.has(connection.id);
      const hadError = this.errors.has(connection.id);
      this.ready.add(connection.id);
      this.errors.delete(connection.id);
      this.scheduler.notifyConnectionReady(connection.id);
      void this.outbox.notifyChannelReady(connection.id).catch(() => {});
      if (!wasReady || hadError) {
        // Resolve any cross-restart persisted `channel_down` alert BEFORE flushing pending alerts,
        // so stale pre-restart disconnect alerts are cleanly resolved rather than re-sent.
        void this.alerts
          .resolve(`channel:${connection.id}`, `机器人「${connection.name}」通道已恢复在线`)
          .then((res) => {
            if (res.resolved) this.emitChange("alerts_changed", connection.id);
          })
          .catch(() => {})
          .finally(() => {
            void this.alerts.flushPendingAlerts().catch(() => {});
          });
        this.emitChange("ready", connection.id);
      } else {
        void this.alerts.flushPendingAlerts().catch(() => {});
      }
      if (!entry.orphansResumed) {
        entry.orphansResumed = true;
        this.resumeOrphanJobs(connection, entry);
      }
    };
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
      onReady: () => {
        markReadyAndRecover();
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
    entry = {
      adapter,
      bridge,
      state,
      controller: connController,
      startTask: Promise.resolve(),
      orphansResumed: false,
    };
    this.active.set(connection.id, entry);
    // Yach SDK completes TCP/WS auth asynchronously after start(); wait for onReady rather than marking false-ready.
    const asyncHandshakeChannel = connection.channel === "yach";
    entry.startTask = adapter
      .start()
      .then(() => {
        if (!asyncHandshakeChannel) {
          markReadyAndRecover();
        }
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

  onPermissionRequested(
    agentId: string,
    cwd: string,
    request: { id?: string; kind?: string; name?: string; title?: string },
    agentMeta?: HookAgentLike,
    paseo?: PaseoApi,
  ): void {
    const bot = this.findBotBySpacePath(cwd);
    if (bot) {
      this.runtimeDb.record({
        botId: bot.id,
        kind: "security",
        title: "Agent 触发权限审批请求",
        summary: `${request.title || request.name || request.kind || "unknown"} (${request.id ?? "-"})`,
        status: "info",
        agentId,
      });
    }
    if (request.id) {
      void this.triggerBus
        .handleAgentPermissionBefore(
          {
            agent: agentMeta ?? { id: agentId, workspaceId: null, cwd },
            request: {
              id: request.id,
              kind: request.kind,
              name: request.name,
              title: request.title,
            },
          },
          paseo,
        )
        .catch(() => {});
    }
  }

  async onPermissionResolved(agentId: string, requestId: string): Promise<void> {
    this.permissionGate.claimResolve(agentId, requestId, "paseo-hook");
    for (const entry of this.active.values()) {
      await entry.bridge?.onPermissionResolved(agentId, requestId).catch(() => {});
    }
  }

  /** Resolve freshest healthy owner IM delivery target (preferring preferredBotId, else freshest active owner DM). */
  private async resolveFreshestOwnerDeliveryTarget(preferredBotId?: string | null): Promise<OwnerDeliveryTarget | null> {
    const scoreBot = async (conn: Connection): Promise<OwnerDeliveryTarget | null> => {
      if (!this.isChannelHealthyForAlert(conn)) return null;
      const chatId = await this.resolveOwnerDmTarget(conn);
      if (!chatId) return null;
      const state = (await this.getOrLoadState(conn.id).catch(() => null))?.get();
      const lastActiveAt = Object.entries(state?.conversations ?? {})
        .filter(([k]) => k === OWNER_MAIN_CONVERSATION_KEY || k.startsWith("dm:"))
        .reduce((max, [, conv]) => Math.max(max, conv.updatedAt), 0);
      return {
        botId: conn.id,
        botName: conn.name,
        channel: conn.channel,
        chatId,
        lastActiveAt,
      };
    };

    if (preferredBotId) {
      const preferred = this.registry.get(preferredBotId);
      if (preferred) {
        const direct = await scoreBot(preferred);
        if (direct) return direct;
      }
    }

    const candidates: Array<{ target: OwnerDeliveryTarget; priority: number }> = [];
    for (const conn of this.registry.list()) {
      const target = await scoreBot(conn);
      if (target) {
        candidates.push({ target, priority: this.alertBotPriority(conn) });
      }
    }
    if (!candidates.length) return null;
    candidates.sort((a, b) => {
      const activeDiff = (b.target.lastActiveAt ?? 0) - (a.target.lastActiveAt ?? 0);
      if (activeDiff !== 0) return activeDiff;
      return a.priority - b.priority;
    });
    return candidates[0]!.target;
  }

  private async deliverToOwnerViaRouter(message: OwnerDeliveryMessage): Promise<OwnerDeliveryReceipt> {
    const target = await this.resolveFreshestOwnerDeliveryTarget(message.preferredBotId);
    if (!target) {
      return { delivered: false, botId: null, chatId: null, error: "未找到健康的主人 IM 投递通道" };
    }
    const conn = this.registry.get(target.botId);
    if (!conn) {
      return { delivered: false, botId: null, chatId: null, error: "目标机器人不存在" };
    }
    const res = await this.deliverOutboundText(conn, message.explicitChatId ?? target.chatId, message.text, message.card, {
      source: message.source,
      sourceId: message.sourceId,
      sourceName: message.sourceName,
      dedupeKey: message.dedupeKey,
    });
    return {
      delivered: res.delivered,
      queued: res.queued,
      botId: conn.id,
      chatId: res.chatId,
      messageId: res.messageId,
      error: res.error,
    };
  }

  /** Queue a compact <=500-token wake brief onto the bot's canonical owner session (`origin="wake"`). */
  private async wakeButlerWithBrief(botId: string, brief: string, dedupeKey: string): Promise<void> {
    const conn = this.registry.get(botId);
    if (!conn || !conn.enabled || !conn.target) {
      throw new UserFacingError("目标管家机器人不可用。");
    }
    const state = await this.getOrLoadState(conn.id);
    const convKey = resolveCanonicalConversationKey(conn, {
      kind: "ui",
      rawConversationKey: "playground:main",
    });
    const openVikingApiKey = await this.readOpenVikingApiKey(conn.id).catch(() => undefined);
    const router = this.getRouter(conn);
    const prepared = await router.prepare(conn, state, convKey, `${conn.name} 主会话`, {
      background: false,
      persistConversation: true,
      ...(openVikingApiKey ? { openVikingApiKey } : {}),
    });
    const api = await this.daemon();
    const clientMessageId = taggedMessageIdentity("wake", conn.id, dedupeKey);
    await api.agents.ref(prepared.agentId).send(brief, {
      messageId: clientMessageId,
      activeTurnBehavior: "queue",
    });
  }

  /** Find the bot owning `agentId` as its canonical owner/main butler session (lazily loads butler state after restart). */
  private async findButlerBotForAgent(agentId: string): Promise<Connection | null> {
    const matchesButler = (state: ReturnType<StateStore["get"]> | undefined): boolean => {
      if (!state) return false;
      for (const [convKey, conv] of Object.entries(state.conversations)) {
        if (conv.agentId !== agentId) continue;
        if (convKey === OWNER_MAIN_CONVERSATION_KEY || convKey === "playground:main") {
          return true;
        }
      }
      return false;
    };

    const unloadedButlerCandidates: Connection[] = [];
    for (const conn of this.registry.list()) {
      const state = this.active.get(conn.id)?.state.get() ?? this.loadedStates.get(conn.id)?.get();
      if (state) {
        if (matchesButler(state)) return conn;
        continue;
      }
      if (!conn.enabled) continue;
      const cfg = resolveBotConfig(conn.bot);
      if (cfg.unifiedOwnerSession || cfg.toolPolicy.profile === "personal_admin") {
        unloadedButlerCandidates.push(conn);
      }
    }

    for (const conn of unloadedButlerCandidates) {
      const loaded = await this.getOrLoadState(conn.id).catch(() => null);
      if (matchesButler(loaded?.get())) {
        return conn;
      }
    }
    return null;
  }

  /** Event-driven handler for Paseo `agent.turn.after`:
   *   1) Immediate deferred-job recovery (replaces blind 60s wait)
   *   2) Origin-aware anti-echo relay for butler main sessions (`im` silent, `paseo-ui` silent, `wake|schedule|webhook` -> Outbox)
   *   3) Managed worker Tier-0 evaluation & closure via TriggerBus */
  async onAgentTurnAfter(
    payload: { agent: HookAgentLike; turnId: string | null; outcome: HookTurnOutcomeLike },
    paseo?: PaseoApi,
  ): Promise<void> {
    if (paseo) this.provideHostApi(paseo);

    // 1. Trigger immediate recovery for any deferred Bridge job waiting on this agent.
    for (const jobId of this.deferred.trackedIds()) {
      for (const entry of this.active.values()) {
        const job = entry.state.job(jobId);
        if (job && job.agentId === payload.agent.id && job.delivery !== "done" && job.failure === null) {
          void this.deferred.triggerNow(jobId).catch(() => {});
        }
      }
    }

    // 2. Origin-aware anti-echo delivery for butler main sessions.
    const butlerBot = await this.findButlerBotForAgent(payload.agent.id);
    if (butlerBot && payload.outcome.kind === "completed" && payload.turnId) {
      await this.relayButlerTurnIfNeeded(butlerBot, payload.agent.id, payload.turnId, paseo).catch((err) => {
        console.warn(`[paseo-bot turn-relay] 中继异常：${err instanceof Error ? err.message : String(err)}`);
      });
    }

    // 3. Managed worker orchestration via single-point TriggerBus.
    await this.triggerBus.handleAgentTurnAfter(payload, paseo).catch((err) => {
      console.warn(`[paseo-bot trigger-bus] 处理 agent.turn.after 异常：${err instanceof Error ? err.message : String(err)}`);
    });
  }

  private async relayButlerTurnIfNeeded(
    bot: Connection,
    agentId: string,
    turnId: string,
    paseo?: PaseoApi,
  ): Promise<void> {
    const existingRelay = this.runtimeDb.getTurnRelay(agentId, turnId);
    if (existingRelay?.status === "delivered") return;

    const api = paseo ?? (await this.daemon().catch(() => null));
    if (!api) return;
    // Fetch a 30-entry window so a fast Turn 2 cannot evict Turn 1 before relay reads it.
    const timeline = await api.agents
      .ref(agentId)
      .timeline.refetch({ direction: "tail", limit: 30, wholeTurns: true })
      .catch(() => null);
    if (!timeline?.entries?.length) return;

    const hasAnyTurnId = timeline.entries.some((raw) => {
      const entry = raw as { turnId?: string | null; item?: { turnId?: string | null } };
      return Boolean(entry.turnId ?? entry.item?.turnId);
    });
    const turnEntries = hasAnyTurnId
      ? timeline.entries.filter((raw) => {
          const entry = raw as { turnId?: string | null; item?: { turnId?: string | null } };
          const entryTurnId = entry.turnId ?? entry.item?.turnId ?? null;
          return entryTurnId === turnId;
        })
      : timeline.entries;
    if (!turnEntries.length) return;

    let userMessageId: string | null = existingRelay?.clientMessageId ?? null;
    const assistantParts: string[] = [];
    let maxSeq = 0;

    for (const raw of turnEntries) {
      const entry = raw as {
        seqEnd?: number;
        item?: { type?: string; text?: string; messageId?: string; clientMessageId?: string };
      };
      if (typeof entry.seqEnd === "number" && entry.seqEnd > maxSeq) maxSeq = entry.seqEnd;
      const item = entry.item;
      if (!item) continue;
      if (item.type === "user_message") {
        userMessageId = item.messageId || item.clientMessageId || userMessageId;
      } else if (item.type === "assistant_message" && typeof item.text === "string" && item.text.trim()) {
        if (isInternalToolImageMessage(item.messageId, item.text)) continue;
        assistantParts.push(item.text.trim());
      }
    }

    const origin =
      existingRelay?.origin === "im" ||
      existingRelay?.origin === "paseo-ui" ||
      existingRelay?.origin === "wake" ||
      existingRelay?.origin === "schedule" ||
      existingRelay?.origin === "webhook"
        ? existingRelay.origin
        : parseTurnOriginFromMessageId(userMessageId);

    // Anti-echo rules:
    //   - `im`: already streamed/replied by Bridge on the source channel -> never echo back
    //   - `paseo-ui`: owner chatted directly in Paseo UI -> stay silent on IM by default
    //   - `wake` | `schedule` | `webhook`: proactively deliver via DLP + UnifiedOutbox + OwnerDeliveryRouter
    if (origin === "im" || origin === "paseo-ui") {
      this.runtimeDb.upsertTurnRelay({
        agentId,
        turnId,
        origin,
        clientMessageId: userMessageId,
        lastSeq: maxSeq,
        status: "suppressed",
      });
      return;
    }

    const rawText = assistantParts.join("\n\n").trim();
    if (!rawText || isSilentControlToken(rawText)) {
      this.runtimeDb.upsertTurnRelay({
        agentId,
        turnId,
        origin,
        clientMessageId: userMessageId,
        lastSeq: maxSeq,
        status: "silent_token",
      });
      return;
    }

    const cleaned = sanitizeAssistantOutput(rawText);
    if (!cleaned) {
      this.runtimeDb.upsertTurnRelay({
        agentId,
        turnId,
        origin,
        clientMessageId: userMessageId,
        lastSeq: maxSeq,
        status: "silent_token",
      });
      return;
    }

    // Deliver FIRST (idempotency guarded by UnifiedOutbox `dedupeKey = "turn:<agentId>:<turnId>"`);
    // only mark `delivered` after delivery succeeds or is durably queued, leaving failures retryable.
    const receipt = await this.deliveryRouter.deliverToOwner({
      dedupeKey: `turn:${agentId}:${turnId}`,
      source: "turn_relay",
      sourceId: turnId,
      sourceName: `${bot.name} (${origin})`,
      preferredBotId: bot.id,
      text: cleaned,
    });

    this.runtimeDb.upsertTurnRelay({
      agentId,
      turnId,
      origin,
      clientMessageId: userMessageId,
      lastSeq: maxSeq,
      status: receipt.delivered || receipt.queued ? "delivered" : "failed",
    });
  }

  onAgentCloseAfter(payload: { agent: HookAgentLike }): void {
    this.triggerBus.handleAgentCloseAfter(payload);
  }

  onAgentArchiveAfter(payload: { agent: HookAgentLike }): void {
    this.triggerBus.handleAgentArchiveAfter(payload);
  }

  // ---------------------------------------------------------------------------
  // Space Files, Memory Vault, Consolidation, Scheduler & A2A Execution
  // (Delegated to cohesive domain services: ManagerSpaceService & ManagerMemoryService)
  // ---------------------------------------------------------------------------

  async getSpaceFiles(id: string): Promise<SpaceFilesSnapshot> {
    return this.spaceService.getSpaceFiles(id);
  }

  async saveSpaceMarkdown(
    id: string,
    file: SpaceFileName,
    content: string,
    options?: { bodyOnly?: boolean },
  ): Promise<{ ok: boolean; spacePath: string }> {
    return this.spaceService.saveSpaceMarkdown(id, file, content, options);
  }

  async getSpaceCapabilities(id: string): Promise<{
    spacePath: string | null;
    exists: boolean;
    capabilities: SpaceCapabilitiesConfig;
    toolsMarkdown: string;
  }> {
    return this.spaceService.getSpaceCapabilities(id);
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
    return this.spaceService.saveSpaceCapabilitiesConfig(id, capabilities);
  }

  private async readOpenVikingApiKey(id: string): Promise<string | undefined> {
    return this.memoryService.readOpenVikingApiKey(id);
  }

  async searchMemory(
    id: string,
    query: string,
    options?: { includeShared?: boolean; scope?: "all" | "private" | "shared"; limit?: number },
  ): Promise<{ hits: MemoryHit[] }> {
    return this.memoryService.searchMemory(id, query, options);
  }

  async saveMemory(
    id: string,
    input: { text: string; category?: MemoryCategory; supersedes?: string; dailyOnly?: boolean },
  ): Promise<{ entry: MemoryEntry }> {
    return this.memoryService.saveMemory(id, input);
  }

  async forgetMemory(id: string, entryId: string): Promise<{ removed: boolean }> {
    return this.memoryService.forgetMemory(id, entryId);
  }

  async testMemoryBackend(input: {
    id: string;
    url?: string;
    apiKey?: string;
    saveKey?: boolean;
  }): Promise<{ ok: boolean; backend: "local" | "openviking"; detail: string }> {
    return this.memoryService.testMemoryBackend(input);
  }

  async getMemoryOverview(id: string): Promise<MemoryOverviewSnapshot> {
    return this.memoryService.getMemoryOverview(id);
  }

  async readMemoryDocument(id: string, uri: string): Promise<MemoryDocumentView> {
    return this.memoryService.readMemoryDocument(id, uri);
  }

  async getGlobalOpenViking(): Promise<OpenVikingGlobalState> {
    return this.memoryService.getGlobalOpenViking();
  }

  async saveGlobalOpenViking(input: {
    enabled: boolean;
    url: string;
    apiKey?: string;
    syncExistingBots?: boolean;
  }): Promise<OpenVikingGlobalState & { syncedBots: number }> {
    return this.memoryService.saveGlobalOpenViking(input);
  }

  private async runBotPromptDetailed(
    connection: Connection,
    options: {
      prompt: string;
      conversationKey: string;
      title: string;
      background?: boolean;
      persistConversation?: boolean;
      extraLabels?: Record<string, string>;
      origin?: "wake" | "schedule" | "webhook";
      signal?: AbortSignal;
      timeoutMs?: number;
      archiveAfterRun?: boolean;
    },
  ): Promise<{ reply: string; agentId: string }> {
    if (!connection.target) {
      throw new UserFacingError(`机器人「${connection.name}」尚未配置 Space 或模型去向。`);
    }
    const state = await this.getOrLoadState(connection.id);
    const openVikingApiKey = await this.readOpenVikingApiKey(connection.id).catch(() => undefined);
    const router = this.getRouter(connection);
    const prepared = await router.prepare(connection, state, options.conversationKey, options.title, {
      background: options.background,
      persistConversation: options.persistConversation,
      extraLabels: options.extraLabels,
      ...(openVikingApiKey ? { openVikingApiKey } : {}),
    });
    const combinedSignal = options.signal
      ? AbortSignal.any([this.controller.signal, options.signal])
      : this.controller.signal;
    const effectiveTimeoutMs = options.timeoutMs ?? (options.background ? 300_000 : undefined);

    const reply = await this.queue.run(
      `agent:${prepared.agentId}`,
      async () => {
        const api = await this.daemon();
        const agent = api.agents.ref(prepared.agentId);
        try {
          const messageId = options.origin
            ? taggedMessageIdentity(options.origin, connection.id, `${options.conversationKey}:${Date.now()}`)
            : undefined;
          await agent.send(options.prompt, {
            ...(messageId ? { messageId } : {}),
            activeTurnBehavior: "queue",
          });
          const result = await waitForTask(
            agent,
            combinedSignal,
            undefined,
            undefined,
            undefined,
            effectiveTimeoutMs,
          );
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
        } finally {
          if (options.archiveAfterRun) {
            await (agent as unknown as { archive?: () => Promise<unknown> }).archive?.().catch(() => {});
          }
        }
      },
      combinedSignal,
    );
    return { reply, agentId: prepared.agentId };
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
      origin?: "wake" | "schedule" | "webhook";
      signal?: AbortSignal;
      timeoutMs?: number;
      archiveAfterRun?: boolean;
    },
  ): Promise<string> {
    const res = await this.runBotPromptDetailed(connection, options);
    return res.reply;
  }

  private async deliverOutboxRecord(record: OutboundRecord): Promise<{ messageId?: string; uncertain?: boolean }> {
    const connection = this.registry.get(record.botId);
    if (!connection || !connection.enabled) {
      throw new Error("目标机器人不存在或已停用");
    }
    const entry = this.active.get(connection.id);
    if (!entry?.adapter) {
      throw new Error("CHANNEL_NOT_READY: 目标机器人通道尚未连接");
    }
    const res = await entry.adapter.sendText({
      chatId: record.chatId,
      text: record.payload.text,
      ...(record.payload.card ? { card: record.payload.card } : {}),
      ...(record.payload.threadId ? { threadId: record.payload.threadId } : {}),
      ...(record.payload.replyToId ? { replyToId: record.payload.replyToId } : {}),
    });
    if (res.uncertain) {
      return { messageId: res.messageId, uncertain: true };
    }
    const transientImages = this.transientOutboxImages.get(record.dedupeKey);
    if (transientImages?.length) {
      this.transientOutboxImages.delete(record.dedupeKey);
      await deliverCollectedImages(entry.adapter, { chatId: record.chatId, threadId: record.payload.threadId }, transientImages, {
        signal: this.controller.signal,
        log: this.makeLogger(connection),
      });
    }
    return { messageId: res.messageId };
  }

  private async deliverOutboundText(
    connection: Connection,
    explicitChatId: string | null,
    text: string,
    card?: OutboundCard,
    options?: {
      source?: OutboundSource;
      sourceId?: string | null;
      sourceName?: string;
      dedupeKey?: string;
      skipOutbox?: boolean;
      isAlert?: boolean;
      prePreparedText?: string;
      prePreparedImages?: ExtractedMarkdownImage[];
    },
  ): Promise<{
    delivered: boolean;
    queued?: boolean;
    uncertain?: boolean;
    chatId: string | null;
    messageId?: string;
    outboxId?: string;
    errorClass?: string;
    error?: string;
  }> {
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

    await this.getOrLoadState(connection.id).catch(() => {});
    const targetChatId = this.resolveTargetChatIdForSchedule(connection, explicitChatId);
    if (!targetChatId) {
      return { delivered: false, chatId: null, error: "未找到可投递的目标会话" };
    }

    const botCfg = resolveBotConfig(connection.bot);
    let textForSend: string;
    let imagesToDeliver: ExtractedMarkdownImage[];
    if (options?.prePreparedText !== undefined && options?.prePreparedImages !== undefined) {
      textForSend = options.prePreparedText.trim() || (options.prePreparedImages.length > 0 ? "图片已发送。" : cleaned);
      imagesToDeliver = options.prePreparedImages;
    } else if (options?.isAlert) {
      textForSend = cleaned;
      imagesToDeliver = [];
    } else {
      const spacePath = await this.resolveSpacePath(connection).catch(() => botCfg.spacePath ?? null);
      const prepared = await prepareOutboundImages(cleaned, {
        baseDir: spacePath,
        enforceLocalContainment: botCfg.toolPolicy.profile !== "personal_admin",
        mediaPublisher: this.callbackServer,
        replaceInlineWithLink: true,
        stripUnresolved: true,
      });
      textForSend = prepared.text.trim() || (prepared.images.length > 0 ? "图片已发送。" : cleaned);
      imagesToDeliver = prepared.images;
    }
    const safeText = (await redactOutboundText(textForSend, botCfg.dlp)).text;

    // Direct delivery path (strictly anti-recursive for owner alerts or explicit skipOutbox)
    if (options?.skipOutbox || options?.isAlert) {
      const entry = this.active.get(connection.id);
      if (!entry?.adapter) {
        return { delivered: false, chatId: targetChatId, error: "目标机器人通道尚未连接" };
      }
      try {
        const res = await entry.adapter.sendText({
          chatId: targetChatId,
          text: safeText,
          ...(card ? { card } : {}),
        });
        if (res.uncertain) {
          return {
            delivered: false,
            uncertain: true,
            chatId: targetChatId,
            messageId: res.messageId,
            error: "投递结果不确定（uncertain）",
          };
        }
        if (imagesToDeliver.length > 0) {
          await deliverCollectedImages(entry.adapter, { chatId: targetChatId }, imagesToDeliver, {
            signal: this.controller.signal,
            log: this.makeLogger(connection),
          });
        }
        return { delivered: true, chatId: targetChatId, messageId: res.messageId };
      } catch (err) {
        return {
          delivered: false,
          chatId: targetChatId,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    }

    // Unified Outbox path: persist to SQLite before send, classify errors, retry transient, DLQ & alert owner
    const source: OutboundSource = options?.source ?? "studio";
    const dedupeKey =
      options?.dedupeKey || `${source}:${options?.sourceId ?? connection.id}:${targetChatId}:${randomUUID().slice(0, 12)}`;
    if (imagesToDeliver.length > 0) {
      this.transientOutboxImages.set(dedupeKey, imagesToDeliver);
    }
    let keepTransientImages = false;
    try {
      const { record } = await this.outbox.enqueueAndDeliver({
        dedupeKey,
        source,
        sourceId: options?.sourceId ?? null,
        sourceName: options?.sourceName ?? connection.name,
        botId: connection.id,
        channel: connection.channel,
        chatId: targetChatId,
        text: safeText,
        ...(card ? { card } : {}),
      });
      if (record.status === "delivered" || record.status === "replayed") {
        return {
          delivered: true,
          chatId: targetChatId,
          messageId: record.providerMsgId ?? undefined,
          outboxId: record.id,
        };
      }
      if (record.status === "uncertain") {
        return {
          delivered: false,
          uncertain: true,
          chatId: targetChatId,
          messageId: record.providerMsgId ?? undefined,
          outboxId: record.id,
          error: record.lastError ?? "投递状态不确定（uncertain）",
        };
      }
      if (record.status === "pending" || record.status === "retry") {
        keepTransientImages = true;
        return {
          delivered: false,
          queued: true,
          chatId: targetChatId,
          outboxId: record.id,
          error: record.lastError ?? "已入队等待通道恢复或退避重试",
        };
      }
      return {
        delivered: false,
        chatId: targetChatId,
        outboxId: record.id,
        errorClass: record.errorClass ?? undefined,
        error: record.lastError ?? "消息投递失败并已转入死信队列",
      };
    } finally {
      if (!keepTransientImages) {
        this.transientOutboxImages.delete(dedupeKey);
      }
    }
  }

  private resolveTargetChatIdForSchedule(connection: Connection, explicitChatId: string | null): string | null {
    // 1. Explicit target: strictly idempotent channel normalization (never double-strip `group:`!)
    const normalizedExplicit = normalizeChannelTarget(connection.channel, explicitChatId);
    if (normalizedExplicit) return normalizedExplicit;

    // 2. Owner DM / recent DM fallback only — NEVER silently drift into an unrelated recent group chat!
    const state = this.active.get(connection.id)?.state.get() ?? this.loadedStates.get(connection.id)?.get();
    const ownerChat = normalizeChannelTarget(connection.channel, state?.ownerChatId);
    if (ownerChat && !isGroupTarget(connection.channel, ownerChat)) {
      return ownerChat;
    }

    if (connection.channel === "weixin") {
      const wxOwner = normalizeChannelTarget("weixin", connection.ownerUserId);
      if (wxOwner && !isGroupTarget("weixin", wxOwner)) {
        return wxOwner;
      }
    }

    const recentDm = Object.entries(state?.conversations ?? {})
      .filter(([key]) => key.startsWith("dm:"))
      .sort((a, b) => b[1].updatedAt - a[1].updatedAt)[0];
    if (recentDm) {
      const dmTarget = normalizeChannelTarget(connection.channel, recentDm[0]);
      if (dmTarget && !isGroupTarget(connection.channel, dmTarget)) {
        return dmTarget;
      }
    }

    return null;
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
    return this.memoryService.consolidateMemory(id);
  }

  private async executeSchedule(entry: ScheduleEntry, meta?: ScheduleExecutionMeta): Promise<ScheduleRunOutcome> {
    const connection = this.registry.get(entry.connectionId);
    if (!connection || !connection.enabled) {
      return { status: "skipped", detail: "机器人不存在或已停用" };
    }

    const runId = meta?.runId || randomUUID().slice(0, 12);
    const outboxDedupeBase = meta?.slotKey ? `sched:${meta.slotKey}` : `sched:${entry.id}:${runId}`;

    try {
      if (entry.kind === "memory_consolidate") {
        const result = await this.consolidateMemory(connection.id);
        return { status: result.ok ? "ok" : "error", delivered: false, detail: result.summary, preview: result.summary };
      }

      const botCfg = resolveBotConfig(connection.bot);
      const tz = entry.trigger.type === "cron" ? entry.trigger.timezone : botCfg.memory.timezone;
      const triggerTime = this.formatLocalTimestamp(tz);
      const actionUrl = this.paseoUrlForAgent(this.latestBotAgentId(connection.id));
      await this.getOrLoadState(connection.id).catch(() => {});
      const targetChatId = this.resolveTargetChatIdForSchedule(connection, entry.chatId);

      const emitMissingTargetAlert = async (): Promise<void> => {
        await this.alerts
          .emit({
            dedupeKey: `schedule_no_target:${entry.id}`,
            severity: "warning",
            category: "delivery_failed",
            title: `定时任务缺少目标会话 · ${entry.name}`,
            detail: `定时任务「${entry.name}」执行完成但未找到可投递的目标会话（chatId=${entry.chatId ?? "未指定"}）。`,
            playbookHint: "请在控制台编辑该定时任务并显式指定目标会话，或先私聊对应机器人建立主人会话。",
            sourceBotId: connection.id,
            sourceBotName: connection.name,
            sourceChatId: entry.chatId,
          })
          .catch(() => {});
      };

      if (entry.kind === "reminder_text") {
        const text = entry.payload.trim() || `⏰ 定时提醒：${entry.name}`;
        const cardTitle = `⏰ 定时提醒 · ${entry.name}`;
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

        const result = await this.deliverOutboundText(
          connection,
          entry.chatId,
          text,
          {
            kind: "reminder",
            title: cardTitle,
            fields: [
              { label: "机器人", value: connection.name },
              { label: "触发时间", value: triggerTime },
            ],
            ...(actions.length ? { actions, mutuallyExclusive: true } : {}),
            ...(actionUrl ? { actionUrl, actionLabel: "在 Paseo 中打开" } : {}),
            footer: "Paseo Bot 定时调度",
          },
          {
            source: "schedule",
            sourceId: entry.id,
            sourceName: entry.name,
            dedupeKey: outboxDedupeBase,
          },
        );
        if (groupId && result.messageId) {
          this.callbackServer.attachMessageId(groupId, result.messageId);
        }
        const safePreview = (await redactOutboundText(text, botCfg.dlp)).text.slice(0, 200);
        if (result.delivered) {
          return {
            status: "ok",
            delivered: true,
            detail: `提醒已送达${result.chatId ? `（${result.chatId}）` : ""}`,
            preview: safePreview,
          };
        }
        if (result.queued) {
          return {
            status: "ok",
            delivered: false,
            detail: `通道暂未就绪，已写入持久化出站队列等待自动送达（${result.outboxId ?? "-"}）`,
            preview: safePreview,
          };
        }
        if (!result.chatId) await emitMissingTargetAlert();
        return {
          status: "error",
          delivered: false,
          errorClass: result.uncertain ? "AMBIGUOUS" : (result.errorClass ?? null),
          detail:
            result.error ||
            "未找到可投递的目标会话（请在定时任务中选择目标会话，或先发起一次私聊）",
          preview: safePreview,
        };
      }

      if (entry.kind === "heartbeat") {
        const spacePath = await this.resolveSpacePath(connection);
        const heartbeatFile = spacePath ? await readFile(join(spacePath, "HEARTBEAT.md"), "utf8").catch(() => "") : "";
        const instructions =
          entry.payload.trim() || heartbeatFile.trim() || "检查近期状态；如一切正常请严格回复 HEARTBEAT_OK。";
        const { reply, agentId } = await this.runBotPromptDetailed(connection, {
          prompt: `[定时心跳巡检 · ${entry.name}]\n\n${instructions}\n\n若没有需要通知用户的异常或待办，请严格只回复 HEARTBEAT_OK。`,
          conversationKey: `heartbeat:${entry.id}:${runId}`,
          title: `心跳 · ${entry.name}`,
          background: true,
          persistConversation: false,
          origin: "schedule",
          timeoutMs: 120_000,
          archiveAfterRun: true,
          ...(targetChatId ? { extraLabels: { [TARGET_CHAT_LABEL]: targetChatId } } : {}),
        });
        if (!reply || /^HEARTBEAT_OK\b/i.test(reply.trim())) {
          return {
            status: "ok",
            delivered: false,
            agentId,
            detail: "HEARTBEAT_OK（一切正常，未打扰用户）",
            preview: "HEARTBEAT_OK",
          };
        }
        const delivery = await this.deliverOutboundText(
          connection,
          entry.chatId,
          reply,
          {
            kind: "alert",
            title: `🩺 心跳巡检提醒 · ${entry.name}`,
            fields: [
              { label: "机器人", value: connection.name },
              { label: "巡检时间", value: triggerTime },
            ],
            ...(actionUrl ? { actionUrl, actionLabel: "在 Paseo 中查看" } : {}),
            footer: "Paseo Bot 心跳巡检",
          },
          {
            source: "schedule",
            sourceId: entry.id,
            sourceName: entry.name,
            dedupeKey: outboxDedupeBase,
          },
        );
        const safePreview = (await redactOutboundText(reply, botCfg.dlp)).text.slice(0, 200);
        if (delivery.delivered) {
          return { status: "ok", delivered: true, agentId, detail: "检测到需关注事项并已送达", preview: safePreview };
        }
        if (delivery.queued) {
          return {
            status: "ok",
            delivered: false,
            agentId,
            detail: `巡检发现待关注事项，已入站出站队列等待自动送达（${delivery.outboxId ?? "-"}）`,
            preview: safePreview,
          };
        }
        if (!delivery.chatId) await emitMissingTargetAlert();
        return {
          status: "error",
          delivered: false,
          agentId,
          errorClass: delivery.uncertain ? "AMBIGUOUS" : (delivery.errorClass ?? null),
          detail:
            delivery.error || "巡检发现待关注事项，但未能送达目标会话（请检查目标会话或通道状态）",
          preview: safePreview,
        };
      }

      // agent_prompt — isolated per-run session with hard 5-minute timeout & auto-archive cleanup
      const convKey = `schedule:${entry.id}:${runId}`;
      const promptText = entry.payload.trim() || entry.name;
      const { reply, agentId } = await this.runBotPromptDetailed(connection, {
        prompt: `[定时任务 · ${entry.name}]\n\n${promptText}`,
        conversationKey: convKey,
        title: `定时 · ${entry.name}`,
        background: true,
        persistConversation: false,
        origin: "schedule",
        timeoutMs: 300_000,
        archiveAfterRun: true,
        ...(targetChatId ? { extraLabels: { [TARGET_CHAT_LABEL]: targetChatId } } : {}),
      });
      // Code-level fact check (recorded when im_card_send delivered or queued) runs BEFORE empty-reply check
      const cardAlreadySent =
        this.sentCardSessions.has(`agent:${agentId}`) ||
        this.sentCardSessions.has(`conv:${connection.id}:${convKey}`) ||
        /^CARD_SENT\b/i.test(reply.trim());
      if (cardAlreadySent) {
        return {
          status: "ok",
          delivered: true,
          agentId,
          detail: `定时任务已通过富卡片送达${targetChatId ? `（${targetChatId}）` : ""}`,
          preview: reply.trim().slice(0, 200),
        };
      }
      if (!reply) {
        return { status: "ok", delivered: false, agentId, detail: "定时 Agent 任务已完成（无输出内容）", preview: "" };
      }

      const shareUrlMatch = /https?:\/\/[^\s)>"'\]`]+\/(?:report|s)\/[A-Za-z0-9_-]+/.exec(reply);
      const cardActionUrl = shareUrlMatch?.[0] ?? actionUrl;
      const cardActionLabel = shareUrlMatch ? "查看完整报告" : "在 Paseo 中查看";
      const spacePath = await this.resolveSpacePath(connection).catch(() => botCfg.spacePath ?? null);
      // Single-pass image hosting: extract cover image AND prepared body once, eliminating duplicate disk writes
      const prepared = await prepareOutboundImages(reply, {
        baseDir: spacePath,
        enforceLocalContainment: botCfg.toolPolicy.profile !== "personal_admin",
        mediaPublisher: this.callbackServer,
        replaceInlineWithLink: true,
        stripUnresolved: true,
      });
      const firstCover = prepared.images[0];
      const delivery = await this.deliverOutboundText(
        connection,
        entry.chatId,
        reply,
        {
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
        },
        {
          source: "schedule",
          sourceId: entry.id,
          sourceName: entry.name,
          dedupeKey: outboxDedupeBase,
          prePreparedText: prepared.text,
          prePreparedImages: prepared.images,
        },
      );
      const safePreview = (await redactOutboundText(reply, botCfg.dlp)).text.slice(0, 200);
      if (delivery.delivered) {
        return {
          status: "ok",
          delivered: true,
          agentId,
          detail: `定时任务执行完成并已送达${delivery.chatId ? `（${delivery.chatId}）` : ""}`,
          preview: safePreview,
        };
      }
      if (delivery.queued) {
        return {
          status: "ok",
          delivered: false,
          agentId,
          detail: `定时任务已完成，通道暂未就绪已写入出站队列等待自动送达（${delivery.outboxId ?? "-"}）`,
          preview: safePreview,
        };
      }
      if (!delivery.chatId) await emitMissingTargetAlert();
      return {
        status: "error",
        delivered: false,
        agentId,
        errorClass: delivery.uncertain ? "AMBIGUOUS" : (delivery.errorClass ?? null),
        detail:
          delivery.error || "AI 已生成汇报内容，但未能送达目标会话（请检查目标会话或通道状态）",
        preview: safePreview,
      };
    } catch (error) {
      const errMsg = error instanceof Error ? error.message : String(error);
      await this.alerts
        .emit({
          dedupeKey: `schedule_exec:${entry.id}`,
          severity: "warning",
          category: "schedule_failed",
          title: `定时任务执行异常 · ${entry.name}`,
          detail: errMsg,
          playbookHint: "请检查定时任务 Prompt、模型提供方与 Paseo Daemon 状态，可在控制台查看运行详情。",
          sourceBotId: connection.id,
          sourceBotName: connection.name,
          sourceChatId: entry.chatId,
        })
        .catch(() => {});
      throw error;
    }
  }

  /** Send a structured rich card (with optional cover image & jump action URL) proactively from a bot. */
  async sendBotCard(
    input: { id: string } & Omit<SendCardToolInput, "chatId"> & { chatId?: string | null },
  ): Promise<SendCardToolResult> {
    return this.studioService.sendBotCard(input);
  }

  /** Invoke an isolated Gemini (`antigravity/gemini-*`) Paseo subagent to generate images. */
  async generateBotImages(
    input: { id: string } & GenerateImageSubagentInput,
    hooks?: { onProgress?: ImageSubagentDeps["onProgress"] },
  ): Promise<GenerateImageSubagentResult> {
    return this.studioService.generateBotImages(input, hooks);
  }

  /** Send an interactive sidebar Image Studio `action_card` (`pc_slide=true`) into a bot's chat. */
  async openBotImageStudio(input: {
    id: string;
    chatId?: string | null;
    initialPrompt?: string;
    title?: string;
  }): Promise<{ delivered: boolean; chatId: string | null; messageId: string | null; studioUrl: string | null }> {
    return this.studioService.openBotImageStudio(input);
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
    const state = await this.getOrLoadState(connection.id);
    const convKey = resolveCanonicalConversationKey(connection, {
      kind: "ui",
      rawConversationKey: "playground:main",
    });
    if (input.reset) {
      await state.mutate((draft) => {
        delete draft.conversations[convKey];
      });
    }
    const openVikingApiKey = await this.readOpenVikingApiKey(connection.id).catch(() => undefined);
    const router = this.getRouter(connection);
    const prepared = await router.prepare(connection, state, convKey, `${connection.name} 试聊`, {
      background: false,
      persistConversation: true,
      ...(openVikingApiKey ? { openVikingApiKey } : {}),
    });
    const result = await this.queue.run(
      `agent:${prepared.agentId}`,
      async () => {
        const api = await this.daemon();
        const agent = api.agents.ref(prepared.agentId);
        await agent.send(input.message, { activeTurnBehavior: "queue" });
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
    const state = await this.getOrLoadState(connection.id);
    const convKey = resolveCanonicalConversationKey(connection, {
      kind: "ui",
      rawConversationKey: "playground:main",
    });
    const openVikingApiKey = await this.readOpenVikingApiKey(connection.id).catch(() => undefined);
    const router = this.getRouter(connection);
    const prepared = await router.prepare(connection, state, convKey, `${connection.name} 对话`, {
      background: false,
      persistConversation: true,
      ...(openVikingApiKey ? { openVikingApiKey } : {}),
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
  // (Delegated to cohesive ManagerOpsService)
  // ---------------------------------------------------------------------------

  listWebhooks(connectionId?: string) {
    return this.opsService.listWebhooks(connectionId);
  }

  async upsertWebhook(input: UpsertWebhookInput) {
    return this.opsService.upsertWebhook(input);
  }

  async deleteWebhook(id: string): Promise<{ deleted: boolean }> {
    return this.opsService.deleteWebhook(id);
  }

  async testWebhook(id: string, payload?: Record<string, unknown>) {
    return this.opsService.testWebhook(id, payload);
  }

  async getHealthStatus(refresh = false): Promise<HealthSnapshot> {
    return this.opsService.getHealthStatus(refresh);
  }

  async listConfigSnapshots(limit = 30): Promise<{ snapshots: SnapshotSummary[] }> {
    return this.opsService.listConfigSnapshots(limit);
  }

  async rollbackConfigSnapshot(id: string): Promise<{ rolledBack: boolean; botCount: number }> {
    return this.opsService.rollbackConfigSnapshot(id);
  }

  exportBotTemplateById(id: string): { template: Record<string, unknown> } {
    return this.opsService.exportBotTemplateById(id);
  }

  async importBotTemplateConfig(input: {
    template: Record<string, unknown>;
    name?: string;
    spacePath?: string;
  }): Promise<{ connection: Connection }> {
    return this.opsService.importBotTemplateConfig(input);
  }

  async getPaseoOverview() {
    return this.opsService.getPaseoOverview();
  }

  async controlPaseoPlugin(input: {
    action: "list" | "logs" | "init" | "reload" | "enable" | "disable" | "install";
    pluginId?: string;
    directory?: string;
    source?: string;
  }): Promise<{ ok: boolean; output: string }> {
    return this.opsService.controlPaseoPlugin(input);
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

  // ---------------------------------------------------------------------------
  // Unified Outbox Dead-Letter & Owner Alert Incident Operations
  // ---------------------------------------------------------------------------

  listOutbox(options?: { botId?: string; status?: string | OutboundStatus[]; limit?: number }): {
    items: OutboundRecord[];
  } {
    const rawStatus = options?.status;
    const status: OutboundStatus | OutboundStatus[] | undefined = Array.isArray(rawStatus)
      ? rawStatus
      : typeof rawStatus === "string" && rawStatus.trim()
        ? rawStatus.includes(",")
          ? (rawStatus
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean) as OutboundStatus[])
          : (rawStatus.trim() as OutboundStatus)
        : undefined;
    return {
      items: this.runtimeDb.listOutbound({
        ...(options?.botId ? { botId: options.botId } : {}),
        ...(status ? { status } : {}),
        limit: options?.limit ?? 30,
      }),
    };
  }

  async replayOutbox(
    id: string,
    options?: { targetChatId?: string },
  ): Promise<{ ok: boolean; record: OutboundRecord | null; detail: string }> {
    const existing = this.runtimeDb.getOutbound(id);
    const normalizedTarget =
      options?.targetChatId && existing
        ? (normalizeChannelTarget(existing.channel, options.targetChatId) ?? options.targetChatId.trim())
        : options?.targetChatId?.trim();
    const res = await this.outbox.replay(id, normalizedTarget ? { targetChatId: normalizedTarget } : undefined);
    if (res.ok && existing && normalizedTarget && normalizedTarget !== existing.chatId) {
      const note = `死信记录 ${existing.id} 已改道重发至 ${normalizedTarget}`;
      if (this.runtimeDb.countUnresolvedOutbound(existing.botId, normalizedTarget, ["dead_letter"]) === 0) {
        await this.alerts.resolveByPrefix(`outbox_dlq:${existing.botId}:${normalizedTarget}:`, note).catch(() => {});
      }
      if (this.runtimeDb.countUnresolvedOutbound(existing.botId, normalizedTarget, ["uncertain"]) === 0) {
        await this.alerts
          .resolveByPrefix(`outbox_uncertain:${existing.botId}:${normalizedTarget}:`, note)
          .catch(() => {});
      }
    }
    this.emitChange("outbox_replayed", res.record?.botId ?? null);
    return {
      ok: res.ok,
      record: res.record,
      detail: res.ok
        ? `重发成功${res.messageId ? `（msgId=${res.messageId}）` : ""}`
        : (res.error ?? "重发失败"),
    };
  }

  async forwardOutboxToOwner(id: string): Promise<{ ok: boolean; detail: string }> {
    const sink = (await this.resolvePrimaryAlertSink()) ?? (await this.listFallbackAlertSinks())[0] ?? null;
    if (!sink) {
      return { ok: false, detail: "未找到可用的主人私聊接收通道，请检查知音楼或其他 IM 机器人连接状态。" };
    }
    const sinkConn = this.registry.get(sink.botId);
    if (!sinkConn || !sinkConn.enabled || sinkConn.channel === "internal") {
      return { ok: false, detail: "主人私聊接收机器人不可用。" };
    }
    const res = await this.outbox.forward(id, async (record) => {
      const srcBotName = this.registry.get(record.botId)?.name ?? record.botId;
      const forwardText = [
        `📮 死信内容转发 · ${record.sourceName || record.source}`,
        `原目标：${srcBotName} / ${record.chatId}`,
        `失败原因：${record.lastError || record.errorClass || "未知"}`,
        "",
        record.payload.text,
      ].join("\n");
      const delivered = await this.deliverOutboundText(
        sinkConn,
        sink.chatId,
        forwardText,
        {
          kind: "notice",
          style: "action_card",
          title: `📮 死信转发 · ${record.sourceName || srcBotName}`,
          fields: [
            { label: "原机器人", value: srcBotName },
            { label: "原目标", value: record.chatId },
          ],
          footer: `Outbox ${record.id}`,
        },
        { skipOutbox: true, isAlert: true },
      );
      if (!delivered.delivered) {
        throw new Error(delivered.error || "发送至主人私聊失败");
      }
      return {
        targetBotId: sink.botId,
        targetChatId: sink.chatId,
        messageId: delivered.messageId,
        detail: `已转发至 ${sink.botName}（${sink.chatId}）`,
      };
    });
    if (res.ok) {
      if (res.record) this.transientOutboxImages.delete(res.record.dedupeKey);
      const resolved = await this.alerts
        .resolveByDeadLetterId(id, `死信记录 ${id} 已转发至主人私聊（${sink.botName}）`, { notify: false })
        .catch(() => ({ resolvedCount: 0, notifiedCount: 0 }));
      this.emitChange("outbox_forwarded", res.record?.botId ?? null);
      if (resolved.resolvedCount > 0) this.emitChange("alerts_changed", res.record?.botId ?? null);
    }
    return {
      ok: res.ok,
      detail: res.ok ? `已转发至主人私聊（${sink.botName}）` : (res.error ?? "转发失败"),
    };
  }

  discardOutbox(id: string): { ok: boolean; record: OutboundRecord | null } {
    const record = this.outbox.discard(id, "控制台手动丢弃");
    if (record) {
      this.transientOutboxImages.delete(record.dedupeKey);
      void this.alerts
        .resolveByDeadLetterId(id, `死信记录 ${id} 已在控制台手动丢弃`, { notify: false })
        .then((r) => {
          if (r.resolvedCount > 0) this.emitChange("alerts_changed", record.botId);
        })
        .catch(() => {});
      this.emitChange("outbox_discarded", record.botId);
    }
    return { ok: Boolean(record), record };
  }

  listAlerts(options?: { state?: string | AlertState[]; botId?: string; limit?: number }): {
    alerts: AlertIncidentRecord[];
  } {
    const rawState = options?.state;
    const state: AlertState | AlertState[] | undefined = Array.isArray(rawState)
      ? rawState
      : typeof rawState === "string" && rawState.trim()
        ? rawState.includes(",")
          ? (rawState
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean) as AlertState[])
          : (rawState.trim() as AlertState)
        : undefined;
    return {
      alerts: this.runtimeDb.listAlertIncidents({
        ...(state ? { state } : {}),
        ...(options?.botId ? { botId: options.botId } : {}),
        limit: options?.limit ?? 30,
      }),
    };
  }

  ackAlert(id: string): { ok: boolean; alert: AlertIncidentRecord | null } {
    const alert = this.runtimeDb.ackAlertIncident(id);
    if (alert) this.emitChange("alert_acked", alert.botId);
    return { ok: Boolean(alert), alert };
  }
}
