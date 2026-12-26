/**
 * P1 Condition-Triggered Independent Read-Only Evaluator.
 *
 * Security invariants:
 *   - Always runs `background: true` in a strictly read-only mode (`read-only` / `plan`).
 *   - NEVER uses `full` / `full-access` / `bypassPermissions`.
 *   - Fail-Closed: timeout, runtime error, or malformed non-JSON reply ALWAYS yields
 *     `verdict: "blocked"` (never Fail-Open `pass_with_notes`) so high-risk changes
 *     cannot bypass verification on evaluator failure.
 *   - Auto-archives the temporary evaluator agent in `finally`.
 */
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { waitForTask } from "./agents.ts";
import type { PaseoApi } from "./paseo-types.ts";
import type { VerificationGate, VerificationRequest, VerificationVerdict } from "./spi.ts";

export const DEFAULT_EVALUATOR_PROVIDER = "antigravity/gemini-4-neon";
export const EVALUATOR_ALLOWED_MODES = ["read-only", "plan"] as const;
const DEFAULT_EVALUATOR_TIMEOUT_MS = 180_000;

export const verificationFindingSchema = z.object({
  severity: z.enum(["blocker", "warning", "note"]),
  file: z.string().max(260).optional(),
  message: z.string().trim().min(1).max(600),
});

export const verificationVerdictSchema = z.object({
  verdict: z.enum(["pass", "pass_with_notes", "blocked"]),
  summary: z.string().trim().min(1).max(1_000),
  findings: z.array(verificationFindingSchema).max(20).default([]),
});

export function normalizeEvaluatorModeId(modeId?: string | null): (typeof EVALUATOR_ALLOWED_MODES)[number] {
  const cleaned = (modeId ?? "").trim().toLowerCase();
  if (!cleaned || cleaned === "read-only") return "read-only";
  if (cleaned === "plan") return "plan";
  throw new Error(`Evaluator 仅允许只读模式（read-only / plan），已拒绝危险模式：${modeId}`);
}

/** Extract structured JSON `VerificationVerdict` from an evaluator agent reply (strictly Fail-Closed). */
export function parseVerificationVerdict(rawText: string): VerificationVerdict {
  const trimmed = rawText.trim();
  const candidates: string[] = [];

  const fenceMatch = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  if (fenceMatch?.[1]) candidates.push(fenceMatch[1].trim());

  const firstBrace = trimmed.indexOf("{");
  const lastBrace = trimmed.lastIndexOf("}");
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    candidates.push(trimmed.slice(firstBrace, lastBrace + 1));
  }
  candidates.push(trimmed);

  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate) as unknown;
      const checked = verificationVerdictSchema.safeParse(parsed);
      if (checked.success) return checked.data;
    } catch {
      // try next candidate
    }
  }

  return {
    verdict: "blocked",
    summary: "独立只读验收未返回可解析的合法 JSON 结论（Fail-Closed 已拦截放行，请管家或人工复核）。",
    findings: [
      {
        severity: "blocker",
        message: `Evaluator 输出格式非法，无法确认验收通过：${trimmed.slice(0, 220) || "(空响应)"}`,
      },
    ],
  };
}

export interface ReadOnlyEvaluatorDeps {
  resolveClient: (serverId?: string | null) => Promise<PaseoApi>;
  modeId?: "read-only" | "plan";
  timeoutMs?: number;
  log?: (level: "info" | "warn" | "error", message: string) => void;
}

export class ReadOnlyVerificationGate implements VerificationGate {
  private readonly deps: ReadOnlyEvaluatorDeps;

  constructor(deps: ReadOnlyEvaluatorDeps) {
    this.deps = deps;
  }

  async verify(request: VerificationRequest): Promise<VerificationVerdict> {
    const modeId = normalizeEvaluatorModeId(this.deps.modeId ?? "read-only");
    const provider = request.provider?.trim() || DEFAULT_EVALUATOR_PROVIDER;
    const evaluatorAgentId = randomUUID();

    const delta = request.gitDelta;
    const prompt = [
      "你是独立只读验收审查专家（Read-Only Evaluator）。严禁修改任何文件、严禁执行破坏性命令，仅做静态代码与测试完备性审查。",
      "",
      `【待验收任务】workerAgentId=${request.workerAgentId}${request.taskRef ? ` | taskRef=${request.taskRef}` : ""}`,
      `【触发高风险原因】${request.highRiskReasons.join("; ") || "高风险变更"}`,
      ...(delta?.isGitRepo
        ? [
            `【Git 变更概览】branch=${delta.branch ?? "-"} head=${delta.head ?? "-"} files=${delta.changedFilesCount} lines=${delta.changedLinesCount} unmerged=${delta.unmergedCommits}`,
            `【变更文件】${delta.changedFiles.slice(0, 30).join(", ") || "(无)"}`,
            ...(delta.deletedOrSkippedTests.length
              ? [`【测试异常警告】${delta.deletedOrSkippedTests.join(", ")}`]
              : []),
            ...(delta.diffStat ? ["【diff --stat】", delta.diffStat.slice(0, 1_500)] : []),
          ]
        : []),
      ...(request.workerSummary.trim()
        ? ["【Worker 自述摘要】", request.workerSummary.trim().slice(0, 1_200)]
        : []),
      "",
      "请聚焦正确性、安全边界、回归风险与是否删/跳测试进行只读复核，并严格只输出如下 JSON（不要附加多余说明）：",
      '{"verdict":"pass|pass_with_notes|blocked","summary":"简明中文结论","findings":[{"severity":"blocker|warning|note","file":"可选文件路径","message":"具体问题或建议"}]}',
    ].join("\n");

    let agent: Awaited<ReturnType<PaseoApi["agents"]["create"]>> | null = null;
    try {
      const api = await this.deps.resolveClient(request.serverId);
      const baseCreateOpts = {
        background: true,
        cwd: request.cwd,
        title: `只读验收 · ${request.taskRef || request.workerAgentId.slice(0, 8)}`,
        labels: {
          "paseo.role": "readonly-evaluator",
          "paseo.evaluated-agent": request.workerAgentId,
        },
        config: {
          provider,
          modeId,
          systemPrompt:
            "You are an independent read-only verification evaluator. Never edit files or run destructive commands. Return strict JSON matching { verdict, summary, findings }.",
        },
      };
      try {
        agent = await api.agents.create({ ...baseCreateOpts, agentId: evaluatorAgentId });
      } catch (createErr) {
        const errMsg = createErr instanceof Error ? createErr.message : String(createErr);
        if (/update the host|agentId|unsupported|unknown field|additional properties/i.test(errMsg)) {
          agent = await api.agents.create(baseCreateOpts);
        } else {
          throw createErr;
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.deps.log?.("warn", `[evaluator] 拉起只读验收 Agent 失败（${request.workerAgentId.slice(0, 8)}）：${msg}`);
      return {
        verdict: "blocked",
        summary: `独立只读验收无法启动（Fail-Closed 已拦截放行）：${msg.slice(0, 180)}`,
        findings: [{ severity: "blocker", message: msg.slice(0, 300) }],
        evaluatorAgentId: null,
      };
    }

    const controller = new AbortController();
    const signal = request.signal ? AbortSignal.any([request.signal, controller.signal]) : controller.signal;
    const timeoutMs = this.deps.timeoutMs ?? DEFAULT_EVALUATOR_TIMEOUT_MS;

    try {
      await agent.send(prompt, { activeTurnBehavior: "queue" });
      const result = await waitForTask(agent, signal, undefined, undefined, undefined, timeoutMs);
      if (result.status === "idle" && result.lastMessage?.trim()) {
        const verdict = parseVerificationVerdict(result.lastMessage);
        return { ...verdict, evaluatorAgentId: agent.id };
      }
      return {
        verdict: "blocked",
        summary: `独立只读验收未正常产出结论（status=${result.status}${result.error ? `: ${result.error}` : ""}，Fail-Closed 已拦截放行）。`,
        findings: [
          {
            severity: "blocker",
            message: result.error?.trim() || `Evaluator 结束状态异常：${result.status}`,
          },
        ],
        evaluatorAgentId: agent.id,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.deps.log?.("warn", `[evaluator] 独立只读验收异常（${request.workerAgentId.slice(0, 8)}）：${msg}`);
      return {
        verdict: "blocked",
        summary: `独立只读验收超时或异常（Fail-Closed 已拦截放行）：${msg.slice(0, 180)}`,
        findings: [{ severity: "blocker", message: msg.slice(0, 300) }],
        evaluatorAgentId: agent.id,
      };
    } finally {
      await (agent as unknown as { archive?: () => Promise<unknown> }).archive?.().catch(() => {});
    }
  }
}
