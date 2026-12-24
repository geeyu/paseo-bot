import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { PaseoApi } from "@getpaseo/client";
import { Bridge, type BridgeDeps } from "../server/bridge.ts";
import { extractMarkdownImages } from "../server/channels/yach/cards.ts";
import type { ChannelAdapter } from "../server/channels/types.ts";
import { DeferredRegistry } from "../server/deferred.ts";
import type { PaseoAgentHandle } from "../server/paseo-types.ts";
import { createProgressSink, type ProgressSink } from "../server/progress.ts";
import { AgentQueue } from "../server/queue.ts";
import { Router } from "../server/routing.ts";
import { StateStore } from "../server/state-store.ts";
import {
  attachTimelineStreamRelay,
  describeToolActivity,
  isInternalToolImageMessage,
  isSilentControlToken,
  sanitizeAssistantOutput,
} from "../server/stream-relay.ts";
import { connectionSchema, emptyPolicy, type Connection } from "../shared/config.ts";
import type { NormalizedMessage, OutboundText, SendResult } from "../shared/model.ts";
import { imSettings } from "../shared/settings.ts";

function makeFakeAgentWithTimeline() {
  let listener: ((event: unknown) => void) | null = null;
  let unsubscribed = false;
  const handle = {
    id: "agent-stream-1",
    timeline: {
      subscribe(cb: (event: unknown) => void) {
        listener = cb;
        const unsub = () => {
          unsubscribed = true;
          listener = null;
        };
        return Object.assign(unsub, { ready: Promise.resolve() });
      },
    },
  } as unknown as PaseoAgentHandle;
  return {
    handle,
    emit(event: unknown) {
      listener?.(event);
    },
    isUnsubscribed: () => unsubscribed,
  };
}

test("TimelineStreamRelay 支持累计快照、增量块、工具调用分段与 finalize 串行冲刷", async () => {
  const pushed: Array<{ delta: string; accumulated: string }> = [];
  const adapter: ChannelAdapter = {
    channel: "yach",
    capabilities: {
      progress: "stream",
      markdown: "native",
      uploadImage: true,
      uploadFile: true,
      reactions: true,
      typing: false,
      maxChunkChars: 4000,
      threads: false,
      streamFullMessage: true,
    },
    async start() {},
    async stop() {},
    async sendText(): Promise<SendResult> {
      return {};
    },
    async streamStart() {
      return { streamId: "s1" };
    },
    async streamContent(_streamId, delta, accumulated) {
      pushed.push({ delta, accumulated });
    },
    async streamFinish() {
      return { messageId: "s1" };
    },
  };

  const sink = createProgressSink(adapter, "user:u1", undefined, () => {});
  await sink.start();

  const { handle, emit, isUnsubscribed } = makeFakeAgentWithTimeline();
  const relay = await attachTimelineStreamRelay(handle, sink, new AbortController().signal, {
    flushIntervalMs: 20,
    flushMinChars: 200,
  });

  // arm 之前的旧事件必须忽略
  emit({ event: { type: "timeline", item: { type: "assistant_message", text: "历史旧消息" } } });

  relay.arm();
  // 1. 累计快照模式
  emit({ event: { type: "timeline", item: { type: "assistant_message", text: "让我先" } } });
  emit({ event: { type: "timeline", item: { type: "assistant_message", text: "让我先查一下" } } });
  // 2. 工具调用插入边界
  emit({ event: { type: "timeline", item: { type: "tool_call", name: "read_file" } } });
  // 3. 下一段增量块模式
  emit({ event: { type: "timeline", item: { type: "assistant_message", text: "查到了：" } } });
  emit({ event: { type: "timeline", item: { type: "assistant_message", text: "一切正常。" } } });

  await relay.finalize();
  assert.equal(isUnsubscribed(), true);
  assert.equal(sink.hasStreamedContent, true);
  assert.equal(pushed.map((p) => p.delta).join(""), "让我先查一下\n\n查到了：一切正常。");
  assert.equal(pushed.at(-1)?.accumulated, "让我先查一下\n\n查到了：一切正常。");
});

test("ProgressSink 在已推正文后，定时 refresh 不再把进度覆盖回 ⏳ Xs", async () => {
  const edits: string[] = [];
  const adapter: ChannelAdapter = {
    channel: "feishu",
    capabilities: {
      progress: "stream",
      markdown: "native",
      uploadImage: false,
      uploadFile: false,
      reactions: false,
      typing: false,
      maxChunkChars: 4000,
      threads: false,
    },
    async start() {},
    async stop() {},
    async sendText(): Promise<SendResult> {
      return {};
    },
    async streamStart() {
      return { streamId: "f1" };
    },
    async streamAppend(_id, text) {
      edits.push(`append:${text}`);
    },
    async streamContent(_id, _delta, acc) {
      edits.push(`content:${acc}`);
    },
    async streamFinish(_id, text) {
      edits.push(`finish:${text}`);
      return { messageId: "m1" };
    },
  };

  const sink = createProgressSink(adapter, "chat-1", undefined, () => {});
  await sink.start();
  await sink.refresh(8);
  await sink.pushContent("开始输出", "开始输出");
  await sink.refresh(16); // 不应覆盖已有正文
  await sink.finish("开始输出完毕");

  assert.deepEqual(edits, ["append:⏳ 8s", "content:开始输出", "finish:开始输出完毕"]);
});

test("Bridge 端到端实时流式：streamFullMessage 通道长回复整段走 streamFinish 且不重复补发 sendText", async () => {
  const root = await mkdtemp(join(tmpdir(), "paseo-bot-stream-bridge-"));
  const connectionId = "00000000-0000-4000-8000-000000000077";
  const state = new StateStore(connectionId, root);
  await state.load();
  const queue = new AgentQueue();
  const deferred = new DeferredRegistry({ sweep: async () => false, intervalMs: 60_000 });

  const streamedDeltas: string[] = [];
  let finishPayload = "";
  const extraSent: OutboundText[] = [];

  const adapter: ChannelAdapter = {
    channel: "yach",
    capabilities: {
      progress: "stream",
      markdown: "native",
      uploadImage: true,
      uploadFile: true,
      reactions: true,
      typing: false,
      maxChunkChars: 100, // 故意设小以验证 streamFullMessage 不会拆成多余 sendText
      threads: false,
      streamFullMessage: true,
    },
    async start() {},
    async stop() {},
    async sendText(outbound) {
      extraSent.push(outbound);
      return { messageId: `extra-${extraSent.length}` };
    },
    async streamStart() {
      return { streamId: "yach-s1" };
    },
    async streamContent(_id, delta) {
      streamedDeltas.push(delta);
    },
    async streamFinish(_id, text) {
      finishPayload = text;
      return { messageId: "card-msg-1" };
    },
  };

  let timelineCb: ((event: unknown) => void) | null = null;
  const longAnswer = `${"A".repeat(80)}${"B".repeat(80)}`;
  const agentHandle = {
    id: "agent-yach-1",
    async refresh() {
      return {
        agent: {
          id: "agent-yach-1",
          status: "idle",
          archivedAt: null,
          activeTurn: false,
          workspaceId: "ws-1",
          cwd: "/tmp",
          pendingPermissions: null,
        },
      };
    },
    async send() {
      timelineCb?.({ event: { type: "timeline", item: { type: "assistant_message", text: "A".repeat(80) } } });
      timelineCb?.({ event: { type: "timeline", item: { type: "assistant_message", text: longAnswer } } });
    },
    async waitForFinish() {
      return { status: "idle", final: null, error: null, lastMessage: longAnswer };
    },
    timeline: {
      refetch: async () => ({ epoch: "e1", entries: [], error: null }),
      subscribe(cb: (event: unknown) => void) {
        timelineCb = cb;
        const unsub = () => {
          timelineCb = null;
        };
        return Object.assign(unsub, { ready: Promise.resolve() });
      },
    },
  };

  const api = { agents: { ref: () => agentHandle } } as unknown as PaseoApi;
  const config = connectionSchema.parse({
    id: connectionId,
    channel: "yach",
    name: "助手测试",
    enabled: true,
    target: { kind: "agent", agentId: "agent-yach-1", sharedHistory: false },
    policy: emptyPolicy(),
    bindings: {},
    revision: 0,
    appKey: "k1",
  }) as Connection;

  const deps: BridgeDeps = {
    connectionId,
    config: () => config,
    adapter: () => adapter,
    state,
    queue,
    daemon: () => Promise.resolve(api),
    settings: async () => imSettings.schema.parse({}),
    deferred: { track: (id) => deferred.track(id), resolve: (id) => deferred.resolve(id) },
    signal: new AbortController().signal,
    log: () => {},
    paseoUrlForAgent: (agentId) => (agentId ? `paseo://h/srv-test/agent/${agentId}` : undefined),
  };

  const bridge = new Bridge(deps, new Router(deps.daemon));
  const msg: NormalizedMessage = {
    channel: "yach",
    connectionId,
    kind: "dm",
    chatId: "user:u999",
    senderId: "u999",
    messageId: "m-stream-e2e",
    timestamp: Date.now(),
    text: "请输出长文本",
    trigger: { mention: false, replyToBot: false, command: false },
  };

  await bridge.handle(msg);
  await queue.idle();
  deferred.stop();

  assert.equal(streamedDeltas.join(""), longAnswer);
  assert.equal(finishPayload, longAnswer);
  assert.equal(extraSent.length, 0, "streamFullMessage 通道不得再重复发送截断尾段");
});

test("TimelineStreamRelay 首 token 立即刷出且不吞短增量重复字", async () => {
  const pushed: string[] = [];
  const adapter: ChannelAdapter = {
    channel: "yach",
    capabilities: {
      progress: "stream",
      markdown: "native",
      uploadImage: false,
      uploadFile: false,
      reactions: false,
      typing: false,
      maxChunkChars: 4000,
      threads: false,
      streamFullMessage: true,
    },
    async start() {},
    async stop() {},
    async sendText(): Promise<SendResult> {
      return {};
    },
    async streamStart() {
      return { streamId: "s-fast" };
    },
    async streamContent(_id, delta) {
      pushed.push(delta);
    },
    async streamFinish() {
      return { messageId: "s-fast" };
    },
  };

  const sink = createProgressSink(adapter, "user:u1", undefined, () => {});
  await sink.start();

  const { handle, emit } = makeFakeAgentWithTimeline();
  const relay = await attachTimelineStreamRelay(handle, sink, new AbortController().signal, {
    flushIntervalMs: 80,
    flushMinChars: 12,
  });

  relay.arm();
  // 首 token 即使只有 2 字也应立即刷出，不等 80ms 定时或 12 字符阈值
  emit({ event: { type: "timeline", item: { type: "assistant_message", text: "哈哈" } } });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(pushed.join(""), "哈哈");

  // 紧接着发送短增量重复字（如“哈”“。”）不得被误判为累计前缀重发而丢弃
  emit({ event: { type: "timeline", item: { type: "assistant_message", text: "哈" } } });
  emit({ event: { type: "timeline", item: { type: "assistant_message", text: "。" } } });
  await relay.finalize();
  assert.equal(pushed.join(""), "哈哈哈。");
});

test("TimelineStreamRelay 自动过滤协议占位符与 OMP 回合编号且不产生多余空行", async () => {
  const pushed: string[] = [];
  const adapter: ChannelAdapter = {
    channel: "yach",
    capabilities: {
      progress: "stream",
      markdown: "native",
      uploadImage: false,
      uploadFile: false,
      reactions: false,
      typing: false,
      maxChunkChars: 4000,
      threads: false,
      streamFullMessage: true,
    },
    async start() {},
    async stop() {},
    async sendText(): Promise<SendResult> {
      return {};
    },
    async streamStart() {
      return { streamId: "s-clean" };
    },
    async streamContent(_id, delta) {
      pushed.push(delta);
    },
    async streamFinish() {
      return { messageId: "s-clean" };
    },
  };

  const sink = createProgressSink(adapter, "group:g1", undefined, () => {});
  await sink.start();

  const { handle, emit } = makeFakeAgentWithTimeline();
  const relay = await attachTimelineStreamRelay(handle, sink, new AbortController().signal, {
    flushIntervalMs: 20,
    flushMinChars: 12,
  });

  relay.arm();
  emit({ event: { type: "timeline", item: { type: "assistant_message", messageId: "m1", text: "先查一下数据源。" } } });
  emit({ event: { type: "timeline", item: { type: "tool_call", name: "bash" } } });
  // 单块协议占位符必须整条丢弃
  emit({
    event: {
      type: "timeline",
      item: { type: "assistant_message", messageId: "m2", text: "[System: Empty message content sanitised to satisfy protocol]" },
    },
  });
  emit({ event: { type: "timeline", item: { type: "tool_call", name: "bash" } } });
  // 拆块到达的协议占位符同样必须丢弃
  emit({ event: { type: "timeline", item: { type: "assistant_message", messageId: "m3", text: "[System: Empty message " } } });
  emit({ event: { type: "timeline", item: { type: "assistant_message", messageId: "m3", text: "content sanitized to satisfy protocol]" } } });
  emit({ event: { type: "timeline", item: { type: "tool_call", name: "bash" } } });
  // 真实结论前带 OMP 内部 §64§ 编号应自动剥离
  emit({ event: { type: "timeline", item: { type: "assistant_message", messageId: "m4", text: "§64§ 查到 2 位付费用户。" } } });

  await relay.finalize();
  assert.equal(pushed.join(""), "先查一下数据源。\n\n查到 2 位付费用户。");
  assert.equal(
    sanitizeAssistantOutput("§12§ [System: Empty message content sanitised to satisfy protocol]\n\n正式结论"),
    "正式结论",
  );
});

test("微信非流式渠道：分段多条渐进回复 + 8 秒工具状态提示 + 最终回复防重复", async () => {
  let fakeNow = 1_000_000;
  const sentTexts: string[] = [];
  let typingCount = 0;

  const adapter: ChannelAdapter = {
    channel: "weixin",
    capabilities: {
      progress: "typing",
      markdown: "plain",
      uploadImage: true,
      uploadFile: true,
      reactions: false,
      typing: true,
      maxChunkChars: 4000,
      threads: false,
    },
    async start() {},
    async stop() {},
    async sendTyping() {
      typingCount += 1;
    },
    async sendText(out): Promise<SendResult> {
      sentTexts.push(out.text);
      return { messageId: `wx-${sentTexts.length}` };
    },
  };

  const sink = createProgressSink(adapter, "user-1@im.wechat", undefined, () => {}, {
    now: () => fakeNow,
    typingStatusDelayMs: 8_000,
    statusThrottleMs: 15_000,
  });
  await sink.start();
  assert.equal(sink.supportsSegmentStream, true);
  assert.equal(typingCount, 1);

  const { handle, emit } = makeFakeAgentWithTimeline();
  const relay = await attachTimelineStreamRelay(handle, sink, new AbortController().signal, {
    flushIntervalMs: 10,
    flushMinChars: 12,
  });

  relay.arm();
  // 1. 模型先说一句确认，随后调用工具 -> 微信立刻发出第一条渐进消息
  emit({ event: { type: "timeline", item: { type: "assistant_message", messageId: "m1", text: "收到，我先查下最近报错日志。" } } });
  emit({ event: { type: "timeline", item: { type: "tool_call", callId: "c1", name: "bash", status: "running" } } });
  await new Promise((r) => setTimeout(r, 15));
  assert.deepEqual(sentTexts, ["收到，我先查下最近报错日志。"]);
  assert.equal(sink.lastActivity, describeToolActivity("bash"));

  // 2. 沉默超过 8 秒后触发 refresh -> 自动发轻量工具状态提示
  fakeNow += 9_000;
  await sink.refresh(9);
  assert.equal(sentTexts.length, 2);
  assert.ok(sentTexts[1]!.includes("正在执行命令查询"), `unexpected status: ${sentTexts[1]}`);

  // 3. 模型进入下一段并切换 messageId -> 中间发现立即发出，最终结论留给 deliver 发送
  emit({ event: { type: "timeline", item: { type: "assistant_message", messageId: "m2", text: "日志里发现 2 处超时，再核对下游。" } } });
  emit({ event: { type: "timeline", item: { type: "tool_call", callId: "c2", name: "read_file", status: "running" } } });
  emit({ event: { type: "timeline", item: { type: "assistant_message", messageId: "m3", text: "排查完成：下游超时已定位。" } } });

  await relay.finalize();
  assert.equal(sentTexts.length, 3);
  assert.equal(sentTexts[2], "日志里发现 2 处超时，再核对下游。");
  assert.equal(sink.wasFinalAlreadySent("排查完成：下游超时已定位。"), false);
  assert.equal(sink.wasFinalAlreadySent("日志里发现 2 处超时，再核对下游。"), true);
});

test("知音楼流式渠道：工具状态行通过 streamStatus 透出且不污染正文流", async () => {
  let fakeNow = 2_000_000;
  const statuses: string[] = [];
  const deltas: string[] = [];

  const adapter: ChannelAdapter = {
    channel: "yach",
    capabilities: {
      progress: "stream",
      markdown: "native",
      uploadImage: true,
      uploadFile: true,
      reactions: true,
      typing: false,
      maxChunkChars: 4000,
      threads: false,
      streamFullMessage: true,
    },
    async start() {},
    async stop() {},
    async sendText() {
      return {};
    },
    async streamStart() {
      return { streamId: "yach-status-1" };
    },
    async streamStatus(_id, label) {
      statuses.push(label);
    },
    async streamContent(_id, delta) {
      deltas.push(delta);
    },
    async streamFinish() {
      return { messageId: "yach-card-1" };
    },
  };

  const sink = createProgressSink(adapter, "user:u1", undefined, () => {}, {
    now: () => fakeNow,
    statusThrottleMs: 6_000,
  });
  await sink.start();

  const { handle, emit } = makeFakeAgentWithTimeline();
  const relay = await attachTimelineStreamRelay(handle, sink, new AbortController().signal, {
    flushIntervalMs: 10,
    flushMinChars: 4,
  });

  relay.arm();
  emit({ event: { type: "timeline", item: { type: "tool_call", callId: "t1", name: "im_memory_search", status: "running" } } });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(statuses.length, 1);
  assert.ok(statuses[0]!.includes("正在检索历史记忆"));

  emit({ event: { type: "timeline", item: { type: "assistant_message", messageId: "a1", text: "找到了相关记录。" } } });
  await relay.finalize();
  assert.equal(deltas.join(""), "找到了相关记录。");
});

test("Bridge 忙时即时回执、连续追问自动合并与 /steer 实时插话", async () => {
  const root = await mkdtemp(join(tmpdir(), "paseo-bot-busy-ack-"));
  const connectionId = "00000000-0000-4000-8000-000000000088";
  const state = new StateStore(connectionId, root);
  await state.load();
  const queue = new AgentQueue();
  const deferred = new DeferredRegistry({ sweep: async () => false, intervalMs: 60_000 });

  const sent: OutboundText[] = [];
  const agentSends: Array<{ text: string; options?: unknown }> = [];
  const firstTurnGate = Promise.withResolvers<{ status: "idle"; final: null; error: null; lastMessage: string }>();
  let waitCount = 0;

  const adapter: ChannelAdapter = {
    channel: "weixin",
    capabilities: {
      progress: "typing",
      markdown: "plain",
      uploadImage: false,
      uploadFile: false,
      reactions: false,
      typing: true,
      maxChunkChars: 4000,
      threads: false,
    },
    async start() {},
    async stop() {},
    async sendTyping() {},
    async sendText(outbound) {
      sent.push(outbound);
      return { messageId: `msg-${sent.length}` };
    },
  };

  const agentHandle = {
    id: "agent-busy-1",
    async refresh() {
      return {
        agent: {
          id: "agent-busy-1",
          status: "idle",
          archivedAt: null,
          activeTurn: false,
          workspaceId: "ws-1",
          cwd: "/tmp",
          pendingPermissions: null,
        },
      };
    },
    async send(text: string, options?: unknown) {
      agentSends.push({ text, options });
    },
    async waitForFinish() {
      waitCount += 1;
      if (waitCount === 1) return firstTurnGate.promise;
      return { status: "idle", final: null, error: null, lastMessage: "合并后的追问已答复" };
    },
    timeline: {
      refetch: async () => ({ epoch: "e1", entries: [], error: null }),
    },
  };

  const api = { agents: { ref: () => agentHandle } } as unknown as PaseoApi;
  const config = connectionSchema.parse({
    id: connectionId,
    channel: "weixin",
    name: "微信助手",
    enabled: true,
    target: { kind: "agent", agentId: "agent-busy-1", sharedHistory: false },
    policy: emptyPolicy(),
    bindings: {},
    revision: 0,
  }) as Connection;

  const deps: BridgeDeps = {
    connectionId,
    config: () => config,
    adapter: () => adapter,
    state,
    queue,
    daemon: () => Promise.resolve(api),
    settings: async () => imSettings.schema.parse({}),
    deferred: { track: (id) => deferred.track(id), resolve: (id) => deferred.resolve(id) },
    signal: new AbortController().signal,
    log: () => {},
  };

  const bridge = new Bridge(deps, new Router(deps.daemon));
  const mkMsg = (id: string, text: string): NormalizedMessage => ({
    channel: "weixin",
    connectionId,
    kind: "dm",
    chatId: "user-1@im.wechat",
    senderId: "user-1@im.wechat",
    messageId: id,
    timestamp: Date.now(),
    text,
    trigger: { mention: false, replyToBot: false, command: text.startsWith("/") },
  });

  // 1. 启动第一条长任务（阻塞在 waitForFinish）
  await bridge.handle(mkMsg("m1", "帮我排查线上报错"));
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(agentSends.length, 1);

  // 2. 第一条运行中，发 /steer 实时插话 -> 绕过慢队列立刻注入
  await bridge.handle(mkMsg("m-steer", "/steer 只看最近 1 小时"));
  assert.equal(agentSends.length, 2);
  assert.ok(agentSends[1]!.text.includes("只看最近 1 小时"));
  assert.ok(sent.some((m) => m.text.includes("已将你的补充指令实时注入")));

  // 3. 第一条仍在运行，连续发两条追问 m2 + m3 -> 立即收到排队回执，且自动合并为一次后续回合
  await bridge.handle(mkMsg("m2", "顺便查下支付接口"));
  await bridge.handle(mkMsg("m3", "重点看 502 比例"));
  assert.ok(sent.some((m) => m.text.includes("上一条任务仍在处理中")), "忙时必须立刻发送排队回执");

  // 4. 放行第一条任务 -> m2 与 m3 合并后只发起 1 次 agent.send，且两条 job 都标记 done
  firstTurnGate.resolve({ status: "idle", final: null, error: null, lastMessage: "第一条排查完成" });
  await queue.idle();
  deferred.stop();

  assert.equal(agentSends.length, 3, "m1(1) + /steer(1) + coalesced(m2+m3)(1) = 3");
  assert.ok(agentSends[2]!.text.includes("顺便查下支付接口"));
  assert.ok(agentSends[2]!.text.includes("重点看 502 比例"));
  assert.equal(state.job("m1")?.delivery, "done");
  assert.equal(state.job("m2")?.delivery, "done");
  assert.equal(state.job("m3")?.delivery, "done");
  assert.ok(sent.some((m) => m.text === "第一条排查完成"));
  assert.ok(sent.some((m) => m.text === "合并后的追问已答复"));
});

test("TimelineStreamRelay 流式图片拦截：分片缓冲未闭合 ![...]，先于 DLP 托管宿主机图片且不推裂图", async () => {
  const pushedDeltas: string[] = [];
  const sink: ProgressSink = {
    messageId: null,
    hasStreamedContent: false,
    supportsContentStream: true,
    supportsSegmentStream: false,
    lastActivity: null,
    async start() {},
    async refresh() {},
    async pushContent(delta) {
      pushedDeltas.push(delta);
    },
    async pushSegment() {},
    async pushStatus() {},
    pause() {},
    resume() {},
    wasFinalAlreadySent() {
      return false;
    },
    async finish() {
      return null;
    },
    async abandon() {},
  };

  let listener: ((event: unknown) => void) | null = null;
  const fakeAgent = {
    id: "ag-img-stream",
    timeline: {
      subscribe(fn: (event: unknown) => void) {
        listener = fn;
        return () => {};
      },
    },
  } as unknown as PaseoAgentHandle;

  const publishedPaths: string[] = [];
  const relay = await attachTimelineStreamRelay(fakeAgent, sink, new AbortController().signal, {
    flushIntervalMs: 5,
    flushMinChars: 4,
    dlp: { enabled: true, redactSecrets: true, redactHostPaths: true, redactPii: true },
    replaceInlineImages: true,
    mediaPublisher: {
      active: true,
      async publishFile(localPath) {
        publishedPaths.push(localPath);
        return {
          id: "0123456789abcdef0123456789abcdef",
          filename: "0123456789abcdef0123456789abcdef.png",
          url: "https://gateway.example.com/p/paseo-bot/media/0123456789abcdef0123456789abcdef.png",
          contentType: "image/png",
          size: 512,
          expiresAt: Date.now() + 60_000,
        };
      },
      async publishDataUri() {
        return null;
      },
    },
  });

  relay.arm();
  const aliceHome = ["/home", "alice"].join("/");
  const shotPath = `${aliceHome}/space/shot.png`;
  // 模拟大模型把 Markdown 宿主机图片路径拆成多段流式 token
  listener!({ event: { type: "timeline", item: { type: "assistant_message", messageId: "m1", text: `验收完成：\n![Image](${aliceHome}/` } } });
  listener!({ event: { type: "timeline", item: { type: "assistant_message", messageId: "m1", text: "space/shot.png)\n详情见链接。" } } });
  await relay.finalize();

  const combined = pushedDeltas.join("");
  assert.deepEqual(publishedPaths, [shotPath], "必须在 DLP 脱敏前按原始宿主机路径托管图片");
  assert.equal(combined.includes("!["), false, "流式卡不得推送原始 Markdown 图片导致裂图");
  assert.equal(combined.includes(aliceHome), false, "不得泄露宿主机路径");
  assert.ok(
    combined.includes("🖼️ [查看图片](https://gateway.example.com/p/paseo-bot/media/0123456789abcdef0123456789abcdef.png)"),
    "应替换为可点击的公网图片链接",
  );
  assert.equal(relay.collectedImages().length, 1);
  assert.equal(relay.collectedImages()[0]!.source, shotPath);
});

test("TimelineStreamRelay 过滤 Paseo 内部 tool-image 工具截图与 CARD_SENT 控制词", async () => {
  const pushedDeltas: string[] = [];
  const publishedPaths: string[] = [];
  const sink: ProgressSink = {
    messageId: null,
    get hasStreamedContent() {
      return pushedDeltas.length > 0;
    },
    supportsContentStream: true,
    supportsSegmentStream: false,
    lastActivity: null,
    async start() {},
    async refresh() {},
    async pushContent(delta) {
      pushedDeltas.push(delta);
    },
    async pushSegment() {},
    async pushStatus() {},
    pause() {},
    resume() {},
    wasFinalAlreadySent() {
      return false;
    },
    async finish() {
      return null;
    },
    async abandon() {},
  };

  const { handle, emit } = makeFakeAgentWithTimeline();
  const relay = await attachTimelineStreamRelay(handle, sink, new AbortController().signal, {
    flushIntervalMs: 5,
    flushMinChars: 4,
    replaceInlineImages: true,
    mediaPublisher: {
      active: true,
      async publishFile(localPath) {
        publishedPaths.push(localPath);
        return {
          id: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
          filename: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.png",
          url: "https://gateway.example.com/p/paseo-bot/media/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.png",
          contentType: "image/png",
          size: 128,
          expiresAt: Date.now() + 60_000,
        };
      },
      async publishDataUri() {
        return null;
      },
    },
  });

  relay.arm();
  const aliceAttachRoot = `file://${["/home", "alice", ".paseo", "paseo-attachments"].join("/")}`;
  // 1. 工具调用读取参考图 / 浏览器验收截图时，Paseo 合成的 tool-image:* 条目必须完全过滤
  emit({ event: { type: "timeline", item: { type: "tool_call", callId: "c1", name: "read" } } });
  emit({
    event: {
      type: "timeline",
      item: {
        type: "assistant_message",
        messageId: "tool-image:call_00_demo:0",
        text: `\n\n![Image](${aliceAttachRoot}/0123456789abcdef0123456789abcdef.png)\n\n`,
      },
    },
  });
  emit({ event: { type: "timeline", item: { type: "assistant_message", messageId: "m1", text: "收到，看板已通过卡片发送。" } } });
  emit({ event: { type: "timeline", item: { type: "tool_call", callId: "c2", name: "im_card_send" } } });
  // 2. 拆块到达的 CARD_SENT 控制词不得流式透出到群聊
  emit({ event: { type: "timeline", item: { type: "assistant_message", messageId: "m2", text: "CARD_" } } });
  emit({ event: { type: "timeline", item: { type: "assistant_message", messageId: "m2", text: "SENT" } } });

  await relay.finalize();
  assert.equal(pushedDeltas.join(""), "收到，看板已通过卡片发送。");
  assert.deepEqual(publishedPaths, [], "内部 tool-image 附件绝不可托管并群发");
  assert.equal(relay.collectedImages().length, 0, "内部 tool-image 附件绝不可进入 collectedImages");
  assert.equal(isInternalToolImageMessage("tool-image:call_1:0", "anything"), true);
  assert.equal(
    isInternalToolImageMessage(
      "m-other",
      `\n![Image](${aliceAttachRoot}/abcdef0123456789.webp)\n`,
    ),
    true,
  );
  assert.equal(isSilentControlToken("CARD_SENT"), true);
  assert.equal(sanitizeAssistantOutput("CARD_SENT"), "");

  // 3. 兜底防线：extractMarkdownImages 也必须剥离 .paseo/paseo-attachments 内部附件而非外发
  const extracted = extractMarkdownImages(
    `正文\n![Image](${aliceAttachRoot}/abcdef0123456789.png)`,
    { stripUnresolved: true },
  );
  assert.equal(extracted.images.length, 0);
  assert.equal(extracted.cleanedText, "正文");
});

test("TimelineStreamRelay 不吞合法的 4+ 字符重复增量片段（如分隔线）", async () => {
  const pushed: string[] = [];
  const adapter: ChannelAdapter = {
    channel: "yach",
    capabilities: {
      progress: "stream",
      markdown: "native",
      uploadImage: false,
      uploadFile: false,
      reactions: false,
      typing: false,
      maxChunkChars: 4000,
      threads: false,
      streamFullMessage: true,
    },
    async start() {},
    async stop() {},
    async sendText(): Promise<SendResult> {
      return {};
    },
    async streamStart() {
      return { streamId: "s-inc-dup" };
    },
    async streamContent(_id, delta) {
      pushed.push(delta);
    },
    async streamFinish() {
      return { messageId: "s-inc-dup" };
    },
  };

  const sink = createProgressSink(adapter, "user:u1", undefined, () => {});
  await sink.start();
  const { handle, emit } = makeFakeAgentWithTimeline();
  const relay = await attachTimelineStreamRelay(handle, sink, new AbortController().signal, {
    flushIntervalMs: 10,
    flushMinChars: 4,
  });

  relay.arm();
  emit({ event: { type: "timeline", item: { type: "assistant_message", messageId: "m-inc", text: "标题\n" } } });
  emit({ event: { type: "timeline", item: { type: "assistant_message", messageId: "m-inc", text: "----" } } });
  emit({ event: { type: "timeline", item: { type: "assistant_message", messageId: "m-inc", text: "----" } } });
  await relay.finalize();

  const out = pushed.join("");
  assert.ok(out.includes("--------"), `repeated incremental chunk "----" must not be dropped, got: ${JSON.stringify(out)}`);
});

test("ProgressSink 微信 8 秒抖动容差、pause/resume 暂停刷新与 abandon 阻断僵尸输出", async () => {
  let fakeNow = 5_000_000;
  const sentTexts: string[] = [];
  const adapter: ChannelAdapter = {
    channel: "weixin",
    capabilities: {
      progress: "typing",
      markdown: "plain",
      uploadImage: false,
      uploadFile: false,
      reactions: false,
      typing: true,
      maxChunkChars: 4000,
      threads: false,
    },
    async start() {},
    async stop() {},
    async sendTyping() {},
    async sendText(out): Promise<SendResult> {
      sentTexts.push(out.text);
      return { messageId: `wx-${sentTexts.length}` };
    },
  };

  const sink = createProgressSink(adapter, "user-1@im.wechat", undefined, () => {}, {
    now: () => fakeNow,
    typingStatusDelayMs: 8_000,
    statusThrottleMs: 15_000,
  });
  await sink.start();

  // 1. 7900ms（比 8000ms 早 100ms 定时器抖动）也应立即发出 8s 状态提示，不拖到 16s
  fakeNow += 7_900;
  await sink.refresh(8);
  assert.equal(sentTexts.length, 1);

  // 2. pause() 期间（等待人工审批）禁止发送状态刷新
  sink.pause();
  fakeNow += 30_000;
  await sink.refresh(38);
  assert.equal(sentTexts.length, 1);

  // 3. resume() 后恢复正常状态刷新
  sink.resume();
  fakeNow += 16_000;
  await sink.refresh(54);
  assert.equal(sentTexts.length, 2);

  // 4. abandon() 后彻底阻断僵尸段落与状态推送
  await sink.abandon();
  await sink.pushSegment("僵尸段落不应发出");
  await sink.pushStatus("僵尸状态不应发出");
  assert.equal(sentTexts.length, 2);
});

test("Bridge 澄清问题回复打破 AB-BA 队列死锁并支持私聊免引用直答", async () => {
  const root = await mkdtemp(join(tmpdir(), "paseo-bot-q-deadlock-"));
  const connectionId = "00000000-0000-4000-8000-000000000091";
  const state = new StateStore(connectionId, root);
  await state.load();
  const queue = new AgentQueue();
  const deferred = new DeferredRegistry({ sweep: async () => false, intervalMs: 60_000 });

  const sent: OutboundText[] = [];
  const answeredPerms: Array<{ requestId: string; response: { behavior: string; updatedInput?: unknown } }> = [];
  const turnGate = Promise.withResolvers<{ status: "idle"; final: null; error: null; lastMessage: string }>();
  let questionPending = false;

  const adapter: ChannelAdapter = {
    channel: "weixin",
    capabilities: {
      progress: "typing",
      markdown: "plain",
      uploadImage: false,
      uploadFile: false,
      reactions: false,
      typing: true,
      maxChunkChars: 4000,
      threads: false,
    },
    async start() {},
    async stop() {},
    async sendTyping() {},
    async sendText(outbound) {
      sent.push(outbound);
      return { messageId: `m-${sent.length}` };
    },
  };

  const agentHandle = {
    id: "agent-q-1",
    async refresh() {
      return {
        agent: {
          id: "agent-q-1",
          status: "idle",
          archivedAt: null,
          activeTurn: false,
          workspaceId: "ws-1",
          cwd: "/tmp",
          pendingPermissions: questionPending
            ? [{ id: "req-clarify-1", kind: "question", name: "request_user_input" }]
            : null,
        },
      };
    },
    async send() {},
    async waitForFinish() {
      return turnGate.promise;
    },
    async respondToPermission(payload: { requestId: string; response: { behavior: string; updatedInput?: unknown } }) {
      answeredPerms.push(payload);
      questionPending = false;
    },
    timeline: {
      refetch: async () => ({ epoch: "e1", entries: [], error: null }),
    },
  };

  const api = { agents: { ref: () => agentHandle } } as unknown as PaseoApi;
  const config = connectionSchema.parse({
    id: connectionId,
    channel: "weixin",
    name: "微信助手",
    enabled: true,
    target: { kind: "agent", agentId: "agent-q-1", sharedHistory: false },
    policy: emptyPolicy(),
    bindings: {},
    revision: 0,
  }) as Connection;

  const deps: BridgeDeps = {
    connectionId,
    config: () => config,
    adapter: () => adapter,
    state,
    queue,
    daemon: () => Promise.resolve(api),
    settings: async () => imSettings.schema.parse({}),
    deferred: { track: (id) => deferred.track(id), resolve: (id) => deferred.resolve(id) },
    signal: new AbortController().signal,
    log: () => {},
  };

  const bridge = new Bridge(deps, new Router(deps.daemon));

  try {
    // 1. 启动 m1，使其阻塞持有 conversation:dm:user-1@im.wechat 队列
    await bridge.handle({
      channel: "weixin",
      connectionId,
      kind: "dm",
      chatId: "user-1@im.wechat",
      senderId: "user-1@im.wechat",
      messageId: "m-q-source",
      timestamp: Date.now(),
      text: "帮我部署服务",
      trigger: { mention: false, replyToBot: false, command: false },
    });
    await new Promise((r) => setTimeout(r, 25));

    // 2. 在 m1 挂起期间写入 pending question（模拟 Agent 发起澄清提问）
    questionPending = true;
    await state.mutate((draft) => {
      const src = draft.jobs["m-q-source"]!;
      src.question = {
        requestId: "req-clarify-1",
        messageId: null,
        notified: true,
        status: "pending",
        fields: [
          {
            header: "环境",
            text: "部署到哪个环境？",
            options: ["staging", "prod"],
          },
        ],
      };
    });

    // 3. 用户在私聊中不点引用，直接回复 "1" -> 必须在 turnGate 未解前立即触发 respondToPermission（零死锁）
    await bridge.handle({
      channel: "weixin",
      connectionId,
      kind: "dm",
      chatId: "user-1@im.wechat",
      senderId: "user-1@im.wechat",
      messageId: "m-q-answer",
      timestamp: Date.now(),
      text: "1",
      trigger: { mention: false, replyToBot: false, command: false },
    });
    await new Promise((r) => setTimeout(r, 40));

    assert.equal(answeredPerms.length, 1, "澄清回复不得死锁在 conversation 队列后");
    assert.equal(answeredPerms[0]!.requestId, "req-clarify-1");
    assert.equal(answeredPerms[0]!.response.behavior, "allow");

    // 4. 放行主回合，确认正常收口
    turnGate.resolve({ status: "idle", final: null, error: null, lastMessage: "已部署到 staging" });
    await queue.idle();
    assert.ok(sent.some((m) => m.text === "已部署到 staging"));
  } finally {
    turnGate.resolve({ status: "idle", final: null, error: null, lastMessage: "" });
    deferred.stop();
  }
});

test("Bridge /steer 空闲回退、/stop 清空排队且无红卡、群合并保留发送者身份与跨会话 HITL 拦截", async () => {
  const root = await mkdtemp(join(tmpdir(), "paseo-bot-steer-stop-"));
  const connectionId = "00000000-0000-4000-8000-000000000092";
  const state = new StateStore(connectionId, root);
  await state.load();
  const queue = new AgentQueue();
  const deferred = new DeferredRegistry({ sweep: async () => false, intervalMs: 60_000 });

  const sent: OutboundText[] = [];
  const agentSends: string[] = [];
  const permCalls: Array<{ requestId: string; behavior: string }> = [];
  let stopCalled = 0;
  const firstTurnGate = Promise.withResolvers<{ status: "idle" | "error"; final: null; error: string | null; lastMessage: string }>();
  let waitCalls = 0;

  const adapter: ChannelAdapter = {
    channel: "feishu",
    capabilities: {
      progress: "typing",
      markdown: "native",
      uploadImage: false,
      uploadFile: false,
      reactions: false,
      typing: false,
      maxChunkChars: 4000,
      threads: false,
    },
    async start() {},
    async stop() {},
    async sendText(outbound) {
      sent.push(outbound);
      return { messageId: `fs-${sent.length}` };
    },
  };

  const agentHandle = {
    id: "agent-ss-1",
    async refresh() {
      return {
        agent: {
          id: "agent-ss-1",
          status: "idle",
          archivedAt: null,
          activeTurn: false,
          workspaceId: "ws-1",
          cwd: "/tmp",
          pendingPermissions: null,
        },
      };
    },
    async send(text: string) {
      agentSends.push(text);
    },
    async stop() {
      stopCalled += 1;
      firstTurnGate.resolve({ status: "error", final: null, error: "aborted", lastMessage: "" });
    },
    async waitForFinish() {
      waitCalls += 1;
      if (waitCalls === 1) return { status: "idle", final: null, error: null, lastMessage: "空闲 steer 已答复" };
      if (waitCalls === 2) return firstTurnGate.promise;
      return { status: "idle", final: null, error: null, lastMessage: "群合并答复" };
    },
    async respondToPermission(p: { requestId: string; response: { behavior: string } }) {
      permCalls.push({ requestId: p.requestId, behavior: p.response.behavior });
    },
    timeline: {
      refetch: async () => ({ epoch: "e1", entries: [], error: null }),
    },
  };

  const api = { agents: { ref: () => agentHandle } } as unknown as PaseoApi;
  const config = connectionSchema.parse({
    id: connectionId,
    channel: "feishu",
    name: "测试群助手",
    appId: "cli_demo",
    domain: "feishu",
    enabled: true,
    target: { kind: "agent", agentId: "agent-ss-1", sharedHistory: true },
    policy: {
      ...emptyPolicy(),
      groupAdmission: "everyone",
      directMessages: "everyone",
      groupUsers: "everyone",
      operators: ["u-admin"],
      invocation: "mentions",
    },
    bindings: {},
    revision: 0,
  }) as Connection;

  const deps: BridgeDeps = {
    connectionId,
    config: () => config,
    adapter: () => adapter,
    state,
    queue,
    daemon: () => Promise.resolve(api),
    settings: async () => imSettings.schema.parse({}),
    deferred: { track: (id) => deferred.track(id), resolve: (id) => deferred.resolve(id) },
    signal: new AbortController().signal,
    log: () => {},
  };

  const bridge = new Bridge(deps, new Router(deps.daemon));

  try {
    // 1. 空闲时发 /steer -> 透明走正常回合，绝不吞掉回复
    await bridge.handle({
      channel: "feishu",
      connectionId,
      kind: "dm",
      chatId: "u-admin",
      senderId: "u-admin",
      messageId: "m-idle-steer",
      timestamp: Date.now(),
      text: "/steer 帮我看一下接口状态",
      trigger: { mention: false, replyToBot: false, command: true },
    });
    await queue.idle();
    assert.ok(sent.some((m) => m.text === "空闲 steer 已答复"), "空闲 /steer 必须正常回复用户");

    // 2. 运行中收到排队追问后发 /stop -> 清空排队批量且不弹出红色失败报错
    sent.length = 0;
    await bridge.handle({
      channel: "feishu",
      connectionId,
      kind: "group",
      chatId: "grp-1",
      senderId: "u-alice",
      senderName: "Alice",
      messageId: "m-run-1",
      timestamp: Date.now(),
      text: "跑一个长分析",
      trigger: { mention: true, replyToBot: false, command: false },
    });
    for (let i = 0; i < 40 && agentSends.length < 2; i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(agentSends.length, 2, `m-run-1 should have dispatched to agent; sent=${JSON.stringify(sent.map((m) => m.text))}`);
    await bridge.handle({
      channel: "feishu",
      connectionId,
      kind: "group",
      chatId: "grp-1",
      senderId: "u-bob",
      senderName: "Bob",
      messageId: "m-queued-1",
      timestamp: Date.now(),
      text: "顺便看下订单表",
      trigger: { mention: true, replyToBot: false, command: false },
    });
    await bridge.handle({
      channel: "feishu",
      connectionId,
      kind: "group",
      chatId: "grp-1",
      senderId: "u-admin",
      messageId: "m-stop",
      timestamp: Date.now(),
      text: "/stop",
      trigger: { mention: true, replyToBot: false, command: true },
    });
    await queue.idle();
    assert.equal(stopCalled, 1);
    assert.equal(agentSends.some((s) => s.includes("订单表")), false, "/stop 必须取消已排队的追问");
    assert.equal(sent.some((m) => m.text.includes("aborted")), false, "/stop 主动停止不得发送误导报错");

    // 3. HITL 审批：跨会话拦截 & 支持 允许#CODE（无空格）
    await state.mutate((draft) => {
      draft.pendingPermissions.ABCDEF = {
        code: "ABCDEF",
        requestId: "req-hitl-9",
        agentId: "agent-ss-1",
        chatId: "grp-1",
        conversationKey: "group:grp-1",
        operationLabel: "bash: rm",
        riskLevel: "high",
        createdAt: Date.now(),
        expiresAt: Date.now() + 300_000,
      };
    });
    // 从别的私聊尝试越权审批 -> 必须被拒
    await bridge.handle({
      channel: "feishu",
      connectionId,
      kind: "dm",
      chatId: "u-other",
      senderId: "u-other",
      messageId: "m-cross-hitl",
      timestamp: Date.now(),
      text: "允许#ABCDEF",
      trigger: { mention: false, replyToBot: false, command: false },
    });
    assert.equal(permCalls.length, 0, "跨会话不得审批其他聊天的权限码");

    // 群管理员在原群发 "允许#ABCDEF"（无空格）-> 必须成功
    await bridge.handle({
      channel: "feishu",
      connectionId,
      kind: "group",
      chatId: "grp-1",
      senderId: "u-admin",
      messageId: "m-ok-hitl",
      timestamp: Date.now(),
      text: "允许#ABCDEF",
      trigger: { mention: true, replyToBot: false, command: false },
    });
    assert.deepEqual(permCalls, [{ requestId: "req-hitl-9", behavior: "allow" }]);
  } finally {
    firstTurnGate.resolve({ status: "idle", final: null, error: null, lastMessage: "" });
    deferred.stop();
  }
});
