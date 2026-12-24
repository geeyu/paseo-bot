/**
 * Operational services extracted from `Manager`:
 *   - Inbound Event-Driven Webhooks (list/upsert/delete/test/dispatch)
 *   - Health snapshot facade
 *   - Config snapshot rollback & secret-free template export/import
 *   - Paseo host overview & plugin lifecycle control
 */
import type { Connection, Policy, Target, WebhookEntry } from "../shared/config.ts";
import { resolveBotConfig } from "../shared/config.ts";
import { UserFacingError } from "../shared/errors.ts";
import type { OutboundCard } from "../shared/model.ts";
import { botTemplateSchema, type ConfigSnapshotStore, exportBotTemplate, type SnapshotSummary } from "./config-snapshots.ts";
import { redactOutboundText } from "./dlp.ts";
import type { HealthMonitor, HealthSnapshot } from "./health-monitor.ts";
import { clearMemoryCaches } from "./memory.ts";
import { fetchPaseoOverview, runPaseoPluginControl } from "./paseo-admin.ts";
import type { Registry } from "./registry.ts";
import type { RuntimeDb } from "./runtime-db.ts";
import type { Scheduler } from "./scheduler.ts";
import type { NormalizedAlertEvent, UpsertWebhookInput, WebhookManager } from "./webhooks.ts";

export interface OpsCallbackGateway {
  readonly publicBaseUrl: string | null;
  webhookUrl(hookId: string): string | null;
}

export interface ManagerOpsDeps {
  registry: Registry;
  runtimeDb: RuntimeDb;
  scheduler: Scheduler;
  webhooks: WebhookManager;
  snapshots: ConfigSnapshotStore;
  healthMonitor: HealthMonitor;
  callbackServer: OpsCallbackGateway;
  listActiveIds: () => string[];
  activate: (connection: Connection) => Promise<void>;
  deactivate: (id: string) => Promise<void>;
  clearCachesOnRollback: () => void;
  resolveSpacePath: (connection: Connection) => Promise<string | null>;
  connectInternal: (input: {
    name: string;
    target: Target | null;
    policy: Policy;
    bot: Connection["bot"];
  }) => Promise<{ id: string }>;
  runBotPrompt: (
    connection: Connection,
    options: {
      prompt: string;
      conversationKey: string;
      title: string;
      background?: boolean;
      persistConversation?: boolean;
    },
  ) => Promise<string>;
  deliverOutboundText: (
    connection: Connection,
    explicitChatId: string | null,
    rawText: string,
    card?: OutboundCard,
  ) => Promise<{ delivered: boolean; chatId: string | null; messageId?: string }>;
  emitChange: (reason: string, connectionId?: string | null) => void;
}

export class ManagerOpsService {
  private readonly deps: ManagerOpsDeps;

  constructor(deps: ManagerOpsDeps) {
    this.deps = deps;
  }

  listWebhooks(connectionId?: string) {
    return {
      publicBaseUrl: this.deps.callbackServer.publicBaseUrl,
      webhooks: this.deps.webhooks.list(connectionId),
    };
  }

  async upsertWebhook(input: UpsertWebhookInput) {
    if (!this.deps.registry.get(input.connectionId)) {
      throw new UserFacingError("目标机器人不存在。");
    }
    const res = await this.deps.webhooks.upsert(input);
    this.deps.emitChange("webhook_updated", input.connectionId);
    return {
      webhook: res.webhook,
      url: this.deps.callbackServer.webhookUrl(res.webhook.id),
      ...(res.rawToken ? { rawToken: res.rawToken } : {}),
    };
  }

  async deleteWebhook(id: string): Promise<{ deleted: boolean }> {
    const existing = this.deps.webhooks.get(id);
    const deleted = await this.deps.webhooks.remove(id);
    if (deleted) this.deps.emitChange("webhook_deleted", existing?.connectionId ?? null);
    return { deleted };
  }

  async testWebhook(id: string, payload?: Record<string, unknown>) {
    const sample = payload ?? {
      title: "演练告警：Webhook 联调测试触发",
      severity: "info",
      summary: "来自控制台的手工 Webhook 联调测试，请确认已收到事件并回复收到即可。",
      fingerprint: `test-${Date.now()}`,
    };
    return this.deps.webhooks.handleIncoming(id, JSON.stringify(sample), {}, { skipAuth: true });
  }

  async dispatchWebhook(
    entry: WebhookEntry,
    event: NormalizedAlertEvent,
  ): Promise<{ ok: boolean; summary?: string }> {
    const bot = this.deps.registry.get(entry.connectionId);
    if (!bot || !bot.enabled) {
      return { ok: false, summary: "目标机器人未启用或不存在" };
    }
    const startedAt = Date.now();
    this.deps.runtimeDb.record({
      botId: bot.id,
      kind: "webhook",
      title: `收到告警 Webhook：${entry.name}`,
      summary: event.title,
      status: "info",
    });

    const botCfg = resolveBotConfig(bot.bot);
    const rawReply = await this.deps.runBotPrompt(bot, {
      prompt: event.prompt,
      conversationKey: `webhook:${entry.id}:${event.fingerprint}`,
      title: `告警排查 · ${event.title.slice(0, 40)}`,
      background: true,
      persistConversation: false,
    });
    const safeReply = (await redactOutboundText(rawReply, botCfg.dlp)).text;
    await this.deps.deliverOutboundText(bot, entry.chatId, rawReply, {
      kind: event.severity === "critical" ? "error" : event.severity === "resolved" ? "notice" : "alert",
      title: `🚨 ${event.title}`,
      fields: [
        { label: "告警源", value: `${entry.name} (${entry.source})` },
        { label: "等级", value: event.severity },
        { label: "耗时", value: `${Math.max(1, Math.round((Date.now() - startedAt) / 1000))}s` },
      ],
      footer: "事件驱动 Webhook 自动排查（已过 DLP 脱敏）",
    });
    this.deps.runtimeDb.record({
      botId: bot.id,
      kind: "webhook",
      title: `告警自动排查完成：${entry.name}`,
      summary: safeReply.slice(0, 200),
      status: "ok",
      durationMs: Date.now() - startedAt,
    });
    this.deps.emitChange("webhook_ran", bot.id);
    return { ok: true, summary: safeReply.slice(0, 200) };
  }

  async getHealthStatus(refresh = false): Promise<HealthSnapshot> {
    if (refresh || this.deps.healthMonitor.getSnapshot().components.length === 0) {
      return this.deps.healthMonitor.checkOnce();
    }
    return this.deps.healthMonitor.getSnapshot();
  }

  async listConfigSnapshots(limit = 30): Promise<{ snapshots: SnapshotSummary[] }> {
    return { snapshots: await this.deps.snapshots.list(limit) };
  }

  async rollbackConfigSnapshot(id: string): Promise<{ rolledBack: boolean; botCount: number }> {
    const targetDoc = await this.deps.snapshots.load(id);
    await this.deps.snapshots.capture(this.deps.registry.snapshot(), `pre-rollback:${id}`).catch(() => {});
    await this.deps.registry.restore(targetDoc);

    this.deps.clearCachesOnRollback();
    clearMemoryCaches();
    const restoredIds = new Set(targetDoc.connections.map((c) => c.id));
    for (const activeId of this.deps.listActiveIds()) {
      if (!restoredIds.has(activeId)) {
        await this.deps.deactivate(activeId).catch(() => {});
      }
    }
    for (const conn of targetDoc.connections) {
      await this.deps.deactivate(conn.id).catch(() => {});
      const spacePath = await this.deps.resolveSpacePath(conn).catch(() => null);
      await this.deps.scheduler.syncManagedConsolidation(conn, Boolean(spacePath)).catch(() => {});
      if (conn.enabled) {
        void this.deps.activate(conn).catch(() => {});
      }
    }
    this.deps.emitChange("config_rollback", null);
    return { rolledBack: true, botCount: targetDoc.connections.length };
  }

  exportBotTemplateById(id: string): { template: Record<string, unknown> } {
    const conn = this.deps.registry.get(id);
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
    await this.deps.snapshots.capture(this.deps.registry.snapshot(), `import-template:${name}`).catch(() => {});
    const created = await this.deps.connectInternal({
      name,
      target,
      policy: tpl.policy,
      bot: {
        ...tpl.bot,
        ...(spacePath ? { spacePath } : {}),
      },
    });
    const connection = this.deps.registry.get(created.id);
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
  }) {
    return runPaseoPluginControl(input);
  }
}
