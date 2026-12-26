/**
 * Deterministic Tool Policy & Capability Guardrails (Policy Enforcement Point).
 *
 * Replaces prompt-only rules with hard code-level validation for:
 *   - Per-bot capability scoping (standard / ops_triage_readonly / personal_admin / custom)
 *   - Single-source-of-truth effective built-in tool catalog (`resolveEffectiveToolCatalog`)
 *   - Report slug & single-file HTML hygiene validation (no admin/login backlink exposure)
 *   - HITL permission risk classification (low / medium / high)
 */
import type { AgentToolDefinition } from "@getpaseo/plugin/server";
import type { BotConfig, BotToolPolicyConfig, SpaceCapabilitiesConfig } from "../shared/config.ts";
import { resolveBotConfig } from "../shared/config.ts";

export interface EffectiveToolPolicy {
  profile: BotToolPolicyConfig["profile"];
  allowMemory: boolean;
  allowScheduler: boolean;
  allowA2a: boolean;
  allowKnowledge: boolean;
  allowReportPublish: boolean;
  allowImageGen: boolean;
  allowPaseoAdmin: boolean;
  allowedTools: string[];
  deniedTools: string[];
  hitlApproval: boolean;
}

/** Resolve deterministic effective capability flags from a bot's toolPolicy profile. */
export function resolveEffectiveToolPolicy(bot?: BotConfig | null): EffectiveToolPolicy {
  const cfg = resolveBotConfig(bot);
  const raw = cfg.toolPolicy;

  if (raw.profile === "ops_triage_readonly") {
    return {
      profile: raw.profile,
      allowMemory: cfg.memory.enabled,
      allowScheduler: true,
      allowA2a: false,
      allowKnowledge: cfg.knowledge.enabled,
      allowReportPublish: true,
      allowImageGen: true,
      allowPaseoAdmin: false,
      allowedTools: raw.allowedTools,
      deniedTools: raw.deniedTools,
      hitlApproval: true,
    };
  }

  if (raw.profile === "personal_admin") {
    return {
      profile: raw.profile,
      allowMemory: cfg.memory.enabled && raw.allowMemory,
      allowScheduler: raw.allowScheduler,
      allowA2a: raw.allowA2a,
      allowKnowledge: cfg.knowledge.enabled && raw.allowKnowledge,
      allowReportPublish: raw.allowReportPublish,
      allowImageGen: raw.allowImageGen,
      allowPaseoAdmin: true,
      allowedTools: raw.allowedTools,
      deniedTools: raw.deniedTools,
      hitlApproval: raw.hitlApproval,
    };
  }

  if (raw.profile === "standard") {
    return {
      profile: raw.profile,
      allowMemory: cfg.memory.enabled && raw.allowMemory,
      allowScheduler: raw.allowScheduler,
      allowA2a: raw.allowA2a,
      allowKnowledge: cfg.knowledge.enabled && raw.allowKnowledge,
      allowReportPublish: raw.allowReportPublish,
      allowImageGen: raw.allowImageGen,
      allowPaseoAdmin: raw.allowPaseoAdmin,
      allowedTools: raw.allowedTools,
      deniedTools: raw.deniedTools,
      hitlApproval: raw.hitlApproval,
    };
  }

  // custom: obey explicit booleans
  return {
    profile: "custom",
    allowMemory: cfg.memory.enabled && raw.allowMemory,
    allowScheduler: raw.allowScheduler,
    allowA2a: raw.allowA2a,
    allowKnowledge: cfg.knowledge.enabled && raw.allowKnowledge,
    allowReportPublish: raw.allowReportPublish,
    allowImageGen: raw.allowImageGen,
    allowPaseoAdmin: raw.allowPaseoAdmin,
    allowedTools: raw.allowedTools,
    deniedTools: raw.deniedTools,
    hitlApproval: raw.hitlApproval,
  };
}

/** Filter injected tools strictly against `allowedTools` and `deniedTools` lists. */
export function filterToolsByPolicy(
  tools: readonly AgentToolDefinition[],
  policy: EffectiveToolPolicy,
): AgentToolDefinition[] {
  const denied = new Set(policy.deniedTools);
  const allowed = policy.allowedTools.length ? new Set(policy.allowedTools) : null;
  return tools.filter((tool) => {
    if (denied.has(tool.name)) return false;
    if (allowed && !allowed.has(tool.name)) return false;
    return true;
  });
}

// ── Single Source of Truth: Effective Built-in Tool Catalog ─────────────────

export type BuiltinToolGroupId =
  | "memory"
  | "scheduler"
  | "a2a"
  | "report"
  | "media"
  | "imageGen"
  | "card"
  | "knowledge"
  | "paseoAdmin";

export interface EffectiveToolGroup {
  id: BuiltinToolGroupId;
  title: string;
  tools: string[];
  description: string;
}

export interface EffectiveToolCatalogInput {
  bot: BotConfig | null | undefined;
  spaceCaps?: SpaceCapabilitiesConfig | null;
  hasSpacePath: boolean;
  hasMediaPublisher: boolean;
  hasSendCard: boolean;
  hasGenerateImages: boolean;
  hasOpenImageStudio: boolean;
  hasPaseoAdmin: boolean;
  hasDispatchWorker?: boolean;
  hasKnowledgeDeps: boolean;
}

export interface EffectiveToolCatalog {
  /** Intersected policy (`bot.toolPolicy` ∩ `spaceCaps.builtin`, spaceCaps can only narrow). */
  policy: EffectiveToolPolicy;
  /** Intersected knowledge namespaces (`bot.knowledge.namespaces` ∩ `spaceCaps.knowledgeNamespaces`). */
  knowledgeNamespaces: string[];
  /** Exact active built-in tool names after policy, spaceCaps, runtime deps, and allow/deny filters. */
  tools: Set<string>;
  /** Non-empty active tool groups with aligned descriptions for TOOLS.md / system prompts. */
  groups: EffectiveToolGroup[];
}

export const MEMORY_TOOL_NAMES = ["im_memory_search", "im_memory_save", "im_memory_forget"] as const;
export const SCHEDULER_TOOL_NAMES = [
  "im_schedule_create",
  "im_schedule_list",
  "im_schedule_update",
  "im_schedule_toggle",
  "im_schedule_delete",
  "im_schedule_run",
] as const;
export const A2A_TOOL_NAMES = ["im_bots_list", "im_bot_ask"] as const;
export const REPORT_TOOL_NAMES = ["im_report_publish"] as const;
export const MEDIA_TOOL_NAMES = ["im_image_publish", "im_archive_publish"] as const;
export const IMAGE_GEN_TOOL_NAMES = ["im_image_generate", "im_image_studio_open"] as const;
export const CARD_TOOL_NAMES = ["im_card_send"] as const;
export const KNOWLEDGE_TOOL_NAMES = ["im_knowledge_search", "im_knowledge_read"] as const;
export const PASEO_ADMIN_TOOL_NAMES = [
  "im_paseo_overview",
  "im_paseo_project",
  "im_paseo_workspace",
  "im_paseo_plugin",
  "im_paseo_agent",
] as const;

/**
 * Compute the exact effective built-in tool catalog by intersecting:
 *   1) `bot.toolPolicy` profile & flags
 *   2) Space-level `capabilities.json` (can only narrow, never escalate)
 *   3) Runtime dependency availability (`hasSpacePath`, `hasMediaPublisher`, etc.)
 *   4) Explicit `allowedTools` / `deniedTools` lists
 *
 * Shared by tool registration (`tools.ts`), session prompt assembly (`memory.ts`),
 * and Space capability rendering (`space-config.ts`) so tool availability and prompt
 * instructions never drift.
 */
export function resolveEffectiveToolCatalog(input: EffectiveToolCatalogInput): EffectiveToolCatalog {
  const botConfig = resolveBotConfig(input.bot);
  const basePolicy = resolveEffectiveToolPolicy(botConfig);
  const spaceCaps = input.spaceCaps ?? null;

  const policy: EffectiveToolPolicy = spaceCaps
    ? {
        ...basePolicy,
        allowMemory: basePolicy.allowMemory && botConfig.memory.enabled && spaceCaps.builtin.memory,
        allowScheduler: basePolicy.allowScheduler && spaceCaps.builtin.scheduler,
        allowA2a: basePolicy.allowA2a && spaceCaps.builtin.a2a,
        allowKnowledge: basePolicy.allowKnowledge && botConfig.knowledge.enabled && spaceCaps.builtin.knowledge,
      }
    : basePolicy;

  const allowedBaseNamespaces = botConfig.knowledge.enabled ? botConfig.knowledge.namespaces : [];
  const isSafeKnowledgeNamespaceUri = (uri: string): boolean => {
    const trimmed = uri.trim();
    if (!trimmed || trimmed.includes("\0") || trimmed.includes("\\")) return false;
    if (/%2e%2e/i.test(trimmed)) return false;
    for (const seg of trimmed.split("/")) {
      if (seg === "..") return false;
      let decoded = seg;
      try {
        decoded = decodeURIComponent(seg);
      } catch {
        return false;
      }
      if (decoded === ".." || decoded.includes("/") || decoded.includes("\\")) return false;
    }
    return true;
  };
  const safeSpaceNamespaces = spaceCaps
    ? spaceCaps.knowledgeNamespaces.filter(isSafeKnowledgeNamespaceUri)
    : [];
  const knowledgeNamespaces = policy.allowKnowledge
    ? spaceCaps
      ? allowedBaseNamespaces.length > 0
        ? safeSpaceNamespaces.filter((ns) =>
            allowedBaseNamespaces.some((base) => {
              const b = base.replace(/\/+$/, "");
              const n = ns.replace(/\/+$/, "");
              return n === b || n.startsWith(`${b}/`);
            }),
          )
        : safeSpaceNamespaces
      : allowedBaseNamespaces
    : [];

  const denied = new Set(policy.deniedTools);
  const allowed = policy.allowedTools.length ? new Set(policy.allowedTools) : null;
  const isPermitted = (name: string): boolean => {
    if (denied.has(name)) return false;
    if (allowed && !allowed.has(name)) return false;
    return true;
  };

  const tools = new Set<string>();
  const groups: EffectiveToolGroup[] = [];

  const addGroup = (
    id: BuiltinToolGroupId,
    title: string,
    candidates: readonly string[],
    describe: (activeTools: readonly string[]) => string,
  ): void => {
    const active = candidates.filter(isPermitted);
    if (!active.length) return;
    for (const name of active) tools.add(name);
    groups.push({
      id,
      title,
      tools: active,
      description: describe(active),
    });
  };

  if (input.hasSpacePath && policy.allowMemory) {
    addGroup(
      "memory",
      "长期记忆",
      MEMORY_TOOL_NAMES,
      (active) => `使用 ${active.map((t) => `\`${t}\``).join(" / ")} 检索、沉淀或清理本机器人私域长期记忆。`,
    );
  }

  if (policy.allowScheduler) {
    const scopeHint =
      policy.profile === "ops_triage_readonly"
        ? "（当前为群聊只读排查模式：仅限当前会话，禁止跨群推送）"
        : "（缺省自动投递到当前群聊或私聊会话）";
    addGroup(
      "scheduler",
      "定时任务",
      SCHEDULER_TOOL_NAMES,
      (active) => `使用 ${active.map((t) => `\`${t}\``).join(" / ")} 全生命周期管理定时提醒与周期任务${scopeHint}。`,
    );
  }

  if (policy.allowA2a) {
    addGroup(
      "a2a",
      "同伴协作（A2A）",
      A2A_TOOL_NAMES,
      (active) => `使用 ${active.map((t) => `\`${t}\``).join(" / ")} 发现同伴机器人并委派专业问题。`,
    );
  }

  if (policy.allowReportPublish) {
    addGroup(
      "report",
      "单页 HTML 报告发布",
      REPORT_TOOL_NAMES,
      (active) => `使用 ${active.map((t) => `\`${t}\``).join(" / ")} 将脱敏单文件 HTML 报告归档并签发只读分享链接。`,
    );
  }

  if (input.hasMediaPublisher) {
    const mediaCandidates: string[] = ["im_image_publish"];
    if (input.hasSpacePath) mediaCandidates.push("im_archive_publish");
    addGroup(
      "media",
      "媒体托管与压缩包打包",
      mediaCandidates,
      (active) => `使用 ${active.map((t) => `\`${t}\``).join(" / ")} 托管 Space 内图片或打包 .zip 生成内置媒体直链。`,
    );
  }

  if (policy.allowImageGen) {
    const imgCandidates: string[] = [];
    if (input.hasGenerateImages) imgCandidates.push("im_image_generate");
    if (input.hasOpenImageStudio) imgCandidates.push("im_image_studio_open");
    if (imgCandidates.length) {
      addGroup(
        "imageGen",
        "Gemini 生图与交互式工作台",
        imgCandidates,
        (active) => `使用 ${active.map((t) => `\`${t}\``).join(" / ")} 调用隔离 Gemini 子 Agent 生图或发送生图工作台卡片。`,
      );
    }
  }

  if (input.hasSendCard) {
    addGroup(
      "card",
      "富媒体卡片推送",
      CARD_TOOL_NAMES,
      (active) => `使用 ${active.map((t) => `\`${t}\``).join(" / ")} 向当前 IM 会话主动发送结构化富媒体卡片。`,
    );
  }

  if (
    policy.allowKnowledge &&
    input.hasKnowledgeDeps &&
    knowledgeNamespaces.length > 0 &&
    botConfig.memory.backend === "openviking"
  ) {
    addGroup(
      "knowledge",
      "静态业务知识库检索",
      KNOWLEDGE_TOOL_NAMES,
      (active) =>
        `使用 ${active.map((t) => `\`${t}\``).join(" / ")} 检索已挂载的只读知识域（${knowledgeNamespaces.map((ns) => `\`${ns}\``).join("、")}）。`,
    );
  }

  if (policy.allowPaseoAdmin && input.hasPaseoAdmin) {
    const adminCandidates: string[] = [...PASEO_ADMIN_TOOL_NAMES];
    if (input.hasDispatchWorker) adminCandidates.push("im_dispatch_worker");
    addGroup(
      "paseoAdmin",
      "Paseo 宿主机与研发智能体管理",
      adminCandidates,
      (active) => `使用 ${active.map((t) => `\`${t}\``).join(" / ")} 管理 Paseo 项目、工作区、插件与研发智能体。`,
    );
  }

  return {
    policy,
    knowledgeNamespaces,
    tools,
    groups,
  };
}

// ── Report Slug & HTML Hygiene Validation ───────────────────────────────────

const REPORT_SLUG_RE = /^[a-z0-9][a-z0-9-]{1,48}$/;
const FORBIDDEN_REPORT_BACKLINK_RE = /href\s*=\s*["'][^"']*(?:\/p\/reports\/?(?:["'#?]|$)|\/login)/i;

export function validateReportSlug(slug: string): string {
  const clean = slug
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  if (!REPORT_SLUG_RE.test(clean)) {
    throw new Error("报告 slug 必须为 2–49 位小写英文、数字或短横线。");
  }
  return clean;
}

export function validateReportHtml(html: string): { ok: true } | { ok: false; reason: string } {
  if (!html.trim()) return { ok: false, reason: "HTML 内容不能为空。" };
  if (Buffer.byteLength(html, "utf8") > 2 * 1024 * 1024) {
    return { ok: false, reason: "单文件 HTML 报告超过 2 MB 上限。" };
  }
  if (FORBIDDEN_REPORT_BACKLINK_RE.test(html)) {
    return { ok: false, reason: "独立访客报告严禁包含返回管理后台登录页或报告索引首页的链接。" };
  }
  return { ok: true };
}

// ── HITL Permission Risk Classification ─────────────────────────────────────

export type PermissionRiskLevel = "low" | "medium" | "high";

export interface PermissionRiskAssessment {
  level: PermissionRiskLevel;
  badge: string;
  reasons: string[];
}

const HIGH_RISK_CMD_RE =
  /\b(rm\s+-rf|sudo|mkfs|dd\s+if=|git\s+push|git\s+reset\s+--hard|DROP\s+TABLE|DELETE\s+FROM|TRUNCATE|curl\s+.*(?:-X\s*(?:POST|PUT|DELETE)|--data|-d\b))/i;

const MEDIUM_RISK_CMD_RE = /\b(write|edit|patch|bash|exec|shell|terminal|install|deploy|publish|restart|kill|mv|cp|chmod)\b/i;

export function classifyPermissionRisk(input: {
  kind?: string;
  name?: string;
  title?: string;
  description?: string;
  rawInput?: unknown;
}): PermissionRiskAssessment {
  const haystack = [
    input.kind ?? "",
    input.name ?? "",
    input.title ?? "",
    input.description ?? "",
    typeof input.rawInput === "string" ? input.rawInput : JSON.stringify(input.rawInput ?? ""),
  ].join("\n");

  const reasons: string[] = [];
  if (HIGH_RISK_CMD_RE.test(haystack)) {
    reasons.push("命中高危写/外发/破坏性命令特征");
    return { level: "high", badge: "🔴 高风险", reasons };
  }
  if (MEDIUM_RISK_CMD_RE.test(haystack)) {
    reasons.push("涉及文件修改或命令执行");
    return { level: "medium", badge: "🟠 中风险", reasons };
  }
  return { level: "low", badge: "🟢 低风险", reasons: ["只读或常规工具调用"] };
}
