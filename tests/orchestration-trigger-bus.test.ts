/**
 * Comprehensive unit & integration tests for Single-Point TriggerBus, Tier-0 6-State Classifier,
 * Git Gate, Read-Only Evaluator, `.worktreeinclude`, Loopback `POST /api/triggers`,
 * HostClientResolver, Lazy `im_dispatch_worker` Hiding, and Async `im_paseo_agent(run)`.
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { promisify } from "node:util";
import { BotConsoleServer } from "../server/console-server.ts";
import { normalizeEvaluatorModeId, parseVerificationVerdict, ReadOnlyVerificationGate } from "../server/evaluator.ts";
import { probeGitDelta, type GitDeltaReport } from "../server/git-gate.ts";
import { HostClientResolver, SdkDispatchPort } from "../server/host-adapters.ts";
import { buildPaseoAdminTools } from "../server/paseo-admin.ts";
import type { PaseoApi } from "../server/paseo-types.ts";
import { RuntimeDb } from "../server/runtime-db.ts";
import { renderToolsMarkdown } from "../server/space-config.ts";
import type { DispatchPort, OwnerDeliveryMessage, OwnerDeliveryRouter, VerificationGate } from "../server/spi.ts";
import { classifyManagedTurn, extractWorkerSignalTag, formatCompactTriageBrief } from "../server/tier0-classifier.ts";
import { buildBotAgentTools } from "../server/tools.ts";
import { isManagedByPaseoBot, TriggerBus } from "../server/trigger-bus.ts";
import { applyWorktreeInclude } from "../server/worktree-include.ts";
import { connectionSchema, emptyBotConfig, emptyPolicy, spaceCapabilitiesSchema, type Connection } from "../shared/config.ts";
import {
  NATIVE_SUBSCRIBE_WAKE_OWNER,
  orchestrationPolicySchema,
  PASEO_BOT_OWNER_VALUE,
  PASEO_DISPATCH_DEPTH_LABEL,
  PASEO_EXPECTS_CODE_CHANGE_LABEL,
  PASEO_MANAGED_BY_LABEL,
  PASEO_NOTIFY_OWNER_LABEL,
  PASEO_ORCHESTRATOR_BOT_LABEL,
  PASEO_PARENT_BOT_LABEL,
  PASEO_TASK_REF_LABEL,
  PASEO_WAKE_OWNER_DEFAULT,
  PASEO_WAKE_OWNER_LABEL,
  resolveOrchestrationPolicy,
  triggerEnvelopeSchema,
} from "../shared/orchestration-policy.ts";

const execFileAsync = promisify(execFile);

async function runGit(cwd: string, args: string[]): Promise<void> {
  await execFileAsync("git", args, { cwd });
}

function makeGitDelta(overrides: Partial<GitDeltaReport> = {}): GitDeltaReport {
  return {
    isGitRepo: true,
    head: "abc123456789",
    branch: "feat/demo",
    dirtyFiles: ["src/app.ts"],
    diffStat: " src/app.ts | 12 ++++++",
    changedFiles: ["src/app.ts"],
    changedFilesCount: 1,
    changedLinesCount: 12,
    unmergedCommits: 1,
    deletedOrSkippedTests: [],
    progressFp: "fp-initial-1",
    canSafeArchive: false,
    ...overrides,
  };
}

describe("1. OrchestrationPolicy Schema & Physical Guardrails", () => {
  it("supports fast / balanced / strict presets and physically rejects archiveDirtySpace='auto'", () => {
    const balanced = resolveOrchestrationPolicy();
    assert.equal(balanced.preset, "balanced");
    assert.equal(balanced.coalesceWindowSec, 40);
    assert.equal(balanced.hourlyP1Quota, 6);
    assert.equal(balanced.autonomy.archiveDirtySpace, "ask_human");

    const strict = resolveOrchestrationPolicy({ preset: "strict" });
    assert.equal(strict.maxStalls, 1);
    assert.equal(strict.autonomy.archiveDirtySpace, "never");

    assert.throws(
      () =>
        orchestrationPolicySchema.parse({
          preset: "balanced",
          autonomy: {
            nudgeWorker: "auto",
            spawnEvaluator: "auto",
            archiveDirtySpace: "auto",
          },
        }),
      /Invalid option|Invalid enum|ask_human/,
    );
  });

  it("renders butler SOP (with explicit Antigravity exception waiver) in TOOLS.md for personal_admin", () => {
    const botCfg = emptyBotConfig();
    botCfg.toolPolicy.profile = "personal_admin";
    const caps = spaceCapabilitiesSchema.parse({
      version: 1,
      orchestration: { preset: "balanced" },
    });
    const md = renderToolsMarkdown("个人管家", caps, botCfg);
    assert.ok(md.includes("管家编排与多端调度指引"));
    assert.ok(md.includes("Antigravity 例外"));
    assert.ok(md.includes("pm_dispatch"));
    assert.ok(md.includes("archiveDirtySpace"));
  });
});

describe("2. Tier-0 Deterministic 6-State Classifier", () => {
  const policy = resolveOrchestrationPolicy({ preset: "balanced" });

  it("covers all 6 states accurately", () => {
    // State 1: BLOCKED_ON_HUMAN (never injects input)
    const s1 = classifyManagedTurn(
      {
        agentId: "ag-1",
        agentStatus: "waiting_permission",
        silentSec: 10,
        nudgeCount: 0,
        stallCount: 0,
        progressChanged: false,
        expectsCodeChange: true,
      },
      policy,
    );
    assert.equal(s1.state, "BLOCKED_ON_HUMAN");
    assert.equal(s1.action, "escalate_human");
    assert.equal(s1.priority, "P2");

    const s1Tag = classifyManagedTurn(
      {
        agentId: "ag-1b",
        agentStatus: "idle",
        outcomeKind: "completed",
        lastMessagePreview: "数据库凭据缺失 [NEED_HUMAN]",
        silentSec: 0,
        nudgeCount: 0,
        stallCount: 0,
        progressChanged: false,
        expectsCodeChange: true,
      },
      policy,
    );
    assert.equal(s1Tag.state, "BLOCKED_ON_HUMAN");

    // State 2: ACTIVE_WORKING
    const s2 = classifyManagedTurn(
      {
        agentId: "ag-2",
        agentStatus: "running",
        silentSec: 120,
        nudgeCount: 0,
        stallCount: 0,
        progressChanged: false,
        expectsCodeChange: true,
      },
      policy,
    );
    assert.equal(s2.state, "ACTIVE_WORKING");
    assert.equal(s2.action, "noop");

    // State 3: STALLED_MELTDOWN (max_stalls / max_nudges / silent timeout + zero progress)
    const s3 = classifyManagedTurn(
      {
        agentId: "ag-3",
        agentStatus: "running",
        silentSec: 20 * 60,
        nudgeCount: 0,
        stallCount: 0,
        progressChanged: false,
        expectsCodeChange: true,
      },
      policy,
    );
    assert.equal(s3.state, "STALLED_MELTDOWN");
    assert.equal(s3.action, "meltdown_triage");
    assert.equal(s3.priority, "P2");

    const s3Nudge = classifyManagedTurn(
      {
        agentId: "ag-3b",
        agentStatus: "idle",
        outcomeKind: "completed",
        silentSec: 0,
        nudgeCount: policy.maxNudges,
        stallCount: 0,
        progressChanged: false,
        expectsCodeChange: true,
      },
      policy,
    );
    assert.equal(s3Nudge.state, "STALLED_MELTDOWN");

    // State 4: VERIFIED_DONE (0 manager wake)
    const s4 = classifyManagedTurn(
      {
        agentId: "ag-4",
        agentStatus: "idle",
        outcomeKind: "completed",
        lastMessagePreview: "全部改造完毕，单测通过。[DONE]",
        silentSec: 0,
        nudgeCount: 0,
        stallCount: 0,
        progressChanged: true,
        expectsCodeChange: true,
        gitDelta: makeGitDelta({ changedFilesCount: 2, changedLinesCount: 45 }),
      },
      policy,
    );
    assert.equal(s4.state, "VERIFIED_DONE");
    assert.equal(s4.action, "complete_and_coalesce");
    assert.equal(s4.needsEvaluator, false);

    // State 5a: AUTO_RETRY_OR_EVAL — fake done (expectsCodeChange && zero repo delta)
    const s5Fake = classifyManagedTurn(
      {
        agentId: "ag-5a",
        agentStatus: "idle",
        outcomeKind: "completed",
        lastMessagePreview: "已修改完毕 [DONE]",
        silentSec: 0,
        nudgeCount: 0,
        stallCount: 0,
        progressChanged: false,
        expectsCodeChange: true,
        gitDelta: makeGitDelta({
          dirtyFiles: [],
          changedFiles: [],
          changedFilesCount: 0,
          changedLinesCount: 0,
          unmergedCommits: 0,
          canSafeArchive: true,
        }),
      },
      policy,
    );
    assert.equal(s5Fake.state, "AUTO_RETRY_OR_EVAL");
    assert.equal(s5Fake.action, "auto_retry");
    assert.ok(s5Fake.retryPrompt?.includes("changedFiles=0"));

    // State 5b: AUTO_RETRY_OR_EVAL — high-risk change spawns independent read-only Evaluator
    const s5Eval = classifyManagedTurn(
      {
        agentId: "ag-5b",
        agentStatus: "idle",
        outcomeKind: "completed",
        lastMessagePreview: "认证模块改造完成 [DONE]",
        silentSec: 0,
        nudgeCount: 0,
        stallCount: 0,
        progressChanged: true,
        expectsCodeChange: true,
        gitDelta: makeGitDelta({
          changedFiles: ["server/auth/jwt.ts"],
          changedFilesCount: 1,
          changedLinesCount: 40,
        }),
      },
      policy,
    );
    assert.equal(s5Eval.state, "AUTO_RETRY_OR_EVAL");
    assert.equal(s5Eval.action, "spawn_evaluator");
    assert.equal(s5Eval.needsEvaluator, true);
    assert.ok(s5Eval.highRiskReasons.some((r) => r.includes("sensitive_paths")));

    // State 6: MANAGER_TRIAGE — grey area / failed outcome -> <=500 token compact brief
    const s6 = classifyManagedTurn(
      {
        agentId: "ag-6",
        taskRef: "TASK-42",
        agentStatus: "error",
        outcomeKind: "failed",
        errorMessage: "build failed with exit code 2",
        silentSec: 0,
        nudgeCount: 0,
        stallCount: 0,
        progressChanged: false,
        expectsCodeChange: true,
        gitDelta: makeGitDelta(),
      },
      policy,
    );
    assert.equal(s6.state, "MANAGER_TRIAGE");
    assert.equal(s6.action, "wake_manager");
    const brief = formatCompactTriageBrief(
      {
        agentId: "ag-6",
        taskRef: "TASK-42",
        agentStatus: "error",
        outcomeKind: "failed",
        errorMessage: "build failed with exit code 2",
        silentSec: 0,
        nudgeCount: 0,
        stallCount: 0,
        progressChanged: false,
        expectsCodeChange: true,
        gitDelta: makeGitDelta(),
      },
      s6,
    );
    assert.ok(brief.length <= 1400);
    assert.ok(brief.includes("TASK-42"));
  });

  it("enforces read-only evaluator mode allowlist, P1-1 final-nudge clean done priority, and P1-2 Fail-Closed verdicts", async () => {
    assert.equal(normalizeEvaluatorModeId(undefined), "read-only");
    assert.equal(normalizeEvaluatorModeId("plan"), "plan");
    assert.throws(() => normalizeEvaluatorModeId("full-access"), /只读模式/);
    assert.throws(() => normalizeEvaluatorModeId("full"), /只读模式/);

    // P1-1: Final nudge (nudgeCount === maxNudges) completing cleanly MUST classify as VERIFIED_DONE (NOT STALLED_MELTDOWN)
    const finalNudgeDone = classifyManagedTurn(
      {
        agentId: "ag-final-nudge",
        agentStatus: "idle",
        outcomeKind: "completed",
        lastMessagePreview: "按要求修复完成 [DONE]",
        silentSec: 0,
        nudgeCount: policy.maxNudges,
        stallCount: 0,
        progressChanged: true,
        expectsCodeChange: true,
        lastExecExitCode: 0,
        gitDelta: makeGitDelta({ changedFilesCount: 2, changedLinesCount: 30 }),
      },
      policy,
    );
    assert.equal(finalNudgeDone.state, "VERIFIED_DONE", "最后一次催工完美完工不得被误判为熔断");

    // Non-zero exit code triggers auto_retry under P0-4 objective floor
    const failedExec = classifyManagedTurn(
      {
        agentId: "ag-fail-exec",
        agentStatus: "idle",
        outcomeKind: "completed",
        lastMessagePreview: "已完成 [DONE]",
        silentSec: 0,
        nudgeCount: 0,
        stallCount: 0,
        progressChanged: true,
        expectsCodeChange: true,
        lastExecExitCode: 2,
        gitDelta: makeGitDelta({ changedFilesCount: 1, changedLinesCount: 15 }),
      },
      policy,
    );
    assert.equal(failedExec.state, "AUTO_RETRY_OR_EVAL");
    assert.equal(failedExec.action, "auto_retry");

    const verdict = parseVerificationVerdict(
      '```json\n{"verdict":"blocked","summary":"存在删测试行为","findings":[{"severity":"blocker","file":"tests/a.test.ts","message":"跳过核心用例"}]}\n```',
    );
    assert.equal(verdict.verdict, "blocked");
    assert.equal(verdict.findings.length, 1);

    // P1-2: Malformed JSON / timeout / error MUST be strictly Fail-Closed (`verdict: "blocked"`)
    const malformed = parseVerificationVerdict("plain non-json prose without verdict");
    assert.equal(malformed.verdict, "blocked");
    assert.ok(malformed.findings.some((f) => f.severity === "blocker"));

    const failingGate = new ReadOnlyVerificationGate({
      resolveClient: async () => {
        throw new Error("daemon offline");
      },
    });
    const errVerdict = await failingGate.verify({
      workerAgentId: "ag-w1",
      cwd: "/tmp/demo",
      highRiskReasons: ["files>=8"],
      workerSummary: "test",
      provider: "antigravity/gemini-4-neon",
      gitDelta: makeGitDelta(),
    });
    assert.equal(errVerdict.verdict, "blocked", "Evaluator 异常必须 Fail-Closed 返回 blocked");

    const timeoutGate = new ReadOnlyVerificationGate({
      timeoutMs: 60,
      resolveClient: async () =>
        ({
          agents: {
            create: async () => ({
              id: "ev-timeout",
              send: async () => {},
              waitForFinish: () => new Promise(() => {}),
              archive: async () => {},
            }),
          },
        }) as unknown as PaseoApi,
    });
    const timeoutVerdict = await timeoutGate.verify({
      workerAgentId: "ag-w2",
      cwd: "/tmp/demo",
      highRiskReasons: ["files>=8"],
      workerSummary: "test",
      provider: "antigravity/gemini-4-neon",
      gitDelta: makeGitDelta(),
    });
    assert.equal(timeoutVerdict.verdict, "blocked", "Evaluator 超时必须 Fail-Closed 返回 blocked");

    // P2-6: Legacy host rejecting caller-selected agentId retries cleanly without agentId
    let evalCreateAttempts = 0;
    const legacyCompatGate = new ReadOnlyVerificationGate({
      resolveClient: async () =>
        ({
          agents: {
            create: async (opts: { agentId?: string }) => {
              evalCreateAttempts += 1;
              if (opts.agentId) throw new Error("Update the host to use agentId");
              return {
                id: "ev-legacy-ok",
                send: async () => {},
                waitForFinish: async () => ({
                  status: "idle",
                  lastMessage: '{"verdict":"pass","summary":"旧宿主回退验收通过","findings":[]}',
                }),
                archive: async () => {},
              };
            },
          },
        }) as unknown as PaseoApi,
    });
    const compatVerdict = await legacyCompatGate.verify({
      workerAgentId: "ag-w3",
      cwd: "/tmp/demo",
      highRiskReasons: ["files>=8"],
      workerSummary: "test",
      provider: "antigravity/gemini-4-neon",
      gitDelta: makeGitDelta(),
    });
    assert.equal(evalCreateAttempts, 2);
    assert.equal(compatVerdict.verdict, "pass");
  });
});

describe("3. Read-Only Git Gate Probe (dirty files, unmerged commits, deleted/skipped tests)", () => {
  it("detects clean repo, dirty worktree, unmerged commits, deleted tests, and test.skip additions", async () => {
    const repo = await mkdtemp(join(tmpdir(), "paseo-git-gate-"));
    try {
      await runGit(repo, ["init", "-b", "main"]);
      await runGit(repo, ["config", "user.email", "demo@example.invalid"]);
      await runGit(repo, ["config", "user.name", "Demo"]);

      await mkdir(join(repo, "tests"), { recursive: true });
      await writeFile(join(repo, "app.ts"), "export const a = 1;\n", "utf8");
      await writeFile(join(repo, "tests", "keep.test.ts"), "test('ok', () => {});\n", "utf8");
      await writeFile(join(repo, "tests", "drop.test.ts"), "test('old', () => {});\n", "utf8");
      await runGit(repo, ["add", "."]);
      await runGit(repo, ["commit", "-m", "init"]);

      // 1. Clean main repo
      const clean = await probeGitDelta(repo);
      assert.equal(clean.isGitRepo, true);
      assert.equal(clean.canSafeArchive, true);
      assert.equal(clean.dirtyFiles.length, 0);
      assert.equal(clean.unmergedCommits, 0);

      // 2. Branch off + unmerged commit
      await runGit(repo, ["checkout", "-b", "feat/work"]);
      await writeFile(join(repo, "app.ts"), "export const a = 2;\nexport const b = 3;\n", "utf8");
      await runGit(repo, ["add", "app.ts"]);
      await runGit(repo, ["commit", "-m", "feat work"]);

      const committed = await probeGitDelta(repo, { baseRef: "main" });
      assert.equal(committed.unmergedCommits, 1);
      assert.equal(committed.canSafeArchive, false, "存在未合并提交时严禁安全归档");
      assert.notEqual(committed.progressFp, clean.progressFp);

      // 3. Delete a test file & add test.skip in another test file
      await unlink(join(repo, "tests", "drop.test.ts"));
      await writeFile(join(repo, "tests", "keep.test.ts"), "test.skip('ok', () => {});\n", "utf8");

      const dirty = await probeGitDelta(repo, { baseRef: "main" });
      assert.equal(dirty.canSafeArchive, false);
      assert.ok(dirty.dirtyFiles.includes("tests/drop.test.ts"));
      assert.ok(dirty.dirtyFiles.includes("tests/keep.test.ts"));
      assert.ok(dirty.deletedOrSkippedTests.some((s) => s.includes("deleted:tests/drop.test.ts")));
      assert.ok(dirty.deletedOrSkippedTests.some((s) => s.includes("skipped:tests/keep.test.ts")));
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });
});

describe("4. TriggerBus (Managed Scope, CAS Anti-Double-Wake, 40s Coalescing, Quota & Evaluator)", () => {
  it("ignores unmanaged / native-subscribe agents, deduplicates via CAS epoch, coalesces P1 cards, and respects quota", async () => {
    const dir = await mkdtemp(join(tmpdir(), "paseo-trigger-bus-"));
    const db = new RuntimeDb(join(dir, "runtime.sqlite"));
    try {
      const botId = randomUUID();
      const delivered: OwnerDeliveryMessage[] = [];
      const wakes: string[] = [];
      let nowMs = 1_750_000_000_000;

      const deliveryRouter: OwnerDeliveryRouter = {
        resolveOwnerTarget: async () => ({ botId, botName: "管家", channel: "yach", chatId: "user:owner" }),
        deliverToOwner: async (msg) => {
          delivered.push(msg);
          return { delivered: true, botId, chatId: "user:owner", messageId: `m-${delivered.length}` };
        },
      };
      const dispatchPort: DispatchPort = {
        dispatchWorker: async () => ({ agentId: "ag-x", workspaceId: null, serverId: null, labels: {} }),
        nudgeWorker: async () => {},
        stopWorker: async () => {},
      };
      const verificationGate: VerificationGate = {
        verify: async () => ({
          verdict: "pass",
          summary: "核心边界清晰，测试完整",
          findings: [],
        }),
      };

      const bus = new TriggerBus({
        db,
        resolvePolicy: () =>
          resolveOrchestrationPolicy({
            preset: "balanced",
            coalesceWindowSec: 40,
            hourlyP1Quota: 2,
          }),
        deliveryRouter,
        dispatchPort,
        verificationGate,
        resolveClient: async () =>
          ({
            agents: {
              ref: () => ({
                timeline: {
                  refetch: async () => ({
                    epoch: "e1",
                    entries: [{ turnId: "t1", item: { type: "assistant_message", text: "任务已完成 [DONE]" } }],
                  }),
                },
              }),
            },
          }) as unknown as PaseoApi,
        wakeButler: async ({ brief }) => {
          wakes.push(brief);
        },
        probeGit: async () => makeGitDelta({ changedFilesCount: 2, changedLinesCount: 25 }),
        now: () => nowMs,
      });

      // 1. Scope guard: unmanaged & native-subscribe agents are strictly ignored
      assert.equal(isManagedByPaseoBot({}), false);
      assert.equal(
        isManagedByPaseoBot({
          [PASEO_MANAGED_BY_LABEL]: PASEO_BOT_OWNER_VALUE,
          [PASEO_WAKE_OWNER_LABEL]: NATIVE_SUBSCRIBE_WAKE_OWNER,
        }),
        false,
      );
      const ignored = await bus.handleAgentTurnAfter({
        agent: { id: "ag-unmanaged", workspaceId: "wks-other", cwd: dir, metadata: {} },
        turnId: "t-ig",
        outcome: { kind: "completed" },
      });
      assert.equal(ignored, null);

      // 2. Atomic CAS epoch lock prevents double-wake
      db.upsertManagedRun({ agentId: "ag-cas-1", botId, taskRef: "TASK-1", status: "running", now: nowMs });
      assert.equal(db.claimTurnEpoch("ag-cas-1", 1, nowMs), true);
      assert.equal(db.claimTurnEpoch("ag-cas-1", 1, nowMs), false, "相同 epoch 二次认领必须被 CAS 拒绝");

      // 3. Two managed workers complete -> 0 butler wakes, coalesced into ONE P1 summary card on flush
      db.upsertManagedRun({ agentId: "ag-done-1", botId, taskRef: "TASK-A", status: "running", now: nowMs });
      db.upsertManagedRun({ agentId: "ag-done-2", botId, taskRef: "TASK-B", status: "running", now: nowMs });

      const d1 = await bus.handleAgentTurnAfter({
        agent: {
          id: "ag-done-1",
          workspaceId: "wks-1",
          cwd: dir,
          metadata: { [PASEO_MANAGED_BY_LABEL]: PASEO_BOT_OWNER_VALUE, [PASEO_PARENT_BOT_LABEL]: botId },
        },
        turnId: "t1",
        outcome: { kind: "completed" },
      });
      const d2 = await bus.handleAgentTurnAfter({
        agent: {
          id: "ag-done-2",
          workspaceId: "wks-2",
          cwd: dir,
          metadata: { [PASEO_MANAGED_BY_LABEL]: PASEO_BOT_OWNER_VALUE, [PASEO_PARENT_BOT_LABEL]: botId },
        },
        turnId: "t1",
        outcome: { kind: "completed" },
      });
      assert.equal(d1?.state, "VERIFIED_DONE");
      assert.equal(d2?.state, "VERIFIED_DONE");
      assert.equal(wakes.length, 0, "VERIFIED_DONE 必须 0 唤醒管家");
      assert.equal(delivered.length, 0, "40s 合并窗口内暂缓冲不刷屏");

      const flushed = await bus.flushP1Bucket(botId);
      assert.equal(flushed.flushed, 2);
      assert.equal(flushed.quotaLimited, false);
      assert.equal(delivered.length, 1, "两条完工通知折叠为单条汇总卡");
      assert.ok(delivered[0]!.text.includes("TASK-A") && delivered[0]!.text.includes("TASK-B"));

      // 4. Quota limit (hourlyP1Quota=2): 2nd flush succeeds, 3rd flush is quota-limited
      await bus.ingest({
        source: "external.cli",
        dedupeKey: "p1-q2",
        severity: "P1",
        botId,
        title: "第二条 P1",
        summary: "ok",
      });
      assert.equal((await bus.flushP1Bucket(botId)).quotaLimited, false);

      await bus.ingest({
        source: "external.cli",
        dedupeKey: "p1-q3",
        severity: "P1",
        botId,
        title: "超额 P1",
        summary: "ok",
      });
      assert.equal((await bus.flushP1Bucket(botId)).quotaLimited, true);
      assert.equal(delivered.length, 2);

      // P0/P2 alerts penetrate P1 quota immediately
      await bus.ingest({
        source: "external.ci",
        dedupeKey: "p0-urgent",
        severity: "P0",
        botId,
        title: "线上严重告警",
        summary: "立即介入",
      });
      assert.equal(delivered.length, 3);

      // 5. High-risk change triggers independent read-only VerificationGate (blocked -> wakes butler)
      const blockedBus = new TriggerBus({
        db,
        resolvePolicy: () => resolveOrchestrationPolicy({ preset: "balanced", coalesceWindowSec: 0 }),
        deliveryRouter,
        dispatchPort,
        verificationGate: {
          verify: async () => ({
            verdict: "blocked",
            summary: "发现 auth 权限绕过风险",
            findings: [{ severity: "blocker", file: "server/auth.ts", message: "未校验签名" }],
          }),
        },
        resolveClient: async () =>
          ({
            agents: {
              ref: () => ({
                timeline: {
                  refetch: async () => ({
                    epoch: "e1",
                    entries: [{ turnId: "t-hr", item: { type: "assistant_message", text: "改造完成 [DONE]" } }],
                  }),
                },
              }),
            },
          }) as unknown as PaseoApi,
        wakeButler: async ({ brief }) => {
          wakes.push(brief);
        },
        probeGit: async () =>
          makeGitDelta({
            changedFiles: ["server/auth.ts"],
            changedFilesCount: 1,
            changedLinesCount: 50,
          }),
        now: () => nowMs,
      });

      db.upsertManagedRun({ agentId: "ag-hr-1", botId, taskRef: "TASK-SEC", status: "running", now: nowMs });
      const hrDecision = await blockedBus.handleAgentTurnAfter({
        agent: {
          id: "ag-hr-1",
          workspaceId: "wks-hr",
          cwd: dir,
          metadata: { [PASEO_MANAGED_BY_LABEL]: PASEO_BOT_OWNER_VALUE, [PASEO_PARENT_BOT_LABEL]: botId },
        },
        turnId: "t-hr",
        outcome: { kind: "completed" },
      });
      assert.equal(hrDecision?.state, "AUTO_RETRY_OR_EVAL");
      assert.equal(hrDecision?.action, "spawn_evaluator");
      assert.equal(wakes.length, 1, "只读 Evaluator 返回 blocked 时必须唤醒管家处理");
      assert.ok(wakes[0]!.includes("auth 权限绕过风险"));

      bus.stop();
      blockedBus.stop();

      // 6. P0-1 + P0-6 + P1-3 regression:
      //    - PluginHookAgent with empty metadata recovers real `agent.labels` (`paseo.orchestrator-bot-id`,
      //      `paseo.expects-code-change=false`) & `pendingPermissions` via `refresh()`
      //    - Replaying same `turnId` is idempotently ignored
      //    - `claimTurnEpoch(..., { setStatus: "evaluating" })` prevents scanner concurrency
      //    - Paseo 0.22 `detail: { type: "shell", exitCode: 1 }` is NOT washed away by subsequent `detail: { type: "read" }`
      //    - Clean archive (`canSafeArchive=true` + `archiveCleanSpace="auto"`) invokes `workspaces.archive(id, { force: false })`,
      //      while dirty archive (`canSafeArchive=false`) hard-skips `workspaces.archive`
      const archivedCalls: Array<{ wsId: string; opts: unknown }> = [];
      const nudges: string[] = [];
      const p1Delivered: OwnerDeliveryMessage[] = [];
      const p06Bus = new TriggerBus({
        db,
        resolvePolicy: () =>
          resolveOrchestrationPolicy({
            preset: "fast", // archiveCleanSpace = "auto"
            coalesceWindowSec: 0,
            hourlyP1Quota: 10,
          }),
        deliveryRouter: {
          resolveOwnerTarget: async () => ({ botId, botName: "管家", channel: "yach", chatId: "user:owner" }),
          deliverToOwner: async (msg) => {
            p1Delivered.push(msg);
            return { delivered: true, botId, chatId: "user:owner", messageId: `pm-${p1Delivered.length}` };
          },
        },
        dispatchPort: {
          dispatchWorker: async () => ({ agentId: "ag-x", workspaceId: null, serverId: null, labels: {} }),
          nudgeWorker: async ({ prompt }) => {
            nudges.push(prompt);
          },
          stopWorker: async () => {},
        },
        resolveClient: async () =>
          ({
            workspaces: {
              archive: async (wsId: string, opts: unknown) => {
                archivedCalls.push({ wsId, opts });
                return { requestId: "r1", workspaceId: wsId, archivedAt: new Date().toISOString(), error: null };
              },
            },
            agents: {
              ref: (agId: string) => ({
                refresh: async () => {
                  if (agId === "ag-refresh-no-code") {
                    return {
                      agent: {
                        id: agId,
                        workspaceId: "wks-clean-1",
                        labels: {
                          [PASEO_MANAGED_BY_LABEL]: PASEO_BOT_OWNER_VALUE,
                          [PASEO_ORCHESTRATOR_BOT_LABEL]: botId,
                          [PASEO_EXPECTS_CODE_CHANGE_LABEL]: "false",
                          [PASEO_TASK_REF_LABEL]: "DOC-1",
                        },
                        pendingPermissions: [],
                      },
                    };
                  }
                  if (agId === "ag-refresh-perm") {
                    return {
                      agent: {
                        id: agId,
                        workspaceId: "wks-perm-1",
                        labels: {
                          [PASEO_MANAGED_BY_LABEL]: PASEO_BOT_OWNER_VALUE,
                          [PASEO_ORCHESTRATOR_BOT_LABEL]: botId,
                        },
                        pendingPermissions: [{ id: "p-live-1" }],
                      },
                    };
                  }
                  return {
                    agent: {
                      id: agId,
                      workspaceId: "wks-dirty-1",
                      labels: {
                        [PASEO_MANAGED_BY_LABEL]: PASEO_BOT_OWNER_VALUE,
                        [PASEO_ORCHESTRATOR_BOT_LABEL]: botId,
                      },
                      pendingPermissions: [],
                    },
                  };
                },
                timeline: {
                  refetch: async () => {
                    if (agId === "ag-shell-fail") {
                      return {
                        epoch: "e1",
                        entries: [
                          {
                            turnId: "t-shell-1",
                            item: {
                              type: "tool_call",
                              status: "completed",
                              detail: { type: "shell", exitCode: 1 },
                            },
                          },
                          {
                            turnId: "t-shell-1",
                            item: {
                              type: "tool_call",
                              status: "completed",
                              detail: { type: "read" },
                            },
                          },
                          {
                            turnId: "t-shell-1",
                            item: { type: "assistant_message", text: "完工 [DONE]" },
                          },
                        ],
                      };
                    }
                    return {
                      epoch: "e1",
                      entries: [{ item: { type: "assistant_message", text: "完工 [DONE]" } }],
                    };
                  },
                },
              }),
            },
          }) as unknown as PaseoApi,
        wakeButler: async () => {},
        probeGit: async (cwd) =>
          cwd.endsWith("clean")
            ? makeGitDelta({
                dirtyFiles: [],
                changedFiles: [],
                changedFilesCount: 0,
                changedLinesCount: 0,
                unmergedCommits: 0,
                canSafeArchive: true,
              })
            : makeGitDelta({ changedFilesCount: 2, changedLinesCount: 20, dirtyFiles: ["a.ts"], canSafeArchive: false }),
        now: () => nowMs,
      });

      // (a) Empty metadata hook -> refresh() recovers labels & expectsCodeChange=false -> clean archive called with force=false
      const cleanDecision = await p06Bus.handleAgentTurnAfter({
        agent: { id: "ag-refresh-no-code", workspaceId: "wks-clean-1", cwd: join(dir, "clean"), metadata: {} },
        turnId: "t-clean-1",
        outcome: { kind: "completed" },
      });
      assert.equal(cleanDecision?.state, "VERIFIED_DONE");
      assert.equal(archivedCalls.length, 1);
      assert.deepEqual(archivedCalls[0], { wsId: "wks-clean-1", opts: { force: false } });

      // (b) P1-3: Replaying exact same turnId is idempotently ignored
      const replayDecision = await p06Bus.handleAgentTurnAfter({
        agent: { id: "ag-refresh-no-code", workspaceId: "wks-clean-1", cwd: join(dir, "clean"), metadata: {} },
        turnId: "t-clean-1",
        outcome: { kind: "completed" },
      });
      assert.equal(replayDecision, null, "相同 turnId 重放必须幂等跳过");
      assert.equal(archivedCalls.length, 1);

      // (c) Dirty workspace hard-skips archive and reports dirty note in P1 summary
      const dirtyDecision = await p06Bus.handleAgentTurnAfter({
        agent: { id: "ag-dirty-skip", workspaceId: "wks-dirty-1", cwd: join(dir, "dirty"), metadata: {} },
        turnId: "t-dirty-1",
        outcome: { kind: "completed" },
      });
      assert.equal(dirtyDecision?.state, "VERIFIED_DONE");
      assert.equal(archivedCalls.length, 1, "脏工作区严禁调用 workspaces.archive");
      assert.ok(p1Delivered.some((m) => m.text.includes("已跳过自动归档")));

      // (d) Pending permissions discovered via refresh() -> BLOCKED_ON_HUMAN
      const permDecision = await p06Bus.handleAgentTurnAfter({
        agent: { id: "ag-refresh-perm", workspaceId: "wks-perm-1", cwd: join(dir, "dirty"), metadata: {} },
        turnId: "t-perm-1",
        outcome: { kind: "completed" },
      });
      assert.equal(permDecision?.state, "BLOCKED_ON_HUMAN");

      // (e) Paseo 0.22 shell exitCode=1 followed by read tool -> MUST NOT wash away failure -> auto_retry
      const shellFailDecision = await p06Bus.handleAgentTurnAfter({
        agent: { id: "ag-shell-fail", workspaceId: "wks-dirty-1", cwd: join(dir, "dirty"), metadata: {} },
        turnId: "t-shell-1",
        outcome: { kind: "completed" },
      });
      assert.equal(shellFailDecision?.state, "AUTO_RETRY_OR_EVAL");
      assert.equal(shellFailDecision?.action, "auto_retry");
      assert.equal(nudges.length, 1);

      // (f) P1-3: claimTurnEpoch with setStatus="evaluating" prevents scanner from picking up in-flight evaluation,
      //     and leases older than 5 minutes are automatically reclaimed by scanStalledManagedRuns()
      db.upsertManagedRun({ agentId: "ag-eval-lease", botId, status: "running", now: nowMs - 30 * 60_000 });
      assert.equal(db.claimTurnEpoch("ag-eval-lease", 1, nowMs, { setStatus: "evaluating" }), true);
      assert.equal(db.getManagedRun("ag-eval-lease")?.status, "evaluating");
      const scanned = await p06Bus.scanStalledManagedRuns();
      assert.equal(scanned.some((s) => s.agentId === "ag-eval-lease"), false);

      // Advance clock by 6 minutes -> stale evaluating lease is reclaimed and evaluated by scanner
      nowMs += 6 * 60_000;
      const scannedAfterLeaseExpiry = await p06Bus.scanStalledManagedRuns();
      assert.equal(
        scannedAfterLeaseExpiry.some((s) => s.agentId === "ag-eval-lease"),
        true,
        "超过 5 分钟的僵尸 evaluating 租约必须被巡检自动回收并重新评估",
      );

      p06Bus.stop();

      // 7. P1-1 + P1-3 + P2-5 regression:
      //    - refreshAgentFacts failure/timeout NEVER writes negative cache; singleflight deduplicates concurrent refreshes
      //    - Post-claim exception rolls back evaluating lease + notifies owner
      //    - spawn_evaluator blocked wakeButler failure degrades to direct owner delivery
      //    - gitDelta === null Fail-Closed skips workspace archive
      let refreshCalls = 0;
      let shouldFailRefresh = true;
      let releaseConcurrentRefresh!: () => void;
      const concurrentRefreshGate = new Promise<void>((resolve) => {
        releaseConcurrentRefresh = resolve;
      });
      const fallbackDelivered: OwnerDeliveryMessage[] = [];
      let nullArchiveCalls = 0;

      const resilienceBus = new TriggerBus({
        db,
        resolvePolicy: () =>
          resolveOrchestrationPolicy({
            preset: "fast", // archiveCleanSpace = "auto"
            coalesceWindowSec: 0,
            hourlyP1Quota: 10,
            autonomy: {
              nudgeWorker: "auto",
              spawnEvaluator: "auto",
              archiveCleanSpace: "auto",
              archiveDirtySpace: "ask_human",
            },
          }),
        deliveryRouter: {
          resolveOwnerTarget: async () => ({ botId, botName: "管家", channel: "yach", chatId: "user:owner" }),
          deliverToOwner: async (msg) => {
            fallbackDelivered.push(msg);
            return { delivered: true, botId, chatId: "user:owner", messageId: `fb-${fallbackDelivered.length}` };
          },
        },
        dispatchPort: {
          dispatchWorker: async () => ({ agentId: "ag-x", workspaceId: null, serverId: null, labels: {} }),
          nudgeWorker: async () => {
            throw new Error("simulated nudge RPC failure");
          },
          stopWorker: async () => {},
        },
        verificationGate: {
          verify: async () => ({
            verdict: "blocked",
            summary: "发现高危问题",
            findings: [{ severity: "blocker", message: "missing auth check" }],
          }),
        },
        resolveClient: async () =>
          ({
            workspaces: {
              archive: async () => {
                nullArchiveCalls += 1;
                return { requestId: "r-null", workspaceId: "wks-null", archivedAt: new Date().toISOString(), error: null };
              },
            },
            agents: {
              ref: (agId: string) => ({
                refresh: async () => {
                  refreshCalls += 1;
                  if (agId === "ag-transient-fail" && shouldFailRefresh) {
                    throw new Error("transient refresh error");
                  }
                  if (agId === "ag-singleflight") {
                    await concurrentRefreshGate;
                  }
                  return {
                    agent: {
                      id: agId,
                      workspaceId: agId === "ag-null-git" ? "wks-null" : "wks-res",
                      labels: {
                        [PASEO_MANAGED_BY_LABEL]: PASEO_BOT_OWNER_VALUE,
                        [PASEO_ORCHESTRATOR_BOT_LABEL]: botId,
                        [PASEO_EXPECTS_CODE_CHANGE_LABEL]: agId === "ag-null-git" ? "false" : "true",
                      },
                      pendingPermissions: [],
                    },
                  };
                },
                timeline: {
                  refetch: async () => ({
                    epoch: "e1",
                    entries: [
                      ...(agId === "ag-eval-throw"
                        ? [{ item: { type: "tool_call", status: "completed", detail: { type: "shell", exitCode: 1 } } }]
                        : []),
                      { item: { type: "assistant_message", text: "完工 [DONE]" } },
                    ],
                  }),
                },
              }),
            },
          }) as unknown as PaseoApi,
        wakeButler: async () => {
          throw new Error("butler offline");
        },
        probeGit: async (cwd) => {
          if (cwd.endsWith("nullgit")) return null as unknown as GitDeltaReport;
          if (cwd.endsWith("highrisk")) {
            return makeGitDelta({ changedFiles: ["server/auth/jwt.ts"], changedFilesCount: 1, changedLinesCount: 20 });
          }
          return makeGitDelta({ changedFilesCount: 1, changedLinesCount: 10 });
        },
        now: () => nowMs,
      });

      // (7a) P1-1: Transient refresh failure MUST NOT poison cache with 60s negative entry
      const miss1 = await resilienceBus.handleAgentTurnAfter({
        agent: { id: "ag-transient-fail", workspaceId: "wks-res", cwd: dir, metadata: {} },
        turnId: "t-tr-1",
        outcome: { kind: "completed" },
      });
      assert.equal(miss1, null);
      shouldFailRefresh = false;
      const hitAfterFail = await resilienceBus.handleAgentTurnAfter({
        agent: { id: "ag-transient-fail", workspaceId: "wks-res", cwd: dir, metadata: {} },
        turnId: "t-tr-2",
        outcome: { kind: "completed" },
      });
      assert.equal(hitAfterFail?.state, "VERIFIED_DONE", "refresh 失败不得写负缓存，后续事件必须立即恢复识别");

      // (7b) P1-1: Singleflight deduplicates concurrent refreshes on same agent.id
      const callsBeforeSf = refreshCalls;
      const sf1 = resilienceBus.handleAgentPermissionBefore({
        agent: { id: "ag-singleflight", workspaceId: "wks-res", cwd: dir, metadata: {} },
        request: { id: "perm-sf-1", name: "bash" },
      });
      const sf2 = resilienceBus.handleAgentPermissionBefore({
        agent: { id: "ag-singleflight", workspaceId: "wks-res", cwd: dir, metadata: {} },
        request: { id: "perm-sf-2", name: "bash" },
      });
      await new Promise((r) => setTimeout(r, 15));
      releaseConcurrentRefresh();
      const [rSf1, rSf2] = await Promise.all([sf1, sf2]);
      assert.equal(rSf1, true);
      assert.equal(rSf2, true);
      assert.equal(refreshCalls - callsBeforeSf, 1, "并发 refresh 必须通过 singleflight 去重为 1 次");

      // (7c) P1-3: Exception after claiming evaluating lease rolls back status and notifies owner
      const throwRes = await resilienceBus.handleAgentTurnAfter({
        agent: { id: "ag-eval-throw", workspaceId: "wks-res", cwd: dir, metadata: {} },
        turnId: "t-throw-1",
        outcome: { kind: "completed" },
      });
      assert.equal(throwRes, null);
      assert.notEqual(
        db.getManagedRun("ag-eval-throw")?.status,
        "evaluating",
        "评估异常必须释放 evaluating 租约防永久僵尸",
      );
      assert.ok(fallbackDelivered.some((m) => m.text.includes("完工评估异常")));

      // (7d) P1-3: spawn_evaluator blocked wakeButler failure degrades cleanly to owner delivery
      const evalFallbackRes = await resilienceBus.handleAgentTurnAfter({
        agent: { id: "ag-eval-fb", workspaceId: "wks-res", cwd: join(dir, "highrisk"), metadata: {} },
        turnId: "t-eval-fb-1",
        outcome: { kind: "completed" },
      });
      assert.equal(evalFallbackRes?.action, "spawn_evaluator");
      assert.ok(fallbackDelivered.some((m) => m.text.includes("发现高危问题")));

      // (7e) P2-5: gitDelta === null Fail-Closed skips workspace archive even on fast/auto policy
      const nullGitRes = await resilienceBus.handleAgentTurnAfter({
        agent: { id: "ag-null-git", workspaceId: "wks-null", cwd: join(dir, "nullgit"), metadata: {} },
        turnId: "t-null-git-1",
        outcome: { kind: "completed" },
      });
      assert.equal(nullGitRes?.state, "VERIFIED_DONE");
      assert.equal(nullArchiveCalls, 0, "gitDelta 为空时必须 Fail-Closed 跳过自动归档");
      assert.ok(fallbackDelivered.some((m) => m.text.includes("未获取仓库状态")));

      resilienceBus.stop();
    } finally {
      db.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("5. `.worktreeinclude` Safe File Propagation", () => {
  it("copies included local files, respects !negation, blocks traversal/symlinks/untrusted, and preserves existing", async () => {
    const root = await mkdtemp(join(tmpdir(), "paseo-wt-inc-"));
    const src = join(root, "source");
    const dst = join(root, "worktree");
    const outside = join(root, "secret.txt");
    try {
      await mkdir(join(src, "config"), { recursive: true });
      await mkdir(dst, { recursive: true });
      await writeFile(outside, "TOP_SECRET", "utf8");
      await writeFile(join(src, ".env.local"), "PORT=3000\n", "utf8");
      await writeFile(join(src, "config", "dev.local.json"), '{"ok":true}\n', "utf8");
      await writeFile(join(src, "config", "skip.local.json"), '{"skip":true}\n', "utf8");
      await writeFile(join(src, "keep.env"), "OLD=1\n", "utf8");
      await writeFile(join(dst, "keep.env"), "EXISTING=1\n", "utf8");
      await symlink(outside, join(src, ".env.symlink"));
      await writeFile(
        join(src, ".worktreeinclude"),
        [
          "# local dev files",
          ".env.local",
          ".env.symlink",
          "keep.env",
          "config/*.local.json",
          "!config/skip.local.json",
          "../secret.txt",
          "/etc/passwd",
          ".git/config",
        ].join("\n"),
        "utf8",
      );

      // Untrusted worktree skips everything
      const untrustedRes = await applyWorktreeInclude({ path: dst, sourceCheckout: src, untrusted: true });
      assert.equal(untrustedRes.copied.length, 0);
      assert.ok(untrustedRes.skipped.some((s) => s.reason === "untrusted_worktree"));

      // Trusted worktree copies safely
      const res = await applyWorktreeInclude({ path: dst, sourceCheckout: src, untrusted: false });
      assert.deepEqual(res.copied.sort(), [".env.local", "config/dev.local.json"]);
      assert.equal(await readFile(join(dst, ".env.local"), "utf8"), "PORT=3000\n");
      assert.equal(await readFile(join(dst, "keep.env"), "utf8"), "EXISTING=1\n", "不得覆盖目标已存在文件");
      assert.equal(existsSync(join(dst, "config", "skip.local.json")), false);
      assert.equal(existsSync(join(dst, ".env.symlink")), false, "严禁复制软链");
      assert.ok(res.skipped.some((s) => s.reason === "symlink_rejected"));
      assert.ok(res.skipped.some((s) => s.reason === "unsafe_pattern"));

      // P1-6: Ignores build/cache dirs like dist/ and target/ even under ** rules
      await mkdir(join(src, "dist"), { recursive: true });
      await mkdir(join(src, "target"), { recursive: true });
      await writeFile(join(src, "dist", "out.local.json"), "{}", "utf8");
      await writeFile(join(src, "target", "out.local.json"), "{}", "utf8");
      await writeFile(join(src, ".worktreeinclude"), "**/*.local.json\n", "utf8");
      const dst2 = join(root, "worktree-2");
      await mkdir(dst2, { recursive: true });
      const res2 = await applyWorktreeInclude({ path: dst2, sourceCheckout: src, untrusted: false });
      assert.equal(res2.copied.some((p) => p.startsWith("dist/") || p.startsWith("target/")), false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("6. BotConsoleServer Loopback `POST /api/triggers` & ops-radar Wake Butler", () => {
  it("validates TriggerEnvelope (including omitted optional keys & ops-radar schema), wakes default butler on P0/delegateLaunch, deduplicates, and checks headers/CSRF", async () => {
    // Zod v4 omitted-optional-keys regression: minimal ops-radar payload without id/botId/poolId/agentId/workspaceId/serverId/url/createdAt
    const minimalParsed = triggerEnvelopeSchema.parse({
      source: "ops-radar",
      dedupeKey: "ops-radar:m1:i1:urgent",
      severity: "P0",
      title: "x",
      summary: "y",
      occurredAt: "2026-12-26T00:00:00.000Z",
      payload: {},
    });
    assert.equal(minimalParsed.source, "ops-radar");
    assert.equal(minimalParsed.severity, "P0");
    assert.equal(minimalParsed.botId, undefined);

    // Null fields + legacy severity normalization (`critical -> P0`, `warning -> P2`, `info -> P1`) + `createdAt`
    const normalizedOps = triggerEnvelopeSchema.parse({
      source: "ops-radar",
      dedupeKey: "ops-radar:null-fields",
      severity: "critical",
      botId: null,
      poolId: "pool-1",
      workspaceId: null,
      agentId: null,
      taskRef: null,
      url: "https://console.example.invalid/inc/1",
      title: "核心服务 5xx 飙升",
      summary: "P99 超阈值",
      createdAt: "2026-12-26T00:00:00.000Z",
      payload: { delegateLaunch: true },
    });
    assert.equal(normalizedOps.severity, "P0");
    assert.equal(normalizedOps.botId, undefined);
    assert.equal(normalizedOps.occurredAt, "2026-12-26T00:00:00.000Z");

    const dir = await mkdtemp(join(tmpdir(), "paseo-console-trig-"));
    const db = new RuntimeDb(join(dir, "runtime.sqlite"));
    const defaultButlerId = randomUUID();
    const wokenBriefs: Array<{ botId: string; brief: string; dedupeKey: string }> = [];
    const bus = new TriggerBus({
      db,
      resolvePolicy: () => resolveOrchestrationPolicy({ preset: "balanced", coalesceWindowSec: 60 }),
      deliveryRouter: {
        resolveOwnerTarget: async () => ({ botId: defaultButlerId, botName: "管家", channel: "yach", chatId: "user:owner" }),
        deliverToOwner: async () => ({ delivered: true, botId: defaultButlerId, chatId: "user:owner" }),
      },
      dispatchPort: {
        dispatchWorker: async () => ({ agentId: "ag-x", workspaceId: null, serverId: null, labels: {} }),
        nudgeWorker: async () => {},
        stopWorker: async () => {},
      },
      resolveClient: async () => ({}) as PaseoApi,
      resolveDefaultButlerBotId: () => defaultButlerId,
      wakeButler: async (input) => {
        wokenBriefs.push({ botId: input.botId, brief: input.brief, dedupeKey: input.dedupeKey });
      },
    });
    const server = new BotConsoleServer({
      config: { enabled: true, host: "127.0.0.1", port: 0, publicUrl: "" },
      configPath: join(dir, "console.json"),
      handlers: {
        list: async () => ({ channels: [], internalBots: [] }),
        saveEnabled: async () => {
          throw new Error("unused");
        },
        listSchedules: () => ({ schedules: [] }),
        listScheduleRuns: () => ({ runs: [] }),
        upsertSchedule: async () => {
          throw new Error("unused");
        },
        deleteSchedule: async () => ({ removed: false }),
        runScheduleNow: async () => ({ ok: true, status: "ok", delivered: true, detail: null }),
        getSpaceFiles: async () => {
          throw new Error("unused");
        },
        saveSpaceMarkdown: async () => ({ ok: true, spacePath: dir }),
        getSpaceCapabilities: async () => {
          throw new Error("unused");
        },
        saveSpaceCapabilities: async () => {
          throw new Error("unused");
        },
        getMemoryOverview: async () => {
          throw new Error("unused");
        },
        searchMemory: async () => ({ hits: [] }),
        saveMemory: async () => {
          throw new Error("unused");
        },
        forgetMemory: async () => ({ removed: false }),
        consolidateMemory: async () => ({ ok: true, summary: "" }),
        readMemoryDocument: async () => {
          throw new Error("unused");
        },
        listRecentActivity: () => ({ events: [] }),
        listBotActivity: () => ({ events: [] }),
        getHealthStatus: async () => ({}) as never,
        listWebhooks: () => ({ publicBaseUrl: null, webhooks: [] }),
        upsertWebhook: async () => ({}),
        deleteWebhook: async () => ({ deleted: false }),
        testWebhook: async () => ({}),
        ingestTrigger: (env) => bus.ingest(env),
        subscribeEvents: () => () => {},
        eventSnapshot: () => ({ version: 1, reason: "connected", at: new Date().toISOString() }),
      },
    });

    try {
      const ok = await server.start();
      assert.equal(ok, true);
      const base = `http://127.0.0.1:${server.boundPort}`;

      // 1. Minimal ops-radar P0 payload omitting ALL optional keys -> HTTP 200 + wakes default butler!
      const minimalOpsPayload = {
        source: "ops-radar",
        dedupeKey: "ops-radar:m1:i1:urgent",
        severity: "P0",
        title: "x",
        summary: "y",
        occurredAt: "2026-12-26T00:00:00.000Z",
        payload: {},
      };
      const rOps = await fetch(`${base}/api/triggers`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Paseo-Trigger-Source": "ops-radar",
        },
        body: JSON.stringify(minimalOpsPayload),
      });
      assert.equal(rOps.status, 200);
      const bOps = (await rOps.json()) as {
        ok: boolean;
        accepted: boolean;
        deduplicated: boolean;
        wokenButler: boolean;
      };
      assert.equal(bOps.ok, true);
      assert.equal(bOps.accepted, true);
      assert.equal(bOps.deduplicated, false);
      assert.equal(bOps.wokenButler, true);
      assert.equal(wokenBriefs.length, 1);
      assert.equal(wokenBriefs[0]!.botId, defaultButlerId);

      // 2. Duplicate dedupeKey is idempotently deduplicated without waking butler twice
      const rOps2 = await fetch(`${base}/api/triggers`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(minimalOpsPayload),
      });
      assert.equal(rOps2.status, 200);
      const bOps2 = (await rOps2.json()) as { ok: boolean; deduplicated: boolean; wokenButler: boolean };
      assert.equal(bOps2.deduplicated, true);
      assert.equal(wokenBriefs.length, 1);

      // 3. project-notes with delegateLaunch + null fields + legacy severity "warning" -> wakes butler
      const rPn = await fetch(`${base}/api/triggers`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Paseo-Trigger-Source": "project-notes",
        },
        body: JSON.stringify({
          source: "project-notes",
          dedupeKey: "pn:task-7",
          severity: "warning",
          botId: null,
          poolId: "pool-9",
          taskRef: "TASK-7",
          title: "看板委托执行",
          summary: "请拉起实现子任务",
          createdAt: "2026-12-26T00:01:00.000Z",
          payload: { delegateLaunch: true },
        }),
      });
      assert.equal(rPn.status, 200);
      const bPn = (await rPn.json()) as { ok: boolean; wokenButler: boolean };
      assert.equal(bPn.wokenButler, true);
      assert.equal(wokenBriefs.length, 2);

      // 4. Invalid X-Paseo-Trigger-Source header rejected with 400
      const rBadHeader = await fetch(`${base}/api/triggers`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Paseo-Trigger-Source": "bad header with spaces!!",
        },
        body: JSON.stringify(minimalOpsPayload),
      });
      assert.equal(rBadHeader.status, 400);

      // 5. Invalid payload rejected by Zod with 400
      const rBad = await fetch(`${base}/api/triggers`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ source: "invalid.src", dedupeKey: "" }),
      });
      assert.equal(rBad.status, 400);

      // 6. Cross-site request blocked by CSRF guard with 403
      const rCsrf = await fetch(`${base}/api/triggers`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "Sec-Fetch-Site": "cross-site" },
        body: JSON.stringify(minimalOpsPayload),
      });
      assert.equal(rCsrf.status, 403);
    } finally {
      bus.stop();
      await server.stop();
      db.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("7. Lazy `im_dispatch_worker` Hiding, SDK `agentId` Capture & Async `im_paseo_agent(run)`", () => {
  it("hides im_dispatch_worker when same-host pm_dispatch exists, exposes it when absent or remote hosts exist", async () => {
    const dir = await mkdtemp(join(tmpdir(), "paseo-dispatch-tool-"));
    const db = new RuntimeDb(join(dir, "runtime.sqlite"));
    try {
      const botCfg = emptyBotConfig();
      botCfg.toolPolicy.profile = "personal_admin";
      const bot = connectionSchema.parse({
        id: randomUUID(),
        name: "个人管家",
        channel: "yach",
        appKey: "demo",
        enabled: true,
        target: null,
        policy: emptyPolicy(),
        bindings: {},
        bot: botCfg,
        revision: 1,
      }) as Connection;

      // Fake PaseoApi where `workspaces.create({ agent })` omits `result.agent` (matching @getpaseo/client quirk!)
      let passedAgentId = "";
      let passedLabels: Record<string, string> = {};
      let stampedWorkspaceMeta: Record<string, unknown> | null = null;
      const remoteHostsRequested: string[] = [];

      const makeApi = (): PaseoApi =>
        ({
          hosts: {
            client: async (serverId: string) => {
              remoteHostsRequested.push(serverId);
              return makeApi();
            },
          },
          workspaces: {
            create: async (opts: {
              agent?: { agentId?: string; labels?: Record<string, string> };
              onEvent?: (snap: unknown) => void;
            }) => {
              passedAgentId = opts.agent?.agentId ?? "";
              passedLabels = opts.agent?.labels ?? {};
              // Emit creation event snapshot while returning a workspace handle WITHOUT `.agent`!
              opts.onEvent?.({ agentId: passedAgentId });
              return {
                id: "wks-wt-1",
                setMetadata: async (patch: Record<string, unknown>) => {
                  stampedWorkspaceMeta = patch;
                },
              };
            },
          },
          agents: {
            create: async (opts: { agentId?: string; labels?: Record<string, string> }) => ({
              id: opts.agentId ?? "ag-direct",
              workspaceId: "wks-direct",
            }),
          },
        }) as unknown as PaseoApi;

      const hostResolver = new HostClientResolver(async () => makeApi());
      const dispatchPort = new SdkDispatchPort({ hostResolver, runtimeDb: db });

      // Case A: same-host `pm_dispatch` present & no remote hosts -> MUST hide `im_dispatch_worker`
      const withPmTools = buildBotAgentTools({
        bot,
        spacePath: dir,
        defaultChatId: null,
        a2aTrace: [],
        scheduler: { list: () => [] } as never,
        a2a: {} as never,
        existingToolNames: new Set(["pm_dispatch"]),
        hasRemoteHosts: false,
        dispatchPort,
        onMemoryChanged: () => {},
      });
      assert.equal(
        withPmTools.some((t) => t.name === "im_dispatch_worker"),
        false,
        "同机已有 pm_dispatch 且无远端主机时必须隐藏 im_dispatch_worker",
      );

      // Case A2 (P0-5): `projectNotesInstalled: true` hides `im_dispatch_worker` EVEN WHEN `existingToolNames` does NOT have `pm_dispatch`
      // (closes alphabetical hook execution order race where paseo-bot runs before paseo-project-notes!)
      const hookRaceTools = buildBotAgentTools({
        bot,
        spacePath: dir,
        defaultChatId: null,
        a2aTrace: [],
        scheduler: { list: () => [] } as never,
        a2a: {} as never,
        existingToolNames: new Set(),
        projectNotesInstalled: true,
        hasRemoteHosts: false,
        dispatchPort,
        onMemoryChanged: () => {},
      });
      assert.equal(
        hookRaceTools.some((t) => t.name === "im_dispatch_worker"),
        false,
        "即使 Hook 字母序先于 paseo-project-notes，探测到已装看板插件也必须隐藏 im_dispatch_worker",
      );

      // Case B: `pm_dispatch` absent -> exposes `im_dispatch_worker`
      const withoutPmTools = buildBotAgentTools({
        bot,
        spacePath: dir,
        defaultChatId: null,
        a2aTrace: [],
        scheduler: { list: () => [] } as never,
        a2a: {} as never,
        existingToolNames: new Set(),
        projectNotesInstalled: false,
        hasRemoteHosts: false,
        dispatchPort,
        onMemoryChanged: () => {},
      });
      const dispatchTool = withoutPmTools.find((t) => t.name === "im_dispatch_worker");
      assert.ok(dispatchTool, "无 pm_dispatch 时应注入 im_dispatch_worker");

      // Case C: `projectNotesInstalled` + remote hosts configured -> exposes `im_dispatch_worker`,
      // but blocks local dispatch without serverId so local tasks still go through `pm_dispatch`
      const remoteTools = buildBotAgentTools({
        bot,
        spacePath: dir,
        defaultChatId: null,
        a2aTrace: [],
        scheduler: { list: () => [] } as never,
        a2a: {} as never,
        existingToolNames: new Set(),
        projectNotesInstalled: true,
        hasRemoteHosts: true,
        dispatchPort,
        onMemoryChanged: () => {},
      });
      const remoteDispatchTool = remoteTools.find((t) => t.name === "im_dispatch_worker");
      assert.ok(remoteDispatchTool);
      const blockedLocal = await remoteDispatchTool!.execute({ prompt: "本地绕过看板", cwd: "/workspace/demo" }, {} as never);
      assert.equal(blockedLocal.isError, true, "已装看板插件时，im_dispatch_worker 必须拒绝未指定远端 serverId 的本机派发");

      // Execute `im_dispatch_worker` with worktree branchName + remote host -> verifies pre-generated UUID capture & 5 standard labels
      const res = await dispatchTool.execute(
        {
          prompt: "修复构建错误",
          cwd: "/workspace/demo-repo",
          branchName: "feat/fix-build",
          taskRef: "TASK-99",
          serverId: "host-remote-1",
          expectsCodeChange: true,
        },
        {} as never,
      );
      assert.notEqual(res.isError, true);
      assert.ok(passedAgentId.length > 10, "必须预生成 UUID 并传入 agent.agentId");
      assert.deepEqual(remoteHostsRequested, ["host-remote-1"]);
      assert.equal(passedLabels[PASEO_MANAGED_BY_LABEL], PASEO_BOT_OWNER_VALUE);
      assert.equal(passedLabels[PASEO_NOTIFY_OWNER_LABEL], PASEO_BOT_OWNER_VALUE);
      assert.equal(passedLabels[PASEO_WAKE_OWNER_LABEL], PASEO_WAKE_OWNER_DEFAULT);
      assert.equal(passedLabels[PASEO_DISPATCH_DEPTH_LABEL], "1");
      assert.equal(passedLabels[PASEO_ORCHESTRATOR_BOT_LABEL], bot.id);
      assert.equal(passedLabels[PASEO_TASK_REF_LABEL], "TASK-99");
      assert.equal((stampedWorkspaceMeta as Record<string, unknown> | null)?.["paseo.notify.owner"], "paseo-bot");

      const managed = db.getManagedRun(passedAgentId);
      assert.ok(managed, "派发后必须落盘 runtimeDb.managed_runs");
      assert.equal(managed!.workspaceId, "wks-wt-1");
      assert.equal(managed!.serverId, "host-remote-1");

      // P1-7: SdkDispatchPort rejects missing workspaceId && cwd (no process.cwd() fallback)
      await assert.rejects(
        () => dispatchPort.dispatchWorker({ botId: bot.id, prompt: "no dir" }),
        /明确提供 workspaceId 或 cwd/,
      );

      // P1-7: Legacy host rejecting caller-selected agentId ("Update the host") retries cleanly without agentId,
      // and stopWorker falls back to archive()
      let legacyCreateCalls = 0;
      let archivedAgentCalls = 0;
      const legacyHostDispatch = new SdkDispatchPort({
        hostResolver: new HostClientResolver(
          async () =>
            ({
              agents: {
                create: async (opts: { agentId?: string }) => {
                  legacyCreateCalls += 1;
                  if (opts.agentId) throw new Error("Update the host to use agentId");
                  return { id: "ag-legacy-fallback", workspaceId: "wks-legacy" };
                },
                ref: () => ({
                  archive: async () => {
                    archivedAgentCalls += 1;
                  },
                }),
              },
            }) as unknown as PaseoApi,
        ),
        runtimeDb: db,
      });
      const legacyReceipt = await legacyHostDispatch.dispatchWorker({
        botId: bot.id,
        prompt: "compat test",
        cwd: "/workspace/legacy",
      });
      assert.equal(legacyCreateCalls, 2);
      assert.equal(legacyReceipt.agentId, "ag-legacy-fallback");
      await legacyHostDispatch.stopWorker({ agentId: "ag-legacy-fallback" });
      assert.equal(archivedAgentCalls, 1);
      assert.equal(db.getManagedRun("ag-legacy-fallback")?.status, "archived");

      // Legacy host without `paseo.hosts.client` throws clear UserFacingError
      const legacyResolver = new HostClientResolver(async () => ({}) as PaseoApi);
      await assert.rejects(() => legacyResolver.resolve("host-remote-2"), /缺少 paseo\.hosts\.client/);

      // P0-5: `im_paseo_agent(action="run")` refuses bare local dispatch when `blockSameHostBareRun: true`
      const blockedAdminTools = buildPaseoAdminTools({
        dlp: botCfg.dlp,
        blockSameHostBareRun: true,
        runner: async () => {
          throw new Error("should not invoke CLI when blocked");
        },
      });
      const blockedAgentTool = blockedAdminTools.find((t) => t.name === "im_paseo_agent")!;
      const blockedRunRes = await blockedAgentTool.execute({ action: "run", prompt: "裸跑任务" }, {} as never);
      assert.equal(blockedRunRes.isError, true);
      assert.ok(String(blockedRunRes.text ?? "").includes("pm_dispatch"));

      // `im_paseo_agent(action="run")` CLI fallback passes `--no-wait` (non-blocking) when not blocked
      const cliArgs: string[][] = [];
      const adminTools = buildPaseoAdminTools({
        dlp: botCfg.dlp,
        runner: async (args) => {
          cliArgs.push([...args]);
          return { stdout: '{"agentId":"cli-ag-1"}', stderr: "" };
        },
      });
      const agentTool = adminTools.find((t) => t.name === "im_paseo_agent")!;
      await agentTool.execute({ action: "run", prompt: "跑单测" }, {} as never);
      assert.ok(cliArgs[0]?.includes("--no-wait"), "CLI fallback run 必须带 --no-wait 消除阻塞超时");
    } finally {
      db.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("extractWorkerSignalTag handles [PASEO_*] markers, natural Chinese completion, and negation guards", () => {
    assert.equal(extractWorkerSignalTag("全部检查完毕\n[PASEO_DONE] Round 2 实机验真通过"), "DONE");
    assert.equal(extractWorkerSignalTag("[PASEO_NEED_HUMAN] 请确认删除生产表"), "NEED_HUMAN");
    assert.equal(extractWorkerSignalTag("[PASEO_BLOCKED] 缺少上游凭据"), "BLOCKED");
    assert.equal(extractWorkerSignalTag("[PASEO_PROGRESS] 正在运行回归测试"), "PROGRESS");
    assert.equal(extractWorkerSignalTag("已完成全部验收步骤，未修改任何文件。"), "DONE");
    assert.equal(extractWorkerSignalTag("已完成前两步，但 [PASEO_NEED_HUMAN] 需要确认分支"), "NEED_HUMAN");
    assert.equal(extractWorkerSignalTag("无需人工干预，[PASEO_DONE] 全部通过"), "DONE");
    assert.equal(extractWorkerSignalTag("任务尚未完成，等待进一步指令"), "UNKNOWN");
  });
});
