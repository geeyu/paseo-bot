import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { isGroupTarget, normalizeChannelTarget } from "../server/channels/errors.ts";
import { WeixinState } from "../server/channels/weixin/state.ts";
import { resolveYachTarget } from "../server/channels/yach/api.ts";
import { extractChatIdFromConvKey } from "../server/manager.ts";
import { buildSessionMemoryContext } from "../server/memory.ts";
import type { MediaPublisher } from "../server/media/publisher-types.ts";
import { Scheduler } from "../server/scheduler.ts";
import {
  CAPABILITIES_JSON_FILE,
  TOOLS_MD_FILE,
  renderToolsMarkdown,
  saveSpaceCapabilities,
} from "../server/space-config.ts";
import { resolveEffectiveToolCatalog } from "../server/tool-policy.ts";
import { buildBotAgentTools } from "../server/tools.ts";
import {
  connectionSchema,
  emptyBotConfig,
  emptyPolicy,
  spaceCapabilitiesSchema,
  type BotConfig,
  type BotToolPolicyConfig,
  type Connection,
  type SpaceCapabilitiesConfig,
} from "../shared/config.ts";

const TOOL_NAME_RE = /`(im_[a-z0-9_]+)`/g;

function extractMentionedImTools(markdown: string): Set<string> {
  const found = new Set<string>();
  for (const match of markdown.matchAll(TOOL_NAME_RE)) {
    if (match[1]) found.add(match[1]);
  }
  return found;
}

function makeMediaPublisher(active: boolean): MediaPublisher {
  return {
    active,
    publishFile: async () => null,
    publishDataUri: async () => null,
    publishArchive: async () => null,
    publishReport: async () => null,
    registerGalleryBundle: () => null,
  };
}

function makeBot(spaceDir: string, botConfig: BotConfig): Connection {
  return connectionSchema.parse({
    id: randomUUID(),
    channel: "yach",
    name: "契约矩阵测试机器人",
    enabled: true,
    appKey: "appkey_matrix_demo",
    target: {
      kind: "space",
      path: spaceDir,
      profile: { provider: "omp/demo", systemPrompt: "" },
    },
    policy: emptyPolicy(),
    bindings: {},
    bot: botConfig,
    revision: 0,
  }) as Connection;
}

test("契约不变量 1：工具与提示词一致性笛卡尔积矩阵（零纸面吹牛工具且核心工具无遗漏）", async () => {
  const dir = await mkdtemp(join(tmpdir(), "paseo-bot-tool-prompt-matrix-"));
  const scheduler = new Scheduler({
    path: join(dir, "schedules.json"),
    execute: async () => ({ status: "ok" }),
  });
  await scheduler.load();

  try {
    await writeFile(join(dir, "SOUL.md"), "# 行为准则\n\n仅按真实注入工具行动。\n", "utf8");
    await writeFile(join(dir, "MEMORY.md"), "# 长期记忆\n\n- [mem_demo0001 | fact | 2026-12-25] 示例事实\n", "utf8");

    const profiles: Array<BotToolPolicyConfig["profile"]> = [
      "standard",
      "ops_triage_readonly",
      "personal_admin",
      "custom",
    ];
    const backends: Array<"local" | "openviking"> = ["local", "openviking"];
    const mediaActives = [true, false] as const;
    const spaceCapModes = ["none", "open_with_escalation_attempt", "narrowed"] as const;
    const filterModes = ["default", "deny_subset", "allow_subset", "deny_all_core"] as const;

    const allKnownCoreTools = [
      "im_memory_search",
      "im_memory_save",
      "im_memory_forget",
      "im_schedule_create",
      "im_schedule_list",
      "im_schedule_update",
      "im_schedule_toggle",
      "im_schedule_delete",
      "im_schedule_run",
      "im_bots_list",
      "im_bot_ask",
      "im_report_publish",
      "im_image_publish",
      "im_archive_publish",
      "im_image_generate",
      "im_image_studio_open",
      "im_card_send",
      "im_knowledge_search",
      "im_knowledge_read",
      "im_paseo_overview",
      "im_paseo_project",
      "im_paseo_workspace",
      "im_paseo_plugin",
      "im_paseo_agent",
    ];

    let checkedCombinations = 0;

    for (const profile of profiles) {
      for (const backend of backends) {
        for (const mediaActive of mediaActives) {
          for (const spaceCapMode of spaceCapModes) {
            for (const filterMode of filterModes) {
              checkedCombinations += 1;
              const baseBot = emptyBotConfig();
              const allowedTools =
                filterMode === "allow_subset"
                  ? ["im_memory_search", "im_schedule_list", "im_card_send", "im_image_publish"]
                  : [];
              const deniedTools =
                filterMode === "deny_subset"
                  ? ["im_card_send", "im_image_generate", "im_schedule_delete", "im_bot_ask"]
                  : filterMode === "deny_all_core"
                    ? allKnownCoreTools
                    : [];

              const botConfig: BotConfig = {
                ...baseBot,
                memory: {
                  ...baseBot.memory,
                  enabled: true,
                  backend,
                  openVikingUrl: "http://127.0.0.1:1933",
                },
                knowledge: {
                  ...baseBot.knowledge,
                  enabled: true,
                  namespaces: ["viking://resources/demo-team"],
                },
                toolPolicy: {
                  ...baseBot.toolPolicy,
                  profile,
                  allowMemory: true,
                  allowScheduler: true,
                  allowA2a: profile !== "custom",
                  allowKnowledge: true,
                  allowReportPublish: true,
                  allowImageGen: true,
                  allowPaseoAdmin: profile === "personal_admin",
                  allowedTools,
                  deniedTools,
                },
              };

              let spaceCaps: SpaceCapabilitiesConfig | null = null;
              if (spaceCapMode === "none") {
                await unlink(join(dir, CAPABILITIES_JSON_FILE)).catch(() => {});
                await unlink(join(dir, TOOLS_MD_FILE)).catch(() => {});
              } else if (spaceCapMode === "open_with_escalation_attempt") {
                spaceCaps = spaceCapabilitiesSchema.parse({
                  version: 1,
                  builtin: { memory: true, scheduler: true, a2a: true, knowledge: true },
                  knowledgeNamespaces: [
                    "viking://resources/demo-team/runbooks",
                    "viking://resources/unauthorized-secret",
                  ],
                  toolGuides: [],
                  extraPrompt: "",
                });
                await saveSpaceCapabilities(dir, "契约矩阵测试机器人", spaceCaps, botConfig);
              } else {
                spaceCaps = spaceCapabilitiesSchema.parse({
                  version: 1,
                  builtin: { memory: false, scheduler: true, a2a: false, knowledge: false },
                  knowledgeNamespaces: [],
                  toolGuides: [],
                  extraPrompt: "",
                });
                await saveSpaceCapabilities(dir, "契约矩阵测试机器人", spaceCaps, botConfig);
              }

              const bot = makeBot(dir, botConfig);
              const mediaPublisher = makeMediaPublisher(mediaActive);
              const runtimeHints = {
                hasSpacePath: true,
                hasMediaPublisher: mediaActive,
                hasSendCard: true,
                hasGenerateImages: true,
                hasOpenImageStudio: true,
                hasPaseoAdmin: true,
                hasKnowledgeDeps: true,
              };

              const actualTools = buildBotAgentTools({
                bot,
                spacePath: dir,
                defaultChatId: "group:cid_group_demo",
                a2aTrace: [],
                scheduler,
                a2a: {} as never,
                mediaPublisher,
                sendCard: async () => ({
                  delivered: true,
                  chatId: "group:cid_group_demo",
                  messageId: "msg_demo",
                  coverImageUrl: null,
                }),
                generateImages: async () => ({
                  provider: "antigravity/gemini-helium",
                  subagentId: "sub_demo",
                  outputDir: dir,
                  relativeOutputDir: "generated-images/demo",
                  images: [],
                  archive: null,
                  galleryUrl: null,
                }),
                openImageStudio: async () => ({
                  delivered: true,
                  chatId: "group:cid_group_demo",
                  messageId: "msg_studio_demo",
                  studioUrl: "https://gateway.example.com/p/paseo-bot/studio/demo",
                }),
                onMemoryChanged: () => {},
              });

              const T = new Set(actualTools.map((tool) => tool.name));
              const caseTag = `profile=${profile} backend=${backend} media=${mediaActive} caps=${spaceCapMode} filter=${filterMode}`;

              const sessionPrompt = await buildSessionMemoryContext(dir, botConfig, {
                botName: bot.name,
                channel: bot.channel,
                hasMediaPublisher: runtimeHints.hasMediaPublisher,
                hasSendCard: runtimeHints.hasSendCard,
                hasGenerateImages: runtimeHints.hasGenerateImages,
                hasOpenImageStudio: runtimeHints.hasOpenImageStudio,
                hasPaseoAdmin: runtimeHints.hasPaseoAdmin,
                hasKnowledgeDeps: runtimeHints.hasKnowledgeDeps,
              });
              const P_ctx = extractMentionedImTools(sessionPrompt);

              const renderedToolsMd = renderToolsMarkdown(
                bot.name,
                spaceCaps ??
                  spaceCapabilitiesSchema.parse({
                    version: 1,
                    builtin: { memory: true, scheduler: true, a2a: true, knowledge: true },
                    knowledgeNamespaces: botConfig.knowledge.namespaces,
                    toolGuides: [],
                    extraPrompt: "",
                  }),
                botConfig,
                runtimeHints,
              );
              const P_md = extractMentionedImTools(renderedToolsMd);

              // 硬不变量 1：系统提示词里提到的每一个 im_* 工具都必须真实存在于 T（零纸面吹牛工具）
              for (const mentioned of P_ctx) {
                assert.ok(
                  T.has(mentioned),
                  `[${caseTag}] buildSessionMemoryContext 吹牛提及未注入工具 \`${mentioned}\`；实际注入=[${[...T].join(", ")}]`,
                );
              }
              // 硬不变量 2：renderToolsMarkdown 提及的每一个 im_* 工具都必须真实存在于 T
              for (const mentioned of P_md) {
                assert.ok(
                  T.has(mentioned),
                  `[${caseTag}] renderToolsMarkdown 吹牛提及未注入工具 \`${mentioned}\`；实际注入=[${[...T].join(", ")}]`,
                );
              }
              // 硬不变量 3：实际注入的核心工具在系统提示词与 TOOLS.md 中无遗漏
              for (const toolName of T) {
                assert.ok(
                  P_ctx.has(toolName),
                  `[${caseTag}] buildSessionMemoryContext 遗漏已注入工具 \`${toolName}\``,
                );
                assert.ok(
                  P_md.has(toolName),
                  `[${caseTag}] renderToolsMarkdown 遗漏已注入工具 \`${toolName}\``,
                );
              }

              // 安全边界不变量复验
              if (profile === "ops_triage_readonly") {
                assert.equal(T.has("im_bot_ask"), false, `[${caseTag}] ops_triage_readonly 禁止暴露 A2A`);
                assert.equal(T.has("im_bots_list"), false, `[${caseTag}] ops_triage_readonly 禁止暴露 A2A`);
                assert.equal(T.has("im_paseo_agent"), false, `[${caseTag}] ops_triage_readonly 禁止暴露宿主机管理`);
              }
              if (!mediaActive) {
                assert.equal(T.has("im_image_publish"), false, `[${caseTag}] mediaPublisher 未激活禁止暴露 im_image_publish`);
                assert.equal(T.has("im_archive_publish"), false, `[${caseTag}] mediaPublisher 未激活禁止暴露 im_archive_publish`);
              }
              if (backend === "local") {
                assert.equal(T.has("im_knowledge_search"), false, `[${caseTag}] local 后端不应注入知识库检索工具`);
                assert.equal(T.has("im_knowledge_read"), false, `[${caseTag}] local 后端不应注入知识库阅读工具`);
              }
              if (spaceCapMode === "open_with_escalation_attempt") {
                assert.equal(
                  sessionPrompt.includes("unauthorized-secret"),
                  false,
                  `[${caseTag}] capabilities.json 不得把越权知识域注入提示词`,
                );
              }
              if (filterMode === "deny_all_core") {
                assert.equal(T.size, 0, `[${caseTag}] 全量 deniedTools 必须清空工具集`);
                assert.equal(P_ctx.size, 0, `[${caseTag}] 全量 deniedTools 时提示词不得提及任何 im_* 工具`);
                assert.equal(P_md.size, 0, `[${caseTag}] 全量 deniedTools 时 TOOLS.md 不得提及任何 im_* 工具`);
              }
            }
          }
        }
      }
    }

    assert.equal(checkedCombinations, 192);
  } finally {
    await scheduler.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test("契约不变量 1b：运行时依赖缺省开关（无 sendCard / 无生图 / internal 通道）时工具与提示词严格同步", async () => {
  const dir = await mkdtemp(join(tmpdir(), "paseo-bot-tool-prompt-deps-"));
  const scheduler = new Scheduler({
    path: join(dir, "schedules.json"),
    execute: async () => ({ status: "ok" }),
  });
  await scheduler.load();

  try {
    const botConfig = emptyBotConfig();
    const bot = makeBot(dir, botConfig);

    const depCombos = [
      { hasSendCard: false, hasGenerateImages: false, hasOpenImageStudio: false, hasMediaPublisher: false },
      { hasSendCard: true, hasGenerateImages: true, hasOpenImageStudio: false, hasMediaPublisher: true },
      { hasSendCard: false, hasGenerateImages: true, hasOpenImageStudio: true, hasMediaPublisher: true },
      { hasSendCard: false, hasGenerateImages: false, hasOpenImageStudio: true, hasMediaPublisher: false },
    ] as const;

    for (const combo of depCombos) {
      const tools = buildBotAgentTools({
        bot,
        spacePath: dir,
        defaultChatId: "user:uid_owner_demo",
        a2aTrace: [],
        scheduler,
        a2a: {} as never,
        mediaPublisher: makeMediaPublisher(combo.hasMediaPublisher),
        ...(combo.hasSendCard
          ? {
              sendCard: async () => ({
                delivered: true,
                chatId: "user:uid_owner_demo",
                messageId: "m1",
                coverImageUrl: null,
              }),
            }
          : {}),
        ...(combo.hasGenerateImages
          ? {
              generateImages: async () => ({
                provider: "antigravity/gemini-helium",
                subagentId: "s1",
                outputDir: dir,
                relativeOutputDir: "generated-images/demo",
                images: [],
                archive: null,
                galleryUrl: null,
              }),
            }
          : {}),
        ...(combo.hasOpenImageStudio
          ? {
              openImageStudio: async () => ({
                delivered: true,
                chatId: "user:uid_owner_demo",
                messageId: "m2",
                studioUrl: "https://gateway.example.com/p/paseo-bot/studio/demo",
              }),
            }
          : {}),
        onMemoryChanged: () => {},
      });

      const T = new Set(tools.map((t) => t.name));
      const prompt = await buildSessionMemoryContext(dir, botConfig, {
        botName: bot.name,
        channel: bot.channel,
        hasMediaPublisher: combo.hasMediaPublisher,
        hasSendCard: combo.hasSendCard,
        hasGenerateImages: combo.hasGenerateImages,
        hasOpenImageStudio: combo.hasOpenImageStudio,
        hasPaseoAdmin: true,
        hasKnowledgeDeps: true,
      });
      const P = extractMentionedImTools(prompt);

      assert.deepEqual([...P].sort(), [...T].sort(), `依赖组合 ${JSON.stringify(combo)} 提示词与实际工具必须完全一致`);
    }
  } finally {
    await scheduler.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test("契约不变量 2：五渠道目标地址归一化幂等性 f(f(x)) === f(x) 与协议不变量", () => {
  const channels = ["yach", "qq", "feishu", "weixin", "internal"] as const;
  const samples: Array<string | null | undefined> = [
    null,
    undefined,
    "",
    "   ",
    "user",
    "user:",
    "group",
    "group:",
    "group:group",
    "group:group:",
    "dm",
    "dm:",
    "dm:user:",
    "dm:dm:uid_demo",
    "c2c",
    "c2c:",
    "dm:c2c:",
    "guild",
    "guild:",
    "channel",
    "channel:",
    "group:guild:",
    "group:channel:",
    "group:guild:gid_guild_demo",
    "group:guild:gid_guild_demo:t1",
    "group:channel:chid_demo",
    "group:channel:chid_demo:t2",
    "guild:gid_guild_demo",
    "channel:chid_demo",
    "playground:main",
    "  playground:preview  ",
    "schedule:job_1",
    "SCHEDULE:job_upper",
    "heartbeat:hb_1",
    "webhook:hook_1",
    "a2a:peer_1",
    "consolidate:mem_1",
    "dm:schedule:job_wrapped",
    "group:a2a:peer_wrapped",
    "cid_group_demo",
    "uid_owner_demo",
    "group:cid_group_demo",
    "group:group:cid_group_demo",
    "group:group:cid_group_demo:thread_42",
    "group:cid_group_demo:thread_42",
    "  group:group:cid_group_demo  ",
    "dm:user:uid_owner_demo",
    "dm:user:uid_owner_demo:sub_1",
    "user:uid_owner_demo",
    "user:uid_owner_demo:sub_1",
    "dm:uid_owner_demo",
    "dm:c2c:openid_demo_001",
    "dm:c2c:openid_demo_001:t1",
    "c2c:openid_demo_001",
    "group:group:gid_qq_demo",
    "group:oc_feishu_demo_001",
    "group:oc_feishu_demo_001:omt_thread_99",
    "oc_feishu_demo_001:omt_thread_99",
    "dm:ou_feishu_demo_001",
    "dm:ou_feishu_demo_001:omt_thread_99",
    "dm:dm:ou_feishu_demo_001",
    "group:group:oc_feishu_demo_001",
    "group:group:oc_feishu_demo_001:omt_thread_99",
    "dm:wx_user_demo_001",
    "group:wx_room_demo@chatroom",
    "dm:group:wx_user_demo_001",
    "group:dm:wx_user_demo_001",
  ];

  const syntheticPrefixRe = /^(?:playground|schedule|heartbeat|webhook|a2a|consolidate):/i;
  for (const ch of channels) {
    for (const raw of samples) {
      const once = normalizeChannelTarget(ch, raw);
      const twice = normalizeChannelTarget(ch, once);
      assert.equal(
        twice,
        once,
        `channel=${ch} raw=${JSON.stringify(raw)} 不满足幂等律：f(x)=${JSON.stringify(once)}, f(f(x))=${JSON.stringify(twice)}`,
      );
      if (typeof raw === "string" && syntheticPrefixRe.test(raw.trim())) {
        assert.equal(once, null, `channel=${ch} 内部合成前缀 ${raw} 必须归一化为 null`);
      }
    }
  }

  // 全部 6 个内部合成会话前缀（含大小写及外层 dm:/group: 包装）在全渠道严格返回 null
  for (const ch of channels) {
    for (const synthetic of [
      "playground:main",
      "PLAYGROUND:preview",
      "schedule:daily-report",
      "SCHEDULE:job-99",
      "heartbeat:check",
      "Heartbeat:tick",
      "webhook:hook_01",
      "a2a:peer_bot",
      "A2A:delegated",
      "consolidate:nightly",
      "dm:schedule:daily-report",
      "group:a2a:peer_bot",
    ]) {
      assert.equal(normalizeChannelTarget(ch, synthetic), null, `channel=${ch} synthetic=${synthetic} 必须返回 null`);
    }
    for (const bare of ["user", "user:", "group", "group:", "c2c", "c2c:", "dm", "dm:", "guild", "guild:", "channel", "channel:"]) {
      assert.equal(normalizeChannelTarget(ch, bare), null, `channel=${ch} bare=${bare} 必须返回 null`);
    }
  }

  // Yach 群聊核心协议不变量：无论单前缀、双前缀还是带线程后缀，最终均解析为 conversationType === "2"
  for (const rawGroup of [
    "group:group:cid_group_demo",
    "group:group:cid_group_demo:thread_1",
    "group:cid_group_demo",
    "group:cid_group_demo:thread_2",
    "  group:group:cid_group_demo  ",
  ]) {
    const normalized = normalizeChannelTarget("yach", rawGroup);
    assert.equal(normalized, "group:cid_group_demo", `Yach 群聊 ${rawGroup} 归一化结果错误`);
    const resolved = resolveYachTarget(normalized);
    assert.deepEqual(resolved, { toId: "cid_group_demo", conversationType: "2" });
    assert.equal(isGroupTarget("yach", normalized), true);
    assert.equal(extractChatIdFromConvKey(rawGroup, "yach"), "group:cid_group_demo");
  }

  // Yach 私聊协议不变量：conversationType === "1" 且非群聊
  for (const rawDm of ["dm:user:uid_owner_demo", "dm:uid_owner_demo", "user:uid_owner_demo", "user:uid_owner_demo:sub"]) {
    const normalized = normalizeChannelTarget("yach", rawDm);
    assert.equal(normalized, "user:uid_owner_demo");
    assert.deepEqual(resolveYachTarget(normalized), { toId: "uid_owner_demo", conversationType: "1" });
    assert.equal(isGroupTarget("yach", normalized), false);
  }

  // QQ 协议精确输出值不变量（含 guild: / channel: / group: / c2c: / 裸前缀）
  assert.equal(normalizeChannelTarget("qq", "group:group:gid_qq_demo:t1"), "group:gid_qq_demo");
  assert.equal(normalizeChannelTarget("qq", "group:gid_qq_demo"), "group:gid_qq_demo");
  assert.equal(normalizeChannelTarget("qq", "group:guild:gid_guild_demo"), "guild:gid_guild_demo");
  assert.equal(normalizeChannelTarget("qq", "group:guild:gid_guild_demo:t1"), "guild:gid_guild_demo");
  assert.equal(normalizeChannelTarget("qq", "guild:gid_guild_demo"), "guild:gid_guild_demo");
  assert.equal(normalizeChannelTarget("qq", "group:channel:chid_demo"), "channel:chid_demo");
  assert.equal(normalizeChannelTarget("qq", "group:channel:chid_demo:t2"), "channel:chid_demo");
  assert.equal(normalizeChannelTarget("qq", "channel:chid_demo"), "channel:chid_demo");
  assert.equal(normalizeChannelTarget("qq", "guild:"), null);
  assert.equal(normalizeChannelTarget("qq", "channel:"), null);
  assert.equal(normalizeChannelTarget("qq", "group:guild:"), null);
  assert.equal(normalizeChannelTarget("qq", "group:channel:"), null);
  assert.equal(normalizeChannelTarget("qq", "dm:c2c:openid_demo_001:t2"), "c2c:openid_demo_001");
  assert.equal(normalizeChannelTarget("qq", "c2c:openid_demo_001"), "c2c:openid_demo_001");
  assert.equal(normalizeChannelTarget("qq", "dm:openid_demo_001"), "openid_demo_001");
  assert.equal(isGroupTarget("qq", "group:gid_qq_demo"), true);
  assert.equal(isGroupTarget("qq", "guild:gid_guild_demo"), true);
  assert.equal(isGroupTarget("qq", "channel:chid_demo"), true);
  assert.equal(isGroupTarget("qq", "c2c:openid_demo_001"), false);

  // Feishu 协议精确输出值不变量（含多层 group:/dm: 前缀剥离）
  assert.equal(normalizeChannelTarget("feishu", "group:oc_feishu_demo_001:omt_thread_99"), "oc_feishu_demo_001");
  assert.equal(normalizeChannelTarget("feishu", "group:group:oc_feishu_demo_001"), "oc_feishu_demo_001");
  assert.equal(normalizeChannelTarget("feishu", "group:group:oc_feishu_demo_001:omt_thread_99"), "oc_feishu_demo_001");
  assert.equal(normalizeChannelTarget("feishu", "oc_feishu_demo_001:omt_thread_99"), "oc_feishu_demo_001");
  assert.equal(normalizeChannelTarget("feishu", "dm:ou_feishu_demo_001:omt_thread_99"), "ou_feishu_demo_001");
  assert.equal(normalizeChannelTarget("feishu", "dm:dm:ou_feishu_demo_001"), "ou_feishu_demo_001");
  assert.equal(normalizeChannelTarget("feishu", "group:group:"), null);
  assert.equal(normalizeChannelTarget("feishu", "dm:dm:"), null);

  // Weixin 协议精确输出值不变量
  assert.equal(normalizeChannelTarget("weixin", "dm:group:wx_user_demo_001"), "wx_user_demo_001");
  assert.equal(normalizeChannelTarget("weixin", "group:dm:wx_user_demo_001"), "wx_user_demo_001");
  assert.equal(normalizeChannelTarget("weixin", "group:wx_room_demo@chatroom"), "wx_room_demo@chatroom");
  assert.equal(isGroupTarget("weixin", "wx_room_demo@chatroom"), true);
  assert.equal(isGroupTarget("weixin", "wx_user_demo_001"), false);
});

test("契约不变量 3：knowledgeNamespaces 路径穿越拦截与 WeixinState 旧文件 messageTimeMs 过期回退", async () => {
  const baseBot = emptyBotConfig();
  const botConfig: BotConfig = {
    ...baseBot,
    memory: { ...baseBot.memory, enabled: true, backend: "openviking", openVikingUrl: "http://127.0.0.1:1933" },
    knowledge: { ...baseBot.knowledge, enabled: true, namespaces: ["viking://resources/demo-team"] },
    toolPolicy: { ...baseBot.toolPolicy, profile: "standard", allowKnowledge: true },
  };
  const maliciousCaps = spaceCapabilitiesSchema.parse({
    version: 1,
    builtin: { memory: true, scheduler: true, a2a: true, knowledge: true },
    knowledgeNamespaces: [
      "viking://resources/demo-team/runbooks",
      "viking://resources/demo-team/../secret-team",
      "viking://resources/demo-team/%2e%2e/secret-team",
      "viking://resources/demo-team/%2E%2e/secret-upper",
      "viking://resources/demo-team/%2e./secret-mixed",
    ],
    toolGuides: [],
    extraPrompt: "",
  });

  const catalog = resolveEffectiveToolCatalog({
    bot: botConfig,
    spaceCaps: maliciousCaps,
    hasSpacePath: true,
    hasMediaPublisher: false,
    hasSendCard: false,
    hasGenerateImages: false,
    hasOpenImageStudio: false,
    hasPaseoAdmin: false,
    hasKnowledgeDeps: true,
  });
  assert.deepEqual(catalog.knowledgeNamespaces, ["viking://resources/demo-team/runbooks"]);

  // 即使 allowedBaseNamespaces 为空，spaceCaps 内的穿越 URI 也必须被过滤
  const openBaseBot: BotConfig = {
    ...botConfig,
    knowledge: { ...botConfig.knowledge, enabled: true, namespaces: [] },
  };
  const openCatalog = resolveEffectiveToolCatalog({
    bot: openBaseBot,
    spaceCaps: maliciousCaps,
    hasSpacePath: true,
    hasMediaPublisher: false,
    hasSendCard: false,
    hasGenerateImages: false,
    hasOpenImageStudio: false,
    hasPaseoAdmin: false,
    hasKnowledgeDeps: true,
  });
  assert.deepEqual(openCatalog.knowledgeNamespaces, ["viking://resources/demo-team/runbooks"]);

  // WeixinState 兼容无 receivedAt 的旧状态文件，回退参考 messageTimeMs 判断 23.5h 过期
  const dir = await mkdtemp(join(tmpdir(), "paseo-bot-wx-legacy-state-"));
  try {
    const statePath = join(dir, "weixin-state.json");
    const legacyMsgTime = 1_700_000_000_000;
    const credHash = createHash("sha256").update("bot-token-demo").digest("hex");
    await writeFile(
      statePath,
      JSON.stringify({
        version: 1,
        getUpdatesBuf: "",
        seenMessageIds: [],
        contextTokens: {
          credentialHash: credHash,
          users: {
            "legacy_user@im.wechat": {
              token: "ctx_legacy_1",
              seq: "10",
              messageTimeMs: legacyMsgTime,
            },
            "zero_recv_user@im.wechat": {
              token: "ctx_legacy_2",
              seq: "11",
              messageTimeMs: legacyMsgTime,
              receivedAt: 0,
            },
          },
        },
        inboundRuns: {},
      }),
      "utf8",
    );

    const state = new WeixinState(statePath);
    await state.load();
    const e1 = state.contextTokenEntry("legacy_user@im.wechat");
    const e2 = state.contextTokenEntry("zero_recv_user@im.wechat");
    assert.equal(e1?.receivedAt, legacyMsgTime);
    assert.equal(e2?.receivedAt, legacyMsgTime);
    assert.equal(state.isContextTokenExpired("legacy_user@im.wechat", legacyMsgTime + 10 * 60_000), false);
    assert.equal(state.isContextTokenExpired("legacy_user@im.wechat", legacyMsgTime + 24 * 60 * 60_000), true);
    assert.equal(state.isContextTokenExpired("zero_recv_user@im.wechat", legacyMsgTime + 24 * 60 * 60_000), true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
