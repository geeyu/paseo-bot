/**
 * Read-only deterministic Git gate probe (`execFile("git", ...)` only, zero shell interpolation).
 *
 * Produces objective repo facts used by Tier-0 classification and P0-4/P0-5 guardrails:
 *   - Working tree dirty files (`git status --porcelain`)
 *   - Diff statistics & changed file/line counts
 *   - Unmerged commits ahead of upstream/base
 *   - Deleted or newly skipped test detection
 *   - Deterministic `progressFp` fingerprint for stall detection
 *   - `canSafeArchive` boolean for P0-5 dirty-space archive protection
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const DEFAULT_GIT_TIMEOUT_MS = 8_000;

export interface GitDeltaReport {
  isGitRepo: boolean;
  head: string | null;
  branch: string | null;
  dirtyFiles: string[];
  diffStat: string;
  changedFiles: string[];
  changedFilesCount: number;
  changedLinesCount: number;
  unmergedCommits: number;
  deletedOrSkippedTests: string[];
  progressFp: string;
  canSafeArchive: boolean;
}

export interface GitCommandRunner {
  (args: readonly string[], cwd: string, timeoutMs: number): Promise<{ stdout: string; stderr: string }>;
}

const defaultGitRunner: GitCommandRunner = async (args, cwd, timeoutMs) => {
  const res = await execFileAsync("git", [...args], {
    cwd,
    timeout: timeoutMs,
    maxBuffer: 4 * 1024 * 1024,
  });
  return { stdout: String(res.stdout ?? ""), stderr: String(res.stderr ?? "") };
};

const TEST_FILE_RE = /(?:^|\/)(?:tests?|__tests__|spec)\/|(?:\.(?:test|spec)\.[cm]?[jt]sx?|_test\.go|_test\.py)$/i;
const SKIPPED_TEST_LINE_RE =
  /^\+(?!\+\+).*(?:\b(?:it|test|describe|suite|context)\.skip\s*\(|\b(?:xit|xtest|xdescribe)\s*\(|\bt\.Skip(?:Now|f)?\s*\(|\b(?:skip|todo)\s*:\s*true\b|@pytest\.mark\.skip\b|@unittest\.skip\b)/i;

function parsePorcelainStatus(stdout: string): { dirtyFiles: string[]; deletedTestFiles: string[] } {
  const dirtyFiles: string[] = [];
  const deletedTestFiles: string[] = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    if (!rawLine || rawLine.length < 4) continue;
    const status = rawLine.slice(0, 2);
    let filePath = rawLine.slice(3).trim();
    const arrow = filePath.indexOf(" -> ");
    if (arrow >= 0) filePath = filePath.slice(arrow + 4).trim();
    filePath = filePath.replace(/^"|"$/g, "");
    if (!filePath) continue;
    dirtyFiles.push(filePath);
    if (status.includes("D") && TEST_FILE_RE.test(filePath)) {
      deletedTestFiles.push(`deleted:${filePath}`);
    }
  }
  return { dirtyFiles, deletedTestFiles };
}

function parseNumstat(stdout: string): { files: string[]; totalLines: number } {
  const files: string[] = [];
  let totalLines = 0;
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const parts = line.split("\t");
    if (parts.length < 3) continue;
    const added = parts[0] === "-" ? 0 : Number.parseInt(parts[0]!, 10);
    const deleted = parts[1] === "-" ? 0 : Number.parseInt(parts[1]!, 10);
    const filePath = parts.slice(2).join("\t").trim();
    if (filePath) files.push(filePath);
    if (Number.isFinite(added)) totalLines += Math.max(0, added);
    if (Number.isFinite(deleted)) totalLines += Math.max(0, deleted);
  }
  return { files, totalLines };
}

function scanDiffForDeletedOrSkippedTests(diffText: string): string[] {
  const hits = new Set<string>();
  let currentFile = "";
  let currentIsTestFile = false;
  for (const line of diffText.split(/\r?\n/)) {
    if (line.startsWith("diff --git ")) {
      const match = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
      currentFile = match?.[2] ?? match?.[1] ?? "";
      currentIsTestFile = TEST_FILE_RE.test(currentFile);
      continue;
    }
    if (line.startsWith("deleted file mode ") && currentFile && currentIsTestFile) {
      hits.add(`deleted:${currentFile}`);
      continue;
    }
    if (currentIsTestFile && SKIPPED_TEST_LINE_RE.test(line)) {
      hits.add(`skipped:${currentFile}`);
    }
  }
  return [...hits];
}

function computeProgressFp(head: string | null, dirtyFiles: readonly string[], diffStat: string): string {
  return createHash("sha256")
    .update(JSON.stringify({ head: head ?? "", dirty: [...dirtyFiles].sort(), stat: diffStat.trim() }))
    .digest("hex")
    .slice(0, 16);
}

/** Probe a local directory with read-only git commands and produce a structured `GitDeltaReport`. */
export async function probeGitDelta(
  cwd: string,
  options?: {
    baseRef?: string;
    timeoutMs?: number;
    runner?: GitCommandRunner;
  },
): Promise<GitDeltaReport> {
  const runner = options?.runner ?? defaultGitRunner;
  const timeoutMs = options?.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS;

  const nonGitFallback = (): GitDeltaReport => ({
    isGitRepo: false,
    head: null,
    branch: null,
    dirtyFiles: [],
    diffStat: "",
    changedFiles: [],
    changedFilesCount: 0,
    changedLinesCount: 0,
    unmergedCommits: 0,
    deletedOrSkippedTests: [],
    progressFp: computeProgressFp(null, [], ""),
    canSafeArchive: true,
  });

  if (!cwd?.trim() || (!options?.runner && !existsSync(cwd))) {
    return nonGitFallback();
  }

  const runSafe = async (args: readonly string[]): Promise<string | null> => {
    try {
      const res = await runner(args, cwd, timeoutMs);
      return res.stdout;
    } catch {
      return null;
    }
  };

  const inside = (await runSafe(["rev-parse", "--is-inside-work-tree"]))?.trim();
  if (inside !== "true") {
    return nonGitFallback();
  }

  const [headRaw, branchRaw, statusRaw, worktreeStatRaw, worktreeNumstatRaw, worktreeDiffRaw] = await Promise.all([
    runSafe(["rev-parse", "--short=12", "HEAD"]),
    runSafe(["rev-parse", "--abbrev-ref", "HEAD"]),
    runSafe(["status", "--porcelain=v1", "-uall"]),
    runSafe(["diff", "--no-ext-diff", "--no-color", "HEAD", "--stat"]),
    runSafe(["diff", "--no-ext-diff", "--no-color", "HEAD", "--numstat"]),
    runSafe(["diff", "--no-ext-diff", "--no-color", "--src-prefix=a/", "--dst-prefix=b/", "HEAD", "--unified=0"]),
  ]);

  const head = headRaw?.trim() || null;
  const branch = branchRaw?.trim() || null;
  const { dirtyFiles, deletedTestFiles } = parsePorcelainStatus(statusRaw ?? "");

  // Determine base ref for unmerged commits & branch diff (explicit baseRef > @{upstream} > origin/main > main > master).
  let resolvedBase: string | null = null;
  const candidateBases = [
    ...(options?.baseRef?.trim() ? [options.baseRef.trim()] : []),
    "@{upstream}",
    "origin/main",
    "main",
    "master",
  ];
  for (const ref of candidateBases) {
    if (ref === branch) continue;
    const verified = await runSafe(["rev-parse", "--verify", "--quiet", ref]);
    if (verified && verified.trim()) {
      resolvedBase = ref;
      break;
    }
  }

  let unmergedCommits = 0;
  let commitStatRaw = "";
  let commitNumstatRaw = "";
  let commitDiffRaw = "";
  if (resolvedBase) {
    const countRaw = await runSafe(["rev-list", "--count", `${resolvedBase}..HEAD`]);
    const parsedCount = countRaw ? Number.parseInt(countRaw.trim(), 10) : 0;
    if (Number.isFinite(parsedCount) && parsedCount > 0) {
      unmergedCommits = parsedCount;
      const [cStat, cNumstat, cDiff] = await Promise.all([
        runSafe(["diff", "--no-ext-diff", "--no-color", "--stat", `${resolvedBase}...HEAD`]),
        runSafe(["diff", "--no-ext-diff", "--no-color", "--numstat", `${resolvedBase}...HEAD`]),
        runSafe(["diff", "--no-ext-diff", "--no-color", "--src-prefix=a/", "--dst-prefix=b/", "--unified=0", `${resolvedBase}...HEAD`]),
      ]);
      commitStatRaw = cStat ?? "";
      commitNumstatRaw = cNumstat ?? "";
      commitDiffRaw = cDiff ?? "";
    }
  }

  const wtNum = parseNumstat(worktreeNumstatRaw ?? "");
  const cmNum = parseNumstat(commitNumstatRaw);
  const changedFileSet = new Set<string>([...dirtyFiles, ...wtNum.files, ...cmNum.files]);
  const changedFiles = [...changedFileSet];
  const changedLinesCount = wtNum.totalLines + cmNum.totalLines;

  const deletedOrSkippedSet = new Set<string>([
    ...deletedTestFiles,
    ...scanDiffForDeletedOrSkippedTests(worktreeDiffRaw ?? ""),
    ...scanDiffForDeletedOrSkippedTests(commitDiffRaw),
  ]);

  const diffStat = [worktreeStatRaw?.trim(), commitStatRaw.trim()].filter(Boolean).join("\n---\n");
  const progressFp = computeProgressFp(head, dirtyFiles, diffStat);
  const canSafeArchive = dirtyFiles.length === 0 && unmergedCommits === 0;

  return {
    isGitRepo: true,
    head,
    branch,
    dirtyFiles,
    diffStat,
    changedFiles,
    changedFilesCount: changedFiles.length,
    changedLinesCount,
    unmergedCommits,
    deletedOrSkippedTests: [...deletedOrSkippedSet],
    progressFp,
    canSafeArchive,
  };
}
