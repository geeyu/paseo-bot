/**
 * Tier-0 Deterministic 6-State Turn Classifier (~60-line short-circuit core).
 *
 * Pure, side-effect-free classification over objective runtime & Git facts:
 *   1. BLOCKED_ON_HUMAN   — waiting_permission / waiting_input / NEED_HUMAN (NEVER inject input)
 *   2. ACTIVE_WORKING     — running within silent_timeout_min (stay quiet)
 *   3. VERIFIED_DONE / spawn_evaluator — evaluated BEFORE nudgeCount meltdown so a clean final-nudge
 *      completion is never misclassified as STALLED_MELTDOWN
 *   4. STALLED_MELTDOWN   — exceeded max_stalls / max_nudges / silent timeout with zero delta
 *   5. AUTO_RETRY_OR_EVAL — fake-done / non-zero exit code auto-nudge OR high-risk Evaluator
 *   6. MANAGER_TRIAGE     — ambiguous grey area -> wake manager with <=500-token brief (queued)
 */
import type { OrchestrationPolicy } from "../shared/orchestration-policy.ts";
import type { GitDeltaReport } from "./git-gate.ts";

export type WorkerSignalTag = "DONE" | "NEED_HUMAN" | "BLOCKED" | "PROGRESS" | "UNKNOWN";

export type Tier0Classification =
  | "BLOCKED_ON_HUMAN"
  | "ACTIVE_WORKING"
  | "STALLED_MELTDOWN"
  | "VERIFIED_DONE"
  | "AUTO_RETRY_OR_EVAL"
  | "MANAGER_TRIAGE";

export type Tier0Action =
  | "escalate_human"
  | "noop"
  | "meltdown_triage"
  | "complete_and_coalesce"
  | "auto_retry"
  | "spawn_evaluator"
  | "wake_manager";

export interface ManagedTurnFacts {
  agentId: string;
  taskRef?: string | null;
  agentStatus: "running" | "idle" | "error" | "closed" | "waiting_permission" | "waiting_input";
  outcomeKind?: "completed" | "failed" | "canceled";
  signalTag?: WorkerSignalTag;
  silentSec: number;
  nudgeCount: number;
  stallCount: number;
  progressChanged: boolean;
  expectsCodeChange: boolean;
  gitDelta?: GitDeltaReport | null;
  /** Last shell/tool execution exit code observed during this turn (null/undefined if none). */
  lastExecExitCode?: number | null;
  labels?: Readonly<Record<string, string>>;
  lastMessagePreview?: string;
  errorMessage?: string | null;
}

export interface Tier0Decision {
  state: Tier0Classification;
  action: Tier0Action;
  priority: "P0" | "P1" | "P2";
  needsEvaluator: boolean;
  highRiskReasons: string[];
  reason: string;
  retryPrompt?: string;
}

/** Extract standardized tail status marker from worker output (supports both `[PASEO_*]` and plain `[*]` forms). */
export function extractWorkerSignalTag(text?: string | null): WorkerSignalTag {
  if (!text?.trim()) return "UNKNOWN";
  const tail = text.trim().slice(-600);
  // 1. Explicit protocol markers first (highest precision; NEED_HUMAN / BLOCKED take precedence over DONE).
  if (/(?:^|\s|\[)(?:PASEO_)?(?:NEED_HUMAN|NEEDS_HUMAN)(?:\]|\s|:|：|$)/i.test(tail)) {
    return "NEED_HUMAN";
  }
  if (/(?:^|\s|\[)(?:PASEO_)?BLOCKED(?:\]|\s|:|：|$)/i.test(tail)) {
    return "BLOCKED";
  }
  if (/(?:^|\s|\[)(?:PASEO_)?(?:DONE|COMPLETED)(?:\]|\s|:|：|$)/i.test(tail)) {
    return "DONE";
  }
  if (/(?:^|\s|\[)(?:PASEO_)?(?:PROGRESS|IN_PROGRESS)(?:\]|\s|:|：|$)/i.test(tail)) {
    return "PROGRESS";
  }
  // 2. Natural-language Chinese fallback markers (guarded against negated forms).
  if (/(?<!无|不|无需|不用)(?:需要人工|等待人类确认|请人工确认)/.test(tail)) {
    return "NEED_HUMAN";
  }
  if (/(?<!未|没有|并未)(?:已阻塞|无法继续)/.test(tail)) {
    return "BLOCKED";
  }
  if (
    /(?<!未|尚未|没有|并未|仍未)(?:已完成|任务完成)(?=[\s，。；：！!.,;:）)】\]]|$|全部|所有|本次|验收|修改|修复|测试)/.test(
      tail,
    )
  ) {
    return "DONE";
  }
  if (/(?:^|\s|\[)(?:进行中)(?:\]|\s|:|：|$)/.test(tail)) {
    return "PROGRESS";
  }
  return "UNKNOWN";
}

/** Detect P1 high-risk verification triggers deterministically from GitDelta + labels. */
export function evaluateHighRiskTriggers(
  facts: Pick<ManagedTurnFacts, "gitDelta" | "labels">,
  policy: OrchestrationPolicy,
): string[] {
  const reasons: string[] = [];
  const delta = facts.gitDelta;
  const labels = facts.labels ?? {};

  if (labels["risk"] === "high" || labels["paseo.risk"] === "high" || labels["risk:high"] === "true") {
    reasons.push("label:risk=high");
  }
  if (!delta || !delta.isGitRepo) return reasons;

  if (delta.changedFilesCount >= policy.highRiskFilesThreshold) {
    reasons.push(`files=${delta.changedFilesCount}>=${policy.highRiskFilesThreshold}`);
  }
  if (delta.changedLinesCount >= policy.highRiskLinesThreshold) {
    reasons.push(`lines=${delta.changedLinesCount}>=${policy.highRiskLinesThreshold}`);
  }
  if (delta.deletedOrSkippedTests.length > 0) {
    reasons.push(`deleted_or_skipped_tests=${delta.deletedOrSkippedTests.slice(0, 3).join(",")}`);
  }
  const lowerPatterns = policy.sensitivePathPatterns.map((p) => p.toLowerCase());
  const sensitiveHits = delta.changedFiles.filter((file) => {
    const lower = file.toLowerCase();
    return lowerPatterns.some((pattern) => lower.includes(pattern));
  });
  if (sensitiveHits.length > 0) {
    reasons.push(`sensitive_paths=${sensitiveHits.slice(0, 3).join(",")}`);
  }
  return reasons;
}

/** Deterministic 6-state Tier-0 turn classifier. */
export function classifyManagedTurn(facts: ManagedTurnFacts, policy: OrchestrationPolicy): Tier0Decision {
  const signal = facts.signalTag ?? extractWorkerSignalTag(facts.lastMessagePreview);
  const silentBudgetSec = policy.silentTimeoutMin * 60;

  // 1. BLOCKED_ON_HUMAN: never inject input when waiting on human approval/clarification.
  if (
    facts.agentStatus === "waiting_permission" ||
    facts.agentStatus === "waiting_input" ||
    signal === "NEED_HUMAN"
  ) {
    return {
      state: "BLOCKED_ON_HUMAN",
      action: "escalate_human",
      priority: "P2",
      needsEvaluator: false,
      highRiskReasons: [],
      reason: `Worker 等待人工确认（status=${facts.agentStatus}, signal=${signal}），禁止自动注入输入。`,
    };
  }

  // 2. ACTIVE_WORKING: actively running within silence budget -> stay completely quiet.
  if (facts.agentStatus === "running" && facts.silentSec <= silentBudgetSec) {
    return {
      state: "ACTIVE_WORKING",
      action: "noop",
      priority: "P1",
      needsEvaluator: false,
      highRiskReasons: [],
      reason: `Worker 正常运行中（静默 ${Math.round(facts.silentSec)}s <= ${silentBudgetSec}s）。`,
    };
  }

  const isCleanIdleCompletion =
    facts.agentStatus === "idle" && facts.outcomeKind !== "failed" && facts.outcomeKind !== "canceled";
  const delta = facts.gitDelta;
  const hasZeroRepoChange =
    facts.expectsCodeChange &&
    Boolean(delta?.isGitRepo) &&
    delta!.changedFilesCount === 0 &&
    delta!.dirtyFiles.length === 0 &&
    delta!.unmergedCommits === 0;
  const hasFailedExec = typeof facts.lastExecExitCode === "number" && facts.lastExecExitCode !== 0;
  const highRiskReasons = evaluateHighRiskTriggers(facts, policy);

  // 3. VERIFIED_DONE / High-Risk Evaluator check BEFORE nudgeCount meltdown:
  //    if the final nudge succeeded cleanly, allow completion or evaluation instead of misclassifying as meltdown.
  if (isCleanIdleCompletion && signal === "DONE" && !hasZeroRepoChange && !hasFailedExec) {
    if (highRiskReasons.length > 0) {
      if (policy.autonomy.spawnEvaluator === "auto") {
        return {
          state: "AUTO_RETRY_OR_EVAL",
          action: "spawn_evaluator",
          priority: "P1",
          needsEvaluator: true,
          highRiskReasons,
          reason: `命中高风险独立验收条件（${highRiskReasons.join("; ")}），拉起独立只读 Evaluator 审查。`,
        };
      }
      return {
        state: "MANAGER_TRIAGE",
        action: "wake_manager",
        priority: "P1",
        needsEvaluator: true,
        highRiskReasons,
        reason: `命中高风险条件（${highRiskReasons.join("; ")}），等待管家或人类确认验收。`,
      };
    }

    return {
      state: "VERIFIED_DONE",
      action: "complete_and_coalesce",
      priority: "P1",
      needsEvaluator: false,
      highRiskReasons: [],
      reason: "回合正常结束且通过 P0-4 客观底线校验，无需唤醒管家直接闭环。",
    };
  }

  // 4. STALLED_MELTDOWN: hard breaker on repeated stalls, max nudges, or silent timeout with zero progress.
  const timedOutWithoutProgress =
    facts.agentStatus === "running" && facts.silentSec > silentBudgetSec && !facts.progressChanged;
  if (facts.stallCount >= policy.maxStalls || facts.nudgeCount >= policy.maxNudges || timedOutWithoutProgress) {
    return {
      state: "STALLED_MELTDOWN",
      action: "meltdown_triage",
      priority: "P2",
      needsEvaluator: false,
      highRiskReasons,
      reason: timedOutWithoutProgress
        ? `Worker 静默 ${Math.round(facts.silentSec)}s 且仓库零进展，触发失联熔断。`
        : `触发硬熔断上限（stallCount=${facts.stallCount}/${policy.maxStalls}, nudgeCount=${facts.nudgeCount}/${policy.maxNudges}）。`,
    };
  }

  // 5. AUTO_RETRY_OR_EVAL: objective P0-4 floor failure (fake-done zero delta OR non-zero command exit code).
  if (isCleanIdleCompletion && (hasZeroRepoChange || hasFailedExec)) {
    if (policy.autonomy.nudgeWorker === "auto") {
      if (hasZeroRepoChange) {
        return {
          state: "AUTO_RETRY_OR_EVAL",
          action: "auto_retry",
          priority: "P1",
          needsEvaluator: false,
          highRiskReasons,
          reason: "P0-4 客观反例：任务预期产出代码改动，但仓库改动文件数与未合并提交均为 0（疑似假完工）。",
          retryPrompt:
            "[Tier-0 客观校验未通过] 当前仓库无任何改动文件或新提交（changedFiles=0, unmergedCommits=0），但该任务预期产出代码改动。请核实改动是否落盘、完成必要实现并运行验证后，再在末尾给出明确结论。",
        };
      }
      return {
        state: "AUTO_RETRY_OR_EVAL",
        action: "auto_retry",
        priority: "P1",
        needsEvaluator: false,
        highRiskReasons,
        reason: `P0-4 客观反例：末次命令执行返回非零退出码（exitCode=${facts.lastExecExitCode}），直催原 Worker 修复验证。`,
        retryPrompt: `[Tier-0 客观校验未通过] 本回合末次命令执行失败（exitCode=${facts.lastExecExitCode}）。请定位并修复报错，重新跑通验证命令后再给出最终完工结论。`,
      };
    }
    return {
      state: "MANAGER_TRIAGE",
      action: "wake_manager",
      priority: "P1",
      needsEvaluator: false,
      highRiskReasons,
      reason: "未通过 P0-4 客观校验且策略禁止自动催工，转管家判定。",
    };
  }

  if (isCleanIdleCompletion && signal === "BLOCKED") {
    return {
      state: "MANAGER_TRIAGE",
      action: "wake_manager",
      priority: "P1",
      needsEvaluator: false,
      highRiskReasons,
      reason: "Worker 明确报告 BLOCKED，移交管家精炼排障。",
    };
  }

  // 6. MANAGER_TRIAGE: ambiguous grey area (failed/canceled/unknown idle) -> <=500 token brief to manager.
  return {
    state: "MANAGER_TRIAGE",
    action: "wake_manager",
    priority: facts.outcomeKind === "failed" ? "P2" : "P1",
    needsEvaluator: false,
    highRiskReasons,
    reason: `进入灰区判定（status=${facts.agentStatus}, outcome=${facts.outcomeKind ?? "unknown"}, signal=${signal}），唤醒管家处理。`,
  };
}

/** Build a strictly bounded <=500-token (~1400 char) triage brief with objective evidence references. */
export function formatCompactTriageBrief(
  facts: ManagedTurnFacts,
  decision: Tier0Decision,
  maxChars = 1_400,
): string {
  const delta = facts.gitDelta;
  const lines = [
    `[托管 Worker 异常/灰区摘要 · ${decision.state}]`,
    `- agentId: ${facts.agentId}${facts.taskRef ? ` | taskRef: ${facts.taskRef}` : ""}`,
    `- 状态: status=${facts.agentStatus} outcome=${facts.outcomeKind ?? "-"} nudge=${facts.nudgeCount} stall=${facts.stallCount}${typeof facts.lastExecExitCode === "number" ? ` exitCode=${facts.lastExecExitCode}` : ""}`,
    `- 分类原因: ${decision.reason}`,
  ];
  if (decision.highRiskReasons.length > 0) {
    lines.push(`- 风险命中: ${decision.highRiskReasons.join(", ")}`);
  }
  if (delta?.isGitRepo) {
    lines.push(
      `- Git 证据: branch=${delta.branch ?? "-"} head=${delta.head ?? "-"} files=${delta.changedFilesCount} lines=${delta.changedLinesCount} unmerged=${delta.unmergedCommits} dirty=${delta.dirtyFiles.length} canSafeArchive=${delta.canSafeArchive}`,
    );
    if (delta.deletedOrSkippedTests.length > 0) {
      lines.push(`- 测试异常: ${delta.deletedOrSkippedTests.slice(0, 4).join(", ")}`);
    }
  }
  if (facts.errorMessage?.trim()) {
    lines.push(`- 错误信息: ${facts.errorMessage.replace(/\s+/g, " ").trim().slice(0, 240)}`);
  }
  if (facts.lastMessagePreview?.trim()) {
    lines.push(`- 末句摘录: ${facts.lastMessagePreview.replace(/\s+/g, " ").trim().slice(0, 320)}`);
  }
  lines.push("（请结合上述客观证据决定：继续指导原 Worker、拉起审查或向主人汇报，切勿对脏工作区执行自动归档。）");
  const full = lines.join("\n");
  return full.length <= maxChars ? full : `${full.slice(0, maxChars - 12)}\n…(已截断)`;
}
