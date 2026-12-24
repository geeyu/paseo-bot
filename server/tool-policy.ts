/**
 * Deterministic Tool Policy & Capability Guardrails (Policy Enforcement Point).
 *
 * Replaces prompt-only rules with hard code-level validation for:
 *   - Per-bot capability scoping (standard / ops_triage_readonly / personal_admin / custom)
 *   - Read-only SQL lexical gate
 *   - Report slug & single-file HTML hygiene validation (no admin/login backlink exposure)
 *   - HITL permission risk classification (low / medium / high)
 */
import type { AgentToolDefinition } from "@getpaseo/plugin/server";
import type { BotConfig, BotToolPolicyConfig } from "../shared/config.ts";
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

// ── Deterministic Read-Only SQL Gate ────────────────────────────────────────

const FORBIDDEN_SQL_KEYWORDS_RE =
  /\b(INSERT|UPDATE|DELETE|REPLACE|DROP|ALTER|TRUNCATE|CREATE|GRANT|REVOKE|RENAME|CALL|EXEC|EXECUTE|SET|LOCK|UNLOCK|LOAD_FILE|INTO\s+OUTFILE|INTO\s+DUMPFILE|HANDLER|PREPARE|DEALLOCATE)\b/i;

const ALLOWED_SQL_START_RE = /^(SELECT|SHOW|DESCRIBE|DESC|EXPLAIN|WITH)\b/i;

/**
 * Single-pass left-to-right lexical scanner replacing string literals and comments
 * cleanly so comment tokens inside quotes (`'--'`, `'#'`, `'/*'`) cannot swallow
 * subsequent SQL statements or clauses.
 */
function stripSqlCommentsAndLiterals(sql: string): string {
  let out = "";
  let i = 0;
  const n = sql.length;
  while (i < n) {
    const ch = sql[i]!;
    const next = sql[i + 1];
    // Single-quoted or double-quoted string literal (handles \' and doubled quotes)
    if (ch === "'" || ch === '"') {
      const quote = ch;
      out += quote === "'" ? "''" : '""';
      i += 1;
      while (i < n) {
        if (sql[i] === "\\") {
          i += 2;
          continue;
        }
        if (sql[i] === quote) {
          if (sql[i + 1] === quote) {
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    // Backtick-quoted identifier
    if (ch === "`") {
      let ident = "`";
      i += 1;
      while (i < n) {
        ident += sql[i]!;
        if (sql[i] === "`") {
          if (sql[i + 1] === "`") {
            ident += "`";
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        i += 1;
      }
      out += ident;
      continue;
    }
    // Block comment /* ... */
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < n && !(sql[i] === "*" && sql[i + 1] === "/")) i += 1;
      i += 2;
      out += " ";
      continue;
    }
    // Line comments: -- ... or # ...
    if ((ch === "-" && next === "-") || ch === "#") {
      while (i < n && sql[i] !== "\n") i += 1;
      out += " ";
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

export function validateReadOnlySql(sql: string): { ok: true; normalized: string } | { ok: false; reason: string } {
  const trimmed = sql.trim().replace(/;\s*$/, "");
  if (!trimmed) return { ok: false, reason: "SQL 不能为空。" };
  if (/\/\*!/.test(trimmed)) {
    return { ok: false, reason: "禁止在只读 SQL 中使用 MySQL 可执行条件注释（/*! ... */）。" };
  }
  const stripped = stripSqlCommentsAndLiterals(trimmed).trim();
  if (stripped.includes(";")) {
    return { ok: false, reason: "禁止多语句拼接执行（检测到多余分号）。" };
  }
  if (!ALLOWED_SQL_START_RE.test(stripped)) {
    return { ok: false, reason: "仅允许只读查询语句（SELECT / SHOW / DESCRIBE / EXPLAIN / WITH）。" };
  }
  const forbidden = FORBIDDEN_SQL_KEYWORDS_RE.exec(stripped);
  if (forbidden) {
    return { ok: false, reason: `SQL 包含被禁止的写/管理关键字：${forbidden[1]!.toUpperCase()}。` };
  }
  return { ok: true, normalized: trimmed };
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
