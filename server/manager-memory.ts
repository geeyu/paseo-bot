/**
 * Unified Memory & Global OpenViking service extracted from `Manager`.
 *
 * Also migrates the global OpenViking API key out of plaintext `openviking.json`
 * into `SecretStore` (`_global.openviking.json`, `0o600`), while seamlessly reading
 * legacy inline `openviking.json` keys on first startup.
 */
import type { Connection } from "../shared/config.ts";
import { resolveBotConfig } from "../shared/config.ts";
import type {
  MemoryCategory,
  MemoryDocumentView,
  MemoryEntry,
  MemoryHit,
  MemoryOverviewEntry,
  MemoryOverviewSnapshot,
  OpenVikingGlobalState,
  SharedMemoryNode,
} from "../shared/contracts.ts";
import { UserFacingError } from "../shared/errors.ts";
import { atomicWrite } from "./files.ts";
import {
  appendDailyLog,
  ensureSpaceScaffold,
  forgetMemoryEntry,
  readSpaceSnapshot,
  saveMemoryEntry,
  searchSpaceMemory,
  testMemoryBackend as probeMemoryBackend,
} from "./memory.ts";
import {
  loadSharedOpenVikingConfig,
  OpenVikingMemoryAdapter,
  openVikingConfigFromMemory,
  resolveOpenVikingNamespace,
  type SharedOpenVikingConfig,
} from "./memory-openviking.ts";
import { openVikingConfigPath } from "./paths.ts";
import type { Registry } from "./registry.ts";
import type { RuntimeDb } from "./runtime-db.ts";
import type { SecretStore } from "./secret-store.ts";

const GLOBAL_OV_SECRET_SCOPE = "openviking";

export interface ManagerMemoryDeps {
  home: string;
  registry: Registry;
  secrets: SecretStore;
  runtimeDb: RuntimeDb;
  openVikingKeyCache: Map<string, string>;
  requireSpacePath: (id: string) => Promise<{ connection: Connection; spacePath: string }>;
  resolveSpacePath: (connection: Connection) => Promise<string | null>;
  refreshMemoryCount: (connectionId: string, spacePath: string | null) => Promise<number>;
  setMemoryCount: (connectionId: string, count: number) => void;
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
  emitChange: (reason: string, connectionId?: string | null) => void;
}

export class ManagerMemoryService {
  private readonly deps: ManagerMemoryDeps;
  private sharedOpenVikingCache: SharedOpenVikingConfig | null | undefined;
  private globalSecretKeyCache: string | undefined;

  constructor(deps: ManagerMemoryDeps) {
    this.deps = deps;
  }

  clearCaches(): void {
    this.sharedOpenVikingCache = undefined;
    this.globalSecretKeyCache = undefined;
  }

  /** Hydrate global OpenViking secret from SecretStore (migrating legacy inline key if found). */
  async hydrateSharedOpenViking(): Promise<SharedOpenVikingConfig | null> {
    const filePath = openVikingConfigPath(this.deps.home);
    const fileCfg = loadSharedOpenVikingConfig(filePath);
    const stored = await this.deps.secrets.readGlobal(GLOBAL_OV_SECRET_SCOPE).catch(() => undefined);
    const envKey = process.env.PASEO_BOT_OPENVIKING_API_KEY?.trim();
    let apiKey = envKey || stored?.apiKey?.trim() || fileCfg?.apiKey?.trim() || "";

    // Transparent one-time migration: if openviking.json still holds an inline plaintext apiKey
    // and SecretStore does not yet store it, migrate to SecretStore and scrub openviking.json.
    if (!envKey && fileCfg?.apiKey && !stored?.apiKey) {
      await this.deps.secrets.writeGlobal(GLOBAL_OV_SECRET_SCOPE, { apiKey: fileCfg.apiKey }).catch(() => {});
      await atomicWrite(filePath, { enabled: fileCfg.enabled, url: fileCfg.url }).catch(() => {});
      apiKey = fileCfg.apiKey;
    }

    this.globalSecretKeyCache = apiKey || undefined;
    if (!fileCfg) {
      this.sharedOpenVikingCache = null;
      return null;
    }
    this.sharedOpenVikingCache = {
      enabled: fileCfg.enabled,
      url: fileCfg.url,
      ...(apiKey ? { apiKey } : {}),
    };
    return this.sharedOpenVikingCache;
  }

  resolveSharedOpenViking(): SharedOpenVikingConfig | null {
    if (this.sharedOpenVikingCache === undefined) {
      const fileCfg = loadSharedOpenVikingConfig(openVikingConfigPath(this.deps.home));
      if (!fileCfg) {
        this.sharedOpenVikingCache = null;
      } else {
        const key = this.globalSecretKeyCache || fileCfg.apiKey;
        this.sharedOpenVikingCache = {
          enabled: fileCfg.enabled,
          url: fileCfg.url,
          ...(key ? { apiKey: key } : {}),
        };
      }
    }
    return this.sharedOpenVikingCache;
  }

  getCachedOpenVikingApiKey(id: string): string | undefined {
    const cached = this.deps.openVikingKeyCache.get(id);
    return (cached && cached.trim()) || this.resolveSharedOpenViking()?.apiKey;
  }

  async readOpenVikingApiKey(id: string): Promise<string | undefined> {
    const cached = this.deps.openVikingKeyCache.get(id);
    if (cached !== undefined) return cached || this.resolveSharedOpenViking()?.apiKey;
    const secrets = await this.deps.secrets.read(id).catch(() => undefined);
    const key = secrets?.openVikingApiKey?.trim() ?? "";
    this.deps.openVikingKeyCache.set(id, key);
    if (key) return key;
    const shared = this.sharedOpenVikingCache === undefined ? await this.hydrateSharedOpenViking() : this.sharedOpenVikingCache;
    return shared?.apiKey;
  }

  async searchMemory(
    id: string,
    query: string,
    options?: { includeShared?: boolean; scope?: "all" | "private" | "shared"; limit?: number },
  ): Promise<{ hits: MemoryHit[] }> {
    const { connection, spacePath } = await this.deps.requireSpacePath(id);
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
    const { connection, spacePath } = await this.deps.requireSpacePath(id);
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
    await this.deps.refreshMemoryCount(connection.id, spacePath);
    this.deps.runtimeDb.record({
      botId: connection.id,
      kind: "memory",
      title: `新增长期记忆（${entry.category}）`,
      summary: entry.text,
      status: "ok",
    });
    this.deps.emitChange("memory_saved", connection.id);
    return { entry };
  }

  async forgetMemory(id: string, entryId: string): Promise<{ removed: boolean }> {
    const { connection, spacePath } = await this.deps.requireSpacePath(id);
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
      await this.deps.refreshMemoryCount(connection.id, spacePath);
      this.deps.emitChange("memory_deleted", connection.id);
    }
    return { removed };
  }

  async testMemoryBackend(input: {
    id: string;
    url?: string;
    apiKey?: string;
    saveKey?: boolean;
  }): Promise<{ ok: boolean; backend: "local" | "openviking"; detail: string }> {
    const connection = this.deps.registry.get(input.id);
    if (!connection) throw new UserFacingError("机器人不存在。");
    const botCfg = resolveBotConfig(connection.bot);
    const memoryCfg = input.url?.trim()
      ? { ...botCfg.memory, backend: "openviking" as const, openVikingUrl: input.url.trim() }
      : botCfg.memory;
    let apiKey = input.apiKey?.trim();
    if (input.saveKey && apiKey !== undefined) {
      await this.deps.secrets.merge(connection.id, { openVikingApiKey: apiKey });
      this.deps.openVikingKeyCache.set(connection.id, apiKey);
    }
    if (!apiKey) {
      apiKey = await this.readOpenVikingApiKey(connection.id);
    }
    return probeMemoryBackend(connection.id, memoryCfg, apiKey);
  }

  async getMemoryOverview(id: string): Promise<MemoryOverviewSnapshot> {
    const connection = this.deps.registry.get(id);
    if (!connection) throw new UserFacingError("机器人不存在。");
    const botCfg = resolveBotConfig(connection.bot);
    const spacePath = await this.deps.resolveSpacePath(connection);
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

    this.deps.setMemoryCount(connection.id, mergedPrivate.length);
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
    const connection = this.deps.registry.get(id);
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
    const shared = await this.hydrateSharedOpenViking();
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
    const prev = await this.hydrateSharedOpenViking();
    const prevUrl = prev?.url ?? "http://127.0.0.1:1933";
    const cleanedUrl = input.url.trim().replace(/\/+$/, "");
    if (input.enabled && (!cleanedUrl || !/^https?:\/\//i.test(cleanedUrl))) {
      throw new UserFacingError("OpenViking 服务地址必须以 http:// 或 https:// 开头。");
    }

    const nextApiKey =
      input.apiKey !== undefined && input.apiKey.trim() !== ""
        ? input.apiKey.trim()
        : (prev?.apiKey ?? "");

    // Store non-secret config in openviking.json and secret API key in SecretStore (`0o600`).
    const filePath = openVikingConfigPath(this.deps.home);
    await atomicWrite(filePath, {
      enabled: Boolean(input.enabled),
      url: cleanedUrl || "http://127.0.0.1:1933",
    });
    if (nextApiKey) {
      await this.deps.secrets.writeGlobal(GLOBAL_OV_SECRET_SCOPE, { apiKey: nextApiKey });
    } else {
      await this.deps.secrets.deleteGlobal(GLOBAL_OV_SECRET_SCOPE).catch(() => {});
    }

    this.globalSecretKeyCache = nextApiKey || undefined;
    const saved: SharedOpenVikingConfig | null =
      input.enabled && cleanedUrl && /^https?:\/\//i.test(cleanedUrl)
        ? { enabled: true, url: cleanedUrl, ...(nextApiKey ? { apiKey: nextApiKey } : {}) }
        : null;
    this.sharedOpenVikingCache = saved;

    let syncedBots = 0;
    if (saved?.enabled && saved.url && input.syncExistingBots !== false) {
      for (const conn of this.deps.registry.list()) {
        const botCfg = resolveBotConfig(conn.bot);
        const shouldSync =
          botCfg.memory.backend === "openviking" &&
          (!botCfg.memory.openVikingUrl ||
            botCfg.memory.openVikingUrl === prevUrl ||
            botCfg.memory.openVikingUrl === "http://127.0.0.1:1933");
        if (shouldSync && botCfg.memory.openVikingUrl !== saved.url) {
          await this.deps.registry.mutate(conn.id, (current) => ({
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

    this.deps.emitChange("openviking_global_saved");
    const status = await this.getGlobalOpenViking();
    return { ...status, syncedBots };
  }

  async consolidateMemory(id: string): Promise<{ ok: boolean; summary: string }> {
    const { connection, spacePath } = await this.deps.requireSpacePath(id);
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
      await appendDailyLog(
        spacePath,
        "记忆整理检查完成（未配置模型去向，已跳过 AI 提炼）。",
        "consolidate",
        botCfg.memory.timezone,
      );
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

    const reply = await this.deps.runBotPrompt(connection, {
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
    await this.deps.refreshMemoryCount(connection.id, spacePath);
    if (botCfg.memory.backend === "openviking" && snapshot.dailyLogs.length) {
      const apiKey = await this.readOpenVikingApiKey(connection.id);
      const ov = new OpenVikingMemoryAdapter(openVikingConfigFromMemory(connection.id, botCfg.memory, apiKey));
      await ov.commitNotesToSession(snapshot.dailyLogs.slice(0, 3).map((d) => `[${d.date}] ${d.preview}`)).catch(() => {});
    }
    await searchSpaceMemory(spacePath, { query: "", includeShared: false, limit: 1 }).catch(() => {});
    this.deps.emitChange("memory_consolidated", connection.id);
    return { ok: true, summary: reply || "记忆整理完成。" };
  }
}
