/**
 * Bot-to-Bot Collaboration (A2A) Router aligned with the official Linux Foundation /
 * Google `@a2a-js/sdk` `AgentCard` specification, with whitelist authorization,
 * cycle detection (A -> B -> A), hop limits, `p-timeout` protection, and SQLite WAL
 * audit persistence via `RuntimeDb` (no hand-rolled JSONL append/trim).
 */
import { randomUUID } from "node:crypto";
import { A2A_PROTOCOL_VERSION, AgentCard } from "@a2a-js/sdk";
import pTimeout from "p-timeout";
import type { A2aLogEntry, Connection } from "../shared/config.ts";
import { resolveBotConfig } from "../shared/config.ts";
import type { PeerBotCard } from "../shared/contracts.ts";
import { RuntimeDb } from "./runtime-db.ts";

export interface A2aRunContext {
  fromBot: Connection;
  prompt: string;
  trace: string[];
  traceId: string;
  signal: AbortSignal;
}

export interface A2aAskInput {
  fromBotId: string;
  toBotId: string;
  prompt: string;
  mode?: "sync" | "notify";
  trace?: string[];
  traceId?: string;
}

export interface A2aAskResult {
  ok: boolean;
  traceId: string;
  status: "ok" | "error" | "blocked";
  reply: string | null;
  error: string | null;
  durationMs: number;
}

/** Build a spec-compliant A2A 1.0 `AgentCard` via `@a2a-js/sdk` for a Paseo bot. */
export function buildStandardAgentCard(connection: Connection): AgentCard {
  const bot = resolveBotConfig(connection.bot);
  const skills = (bot.identity.skills.length ? bot.identity.skills : ["assistant"]).map((skill, idx) => ({
    id: `skill-${idx + 1}`,
    name: skill,
    description: bot.identity.role ? `${bot.identity.role} · ${skill}` : skill,
    tags: [connection.channel, skill],
  }));
  return AgentCard.fromJSON({
    name: connection.name,
    description: bot.identity.description || bot.identity.role || `Paseo Space bot (${connection.channel})`,
    version: A2A_PROTOCOL_VERSION,
    supportedInterfaces: [
      {
        url: `paseo://bots/${connection.id}/a2a`,
        protocolBinding: "JSONRPC",
        protocolVersion: A2A_PROTOCOL_VERSION,
      },
    ],
    capabilities: {
      streaming: false,
      pushNotifications: false,
    },
    defaultInputModes: ["text/plain"],
    defaultOutputModes: ["text/plain"],
    skills,
  });
}

export class A2aRouter {
  private readonly listConnections: () => Connection[];
  private readonly isReady: (id: string) => boolean;
  private readonly resolveSpacePath: (connection: Connection) => Promise<string | null>;
  private readonly runOnBot: (target: Connection, ctx: A2aRunContext) => Promise<string>;
  private readonly db: RuntimeDb;
  private readonly ownsDb: boolean;
  private readonly notifyControllers = new Set<AbortController>();
  private readonly onEvent: (botId: string, reason: string) => void;
  private readonly log: (level: "info" | "warn" | "error", message: string) => void;

  constructor(options: {
    listConnections: () => Connection[];
    isReady: (id: string) => boolean;
    resolveSpacePath: (connection: Connection) => Promise<string | null>;
    runOnBot: (target: Connection, ctx: A2aRunContext) => Promise<string>;
    db?: RuntimeDb;
    /** Legacy path option for isolated tests: stores audit table in SQLite beside that path. */
    logPath?: string;
    onEvent?: (botId: string, reason: string) => void;
    log?: (level: "info" | "warn" | "error", message: string) => void;
  }) {
    this.listConnections = options.listConnections;
    this.isReady = options.isReady;
    this.resolveSpacePath = options.resolveSpacePath;
    this.runOnBot = options.runOnBot;
    if (options.db) {
      this.db = options.db;
      this.ownsDb = false;
    } else {
      const dbPath = options.logPath ? `${options.logPath}.sqlite` : undefined;
      this.db = new RuntimeDb(dbPath);
      this.ownsDb = true;
    }
    this.onEvent = options.onEvent ?? (() => {});
    this.log = options.log ?? (() => {});
  }

  close(): void {
    for (const ctrl of this.notifyControllers) {
      ctrl.abort();
    }
    this.notifyControllers.clear();
    if (this.ownsDb) this.db.close();
  }

  /** Export the official A2A `AgentCard` (JSON-serializable via `@a2a-js/sdk`) for a bot. */
  getAgentCard(botId: string): AgentCard | null {
    const connection = this.listConnections().find((entry) => entry.id === botId);
    return connection ? buildStandardAgentCard(connection) : null;
  }

  private async toPeerCard(connection: Connection): Promise<PeerBotCard> {
    const bot = resolveBotConfig(connection.bot);
    const spacePath = await this.resolveSpacePath(connection).catch(() => null);
    const card = buildStandardAgentCard(connection);
    return {
      id: connection.id,
      name: card.name,
      channel: connection.channel,
      role: bot.identity.role,
      description: bot.identity.description,
      skills: bot.identity.skills,
      spacePath,
      enabled: connection.enabled,
      ready: this.isReady(connection.id),
      discoverable: bot.collaboration.discoverable,
      acceptsDelegation: bot.collaboration.acceptsDelegation,
    };
  }

  /** Return all peer bot cards for UI display. */
  async listAllPeers(excludeBotId?: string): Promise<PeerBotCard[]> {
    const connections = this.listConnections().filter((entry) => entry.id !== excludeBotId);
    return Promise.all(connections.map((entry) => this.toPeerCard(entry)));
  }

  /** Return only discoverable, enabled, authorized peer bots for agent tool `im_bots_list`. */
  async listDiscoverablePeers(callerBotId: string): Promise<PeerBotCard[]> {
    const peers = this.listConnections().filter((entry) => {
      if (entry.id === callerBotId || !entry.enabled) return false;
      const collab = resolveBotConfig(entry.bot).collaboration;
      if (!collab.discoverable) return false;
      if (collab.allowedCallers.length > 0 && !collab.allowedCallers.includes(callerBotId)) {
        return false;
      }
      return true;
    });
    return Promise.all(peers.map((entry) => this.toPeerCard(entry)));
  }

  /** Resolve a peer bot by exact UUID or case-insensitive name. */
  resolvePeerByIdOrName(identifier: string): Connection | undefined {
    const trimmed = identifier.trim();
    if (!trimmed) return undefined;
    const all = this.listConnections();
    const byId = all.find((entry) => entry.id === trimmed);
    if (byId) return byId;
    const lower = trimmed.toLowerCase();
    return all.find((entry) => entry.name.trim().toLowerCase() === lower);
  }

  private async appendAudit(entry: A2aLogEntry): Promise<void> {
    this.db.recordA2aLog(entry);
    this.onEvent(entry.fromBotId, "a2a_log");
  }

  async readLogs(options?: { botId?: string; limit?: number }): Promise<A2aLogEntry[]> {
    return this.db.listA2aLogs(options);
  }

  async ask(input: A2aAskInput): Promise<A2aAskResult> {
    const startedAt = Date.now();
    const traceId = input.traceId?.trim() || `a2a_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const mode = input.mode ?? "sync";
    const all = this.listConnections();
    const fromBot = all.find((entry) => entry.id === input.fromBotId);
    const toBot = all.find((entry) => entry.id === input.toBotId);

    const recordBlocked = async (reason: string): Promise<A2aAskResult> => {
      const durationMs = Date.now() - startedAt;
      const hop = Math.max(1, input.trace?.length ?? 1);
      await this.appendAudit({
        id: randomUUID(),
        traceId,
        fromBotId: fromBot?.id ?? input.fromBotId,
        fromBotName: fromBot?.name ?? input.fromBotId.slice(0, 8),
        toBotId: toBot?.id ?? input.toBotId,
        toBotName: toBot?.name ?? input.toBotId.slice(0, 8),
        mode,
        hop,
        prompt: input.prompt.slice(0, 1_000),
        reply: null,
        status: "blocked",
        error: reason,
        durationMs,
        createdAt: new Date().toISOString(),
      });
      return { ok: false, traceId, status: "blocked", reply: null, error: reason, durationMs };
    };

    if (!fromBot) return recordBlocked("发起方机器人不存在。");
    if (!toBot) return recordBlocked("目标机器人不存在。");
    if (!toBot.enabled) return recordBlocked(`目标机器人「${toBot.name}」已停用。`);
    if (fromBot.id === toBot.id) return recordBlocked("不能向自身发起 A2A 委派。");

    const fromCollab = resolveBotConfig(fromBot.bot).collaboration;
    const toCollab = resolveBotConfig(toBot.bot).collaboration;

    if (!toCollab.acceptsDelegation) {
      return recordBlocked(`目标机器人「${toBot.name}」未开启接受外部委派。`);
    }
    if (toCollab.allowedCallers.length > 0 && !toCollab.allowedCallers.includes(fromBot.id)) {
      return recordBlocked(`目标机器人「${toBot.name}」的呼叫白名单未授权「${fromBot.name}」。`);
    }

    const currentTrace = input.trace?.length ? [...input.trace] : [fromBot.id];
    if (currentTrace.includes(toBot.id)) {
      return recordBlocked(`检测到循环委派（${[...currentTrace, toBot.id].map((id) => id.slice(0, 8)).join(" -> ")}），已阻止。`);
    }

    const maxHops = Math.min(fromCollab.maxHops, toCollab.maxHops);
    if (currentTrace.length >= maxHops) {
      return recordBlocked(`已达到最大协作委派跳数上限（${maxHops} 跳），已阻止继续级联调用。`);
    }

    const nextTrace = [...currentTrace, toBot.id];
    const timeoutMs = Math.max(10, Math.min(fromCollab.timeoutSec, toCollab.timeoutSec)) * 1000;

    const executeCall = async (): Promise<{ reply: string; durationMs: number }> => {
      const controller = new AbortController();
      try {
        const reply = await pTimeout(
          this.runOnBot(toBot, {
            fromBot,
            prompt: input.prompt,
            trace: nextTrace,
            traceId,
            signal: controller.signal,
          }),
          {
            milliseconds: timeoutMs,
            message: `等待目标机器人「${toBot.name}」响应超时（${Math.round(timeoutMs / 1000)}s）。`,
          },
        );
        return { reply: reply.trim(), durationMs: Date.now() - startedAt };
      } finally {
        controller.abort();
      }
    };

    if (mode === "notify") {
      const notifyCtrl = new AbortController();
      this.notifyControllers.add(notifyCtrl);
      void pTimeout(
        this.runOnBot(toBot, {
          fromBot,
          prompt: input.prompt,
          trace: nextTrace,
          traceId,
          signal: notifyCtrl.signal,
        }),
        {
          milliseconds: timeoutMs,
          message: `等待目标机器人「${toBot.name}」响应超时（${Math.round(timeoutMs / 1000)}s）。`,
        },
      )
        .then(async (reply) => {
          await this.appendAudit({
            id: randomUUID(),
            traceId,
            fromBotId: fromBot.id,
            fromBotName: fromBot.name,
            toBotId: toBot.id,
            toBotName: toBot.name,
            mode: "notify",
            hop: currentTrace.length,
            prompt: input.prompt.slice(0, 1_000),
            reply: reply.trim().slice(0, 2_000),
            status: "ok",
            error: null,
            durationMs: Date.now() - startedAt,
            createdAt: new Date().toISOString(),
          }).catch(() => {});
        })
        .catch(async (error) => {
          if (notifyCtrl.signal.aborted) return;
          const message = error instanceof Error ? error.message : String(error);
          this.log("warn", `[a2a notify] ${fromBot.name} -> ${toBot.name} 失败：${message}`);
          await this.appendAudit({
            id: randomUUID(),
            traceId,
            fromBotId: fromBot.id,
            fromBotName: fromBot.name,
            toBotId: toBot.id,
            toBotName: toBot.name,
            mode: "notify",
            hop: currentTrace.length,
            prompt: input.prompt.slice(0, 1_000),
            reply: null,
            status: "error",
            error: message.slice(0, 1_000),
            durationMs: Date.now() - startedAt,
            createdAt: new Date().toISOString(),
          }).catch(() => {});
        })
        .finally(() => {
          notifyCtrl.abort();
          this.notifyControllers.delete(notifyCtrl);
        });

      return {
        ok: true,
        traceId,
        status: "ok",
        reply: `已异步通知「${toBot.name}」处理。`,
        error: null,
        durationMs: Date.now() - startedAt,
      };
    }

    try {
      const { reply, durationMs } = await executeCall();
      await this.appendAudit({
        id: randomUUID(),
        traceId,
        fromBotId: fromBot.id,
        fromBotName: fromBot.name,
        toBotId: toBot.id,
        toBotName: toBot.name,
        mode: "sync",
        hop: currentTrace.length,
        prompt: input.prompt.slice(0, 1_000),
        reply: reply.slice(0, 2_000),
        status: "ok",
        error: null,
        durationMs,
        createdAt: new Date().toISOString(),
      });
      return { ok: true, traceId, status: "ok", reply, error: null, durationMs };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const durationMs = Date.now() - startedAt;
      await this.appendAudit({
        id: randomUUID(),
        traceId,
        fromBotId: fromBot.id,
        fromBotName: fromBot.name,
        toBotId: toBot.id,
        toBotName: toBot.name,
        mode: "sync",
        hop: currentTrace.length,
        prompt: input.prompt.slice(0, 1_000),
        reply: null,
        status: "error",
        error: message.slice(0, 1_000),
        durationMs,
        createdAt: new Date().toISOString(),
      });
      return { ok: false, traceId, status: "error", reply: null, error: message, durationMs };
    }
  }
}
