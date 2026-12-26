/**
 * Fusion Slice F3 cross-plugin alignment tests:
 *   1. Routing security isolation (`im/policy-profile`, conditional `paseo.role=orchestrator`, `paseo-bot.kind=bot-space`)
 *   2. Image subagent containment (`paseo.parent-agent-id`, `im/subagent=image-generator`, `paseo-bot.kind=image-subagent`)
 *   3. TriggerBus friendly task titles (`paseo.task-title`) & safe shared-Space archiving (archive warnings without force)
 *   4. Tool-gating deadlock fix (background & direct Paseo UI opens vs qualifying pm_dispatch sessions, plus restricted-profile containment)
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  IMAGE_WORKSPACE_KIND_META_KEY,
  runGeminiImageSubagent,
  SUBAGENT_PARENT_AGENT_LABEL,
  SUBAGENT_ROLE_LABEL,
} from "../server/image-subagent.ts";
import { Manager } from "../server/manager.ts";
import { buildPaseoAdminTools } from "../server/paseo-admin.ts";
import type { PaseoApi } from "../server/paseo-types.ts";
import {
  BOT_WORKSPACE_KIND_META_KEY,
  CONNECTION_LABEL,
  CONVERSATION_LABEL,
  PASEO_ROLE_LABEL,
  POLICY_PROFILE_LABEL,
  Router,
  SPACE_LABEL,
} from "../server/routing.ts";
import { RuntimeDb } from "../server/runtime-db.ts";
import type { DispatchPort, OwnerDeliveryMessage, OwnerDeliveryRouter } from "../server/spi.ts";
import { StateStore } from "../server/state-store.ts";
import { buildBotAgentTools, sessionQualifiesForPmDispatch } from "../server/tools.ts";
import { PASEO_TASK_TITLE_LABEL, TriggerBus } from "../server/trigger-bus.ts";
import { connectionSchema, emptyBotConfig, emptyPolicy, type Connection } from "../shared/config.ts";
import {
  PASEO_BOT_OWNER_VALUE,
  PASEO_MANAGED_BY_LABEL,
  PASEO_ORCHESTRATOR_BOT_LABEL,
  PASEO_TASK_REF_LABEL,
  resolveOrchestrationPolicy,
} from "../shared/orchestration-policy.ts";
import type { GitDeltaReport } from "../server/git-gate.ts";

function makeBotConnection(
  dir: string,
  profile: "personal_admin" | "ops_triage_readonly" | "standard" | "custom",
  overrides?: { id?: string; allowPaseoAdmin?: boolean; allowImageGen?: boolean },
): Connection {
  const botCfg = emptyBotConfig();
  botCfg.toolPolicy.profile = profile;
  if (overrides?.allowPaseoAdmin !== undefined) {
    botCfg.toolPolicy.allowPaseoAdmin = overrides.allowPaseoAdmin;
  }
  if (overrides?.allowImageGen !== undefined) {
    botCfg.toolPolicy.allowImageGen = overrides.allowImageGen;
  }
  return connectionSchema.parse({
    id: overrides?.id ?? randomUUID(),
    channel: "yach",
    name: `Bot-${profile}`,
    enabled: true,
    appKey: "demo-key",
    target: {
      kind: "space",
      path: dir,
      profile: { provider: "omp/demo-model", systemPrompt: "" },
    },
    policy: emptyPolicy(),
    bindings: {},
    bot: botCfg,
    revision: 1,
  });
}

function makeCleanGitDelta(overrides: Partial<GitDeltaReport> = {}): GitDeltaReport {
  return {
    isGitRepo: true,
    head: "abc123456789",
    branch: "feat/demo",
    dirtyFiles: [],
    diffStat: " src/demo.ts | 5 +++++",
    changedFiles: ["src/demo.ts"],
    changedFilesCount: 1,
    changedLinesCount: 5,
    unmergedCommits: 0,
    deletedOrSkippedTests: [],
    progressFp: "fp-clean-1",
    canSafeArchive: true,
    ...overrides,
  };
}

describe("F3-1: Routing security labels & bot-space workspace metadata", () => {
  it("stamps im/policy-profile always, paseo.role=orchestrator ONLY for personal_admin, and paseo-bot.kind=bot-space on bot workspaces", async () => {
    const dir = await mkdtemp(join(tmpdir(), "paseo-f3-routing-"));
    try {
      const wsCreateReqs: Array<{ metadata?: Record<string, unknown>; title?: string }> = [];
      const agentCreateLabels: Array<{ conv: string; labels: Record<string, string> }> = [];
      let wsCounter = 0;

      const makeFakeApi = (existingList: Array<Record<string, unknown>> = [], onSetMeta?: (patch: Record<string, unknown>) => void) =>
        ({
          workspaces: {
            list: async () => ({ entries: existingList }),
            ref: (id: string) => ({
              id,
              refresh: async () => ({ id, workspaceDirectory: dir, archivingAt: null }),
              setMetadata: async (patch: Record<string, unknown>) => {
                onSetMeta?.(patch);
              },
              agents: {
                create: async (payload: { labels: Record<string, string> }) => {
                  agentCreateLabels.push({
                    conv: payload.labels[CONVERSATION_LABEL] ?? "",
                    labels: payload.labels,
                  });
                  return {
                    id: `ag-${agentCreateLabels.length}`,
                    refresh: async () => ({
                      agent: { id: `ag-${agentCreateLabels.length}`, workspaceId: id, archivedAt: null, status: "idle" },
                    }),
                  };
                },
              },
            }),
            create: async (req: { metadata?: Record<string, unknown>; title?: string }) => {
              wsCreateReqs.push(req);
              wsCounter += 1;
              const id = `wks-bot-${wsCounter}`;
              return {
                id,
                refresh: async () => ({ id, workspaceDirectory: dir, archivingAt: null }),
                agents: {
                  create: async (payload: { labels: Record<string, string> }) => {
                    agentCreateLabels.push({
                      conv: payload.labels[CONVERSATION_LABEL] ?? "",
                      labels: payload.labels,
                    });
                    return {
                      id: `ag-${agentCreateLabels.length}`,
                      refresh: async () => ({
                        agent: { id: `ag-${agentCreateLabels.length}`, workspaceId: id, archivedAt: null, status: "idle" },
                      }),
                    };
                  },
                },
              };
            },
          },
          agents: { ref: () => ({ refresh: async () => null }) },
        }) as unknown as PaseoApi;

      // 1. personal_admin creates bot-space workspace with metadata + orchestrator role label
      const adminDir = join(dir, "admin-space");
      const adminRouter = new Router(async () => makeFakeApi());
      const adminConn = makeBotConnection(adminDir, "personal_admin");
      const adminState = new StateStore(adminConn.id, join(dir, "admin-state.json"));
      await adminState.load();
      await adminRouter.prepare(adminConn, adminState, "owner:main", "主人主会话");

      assert.equal(wsCreateReqs.length, 1);
      assert.equal(wsCreateReqs[0]!.metadata?.[BOT_WORKSPACE_KIND_META_KEY], "bot-space");
      const adminLabels = agentCreateLabels[0]!.labels;
      assert.equal(adminLabels[CONNECTION_LABEL], adminConn.id);
      assert.equal(adminLabels[POLICY_PROFILE_LABEL], "personal_admin");
      assert.equal(adminLabels[PASEO_ROLE_LABEL], "orchestrator");

      // 2. ops_triage_readonly stamps im/policy-profile and NEVER gets paseo.role (even if spoofed via extraLabels)
      const opsDir = join(dir, "ops-space");
      const opsRouter = new Router(async () => makeFakeApi());
      const opsConn = makeBotConnection(opsDir, "ops_triage_readonly");
      const opsState = new StateStore(opsConn.id, join(dir, "ops-state.json"));
      await opsState.load();
      await opsRouter.prepare(opsConn, opsState, "group:g1", "线上群", {
        extraLabels: {
          [PASEO_ROLE_LABEL]: "orchestrator",
          [POLICY_PROFILE_LABEL]: "personal_admin",
        },
      });
      const opsLabels = agentCreateLabels[1]!.labels;
      assert.equal(opsLabels[POLICY_PROFILE_LABEL], "ops_triage_readonly");
      assert.equal(opsLabels[PASEO_ROLE_LABEL], undefined, "ops_triage_readonly 不得携带 paseo.role");

      // 3. standard stamps im/policy-profile and NEVER gets paseo.role
      const stdDir = join(dir, "std-space");
      const stdRouter = new Router(async () => makeFakeApi());
      const stdConn = makeBotConnection(stdDir, "standard");
      const stdState = new StateStore(stdConn.id, join(dir, "std-state.json"));
      await stdState.load();
      await stdRouter.prepare(stdConn, stdState, "group:g2", "标准群");
      const stdLabels = agentCreateLabels[2]!.labels;
      assert.equal(stdLabels[POLICY_PROFILE_LABEL], "standard");
      assert.equal(stdLabels[PASEO_ROLE_LABEL], undefined, "standard 不得携带 paseo.role");

      // 4. Existing reused bot-space workspace missing paseo-bot.kind gets backfilled via setMetadata
      const reuseDir = join(dir, "reuse-space");
      const patches: Array<Record<string, unknown>> = [];
      const reuseRouter = new Router(async () =>
        makeFakeApi(
          [{ id: "wks-legacy-space", workspaceDirectory: reuseDir, archivingAt: null, metadata: {} }],
          (patch) => patches.push(patch),
        ),
      );
      const reuseConn = makeBotConnection(reuseDir, "personal_admin");
      const reuseState = new StateStore(reuseConn.id, join(dir, "reuse-state.json"));
      await reuseState.load();
      await reuseRouter.prepare(reuseConn, reuseState, "owner:main", "复用主会话");
      assert.deepEqual(patches, [{ [BOT_WORKSPACE_KIND_META_KEY]: "bot-space" }]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("F3-2: Image subagent containment (parent-agent-id & image-subagent workspace metadata)", () => {
  it("stamps paseo.parent-agent-id and workspace metadata paseo-bot.kind=image-subagent, and forwards parentAgentId from im_image_generate", async () => {
    const spacePath = await mkdtemp(join(tmpdir(), "paseo-f3-imgsub-"));
    try {
      const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      const bot = makeBotConnection(spacePath, "personal_admin", { allowImageGen: true });
      const wsReqs: Array<{ metadata?: Record<string, unknown>; source?: { path?: string } }> = [];
      const agentReqs: Array<{ labels?: Record<string, string> }> = [];

      const fakeApi = {
        workspaces: {
          list: async () => ({ entries: [] }),
          create: async (req: { metadata?: Record<string, unknown>; source?: { path?: string } }) => {
            wsReqs.push(req);
            const wsDir = req.source?.path ?? "";
            return {
              id: "wks-img-iso",
              agents: {
                create: async (agentReq: { labels?: Record<string, string> }) => {
                  agentReqs.push(agentReq);
                  const outFile = join(wsDir, "cover-01.png");
                  return {
                    id: "ag-img-child-1",
                    async send() {
                      await writeFile(outFile, pngBytes);
                    },
                    async waitForFinish() {
                      return {
                        status: "idle" as const,
                        final: null,
                        error: null,
                        lastMessage: JSON.stringify({ files: [outFile] }),
                      };
                    },
                    async archive() {},
                  };
                },
              },
            };
          },
        },
      } as unknown as PaseoApi;

      await runGeminiImageSubagent(
        bot,
        spacePath,
        {
          prompt: "生成一张简洁架构图",
          bundleName: "cover",
          parentAgentId: "ag-parent-butler-42",
        },
        {
          daemon: async () => fakeApi,
          mediaPublisher: {
            active: false,
            async publishFile() {
              return null;
            },
            async publishDataUri() {
              return null;
            },
          },
        },
      );

      assert.equal(wsReqs.length, 1);
      assert.equal(wsReqs[0]!.metadata?.[IMAGE_WORKSPACE_KIND_META_KEY], "image-subagent");
      assert.equal(agentReqs.length, 1);
      assert.equal(agentReqs[0]!.labels?.[SUBAGENT_ROLE_LABEL], "image-generator");
      assert.equal(agentReqs[0]!.labels?.[SUBAGENT_PARENT_AGENT_LABEL], "ag-parent-butler-42");

      // Verify im_image_generate tool forwards context.agent.id as parentAgentId
      let capturedParentId: string | undefined;
      const tools = buildBotAgentTools({
        bot,
        spacePath,
        defaultChatId: null,
        a2aTrace: [],
        scheduler: { list: () => [] } as never,
        a2a: {} as never,
        generateImages: async (imgInput) => {
          capturedParentId = imgInput.parentAgentId;
          return {
            provider: "antigravity/gemini-helium",
            subagentId: "ag-sub-tool",
            outputDir: spacePath,
            relativeOutputDir: "generated-images/2026-12-26/demo-1",
            images: [{ filename: "demo-01.png", relativePath: "generated-images/2026-12-26/demo-1/demo-01.png", localPath: join(spacePath, "demo-01.png"), url: null, size: 8 }],
            archive: null,
          };
        },
        onMemoryChanged: () => {},
      });
      const imgTool = tools.find((t) => t.name === "im_image_generate");
      assert.ok(imgTool);
      await imgTool.execute(
        { prompt: "画一只几何风格的猫", count: 1, aspectRatio: "1:1" },
        { agent: { id: "ag-ctx-caller-99" } } as never,
      );
      assert.equal(capturedParentId, "ag-ctx-caller-99");
    } finally {
      await rm(spacePath, { recursive: true, force: true });
    }
  });
});

describe("F3-3: TriggerBus friendly task titles & safe shared-Space archiving", () => {
  it("prefers sanitized paseo.task-title over raw UUID taskRef in IM notices & wake briefs, and never forces archive on warnings", async () => {
    const dir = await mkdtemp(join(tmpdir(), "paseo-f3-trigger-"));
    const db = new RuntimeDb(join(dir, "runtime.sqlite"));
    try {
      const botId = randomUUID();
      const rawUuidTask = "550e8400-e29b-41d4-a716-446655440000";
      const delivered: OwnerDeliveryMessage[] = [];
      const wakes: string[] = [];
      const archiveCalls: Array<{ wsId: string; opts: unknown }> = [];
      const logs: string[] = [];
      const nowMs = 1_750_000_100_000;

      const deliveryRouter: OwnerDeliveryRouter = {
        resolveOwnerTarget: async () => ({ botId, botName: "管家", channel: "yach", chatId: "user:owner" }),
        deliverToOwner: async (msg) => {
          delivered.push(msg);
          return { delivered: true, botId, chatId: "user:owner", messageId: `msg-${delivered.length}` };
        },
      };
      const dispatchPort: DispatchPort = {
        dispatchWorker: async () => ({ agentId: "ag-x", workspaceId: null, serverId: null, labels: {} }),
        nudgeWorker: async () => {},
        stopWorker: async () => {},
      };

      const bus = new TriggerBus({
        db,
        resolvePolicy: () =>
          resolveOrchestrationPolicy({
            preset: "fast", // archiveCleanSpace = "auto"
            coalesceWindowSec: 0,
            hourlyP1Quota: 10,
          }),
        deliveryRouter,
        dispatchPort,
        resolveClient: async () =>
          ({
            workspaces: {
              ref: (wsId: string) => ({
                id: wsId,
                current: () =>
                  wsId === "wks-bot-ctrl"
                    ? { id: wsId, metadata: { [BOT_WORKSPACE_KIND_META_KEY]: "bot-space" } }
                    : { id: wsId, metadata: {} },
                archive: async (opts: unknown) => {
                  archiveCalls.push({ wsId, opts });
                  return {
                    requestId: "r-ref",
                    workspaceId: wsId,
                    archivedAt: null,
                    error: null,
                    warnings: [
                      { code: "project-notes.open-decisions", message: "仍有 2 个未决议设计决策" },
                      { code: "project-notes.active-tasks-remain", message: "共享 Space 还有 1 个进行中任务" },
                    ],
                  };
                },
              }),
            },
            agents: {
              ref: (agId: string) => ({
                refresh: async () => ({
                  agent: {
                    id: agId,
                    workspaceId: agId === "ag-bot-ctrl" ? "wks-bot-ctrl" : "wks-shared-1",
                    labels: {
                      [PASEO_MANAGED_BY_LABEL]: PASEO_BOT_OWNER_VALUE,
                      [PASEO_ORCHESTRATOR_BOT_LABEL]: botId,
                      [PASEO_TASK_REF_LABEL]: rawUuidTask,
                      [PASEO_TASK_TITLE_LABEL]: "  修复登录鉴权超时\n并补充单测  ",
                    },
                    pendingPermissions: [],
                  },
                }),
                timeline: {
                  refetch: async () => ({
                    epoch: "e1",
                    entries: [
                      {
                        item: {
                          type: "assistant_message",
                          text: agId === "ag-triage" ? "需要管家决策下一步" : "修复完成 [DONE]",
                        },
                      },
                    ],
                  }),
                },
              }),
            },
          }) as unknown as PaseoApi,
        wakeButler: async ({ brief }) => {
          wakes.push(brief);
        },
        probeGit: async () => makeCleanGitDelta(),
        now: () => nowMs,
        log: (_level, msg) => logs.push(msg),
      });

      // 1. Completion in shared Space where archive returns warnings -> NO force:true, surfaces warning notice + friendly title!
      const d1 = await bus.handleAgentTurnAfter({
        agent: { id: "ag-friendly-done", workspaceId: "wks-shared-1", cwd: dir, metadata: {} },
        turnId: "t-done-1",
        outcome: { kind: "completed" },
      });
      assert.equal(d1?.state, "VERIFIED_DONE");
      assert.equal(archiveCalls.length, 1, "只应尝试一次非强制归档，严禁重试 force:true");
      assert.deepEqual(archiveCalls[0], { wsId: "wks-shared-1", opts: { force: false } });
      assert.equal(delivered.length, 1);
      assert.ok(delivered[0]!.text.includes("修复登录鉴权超时 并补充单测"), "IM 完工通知应优先使用清洗后的友好任务标题");
      assert.equal(delivered[0]!.text.includes(rawUuidTask), false, "IM 完工通知标题不应直接裸露原始 UUID");
      assert.ok(delivered[0]!.text.includes("归档已被安全拦截"));
      assert.ok(delivered[0]!.text.includes("project-notes.open-decisions"));
      assert.ok(delivered[0]!.text.includes("project-notes.active-tasks-remain"));
      assert.ok(logs.some((l) => l.includes("归档被安全拦截")));

      // 2. Completion in a bot-space control workspace skips archive completely
      const dBotSpace = await bus.handleAgentTurnAfter({
        agent: { id: "ag-bot-ctrl", workspaceId: "wks-bot-ctrl", cwd: dir, metadata: {} },
        turnId: "t-bot-ctrl-1",
        outcome: { kind: "completed" },
      });
      assert.equal(dBotSpace?.state, "VERIFIED_DONE");
      assert.equal(archiveCalls.length, 1, "bot-space 控制空间绝不可调用归档");
      assert.ok(delivered[1]!.text.includes("机器人控制空间"));

      // 3. Permission approval notice prefers friendly title even when managed_run already exists
      const permHandled = await bus.handleAgentPermissionBefore({
        agent: { id: "ag-friendly-done", workspaceId: "wks-shared-1", cwd: dir, metadata: {} },
        request: { id: "perm-1", name: "bash", title: "运行迁移脚本" },
      });
      assert.equal(permHandled, true);
      const permMsg = delivered[delivered.length - 1]!;
      assert.ok(permMsg.text.includes("修复登录鉴权超时 并补充单测"));

      // 4. Triage wake brief includes friendly task title + short 8-char UUID ref
      const dTriage = await bus.handleAgentTurnAfter({
        agent: { id: "ag-triage", workspaceId: "wks-shared-1", cwd: dir, metadata: {} },
        turnId: "t-triage-1",
        outcome: { kind: "completed" },
      });
      assert.equal(dTriage?.state, "MANAGER_TRIAGE");
      assert.equal(wakes.length, 1);
      assert.ok(wakes[0]!.includes("- 任务: 修复登录鉴权超时 并补充单测 (550e8400)"));

      bus.stop();
    } finally {
      db.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("F3-4: Tool-gating deadlock fix & restricted profile containment", () => {
  it("evaluates sessionQualifiesForPmDispatch accurately across all session shapes", () => {
    // 1. Foreground personal_admin IM session qualifies
    assert.equal(
      sessionQualifiesForPmDispatch({
        background: false,
        labels: {
          [CONNECTION_LABEL]: "bot-1",
          [POLICY_PROFILE_LABEL]: "personal_admin",
          [PASEO_ROLE_LABEL]: "orchestrator",
        },
      }),
      true,
    );

    // 2. Legacy foreground IM session (no policy-profile label yet) qualifies
    assert.equal(
      sessionQualifiesForPmDispatch({
        background: false,
        labels: { [CONNECTION_LABEL]: "bot-1" },
      }),
      true,
    );

    // 3. Background scheduled / heartbeat / webhook run does NOT qualify (deadlock fix #1)
    assert.equal(
      sessionQualifiesForPmDispatch({
        background: true,
        labels: {
          [CONNECTION_LABEL]: "bot-1",
          [POLICY_PROFILE_LABEL]: "personal_admin",
          [PASEO_ROLE_LABEL]: "orchestrator",
        },
      }),
      false,
    );

    // 4. Direct Paseo UI chat in bot Space with empty labels does NOT qualify (deadlock fix #2)
    assert.equal(
      sessionQualifiesForPmDispatch({
        background: false,
        labels: {},
        existingToolNames: new Set(),
      }),
      false,
    );

    // 5. Direct Paseo UI chat WITH pm_dispatch already attached DOES qualify
    assert.equal(
      sessionQualifiesForPmDispatch({
        background: false,
        labels: {},
        existingToolNames: new Set(["pm_dispatch"]),
      }),
      true,
    );

    // 6. Subagent / nested worker does NOT qualify
    assert.equal(
      sessionQualifiesForPmDispatch({
        background: false,
        labels: {
          [CONNECTION_LABEL]: "bot-1",
          [PASEO_ROLE_LABEL]: "orchestrator",
          [SUBAGENT_PARENT_AGENT_LABEL]: "ag-parent",
        },
      }),
      false,
    );
    assert.equal(
      sessionQualifiesForPmDispatch({
        background: false,
        labels: {
          [CONNECTION_LABEL]: "bot-1",
          [PASEO_ROLE_LABEL]: "orchestrator",
          [SUBAGENT_ROLE_LABEL]: "image-generator",
        },
      }),
      false,
    );
    assert.equal(
      sessionQualifiesForPmDispatch({
        background: false,
        labels: {
          [CONNECTION_LABEL]: "bot-1",
          [PASEO_ROLE_LABEL]: "orchestrator",
          "paseo.dispatch-depth": "1",
        },
      }),
      false,
    );

    // 7. Restricted IM profiles do NOT qualify for pm_dispatch
    assert.equal(
      sessionQualifiesForPmDispatch({
        background: false,
        labels: {
          [CONNECTION_LABEL]: "bot-ops",
          [POLICY_PROFILE_LABEL]: "ops_triage_readonly",
        },
      }),
      false,
    );
    assert.equal(
      sessionQualifiesForPmDispatch({
        background: false,
        labels: {
          [CONNECTION_LABEL]: "bot-std",
          [POLICY_PROFILE_LABEL]: "standard",
        },
      }),
      false,
    );
  });

  it("resolves Manager.buildToolsForSessionOpen deadlock for background & direct UI sessions while keeping restricted profiles strictly blocked", async () => {
    const root = await mkdtemp(join(tmpdir(), "paseo-f3-mgr-gating-"));
    const home = join(root, "home");
    const data = join(home, "plugin-data", "paseo-bot");
    const adminSpace = join(root, "admin-space");
    const opsSpace = join(root, "ops-space");
    const stdSpace = join(root, "std-space");
    await mkdir(data, { recursive: true });
    await mkdir(adminSpace, { recursive: true });
    await mkdir(opsSpace, { recursive: true });
    await mkdir(stdSpace, { recursive: true });

    // Enable paseo-project-notes in isolated Paseo host config.json, and keep callback/console disabled
    await writeFile(
      join(home, "config.json"),
      JSON.stringify({
        pluginsEnabled: true,
        plugins: {
          "paseo-project-notes": { enabled: true },
        },
      }),
      "utf8",
    );
    await writeFile(
      join(data, "callback.json"),
      JSON.stringify({ enabled: false, host: "127.0.0.1", port: 0, publicBaseUrl: "" }),
      "utf8",
    );
    await writeFile(
      join(data, "console.json"),
      JSON.stringify({ enabled: false, host: "127.0.0.1", port: 0, publicUrl: "" }),
      "utf8",
    );

    const prevPaseoHome = process.env.PASEO_HOME;
    const prevPluginData = process.env.PASEO_PLUGIN_DATA_DIR;
    process.env.PASEO_HOME = home;
    process.env.PASEO_PLUGIN_DATA_DIR = data;

    const manager = new Manager(home, data);
    manager.provideHostApi({
      workspaces: { list: async () => ({ entries: [] }) },
      hosts: { list: async () => ({ hosts: [] }) },
    } as unknown as PaseoApi);
    manager.start();
    try {
      await manager.readyPromise;
      const adminBot = await manager.connect({
        channel: "internal",
        name: "个人管家",
        target: { kind: "space", path: adminSpace, profile: { provider: "omp/demo", systemPrompt: "" } },
        bot: {
          ...emptyBotConfig(),
          spacePath: adminSpace,
          toolPolicy: { ...emptyBotConfig().toolPolicy, profile: "personal_admin" },
        },
      });
      const opsBot = await manager.connect({
        channel: "internal",
        name: "群排查助手",
        target: { kind: "space", path: opsSpace, profile: { provider: "omp/demo", systemPrompt: "" } },
        bot: {
          ...emptyBotConfig(),
          spacePath: opsSpace,
          toolPolicy: { ...emptyBotConfig().toolPolicy, profile: "ops_triage_readonly" },
        },
      });
      const stdBot = await manager.connect({
        channel: "internal",
        name: "标准助手",
        target: { kind: "space", path: stdSpace, profile: { provider: "omp/demo", systemPrompt: "" } },
        bot: {
          ...emptyBotConfig(),
          spacePath: stdSpace,
          toolPolicy: { ...emptyBotConfig().toolPolicy, profile: "standard", allowPaseoAdmin: true },
        },
      });

      // Case 1: Foreground personal_admin IM session -> pm_dispatch WILL be injected -> suppress im_dispatch_worker & block im_paseo_agent(run)
      const fgAdminTools =
        manager.buildToolsForSessionOpen({
          agentId: "ag-fg-admin",
          cwd: adminSpace,
          background: false,
          labels: {
            [CONNECTION_LABEL]: adminBot.id,
            [SPACE_LABEL]: adminSpace,
            [POLICY_PROFILE_LABEL]: "personal_admin",
            [PASEO_ROLE_LABEL]: "orchestrator",
          },
          tools: [],
        }) ?? [];
      assert.equal(
        fgAdminTools.some((t) => t.name === "im_dispatch_worker"),
        false,
        "符合 pm_dispatch 条件的前台管家会话应隐藏同机 im_dispatch_worker",
      );
      const fgAgentTool = fgAdminTools.find((t) => t.name === "im_paseo_agent")!;
      assert.ok(fgAgentTool);
      const fgBlockedRun = await fgAgentTool.execute({ action: "run", prompt: "测试绕过" }, {} as never);
      assert.equal(fgBlockedRun.isError, true);
      assert.ok(String(fgBlockedRun.text ?? "").includes("pm_dispatch"));

      // Case 2: Deadlock fix #1 — Scheduled/webhook background=true run for personal_admin -> MUST expose im_dispatch_worker!
      const bgAdminTools =
        manager.buildToolsForSessionOpen({
          agentId: "ag-bg-cron",
          cwd: adminSpace,
          background: true,
          labels: {
            [CONNECTION_LABEL]: adminBot.id,
            [SPACE_LABEL]: adminSpace,
            [POLICY_PROFILE_LABEL]: "personal_admin",
            [PASEO_ROLE_LABEL]: "orchestrator",
          },
          tools: [],
        }) ?? [];
      assert.equal(
        bgAdminTools.some((t) => t.name === "im_dispatch_worker"),
        true,
        "background=true 定时/Webhook 会话中 paseo-project-notes 不会注入 pm_dispatch，必须保留 im_dispatch_worker 消除死锁",
      );

      // Case 3: Deadlock fix #2 — Direct Paseo UI chat opened in personal_admin bot Space (empty labels) -> MUST expose im_dispatch_worker!
      const uiAdminTools =
        manager.buildToolsForSessionOpen({
          agentId: "ag-direct-ui",
          cwd: adminSpace,
          background: false,
          labels: {},
          tools: [],
        }) ?? [];
      assert.equal(
        uiAdminTools.some((t) => t.name === "im_dispatch_worker"),
        true,
        "直接从 Paseo UI 打开的 Bot Space 会话不带 IM/orchestrator 标签，必须保留 im_dispatch_worker 消除死锁",
      );

      // Case 4: Restricted profiles MUST stay strictly blocked from spawning workers regardless of paseo-project-notes or background!
      for (const bg of [false, true]) {
        const opsTools =
          manager.buildToolsForSessionOpen({
            agentId: `ag-ops-${bg}`,
            cwd: opsSpace,
            background: bg,
            labels: {
              [CONNECTION_LABEL]: opsBot.id,
              [SPACE_LABEL]: opsSpace,
              [POLICY_PROFILE_LABEL]: "ops_triage_readonly",
            },
            tools: [],
          }) ?? [];
        assert.equal(opsTools.some((t) => t.name === "im_dispatch_worker"), false);
        assert.equal(opsTools.some((t) => t.name === "im_paseo_agent"), false);

        const stdTools =
          manager.buildToolsForSessionOpen({
            agentId: `ag-std-${bg}`,
            cwd: stdSpace,
            background: bg,
            labels: {
              [CONNECTION_LABEL]: stdBot.id,
              [SPACE_LABEL]: stdSpace,
              [POLICY_PROFILE_LABEL]: "standard",
            },
            tools: [],
          }) ?? [];
        assert.equal(
          stdTools.some((t) => t.name === "im_dispatch_worker"),
          false,
          "standard 档位即使打开 allowPaseoAdmin 或 background=true 也绝不可获得 im_dispatch_worker",
        );
        const stdAgentTool = stdTools.find((t) => t.name === "im_paseo_agent");
        assert.ok(stdAgentTool);
        const stdRunRes = await stdAgentTool.execute({ action: "run", prompt: "尝试越权派发" }, {} as never);
        assert.equal(stdRunRes.isError, true, "standard 档位必须硬拦截 im_paseo_agent(action=run)");
        assert.ok(String(stdRunRes.text ?? "").includes("权限档位受限"));
      }

      // Direct unit check on buildPaseoAdminTools(blockWorkerSpawn: true)
      const hardBlockedTools = buildPaseoAdminTools({
        dlp: emptyBotConfig().dlp,
        blockWorkerSpawn: true,
        runner: async () => {
          throw new Error("CLI must never be invoked when blockWorkerSpawn is true");
        },
      });
      const hardBlockedAgent = hardBlockedTools.find((t) => t.name === "im_paseo_agent")!;
      const hardBlockedRes = await hardBlockedAgent.execute({ action: "run", prompt: "越权" }, {} as never);
      assert.equal(hardBlockedRes.isError, true);
      assert.ok(String(hardBlockedRes.text ?? "").includes("权限档位受限"));

      // P2-1: Restricted im/policy-profile fails closed even when paseo.role=orchestrator is also present
      assert.equal(
        sessionQualifiesForPmDispatch({
          background: false,
          labels: {
            [CONNECTION_LABEL]: "bot-grp",
            [POLICY_PROFILE_LABEL]: "ops_triage_readonly",
            [PASEO_ROLE_LABEL]: "orchestrator",
          },
        }),
        false,
        "受限档位即使携带 paseo.role=orchestrator 也必须返回 false",
      );
    } finally {
      await manager.stop();
      if (prevPaseoHome === undefined) delete process.env.PASEO_HOME;
      else process.env.PASEO_HOME = prevPaseoHome;
      if (prevPluginData === undefined) delete process.env.PASEO_PLUGIN_DATA_DIR;
      else process.env.PASEO_PLUGIN_DATA_DIR = prevPluginData;
      await rm(root, { recursive: true, force: true });
    }
  });

  it("refreshes cold workspace metadata before auto-archiving and protects bot-space on cold cache (P1-4)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "paseo-f3-cold-"));
    const db = new RuntimeDb(join(dir, "runtime.sqlite"));
    try {
      const botId = "bot-cold-cache";
      const archiveCalls: string[] = [];
      let refreshCalls = 0;
      const delivered: OwnerDeliveryMessage[] = [];
      const bus = new TriggerBus({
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
            delivered.push(msg);
            return { delivered: true, botId, chatId: "user:owner", messageId: `cold-${delivered.length}` };
          },
        },
        dispatchPort: {
          dispatchWorker: async () => ({ agentId: "ag-x", workspaceId: null, serverId: null, labels: {} }),
          nudgeWorker: async () => {},
          stopWorker: async () => {},
        },
        resolveClient: async () =>
          ({
            workspaces: {
              ref: (wsId: string) => ({
                id: wsId,
                current: () => null, // Cold cache!
                refresh: async () => {
                  refreshCalls += 1;
                  return { id: wsId, metadata: { [BOT_WORKSPACE_KIND_META_KEY]: "bot-space" } };
                },
                archive: async () => {
                  archiveCalls.push(wsId);
                  return { archivedAt: new Date().toISOString(), error: null };
                },
              }),
            },
            agents: {
              ref: (agId: string) => ({
                refresh: async () => ({
                  agent: {
                    id: agId,
                    workspaceId: "wks-cold-bot-space",
                    labels: {
                      [PASEO_MANAGED_BY_LABEL]: PASEO_BOT_OWNER_VALUE,
                      [PASEO_ORCHESTRATOR_BOT_LABEL]: botId,
                      [PASEO_TASK_TITLE_LABEL]: "冷缓存保护验证",
                    },
                    pendingPermissions: [],
                  },
                }),
                timeline: {
                  refetch: async () => ({
                    epoch: "e1",
                    entries: [{ item: { type: "assistant_message", text: "已完成 [PASEO_DONE]" } }],
                  }),
                },
              }),
            },
          }) as unknown as PaseoApi,
        wakeButler: async () => {},
        probeGit: async () => makeCleanGitDelta(),
        now: () => 1_750_000_200_000,
      });

      const res = await bus.handleAgentTurnAfter({
        agent: { id: "ag-cold-bot", workspaceId: "wks-cold-bot-space", cwd: dir, metadata: {} },
        turnId: "turn-cold-1",
        outcome: { kind: "completed" },
      });
      assert.equal(res?.state, "VERIFIED_DONE");
      assert.equal(refreshCalls, 1, "冷缓存时必须通过 wsRef.refresh() 水合 metadata");
      assert.equal(archiveCalls.length, 0, "刷新后确认是 bot-space 必须严禁调用 archive()");
      assert.ok(
        delivered.some((m) => m.text.includes("机器人控制空间")),
        "交付消息中应说明已跳过归档机器人控制空间",
      );
      bus.stop();
    } finally {
      db.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
