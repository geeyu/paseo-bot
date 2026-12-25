import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  Bridge,
  composeInboundJobText,
  parseControlCommand,
  parsePermissionApprovalReply,
  parseStudioArgument,
} from "../server/bridge.ts";
import type { ChannelAdapter } from "../server/channels/types.ts";
import {
  buildCanonicalImageOutputDir,
  normalizeGeminiImageProvider,
  normalizeSubagentModeId,
  parseReturnedImagePaths,
} from "../server/image-subagent.ts";
import { AgentQueue } from "../server/queue.ts";
import { Router } from "../server/routing.ts";
import { StateStore } from "../server/state-store.ts";
import {
  classifyPermissionRisk,
  resolveEffectiveToolCatalog,
  resolveEffectiveToolPolicy,
  validateReportHtml,
} from "../server/tool-policy.ts";
import { buildBotAgentTools } from "../server/tools.ts";
import type { Connection } from "../shared/config.ts";
import { botConfigSchema, connectionSchema, emptyBotConfig, emptyPolicy, spaceCapabilitiesSchema } from "../shared/config.ts";
import { UserFacingError } from "../shared/errors.ts";

describe("Legacy config compatibility", () => {
  it("strips retired sandbox and legacy toolPolicy fields cleanly when loading older connections.json documents", () => {
    const parsed = botConfigSchema.parse({
      sandbox: { mode: "strict", allowReadPaths: ["/tmp/x"] },
      dlp: { enabled: true },
      toolPolicy: {
        profile: "standard",
        retiredLegacyFlag: true,
      },
    });
    assert.equal("sandbox" in (parsed as Record<string, unknown>), false);
    assert.equal("retiredLegacyFlag" in (parsed.toolPolicy as Record<string, unknown>), false);
    assert.equal(parsed.dlp.enabled, true);
  });
});

describe("Deterministic Tool Policy & Narrow Scoping", () => {
  it("resolves single-source-of-truth effective tool catalog across policy, spaceCaps, runtime deps, and allow/deny filters", () => {
    const opsCfg = emptyBotConfig();
    opsCfg.toolPolicy.profile = "ops_triage_readonly";
    opsCfg.memory.backend = "openviking";
    opsCfg.knowledge.enabled = true;
    opsCfg.knowledge.namespaces = ["viking://resources/team-a"];
    opsCfg.toolPolicy.deniedTools = ["im_schedule_delete"];

    const spaceCaps = spaceCapabilitiesSchema.parse({
      version: 1,
      builtin: { memory: true, scheduler: true, a2a: true, knowledge: true },
      knowledgeNamespaces: ["viking://resources/team-a/sop", "viking://resources/secret-other"],
      toolGuides: [],
      extraPrompt: "",
    });

    const catalog = resolveEffectiveToolCatalog({
      bot: opsCfg,
      spaceCaps,
      hasSpacePath: true,
      hasMediaPublisher: true,
      hasSendCard: true,
      hasGenerateImages: true,
      hasOpenImageStudio: true,
      hasPaseoAdmin: true,
      hasKnowledgeDeps: true,
    });

    assert.equal(catalog.tools.has("im_memory_search"), true);
    assert.equal(catalog.tools.has("im_schedule_create"), true);
    assert.equal(catalog.tools.has("im_schedule_delete"), false, "deniedTools 必须精确过滤单个工具");
    assert.equal(catalog.tools.has("im_bot_ask"), false, "spaceCaps 不得突破 ops_triage_readonly 放开 A2A");
    assert.equal(catalog.tools.has("im_paseo_overview"), false, "ops_triage_readonly 不得启用 paseoAdmin 工具");
    assert.equal(catalog.tools.has("im_report_publish"), true);
    assert.equal(catalog.tools.has("im_image_publish"), true);
    assert.equal(catalog.tools.has("im_archive_publish"), true);
    assert.equal(catalog.tools.has("im_image_generate"), true);
    assert.equal(catalog.tools.has("im_image_studio_open"), true);
    assert.equal(catalog.tools.has("im_card_send"), true);
    assert.equal(catalog.tools.has("im_knowledge_search"), true);
    assert.equal(catalog.tools.has("im_knowledge_read"), true);
    assert.deepEqual(catalog.knowledgeNamespaces, ["viking://resources/team-a/sop"]);

    // Narrow runtime deps + allowedTools allowlist
    const personalCfg = emptyBotConfig();
    personalCfg.toolPolicy.profile = "personal_admin";
    personalCfg.toolPolicy.allowedTools = ["im_paseo_overview", "im_card_send"];
    const narrowed = resolveEffectiveToolCatalog({
      bot: personalCfg,
      hasSpacePath: false,
      hasMediaPublisher: false,
      hasSendCard: true,
      hasGenerateImages: false,
      hasOpenImageStudio: false,
      hasPaseoAdmin: true,
      hasKnowledgeDeps: false,
    });
    assert.deepEqual([...narrowed.tools].sort(), ["im_card_send", "im_paseo_overview"]);
    assert.equal(narrowed.groups.length, 2);
  });

  it("enforces strict allowlist for image subagent modeId (rejecting full / full-access / bypassPermissions)", () => {
    assert.equal(normalizeSubagentModeId(undefined), undefined);
    assert.equal(normalizeSubagentModeId("   "), undefined);
    assert.equal(normalizeSubagentModeId("default"), "default");
    assert.equal(normalizeSubagentModeId("workspace-write"), "workspace-write");
    assert.equal(normalizeSubagentModeId("read-only"), "read-only");
    assert.equal(normalizeSubagentModeId("plan"), "plan");

    for (const forbidden of ["full", "FULL", "full-access", "full_access", "bypassPermissions", "yolo", "unrestricted"]) {
      assert.throws(
        () => normalizeSubagentModeId(forbidden),
        (err: unknown) => err instanceof UserFacingError,
        `modeId=${forbidden} 必须被白名单拦截`,
      );
    }
  });

  it("validates report HTML hygiene", () => {
    assert.equal(validateReportHtml("<html><body><h1>Safe</h1></body></html>").ok, true);
    assert.equal(validateReportHtml('<a href="/p/reports/">Back</a>').ok, false);
    assert.equal(validateReportHtml('<a href="https://example.com/login">Login</a>').ok, false);
  });

  it("exposes strictly scoped tools for ops_triage_readonly profile including current-chat-only scheduling", async () => {
    const botCfg = emptyBotConfig();
    botCfg.toolPolicy.profile = "ops_triage_readonly";
    const policy = resolveEffectiveToolPolicy(botCfg);
    assert.equal(policy.allowScheduler, true);
    assert.equal(policy.allowA2a, false);
    assert.equal(policy.allowReportPublish, true);
    assert.equal(policy.allowImageGen, true);
    assert.equal(policy.allowPaseoAdmin, false);

    const bot: Connection = {
      id: "00000000-0000-4000-8000-000000000010",
      name: "线上排查助手",
      channel: "yach",
      appKey: "demo",
      baseUrl: "https://example.invalid",
      channelAppId: "yach20001",
      typingExpression: "[认真工作]",
      enabled: true,
      target: null,
      policy: {
        groupAdmission: "everyone",
        directMessages: "operators",
        groupUsers: "everyone",
        operators: ["owner1"],
        invocation: "mentions",
      },
      bindings: {},
      bot: botCfg,
      revision: 1,
    };

    const audits: string[] = [];
    const createdJobs: Array<{ chatId?: string | null; name: string }> = [];
    const existingJobs = [
      {
        id: "sched-this-group",
        connectionId: bot.id,
        chatId: "group:g_ops_1",
        name: "本群日报",
        kind: "agent_prompt",
        trigger: { type: "cron", expr: "30 10 * * *", timezone: "Asia/Shanghai" },
        payload: "汇总日报",
        enabled: true,
        managed: false,
        nextRunAt: null,
        lastStatus: null,
      },
      {
        id: "sched-other-group",
        connectionId: bot.id,
        chatId: "group:g_other",
        name: "其他群任务",
        kind: "agent_prompt",
        trigger: { type: "cron", expr: "0 9 * * *", timezone: "Asia/Shanghai" },
        payload: "别群任务",
        enabled: true,
        managed: false,
        nextRunAt: null,
        lastStatus: null,
      },
    ];

    const sentCards: Array<{ chatId: string | null; title: string; coverImage?: string; actionUrl?: string }> = [];
    const tools = buildBotAgentTools({
      bot,
      spacePath: "/tmp/ops-space",
      defaultChatId: "group:g_ops_1",
      a2aTrace: [],
      scheduler: {
        list: () => existingJobs,
        upsert: async (input: { chatId?: string | null; name: string }) => {
          createdJobs.push(input);
          return { ...existingJobs[0]!, id: "sched-new", name: input.name, chatId: input.chatId ?? null };
        },
        remove: async () => true,
      } as never,
      a2a: {} as never,
      sendCard: async (input) => {
        sentCards.push({
          chatId: input.chatId,
          title: input.title,
          coverImage: input.coverImage,
          actionUrl: input.actionUrl,
        });
        return { delivered: true, chatId: input.chatId, messageId: "mid-card-1", coverImageUrl: input.coverImage ?? null };
      },
      onMemoryChanged: () => {},
      onSecurityAudit: (title) => audits.push(title),
    });
    const names = tools.map((t) => t.name);
    assert.ok(names.includes("im_report_publish"));
    assert.ok(names.includes("im_schedule_create"));
    assert.ok(names.includes("im_card_send"));
    assert.equal(names.includes("im_bot_ask"), false);

    // 4. im_card_send pins to current group & blocks cross-group card push
    const cardTool = tools.find((t) => t.name === "im_card_send")!;
    const okCard = await cardTool.execute(
      {
        title: "昨日数据日报",
        summary: "核心指标平稳",
        coverImage: "https://cdn.example.com/cover.png",
        actionUrl: "https://gateway.example.com/s/demo",
      },
      {} as never,
    );
    assert.notEqual(okCard.isError, true);
    assert.equal(sentCards[0]?.chatId, "group:g_ops_1");
    assert.equal(sentCards[0]?.actionUrl, "https://gateway.example.com/s/demo");

    const blockedCard = await cardTool.execute(
      {
        title: "越权卡片",
        summary: "不应该发出",
        chatId: "group:g_other",
      },
      {} as never,
    );
    assert.equal(blockedCard.isError, true);
    assert.ok(audits.some((title) => title.includes("拦截跨会话卡片推送")));

    // 1. Default creation pins cleanly to current group chat
    const createTool = tools.find((t) => t.name === "im_schedule_create")!;
    const okCreate = await createTool.execute(
      { name: "每日日报", kind: "agent_prompt", cron: "30 10 * * *", payload: "出日报" },
      {} as never,
    );
    assert.notEqual(okCreate.isError, true);
    assert.equal(createdJobs[0]?.chatId, "group:g_ops_1");

    // 2. Cross-group / cross-DM spoofing is deterministically blocked
    const blockedCreate = await createTool.execute(
      { name: "越权推送", kind: "reminder_text", cron: "30 10 * * *", chatId: "group:g_other", payload: "spam" },
      {} as never,
    );
    assert.equal(blockedCreate.isError, true);
    assert.ok(audits.some((title) => title.includes("拦截跨会话定时投递")));

    // 3. List & delete only see/mutate schedules belonging to the current group
    const listTool = tools.find((t) => t.name === "im_schedule_list")!;
    const listed = await listTool.execute({}, {} as never);
    assert.ok(listed.text?.includes("本群日报"));
    assert.equal(listed.text?.includes("其他群任务"), false);

    const deleteTool = tools.find((t) => t.name === "im_schedule_delete")!;
    const blockedDelete = await deleteTool.execute({ id: "sched-other-group" }, {} as never);
    assert.equal(blockedDelete.isError, true);
  });

  it("enforces Gemini provider allowlist, canonical output dir, and Space containment for image/archive tools", async () => {
    assert.equal(normalizeGeminiImageProvider(), "antigravity/gemini-helium");
    assert.equal(normalizeGeminiImageProvider("antigravity/gemini-4-neon"), "antigravity/gemini-4-neon");
    assert.throws(() => normalizeGeminiImageProvider("openai/gpt-5"), /Gemini/);
    assert.throws(() => normalizeGeminiImageProvider("claude/opus"), /Gemini/);

    const dir = mkdtempSync(join(tmpdir(), "paseo-imggen-space-"));
    const outsideFile = join(tmpdir(), `paseo-outside-${Date.now()}.txt`);
    writeFileSync(outsideFile, "secret-outside", "utf8");
    try {
      const { outputDir, relativeOutputDir } = buildCanonicalImageOutputDir(
        dir,
        "示例 海报!!",
        "ab12cd34",
        new Date("2026-12-24T10:00:00Z"),
      );
      assert.match(relativeOutputDir, /^generated-images\/2026-12-24\/示例-海报-ab12cd34$/);
      assert.equal(outputDir, join(dir, relativeOutputDir));

      const parsedPaths = parseReturnedImagePaths('{"files":["/a/b/one.png"]} 额外 /a/b/two.webp');
      assert.deepEqual(parsedPaths, ["/a/b/one.png", "/a/b/two.webp"]);

      mkdirSync(join(dir, "generated-images"), { recursive: true });
      const insidePng = join(dir, "generated-images", "demo.png");
      writeFileSync(insidePng, Buffer.from([0x89, 0x50, 0x4e, 0x47]));

      const bot: Connection = connectionSchema.parse({
        id: "00000000-0000-4000-8000-000000000098",
        channel: "yach",
        name: "线上排查助手",
        enabled: true,
        target: null,
        policy: emptyPolicy(),
        bindings: {},
        revision: 0,
        appKey: "demo-key",
        bot: botConfigSchema.parse({ toolPolicy: { profile: "ops_triage_readonly" } }),
      });

      const audits: string[] = [];
      const archivedCalls: string[][] = [];
      const genCalls: Array<{ prompt: string; provider?: string }> = [];
      const tools = buildBotAgentTools({
        bot,
        spacePath: dir,
        defaultChatId: "group:g_ops_1",
        a2aTrace: [],
        scheduler: {} as never,
        a2a: {} as never,
        mediaPublisher: {
          active: true,
          async publishFile() {
            return {
              id: "11111111111111111111111111111111",
              filename: "11111111111111111111111111111111.png",
              url: "https://gateway.example.com/p/paseo-bot/media/11111111111111111111111111111111.png",
              contentType: "image/png",
              size: 4,
              expiresAt: Date.now() + 60_000,
            };
          },
          async publishDataUri() {
            return null;
          },
          async publishArchive(files, opts) {
            archivedCalls.push(files.map((f) => (typeof f === "string" ? f : f.localPath)));
            return {
              id: "22222222222222222222222222222222",
              filename: "22222222222222222222222222222222.zip",
              downloadName: `${opts?.name || "bundle"}.zip`,
              url: "https://gateway.example.com/p/paseo-bot/media/22222222222222222222222222222222.zip",
              contentType: "application/zip",
              size: 128,
              fileCount: files.length,
              expiresAt: Date.now() + 60_000,
            };
          },
        },
        generateImages: async (input) => {
          genCalls.push({ prompt: input.prompt, provider: input.provider });
          return {
            provider: input.provider ?? "antigravity/gemini-helium",
            subagentId: "ag-sub-1",
            outputDir,
            relativeOutputDir,
            images: [
              {
                filename: "demo-01.png",
                relativePath: join(relativeOutputDir, "demo-01.png"),
                localPath: insidePng,
                url: "https://gateway.example.com/p/paseo-bot/media/11111111111111111111111111111111.png",
                size: 4,
              },
            ],
            archive: {
              filename: "22222222222222222222222222222222.zip",
              downloadName: "demo.zip",
              url: "https://gateway.example.com/p/paseo-bot/media/22222222222222222222222222222222.zip",
              size: 128,
              fileCount: 1,
            },
          };
        },
        onMemoryChanged: () => {},
        onSecurityAudit: (title) => audits.push(title),
      });

      const genTool = tools.find((t) => t.name === "im_image_generate");
      const archiveTool = tools.find((t) => t.name === "im_archive_publish");
      const pubImgTool = tools.find((t) => t.name === "im_image_publish");
      assert.ok(genTool && archiveTool && pubImgTool);

      // 1. Gemini provider allowlist enforced on im_image_generate
      const badGen = await genTool.execute({ prompt: "banner", provider: "openai/gpt-5" }, {} as never);
      assert.equal(badGen.isError, true);
      assert.equal(genCalls.length, 0);

      const okGen = await genTool.execute({ prompt: "活动主题海报", count: 1, aspectRatio: "16:9" }, {} as never);
      assert.notEqual(okGen.isError, true);
      assert.ok(okGen.text?.includes(".zip"));
      assert.equal(genCalls.length, 1);

      // 1b. Hard code guard: refuses blind image generation when prompt refers to an unreceived image
      const blindGen = await genTool.execute(
        { prompt: "参考这张图重新画 4 张同风格配图", count: 4, aspectRatio: "16:9" },
        {} as never,
      );
      assert.equal(blindGen.isError, true);
      assert.ok(blindGen.text?.includes("没有收到"));
      assert.equal(genCalls.length, 1);

      // 1c. Bridge injects an explicit no-image fact check when a group message references an unattached image
      const missingImgMsg = composeInboundJobText(
        { kind: "group", text: "参考这个风格，再来几个图，我看看效果" },
        [],
      );
      assert.ok(missingImgMsg?.includes("系统事实校验：当前消息未收到任何图片附件"));
      assert.ok(missingImgMsg?.includes("严禁猜测"));

      // 2. Archive publish blocks traversal/outside files and allows Space files
      const badArchive = await archiveTool.execute({ files: [outsideFile] }, {} as never);
      assert.equal(badArchive.isError, true);
      assert.ok(audits.some((t) => t.includes("拦截越界压缩包打包")));

      const badImgPub = await pubImgTool.execute({ path: outsideFile }, {} as never);
      assert.equal(badImgPub.isError, true);

      const okArchive = await archiveTool.execute(
        { files: ["generated-images/demo.png"], name: "demo-assets" },
        {} as never,
      );
      assert.notEqual(okArchive.isError, true);
      assert.equal(archivedCalls.length, 1);
      assert.ok(okArchive.text?.includes("demo-assets.zip"));

      // 3. /生图 command parsing, composeInboundJobText media forwarding, and im_image_studio_open chat scoping
      assert.equal(parseControlCommand("/生图 参考小海狸"), "studio");
      assert.equal(parseControlCommand("@研发助手 /studio 画一张图标"), "studio");
      assert.equal(parseStudioArgument("/生图 参考小海狸"), "参考小海狸");

      const composed = composeInboundJobText(
        {
          text: "参考这个风格再来 4 张",
          replyTo: { text: "[引用图片]" },
          media: [{ kind: "image", path: "/tmp/ref.png", name: "beaver.png" }],
        },
        [],
      );
      assert.ok(composed?.includes("[引用上下文] [引用图片]"));
      assert.ok(composed?.includes("[图片附件 #1（beaver.png）] /tmp/ref.png"));

      const studioCalls: Array<{ chatId: string | null; initialPrompt?: string }> = [];
      const toolsWithStudio = buildBotAgentTools({
        bot,
        spacePath: dir,
        defaultChatId: "group:g_ops_1",
        a2aTrace: [],
        scheduler: {} as never,
        a2a: {} as never,
        generateImages: async () => ({} as never),
        openImageStudio: async (input) => {
          studioCalls.push({ chatId: input.chatId, initialPrompt: input.initialPrompt });
          return {
            delivered: true,
            chatId: input.chatId,
            messageId: "mid-st-1",
            studioUrl: "https://gateway.example.com/p/paseo-bot/studio/abcdef1234567890abcdef1234567890",
          };
        },
        onMemoryChanged: () => {},
        onSecurityAudit: (title) => audits.push(title),
      });
      const studioTool = toolsWithStudio.find((t) => t.name === "im_image_studio_open")!;
      assert.ok(studioTool);
      const okStudio = await studioTool.execute({ initialPrompt: "参考海狸画 4 张" }, {} as never);
      assert.notEqual(okStudio.isError, true);
      assert.equal(studioCalls[0]?.chatId, "group:g_ops_1");
      assert.equal(studioCalls[0]?.initialPrompt, "参考海狸画 4 张");

      const blockedStudio = await studioTool.execute({ chatId: "group:g_other" }, {} as never);
      assert.equal(blockedStudio.isError, true);
      assert.ok(audits.some((t) => t.includes("拦截跨会话生图工作台推送")));
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(outsideFile, { force: true });
    }
  });
});

describe("Cross-channel HITL approval", () => {
  it("classifies risk levels and parses approval replies", () => {
    assert.equal(classifyPermissionRisk({ name: "bash", rawInput: "rm -rf /tmp/x" }).level, "high");
    assert.equal(classifyPermissionRisk({ name: "bash", rawInput: "git push --force origin main" }).level, "high");
    assert.equal(classifyPermissionRisk({ name: "write", rawInput: "foo.ts" }).level, "medium");
    assert.equal(classifyPermissionRisk({ name: "read", rawInput: "README.md" }).level, "low");

    assert.deepEqual(parsePermissionApprovalReply("允许 #a3f2"), { decision: "allow", code: "A3F2" });
    assert.deepEqual(parsePermissionApprovalReply("@bot 拒绝 A3F2"), { decision: "deny", code: "A3F2" });
    assert.deepEqual(parsePermissionApprovalReply("approve #99AB"), { decision: "allow", code: "99AB" });
    assert.equal(parsePermissionApprovalReply("随便聊两句"), null);
  });

  it("blocks non-operator group approval and lets operator approve via short code", async () => {
    const dir = mkdtempSync(join(tmpdir(), "paseo-hitl-"));
    try {
      const state = new StateStore("00000000-0000-4000-8000-000000000011", dir);
      await state.load();
      await state.mutate((draft) => {
        draft.pendingPermissions.BEEF = {
          code: "BEEF",
          requestId: "req-1",
          agentId: "agent-1",
          chatId: "grp-1",
          conversationKey: "group:grp-1",
          operationLabel: "bash: git push",
          riskLevel: "high",
          createdAt: Date.now(),
          expiresAt: Date.now() + 60_000,
        };
      });

      const sent: string[] = [];
      const decisions: Array<{ requestId: string; behavior: string }> = [];
      const adapter: ChannelAdapter = {
        channel: "feishu",
        capabilities: {
          progress: "edit",
          markdown: "native",
          uploadImage: true,
          uploadFile: true,
          reactions: false,
          typing: false,
          threads: true,
          maxChunkChars: 4000,
        },
        start: async () => {},
        stop: async () => {},
        sendText: async (o) => {
          sent.push(o.text);
          return { messageId: `m-${sent.length}` };
        },
      };

      const config: Connection = {
        id: "00000000-0000-4000-8000-000000000011",
        name: "飞书助手",
        channel: "feishu",
        appId: "cli_demo",
        domain: "feishu",
        enabled: true,
        target: null,
        policy: {
          groupAdmission: "everyone",
          directMessages: "everyone",
          groupUsers: "everyone",
          operators: ["op-admin"],
          invocation: "mentions",
        },
        bindings: {},
        revision: 1,
      };

      const fakeApi = {
        agents: {
          ref: () => ({
            respondToPermission: async (p: { requestId: string; response: { behavior: string } }) => {
              decisions.push({ requestId: p.requestId, behavior: p.response.behavior });
            },
          }),
        },
      };

      const ac = new AbortController();
      const bridge = new Bridge(
        {
          connectionId: config.id,
          config: () => config,
          adapter: () => adapter,
          state,
          queue: new AgentQueue(),
          daemon: async () => fakeApi as never,
          settings: async () => ({ deferTimeoutMinutes: 10, imageMaxDownloadMb: 10 }) as never,
          deferred: { track: () => {}, resolve: () => {} },
          signal: ac.signal,
          log: () => {},
        },
        new Router(async () => fakeApi as never, () => {}),
      );

      // 1. Non-operator tries to approve -> blocked!
      await bridge.handle({
        channel: "feishu",
        connectionId: config.id,
        messageId: "m-unauth",
        kind: "group",
        chatId: "grp-1",
        senderId: "random-member",
        text: "允许 #BEEF",
        trigger: { mention: true, replyToBot: false, command: false },
        timestamp: Date.now(),
      });
      assert.equal(decisions.length, 0);
      assert.ok(sent[0]?.includes("无权审批"));
      assert.ok(state.get().pendingPermissions.BEEF);

      // 2. Operator approves -> allowed & pending code cleared!
      await bridge.handle({
        channel: "feishu",
        connectionId: config.id,
        messageId: "m-auth",
        kind: "group",
        chatId: "grp-1",
        senderId: "op-admin",
        text: "允许 #BEEF",
        trigger: { mention: true, replyToBot: false, command: false },
        timestamp: Date.now(),
      });
      assert.deepEqual(decisions, [{ requestId: "req-1", behavior: "allow" }]);
      assert.equal(state.get().pendingPermissions.BEEF, undefined);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
