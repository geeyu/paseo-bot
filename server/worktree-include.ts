/**
 * Safe `.worktreeinclude` file propagation on `worktree.create.after`.
 *
 * Security & performance invariants:
 *   - Skips completely when `worktree.untrusted === true` (fork PR supply-chain protection).
 *   - Rejects absolute paths, `..` traversal, `.git` entries, and ANY symlink along source or target.
 *   - Verifies `realpath` containment inside `sourceCheckout` and `worktree.path`.
 *   - Prunes traversal to each rule's static prefix directory, ignores heavy build directories
 *     (`node_modules`, `target`, `dist`, `build`, `.venv`, `vendor`, `.next`, `.cache`),
 *     enforces a 3s scan budget + 10,000 visited-node cap, and copies with `COPYFILE_EXCL`.
 */
import { constants as fsConstants, existsSync } from "node:fs";
import { copyFile, lstat, mkdir, readdir, readFile, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";

export const WORKTREE_INCLUDE_FILENAME = ".worktreeinclude";
const DEFAULT_MAX_FILES = 200;
const DEFAULT_MAX_FILE_BYTES = 10 * 1024 * 1024; // 10 MB
const DEFAULT_MAX_DURATION_MS = 3_000;
const DEFAULT_MAX_VISITED_NODES = 10_000;

const IGNORED_DIRS = new Set([
  ".git",
  "node_modules",
  "target",
  "dist",
  "build",
  ".venv",
  "venv",
  "vendor",
  ".next",
  ".nuxt",
  ".cache",
  "__pycache__",
]);

export interface WorktreeIncludeInput {
  path: string;
  sourceCheckout: string;
  untrusted?: boolean;
}

export interface WorktreeIncludeResult {
  copied: string[];
  skipped: Array<{ path: string; reason: string }>;
}

interface ParsedRule {
  negated: boolean;
  raw: string;
  regex: RegExp;
  /** Static leading directory prefix with no glob metacharacters (`""` for repo root). */
  prefixDir: string;
  /** Maximum depth relative to `prefixDir` to scan (`Infinity` when `**` is present). */
  maxDepth: number;
  hasGlob: boolean;
}

function globToRegExp(pattern: string): RegExp {
  const normalized = pattern.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  let regexStr = "^";
  let i = 0;
  while (i < normalized.length) {
    const ch = normalized[i]!;
    if (ch === "*") {
      if (normalized[i + 1] === "*") {
        const after = normalized[i + 2];
        if (after === "/") {
          regexStr += "(?:.*/)?";
          i += 3;
          continue;
        }
        regexStr += ".*";
        i += 2;
        continue;
      }
      regexStr += "[^/]*";
      i += 1;
      continue;
    }
    if (ch === "?") {
      regexStr += "[^/]";
      i += 1;
      continue;
    }
    if (/[.+^${}()|[\]\\]/.test(ch)) {
      regexStr += `\\${ch}`;
    } else {
      regexStr += ch;
    }
    i += 1;
  }
  regexStr += "(?:/.*)?$";
  return new RegExp(regexStr);
}

function analyzeRuleScope(normalized: string): { prefixDir: string; maxDepth: number; hasGlob: boolean } {
  const trimmed = normalized.replace(/^\/+|\/+$/g, "");
  const segments = trimmed.split("/").filter(Boolean);
  const hasGlob = /[*?]/.test(trimmed);
  if (!hasGlob) {
    return { prefixDir: trimmed, maxDepth: 8, hasGlob: false };
  }
  const staticPrefix: string[] = [];
  let firstWildIdx = segments.length;
  for (let i = 0; i < segments.length; i += 1) {
    if (/[*?]/.test(segments[i]!)) {
      firstWildIdx = i;
      break;
    }
    staticPrefix.push(segments[i]!);
  }
  const remainder = segments.slice(firstWildIdx);
  const hasDoubleStar = remainder.some((seg) => seg.includes("**"));
  // If remainder is e.g. `*.local.json` (1 segment, no **), maxDepth from prefixDir is 0 (only files directly inside prefixDir).
  const maxDepth = hasDoubleStar ? 8 : Math.max(0, remainder.length - 1);
  return {
    prefixDir: staticPrefix.join("/"),
    maxDepth,
    hasGlob: true,
  };
}

/** Parse `.worktreeinclude` rules (ignores blanks & `#` comments, rejects unsafe absolute/`..`/`.git` lines). */
export function parseWorktreeIncludeRules(content: string): {
  rules: ParsedRule[];
  rejected: Array<{ pattern: string; reason: string }>;
} {
  const rules: ParsedRule[] = [];
  const rejected: Array<{ pattern: string; reason: string }> = [];

  for (const rawLine of content.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const negated = trimmed.startsWith("!");
    const pattern = (negated ? trimmed.slice(1) : trimmed).trim();
    if (!pattern) continue;

    const normalized = pattern.replace(/\\/g, "/");
    if (
      isAbsolute(pattern) ||
      normalized.startsWith("/") ||
      /^[A-Za-z]:/.test(normalized) ||
      normalized.split("/").some((seg) => seg === ".." || seg === ".git")
    ) {
      rejected.push({ pattern: trimmed, reason: "unsafe_pattern" });
      continue;
    }
    const scope = analyzeRuleScope(normalized);
    rules.push({
      negated,
      raw: normalized,
      regex: globToRegExp(normalized),
      ...scope,
    });
  }
  return { rules, rejected };
}

function matchesRules(relPosix: string, rules: readonly ParsedRule[]): boolean {
  let matched = false;
  for (const rule of rules) {
    if (rule.regex.test(relPosix)) {
      matched = !rule.negated;
    }
  }
  return matched;
}

function isInsideRoot(rootReal: string, candidateReal: string): boolean {
  const rel = relative(rootReal, candidateReal);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

async function hasSymlinkComponent(rootDir: string, relPath: string): Promise<boolean> {
  const parts = relPath.split("/").filter(Boolean);
  let cursor = rootDir;
  for (const part of parts) {
    cursor = join(cursor, part);
    try {
      const st = await lstat(cursor);
      if (st.isSymbolicLink()) return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
      return true;
    }
  }
  return false;
}

async function collectCandidateFiles(
  sourceReal: string,
  rules: readonly ParsedRule[],
  limits: { maxFiles: number; deadlineMs: number; maxVisitedNodes: number },
  skipped: Array<{ path: string; reason: string }>,
): Promise<string[]> {
  const positiveRules = rules.filter((r) => !r.negated);
  if (positiveRules.length === 0) return [];

  const results: string[] = [];
  const seen = new Set<string>();
  let visitedNodes = 0;
  let budgetExceededRecorded = false;

  const isOverBudget = (): boolean => {
    if (results.length >= limits.maxFiles) return true;
    if (visitedNodes >= limits.maxVisitedNodes || Date.now() >= limits.deadlineMs) {
      if (!budgetExceededRecorded) {
        budgetExceededRecorded = true;
        skipped.push({ path: WORKTREE_INCLUDE_FILENAME, reason: "budget_exceeded" });
      }
      return true;
    }
    return false;
  };

  const walkDir = async (relDir: string, depth: number, maxDepth: number): Promise<void> => {
    if (depth > maxDepth || isOverBudget()) return;
    if (relDir && (await hasSymlinkComponent(sourceReal, relDir))) {
      skipped.push({ path: relDir, reason: "symlink_rejected" });
      return;
    }
    const absDir = relDir ? join(sourceReal, relDir) : sourceReal;
    let entries;
    try {
      entries = await readdir(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (isOverBudget()) break;
      visitedNodes += 1;
      if (IGNORED_DIRS.has(entry.name)) continue;
      const relPosix = relDir ? `${relDir}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) {
        if (matchesRules(relPosix, rules)) {
          skipped.push({ path: relPosix, reason: "symlink_rejected" });
        }
        continue;
      }
      if (entry.isDirectory()) {
        if (depth < maxDepth) {
          await walkDir(relPosix, depth + 1, maxDepth);
        }
        continue;
      }
      if (entry.isFile() && matchesRules(relPosix, rules) && !seen.has(relPosix)) {
        seen.add(relPosix);
        results.push(relPosix);
      }
    }
  };

  // Deduplicate static prefix scan roots (`prefixDir -> max(maxDepth)`), avoiding redundant full-tree walks.
  const scanRoots = new Map<string, number>();

  for (const rule of positiveRules) {
    if (isOverBudget()) break;
    if (!rule.hasGlob) {
      const relPosix = rule.raw.replace(/\/+$/, "");
      if (!matchesRules(relPosix, rules)) continue;
      if (await hasSymlinkComponent(sourceReal, relPosix)) {
        skipped.push({ path: relPosix, reason: "symlink_rejected" });
        continue;
      }
      try {
        visitedNodes += 1;
        const st = await lstat(join(sourceReal, relPosix));
        if (st.isDirectory()) {
          const prev = scanRoots.get(relPosix) ?? -1;
          if (rule.maxDepth > prev) scanRoots.set(relPosix, rule.maxDepth);
        } else if (st.isFile() && !seen.has(relPosix)) {
          seen.add(relPosix);
          results.push(relPosix);
        }
      } catch {
        // Missing optional include entry is fine.
      }
      continue;
    }

    const prev = scanRoots.get(rule.prefixDir) ?? -1;
    if (rule.maxDepth > prev) scanRoots.set(rule.prefixDir, rule.maxDepth);
  }

  for (const [prefixDir, maxDepth] of scanRoots.entries()) {
    if (isOverBudget()) break;
    await walkDir(prefixDir, 0, maxDepth);
  }

  return results;
}

/** Copy `.worktreeinclude` entries safely from `sourceCheckout` into the newly created worktree `path`. */
export async function applyWorktreeInclude(
  worktree: WorktreeIncludeInput,
  options?: {
    maxFiles?: number;
    maxFileBytes?: number;
    maxDurationMs?: number;
    maxVisitedNodes?: number;
    log?: (level: "info" | "warn" | "error", message: string) => void;
  },
): Promise<WorktreeIncludeResult> {
  const skipped: Array<{ path: string; reason: string }> = [];
  const copied: string[] = [];

  if (worktree.untrusted) {
    skipped.push({ path: WORKTREE_INCLUDE_FILENAME, reason: "untrusted_worktree" });
    return { copied, skipped };
  }
  if (!worktree.sourceCheckout?.trim() || !worktree.path?.trim()) {
    return { copied, skipped };
  }

  const sourceRoot = resolve(worktree.sourceCheckout);
  const destRoot = resolve(worktree.path);
  if (sourceRoot === destRoot || !existsSync(sourceRoot) || !existsSync(destRoot)) {
    return { copied, skipped };
  }

  const includeFile = join(sourceRoot, WORKTREE_INCLUDE_FILENAME);
  if (!existsSync(includeFile)) {
    return { copied, skipped };
  }
  const includeStat = await lstat(includeFile).catch(() => null);
  if (!includeStat || includeStat.isSymbolicLink() || !includeStat.isFile()) {
    skipped.push({ path: WORKTREE_INCLUDE_FILENAME, reason: "invalid_include_file" });
    return { copied, skipped };
  }

  const [sourceReal, destReal] = await Promise.all([realpath(sourceRoot), realpath(destRoot)]);
  const content = await readFile(includeFile, "utf8");
  const { rules, rejected } = parseWorktreeIncludeRules(content);
  for (const r of rejected) {
    skipped.push({ path: r.pattern, reason: r.reason });
  }

  const maxFiles = options?.maxFiles ?? DEFAULT_MAX_FILES;
  const maxFileBytes = options?.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
  const deadlineMs = Date.now() + (options?.maxDurationMs ?? DEFAULT_MAX_DURATION_MS);
  const maxVisitedNodes = options?.maxVisitedNodes ?? DEFAULT_MAX_VISITED_NODES;

  const candidates = await collectCandidateFiles(
    sourceReal,
    rules,
    { maxFiles, deadlineMs, maxVisitedNodes },
    skipped,
  );

  for (const relPosix of candidates) {
    if (Date.now() >= deadlineMs) {
      skipped.push({ path: relPosix, reason: "budget_exceeded" });
      break;
    }
    if (await hasSymlinkComponent(sourceReal, relPosix)) {
      skipped.push({ path: relPosix, reason: "symlink_rejected" });
      continue;
    }
    const srcAbs = join(sourceReal, relPosix);
    const srcReal = await realpath(srcAbs).catch(() => null);
    if (!srcReal || !isInsideRoot(sourceReal, srcReal)) {
      skipped.push({ path: relPosix, reason: "outside_source_containment" });
      continue;
    }
    const st = await lstat(srcReal).catch(() => null);
    if (!st || !st.isFile() || st.isSymbolicLink()) {
      skipped.push({ path: relPosix, reason: "not_regular_file" });
      continue;
    }
    if (st.size > maxFileBytes) {
      skipped.push({ path: relPosix, reason: "file_too_large" });
      continue;
    }

    const destAbs = resolve(destReal, relPosix);
    if (!isInsideRoot(destReal, destAbs)) {
      skipped.push({ path: relPosix, reason: "outside_dest_containment" });
      continue;
    }
    if (await hasSymlinkComponent(destReal, relPosix)) {
      skipped.push({ path: relPosix, reason: "dest_symlink_rejected" });
      continue;
    }
    if (existsSync(destAbs)) {
      skipped.push({ path: relPosix, reason: "already_exists" });
      continue;
    }

    await mkdir(dirname(destAbs), { recursive: true });
    try {
      await copyFile(srcReal, destAbs, fsConstants.COPYFILE_EXCL);
      copied.push(relPosix);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") {
        skipped.push({ path: relPosix, reason: "already_exists" });
      } else {
        throw err;
      }
    }
  }

  if (copied.length > 0) {
    options?.log?.("info", `[worktreeinclude] 已安全复制 ${copied.length} 个本地文件至新 worktree`);
  }
  return { copied, skipped };
}
