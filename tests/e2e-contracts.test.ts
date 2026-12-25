import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { CHANNEL_DEFINITIONS } from "../server/channels/registry.ts";
import type { FetchLike } from "../server/channels/yach/api.ts";
import {
  createAdapter as createYachAdapter,
  type TalMsgChannelLike,
  type TalMsgClientConstructorLike,
  type YachConnection,
} from "../server/channels/yach/index.ts";
import { Manager } from "../server/manager.ts";
import type { PaseoApi } from "../server/paseo-types.ts";
import { CONVERSATION_LABEL, CONNECTION_LABEL, SPACE_LABEL, TARGET_CHAT_LABEL } from "../server/routing.ts";
import { RuntimeDb } from "../server/runtime-db.ts";
import { Scheduler } from "../server/scheduler.ts";
import { connectionSchema, emptyBotConfig, emptyPolicy, type Connection } from "../shared/config.ts";

const DEMO_YACH_BASE = "https://yach-oapi.example.com";
const DEMO_REPORT_ID = "0123456789abcdef01234567";
const DEMO_REPORT_URL = `https://gateway.example.com/p/paseo-bot/report/${DEMO_REPORT_ID}`;

interface CapturedHttpCall {
  url: string;
  endpoint: string;
  method: string;
  accessToken: string | null;
  params: URLSearchParams;
  message: Record<string, unknown> | null;
}

function makeFakeTalMsgClient(): TalMsgClientConstructorLike {
  class FakeTalMsgChannel implements TalMsgChannelLike {
    private listeners = new Map<string, Set<(...args: unknown[]) => void>>();

    init(): number {
      queueMicrotask(() => {
        this.emit("authResponse", { code: 0 });
        this.emit("netStatusChange", { netStatus: 2 });
      });
      return 0;
    }

    unInit(): void {
      this.listeners.clear();
    }

    on(event: string, handler: (...args: unknown[]) => void): void {
      let set = this.listeners.get(event);
      if (!set) {
        set = new Set();
        this.listeners.set(event, set);
      }
      set.add(handler);
    }

    off(event: string, handler: (...args: unknown[]) => void): void {
      this.listeners.get(event)?.delete(handler);
    }

    private emit(event: string, payload: unknown): void {
      for (const fn of this.listeners.get(event) ?? []) {
        fn(payload);
      }
    }
  }

  return class FakeTalMsgClient {
    static readonly CHANNEL = 1;
    static getVersion(): string {
      return "demo-test-1.0.0";
    }
    setSdkConfig(): void {}
    getInstance(): TalMsgChannelLike {
      return new FakeTalMsgChannel();
    }
  };
}

interface FakeAgentRunContext {
  agentId: string;
  cwd: string;
  labels: Record<string, string>;
  prompt: string;
}

function makeFakePaseoApi(options: {
  spaceDir: string;
  onAgentTurn: (ctx: FakeAgentRunContext) => Promise<string>;
  onAgentCreate?: (payload: { systemPrompt?: string; labels?: Record<string, string> }) => void;
}): PaseoApi {
  let seq = 0;
  const agents = new Map<
    string,
    {
      id: string;
      cwd: string;
      labels: Record<string, string>;
      lastPrompt: string;
      archivedAt: string | null;
    }
  >();

  const makeAgentHandle = (agentId: string) => ({
    id: agentId,
    async refresh() {
      const rec = agents.get(agentId);
      return {
        agent: {
          id: agentId,
          status: "idle",
          archivedAt: rec?.archivedAt ?? null,
          activeTurn: false,
          workspaceId: "wks_demo_1",
          cwd: rec?.cwd ?? options.spaceDir,
          pendingPermissions: [],
        },
      };
    },
    async reload() {
      return this.refresh();
    },
    async send(prompt: string) {
      const rec = agents.get(agentId);
      if (rec) rec.lastPrompt = prompt;
    },
    async waitForFinish() {
      const rec = agents.get(agentId)!;
      const reply = await options.onAgentTurn({
        agentId,
        cwd: rec.cwd,
        labels: rec.labels,
        prompt: rec.lastPrompt,
      });
      return { status: "idle", lastMessage: reply, final: { pendingPermissions: [] } };
    },
    async archive() {
      const rec = agents.get(agentId);
      if (rec) rec.archivedAt = new Date().toISOString();
    },
    async stop() {},
    timeline: {
      refetch: async () => ({ epoch: "e1", entries: [], error: null }),
    },
  });

  const workspaceHandle = {
    id: "wks_demo_1",
    async refresh() {
      return {
        id: "wks_demo_1",
        workspaceDirectory: options.spaceDir,
        archivingAt: null,
      };
    },
    agents: {
      async create(payload: { systemPrompt?: string; labels?: Record<string, string> }) {
        options.onAgentCreate?.(payload);
        seq += 1;
        const id = `agt_demo_${seq}`;
        agents.set(id, {
          id,
          cwd: options.spaceDir,
          labels: { ...(payload.labels ?? {}) },
          lastPrompt: "",
          archivedAt: null,
        });
        return makeAgentHandle(id);
      },
    },
  };

  return {
    workspaces: {
      list: async () => ({
        entries: [{ id: "wks_demo_1", workspaceDirectory: options.spaceDir, archivingAt: null }],
      }),
      ref: () => workspaceHandle,
      create: async () => workspaceHandle,
    },
    agents: {
      ref: (id: string) => makeAgentHandle(id),
      list: async () => ({ entries: [] }),
    },
    projects: {
      list: async () => ({ projects: [] }),
    },
    providers: {
      snapshot: async () => ({ entries: [] }),
    },
  } as unknown as PaseoApi;
}

const ISOLATED_ENV_KEYS = [
  "PASEO_HOME",
  "PASEO_IM_SHARED_MEMORY_ROOT",
  "PASEO_BOT_CONSOLE_ENABLED",
  "PASEO_BOT_CONSOLE_HOST",
  "PASEO_BOT_CONSOLE_PORT",
  "PASEO_BOT_CONSOLE_PUBLIC_URL",
  "BOT_CONSOLE_ENABLED",
  "BOT_CONSOLE_HOST",
  "BOT_CONSOLE_PORT",
  "BOT_CONSOLE_PUBLIC_URL",
  "PASEO_BOT_CALLBACK_URL",
  "PASEO_BOT_CALLBACK_SECRET",
  "PASEO_BOT_CALLBACK_PORT",
] as const;

async function withIsolatedRuntime(
  options: {
    consoleEnabled?: boolean;
    callbackEnabled?: boolean;
    fetchImpl?: FetchLike;
    wrapYachAdapter?: (adapter: ReturnType<typeof createYachAdapter>, ctx: { config: YachConnection }) => ReturnType<typeof createYachAdapter>;
  },
  fn: (ctx: {
    home: string;
    dataRoot: string;
    spaceDir: string;
    captured: CapturedHttpCall[];
    createManager: () => Manager;
  }) => Promise<void>,
): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "paseo-bot-e2e-contracts-"));
  const home = join(dir, "paseo-home");
  const dataRoot = join(home, "plugin-data", "paseo-bot");
  const spaceDir = join(dir, "bot-space");
  await mkdir(dataRoot, { recursive: true });
  await mkdir(spaceDir, { recursive: true });

  await writeFile(
    join(dataRoot, "console.json"),
    JSON.stringify({
      enabled: Boolean(options.consoleEnabled),
      host: "127.0.0.1",
      port: 0,
      publicUrl: "",
    }),
    "utf8",
  );

  if (options.callbackEnabled) {
    await writeFile(
      join(dataRoot, "callback.json"),
      JSON.stringify({
        enabled: true,
        host: "127.0.0.1",
        port: 0,
        publicBaseUrl: "https://gateway.example.com/p/paseo-bot",
      }),
      "utf8",
    );
  } else {
    await writeFile(
      join(dataRoot, "callback.json"),
      JSON.stringify({
        enabled: false,
        host: "127.0.0.1",
        port: 0,
        publicBaseUrl: "",
      }),
      "utf8",
    );
  }

  const savedEnv = new Map<string, string | undefined>();
  for (const key of ISOLATED_ENV_KEYS) {
    savedEnv.set(key, process.env[key]);
    delete process.env[key];
  }
  process.env.PASEO_HOME = home;
  process.env.PASEO_IM_SHARED_MEMORY_ROOT = join(dir, "empty-shared-memory");

  const captured: CapturedHttpCall[] = [];
  let msgSeq = 0;

  const defaultFetch: FetchLike = async (urlStr, init) => {
    const parsed = new URL(urlStr);
    if (parsed.pathname === "/gettoken") {
      const appKey = parsed.searchParams.get("appkey") ?? "demo";
      return Response.json({
        code: 200,
        obj: { access_token: `tok_${appKey}`, expired_time: 7200 },
      });
    }
    const rawBody = typeof init?.body === "string" ? init.body : "";
    const params = new URLSearchParams(rawBody);
    let message: Record<string, unknown> | null = null;
    const rawMsg = params.get("message");
    if (rawMsg) {
      try {
        message = JSON.parse(rawMsg) as Record<string, unknown>;
      } catch {
        message = null;
      }
    }
    captured.push({
      url: urlStr,
      endpoint: parsed.pathname,
      method: (init?.method ?? "GET").toUpperCase(),
      accessToken: parsed.searchParams.get("access_token"),
      params,
      message,
    });
    if (options.fetchImpl) {
      return options.fetchImpl(urlStr, init);
    }
    msgSeq += 1;
    return Response.json({
      code: 200,
      obj: { yachMid: `900000000000000${String(msgSeq).padStart(3, "0")}` },
    });
  };

  const origYachDef = CHANNEL_DEFINITIONS.yach;
  const FakeTalMsgClient = makeFakeTalMsgClient();
  CHANNEL_DEFINITIONS.yach = {
    ...origYachDef,
    create: (adapterCtx) => {
      const adapter = createYachAdapter(adapterCtx as Parameters<typeof createYachAdapter>[0], {
        fetchImpl: defaultFetch,
        loadSdk: async () => FakeTalMsgClient,
      });
      return options.wrapYachAdapter
        ? options.wrapYachAdapter(adapter, { config: adapterCtx.config as YachConnection })
        : adapter;
    },
  };

  const managers: Manager[] = [];
  try {
    await fn({
      home,
      dataRoot,
      spaceDir,
      captured,
      createManager: () => {
        const m = new Manager(home, dataRoot);
        managers.push(m);
        return m;
      },
    });
  } finally {
    for (const m of managers) {
      await m.stop().catch(() => {});
    }
    // 给后台启动协程一个宏任务机会检查 aborted 退出，避免恢复 PASEO_HOME 后误读宿主机配置
    await new Promise((r) => setTimeout(r, 20));
    CHANNEL_DEFINITIONS.yach = origYachDef;
    for (const [key, val] of savedEnv.entries()) {
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
    }
    await rm(dir, { recursive: true, force: true });
  }
}

async function waitUntilBotReady(manager: Manager, botId: string, timeoutMs = 4_000): Promise<void> {
  const isReadyNow = async () => {
    const listed = await manager.list();
    for (const ch of listed.channels) {
      const found = ch.connections.find((c) => c.config.id === botId);
      if (found?.ready) return true;
    }
    return false;
  };
  if (await isReadyNow()) return;

  await new Promise<void>((resolveReady, rejectReady) => {
    const timer = setTimeout(() => {
      unsubscribe();
      rejectReady(new Error(`等待机器人 ${botId} 就绪超时（${timeoutMs}ms）`));
    }, timeoutMs);
    timer.unref?.();

    const unsubscribe = manager.subscribeEvents(() => {
      void isReadyNow().then((ok) => {
        if (ok) {
          clearTimeout(timer);
          unsubscribe();
          resolveReady();
        }
      });
    });
  });
}

async function waitUntilCondition(check: () => boolean, label: string, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`等待条件「${label}」超时（${timeoutMs}ms）`);
}

// ---------------------------------------------------------------------------
// 1. 事故原型端到端契约：知音楼群聊 im_schedule_create -> SQLite -> Scheduler -> executeSchedule -> YachAdapter HTTP
// ---------------------------------------------------------------------------
test("E2E 1：知音楼群聊 im_schedule_create -> SQLite -> Scheduler -> executeSchedule -> YachAdapter 真实 HTTP action_card 契约", async () => {
  await withIsolatedRuntime({}, async ({ spaceDir, captured, createManager }) => {
    const manager = createManager();
    manager.provideHostApi(
      makeFakePaseoApi({
        spaceDir,
        onAgentTurn: async () =>
          `巡检结论：各项核心指标均正常。\n\n完整可视化报告：${DEMO_REPORT_URL}`,
      }),
    );
    manager.start();
    await manager.readyPromise;

    const { id: botId } = await manager.connect({
      channel: "yach",
      name: "群巡检助手",
      fields: {
        appKey: "appkey_demo_group",
        appSecret: "appsecret_demo_group",
        baseUrl: DEMO_YACH_BASE,
      },
      target: {
        kind: "space",
        path: spaceDir,
        profile: { provider: "omp/demo", systemPrompt: "" },
      },
      policy: emptyPolicy(),
      bot: emptyBotConfig(),
    });
    await waitUntilBotReady(manager, botId);

    // 模拟知音楼群聊会话打开（conversationKey 为双前缀 group:group:cid_group_demo）
    const tools = manager.buildToolsForSessionOpen({
      agentId: "agt_open_group_demo",
      cwd: spaceDir,
      labels: {
        [CONNECTION_LABEL]: botId,
        [CONVERSATION_LABEL]: "group:group:cid_group_demo",
        [SPACE_LABEL]: spaceDir,
      },
      tools: [],
    });
    assert.ok(tools && tools.length > 0, "应为群聊会话注入内置工具");

    const createScheduleTool = tools.find((t) => t.name === "im_schedule_create");
    assert.ok(createScheduleTool, "必须包含 im_schedule_create 工具");

    const createRes = await createScheduleTool.execute(
      {
        name: "每日群巡检简报",
        kind: "agent_prompt",
        cron: "0 9 * * *",
        payload: "汇总当日指标并输出报告链接",
      },
      {} as never,
    );
    const createdSchedule = (createRes.structuredContent as { schedule: { id: string; chatId: string | null } }).schedule;
    assert.equal(createdSchedule.chatId, "group:cid_group_demo", "群聊定时任务 chatId 必须归一化保留 group: 前缀");

    // 确认真实落盘 SQLite schedules 表
    const persistedRows = manager.runtimeDb.listSchedulesRaw();
    assert.ok(
      persistedRows.some((raw) => raw.includes(createdSchedule.id) && raw.includes('"group:cid_group_demo"')),
      "定时任务必须落盘 SQLite 且保留 group:cid_group_demo",
    );

    // 立即触发执行（真实走 Scheduler -> Manager.executeSchedule -> UnifiedOutbox -> YachAdapter -> fetchImpl）
    const runRes = await manager.runScheduleNow(createdSchedule.id);
    assert.equal(runRes.ok, true);
    assert.equal(runRes.status, "ok");
    assert.equal(runRes.delivered, true);

    assert.equal(captured.length, 1, "应向知音楼发出 1 次真实 HTTP 发消息请求");
    const req = captured[0]!;
    assert.equal(req.endpoint, "/group/robot/message/send", "群聊定时推送必须命中 /group/robot/message/send，严禁误打私聊接口");
    assert.notEqual(req.endpoint, "/v1/single/message/send");
    assert.equal(req.params.get("group_id"), "cid_group_demo", "表单 body 必须含 group_id=cid_group_demo");
    assert.equal(req.params.get("to_user_id"), null);

    assert.ok(req.message, "message 必须为合法 JSON");
    assert.equal(req.message.msgtype, "action_card", "含报告分享链接时必须自动升级为原生 action_card");
    const actionCard = req.message.action_card as { single_url?: string; title?: string };
    assert.ok(actionCard?.single_url, "action_card 必须包含跳转链接 single_url");
    assert.ok(
      decodeURIComponent(actionCard.single_url).includes(`/report/${DEMO_REPORT_ID}`),
      `action_card.single_url 必须指向报告链接（实际：${actionCard.single_url}）`,
    );
  });
});

// ---------------------------------------------------------------------------
// 2. 50001 终态错误零降级短路 -> DLQ -> 跨通道主人私聊告警 + 并行宿主通知 -> replay 自动 resolved
// ---------------------------------------------------------------------------
test("E2E 2：知音楼 50001 终态错误零降级短路 -> 直入 dead_letter -> 跨通道主人私聊 + 宿主通知 -> replay 后自动 resolved", async () => {
  let failBotAGroupSend = true;
  let msgSeq = 0;

  await withIsolatedRuntime(
    {
      fetchImpl: async (urlStr) => {
        const parsed = new URL(urlStr);
        const token = parsed.searchParams.get("access_token");
        if (parsed.pathname === "/group/robot/message/send" && token === "tok_appkey_demo_a" && failBotAGroupSend) {
          return Response.json({
            code: 50001,
            msg: "group does not exist or robot not in group",
          });
        }
        msgSeq += 1;
        return Response.json({
          code: 200,
          obj: { yachMid: `910000000000000${String(msgSeq).padStart(3, "0")}` },
        });
      },
    },
    async ({ spaceDir, captured, createManager }) => {
      const manager = createManager();
      const hostNotifications: Array<{ title: string; body: string; key: string }> = [];
      manager.setHostNotifier(async (payload) => {
        hostNotifications.push(payload);
      });
      manager.start();
      await manager.readyPromise;

      // Bot A：故障业务群机器人
      const { id: botAId } = await manager.connect({
        channel: "yach",
        name: "故障业务机器人A",
        fields: {
          appKey: "appkey_demo_a",
          appSecret: "appsecret_demo_a",
          baseUrl: DEMO_YACH_BASE,
        },
        target: {
          kind: "space",
          path: spaceDir,
          profile: { provider: "omp/demo", systemPrompt: "" },
        },
        policy: emptyPolicy(),
        bot: emptyBotConfig(),
      });

      // Bot B：健康主人私聊告警机器人（personal_admin + directMessages=operators + operators=["uid_owner_demo"]）
      const botBConfig = emptyBotConfig();
      botBConfig.toolPolicy.profile = "personal_admin";
      const { id: botBId } = await manager.connect({
        channel: "yach",
        name: "主人个人管家B",
        fields: {
          appKey: "appkey_demo_b",
          appSecret: "appsecret_demo_b",
          baseUrl: DEMO_YACH_BASE,
        },
        target: {
          kind: "space",
          path: spaceDir,
          profile: { provider: "omp/demo", systemPrompt: "" },
        },
        policy: {
          ...emptyPolicy(),
          directMessages: "operators",
          operators: ["uid_owner_demo"],
        },
        bot: botBConfig,
      });

      await Promise.all([waitUntilBotReady(manager, botAId), waitUntilBotReady(manager, botBId)]);

      const { schedule } = await manager.upsertSchedule({
        connectionId: botAId,
        chatId: "group:cid_group_demo",
        name: "故障群定时推送",
        kind: "reminder_text",
        trigger: { type: "cron", expr: "0 9 * * *", timezone: "Asia/Shanghai" },
        payload: "重要日报正文：核心指标全部达标，切勿丢失。",
        enabled: true,
      });

      const runRes = await manager.runScheduleNow(schedule.id);
      assert.equal(runRes.status, "error");
      assert.equal(runRes.delivered, false);

      // 硬断言 1：Bot A 只发出 1 次 HTTP POST，彻底杜绝 4 级卡片降级风暴
      const botACallsBeforeReplay = captured.filter((c) => c.accessToken === "tok_appkey_demo_a");
      assert.equal(botACallsBeforeReplay.length, 1, "知音楼 50001 终态错误必须立即短路，严禁降级重试风暴");
      assert.equal(botACallsBeforeReplay[0]!.endpoint, "/group/robot/message/send");
      assert.equal(botACallsBeforeReplay[0]!.params.get("group_id"), "cid_group_demo");

      // 硬断言 2：死信队列完整保全原始正文与 errorClass === "PERMANENT"
      const dlq = manager.listOutbox({ status: "dead_letter" }).items;
      assert.equal(dlq.length, 1, "50001 失败记录必须直接落入 dead_letter");
      const deadRecord = dlq[0]!;
      assert.equal(deadRecord.errorClass, "PERMANENT");
      assert.equal(deadRecord.errorCode, "50001");
      assert.ok(deadRecord.payload.text.includes("重要日报正文：核心指标全部达标，切勿丢失。"));

      // 硬断言 3：Bot B 收到向 to_user_id=uid_owner_demo 发出的主人私聊告警，且宿主通知并行触发
      const botBAlerts = captured.filter((c) => c.accessToken === "tok_appkey_demo_b");
      assert.equal(botBAlerts.length, 1, "必须通过健康主人私聊 Bot B 发出 1 条跨通道告警");
      assert.equal(botBAlerts[0]!.endpoint, "/v1/single/message/send");
      assert.equal(botBAlerts[0]!.params.get("to_user_id"), "uid_owner_demo");
      const alertSerialized = JSON.stringify(botBAlerts[0]!.message ?? {});
      assert.ok(alertSerialized.includes("50001"), "主人告警内容应包含故障码 50001");
      assert.ok(alertSerialized.includes(deadRecord.id), "主人告警内容应包含关联死信 ID 便于处理");

      assert.ok(hostNotifications.length >= 1, "宿主 server.notifications 必须并行收到告警通知");
      assert.ok(
        hostNotifications.some((n) => n.key.includes("outbox_dlq:") && n.body.includes("50001")),
        "宿主通知应携带 outbox_dlq 去重键与 50001 错误归因",
      );

      const openAlertsBeforeReplay = manager.listAlerts({ state: "open" }).alerts;
      assert.ok(
        openAlertsBeforeReplay.some((a) => a.deadLetterId === deadRecord.id),
        "重放前必须存在关联该死信的 open 告警事件",
      );

      // 修复远端接口返回 200 后，一键 replay 死信
      failBotAGroupSend = false;
      const replayRes = await manager.replayOutbox(deadRecord.id);
      assert.equal(replayRes.ok, true, `重放死信必须成功：${replayRes.detail}`);
      assert.equal(replayRes.record?.status, "replayed", "重放成功后死信状态必须变为 replayed");

      // 硬断言 4：重放成功后原告警必须自动 resolved
      const resolvedAlerts = manager.listAlerts({ state: "resolved" }).alerts;
      assert.ok(
        resolvedAlerts.some((a) => a.deadLetterId === deadRecord.id && a.state === "resolved"),
        "死信 replay 成功后关联告警必须自动转为 resolved",
      );
      const remainingOpenForDlq = manager
        .listAlerts({ state: "open" })
        .alerts.filter((a) => a.deadLetterId === deadRecord.id);
      assert.equal(remainingOpenForDlq.length, 0, "重放成功后不得继续残留原死信的 open 告警");
    },
  );
});

// ---------------------------------------------------------------------------
// 3. im_card_send 工具发卡后代码事实去重（不靠 CARD_SENT 字符串）
// ---------------------------------------------------------------------------
test("E2E 3：定时 agent_prompt 调用 im_card_send 后代码事实去重（回复正常中文不含 CARD_SENT 也不二次重复发送）", async () => {
  await withIsolatedRuntime({}, async ({ spaceDir, captured, createManager }) => {
    const manager = createManager();
    manager.provideHostApi(
      makeFakePaseoApi({
        spaceDir,
        onAgentTurn: async ({ agentId, cwd, labels }) => {
          // 模拟真实 Paseo agent.open.before 注入工具并在轮次内调用 im_card_send
          const tools = manager.buildToolsForSessionOpen({
            agentId,
            cwd,
            labels,
            tools: [],
          });
          const sendCardTool = tools?.find((t) => t.name === "im_card_send");
          assert.ok(sendCardTool, "定时任务会话必须注入 im_card_send 工具");
          const toolRes = await sendCardTool.execute(
            {
              title: "每日数据卡片",
              summary: "核心指标平稳增长，点击查看详情。",
              kind: "notice",
              style: "action_card",
              actionUrl: DEMO_REPORT_URL,
              actionLabel: "查看完整报告",
            },
            {} as never,
          );
          assert.notEqual(toolRes.isError, true, `im_card_send 应发送成功：${toolRes.text}`);
          // 故意返回一句正常中文收尾，完全不包含 CARD_SENT 字样
          return "已通过富媒体卡片向群内汇报今日巡检结论，请查收。";
        },
      }),
    );
    manager.start();
    await manager.readyPromise;

    const { id: botId } = await manager.connect({
      channel: "yach",
      name: "卡片去重测试机器人",
      fields: {
        appKey: "appkey_demo_dedupe",
        appSecret: "appsecret_demo_dedupe",
        baseUrl: DEMO_YACH_BASE,
      },
      target: {
        kind: "space",
        path: spaceDir,
        profile: { provider: "omp/demo", systemPrompt: "" },
      },
      policy: emptyPolicy(),
      bot: emptyBotConfig(),
    });
    await waitUntilBotReady(manager, botId);

    const { schedule } = await manager.upsertSchedule({
      connectionId: botId,
      chatId: "group:cid_group_demo",
      name: "定时发卡汇报",
      kind: "agent_prompt",
      trigger: { type: "cron", expr: "0 10 * * *", timezone: "Asia/Shanghai" },
      payload: "生成报告并发送卡片",
      enabled: true,
    });

    const runRes = await manager.runScheduleNow(schedule.id);
    assert.equal(runRes.ok, true);
    assert.equal(runRes.delivered, true);

    assert.equal(
      captured.length,
      1,
      "im_card_send 已真实投递卡片，executeSchedule 必须依据代码事实去重，严禁再次发送第二条消息",
    );
    assert.equal(captured[0]!.endpoint, "/group/robot/message/send");
    assert.equal(captured[0]!.params.get("group_id"), "cid_group_demo");
    assert.equal(captured[0]!.message?.msgtype, "action_card");
  });
});

// ---------------------------------------------------------------------------
// 4. 1.5s 硬预算快速停机测试（活跃 ConsoleServer + 慢关连接模拟 + SQLite WAL checkpoint 关闭）
// ---------------------------------------------------------------------------
test("E2E 4：1.5s 硬预算快速停机（带活跃 ConsoleServer + SSE 连接 + 慢关渠道适配器 + SQLite checkpoint 关闭）", async () => {
  const slowTimers: Array<ReturnType<typeof setTimeout>> = [];
  const sseAbort = new AbortController();

  try {
    await withIsolatedRuntime(
      {
        consoleEnabled: true,
        wrapYachAdapter: (adapter) =>
          new Proxy(adapter, {
            get(target, prop, receiver) {
              if (prop === "stop") {
                return async () => {
                  await target.stop().catch(() => {});
                  // 故意模拟 5 秒慢关连接，验证 Manager.stop 严格在 1.5s 预算内收口
                  await new Promise<void>((resolveSlow) => {
                    const t = setTimeout(resolveSlow, 5_000);
                    t.unref?.();
                    slowTimers.push(t);
                  });
                };
              }
              const value = Reflect.get(target, prop, receiver);
              return typeof value === "function" ? value.bind(target) : value;
            },
          }),
      },
      async ({ dataRoot, spaceDir, createManager }) => {
        const manager = createManager();
        manager.start();
        await manager.readyPromise;
        await waitUntilCondition(() => manager.consoleServer.active && manager.consoleServer.boundPort !== null, "ConsoleServer 就绪");

        const { id: botId } = await manager.connect({
          channel: "yach",
          name: "慢关停机测试机器人",
          fields: {
            appKey: "appkey_demo_stop",
            appSecret: "appsecret_demo_stop",
            baseUrl: DEMO_YACH_BASE,
          },
          target: {
            kind: "space",
            path: spaceDir,
            profile: { provider: "omp/demo", systemPrompt: "" },
          },
          policy: emptyPolicy(),
          bot: emptyBotConfig(),
        });
        await waitUntilBotReady(manager, botId);

        // 写入一条持久化事件到 SQLite，稍后校验 checkpoint 完整落盘
        manager.runtimeDb.record({
          botId,
          kind: "health",
          title: "停机前落盘哨兵记录",
          summary: "验证 WAL checkpoint TRUNCATE 后主库完整可读",
          status: "ok",
        });

        // 对活跃 ConsoleServer 建立真实的 SSE 长连接，模拟停机期间仍有浏览器页面挂着
        const port = manager.consoleServer.boundPort!;
        const sseRes = await fetch(`http://127.0.0.1:${port}/api/events`, { signal: sseAbort.signal });
        assert.equal(sseRes.status, 200);

        const startedAt = Date.now();
        await manager.stop();
        const elapsedMs = Date.now() - startedAt;

        assert.ok(elapsedMs < 1_500, `Manager.stop() 必须在 1.5s 硬预算内完成（实际耗时 ${elapsedMs}ms）`);
        assert.equal(manager.consoleServer.active, false, "停机后 ConsoleServer 必须已关闭");

        // 校验 runtime.sqlite 已正常 checkpoint 并关闭：主库可读到停机前写入的记录，且 WAL 已截断
        const dbPath = join(dataRoot, "runtime.sqlite");
        assert.equal(existsSync(dbPath), true);
        const walPath = `${dbPath}-wal`;
        if (existsSync(walPath)) {
          assert.equal(statSync(walPath).size, 0, "停机 checkpoint(TRUNCATE) 后 WAL 文件应为空");
        }
        const inspect = new DatabaseSync(dbPath);
        try {
          const row = inspect
            .prepare("SELECT title FROM activity_events WHERE bot_id = ? AND title = ?")
            .get(botId, "停机前落盘哨兵记录") as { title?: string } | undefined;
          assert.equal(row?.title, "停机前落盘哨兵记录", "checkpoint 后的 SQLite 必须完整保留停机前记录");
        } finally {
          inspect.close();
        }
      },
    );
  } finally {
    sseAbort.abort();
    for (const t of slowTimers) clearTimeout(t);
  }
});

// ---------------------------------------------------------------------------
// 5. 冷启动 readyPromise 防早产写保护
// ---------------------------------------------------------------------------
test("E2E 5：冷启动 readyPromise 防早产写保护（存量 SQLite 定时任务完整恢复且新增不清空存量）", async () => {
  await withIsolatedRuntime({}, async ({ dataRoot, spaceDir, createManager }) => {
    const botId = randomUUID();
    const seededBot: Connection = connectionSchema.parse({
      id: botId,
      channel: "internal",
      name: "冷启动存量测试机器人",
      enabled: true,
      target: {
        kind: "space",
        path: spaceDir,
        profile: { provider: "omp/demo", systemPrompt: "" },
      },
      policy: emptyPolicy(),
      bindings: {},
      bot: emptyBotConfig(),
      revision: 0,
    }) as Connection;

    // 1. 预先落盘 connections.json 与含 2 条存量任务的 runtime.sqlite
    await writeFile(
      join(dataRoot, "connections.json"),
      JSON.stringify({ version: 1, connections: [seededBot] }),
      "utf8",
    );
    const seedDb = new RuntimeDb(join(dataRoot, "runtime.sqlite"));
    const nowIso = "2026-12-25T08:00:00.000Z";
    for (const [idx, schedId] of [
      [1, "sched_seeded_alpha"],
      [2, "sched_seeded_beta"],
    ] as const) {
      seedDb.upsertScheduleRaw({
        id: schedId,
        connectionId: botId,
        updatedAt: nowIso,
        json: JSON.stringify({
          id: schedId,
          connectionId: botId,
          chatId: "group:cid_group_demo",
          name: `存量定时任务_${idx}`,
          kind: "reminder_text",
          trigger: { type: "cron", expr: `0 ${8 + idx} * * *`, timezone: "Asia/Shanghai" },
          payload: `存量提醒内容_${idx}`,
          enabled: true,
          managed: false,
          createdAt: nowIso,
          updatedAt: nowIso,
          lastRunAt: null,
          lastStatus: null,
          lastError: null,
          lastOutputPreview: null,
          nextRunAt: null,
        }),
      });
    }
    seedDb.checkpointAndClose();

    // 2. 冷启动 Manager：等待 readyPromise 解析后立即读取并写入新任务
    const manager = createManager();
    manager.start();
    await manager.readyPromise;

    const loaded = manager.listSchedules(botId).schedules;
    const loadedIds = new Set(loaded.map((s) => s.id));
    assert.equal(loadedIds.has("sched_seeded_alpha"), true, "readyPromise 后必须读到存量任务 alpha");
    assert.equal(loadedIds.has("sched_seeded_beta"), true, "readyPromise 后必须读到存量任务 beta");

    const { schedule: added } = await manager.upsertSchedule({
      connectionId: botId,
      chatId: "group:cid_group_demo",
      name: "冷启动后新增任务",
      kind: "reminder_text",
      trigger: { type: "cron", expr: "30 11 * * *", timezone: "Asia/Shanghai" },
      payload: "新增内容",
      enabled: true,
    });

    const afterIds = new Set(manager.listSchedules(botId).schedules.map((s) => s.id));
    assert.equal(afterIds.has("sched_seeded_alpha"), true, "新增写入后存量任务 alpha 必须保留");
    assert.equal(afterIds.has("sched_seeded_beta"), true, "新增写入后存量任务 beta 必须保留");
    assert.equal(afterIds.has(added.id), true, "新增任务必须存在");

    await manager.stop();

    // 3. 重新直连 SQLite 校验全部 3 条用户定时任务完好落盘
    const verifyDb = new RuntimeDb(join(dataRoot, "runtime.sqlite"));
    try {
      const raws = verifyDb.listSchedulesRaw();
      assert.ok(raws.some((r) => r.includes("sched_seeded_alpha")));
      assert.ok(raws.some((r) => r.includes("sched_seeded_beta")));
      assert.ok(raws.some((r) => r.includes(added.id)));
    } finally {
      verifyDb.checkpointAndClose();
    }
  });
});

// ---------------------------------------------------------------------------
// 6. 知音楼群聊 sendBotCard & openBotImageStudio 二次脱壳回归防线
// ---------------------------------------------------------------------------
test("E2E 6：知音楼群聊 sendBotCard & openBotImageStudio 二次脱壳回归防线（真实 HTTP 必中群聊接口）", async () => {
  await withIsolatedRuntime({ callbackEnabled: true }, async ({ spaceDir, captured, createManager }) => {
    const manager = createManager();
    manager.start();
    await manager.readyPromise;
    await waitUntilCondition(() => manager.callbackServer.active, "CallbackServer 就绪");

    const { id: botId } = await manager.connect({
      channel: "yach",
      name: "群卡片与生图工作台机器人",
      fields: {
        appKey: "appkey_demo_card_studio",
        appSecret: "appsecret_demo_card_studio",
        baseUrl: DEMO_YACH_BASE,
      },
      target: {
        kind: "space",
        path: spaceDir,
        profile: { provider: "omp/demo", systemPrompt: "" },
      },
      policy: emptyPolicy(),
      bot: emptyBotConfig(),
    });
    await waitUntilBotReady(manager, botId);

    // 1) 单前缀 group:cid_group_demo 调用 sendBotCard（严禁再次脱壳把 group: 剥掉！）
    const cardRes1 = await manager.sendBotCard({
      id: botId,
      chatId: "group:cid_group_demo",
      kind: "notice",
      style: "action_card",
      title: "单前缀群卡片回归测试",
      summary: "验证 group:cid_group_demo 直达知音楼群机器人接口。",
      actionUrl: DEMO_REPORT_URL,
      actionLabel: "查看报告",
    });
    assert.equal(cardRes1.delivered, true);
    assert.equal(cardRes1.chatId, "group:cid_group_demo");

    // 2) 双前缀 group:group:cid_group_demo 调用 sendBotCard
    const cardRes2 = await manager.sendBotCard({
      id: botId,
      chatId: "group:group:cid_group_demo",
      kind: "notice",
      style: "action_card",
      title: "双前缀群卡片回归测试",
      summary: "验证 group:group:cid_group_demo 幂等归一后直达群机器人接口。",
      actionUrl: DEMO_REPORT_URL,
      actionLabel: "查看报告",
    });
    assert.equal(cardRes2.delivered, true);
    assert.equal(cardRes2.chatId, "group:cid_group_demo");

    // 3) 单前缀 group:cid_group_demo 调用 openBotImageStudio
    const studioRes = await manager.openBotImageStudio({
      id: botId,
      chatId: "group:cid_group_demo",
      initialPrompt: "简洁商务风季度汇报封面图",
    });
    assert.equal(studioRes.delivered, true);
    assert.equal(studioRes.chatId, "group:cid_group_demo");
    assert.ok(studioRes.studioUrl?.includes("/studio/"), "应签发有效生图工作台链接");

    // 全部 3 次最外层 HTTP 请求均必须严格命中群聊接口与 group_id=cid_group_demo
    assert.equal(captured.length, 3);
    for (const [idx, req] of captured.entries()) {
      assert.equal(
        req.endpoint,
        "/group/robot/message/send",
        `第 ${idx + 1} 次请求必须命中 /group/robot/message/send，严禁二次脱壳误打私聊接口`,
      );
      assert.equal(req.params.get("group_id"), "cid_group_demo", `第 ${idx + 1} 次请求 group_id 不匹配`);
      assert.equal(req.params.get("to_user_id"), null);
      assert.equal(req.message?.msgtype, "action_card");
    }
    const studioActionUrl = String((captured[2]!.message?.action_card as { single_url?: string } | undefined)?.single_url ?? "");
    assert.ok(decodeURIComponent(studioActionUrl).includes("/studio/"), "生图工作台卡片必须指向 /studio/ 会话链接");
  });
});

// ---------------------------------------------------------------------------
// 7. Cron 15m Misfire 补发与重入幂等
// ---------------------------------------------------------------------------
test("E2E 7：Cron 15m Misfire 补发与 SQLite slot_key 唯一索引重入幂等防重", async () => {
  const dir = await mkdtemp(join(tmpdir(), "paseo-bot-e2e-misfire-"));
  const db = new RuntimeDb(join(dir, "runtime.sqlite"));
  try {
    const botId = randomUUID();
    const createdAt = "2026-12-25T08:00:00.000+08:00";
    // 模拟 09:03:00+08:00 重启，恰好错过 3 分钟前的 09:00 整点 Cron（在 15m 窗口内）
    const bootTimeMs = Date.parse("2026-12-25T09:03:00.000+08:00");

    const seedMissedCron = () => {
      db.upsertScheduleRaw({
        id: "sched_cron_misfire_3m",
        connectionId: botId,
        updatedAt: createdAt,
        json: JSON.stringify({
          id: "sched_cron_misfire_3m",
          connectionId: botId,
          chatId: "group:cid_group_demo",
          name: "九点整点播报",
          kind: "reminder_text",
          trigger: { type: "cron", expr: "0 9 * * *", timezone: "Asia/Shanghai" },
          payload: "早间播报内容",
          enabled: true,
          managed: false,
          createdAt,
          updatedAt: createdAt,
          lastRunAt: null,
          lastStatus: null,
          lastError: null,
          lastOutputPreview: null,
          nextRunAt: null,
        }),
      });
    };
    seedMissedCron();

    const runs: Array<{ id: string; triggerSource: string; slotKey: string | null }> = [];
    const scheduler1 = new Scheduler({
      db,
      now: () => bootTimeMs,
      catchUpDelayMs: 20,
      execute: async (entry, meta) => {
        runs.push({ id: entry.id, triggerSource: meta.triggerSource, slotKey: meta.slotKey });
        return { status: "ok", delivered: true, detail: "补发成功" };
      },
    });
    await scheduler1.load();
    await waitUntilCondition(() => runs.length === 1, "首次 Misfire 补发完成", 1_500);
    await scheduler1.stop();

    assert.equal(runs.length, 1);
    assert.equal(runs[0]!.id, "sched_cron_misfire_3m");
    assert.equal(runs[0]!.triggerSource, "catchup");
    assert.equal(runs[0]!.slotKey, "sched_cron_misfire_3m:2026-12-25T01:00");

    // 模拟 1 分钟后再次重入（即便手工把 schedules 表 lastRunAt 复原为 null，SQLite schedule_runs.slot_key 唯一索引也必须拦截重放）
    seedMissedCron();
    const scheduler2 = new Scheduler({
      db,
      now: () => bootTimeMs + 60_000,
      catchUpDelayMs: 20,
      execute: async (entry, meta) => {
        runs.push({ id: entry.id, triggerSource: meta.triggerSource, slotKey: meta.slotKey });
        return { status: "ok", delivered: true };
      },
    });
    await scheduler2.load();
    await new Promise((r) => setTimeout(r, 120));
    await scheduler2.stop();

    assert.equal(runs.length, 1, "同 slot_key 再次触发必须被 SQLite 唯一索引幂等拦截，总执行次数严格保持 1 次");
  } finally {
    db.checkpointAndClose();
    await rm(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 8. 隐私红线：开放私聊团队机器人绝不将主人告警/死信发给任意外部 DM
// ---------------------------------------------------------------------------
test("E2E 8：无归属开放私聊机器人（directMessages=everyone 且空 operators）绝不接收主人告警与死信转发", async () => {
  const customCaptured: Array<{ token: string | null; toUserId: string | null; endpoint: string }> = [];
  await withIsolatedRuntime(
    {
      fetchImpl: async (urlStr, init) => {
        const parsed = new URL(urlStr);
        if (parsed.pathname === "/gettoken") {
          const appKey = parsed.searchParams.get("appkey") ?? "demo";
          return Response.json({
            code: 200,
            obj: { access_token: `tok_${appKey}`, expired_time: 7200 },
          });
        }
        const params = new URLSearchParams(typeof init?.body === "string" ? init.body : "");
        const token = parsed.searchParams.get("access_token");
        customCaptured.push({
          token,
          toUserId: params.get("to_user_id"),
          endpoint: parsed.pathname,
        });
        if (token === "tok_appkey_demo_fail") {
          return Response.json({ code: 50001, msg: "用户不存在" });
        }
        return Response.json({ code: 200, obj: { yachMid: `999900001` } });
      },
    },
    async ({ spaceDir, createManager }) => {
      const manager = createManager();
      manager.start();
      await manager.readyPromise;

      const opsBotCfg = emptyBotConfig();
      opsBotCfg.toolPolicy.profile = "ops_triage_readonly";
      const { id: botFailId } = await manager.connect({
        channel: "yach",
        name: "故障群机器人",
        fields: { appKey: "appkey_demo_fail", appSecret: "appsecret_demo_fail", baseUrl: DEMO_YACH_BASE },
        target: { kind: "space", path: spaceDir, profile: { provider: "omp/demo", systemPrompt: "" } },
        policy: emptyPolicy(),
        bot: opsBotCfg,
      });

      // 另一台健康机器人：开放所有人私聊、空 operators、无 ownerChatId，仅存有一条外部访客 DM 记录
      const { id: botPublicId } = await manager.connect({
        channel: "yach",
        name: "公开答疑机器人",
        fields: { appKey: "appkey_demo_public", appSecret: "appsecret_demo_public", baseUrl: DEMO_YACH_BASE },
        target: { kind: "space", path: spaceDir, profile: { provider: "omp/demo", systemPrompt: "" } },
        policy: { ...emptyPolicy(), directMessages: "everyone", operators: [] },
        bot: emptyBotConfig(),
      });

      await Promise.all([waitUntilBotReady(manager, botFailId), waitUntilBotReady(manager, botPublicId)]);

      const pubState = await (
        manager as unknown as {
          getOrLoadState: (id: string) => Promise<{ mutate: (fn: (d: Record<string, unknown>) => void) => Promise<void> }>;
        }
      ).getOrLoadState(botPublicId);
      await pubState.mutate((draft) => {
        const conversations = (draft.conversations ?? {}) as Record<string, unknown>;
        conversations["dm:uid_external_stranger"] = {
          agentId: "agent_stranger",
          updatedAt: Date.now(),
        };
        draft.conversations = conversations;
        draft.ownerChatId = null;
      });

      const { schedule } = await manager.upsertSchedule({
        connectionId: botFailId,
        chatId: "group:cid_group_demo",
        name: "敏感汇报任务",
        kind: "reminder_text",
        trigger: { type: "cron", expr: "0 9 * * *", timezone: "Asia/Shanghai" },
        payload: "机密巡检正文：切勿泄露给外部人员。",
        enabled: true,
      });

      const runRes = await manager.runScheduleNow(schedule.id);
      assert.equal(runRes.status, "error");

      // 硬断言：外部访客绝不能收到告警私聊，告警应进入 pendingNotify=true 等待主人私聊通道恢复
      const leakedToStranger = customCaptured.filter(
        (c) => c.token === "tok_appkey_demo_public" && c.toUserId === "uid_external_stranger",
      );
      assert.equal(leakedToStranger.length, 0, "严禁向开放私聊机器人的外部最近 DM 泄露主人告警");

      const dlq = manager.listOutbox({ status: "dead_letter" }).items;
      assert.equal(dlq.length, 1);
      const fwdRes = await manager.forwardOutboxToOwner(dlq[0]!.id);
      assert.equal(fwdRes.ok, false, "无明确主人归属通道时，转发死信必须拒绝而非发给外部访客");
      const leakedAfterFwd = customCaptured.filter((c) => c.token === "tok_appkey_demo_public");
      assert.equal(leakedAfterFwd.length, 0, "死信转发拒绝后不得向外部访客发出任何消息");

      const openAlerts = manager.listAlerts({ state: "open" }).alerts;
      assert.ok(openAlerts.some((a) => a.deadLetterId === dlq[0]!.id && a.pendingNotify === true));
    },
  );
});

// ---------------------------------------------------------------------------
// 9. 真实 Manager + Router 工具/Prompt SSOT 对齐 & 合成会话键不泄漏
// ---------------------------------------------------------------------------
test("E2E 9：真实 Manager + Router 工具与提示词 SSOT 严格一致、SOUL.md 反映策略且合成会话键不泄漏为 defaultChatId", async () => {
  await withIsolatedRuntime({ callbackEnabled: false }, async ({ home, createManager }) => {
    const manager = createManager();
    const botSpace = join(home, "ops-bot-space");
    await mkdir(botSpace, { recursive: true });
    let capturedSystemPrompt = "";
    manager.provideHostApi(
      makeFakePaseoApi({
        spaceDir: botSpace,
        onAgentCreate: (payload) => {
          capturedSystemPrompt = payload.systemPrompt ?? "";
        },
        onAgentTurn: async () => "OK",
      }),
    );
    manager.start();
    await manager.readyPromise;

    // 通过真实 connect() 创建 ops_triage_readonly 机器人，校验 SOUL.md 不含已禁用的 A2A 工具文案
    const created = await manager.connect({
      channel: "internal",
      name: "只读排查机器人",
      target: { kind: "space", path: botSpace, profile: { provider: "omp/demo", systemPrompt: "" } },
      bot: {
        ...emptyBotConfig(),
        spacePath: botSpace,
        toolPolicy: { ...emptyBotConfig().toolPolicy, profile: "ops_triage_readonly" },
      },
    });

    const soulMd = await readFile(join(botSpace, "SOUL.md"), "utf8");
    assert.ok(!soulMd.includes("im_bot_ask"), "ops_triage_readonly 机器人的 SOUL.md 不应写入被禁用的 im_bot_ask");

    // 真实 Router.prepare 生成系统提示词（callbackServer 未启用 -> hasMediaPublisher = false）
    const conn = manager.registry.get(created.id)!;
    const state = await (manager as unknown as { getOrLoadState: (id: string) => Promise<unknown> }).getOrLoadState(
      conn.id,
    );
    const router = (manager as unknown as { getRouter: (c: Connection) => { prepare: (...a: unknown[]) => Promise<unknown> } }).getRouter(
      conn,
    );
    await router.prepare(conn, state, "webhook:wh_demo:fp1", "SSOT 校验会话", {
      background: true,
      persistConversation: false,
    });

    // 真实 Manager.buildToolsForSessionOpen 注入工具
    const injectedTools =
      manager.buildToolsForSessionOpen({
        agentId: "agent_ssot_demo",
        cwd: botSpace,
        labels: {
          [CONNECTION_LABEL]: conn.id,
          [SPACE_LABEL]: botSpace,
          [CONVERSATION_LABEL]: "webhook:wh_demo:fp1",
        },
        tools: [],
      }) ?? [];
    const injectedNames = new Set(injectedTools.map((t) => t.name));

    // 硬断言 1：callbackServer 未启用 & internal 通道下，提示词与注入工具都不含 media/card/studio/a2a 工具
    for (const forbidden of ["im_image_publish", "im_archive_publish", "im_image_studio_open", "im_card_send", "im_bot_ask"]) {
      assert.equal(injectedNames.has(forbidden), false, `未满足依赖或策略禁用时不得注入 ${forbidden}`);
      assert.equal(
        capturedSystemPrompt.includes(forbidden),
        false,
        `系统提示词不得宣称未注入的工具 ${forbidden}`,
      );
    }

    // 硬断言 2：合成 conversationKey (`webhook:...`) 绝不能泄漏为 defaultChatId：
    // 在 ops_triage_readonly 模式下，因 defaultChatId 被拦截为 null，无显式合法会话时创建任务应被安全拒绝，绝不写入 webhook:wh_demo:fp1
    const schedCreateTool = injectedTools.find((t) => t.name === "im_schedule_create");
    assert.ok(schedCreateTool, "ops_triage_readonly 应注入 im_schedule_create");
    const opsToolRes = (await schedCreateTool.execute(
      {
        name: "合成会话防泄漏检查",
        kind: "reminder_text",
        cron: "0 9 * * *",
        payload: "测试内容",
      },
      { agentId: "agent_ssot_demo" } as never,
    )) as { isError?: boolean; text?: string };
    assert.equal(opsToolRes.isError, true, "ops_triage_readonly 在合成会话无真实目标时应拒绝创建定时任务");
    assert.equal(
      manager.listSchedules(conn.id).schedules.some((s) => s.chatId?.includes("webhook:")),
      false,
      "任何定时任务都绝不可写入 webhook: 合成前缀作为 chatId",
    );

    // 额外验证 standard 档位下传入合成会话键同样不会泄漏为 chatId（应落为 null）
    const stdCreated = await manager.connect({
      channel: "internal",
      name: "标准验证机器人",
      target: { kind: "space", path: botSpace, profile: { provider: "omp/demo", systemPrompt: "" } },
      bot: { ...emptyBotConfig(), spacePath: botSpace },
    });
    const stdTools =
      manager.buildToolsForSessionOpen({
        agentId: "agent_ssot_std",
        cwd: botSpace,
        labels: {
          [CONNECTION_LABEL]: stdCreated.id,
          [SPACE_LABEL]: botSpace,
          [CONVERSATION_LABEL]: "webhook:wh_demo:fp1",
        },
        tools: [],
      }) ?? [];
    const stdSchedTool = stdTools.find((t) => t.name === "im_schedule_create");
    assert.ok(stdSchedTool, "standard 机器人应注入 im_schedule_create");
    const stdToolRes = (await stdSchedTool.execute(
      {
        name: "标准合成会话防泄漏检查",
        kind: "reminder_text",
        cron: "0 9 * * *",
        payload: "测试内容",
      },
      { agentId: "agent_ssot_std" } as never,
    )) as { isError?: boolean };
    assert.ok(!stdToolRes.isError, "standard 机器人应成功创建无默认目标的定时任务");
    const createdSched = manager
      .listSchedules(stdCreated.id)
      .schedules.find((s) => s.name === "标准合成会话防泄漏检查");
    assert.ok(createdSched, "应能查到新创建的定时任务");
    assert.equal(
      createdSched.chatId,
      null,
      `合成会话键 webhook:wh_demo:fp1 绝不可泄漏为 chatId，实际=${String(createdSched.chatId)}`,
    );
  });
});
