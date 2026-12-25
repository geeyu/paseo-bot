import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PaseoApi } from "@getpaseo/client";
import { Bridge, DeferredTimeoutError, type BridgeDeps } from "../server/bridge.ts";
import { CallbackServer, type CardActionSpec } from "../server/callback-server.ts";
import { Router } from "../server/routing.ts";
import { AgentQueue } from "../server/queue.ts";
import { StateStore } from "../server/state-store.ts";
import { DeferredRegistry } from "../server/deferred.ts";
import { emptyPolicy, connectionSchema, type Connection, type Policy, type Target } from "../shared/config.ts";
import { imSettings } from "../shared/settings.ts";
import type { ChannelAdapter } from "../server/channels/types.ts";
import type { NormalizedMessage, OutboundText, SendResult } from "../shared/model.ts";

const CONNECTION_ID = "00000000-0000-4000-8000-000000000001";
const AGENT_ID = "agent-1";

interface TestHarness {
  bridge: Bridge;
  queue: AgentQueue;
  state: StateStore;
  deferred: DeferredRegistry;
  sent: (OutboundText & { messageId?: string })[];
  edits: { messageId: string; chatId: string; text: string }[];
  agentCalls: { send: { text: string; options?: unknown }[]; respond: unknown[] };
  deps: BridgeDeps;
  waitResults: unknown[];
  logs: string[];
}

function makeAdapter(
  sent: (OutboundText & { messageId?: string })[],
  noReceipt = false,
  edits?: { messageId: string; chatId: string; text: string }[],
  failEdit = false,
): ChannelAdapter {
  const adapter: ChannelAdapter = {
    channel: "feishu",
    capabilities: {
      progress: "none",
      markdown: "plain",
      uploadImage: false,
      uploadFile: false,
      reactions: false,
      typing: false,
      maxChunkChars: 4000,
      threads: false,
    },
    async sendText(outbound: OutboundText): Promise<SendResult> {
      if (noReceipt) {
        // sendText 无平台回执 id 的渠道。
        sent.push({ ...outbound });
        return {};
      }
      const messageId = `out-${sent.length + 1}`;
      sent.push({ ...outbound, messageId });
      return { messageId };
    },
    async stop() {},
    async start() {},
  };
  if (edits) {
    adapter.editMessage = async (messageId: string, chatId: string, text: string): Promise<void> => {
      if (failEdit) throw new Error("edit 失败（测试注入）");
      edits.push({ messageId, chatId, text });
    };
  }
  return adapter;
}

function makeApi(agentCalls: { send: { text: string; options?: unknown }[]; respond: unknown[] }, timelineEntries: unknown[] = []) {
  let refetchCount = 0;
  const handle = {
    id: AGENT_ID,
    async refresh() {
      return {
        agent: {
          id: AGENT_ID,
          status: "idle",
          archivedAt: null,
          activeTurn: false,
          workspaceId: "ws-1",
          cwd: "/tmp",
          pendingPermissions: pendingPermission(),
        },
      };
    },
    async send(text: string, options?: unknown) {
      agentCalls.send.push({ text, options });
    },
    waitForFinish: async () => nextWaitResult(),
    async respondToPermission(args: unknown) {
      agentCalls.respond.push(args);
    },
    timeline: {
      refetch: async () => {
        refetchCount += 1;
        const entries =
          timelineEntries.length === 0
            ? []
            : timelineEntries.map((entry, index) => {
                const base = entry as { seqEnd?: number; item?: unknown };
                return index === 0 ? { ...base, seqEnd: 5 + refetchCount } : entry;
              });
        return { epoch: "e1", entries, error: null };
      },
    },
  };
  const api = {
    agents: { ref: (_id: string) => handle },
  } as unknown as PaseoApi;
  return api;
}

let pendingPermission: () => unknown = () => null;
let nextWaitResult: () => unknown = () => ({
  status: "idle",
  final: null,
  error: null,
  lastMessage: "模型回答",
});

function connection(target: Target | null): Connection {
  return connectionSchema.parse({
    id: CONNECTION_ID,
    channel: "feishu",
    name: "测试",
    enabled: true,
    target,
    policy: emptyPolicy(),
    bindings: {},
    revision: 0,
    appId: "cli_test_bridge",
  }) as Connection;
}

async function harness(options: {
  target?: Target | null;
  policyOperators?: string[];
  policyOverrides?: Partial<Policy>;
  timelineEntries?: unknown[];
  noReceipt?: boolean;
  editable?: boolean;
  failEdit?: boolean;
}): Promise<TestHarness> {
  const root = await mkdtemp(join(tmpdir(), "paseo-im-bridge-"));
  const sent: (OutboundText & { messageId?: string })[] = [];
  const edits: { messageId: string; chatId: string; text: string }[] = [];
  const agentCalls = { send: [] as { text: string; options?: unknown }[], respond: [] as unknown[] };
  const logs: string[] = [];
  const state = new StateStore(CONNECTION_ID, root);
  await state.load();
  const queue = new AgentQueue();
  const deferred = new DeferredRegistry({ sweep: async () => false, intervalMs: 60_000 });
  const config = connection(options.target === undefined ? { kind: "agent", agentId: AGENT_ID, sharedHistory: false } : options.target);
  if (options.policyOperators || options.policyOverrides) {
    config.policy = {
      ...config.policy,
      ...(options.policyOperators ? { operators: options.policyOperators } : {}),
      ...(options.policyOverrides ?? {}),
    };
  }
  const deps: BridgeDeps = {
    connectionId: CONNECTION_ID,
    config: () => config,
    adapter: () => makeAdapter(sent, options.noReceipt === true, options.editable === true ? edits : undefined, options.failEdit === true),
    state,
    queue,
    daemon: () => Promise.resolve(makeApi(agentCalls, options.timelineEntries ?? [])),
    settings: async () => imSettings.schema.parse({}),
    deferred: { track: (id) => deferred.track(id), resolve: (id) => deferred.resolve(id) },
    signal: new AbortController().signal,
    log: (level, message) => logs.push(`${level}: ${message}`),
  };
  const bridge = new Bridge(deps, new Router(deps.daemon));
  return { bridge, queue, state, deferred, sent, edits, agentCalls, deps, waitResults: [], logs };
}

function dmMessage(overrides: Partial<NormalizedMessage> = {}): NormalizedMessage {
  return {
    channel: "feishu",
    connectionId: CONNECTION_ID,
    kind: "dm",
    chatId: "100",
    senderId: "user-1",
    messageId: "m1",
    timestamp: Date.now(),
    text: "帮我看看构建日志",
    trigger: { mention: false, replyToBot: false, command: false },
    ...overrides,
  };
}

test("私聊消息全链路：派发→等待→分段回复", async () => {
  const h = await harness({});
  await h.bridge.handle(dmMessage());
  await h.queue.idle();
  assert.equal(h.agentCalls.send.length, 1);
  assert.ok(h.agentCalls.send[0]!.text.includes("帮我看看构建日志"));
  assert.ok(
    h.sent.some((out) => out.text === "模型回答"),
    `sent=${JSON.stringify(h.sent.map((out) => out.text))} logs=${JSON.stringify(h.logs)} job=${JSON.stringify(h.state.job("m1"))}`,
  );
  const job = h.state.job("m1");
  assert.equal(job?.delivery, "done");
  assert.equal(job?.agentId, AGENT_ID);
  h.deferred.stop();
});

test("同 messageId 幂等去重", async () => {
  const h = await harness({});
  await h.bridge.handle(dmMessage());
  await h.queue.idle();
  await h.bridge.handle(dmMessage());
  await h.queue.idle();
  assert.equal(h.agentCalls.send.length, 1);
  h.deferred.stop();
});

test("未授权私聊不派发", async () => {
  const h = await harness({
    policyOperators: ["someone-else"],
    policyOverrides: { directMessages: "operators" },
  });
  await h.bridge.handle(dmMessage());
  await h.queue.idle();
  assert.equal(h.agentCalls.send.length, 0);
  assert.ok(h.sent.length === 0);
  h.deferred.stop();
});

test("未配置去向提示可读错误", async () => {
  const h = await harness({ target: null });
  await h.bridge.handle(dmMessage());
  await h.queue.idle();
  assert.ok(
    h.sent.some((out) => out.text.includes("尚未配置消息去向")),
    `sent=${JSON.stringify(h.sent.map((out) => out.text))} logs=${JSON.stringify(h.logs)}`,
  );
  const job = h.state.job("m1");
  assert.ok(job?.failure);
  h.deferred.stop();
});

test(
  "异步提问：通知→回复→代答",
  { timeout: 20_000 },
  async () => {
  const questionRequest = {
    id: "req-1",
    kind: "question",
    name: "request_user_input_async",
    input: { questions: [{ header: "选择", question: "用哪个方案？", options: [{ label: "方案 A" }, { label: "方案 B" }] }] },
  };
  let calls = 0;
  pendingPermission = () => [questionRequest];
  nextWaitResult = () => {
    calls += 1;
    if (calls === 1) {
      return { status: "permission", final: { pendingPermissions: [questionRequest], status: "running" }, error: null, lastMessage: null };
    }
    if (calls === 2) {
      return { status: "permission", final: { pendingPermissions: [questionRequest], status: "running" }, error: null, lastMessage: null };
    }
    return { status: "idle", final: null, error: null, lastMessage: "已按方案 A 继续" };
  };
  // The question reply path reads the timeline for the follow-up turn boundary.
  const timelineEntries = [{ seqEnd: 5, item: { type: "user_message", messageId: "later" } }];
  const h = await harness({ timelineEntries });
  await h.bridge.handle(dmMessage());
  await new Promise<void>((resolve) => {
    queueMicrotask(() => resolve());
  });
  // waitForTask polls at 1s between async-question rounds; two rounds run.
  const pending = h.queue.idle();
  await pending;
  const questionMessage = h.sent.find((out) => out.text.includes("需要澄清"));
  assert.ok(questionMessage, "应向 IM 通知问题");
  assert.equal(questionMessage?.messageId, "out-1");

  await h.bridge.handle(
    dmMessage({
      messageId: "reply-1",
      text: "1",
      replyTo: { id: "out-1" },
    }),
  );
  await h.queue.idle();
  const respond = h.agentCalls.respond[0] as { requestId?: string; response?: { updatedInput?: { answers?: Record<string, string> } } } | undefined;
  assert.ok(
    respond,
    `respond=${JSON.stringify(h.agentCalls.respond)} sent=${JSON.stringify(h.sent.map((out) => ({ text: out.text, id: out.messageId })))} jobs=${JSON.stringify(Object.values(h.state.get().jobs))} logs=${JSON.stringify(h.logs)}`,
  );
  assert.equal(respond?.requestId, "req-1");
  assert.deepEqual(respond?.response?.updatedInput?.answers, { 选择: "方案 A" });
  const followUp = h.sent.find((out) => out.text.includes("已按方案 A 继续"));
  assert.ok(followUp, "应把后续回合的最终回答送达 IM");
  const sourceJob = h.state.job("m1");
  assert.equal(sourceJob?.delivery, "done");
  pendingPermission = () => null;
  nextWaitResult = () => ({ status: "idle", final: null, error: null, lastMessage: "模型回答" });
  h.deferred.stop();
  },
);

test("等待超时进入补发登记", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  nextWaitResult = () => Promise.withResolvers<unknown>().promise;
  const h = await harness({});
  await h.bridge.handle(dmMessage());
  // Flush microtasks so the delivery (and its timeout timer) has started.
  await new Promise<void>((resolve) => {
    setImmediate(() => resolve());
  });
  t.mock.timers.tick(31 * 60_000);
  await h.queue.idle();
  const job = h.state.job("m1");
  assert.ok(job?.deadlineAt, "应登记补发时限");
  assert.equal(h.deferred.count(), 1);
  assert.ok(h.sent.some((out) => out.text.includes("等待模型回复超时")));
  nextWaitResult = () => ({ status: "idle", final: null, error: null, lastMessage: "模型回答" });
  h.deferred.stop();
});

test("DeferredTimeoutError 可识别", () => {
  const error = new DeferredTimeoutError();
  assert.ok(error instanceof DeferredTimeoutError);
});

test(
  "异步提问兜底：无回执 id 渠道回复引用按唯一未答问题代答",
  { timeout: 20_000 },
  async () => {
    const questionRequest = {
      id: "req-1",
      kind: "question",
      name: "request_user_input_async",
      input: { questions: [{ header: "选择", question: "用哪个方案？", options: [{ label: "方案 A" }, { label: "方案 B" }] }] },
    };
    let calls = 0;
    pendingPermission = () => [questionRequest];
    nextWaitResult = () => {
      calls += 1;
      if (calls <= 2) {
        return { status: "permission", final: { pendingPermissions: [questionRequest], status: "running" }, error: null, lastMessage: null };
      }
      return { status: "idle", final: null, error: null, lastMessage: "已按方案 A 继续" };
    };
    const timelineEntries = [{ seqEnd: 5, item: { type: "user_message", messageId: "later" } }];
    // noReceipt：sendText 不返回平台 id → question.messageId 为 null。
    const h = await harness({ timelineEntries, noReceipt: true });
    await h.bridge.handle(dmMessage());
    await h.queue.idle();
    const questionMessage = h.sent.find((out) => out.text.includes("需要澄清"));
    assert.ok(questionMessage, "应向 IM 通知问题");
    assert.equal(questionMessage?.messageId, undefined, "该渠道无平台回执 id");

    // 用户引用回复卡片：平台侧引用 id 不在 jobs 表内 → 直接匹配未命中 → 兜底。
    await h.bridge.handle(
      dmMessage({
        messageId: "reply-nr-1",
        text: "1",
        replyTo: { id: "platform-quote-id-not-in-jobs" },
      }),
    );
    await h.queue.idle();
    const respond = h.agentCalls.respond[0] as { requestId?: string; response?: { updatedInput?: { answers?: Record<string, string> } } } | undefined;
    assert.ok(respond, `兜底应代答唯一未答问题 respond=${JSON.stringify(h.agentCalls.respond)} jobs=${JSON.stringify(Object.values(h.state.get().jobs))}`);
    assert.equal(respond?.requestId, "req-1");
    assert.deepEqual(respond?.response?.updatedInput?.answers, { 选择: "方案 A" });
    pendingPermission = () => null;
    nextWaitResult = () => ({ status: "idle", final: null, error: null, lastMessage: "模型回答" });
    h.deferred.stop();
  },
);

test("异步提问兜底：多于一个未答问题时不猜，按新任务处理", async () => {
  const h = await harness({});
  // 直接放置两个未答问题 job，破坏“同连接唯一未答问题”前置条件。
  h.state.ensureJob("q-job-1", {
    messageId: "q-job-1",
    conversationKey: "dm:100",
    chatId: "100",
    senderId: "user-1",
    createdAt: Date.now() - 1_000,
    agentId: AGENT_ID,
    question: {
      requestId: "req-q1",
      fields: [{ header: "选择", text: "用哪个方案？", options: ["方案 A", "方案 B"] }],
      messageId: null,
      notified: true,
      status: "pending",
    },
  });
  h.state.ensureJob("q-job-2", {
    messageId: "q-job-2",
    conversationKey: "dm:100",
    chatId: "100",
    senderId: "user-1",
    createdAt: Date.now(),
    agentId: AGENT_ID,
    question: {
      requestId: "req-q2",
      fields: [{ header: "选择", text: "用哪个方案？", options: ["方案 A", "方案 B"] }],
      messageId: null,
      notified: true,
      status: "pending",
    },
  });

  await h.bridge.handle(
    dmMessage({
      messageId: "reply-multi-1",
      text: "1",
      replyTo: { id: "platform-quote-id-not-in-jobs" },
    }),
  );
  await h.queue.idle();
  assert.equal(h.agentCalls.respond.length, 0, "多个未答问题不得兜底");
  const job = h.state.job("reply-multi-1");
  assert.ok(job);
  assert.equal(job.questionReply, null, "未命中兜底，按新任务建 job");
  h.deferred.stop();
});

test("跨渠道群聊 HITL Fail-Closed：飞书 oc_xxx 群聊空 operators 时文本审批与卡片回调一律拒绝放行", async () => {
  const root = await mkdtemp(join(tmpdir(), "paseo-im-bridge-failclosed-"));
  const sent: (OutboundText & { messageId?: string })[] = [];
  const respondCalls: unknown[] = [];
  const registeredSpecs: CardActionSpec[] = [];
  const state = new StateStore(CONNECTION_ID, root);
  await state.load();
  const queue = new AgentQueue();
  const deferred = new DeferredRegistry({ sweep: async () => false, intervalMs: 60_000 });

  const config = connection({ kind: "agent", agentId: AGENT_ID, sharedHistory: true });
  config.policy = {
    ...config.policy,
    groupAdmission: "everyone",
    groupUsers: "everyone",
    operators: [],
    invocation: "mentions",
  };

  let bridgeRef: Bridge | null = null;
  const cbServer = new CallbackServer({
    config: {
      enabled: true,
      host: "127.0.0.1",
      port: 0,
      publicBaseUrl: "https://callback.example.com/p/paseo-bot",
      secret: "fail-closed-group-secret-0123456789",
    },
    onAction: async (spec, ctx) => {
      if (spec.kind === "permission_decision") {
        await bridgeRef?.handleCardPermissionDecision(spec, ctx);
      }
    },
  });
  await cbServer.start();

  const permReq = {
    id: "perm-feishu-empty-op",
    kind: "tool",
    name: "bash",
    title: "执行高危命令",
    input: { command: "rm -rf /tmp/demo" },
  };
  let waitCalls = 0;
  const fakeApi = {
    agents: {
      ref: () => ({
        id: AGENT_ID,
        async refresh() {
          return {
            agent: {
              id: AGENT_ID,
              status: "idle",
              archivedAt: null,
              activeTurn: false,
              workspaceId: "ws-1",
              cwd: "/tmp",
              pendingPermissions: null,
            },
          };
        },
        async send() {},
        async respondToPermission(payload: unknown) {
          respondCalls.push(payload);
        },
        async waitForFinish() {
          waitCalls += 1;
          if (waitCalls === 1) {
            return {
              status: "permission",
              final: { pendingPermissions: [permReq], status: "running" },
              error: null,
              lastMessage: null,
            };
          }
          // Stop waiting after permission card is dispatched so the test can exercise approvals cleanly.
          return { status: "idle", final: null, error: null, lastMessage: "已结束" };
        },
        timeline: { refetch: async () => ({ epoch: "e1", entries: [], error: null }) },
      }),
    },
  } as unknown as PaseoApi;

  const adapter: ChannelAdapter = {
    channel: "feishu",
    capabilities: {
      progress: "none",
      markdown: "native",
      uploadImage: false,
      uploadFile: false,
      reactions: false,
      typing: false,
      maxChunkChars: 4000,
      threads: false,
      interactiveCards: true,
    },
    async sendText(outbound: OutboundText): Promise<SendResult> {
      const messageId = `fs-out-${sent.length + 1}`;
      sent.push({ ...outbound, messageId });
      return { messageId };
    },
    async start() {},
    async stop() {},
  };

  const bridge = new Bridge(
    {
      connectionId: CONNECTION_ID,
      config: () => config,
      adapter: () => adapter,
      state,
      queue,
      daemon: () => Promise.resolve(fakeApi),
      settings: async () => imSettings.schema.parse({}),
      deferred: { track: (id) => deferred.track(id), resolve: (id) => deferred.resolve(id) },
      signal: new AbortController().signal,
      log: () => {},
      cardActions: {
        get active() {
          return cbServer.active;
        },
        createGroupId: () => cbServer.createGroupId(),
        registerAction: (groupId, spec) => {
          registeredSpecs.push(spec);
          return cbServer.registerAction(groupId, spec);
        },
        attachMessageId: (groupId, msgId) => cbServer.attachMessageId(groupId, msgId),
      },
    },
    new Router(() => Promise.resolve(fakeApi)),
  );
  bridgeRef = bridge;

  try {
    // 1. 飞书群聊（chatId 为裸 oc_xxx，不带 group: 前缀）触发高危审批
    await bridge.handle({
      channel: "feishu",
      connectionId: CONNECTION_ID,
      kind: "group",
      chatId: "oc_feishu_grp_001",
      senderId: "ou_member_1",
      messageId: "m-fc-1",
      timestamp: Date.now(),
      text: "帮我清理目录",
      trigger: { mention: true, replyToBot: false, command: false },
    });
    await queue.idle();

    // 校验卡片注册参数：必须为 isGroup=true 且 allowedActorIds=[]（绝不能是 undefined）
    const allowSpec = registeredSpecs.find(
      (s): s is Extract<CardActionSpec, { kind: "permission_decision" }> =>
        s.kind === "permission_decision" && s.decision === "allow",
    );
    assert.ok(allowSpec);
    assert.equal(allowSpec.isGroup, true);
    assert.deepEqual(allowSpec.allowedActorIds, []);
    assert.equal(allowSpec.expectedUserId, undefined);

    const approvalCard = sent.find((m) => m.card?.actions?.length);
    assert.ok(approvalCard);
    assert.ok(approvalCard.text.includes("当前群聊未配置管理员（operators）"));
    assert.ok(approvalCard.card?.footer?.includes("未配置管理员"));

    const pendingCode = Object.keys(state.get().pendingPermissions)[0];
    assert.ok(pendingCode, "应写入 pendingPermissions");

    // 2. 群成员尝试文本放行 -> 严格 Fail-Closed 拒绝放行并明确回复原因
    await bridge.handle({
      channel: "feishu",
      connectionId: CONNECTION_ID,
      kind: "group",
      chatId: "oc_feishu_grp_001",
      senderId: "ou_member_1",
      messageId: "m-fc-text-allow",
      timestamp: Date.now(),
      text: `允许 #${pendingCode}`,
      trigger: { mention: true, replyToBot: false, command: false },
    });
    assert.equal(respondCalls.length, 0);
    assert.ok(
      sent.some((m) =>
        m.text.includes("当前群聊未配置管理员（operators），安全策略已禁止放行高危操作审批；请先在机器人策略中添加管理员 ID。"),
      ),
    );

    // 3. 群成员点击卡片按钮回调 -> CallbackServer 返回 403 且不消费按钮组
    const allowExtra = approvalCard.card!.actions!.find((a) => a.id === "approve_perm")!.extra;
    const cbResp = await fetch(`http://127.0.0.1:${cbServer.boundPort!}/yach/action`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ current_user_id: "ou_member_1", extra: allowExtra }),
    });
    assert.equal(cbResp.status, 403);
    assert.equal(respondCalls.length, 0);

    // 4. 直接调用 Bridge.handleCardPermissionDecision 同样严格 Fail-Closed 拒绝放行
    const sentBeforeDirect = sent.length;
    await bridge.handleCardPermissionDecision(allowSpec, {
      actionId: "a1",
      groupId: "g1",
      messageId: "m1",
      actorUserId: "ou_member_1",
      actorUserName: "普通群成员",
      sessionId: "oc_feishu_grp_001",
      sessionType: "2",
      element: {},
    });
    assert.equal(respondCalls.length, 0);
    assert.ok(
      sent
        .slice(sentBeforeDirect)
        .some((m) =>
          m.text.includes("当前群聊未配置管理员（operators），安全策略已禁止放行高危操作审批；请先在机器人策略中添加管理员 ID。"),
        ),
    );
  } finally {
    deferred.stop();
    await cbServer.stop();
  }
});

test("跨渠道群聊 HITL：非 group: 前缀群聊（飞书 oc_xxx）正确触发 operators 管理员校验", async () => {
  const h = await harness({
    policyOperators: ["ou_admin_1"],
    policyOverrides: {
      groupAdmission: "everyone",
      groupUsers: "everyone",
      invocation: "mentions",
    },
  });

  await h.state.mutate((draft) => {
    draft.pendingPermissions.CAFE01 = {
      code: "CAFE01",
      requestId: "req-feishu-grp-2",
      agentId: AGENT_ID,
      chatId: "oc_feishu_grp_002",
      conversationKey: "group:oc_feishu_grp_002",
      operationLabel: "bash: deploy",
      riskLevel: "high",
      createdAt: Date.now(),
      expiresAt: Date.now() + 300_000,
    };
  });

  const legacySpecWithoutIsGroup: Extract<CardActionSpec, { kind: "permission_decision" }> = {
    kind: "permission_decision",
    connectionId: CONNECTION_ID,
    chatId: "oc_feishu_grp_002", // 无 group: 前缀，依赖 pending.conversationKey 识别群聊
    agentId: AGENT_ID,
    requestId: "req-feishu-grp-2",
    decision: "allow",
    operationLabel: "bash: deploy",
    cardTitle: "高危操作审批",
    cardBody: "deploy",
  };

  // 1. 普通群成员点卡片（即使 spec 无 group: 前缀且未设 isGroup）-> 被拦！
  await h.bridge.handleCardPermissionDecision(legacySpecWithoutIsGroup, {
    actionId: "a-non-admin",
    groupId: "g-2",
    messageId: "m-2",
    actorUserId: "ou_member_9",
    actorUserName: "普通成员",
    sessionId: "oc_feishu_grp_002",
    sessionType: "2",
    element: {},
  });
  assert.equal(h.agentCalls.respond.length, 0, "飞书 oc_xxx 群聊非管理员点击卡片必须被拦截");

  // 2. 普通群成员发文本审批 -> 被拦！
  await h.bridge.handle({
    channel: "feishu",
    connectionId: CONNECTION_ID,
    kind: "group",
    chatId: "oc_feishu_grp_002",
    senderId: "ou_member_9",
    messageId: "m-non-admin-txt",
    timestamp: Date.now(),
    text: "允许 #CAFE01",
    trigger: { mention: true, replyToBot: false, command: false },
  });
  assert.equal(h.agentCalls.respond.length, 0);
  assert.ok(h.sent.some((m) => m.text.includes("无权审批")));

  // 3. 配置的管理员点卡片 -> 放行成功！
  await h.bridge.handleCardPermissionDecision(
    { ...legacySpecWithoutIsGroup, isGroup: true },
    {
      actionId: "a-admin",
      groupId: "g-2",
      messageId: "m-2",
      actorUserId: "ou_admin_1",
      actorUserName: "管理员",
      sessionId: "oc_feishu_grp_002",
      sessionType: "2",
      element: {},
    },
  );
  assert.equal(h.agentCalls.respond.length, 1);
  assert.deepEqual(h.agentCalls.respond[0], {
    requestId: "req-feishu-grp-2",
    response: { behavior: "allow" },
  });
  assert.equal(h.state.get().pendingPermissions.CAFE01, undefined);
  h.deferred.stop();
});

test("私聊 HITL 卡片审批强制遵循 operators 白名单：普通用户点击被 403 拒且不消费按钮组，管理员点击成功放行", async () => {
  const root = await mkdtemp(join(tmpdir(), "paseo-im-bridge-dm-op-"));
  const sent: (OutboundText & { messageId?: string })[] = [];
  const respondCalls: unknown[] = [];
  const registeredSpecs: CardActionSpec[] = [];
  const state = new StateStore(CONNECTION_ID, root);
  await state.load();
  const queue = new AgentQueue();
  const deferred = new DeferredRegistry({ sweep: async () => false, intervalMs: 60_000 });

  const config = connection({ kind: "agent", agentId: AGENT_ID, sharedHistory: false });
  config.policy = {
    ...config.policy,
    directMessages: "everyone",
    operators: ["uid_owner", "uid_owner_2"],
  };

  let bridgeRef: Bridge | null = null;
  const cbServer = new CallbackServer({
    config: {
      enabled: true,
      host: "127.0.0.1",
      port: 0,
      publicBaseUrl: "https://callback.example.com/p/paseo-bot",
      secret: "dm-operator-allowlist-secret-0123456789",
    },
    onAction: async (spec, ctx) => {
      if (spec.kind === "permission_decision") {
        await bridgeRef?.handleCardPermissionDecision(spec, ctx);
      }
    },
  });
  await cbServer.start();

  const permReq = {
    id: "perm-dm-operator-check",
    kind: "tool",
    name: "bash",
    title: "执行敏感操作",
    input: { command: "rm -rf /tmp/sensitive" },
  };
  let waitCalls = 0;
  const fakeApi = {
    agents: {
      ref: () => ({
        id: AGENT_ID,
        async refresh() {
          return {
            agent: {
              id: AGENT_ID,
              status: "idle",
              archivedAt: null,
              activeTurn: false,
              workspaceId: "ws-1",
              cwd: "/tmp",
              pendingPermissions: null,
            },
          };
        },
        async send() {},
        async respondToPermission(payload: unknown) {
          respondCalls.push(payload);
        },
        async waitForFinish() {
          waitCalls += 1;
          if (waitCalls === 1) {
            return {
              status: "permission",
              final: { pendingPermissions: [permReq], status: "running" },
              error: null,
              lastMessage: null,
            };
          }
          return { status: "idle", final: null, error: null, lastMessage: "已结束" };
        },
        timeline: { refetch: async () => ({ epoch: "e1", entries: [], error: null }) },
      }),
    },
  } as unknown as PaseoApi;

  const adapter: ChannelAdapter = {
    channel: "feishu",
    capabilities: {
      progress: "none",
      markdown: "native",
      uploadImage: false,
      uploadFile: false,
      reactions: false,
      typing: false,
      maxChunkChars: 4000,
      threads: false,
      interactiveCards: true,
    },
    async sendText(outbound: OutboundText): Promise<SendResult> {
      const messageId = `dm-out-${sent.length + 1}`;
      sent.push({ ...outbound, messageId });
      return { messageId };
    },
    async start() {},
    async stop() {},
  };

  const bridge = new Bridge(
    {
      connectionId: CONNECTION_ID,
      config: () => config,
      adapter: () => adapter,
      state,
      queue,
      daemon: () => Promise.resolve(fakeApi),
      settings: async () => imSettings.schema.parse({}),
      deferred: { track: (id) => deferred.track(id), resolve: (id) => deferred.resolve(id) },
      signal: new AbortController().signal,
      log: () => {},
      cardActions: {
        get active() {
          return cbServer.active;
        },
        createGroupId: () => cbServer.createGroupId(),
        registerAction: (groupId, spec) => {
          registeredSpecs.push(spec);
          return cbServer.registerAction(groupId, spec);
        },
        attachMessageId: (groupId, msgId) => cbServer.attachMessageId(groupId, msgId),
      },
    },
    new Router(() => Promise.resolve(fakeApi)),
  );
  bridgeRef = bridge;

  try {
    // 普通用户在 directMessages="everyone" 的私聊中触发高危操作审批卡片
    await bridge.handle({
      channel: "feishu",
      connectionId: CONNECTION_ID,
      kind: "dm",
      chatId: "uid_member",
      senderId: "uid_member",
      messageId: "m-dm-op-1",
      timestamp: Date.now(),
      text: "帮我删掉敏感目录",
      trigger: { mention: false, replyToBot: false, command: false },
    });
    await queue.idle();

    const allowSpec = registeredSpecs.find(
      (s): s is Extract<CardActionSpec, { kind: "permission_decision" }> =>
        s.kind === "permission_decision" && s.decision === "allow",
    );
    assert.ok(allowSpec);
    assert.equal(allowSpec.isGroup, false);
    assert.deepEqual(allowSpec.allowedActorIds, ["uid_owner", "uid_owner_2"]);
    assert.equal(allowSpec.expectedUserId, undefined, "配置 operators 时不得设置单个 expectedUserId 绕过或锁死其他管理员");

    const approvalCard = sent.find((m) => m.card?.actions?.length);
    assert.ok(approvalCard);
    const allowExtra = approvalCard.card!.actions!.find((a) => a.id === "approve_perm")!.extra;

    // 1. 普通发起人点击按钮 -> CallbackServer 必须返回 403 且不消费按钮组
    const memberResp = await fetch(`http://127.0.0.1:${cbServer.boundPort!}/yach/action`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ current_user_id: "uid_member", extra: allowExtra }),
    });
    assert.equal(memberResp.status, 403);
    assert.equal(respondCalls.length, 0);

    // 2. 直接调用 Bridge.handleCardPermissionDecision 也必须拦截非管理员（与文本审批口径一致）
    await bridge.handleCardPermissionDecision(allowSpec, {
      actionId: "a-dm-member",
      groupId: "g-dm",
      messageId: "m-dm",
      actorUserId: "uid_member",
      actorUserName: "普通用户",
      sessionId: "uid_member",
      sessionType: "1",
      element: {},
    });
    assert.equal(respondCalls.length, 0);

    // 3. 任意配置的管理员点击同一个按钮（此前未被普通用户消费）-> 返回 200 且成功放行
    const ownerResp = await fetch(`http://127.0.0.1:${cbServer.boundPort!}/yach/action`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ current_user_id: "uid_owner_2", current_user_name: "管理员2", extra: allowExtra }),
    });
    assert.equal(ownerResp.status, 200);
    assert.equal(respondCalls.length, 1);
    assert.deepEqual(respondCalls[0], {
      requestId: "perm-dm-operator-check",
      response: { behavior: "allow" },
    });
  } finally {
    deferred.stop();
    await cbServer.stop();
  }
});
