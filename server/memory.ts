/**
 * Pluggable Space Memory Vault powered by:
 *   1. Local SSOT (`local` default): Markdown files (`IDENTITY.md`, `SOUL.md`, `MEMORY.md`,
 *      `HEARTBEAT.md`, `memory/YYYY-MM-DD.md`) parsed via `gray-matter` + `marked.lexer()` AST
 *      and indexed in-memory with `@orama/orama` (pure TypeScript BM25 with CJK tokenization).
 *      Follows OpenViking's progressive L0 (index/abstract) -> L1 (overview) -> L2 (detail)
 *      disclosure when assembling session system prompts.
 *   2. Optional ByteDance OpenViking backend (`openviking`): delegates search, L0/L1 summaries,
 *      and session distillation to official `@openviking/sdk` while keeping local `MEMORY.md`
 *      synced as a zero-data-loss fallback SSOT.
 *
 * Read-only shared memory is unified in OpenViking (`preferences/`, `entities/`,
 * `experiences/`, `events/`), with local `~/.agents/memory/OWNER.md` used only
 * during offline `local` Orama downgrade (and NEVER modified by this module).
 */
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { create as createOrama, insertMultiple, search as searchOrama, type AnyOrama } from "@orama/orama";
import matter from "gray-matter";
import { LRUCache } from "lru-cache";
import { marked, type Tokens } from "marked";
import type { BotConfig, BotMemoryConfig, BotToolPolicyConfig } from "../shared/config.ts";
import { emptyBotConfig, resolveBotConfig } from "../shared/config.ts";
import type { MemoryCategory, MemoryEntry, MemoryHit, SpaceFileName, SpaceFilesSnapshot } from "../shared/contracts.ts";
import { UserFacingError } from "../shared/errors.ts";
import { WriteChain } from "./files.ts";
import {
  isOpenVikingTransientError,
  loadSharedOpenVikingConfig,
  OpenVikingMemoryAdapter,
  openVikingConfigFromMemory,
} from "./memory-openviking.ts";
import { openVikingConfigPath, sharedMemoryRoot } from "./paths.ts";
import { readSpaceCapabilitiesSync, renderToolsMarkdown } from "./space-config.ts";
import { resolveEffectiveToolCatalog, resolveEffectiveToolPolicy } from "./tool-policy.ts";

/** Safe gray-matter parser: disables JS/eval frontmatter engines and never throws on malformed YAML. */
export function safeMatter(raw: string): { data: Record<string, unknown>; content: string } {
  if (!raw.trim()) return { data: {}, content: "" };
  try {
    const parsed = matter(raw, {
      engines: {
        js: () => ({}),
        javascript: () => ({}),
      },
    });
    const data =
      parsed.data && typeof parsed.data === "object" && !Array.isArray(parsed.data)
        ? (parsed.data as Record<string, unknown>)
        : {};
    return { data, content: parsed.content };
  } catch {
    return { data: {}, content: raw };
  }
}

export const SPACE_FILES: readonly SpaceFileName[] = [
  "IDENTITY.md",
  "SOUL.md",
  "MEMORY.md",
  "HEARTBEAT.md",
  "TOOLS.md",
];

const ENTRY_CONTENT_PATTERN = /^\[(mem_[a-z0-9]+)\s*\|\s*([^|\]]+)\s*\|\s*(\d{4}-\d{2}-\d{2})\]\s+(.+)$/i;
const ENTRY_LINE_PATTERN = /^-\s+\[(mem_[a-z0-9]+)\s*\|\s*([^|\]]+)\s*\|\s*(\d{4}-\d{2}-\d{2})\]\s+(.+)$/i;
const DAILY_FILE_PATTERN = /^\d{4}-\d{2}-\d{2}\.md$/;
const CJK_RUN_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]+/gu;
const LATIN_RUN_RE = /[a-z0-9_]+/gi;

const spaceWriteChains = new Map<string, WriteChain>();

function chainFor(spaceRoot: string): WriteChain {
  const key = resolve(spaceRoot);
  let chain = spaceWriteChains.get(key);
  if (!chain) {
    chain = new WriteChain();
    spaceWriteChains.set(key, chain);
  }
  return chain;
}

export function formatDateStamp(date: Date = new Date(), timeZone = "Asia/Shanghai"): string {
  try {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).formatToParts(date);
    const y = parts.find((p) => p.type === "year")?.value ?? "2026";
    const m = parts.find((p) => p.type === "month")?.value ?? "01";
    const d = parts.find((p) => p.type === "day")?.value ?? "01";
    return `${y}-${m}-${d}`;
  } catch {
    return date.toISOString().slice(0, 10);
  }
}

export function formatTimeStamp(date: Date = new Date(), timeZone = "Asia/Shanghai"): string {
  try {
    return new Intl.DateTimeFormat("zh-CN", {
      timeZone,
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).format(date);
  } catch {
    return date.toISOString().slice(11, 16);
  }
}

export interface SpaceScaffoldSeed {
  name: string;
  role?: string;
  description?: string;
  skills?: string[];
  greeting?: string;
  botConfig?: BotConfig | null;
  toolPolicy?: BotToolPolicyConfig | null;
}

function defaultIdentityMd(seed: SpaceScaffoldSeed): string {
  const role = seed.role?.trim() || "个人 AI 助手";
  const description = seed.description?.trim() || "负责处理日常事务、信息整理与协作委派。";
  const skills = seed.skills?.length ? seed.skills.join("、") : "记忆管理、信息检索、任务跟进";
  const greeting = seed.greeting?.trim() || `你好，我是 ${seed.name}，有什么我可以帮你处理？`;
  return [
    `# ${seed.name}`,
    "",
    `- **角色定位**：${role}`,
    `- **职责描述**：${description}`,
    `- **擅长能力**：${skills}`,
    `- **问候语**：${greeting}`,
    "",
  ].join("\n");
}

function defaultSoulMd(seed: SpaceScaffoldSeed): string {
  const effectiveBot = seed.botConfig
    ? resolveBotConfig(seed.botConfig)
    : seed.toolPolicy
      ? resolveBotConfig({ ...emptyBotConfig(), toolPolicy: seed.toolPolicy })
      : null;
  const policy = effectiveBot ? resolveEffectiveToolPolicy(effectiveBot) : null;
  const isToolPermitted = (name: string): boolean => {
    if (!policy) return true;
    if (policy.deniedTools.includes(name)) return false;
    if (policy.allowedTools.length > 0 && !policy.allowedTools.includes(name)) return false;
    return true;
  };
  const allowMemorySave = (policy ? policy.allowMemory : true) && isToolPermitted("im_memory_save");
  const allowA2a =
    (policy ? policy.allowA2a : true) &&
    isToolPermitted("im_bots_list") &&
    isToolPermitted("im_bot_ask");

  const lines: string[] = [
    `# ${seed.name} · 灵魂与准则`,
    "",
    "## 沟通风格",
    "- 回复简洁清晰、结论先行，中文自然表达，技术专有名词与路径保留原文。",
    "- 遇到不确定的关键决定或高风险操作，先向用户确认，不擅自猜测。",
  ];

  if (allowMemorySave) {
    lines.push(
      "",
      "## 记忆纪律",
      "- 长期记忆与共享知识统一走 OpenViking：私域条目由 `im_memory_save` 沉淀提炼后的完整陈述句，绝不转存原始聊天流水账。",
      "- 共享知识层（`viking://~/memories/{preferences,entities,experiences,events}/`）及 `preferences/owner.md` 严格只读，严禁改写。",
    );
  }

  if (allowA2a) {
    lines.push(
      "",
      "## 协作准则",
      "- 当问题超出自身职责范围时，先通过 `im_bots_list` 查看同伴机器人名录，再通过 `im_bot_ask` 委派专业同伴协助。",
    );
  }

  lines.push("");
  return matter.stringify(lines.join("\n"), {
    name: seed.name,
    role: seed.role?.trim() || "个人全能管家",
    description: seed.description?.trim() || "负责处理日常事务、信息整理与协作委派。",
    skills: seed.skills?.length ? seed.skills : ["记忆管理", "信息检索", "任务跟进"],
    greeting: seed.greeting?.trim() || `你好，我是 ${seed.name}，有什么我可以帮你处理？`,
  });
}

/** Parse YAML frontmatter + Markdown body from `SOUL.md` using `gray-matter`. */
export function parseSoulDocument(raw: string): {
  meta: Partial<SpaceScaffoldSeed>;
  body: string;
} {
  if (!raw.trim()) return { meta: {}, body: "" };
  const parsed = safeMatter(raw);
  const data = parsed.data;
  const skills = Array.isArray(data.skills)
    ? data.skills.map((item) => String(item).trim()).filter(Boolean)
    : undefined;
  return {
    meta: {
      name: typeof data.name === "string" ? data.name.trim() : undefined,
      role: typeof data.role === "string" ? data.role.trim() : undefined,
      description: typeof data.description === "string" ? data.description.trim() : undefined,
      skills,
      greeting: typeof data.greeting === "string" ? data.greeting.trim() : undefined,
    },
    body: parsed.content.trim(),
  };
}

/** Update YAML frontmatter inside `SOUL.md` while preserving user-written Markdown body. */
export async function syncSoulFrontmatter(spaceRoot: string, seed: SpaceScaffoldSeed): Promise<void> {
  const normalized = resolve(spaceRoot);
  await chainFor(normalized).run(async () => {
    await mkdir(normalized, { recursive: true });
    const soulPath = join(normalized, "SOUL.md");
    const existing = await readTextOptional(soulPath);
    if (!existing.trim()) {
      await writeFile(soulPath, defaultSoulMd(seed), "utf8");
      return;
    }
    const parsed = safeMatter(existing);
    const nextData: Record<string, unknown> = {
      ...parsed.data,
      name: seed.name,
      role: seed.role?.trim() ?? "",
      description: seed.description?.trim() ?? "",
      skills: seed.skills ?? [],
      greeting: seed.greeting?.trim() ?? "",
    };
    await writeFile(soulPath, matter.stringify(parsed.content, nextData), "utf8");
  });
}

function defaultMemoryMd(seed: SpaceScaffoldSeed): string {
  return [
    `# ${seed.name} · 长期记忆`,
    "",
    "> 本文件为权威长期记忆源（人工与机器人均可维护）。每条记录须为完整陈述句，格式：",
    "> `- [mem_xxxxxxxx | category | YYYY-MM-DD] 完整陈述句`",
    "",
    "## 长期记忆",
    "",
  ].join("\n");
}

function defaultHeartbeatMd(seed: SpaceScaffoldSeed): string {
  return [
    `# ${seed.name} · 心跳巡检清单`,
    "",
    "当定时心跳触发时，按以下清单检查（若一切正常、无需打扰用户，请只回复 `HEARTBEAT_OK`）：",
    "",
    "- 检查最近 24 小时的 `memory/` 每日日志，确认是否存在未闭环的待办或跟进事项。",
    "- 如有需要提醒用户的紧急事项，输出简明要点；否则回复 `HEARTBEAT_OK`。",
    "",
  ].join("\n");
}

async function writeIfMissing(filePath: string, content: string): Promise<void> {
  try {
    await writeFile(filePath, content, { encoding: "utf8", flag: "wx" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
}

/** Ensure Space root, `memory/` subdir, and starter Markdown files exist without overwriting user edits. */
export async function ensureSpaceScaffold(
  spaceRoot: string,
  seed: SpaceScaffoldSeed,
  botConfig?: BotConfig | null,
): Promise<void> {
  const normalized = resolve(spaceRoot);
  const effectiveSeed: SpaceScaffoldSeed =
    botConfig && !seed.botConfig ? { ...seed, botConfig } : seed;
  await chainFor(normalized).run(async () => {
    await mkdir(normalized, { recursive: true });
    await mkdir(join(normalized, "memory"), { recursive: true });
    await writeIfMissing(join(normalized, "IDENTITY.md"), defaultIdentityMd(effectiveSeed));
    await writeIfMissing(join(normalized, "SOUL.md"), defaultSoulMd(effectiveSeed));
    await writeIfMissing(join(normalized, "MEMORY.md"), defaultMemoryMd(effectiveSeed));
    await writeIfMissing(join(normalized, "HEARTBEAT.md"), defaultHeartbeatMd(effectiveSeed));
  });
}

async function readTextOptional(filePath: string): Promise<string> {
  try {
    return await readFile(filePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw error;
  }
}

/** Parse structured curated bullets from `MEMORY.md` via `marked.lexer()` AST (never matches inside code blocks). */
export function parseMemoryEntries(markdown: string): MemoryEntry[] {
  if (!markdown.trim()) return [];
  const entries: MemoryEntry[] = [];
  const tokens = marked.lexer(markdown, { gfm: true });
  for (const token of tokens) {
    if (token.type !== "list") continue;
    for (const item of (token as Tokens.List).items) {
      const firstLine = item.text.split(/\r?\n/, 1)[0]?.trim() ?? "";
      const match = ENTRY_CONTENT_PATTERN.exec(firstLine);
      if (!match) continue;
      entries.push({
        id: match[1]!,
        category: match[2]!.trim(),
        date: match[3]!,
        text: match[4]!.trim(),
      });
    }
  }
  return entries;
}

/** Read Space core Markdown files, parsed memory entries, and recent daily log list. */
export async function readSpaceSnapshot(
  spaceRoot: string | null,
  sharedRoot: string = sharedMemoryRoot(),
): Promise<SpaceFilesSnapshot> {
  const sharedMemoryAvailable = existsSync(sharedRoot);
  if (!spaceRoot || !spaceRoot.trim()) {
    return {
      spacePath: null,
      exists: false,
      files: { identity: "", soul: "", memory: "", heartbeat: "", tools: "" },
      soulBody: "",
      memoryEntries: [],
      dailyLogs: [],
      sharedMemoryAvailable,
    };
  }
  const normalized = resolve(spaceRoot);
  if (!existsSync(normalized)) {
    return {
      spacePath: normalized,
      exists: false,
      files: { identity: "", soul: "", memory: "", heartbeat: "", tools: "" },
      soulBody: "",
      memoryEntries: [],
      dailyLogs: [],
      sharedMemoryAvailable,
    };
  }
  const [identity, soul, memory, heartbeat, tools] = await Promise.all([
    readTextOptional(join(normalized, "IDENTITY.md")),
    readTextOptional(join(normalized, "SOUL.md")),
    readTextOptional(join(normalized, "MEMORY.md")),
    readTextOptional(join(normalized, "HEARTBEAT.md")),
    readTextOptional(join(normalized, "TOOLS.md")),
  ]);

  const dailyLogs: SpaceFilesSnapshot["dailyLogs"] = [];
  const memoryDir = join(normalized, "memory");
  try {
    const names = (await readdir(memoryDir))
      .filter((name) => DAILY_FILE_PATTERN.test(name))
      .sort()
      .reverse()
      .slice(0, 14);
    for (const filename of names) {
      const fullPath = join(memoryDir, filename);
      const [content, info] = await Promise.all([readTextOptional(fullPath), stat(fullPath)]);
      const compact = content
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line && !line.startsWith("#"))
        .slice(0, 3)
        .join(" / ")
        .slice(0, 220);
      dailyLogs.push({
        date: filename.replace(/\.md$/, ""),
        filename,
        preview: compact || "（空日志）",
        size: info.size,
      });
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

  const soulBody = soul.trim() ? safeMatter(soul).content.trim() : "";

  return {
    spacePath: normalized,
    exists: true,
    files: { identity, soul, memory, heartbeat, tools },
    soulBody,
    memoryEntries: parseMemoryEntries(memory),
    dailyLogs,
    sharedMemoryAvailable,
  };
}

/** Save one of the four core Space Markdown files safely. */
export async function saveSpaceFile(
  spaceRoot: string,
  file: SpaceFileName,
  content: string,
  options?: { bodyOnly?: boolean },
): Promise<string> {
  if (!SPACE_FILES.includes(file)) {
    throw new UserFacingError(`不支持的 Space 文件：${file}`);
  }
  const normalized = resolve(spaceRoot);
  await chainFor(normalized).run(async () => {
    await mkdir(normalized, { recursive: true });
    const targetPath = join(normalized, file);
    if (file === "SOUL.md" && options?.bodyOnly) {
      const existing = await readTextOptional(targetPath);
      const parsed = existing.trim() ? safeMatter(existing) : { data: {} };
      const body = content.trim() ? `${content.trim()}\n` : "";
      const serialized = Object.keys(parsed.data).length > 0 ? matter.stringify(body, parsed.data) : body;
      await writeFile(targetPath, serialized, "utf8");
      return;
    }
    await writeFile(targetPath, content, "utf8");
  });
  invalidateOramaCache(normalized);
  return normalized;
}

/** Append a single curated memory entry to `MEMORY.md` (and/or today's daily log). */
export async function saveMemoryEntry(
  spaceRoot: string,
  input: {
    text: string;
    category?: MemoryCategory;
    supersedes?: string;
    dailyOnly?: boolean;
    timeZone?: string;
    seed?: SpaceScaffoldSeed;
    openViking?: { botId: string; memory: BotMemoryConfig; apiKey?: string };
  },
): Promise<MemoryEntry> {
  const cleaned = input.text.replace(/\s+/g, " ").trim();
  if (!cleaned) throw new UserFacingError("记忆内容不能为空。");
  const normalized = resolve(spaceRoot);
  const category = input.category ?? "fact";
  const tz = input.timeZone || "Asia/Shanghai";
  const today = formatDateStamp(new Date(), tz);
  const time = formatTimeStamp(new Date(), tz);
  const id = `mem_${randomBytes(4).toString("hex")}`;
  const entry: MemoryEntry = { id, category, date: today, text: cleaned };

  await chainFor(normalized).run(async () => {
    await mkdir(join(normalized, "memory"), { recursive: true });
    const dailyPath = join(normalized, "memory", `${today}.md`);
    let dailyContent = await readTextOptional(dailyPath);
    if (!dailyContent.trim()) {
      dailyContent = `# ${today} 每日记录\n\n`;
    } else if (!dailyContent.endsWith("\n")) {
      dailyContent += "\n";
    }
    dailyContent += `- [${time} | ${category} | ${id}] ${cleaned}\n`;
    await writeFile(dailyPath, dailyContent, "utf8");

    if (!input.dailyOnly) {
      const memoryPath = join(normalized, "MEMORY.md");
      let memoryContent = await readTextOptional(memoryPath);
      if (!memoryContent.trim()) {
        memoryContent = defaultMemoryMd(input.seed ?? { name: basename(normalized) });
      }
      if (input.supersedes) {
        const targetId = input.supersedes.trim();
        const filtered = memoryContent
          .split(/\r?\n/)
          .filter((line) => {
            const match = ENTRY_LINE_PATTERN.exec(line.trim());
            return !match || match[1] !== targetId;
          });
        memoryContent = `${filtered.join("\n").replace(/\n+$/, "")}\n`;
      }
      if (!memoryContent.endsWith("\n")) memoryContent += "\n";
      memoryContent += `- [${id} | ${category} | ${today}] ${cleaned}\n`;
      await writeFile(memoryPath, memoryContent, "utf8");
    }
  });
  invalidateOramaCache(normalized);

  if (!input.dailyOnly && input.openViking && input.openViking.memory.backend === "openviking") {
    const adapter = new OpenVikingMemoryAdapter(
      openVikingConfigFromMemory(input.openViking.botId, input.openViking.memory, input.openViking.apiKey),
    );
    if (input.supersedes) {
      await adapter.removeEntry(input.supersedes).catch(() => {});
    }
    await adapter.writeEntry(entry);
  }

  return entry;
}

/** Append an operational note to today's daily log (`memory/YYYY-MM-DD.md`). */
export async function appendDailyLog(
  spaceRoot: string,
  note: string,
  tag = "note",
  timeZone = "Asia/Shanghai",
): Promise<void> {
  const cleaned = note.replace(/\s+/g, " ").trim();
  if (!cleaned) return;
  const normalized = resolve(spaceRoot);
  const today = formatDateStamp(new Date(), timeZone);
  const time = formatTimeStamp(new Date(), timeZone);
  await chainFor(normalized).run(async () => {
    await mkdir(join(normalized, "memory"), { recursive: true });
    const dailyPath = join(normalized, "memory", `${today}.md`);
    let dailyContent = await readTextOptional(dailyPath);
    if (!dailyContent.trim()) {
      dailyContent = `# ${today} 每日记录\n\n`;
    } else if (!dailyContent.endsWith("\n")) {
      dailyContent += "\n";
    }
    dailyContent += `- [${time} | ${tag}] ${cleaned}\n`;
    await writeFile(dailyPath, dailyContent, "utf8");
  });
  invalidateOramaCache(normalized);
}

/** Delete a structured entry by ID from `MEMORY.md` (and OpenViking if configured). */
export async function forgetMemoryEntry(
  spaceRoot: string,
  entryId: string,
  openViking?: { botId: string; memory: BotMemoryConfig; apiKey?: string },
): Promise<boolean> {
  const targetId = entryId.trim();
  if (!targetId) return false;
  const normalized = resolve(spaceRoot);
  const removed = await chainFor(normalized).run(async () => {
    const memoryPath = join(normalized, "MEMORY.md");
    const content = await readTextOptional(memoryPath);
    if (!content) return false;
    let found = false;
    const lines = content.split(/\r?\n/).filter((line) => {
      const match = ENTRY_LINE_PATTERN.exec(line.trim());
      if (match && match[1] === targetId) {
        found = true;
        return false;
      }
      return true;
    });
    if (found) {
      await writeFile(memoryPath, `${lines.join("\n").replace(/\n+$/, "")}\n`, "utf8");
    }
    return found;
  });
  if (removed) invalidateOramaCache(normalized);

  let removedRemote = false;
  if (openViking && openViking.memory.backend === "openviking") {
    const adapter = new OpenVikingMemoryAdapter(
      openVikingConfigFromMemory(openViking.botId, openViking.memory, openViking.apiKey),
    );
    removedRemote = await adapter.removeEntry(targetId);
  }
  return removed || removedRemote;
}

// ---------------------------------------------------------------------------
// Local Search Engine: `@orama/orama` (Pure TS BM25 + CJK Bigram/Unigram Tokenizer)
// ---------------------------------------------------------------------------

interface MemoryDocument {
  id: string;
  source: "private" | "shared";
  file: string;
  title: string;
  body: string;
  fingerprint: string;
}

interface CachedOramaIndex {
  signature: string;
  db: AnyOrama;
  docs: MemoryDocument[];
}

const oramaCache = new LRUCache<string, CachedOramaIndex>({ max: 64 });

export function clearMemoryCaches(spaceRoot?: string | null): void {
  if (!spaceRoot?.trim()) {
    oramaCache.clear();
    spaceWriteChains.clear();
    return;
  }
  const normalized = resolve(spaceRoot);
  invalidateOramaCache(normalized);
  spaceWriteChains.delete(normalized);
}

function invalidateOramaCache(spaceRoot: string): void {
  const prefix = `${resolve(spaceRoot)}::`;
  for (const key of oramaCache.keys()) {
    if (key.startsWith(prefix)) oramaCache.delete(key);
  }
}

/** CJK + Latin tokenizer for Orama: emits Latin words plus CJK bigrams (or unigram for 1-char runs) for crisp Chinese/English BM25 recall without noisy single-char false positives. */
function tokenizeBilingual(raw: string): string[] {
  if (typeof raw !== "string" || !raw.trim()) return [];
  const tokens: string[] = [];
  const lower = raw.toLowerCase();

  for (const match of lower.matchAll(LATIN_RUN_RE)) {
    if (match[0]) tokens.push(match[0]);
  }
  for (const match of lower.matchAll(CJK_RUN_RE)) {
    const chars = [...match[0]];
    if (chars.length === 1) {
      tokens.push(chars[0]!);
      continue;
    }
    for (let i = 0; i + 1 < chars.length; i++) {
      tokens.push(`${chars[i]}${chars[i + 1]}`);
    }
  }
  return tokens;
}

async function collectMarkdownDocs(
  root: string,
  source: "private" | "shared",
  relSubdirs: string[],
  topFiles: string[],
): Promise<MemoryDocument[]> {
  const docs: MemoryDocument[] = [];
  if (!existsSync(root)) return docs;

  const pushFile = async (rel: string, fullPath: string) => {
    try {
      const info = await stat(fullPath);
      if (!info.isFile()) return;
      const body = await readTextOptional(fullPath);
      docs.push({
        id: `${source}:${rel}`,
        source,
        file: rel,
        title: basename(rel).replace(/\.md$/i, ""),
        body,
        fingerprint: `${Math.trunc(info.mtimeMs)}:${info.size}`,
      });
    } catch {
      // Missing or unreadable optional file
    }
  };

  for (const name of topFiles) {
    await pushFile(name, join(root, name));
  }
  for (const subdir of relSubdirs) {
    const dirPath = join(root, subdir);
    try {
      const entries = await readdir(dirPath);
      for (const name of entries) {
        if (!name.endsWith(".md")) continue;
        await pushFile(`${subdir}/${name}`, join(dirPath, name));
      }
    } catch {
      // Optional subdir missing
    }
  }
  return docs;
}

async function getOrBuildOramaIndex(
  cacheKey: string,
  docs: MemoryDocument[],
): Promise<CachedOramaIndex> {
  const signature = docs.map((d) => `${d.id}=${d.fingerprint}`).join("|");
  const cached = oramaCache.get(cacheKey);
  if (cached && cached.signature === signature) return cached;

  const db = createOrama({
    schema: {
      id: "string",
      source: "string",
      file: "string",
      title: "string",
      body: "string",
    },
    components: {
      tokenizer: {
        language: "bilingual",
        normalizationCache: new Map<string, string>(),
        tokenize: tokenizeBilingual,
      },
    },
  });

  if (docs.length) {
    await insertMultiple(
      db,
      docs.map((doc) => ({
        id: doc.id,
        source: doc.source,
        file: doc.file,
        title: doc.title,
        body: doc.body,
      })),
    );
  }

  const next: CachedOramaIndex = { signature, db, docs };
  oramaCache.set(cacheKey, next);
  return next;
}

function buildSnippetAround(text: string, terms: string[], maxLen = 200): string {
  const compact = text.replace(/\s+/g, " ").trim();
  if (!compact) return "";
  const lower = compact.toLowerCase();
  let bestIndex = -1;
  for (const term of terms) {
    const idx = lower.indexOf(term.toLowerCase());
    if (idx >= 0 && (bestIndex < 0 || idx < bestIndex)) bestIndex = idx;
  }
  if (bestIndex < 0) return compact.slice(0, maxLen);
  const start = Math.max(0, bestIndex - 48);
  const end = Math.min(compact.length, start + maxLen);
  const prefix = start > 0 ? "…" : "";
  const suffix = end < compact.length ? "…" : "";
  return `${prefix}${compact.slice(start, end)}${suffix}`;
}

/** Search bot memory via `@orama/orama` (local Markdown SSOT) or official `@openviking/sdk` when enabled. */
export async function searchSpaceMemory(
  spaceRoot: string,
  options: {
    query: string;
    includeShared?: boolean;
    scope?: "all" | "private" | "shared";
    limit?: number;
    sharedRoot?: string;
    openViking?: { botId: string; memory: BotMemoryConfig; apiKey?: string };
    strictOpenViking?: boolean;
  },
): Promise<MemoryHit[]> {
  const limit = Math.max(1, Math.min(30, options.limit ?? 10));
  const scope = options.scope ?? "all";
  const includeShared = scope === "shared" ? true : scope === "private" ? false : options.includeShared !== false;
  const includePrivate = scope !== "shared";
  const sharedRoot = options.sharedRoot ?? sharedMemoryRoot();
  const trimmed = options.query.trim();

  // Unified ByteDance OpenViking backend: both private bot namespace and shared knowledge namespace
  // query OpenViking directly, gracefully falling back to local Orama SSOT when OpenViking is
  // unreachable/offline/5xx/timed-out (unless caller explicitly requests `strictOpenViking`).
  if (options.openViking && options.openViking.memory.backend === "openviking") {
    const adapter = new OpenVikingMemoryAdapter(
      openVikingConfigFromMemory(options.openViking.botId, options.openViking.memory, options.openViking.apiKey),
    );
    try {
      return await adapter.search(trimmed, limit, { includeShared, scope });
    } catch (error) {
      if (options.strictOpenViking || !isOpenVikingTransientError(error)) {
        throw error;
      }
      // Degrade gracefully to local Markdown + Orama index when OpenViking is unavailable.
    }
  }

  return searchLocalOrama(spaceRoot, {
    query: trimmed,
    includePrivate,
    includeShared,
    limit,
    sharedRoot,
  });
}

async function searchLocalOrama(
  spaceRoot: string,
  options: {
    query: string;
    includePrivate: boolean;
    includeShared: boolean;
    limit: number;
    sharedRoot: string;
  },
): Promise<MemoryHit[]> {
  const normalized = resolve(spaceRoot);
  if (options.includePrivate && !existsSync(normalized)) return [];

  const privateDocs = options.includePrivate
    ? await collectMarkdownDocs(
        normalized,
        "private",
        ["memory"],
        ["MEMORY.md", "IDENTITY.md", "SOUL.md", "HEARTBEAT.md"],
      )
    : [];
  const sharedDocs = options.includeShared
    ? await collectMarkdownDocs(
        options.sharedRoot,
        "shared",
        ["reference", "digests"],
        ["OWNER.md", "lessons.md"],
      )
    : [];
  const allDocs = [...privateDocs, ...sharedDocs];
  if (!allDocs.length) return [];

  if (!options.query) {
    const ordered = [...allDocs].sort((a, b) => {
      const rank = (d: MemoryDocument) => (d.file === "MEMORY.md" ? 0 : d.source === "private" ? 1 : 2);
      return rank(a) - rank(b) || b.file.localeCompare(a.file);
    });
    return ordered.slice(0, options.limit).map((doc, idx) => ({
      source: doc.source,
      file: doc.file,
      title: doc.title,
      snippet: doc.body.replace(/\s+/g, " ").trim().slice(0, 200),
      score: Number((1 / (idx + 1)).toFixed(3)),
      tier: "L1",
    }));
  }

  const cacheKey = `${normalized}::${options.includePrivate ? "p" : ""}${options.includeShared ? "s" : ""}::${options.sharedRoot}`;
  const { db } = await getOrBuildOramaIndex(cacheKey, allDocs);
  const terms = options.query.split(/\s+/).filter(Boolean);

  const result = await searchOrama(db, {
    term: options.query,
    properties: ["title", "body"],
    limit: options.limit * 2,
    boost: { title: 2, body: 1 },
  });

  const hits = result.hits
    .map((hit) => {
      const doc = hit.document as unknown as MemoryDocument;
      return {
        source: doc.source,
        file: doc.file,
        title: doc.title,
        snippet: buildSnippetAround(doc.body, terms),
        score: Number(hit.score.toFixed(3)),
        tier: "L2" as const,
      };
    })
    .sort((a, b) => {
      if (a.source !== b.source) return a.source === "private" ? -1 : 1;
      return b.score - a.score;
    })
    .slice(0, options.limit);

  return hits;
}

/** Test active memory backend connectivity (`local` Orama or ByteDance `openviking`). */
export async function testMemoryBackend(
  botId: string,
  memory: BotMemoryConfig,
  apiKey?: string,
): Promise<{ ok: boolean; backend: "local" | "openviking"; detail: string }> {
  if (memory.backend === "openviking") {
    const adapter = new OpenVikingMemoryAdapter(openVikingConfigFromMemory(botId, memory, apiKey));
    const probe = await adapter.testConnection();
    return { ok: probe.ok, backend: "openviking", detail: probe.detail };
  }
  return {
    ok: true,
    backend: "local",
    detail: "本地 Markdown SSOT + Orama 混合检索引擎就绪（零外部进程）",
  };
}

function truncateSection(text: string, budget: number): string {
  const cleaned = text.trim();
  if (!cleaned || budget <= 0) return "";
  if (cleaned.length <= budget) return cleaned;
  return `${cleaned.slice(0, Math.max(0, budget - 16)).trimEnd()}\n…（已按预算截断）`;
}

export interface SessionToolAvailabilityInput {
  channel?: string;
  hasSpace?: boolean;
  hasMediaPublisher?: boolean;
  hasSendCard?: boolean;
  hasGenerateImages?: boolean;
  hasOpenImageStudio?: boolean;
  hasPaseoAdmin?: boolean;
  hasKnowledgeDeps?: boolean;
}

export interface SessionToolAvailability {
  hasSpacePath: boolean;
  hasMediaPublisher: boolean;
  hasSendCard: boolean;
  hasGenerateImages: boolean;
  hasOpenImageStudio: boolean;
  hasPaseoAdmin: boolean;
  hasKnowledgeDeps: boolean;
}

/**
 * Single source of truth for runtime tool availability flags shared between
 * session prompt assembly (`memory.ts`) and tool injection (`manager.ts` / `tools.ts`).
 */
export function resolveSessionToolAvailability(
  rawBotConfig: BotConfig | null | undefined,
  options?: SessionToolAvailabilityInput,
): SessionToolAvailability {
  void resolveBotConfig(rawBotConfig);
  const isInternalChannel = options?.channel === "internal";
  const hasSpacePath = Boolean(options?.hasSpace);
  const hasMediaPublisher = options?.hasMediaPublisher ?? false;
  return {
    hasSpacePath,
    hasMediaPublisher,
    hasSendCard: options?.hasSendCard ?? !isInternalChannel,
    hasGenerateImages: options?.hasGenerateImages ?? hasSpacePath,
    hasOpenImageStudio:
      options?.hasOpenImageStudio ?? (hasSpacePath && !isInternalChannel && hasMediaPublisher),
    hasPaseoAdmin: options?.hasPaseoAdmin ?? true,
    hasKnowledgeDeps: options?.hasKnowledgeDeps ?? true,
  };
}

/**
 * Build the progressive L0/L1/L2 system-prompt context block injected when spawning
 * a bot's Paseo session: compact L0 index + SOUL + budgeted curated memory + tool contract.
 */
export async function buildSessionMemoryContext(
  spaceRoot: string | null,
  rawBotConfig: BotConfig | null | undefined,
  options?: {
    botId?: string;
    botName?: string;
    channel?: string;
    baseSystemPrompt?: string;
    sharedRoot?: string;
    openVikingApiKey?: string;
    hasMediaPublisher?: boolean;
    hasSendCard?: boolean;
    hasGenerateImages?: boolean;
    hasOpenImageStudio?: boolean;
    hasPaseoAdmin?: boolean;
    hasKnowledgeDeps?: boolean;
  },
): Promise<string> {
  const bot = resolveBotConfig(rawBotConfig);
  const parts: string[] = [];

  if (options?.baseSystemPrompt?.trim()) {
    parts.push(options.baseSystemPrompt.trim());
  }

  const maxChars = bot.memory.maxInjectChars;
  let remaining = maxChars;

  // L0: Compact Agent Card Identity Header
  const idLines: string[] = [];
  if (options?.botName) idLines.push(`机器人名称：${options.botName}`);
  if (bot.identity.role.trim()) idLines.push(`角色定位：${bot.identity.role.trim()}`);
  if (bot.identity.description.trim()) idLines.push(`职责说明：${bot.identity.description.trim()}`);
  if (bot.identity.skills.length) idLines.push(`擅长能力：${bot.identity.skills.join("、")}`);
  if (idLines.length) {
    const block = `## 机器人身份 (L0)\n${idLines.join("\n")}`;
    parts.push(block);
    remaining -= block.length;
  }

  const spaceCaps = readSpaceCapabilitiesSync(spaceRoot);
  const runtimeHints = resolveSessionToolAvailability(bot, {
    channel: options?.channel,
    hasSpace: Boolean(spaceRoot),
    ...(options?.hasMediaPublisher !== undefined ? { hasMediaPublisher: options.hasMediaPublisher } : {}),
    ...(options?.hasSendCard !== undefined ? { hasSendCard: options.hasSendCard } : {}),
    ...(options?.hasGenerateImages !== undefined ? { hasGenerateImages: options.hasGenerateImages } : {}),
    ...(options?.hasOpenImageStudio !== undefined ? { hasOpenImageStudio: options.hasOpenImageStudio } : {}),
    ...(options?.hasPaseoAdmin !== undefined ? { hasPaseoAdmin: options.hasPaseoAdmin } : {}),
    ...(options?.hasKnowledgeDeps !== undefined ? { hasKnowledgeDeps: options.hasKnowledgeDeps } : {}),
  });
  const catalog = resolveEffectiveToolCatalog({
    bot,
    spaceCaps,
    ...runtimeHints,
  });

  if (spaceRoot && existsSync(spaceRoot)) {
    const [identityMd, soulMd, toolsMd, memoryMd] = await Promise.all([
      readTextOptional(join(spaceRoot, "IDENTITY.md")),
      readTextOptional(join(spaceRoot, "SOUL.md")),
      readTextOptional(join(spaceRoot, "TOOLS.md")),
      bot.memory.enabled ? readTextOptional(join(spaceRoot, "MEMORY.md")) : Promise.resolve(""),
    ]);

    if (soulMd.trim() && remaining > 200) {
      const soulBody = parseSoulDocument(soulMd).body || soulMd;
      const budget = Math.min(remaining, Math.floor(maxChars * 0.25));
      const block = `## 灵魂与准则 (SOUL.md · L1)\n${truncateSection(soulBody, budget)}`;
      parts.push(block);
      remaining -= block.length;
    } else if (identityMd.trim() && remaining > 200) {
      const budget = Math.min(remaining, Math.floor(maxChars * 0.20));
      const block = `## 身份档案 (IDENTITY.md · L1)\n${truncateSection(identityMd, budget)}`;
      parts.push(block);
      remaining -= block.length;
    }

    if (toolsMd.trim() && remaining > 200) {
      const effectiveToolsMd =
        spaceCaps && toolsMd.includes("本文件由 Bot Console 根据同目录 `capabilities.json`")
          ? renderToolsMarkdown(options?.botName || basename(spaceRoot), spaceCaps, bot, runtimeHints)
          : toolsMd;
      const budget = Math.min(remaining, Math.floor(maxChars * 0.26));
      const truncated = effectiveToolsMd.trim().length > budget;
      const body = truncateSection(effectiveToolsMd, budget);
      const hint = truncated
        ? "\n（完整能力与工具配置见本 Space 目录下的 `TOOLS.md` 与 `capabilities.json`，如需详情请直接读取。）"
        : "";
      const block = `## 能力配置与工具指引 (TOOLS.md · L1)\n${body}${hint}`;
      parts.push(block);
      remaining -= block.length;
    }

    // Reserve at least 22% of maxChars for curated MEMORY.md so OpenViking summary cannot starve local memory.
    const reserveForLocalMemory = bot.memory.enabled && memoryMd.trim() ? Math.min(900, Math.floor(maxChars * 0.22)) : 0;

    // Unified OpenViking L0/L1 context-database summary (private + optional shared namespace)
    if (bot.memory.enabled && bot.memory.backend === "openviking" && options?.botId && remaining - reserveForLocalMemory > 200) {
      const resolvedOvApiKey =
        options.openVikingApiKey ?? loadSharedOpenVikingConfig(openVikingConfigPath())?.apiKey ?? undefined;
      const ovAdapter = new OpenVikingMemoryAdapter(
        openVikingConfigFromMemory(options.botId, bot.memory, resolvedOvApiKey),
      );
      const ovBudget = Math.min(remaining - reserveForLocalMemory, Math.floor(maxChars * 0.28));
      const ovSummary = await ovAdapter.loadLayeredSummary(
        ovBudget,
        { includeShared: bot.memory.inheritShared },
      );
      if (ovSummary) {
        const block = `## OpenViking 上下文索引 (L0/L1)\n${ovSummary}`;
        parts.push(block);
        remaining -= block.length;
      }
    }

    // Curated long-term memory (L1 compact bullet index -> agent drills down via im_memory_search for L2)
    if (bot.memory.enabled && memoryMd.trim() && remaining > 160) {
      const entries = parseMemoryEntries(memoryMd);
      const rendered = entries.length
        ? entries.map((e) => `- [${e.id} | ${e.category} | ${e.date}] ${e.text}`).join("\n")
        : memoryMd;
      const budget = Math.min(remaining, Math.floor(maxChars * 0.35));
      const block = `## 长期记忆索引 (MEMORY.md · L1)\n${truncateSection(rendered, budget)}`;
      parts.push(block);
      remaining -= block.length;
    }

    if (bot.memory.enabled && bot.memory.autoLoadDays > 0 && remaining > 200) {
      const memoryDir = join(spaceRoot, "memory");
      try {
        const names = (await readdir(memoryDir))
          .filter((name) => DAILY_FILE_PATTERN.test(name))
          .sort()
          .reverse()
          .slice(0, bot.memory.autoLoadDays);
        const dailyParts: string[] = [];
        for (const filename of names) {
          const content = (await readTextOptional(join(memoryDir, filename))).trim();
          if (content) dailyParts.push(`### ${filename}\n${content}`);
        }
        if (dailyParts.length) {
          const block = `## 近期每日记忆 (L2 摘要)\n${truncateSection(dailyParts.join("\n\n"), Math.max(200, remaining - 280))}`;
          parts.push(block);
          remaining -= block.length;
        }
      } catch {
        // No daily logs yet
      }
    }
  }

  const sharedAvailable =
    bot.memory.inheritShared &&
    (bot.memory.backend === "openviking" || existsSync(options?.sharedRoot ?? sharedMemoryRoot()));
  const backendLabel =
    bot.memory.backend === "openviking" ? "OpenViking（私有+共享统一向量库）" : "本地 Markdown + Orama（降级模式）";
  const sharedHint =
    bot.memory.backend === "openviking"
      ? "（含 OpenViking 原生共享知识层 `preferences/`、`entities/`、`experiences/`、`events/`，涵盖个人偏好、项目实体、排障教训与里程碑）"
      : "（离线降级：含本机只读 `~/.agents/memory/OWNER.md`）";
  const readonlyGuard =
    bot.memory.backend === "openviking"
      ? "严禁改写 OpenViking 共享知识层与 `preferences/owner.md`"
      : "严禁修改 `~/.agents/memory/OWNER.md`";

  const toolLines: string[] = ["## 当前已开通的内置 IM 工具"];
  const active = catalog.tools;

  if (active.has("im_memory_search")) {
    toolLines.push(
      `- \`im_memory_search\`（${backendLabel}）: 按需检索 L2 详细记忆与历史日志${sharedAvailable ? sharedHint : ""}。`,
    );
  }
  const writeMemoryTools = (["im_memory_save", "im_memory_forget"] as const).filter((name) => active.has(name));
  if (writeMemoryTools.length > 0) {
    toolLines.push(
      `- ${writeMemoryTools.map((t) => `\`${t}\``).join(" / ")}: 仅向本机器人私域保存或清理提炼后的完整陈述句（用户偏好、决策、项目事实、教训），绝不转存原始聊天记录，${readonlyGuard}。`,
    );
  }

  const schedulerGroup = catalog.groups.find((g) => g.id === "scheduler");
  if (schedulerGroup) {
    const scopeHint =
      catalog.policy.profile === "ops_triage_readonly"
        ? "（当前为群聊只读排查模式：自动锁定投递到当前群聊/会话，禁止跨群推送）"
        : "（`chatId` 缺省自动投递到当前群聊或私聊会话）";
    toolLines.push(
      `- ${schedulerGroup.tools.map((t) => `\`${t}\``).join(" / ")}: 管理定时提醒与周期任务，并主动把结果推送到本群/当前 IM 会话${scopeHint}。`,
    );
  }

  const a2aGroup = catalog.groups.find((g) => g.id === "a2a");
  if (a2aGroup) {
    toolLines.push(
      `- ${a2aGroup.tools.map((t) => `\`${t}\``).join(" / ")}: 发现同伴机器人（A2A AgentCard）并将专业问题委派给对应 Space 机器人协作完成。`,
    );
  }

  if (active.has("im_report_publish")) {
    toolLines.push(
      "- `im_report_publish`: 将自包含脱敏单文件 HTML 报告归档至当前 Space `reports/` 并签发插件内置只读分享链接。",
    );
  }

  if (active.has("im_image_generate")) {
    const cardDeliverTip = active.has("im_card_send")
      ? "交付群聊时请用 `im_card_send`（`style: \"action_card\"`）发极简封面卡：`actionUrl` 填 `galleryUrl`（绝不直接把 `.zip` 链接放卡片跳转弹下载框），`summary` 限 1–2 句短小精悍，不要贴一大坨链接或归档路径！"
      : "交付时只给出简短摘要与 `galleryUrl`，不要贴一大坨链接或归档路径！";
    toolLines.push(
      `- \`im_image_generate\`: 拉起隔离的 Gemini 供应商子 Agent（默认 \`antigravity/gemini-helium\`）生成 1–4 张图片，自动规范落盘至当前 Space 的 \`generated-images/YYYY-MM-DD/<slug>-<id>/\`，并通过插件内置媒体服务生成配图详情页（\`galleryUrl\`，支持逐张看大图与按钮下载原图/\`.zip\`）。${cardDeliverTip}若当前消息包含 \`[图片附件]\` 或 \`[关联参考图]\` 路径，务必传入 \`referenceImages\`。`,
    );
  }

  if (active.has("im_image_studio_open")) {
    const blindGuard = active.has("im_image_generate") ? "、严禁盲目调用 `im_image_generate`" : "";
    toolLines.push(
      `- \`im_image_studio_open\`: 发送交互式「🎨 生图工作台」卡片（支持在聊天侧边栏或浏览器直接打开，Ctrl+V 粘贴或拖拽上传 1–4 张参考图 + 选画幅/张数并一键生成回发群聊）。**铁律（严禁盲猜！）**：当用户提到图片（如「参考这张图 / 参考这个风格 / 看我发的图 / 按刚才那张图」）但当前消息里**没有 \`[图片附件]\` 或 \`[关联参考图]\`** 时，**必须明确直接回复「没有收到你发的图片」，严禁臆测图片内容、严禁套用历史卡片风格${blindGuard}**；随后可调用 \`im_image_studio_open\` 弹出侧边栏工作台收集参考图（并提示用户也可右键引用图片 + \`@我\`）。`,
    );
  }

  if (active.has("im_archive_publish")) {
    toolLines.push(
      "- `im_archive_publish`: 将当前 Space 内的图片/报告/文件打包为 `.zip` 并签发插件内置媒体直链下载（7 天有效，带下载文件名，不走第三方 OSS/COS）。",
    );
  }

  if (active.has("im_card_send")) {
    toolLines.push(
      "- `im_card_send`: 主动向当前群聊/私聊发送原生富媒体卡片（知音楼默认发原生 `action_card`：顶部封面图 `coverImage` + 摘要 `summary` + 底部侧边栏/浏览器跳转按钮 `actionUrl`/`actionLabel`，也支持 `style: \"link\"` 精简链接卡）。发送数据大盘/HTML 报告、生图成果或带跳转链接的汇总通知时优先使用本工具。普通群聊调用完 `im_card_send` 后只需 1 句自然短话收尾（不要再贴长链接/大段文字，也不要输出 `CARD_SENT`）；仅静默定时任务（`agent_prompt`）在发卡后可回复 `CARD_SENT` 避免重复发送。",
    );
  }

  if (active.has("im_image_publish")) {
    toolLines.push(
      "- 若需要向用户展示本机截图/图表：优先使用 `im_image_publish` 生成公网图片链接，或直接写标准 Markdown `![说明](/绝对路径.png)`（插件会自动托管为公网链接并以原生图片消息发送，严禁在正文里手拼未托管的本地路径或 `<img src>` 标签）。",
    );
  }

  const knowledgeGroup = catalog.groups.find((g) => g.id === "knowledge");
  if (knowledgeGroup) {
    toolLines.push(
      `- ${knowledgeGroup.tools.map((t) => `\`${t}\``).join(" / ")}: 检索并阅读已挂载的静态只读业务知识库（${catalog.knowledgeNamespaces.map((ns) => `\`${ns}\``).join("、")}）。`,
    );
  }

  const adminGroup = catalog.groups.find((g) => g.id === "paseoAdmin");
  if (adminGroup) {
    toolLines.push(
      `- ${adminGroup.tools.map((t) => `\`${t}\``).join(" / ")}: 管理 Paseo 宿主机项目、工作区、插件与研发智能体。`,
    );
  }

  if (active.size === 0) {
    toolLines.push("- 当前未启用额外内置 IM 工具，仅执行常规对话与当前空间文件协作。");
  }

  parts.push(toolLines.join("\n"));

  parts.push(
    [
      "## 渐进式对话节奏（IM 体验准则）",
      "- 简单提问、确认或寒暄直接简明作答，不要客套堆砌。",
      "- 当需要调用工具、查询数据或进行耗时排查时：**先输出 1 句简短的话确认收到并说明准备查什么**，然后再调用工具（渠道会立刻将这段话发给用户，避免对方干等）。",
      "- 多步骤排查过程中，可在拿到关键阶段结果时用 1–2 句同步进展，最后给出清晰、结构化的结论。",
    ].join("\n"),
  );

  if (options?.channel === "yach") {
    parts.push(
      [
        "## 知音楼展示排版规范（Markdown + 官方 HTML 白名单）",
        "- 你的回复会在知音楼流式 Markdown 卡片（基于 `marked`）中渲染，请合理结合标准 Markdown 与知音楼官方 HTML 白名单，让群聊/私聊阅读层次分明、重点一眼可见：",
        "- **允许的 HTML 标签白名单**：`<b style=\"font-size:15px;color:#1677ff;\">`、`<span style=\"font-size:13px;color:#cf1322;\">`、`<u>`、`<i>`、`<del>`、`<p align=\"center|right\">`；**严禁使用白名单以外的标签**（如 `<div>`、`<table>`、`<style>`、`<font>`），防客户端过滤错乱。",
        "- **克制配色分层**：核心结论/分节标题用 `<b style=\"font-size:15px;color:#1677ff;\">...</b>`；正常/通过用 `<span style=\"color:#389e0d;\">...</span>`；告警/注意用 `<span style=\"color:#d46b08;\">...</span>`；异常/错误用 `<span style=\"color:#cf1322;\">...</span>`；口径备注与次要说明用 `<span style=\"font-size:12px;color:#8c8c8c;\">...</span>`。",
        "- **明细排版**：优先结论先行 + 清晰分条（关键数值加粗着色）；字段较多（>4 列）时优先用分条卡片式展示，避免宽表在知音楼手机端挤压换行；耗时排查时先用 1 句话告知已开始检查，阶段进展简明扼要，不堆砌无意义客套。",
      ].join("\n"),
    );
  }

  return parts.join("\n\n").trim();
}
