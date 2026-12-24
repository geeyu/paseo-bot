/**
 * ByteDance OpenViking memory backend adapter powered directly by the official
 * zero-dependency `@openviking/sdk` HTTP client.
 *
 * Maps a Paseo bot's memory namespace onto OpenViking's `viking://` virtual
 * filesystem with progressive L0 (abstract) -> L1 (overview) -> L2 (detail) loading.
 */
import { existsSync, readFileSync } from "node:fs";
import { OpenVikingClient, isOpenVikingError, normalizeURI } from "@openviking/sdk";
import matter from "gray-matter";
import type { BotMemoryConfig } from "../shared/config.ts";
import type {
  MemoryDocumentView,
  MemoryEntry,
  MemoryHit,
  MemoryOverviewEntry,
  SharedMemoryNode,
} from "../shared/contracts.ts";
import { UserFacingError } from "../shared/errors.ts";
import { atomicWrite } from "./files.ts";
import { openVikingConfigPath } from "./paths.ts";

export interface SharedOpenVikingConfig {
  enabled: boolean;
  url: string;
  apiKey?: string;
}

/** Load host-level default OpenViking configuration (`openviking.json` or env)
 * so every newly created bot inherits OpenViking automatically without manual
 * URL / API key re-entry. */
export function loadSharedOpenVikingConfig(filePath = openVikingConfigPath()): SharedOpenVikingConfig | null {
  const envUrl = process.env.PASEO_BOT_OPENVIKING_URL?.trim();
  const envKey = process.env.PASEO_BOT_OPENVIKING_API_KEY?.trim();

  let raw: Record<string, unknown> = {};
  if (existsSync(filePath)) {
    try {
      raw = JSON.parse(readFileSync(filePath, "utf8")) as Record<string, unknown>;
    } catch {
      return null;
    }
  } else if (!envUrl) {
    return null;
  }

  const enabled = raw.enabled === undefined ? Boolean(envUrl || raw.url) : Boolean(raw.enabled);
  const url = (envUrl || (typeof raw.url === "string" ? raw.url.trim() : "")).replace(/\/+$/, "");
  const apiKey = envKey || (typeof raw.apiKey === "string" ? raw.apiKey.trim() : "");
  if (!enabled || !url || !/^https?:\/\//i.test(url)) return null;
  return { enabled: true, url, ...(apiKey ? { apiKey } : {}) };
}

/** Persist host-level default OpenViking configuration (`0600`) so all bots inherit it automatically. */
export async function saveSharedOpenVikingConfig(
  input: { enabled: boolean; url: string; apiKey?: string },
  filePath = openVikingConfigPath(),
): Promise<SharedOpenVikingConfig | null> {
  const cleanedUrl = input.url.trim().replace(/\/+$/, "");
  if (input.enabled && (!cleanedUrl || !/^https?:\/\//i.test(cleanedUrl))) {
    throw new UserFacingError("OpenViking 服务地址必须以 http:// 或 https:// 开头。");
  }
  let prevApiKey = "";
  if (existsSync(filePath)) {
    try {
      const existing = JSON.parse(readFileSync(filePath, "utf8")) as Record<string, unknown>;
      if (typeof existing.apiKey === "string") prevApiKey = existing.apiKey.trim();
    } catch {
      // ignore corrupted previous file
    }
  }
  const nextApiKey = input.apiKey !== undefined && input.apiKey.trim() !== "" ? input.apiKey.trim() : prevApiKey;
  const payload = {
    enabled: Boolean(input.enabled),
    url: cleanedUrl || "http://127.0.0.1:1933",
    ...(nextApiKey ? { apiKey: nextApiKey } : {}),
  };
  await atomicWrite(filePath, payload);
  if (!payload.enabled || !/^https?:\/\//i.test(payload.url)) return null;
  return { enabled: true, url: payload.url, ...(nextApiKey ? { apiKey: nextApiKey } : {}) };
}

export interface OpenVikingRuntimeConfig {
  botId: string;
  baseUrl: string;
  apiKey?: string;
  namespace?: string;
}

function safeMatterOv(raw: string): { data: Record<string, unknown>; content: string } {
  if (!raw.trim()) return { data: {}, content: "" };
  try {
    const parsed = matter(raw, {
      engines: {
        js: () => ({}),
        javascript: () => ({}),
      },
    });
    return { data: asRecord(parsed.data) ?? {}, content: parsed.content };
  } catch {
    return { data: {}, content: raw };
  }
}

export const OPENVIKING_MEMORIES_ROOT = "viking://~/memories";
export const OPENVIKING_SHARED_GROUPS = ["preferences", "entities", "experiences", "events"] as const;
export type OpenVikingSharedGroup = (typeof OPENVIKING_SHARED_GROUPS)[number];

const SHARED_GROUP_RANK: Record<OpenVikingSharedGroup, number> = {
  preferences: 1,
  entities: 2,
  experiences: 3,
  events: 4,
};

const SHARED_GROUP_TITLES: Record<OpenVikingSharedGroup, string> = {
  preferences: "偏好与红线",
  entities: "实体与架构",
  experiences: "经验教训",
  events: "演进里程碑",
};

export function classifySharedMemorySubpath(subpath: string): OpenVikingSharedGroup | null {
  const top = subpath.split("/")[0]?.toLowerCase();
  if (top === "preferences" || top === "entities" || top === "experiences" || top === "events") {
    return top;
  }
  return null;
}

export function resolveOpenVikingNamespace(botId: string, override?: string): string {
  const trimmed = override?.trim();
  if (trimmed) {
    return normalizeURI(trimmed).replace(/\/+$/, "");
  }
  const safeId = botId.replace(/[^a-zA-Z0-9_-]/g, "");
  return `viking://~/memories/paseo-bots/${safeId || "default"}`;
}

export function openVikingConfigFromMemory(
  botId: string,
  memory: BotMemoryConfig,
  apiKey?: string,
): OpenVikingRuntimeConfig {
  return {
    botId,
    baseUrl: memory.openVikingUrl?.trim() || "http://127.0.0.1:1933",
    apiKey: apiKey?.trim() || undefined,
    namespace: memory.openVikingNamespace?.trim() || undefined,
  };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function inferTier(item: Record<string, unknown>): "L0" | "L1" | "L2" {
  const level = item.level;
  if (level === 0 || level === "L0") return "L0";
  if (level === 1 || level === "L1") return "L1";
  if (typeof item.abstract === "string" && !item.content && !item.overview) return "L0";
  if (typeof item.overview === "string" && !item.content) return "L1";
  return "L2";
}

function extractMemorySubpath(uri: string): string | null {
  try {
    const norm = normalizeURI(uri).replace(/\/+$/, "");
    const match = /^viking:\/\/(?:~|user\/[^/]+)\/memories\/(.+)$/.exec(norm);
    if (!match) return null;
    const sub = match[1];
    if (!sub || sub.includes("..") || sub.includes("\\")) return null;
    return sub;
  } catch {
    return null;
  }
}

/** Clean raw Markdown markers and truncate on a natural word/CJK boundary with an ellipsis. */
function cleanSearchSnippet(raw: string, maxLen = 200): string {
  const plain = raw
    .replace(/^\s*---\s*[\s\S]*?\s*---\s*/g, " ")
    .replace(/(?:^|\s)#{1,6}\s+/g, " ")
    .replace(/(?:^|\s)>\s+/g, " ")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
  if (plain.length <= maxLen) return plain;
  let cut = plain.slice(0, maxLen);
  // Avoid slicing through the middle of an ASCII word at the end.
  if (/[A-Za-z0-9]$/.test(cut) && /^[A-Za-z0-9]/.test(plain.slice(maxLen))) {
    const lastSpace = cut.lastIndexOf(" ");
    if (lastSpace > maxLen * 0.6) cut = cut.slice(0, lastSpace);
  }
  return `${cut.replace(/[，。、；：,.;:\s-]+$/, "")}…`;
}

function labelForSharedNode(name: string, group: SharedMemoryNode["group"]): string {
  const base = name.replace(/\.md$/i, "").trim();
  if (!base) return name;
  if (name.toLowerCase() === "owner.md") {
    return "Owner 偏好与规范";
  }
  const milestoneMatch = /^milestones-(\d{4}-\d{2})$/i.exec(base);
  if (milestoneMatch && (group === "events" || group === "other")) {
    return `${milestoneMatch[1]} 里程碑`;
  }
  if (/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(base)) {
    return base;
  }
  return base.replace(/[-_]+/g, " ").replace(/\s+/g, " ").trim() || base;
}

function compareSharedNodes(a: SharedMemoryNode, b: SharedMemoryNode): number {
  const ga = a.group === "other" ? 99 : SHARED_GROUP_RANK[a.group];
  const gb = b.group === "other" ? 99 : SHARED_GROUP_RANK[b.group];
  if (ga !== gb) return ga - gb;
  if (a.group === "preferences") {
    const aOwner = a.name.toLowerCase() === "owner.md" ? 0 : 1;
    const bOwner = b.name.toLowerCase() === "owner.md" ? 0 : 1;
    if (aOwner !== bOwner) return aOwner - bOwner;
  }
  return a.group === "events" ? b.name.localeCompare(a.name) : a.name.localeCompare(b.name);
}

/** Detect transient OpenViking connectivity / timeout / 5xx errors eligible for local Orama fallback. */
export function isOpenVikingTransientError(error: unknown): boolean {
  const candidates: unknown[] = [error];
  if (error instanceof Error && "cause" in error && error.cause !== undefined) {
    candidates.push(error.cause);
  }
  for (const item of candidates) {
    if (isOpenVikingError(item)) {
      if (item.code === "UNAVAILABLE" || item.code === "DEADLINE_EXCEEDED" || item.code === "INTERNAL") {
        return true;
      }
      if (typeof item.statusCode === "number") {
        if (item.statusCode >= 500) return true;
        if (item.statusCode >= 400 && item.statusCode < 500) return false;
      }
    }
  }
  const msg = error instanceof Error ? error.message : String(error);
  return /\[(UNAVAILABLE|DEADLINE_EXCEEDED|INTERNAL|5\d\d)\]|无法连接 OpenViking|fetch failed|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EHOSTUNREACH|ENOTFOUND|ENETUNREACH|timed out/i.test(
    msg,
  );
}

function isNotFoundOpenVikingError(error: unknown): boolean {
  if (isOpenVikingError(error)) {
    if (error.statusCode === 404 || error.code === "NOT_FOUND") return true;
  }
  const msg = error instanceof Error ? error.message : String(error);
  return /not found|404/i.test(msg);
}

function formatOpenVikingError(error: unknown, baseUrl: string): string {
  if (isOpenVikingError(error)) {
    return `OpenViking(${baseUrl}) 错误 [${error.code ?? error.statusCode ?? "API"}]: ${error.message}`;
  }
  const msg = error instanceof Error ? error.message : String(error);
  return `无法连接 OpenViking(${baseUrl})：${msg}`;
}

export class OpenVikingMemoryAdapter {
  private readonly client: OpenVikingClient;
  readonly baseUrl: string;
  readonly namespaceUri: string;

  constructor(config: OpenVikingRuntimeConfig) {
    this.baseUrl = config.baseUrl.trim() || "http://127.0.0.1:1933";
    this.namespaceUri = resolveOpenVikingNamespace(config.botId, config.namespace);
    this.client = new OpenVikingClient({
      baseUrl: this.baseUrl,
      apiKey: config.apiKey,
      timeout: 8_000,
    });
  }

  /** Probe OpenViking server health AND verify API key / user namespace permission. */
  async testConnection(): Promise<{ ok: boolean; detail: string }> {
    try {
      const healthy = await this.client.health({ signal: AbortSignal.timeout(5_000) });
      if (!healthy) {
        return { ok: false, detail: `OpenViking(${this.baseUrl}) 健康检查返回未就绪。` };
      }
      await this.client.list("viking://~/memories");
      return {
        ok: true,
        detail: `已连通 OpenViking（${this.baseUrl}），命名空间 ${this.namespaceUri}`,
      };
    } catch (error) {
      return { ok: false, detail: formatOpenVikingError(error, this.baseUrl) };
    }
  }

  /** Semantic + hierarchical search across private bot namespace and (optionally) official OpenViking shared categories. */
  async search(
    query: string,
    limit = 10,
    options?: { includeShared?: boolean; scope?: "all" | "private" | "shared" },
  ): Promise<MemoryHit[]> {
    const trimmed = query.trim();
    const cappedLimit = Math.max(1, Math.min(30, limit));
    const scope = options?.scope ?? "all";
    const queryPrivate = scope === "all" || scope === "private";
    const queryShared = scope === "shared" || (scope === "all" && Boolean(options?.includeShared));

    const mapItems = (result: Awaited<ReturnType<OpenVikingClient["find"]>>, source: "openviking" | "shared"): MemoryHit[] => {
      const rawItems = [
        ...(Array.isArray(result.memories) ? result.memories : []),
        ...(Array.isArray(result.resources) ? result.resources : []),
        ...(Array.isArray(result.skills) ? result.skills : []),
      ];
      const out: MemoryHit[] = [];
      for (let i = 0; i < rawItems.length; i++) {
        const rec = asRecord(rawItems[i]);
        if (!rec) continue;
        const uri = typeof rec.uri === "string" ? rec.uri : `${source === "shared" ? OPENVIKING_MEMORIES_ROOT : this.namespaceUri}/item-${i + 1}`;
        // Skip OpenViking internal synthetic directory index files (`.overview` / `.abstract`)
        // so semantic search surfaces real memory documents instead of raw directory listings.
        if (/\/\.(?:overview|abstract)(?:\.md)?$/i.test(uri)) continue;
        // Strict isolation: shared search only admits OpenViking's 4 official shared categories
        // (`preferences/`, `entities/`, `experiences/`, `events/`) and never leaks other bots' private namespaces.
        if (source === "shared") {
          const sub = extractMemorySubpath(uri);
          if (!sub || !classifySharedMemorySubpath(sub)) continue;
        }
        const snippetRaw =
          (typeof rec.abstract === "string" && rec.abstract) ||
          (typeof rec.overview === "string" && rec.overview) ||
          (typeof rec.content === "string" && rec.content) ||
          (typeof rec.snippet === "string" && rec.snippet) ||
          (typeof rec.text === "string" && rec.text) ||
          "";
        const snippet = cleanSearchSnippet(snippetRaw, 200);
        if (!snippet) continue;
        const score = typeof rec.score === "number" && Number.isFinite(rec.score)
          ? Number(rec.score.toFixed(3))
          : Number((1 / (i + 1)).toFixed(3));
        const file = uri.replace(/^viking:\/\//, "");
        const sub = extractMemorySubpath(uri);
        const sharedGroup = sub ? classifySharedMemorySubpath(sub) : null;
        const filename = file.split("/").pop() || "memory.md";
        const title =
          source === "shared" && sharedGroup
            ? labelForSharedNode(filename, sharedGroup)
            : filename.replace(/\.md$/i, "") || "memory";
        out.push({
          source,
          file,
          title,
          snippet,
          score,
          tier: inferTier(rec),
          uri,
        });
      }
      return out;
    };

    try {
      const [privateRes, sharedRes] = await Promise.all([
        queryPrivate
          ? this.client
              .find(trimmed || "*", {
                targetUri: this.namespaceUri,
                limit: cappedLimit,
              })
              .catch((err) => (isNotFoundOpenVikingError(err) ? null : Promise.reject(err)))
          : Promise.resolve(null),
        queryShared
          ? this.client
              .find(trimmed || "*", {
                targetUri: OPENVIKING_MEMORIES_ROOT,
                limit: Math.min(30, cappedLimit + 8),
              })
              .catch((err) => (queryPrivate || isNotFoundOpenVikingError(err) ? null : Promise.reject(err)))
          : Promise.resolve(null),
      ]);

      const seenUris = new Set<string>();
      const merged: MemoryHit[] = [];
      for (const hit of [
        ...(privateRes ? mapItems(privateRes, "openviking") : []),
        ...(sharedRes ? mapItems(sharedRes, "shared") : []),
      ]) {
        const dedupKey = hit.uri || `${hit.source}:${hit.file}:${hit.snippet.slice(0, 40)}`;
        if (seenUris.has(dedupKey)) continue;
        seenUris.add(dedupKey);
        merged.push(hit);
      }

      return merged
        .sort((a, b) => b.score - a.score)
        .slice(0, cappedLimit);
    } catch (error) {
      throw new UserFacingError(formatOpenVikingError(error, this.baseUrl), { cause: error });
    }
  }

  /** List structured curated entries stored inside this bot's private OpenViking namespace. */
  async listPrivateEntries(limit = 40): Promise<MemoryOverviewEntry[]> {
    let items: unknown;
    try {
      items = await this.client.list(this.namespaceUri);
    } catch (error) {
      if (isNotFoundOpenVikingError(error)) return [];
      throw error;
    }
    if (!Array.isArray(items)) return [];
    const files = items
      .map((item) => asRecord(item))
      .filter((rec): rec is Record<string, unknown> => Boolean(rec && !rec.isDir && typeof rec.uri === "string" && String(rec.name ?? "").endsWith(".md")))
      .sort((a, b) => String(b.modTime ?? "").localeCompare(String(a.modTime ?? "")))
      .slice(0, limit);

    const resolved = await Promise.all(
      files.map(async (file): Promise<MemoryOverviewEntry | null> => {
        const uri = String(file.uri);
        const name = String(file.name ?? uri.split("/").pop() ?? "memory.md");
        const raw = await this.client.read(uri).catch(() => "");
        if (!raw.trim()) return null;
        const parsed = safeMatterOv(raw);
        const data = parsed.data;
        const fallbackId = name.replace(/\.md$/i, "");
        const id = typeof data.id === "string" && data.id.trim() ? data.id.trim() : fallbackId;
        const category = typeof data.category === "string" && data.category.trim() ? data.category.trim() : "fact";
        const modDate = typeof file.modTime === "string" ? file.modTime.slice(0, 10) : "";
        const date = typeof data.date === "string" && data.date.trim() ? data.date.trim() : modDate || "—";
        const text = parsed.content.replace(/\s+/g, " ").trim();
        if (!text) return null;
        return { id, category, date, text, uri, source: "openviking" };
      }),
    );

    return resolved.filter((item): item is MemoryOverviewEntry => Boolean(item));
  }

  /** List shared knowledge documents across OpenViking's official native categories (`preferences/`, `entities/`, `experiences/`, `events/`). */
  async listSharedNodes(): Promise<SharedMemoryNode[]> {
    const groupResults = await Promise.all(
      OPENVIKING_SHARED_GROUPS.map(async (group): Promise<SharedMemoryNode[]> => {
        let items: unknown;
        try {
          items = await this.client.list(`${OPENVIKING_MEMORIES_ROOT}/${group}`);
        } catch (error) {
          if (isNotFoundOpenVikingError(error)) return [];
          return [];
        }
        if (!Array.isArray(items)) return [];
        const out: SharedMemoryNode[] = [];
        for (const rawItem of items) {
          const rec = asRecord(rawItem);
          if (!rec || rec.isDir || typeof rec.uri !== "string" || typeof rec.name !== "string") continue;
          if (!rec.name.endsWith(".md") || rec.name.startsWith(".")) continue;
          out.push({
            uri: rec.uri,
            name: rec.name,
            label: labelForSharedNode(rec.name, group),
            group,
            size: typeof rec.size === "number" && Number.isFinite(rec.size) ? Math.max(0, Math.round(rec.size)) : 0,
            modTime: typeof rec.modTime === "string" ? rec.modTime : null,
            readonly: true,
          });
        }
        out.sort(compareSharedNodes);
        return out;
      }),
    );

    return groupResults.flat().sort(compareSharedNodes);
  }

  /** Read a single OpenViking document (L1 overview + L2 full content) with strict namespace boundary check. */
  async readDocument(uri: string, options?: { allowShared?: boolean }): Promise<MemoryDocumentView> {
    const sub = extractMemorySubpath(uri);
    const privSub = extractMemorySubpath(this.namespaceUri);
    const sharedGroup = sub ? classifySharedMemorySubpath(sub) : null;
    const inPrivate = Boolean(sub && privSub && (sub === privSub || sub.startsWith(`${privSub}/`)));
    const inShared = Boolean(options?.allowShared !== false && sharedGroup);
    if (!inPrivate && !inShared) {
      throw new UserFacingError("无权读取该记忆节点：仅支持访问本机器人私域与共享知识库。");
    }

    const norm = normalizeURI(uri);
    try {
      const [content, rawOverview] = await Promise.all([
        this.client.read(norm),
        this.client.overview(norm).catch(() => ""),
      ]);
      const cleanedOverview =
        rawOverview.trim() && !/\[Directory (?:abstract|overview) is not ready\]/i.test(rawOverview)
          ? rawOverview.trim()
          : null;
      const filename = norm.split("/").pop() || "memory";
      const title =
        inShared && sharedGroup
          ? labelForSharedNode(filename, sharedGroup)
          : filename.replace(/\.md$/i, "");
      const bodyOnly = content.trim() ? safeMatterOv(content).content.trim() : "";
      return {
        uri: norm,
        title,
        readonly: inShared && !inPrivate,
        overview: cleanedOverview,
        content: bodyOnly || content.trim(),
      };
    } catch (error) {
      throw new UserFacingError(formatOpenVikingError(error, this.baseUrl));
    }
  }

  /** Sync a curated memory entry into OpenViking `viking://` namespace. */
  async writeEntry(entry: MemoryEntry): Promise<void> {
    const entryUri = `${this.namespaceUri}/${entry.id}.md`;
    const body = [
      `---`,
      `id: ${entry.id}`,
      `category: ${entry.category}`,
      `date: ${entry.date}`,
      `---`,
      "",
      entry.text,
      "",
    ].join("\n");
    try {
      await this.client.write(entryUri, body, { wait: false });
    } catch (error) {
      throw new UserFacingError(formatOpenVikingError(error, this.baseUrl));
    }
  }

  /** Remove a curated entry from OpenViking `viking://` namespace. Returns true when deleted, false on 404. */
  async removeEntry(entryId: string): Promise<boolean> {
    const safeId = entryId.trim().replace(/[^a-zA-Z0-9_-]/g, "");
    if (!safeId) return false;
    const entryUri = `${this.namespaceUri}/${safeId}.md`;
    try {
      await this.client.remove(entryUri, { recursive: false, wait: false });
      return true;
    } catch (error) {
      // Ignore 404 when entry only existed in local MEMORY.md before switching.
      if (isOpenVikingError(error) && error.statusCode === 404) return false;
      throw new UserFacingError(formatOpenVikingError(error, this.baseUrl));
    }
  }

  /** Load progressive L0 abstract + L1 overview from OpenViking (private + official shared category directories). */
  async loadLayeredSummary(budgetChars: number, options?: { includeShared?: boolean }): Promise<string | null> {
    if (budgetChars <= 100) return null;
    const isReadyText = (text: string) =>
      Boolean(text.trim()) && !/\[Directory (?:abstract|overview) is not ready\]/i.test(text);
    const loadOne = async (uri: string, headingPrefix: string, overviewAlso = true): Promise<string[]> => {
      const [abstractText, overviewText] = await Promise.all([
        this.client.abstract(uri).catch(() => ""),
        overviewAlso ? this.client.overview(uri).catch(() => "") : Promise.resolve(""),
      ]);
      const out: string[] = [];
      if (isReadyText(abstractText)) out.push(`### ${headingPrefix}L0 摘要\n${abstractText.trim()}`);
      if (isReadyText(overviewText)) out.push(`### ${headingPrefix}L1 概览\n${overviewText.trim()}`);
      return out;
    };
    try {
      const includeShared = Boolean(options?.includeShared);
      const [privParts, sharedGroups] = await Promise.all([
        loadOne(this.namespaceUri, "本空间 ", true),
        includeShared
          ? Promise.all(
              OPENVIKING_SHARED_GROUPS.map((group) =>
                loadOne(`${OPENVIKING_MEMORIES_ROOT}/${group}`, `共享 · ${SHARED_GROUP_TITLES[group]} `, false),
              ),
            )
          : Promise.resolve([]),
      ]);
      const parts = [...privParts, ...sharedGroups.flat()];
      if (!parts.length) return null;
      const joined = parts.join("\n\n");
      return joined.length <= budgetChars
        ? joined
        : `${joined.slice(0, Math.max(0, budgetChars - 16)).trimEnd()}\n…（已按预算截断）`;
    } catch {
      return null;
    }
  }

  /** Commit a distillation batch via OpenViking session extraction pipeline. */
  async commitNotesToSession(notes: string[]): Promise<boolean> {
    const cleaned = notes.map((n) => n.trim()).filter(Boolean);
    if (!cleaned.length) return false;
    try {
      const created = await this.client.createSession();
      const sessionId =
        (typeof created.session_id === "string" && created.session_id) ||
        (typeof created.id === "string" && created.id);
      if (!sessionId) return false;
      await this.client.batchAddMessages(
        sessionId,
        cleaned.map((text) => ({ role: "user", content: text })),
      );
      await this.client.commitSession(sessionId);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Search mounted read-only static knowledge namespaces (e.g. `viking://resources/knowledge/team-docs/`).
   * Strictly enforces namespace prefix containment so group bots can consult static SOP corpora
   * while remaining completely isolated from personal memories (`viking://~/memories/`).
   */
  async searchKnowledge(
    namespaces: readonly string[],
    query: string,
    limit = 6,
  ): Promise<Array<{ uri: string; score: number; snippet: string }>> {
    const roots = namespaces
      .map((ns) => normalizeURI(ns.trim()).replace(/\/+$/, ""))
      .filter((ns) => ns.startsWith("viking://resources/"));
    if (!roots.length || !query.trim()) return [];

    const collected: Array<{ uri: string; score: number; snippet: string }> = [];
    for (const root of roots) {
      try {
        const res = await this.client.find(query.trim(), { targetUri: root, limit });
        const buckets = [
          ...(res.resources ?? []),
          ...(res.memories ?? []),
          ...(res.skills ?? []),
        ] as Array<{ uri?: string; abstract?: string; overview?: string; score?: number }>;
        for (const hit of buckets) {
          const uri = typeof hit.uri === "string" ? normalizeURI(hit.uri) : "";
          if (!uri || !isUriInsideNamespaces(uri, roots)) continue;
          const snippet = (hit.abstract || hit.overview || "").trim();
          collected.push({
            uri,
            score: typeof hit.score === "number" ? hit.score : 0,
            snippet: snippet || uri,
          });
        }
      } catch {
        // Ignore single namespace errors to preserve partial hits
      }
    }
    collected.sort((a, b) => b.score - a.score);
    const dedup = new Map<string, { uri: string; score: number; snippet: string }>();
    for (const item of collected) {
      if (!dedup.has(item.uri)) dedup.set(item.uri, item);
      if (dedup.size >= limit) break;
    }
    return [...dedup.values()];
  }

  /** Read a single L2 document from mounted static knowledge namespaces with strict prefix enforcement. */
  async readKnowledgeDocument(namespaces: readonly string[], rawUri: string): Promise<string> {
    const roots = namespaces
      .map((ns) => normalizeURI(ns.trim()).replace(/\/+$/, ""))
      .filter((ns) => ns.startsWith("viking://resources/"));
    if (!roots.length) {
      throw new UserFacingError("当前机器人未挂载任何静态知识库命名空间。");
    }
    if (rawUri.includes("..")) {
      throw new UserFacingError("非法知识库 URI（禁止路径穿越）。");
    }
    const uri = normalizeURI(rawUri.trim());
    if (!isUriInsideNamespaces(uri, roots)) {
      throw new UserFacingError(`无权读取该知识库路径：${uri}（超出已挂载知识库命名空间）。`);
    }
    try {
      const content = await this.client.read(uri);
      return content.trim();
    } catch (error) {
      throw new UserFacingError(formatOpenVikingError(error, this.baseUrl));
    }
  }
}

export function isUriInsideNamespaces(uri: string, normalizedRoots: readonly string[]): boolean {
  if (!uri || /[\\?#\0]/.test(uri)) return false;
  let decoded = uri;
  try {
    decoded = decodeURIComponent(uri);
  } catch {
    return false;
  }
  if (decoded.includes("..") || /[\\?#\0]/.test(decoded)) return false;
  const clean = normalizeURI(decoded).replace(/\/+$/, "");
  if (clean.includes("..")) return false;
  return normalizedRoots.some((root) => clean === root || clean.startsWith(`${root}/`));
}
