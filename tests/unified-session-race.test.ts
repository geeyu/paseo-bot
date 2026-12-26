/**
 * Comprehensive unit & integration tests for Unified Owner Session & 5-Race Elimination:
 *   1. Canonical `"owner:main"` unification + group isolation + split `agentConfigFingerprint` versioning
 *   2. Native Paseo AgentQueue (`activeTurnBehavior: "queue"`, no pre-send activeTurn polling; `/steer` preserved)
 *   3. `TimelineStreamRelay` 3-state anchoring (`waiting_anchor -> capturing -> sealed`)
 *   4. Global SQLite `pending_permissions` atomic cross-surface claim (no double-respond / ghost timeout deny)
 *   5. Origin-aware `agent.turn.after` anti-echo (`im` & `paseo-ui` silent, `wake|schedule|webhook` -> DLP + Outbox)
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  Bridge,
  parseTurnOriginFromMessageId,
  taggedMessageIdentity,
  type BridgeDeps,
} from "../server/bridge.ts";
import type { ChannelAdapter } from "../server/channels/types.ts";
import { DeferredRegistry } from "../server/deferred.ts";
import { Manager } from "../server/manager.ts";
import type { PaseoAgentHandle, PaseoApi } from "../server/paseo-types.ts";
import { createProgressSink } from "../server/progress.ts";
import { AgentQueue } from "../server/queue.ts";
import {
  computeAgentConfigFingerprint,
  OWNER_MAIN_CONVERSATION_KEY,
  resolveCanonicalConversationKey,
  Router,
} from "../server/routing.ts";
import { RuntimeDb } from "../server/runtime-db.ts";
import { StateStore } from "../server/state-store.ts";
import { attachTimelineStreamRelay, isSilentControlToken } from "../server/stream-relay.ts";
import { botConfigSchema, connectionSchema, emptyBotConfig, emptyPolicy, type Connection } from "../shared/config.ts";
import type { NormalizedMessage, OutboundText, SendResult } from "../shared/model.ts";
import { imSettings } from "../shared/settings.ts";

function makeBotConfig(unifiedOwnerSession: boolean, overrides?: Partial<Connection>): Connection {
  const bot = emptyBotConfig();
  bot.unifiedOwnerSession = unifiedOwnerSession;
  bot.toolPolicy.profile = "personal_admin";
  return connectionSchema.parse({
    id: overrides?.id ?? randomUUID(),
    channel: "yach",
    name: "个人全能管家",
    enabled: true,
    appKey: "demo-app-key",
    target: {
      kind: "workspace",
      workspaceId: "wks-owner-1",
      profile: {
        provider: "omp/deepseek-v4.1-flash",
        modeId: "full",
        thinkingOptionId: "high",
        systemPrompt: "你是主人的个人管家",
      },
    },
    policy: {
      ...emptyPolicy(),
      directMessages: "operators",
      operators: ["owner-u1"],
    },
    bindings: {},
    bot,
    revision: 1,
    ...overrides,
  }) as Connection;
}

describe("1. Unified Owner Session & Split agentConfigFingerprint Versioning", () => {
  it("maps Paseo UI and authorized owner DM to owner:main while isolating groups & non-owners", () => {
    const unified = makeBotConfig(true);
    assert.equal(
      resolveCanonicalConversationKey(unified, { kind: "ui", rawConversationKey: "playground:main" }),
      OWNER_MAIN_CONVERSATION_KEY,
    );
    assert.equal(
      resolveCanonicalConversationKey(unified, {
        kind: "dm",
        rawConversationKey: "dm:user:owner-u1",
        senderId: "owner-u1",
      }),
      OWNER_MAIN_CONVERSATION_KEY,
    );
    assert.equal(
      resolveCanonicalConversationKey(unified, {
        kind: "dm",
        rawConversationKey: "dm:user:guest-u2",
        senderId: "guest-u2",
      }),
      "dm:user:guest-u2",
      "非主人私聊必须保持独立隔离",
    );
    assert.equal(
      resolveCanonicalConversationKey(unified, {
        kind: "group",
        rawConversationKey: "group:cid-g1",
        senderId: "owner-u1",
      }),
      "group:cid-g1",
      "即使发送者是主人，群聊也必须独立隔离",
    );

    // Legacy default (unifiedOwnerSession=false) stays backward compatible
    const legacy = makeBotConfig(false);
    assert.equal(
      resolveCanonicalConversationKey(legacy, { kind: "ui", rawConversationKey: "playground:main" }),
      "playground:main",
    );
    assert.equal(
      resolveCanonicalConversationKey(legacy, {
        kind: "dm",
        rawConversationKey: "dm:user:owner-u1",
        senderId: "owner-u1",
      }),
      "dm:user:owner-u1",
    );
    assert.equal(botConfigSchema.parse({}).unifiedOwnerSession, false);

    // P0-4 Fail-Closed security: empty operators & empty ownerId MUST NEVER route stranger DMs into owner:main
    const openDmBot = makeBotConfig(true, {
      policy: { ...emptyPolicy(), directMessages: "everyone", operators: [] },
    });
    assert.equal(
      resolveCanonicalConversationKey(openDmBot, {
        kind: "dm",
        rawConversationKey: "dm:user:stranger-999",
        senderId: "stranger-999",
        ownerId: null,
      }),
      "dm:user:stranger-999",
      "未配置 operators 且未配对 ownerId 时，陌生人私聊严禁混入 owner:main",
    );
    assert.equal(
      resolveCanonicalConversationKey(openDmBot, {
        kind: "dm",
        rawConversationKey: "dm:user:paired-owner",
        senderId: "paired-owner",
        ownerId: "paired-owner",
      }),
      OWNER_MAIN_CONVERSATION_KEY,
      "显式匹配已配对 ownerId 时正常映射 owner:main",
    );
  });

  it("includes identity, memory, and knowledge fields in agentConfigFingerprint (P2)", () => {
    const base = makeBotConfig(true);
    const fpBase = computeAgentConfigFingerprint(base, base.target!, null);

    const changedIdentity = makeBotConfig(true, {
      bot: {
        ...base.bot!,
        identity: { ...base.bot!.identity, role: "高级运维架构师" },
      },
    });
    assert.notEqual(computeAgentConfigFingerprint(changedIdentity, changedIdentity.target!, null), fpBase);

    const changedMemory = makeBotConfig(true, {
      bot: {
        ...base.bot!,
        memory: { ...base.bot!.memory, inheritShared: false },
      },
    });
    assert.notEqual(computeAgentConfigFingerprint(changedMemory, changedMemory.target!, null), fpBase);

    const changedKnowledge = makeBotConfig(true, {
      bot: {
        ...base.bot!,
        knowledge: { enabled: true, namespaces: ["ops-runbooks"] },
      },
    });
    assert.notEqual(computeAgentConfigFingerprint(changedKnowledge, changedKnowledge.target!, null), fpBase);
  });

  it("keeps shared butler agent alive when revision bumps for channel/policy edits, and recreates only when agentConfigFingerprint changes", async () => {
    const dir = await mkdtemp(join(tmpdir(), "paseo-unified-fp-"));
    try {
      let createCount = 0;
      const fakeApi = {
        workspaces: {
          ref: (id: string) => ({
            id,
            refresh: async () => ({ id, archivingAt: null, workspaceDirectory: dir }),
            agents: {
              create: async () => {
                createCount += 1;
                const agId = `butler-ag-${createCount}`;
                return {
                  id: agId,
                  refresh: async () => ({
                    agent: { id: agId, workspaceId: id, archivedAt: null, status: "idle" },
                  }),
                };
              },
            },
          }),
        },
        agents: {
          ref: (id: string) => ({
            refresh: async () => ({
              agent: { id, workspaceId: "wks-owner-1", archivedAt: null, status: "idle" },
            }),
          }),
        },
      };

      const router = new Router(async () => fakeApi as unknown as PaseoApi);
      const v1 = makeBotConfig(true, { revision: 1 });
      const state = new StateStore(v1.id, dir);
      await state.load();

      // 1. Initial prepare creates butler-ag-1 with stored agentConfigFingerprint
      const first = await router.prepare(v1, state, OWNER_MAIN_CONVERSATION_KEY, "主会话");
      assert.equal(first.agentId, "butler-ag-1");
      assert.equal(createCount, 1);
      const savedFp = state.get().conversations[OWNER_MAIN_CONVERSATION_KEY]?.agentConfigFingerprint;
      assert.ok(savedFp);

      // 2. Mutate non-agent fields (name, appKey, policy, revision=2) -> fingerprint identical -> MUST NOT destroy/recreate!
      const v2 = makeBotConfig(true, {
        id: v1.id,
        name: "改名后的管家",
        appKey: "rotated-app-key",
        policy: { ...v1.policy, operators: ["owner-u1", "owner-backup"] },
        revision: 2,
      });
      assert.equal(
        computeAgentConfigFingerprint(v1, v1.target!, null),
        computeAgentConfigFingerprint(v2, v2.target!, null),
      );
      const second = await router.prepare(v2, state, OWNER_MAIN_CONVERSATION_KEY, "主会话");
      assert.equal(second.agentId, "butler-ag-1", "改凭据/名称/策略不得销毁共享主会话 Agent");
      assert.equal(createCount, 1);
      assert.equal(state.get().conversations[OWNER_MAIN_CONVERSATION_KEY]?.configRevision, 2);

      // 3. Mutate model/provider (revision=3) -> fingerprint changes -> MUST recreate
      const v3 = makeBotConfig(true, {
        id: v1.id,
        revision: 3,
        target: {
          kind: "workspace",
          workspaceId: "wks-owner-1",
          profile: {
            provider: "antigravity/gemini-4-neon",
            modeId: "full",
            thinkingOptionId: "high",
            systemPrompt: "你是主人的个人管家",
          },
        },
      });
      const third = await router.prepare(v3, state, OWNER_MAIN_CONVERSATION_KEY, "主会话");
      assert.equal(third.agentId, "butler-ag-2", "修改模型配置应重建 Agent");
      assert.equal(createCount, 2);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("2. Native Paseo AgentQueue & /steer preservation", () => {
  it("dispatches directly with activeTurnBehavior=queue even when snapshot.activeTurn is true, while /steer keeps steer", async () => {
    const dir = await mkdtemp(join(tmpdir(), "paseo-native-queue-"));
    const connId = randomUUID();
    const state = new StateStore(connId, dir);
    try {
      await state.load();
      const queue = new AgentQueue();
      const deferred = new DeferredRegistry({ sweep: async () => false });
      const sendCalls: Array<{ text: string; options: Record<string, unknown> }> = [];
      let waitCalls = 0;

      const handle = {
        id: "ag-busy-1",
        async refresh() {
          return {
            agent: {
              id: "ag-busy-1",
              status: "running",
              archivedAt: null,
              activeTurn: { id: "turn-existing" },
              workspaceId: "wks-1",
              cwd: dir,
              pendingPermissions: null,
            },
          };
        },
        async send(text: string, options: Record<string, unknown>) {
          sendCalls.push({ text, options });
        },
        async waitForFinish() {
          waitCalls += 1;
          return { status: "idle", final: null, error: null, lastMessage: "排队执行完毕" };
        },
        timeline: {
          refetch: async () => ({ epoch: "e1", entries: [], error: null }),
          subscribe: () => Object.assign(() => {}, { ready: Promise.resolve() }),
        },
      };

      const sent: OutboundText[] = [];
      const adapter: ChannelAdapter = {
        channel: "yach",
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
        async start() {},
        async stop() {},
        async sendText(out): Promise<SendResult> {
          sent.push(out);
          return { messageId: `m-${sent.length}` };
        },
      };

      const config = makeBotConfig(true, {
        id: connId,
        target: { kind: "agent", agentId: "ag-busy-1", sharedHistory: true },
      });

      const bridge = new Bridge(
        {
          connectionId: connId,
          config: () => config,
          adapter: () => adapter,
          state,
          queue,
          daemon: async () => ({ agents: { ref: () => handle } }) as unknown as PaseoApi,
          settings: async () => imSettings.schema.parse({}),
          deferred: { track: (id) => deferred.track(id), resolve: (id) => deferred.resolve(id) },
          signal: new AbortController().signal,
          log: () => {},
        },
        new Router(async () => ({ agents: { ref: () => handle } }) as unknown as PaseoApi),
      );

      await bridge.handle({
        channel: "yach",
        connectionId: connId,
        kind: "dm",
        chatId: "user:owner-u1",
        senderId: "owner-u1",
        messageId: "msg-queue-1",
        timestamp: Date.now(),
        text: "帮我查下状态",
        trigger: { mention: false, replyToBot: false, command: false },
      });
      await queue.idle();
      deferred.stop();

      assert.equal(sendCalls.length, 1);
      assert.equal(waitCalls, 1, "发送前严禁额外调用 waitForFinish 轮询，仅发送后等待一次");
      assert.equal(sendCalls[0]!.options.activeTurnBehavior, "queue");
      assert.ok(String(sendCalls[0]!.options.messageId).startsWith("im:"), "IM 消息必须带 im: 溯源前缀");
      // Conversation mapped to owner:main
      assert.equal(state.get().conversations[OWNER_MAIN_CONVERSATION_KEY]?.agentId, "ag-busy-1");

      // Explicit /steer while an active turn is running uses activeTurnBehavior: "steer"
      let releaseTurn!: () => void;
      const slowHandle = {
        ...handle,
        async waitForFinish() {
          await new Promise<void>((resolve) => {
            releaseTurn = resolve;
          });
          return { status: "idle", final: null, error: null, lastMessage: "插话已生效" };
        },
      };
      const steerBridge = new Bridge(
        {
          connectionId: connId,
          config: () => config,
          adapter: () => adapter,
          state,
          queue,
          daemon: async () => ({ agents: { ref: () => slowHandle } }) as unknown as PaseoApi,
          settings: async () => imSettings.schema.parse({}),
          deferred: { track: () => {}, resolve: () => {} },
          signal: new AbortController().signal,
          log: () => {},
        },
        new Router(async () => ({ agents: { ref: () => slowHandle } }) as unknown as PaseoApi),
      );

      await steerBridge.handle({
        channel: "yach",
        connectionId: connId,
        kind: "dm",
        chatId: "user:owner-u1",
        senderId: "owner-u1",
        messageId: "msg-slow-1",
        timestamp: Date.now(),
        text: "长任务开始",
        trigger: { mention: false, replyToBot: false, command: false },
      });
      await new Promise((r) => setTimeout(r, 30));
      await steerBridge.handle({
        channel: "yach",
        connectionId: connId,
        kind: "dm",
        chatId: "user:owner-u1",
        senderId: "owner-u1",
        messageId: "msg-steer-1",
        timestamp: Date.now(),
        text: "/steer 改成只看今天",
        trigger: { mention: false, replyToBot: false, command: true },
      });
      releaseTurn();
      await queue.idle();

      const steerCall = sendCalls.find((c) => c.text.includes("改成只看今天"));
      assert.ok(steerCall, "/steer 应实时发送");
      assert.equal(steerCall!.options.activeTurnBehavior, "steer");
    } finally {
      await state.drain();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("3. StreamRelay 3-State Anchoring (waiting_anchor -> capturing -> sealed)", () => {
  it("drops pre-anchor stale turn output, captures only anchored turn, and seals on next user_message", async () => {
    const pushed: string[] = [];
    const boundTurns: string[] = [];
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
      async sendText() {
        return {};
      },
      async streamStart() {
        return { streamId: "s-anchor" };
      },
      async streamContent(_id, delta) {
        pushed.push(delta);
      },
      async streamFinish() {
        return { messageId: "s-anchor" };
      },
    };

    const sink = createProgressSink(adapter, "user:owner", undefined, () => {});
    await sink.start();

    let listener: ((ev: unknown) => void) | null = null;
    const emit = (ev: unknown) => {
      listener?.(ev);
    };
    const handle = {
      id: "ag-anchor",
      timeline: {
        subscribe(cb: (ev: unknown) => void) {
          listener = cb;
          return Object.assign(() => {
            listener = null;
          }, { ready: Promise.resolve() });
        },
      },
    } as unknown as PaseoAgentHandle;

    const anchorId = taggedMessageIdentity("im", "conn1234", "msg-target");
    const relay = await attachTimelineStreamRelay(handle, sink, new AbortController().signal, {
      anchorMessageId: anchorId,
      flushIntervalMs: 10,
      flushMinChars: 1,
      onTurnBound: (tid) => boundTurns.push(tid),
    });

    assert.equal(relay.phase(), "waiting_anchor");
    relay.arm();

    // 1. Stale events from previous Paseo UI turn MUST be dropped while waiting_anchor
    emit({
      event: { type: "timeline", turnId: "turn-prev", item: { type: "assistant_message", text: "上一回合残留文本" } },
    });
    emit({
      event: { type: "timeline", turnId: "turn-prev", item: { type: "tool_call", name: "bash" } },
    });
    assert.equal(relay.phase(), "waiting_anchor");

    // 2. Anchor user_message arrives -> transitions to capturing and binds turnId
    emit({
      event: {
        type: "timeline",
        turnId: "turn-mine",
        seqEnd: 10,
        item: { type: "user_message", messageId: anchorId, text: "我的问题" },
      },
    });
    assert.equal(relay.phase(), "capturing");
    assert.equal(relay.boundTurnId(), "turn-mine");
    assert.deepEqual(boundTurns, ["turn-mine"]);

    // 3. Target turn assistant output is captured
    emit({
      event: {
        type: "timeline",
        turnId: "turn-mine",
        seqEnd: 11,
        item: { type: "assistant_message", text: "本回合正确回答" },
      },
    });

    // 4. Next user_message from Paseo UI arrives -> immediately seals relay!
    emit({
      event: {
        type: "timeline",
        turnId: "turn-next",
        seqEnd: 12,
        item: { type: "user_message", messageId: "paseo-ui-uuid-next", text: "UI 下一问" },
      },
    });
    assert.equal(relay.phase(), "sealed");

    // 5. Subsequent turn output MUST NOT leak into IM stream
    emit({
      event: {
        type: "timeline",
        turnId: "turn-next",
        seqEnd: 13,
        item: { type: "assistant_message", text: "绝不应串线的下回合回答" },
      },
    });

    await relay.finalize();
    const combined = pushed.join("");
    assert.equal(combined, "本回合正确回答");
    assert.equal(combined.includes("残留"), false);
    assert.equal(combined.includes("串线"), false);
    assert.equal(isSilentControlToken("NO_REPLY"), true);
  });

  it("recovers anchor immediately on syncAnchorFromTimeline / subscription_restored without deadlocking waiting_anchor (P0-7)", async () => {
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
      async sendText() {
        return {};
      },
      async streamStart() {
        return { streamId: "s-recover" };
      },
      async streamContent(_id, delta) {
        pushed.push(delta);
      },
      async streamFinish() {
        return { messageId: "s-recover" };
      },
    };
    const sink = createProgressSink(adapter, "user:owner", undefined, () => {});
    await sink.start();

    const anchorId = taggedMessageIdentity("im", "conn9999", "msg-resumed");
    let listener: ((ev: unknown) => void) | null = null;
    const emitRecover = (ev: unknown) => {
      listener?.(ev);
    };
    const handle = {
      id: "ag-recover",
      timeline: {
        refetch: async () => ({
          epoch: "e2",
          entries: [
            { turnId: "turn-resumed", seqEnd: 5, item: { type: "user_message", messageId: anchorId, text: "恢复问句" } },
          ],
        }),
        subscribe(cb: (ev: unknown) => void) {
          listener = cb;
          return Object.assign(() => {
            listener = null;
          }, { ready: Promise.resolve() });
        },
      },
    } as unknown as PaseoAgentHandle;

    const relay = await attachTimelineStreamRelay(handle, sink, new AbortController().signal, {
      anchorMessageId: anchorId,
      flushIntervalMs: 10,
      flushMinChars: 1,
    });
    relay.arm();
    assert.equal(relay.phase(), "waiting_anchor");

    // Simulate reconnect event triggering automatic timeline anchor recovery
    emitRecover({ type: "subscription_restored" });
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(relay.phase(), "capturing", "重连恢复必须回查 timeline 切入 capturing 避免永久死锁");
    assert.equal(relay.boundTurnId(), "turn-resumed");

    emitRecover({
      event: {
        type: "timeline",
        turnId: "turn-resumed",
        item: { type: "assistant_message", text: "恢复后的流式输出" },
      },
    });
    await relay.finalize();
    assert.equal(pushed.join(""), "恢复后的流式输出");
  });

  it("waits past a preceding UI turn's idle completion until the queued IM anchored turn actually completes (P0-7)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "paseo-queued-turn-"));
    const connId = randomUUID();
    const state = new StateStore(connId, dir);
    try {
      await state.load();
      const queue = new AgentQueue();
      const sent: OutboundText[] = [];
      let waitRound = 0;
      let capturedMsgId = "";

      const handle = {
        id: "ag-q-turn",
        async refresh() {
          return {
            agent: {
              id: "ag-q-turn",
              status: "running",
              archivedAt: null,
              activeTurn: { id: "turn-ui-prev" },
              workspaceId: "wks-1",
              cwd: dir,
              pendingPermissions: null,
            },
          };
        },
        async send(_text: string, opts: { messageId?: string }) {
          capturedMsgId = opts.messageId ?? "";
        },
        async waitForFinish() {
          waitRound += 1;
          if (waitRound === 1) {
            return { status: "idle", final: null, error: null, lastMessage: "UI 上一回合的回复（不应发给 IM）" };
          }
          return { status: "idle", final: null, error: null, lastMessage: "IM 排队回合的真正回答" };
        },
        timeline: {
          refetch: async () => {
            if (waitRound === 1) {
              return {
                epoch: "e1",
                entries: [
                  { turnId: "turn-ui-prev", seqEnd: 1, item: { type: "user_message", messageId: "ui-1", text: "ui" } },
                  {
                    turnId: "turn-ui-prev",
                    seqEnd: 2,
                    item: { type: "assistant_message", text: "UI 上一回合的回复（不应发给 IM）" },
                  },
                ],
                error: null,
              };
            }
            return {
              epoch: "e1",
              entries: [
                { turnId: "turn-ui-prev", seqEnd: 1, item: { type: "user_message", messageId: "ui-1", text: "ui" } },
                {
                  turnId: "turn-ui-prev",
                  seqEnd: 2,
                  item: { type: "assistant_message", text: "UI 上一回合的回复（不应发给 IM）" },
                },
                { turnId: "turn-im-mine", seqEnd: 3, item: { type: "user_message", messageId: capturedMsgId, text: "im" } },
                {
                  turnId: "turn-im-mine",
                  seqEnd: 4,
                  item: { type: "assistant_message", text: "IM 排队回合的真正回答" },
                },
              ],
              error: null,
            };
          },
          subscribe: () => Object.assign(() => {}, { ready: Promise.resolve() }),
        },
      };

      const adapter: ChannelAdapter = {
        channel: "yach",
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
        async start() {},
        async stop() {},
        async sendText(out): Promise<SendResult> {
          sent.push(out);
          return { messageId: `m-${sent.length}` };
        },
      };
      const config = makeBotConfig(true, {
        id: connId,
        target: { kind: "agent", agentId: "ag-q-turn", sharedHistory: true },
      });
      const bridge = new Bridge(
        {
          connectionId: connId,
          config: () => config,
          adapter: () => adapter,
          state,
          queue,
          daemon: async () => ({ agents: { ref: () => handle } }) as unknown as PaseoApi,
          settings: async () => imSettings.schema.parse({}),
          deferred: { track: () => {}, resolve: () => {} },
          signal: new AbortController().signal,
          log: () => {},
        },
        new Router(async () => ({ agents: { ref: () => handle } }) as unknown as PaseoApi),
      );

      await bridge.handle({
        channel: "yach",
        connectionId: connId,
        kind: "dm",
        chatId: "user:owner-u1",
        senderId: "owner-u1",
        messageId: "msg-im-queued-99",
        timestamp: Date.now(),
        text: "我的 IM 问题",
        trigger: { mention: false, replyToBot: false, command: false },
      });
      await queue.idle();

      assert.equal(waitRound, 2, "前序 UI 回合结束时必须继续等待 IM 锚定回合完成");
      assert.equal(sent.length, 1);
      assert.ok(sent[0]!.text.includes("IM 排队回合的真正回答"));
      assert.equal(sent[0]!.text.includes("UI 上一回合"), false);

      // P1-2 + P2-6 regression: anchor user_message IS already in timeline with ONLY a tool-image entry (0 real assistant text)
      // while waitForFinish #1 returns UI's stale lastMessage -> MUST stay pending_turn, wait for real IM text, filter tool-image,
      // and NEVER fall back to UI's stale lastMessage!
      let roundB = 0;
      let capturedMsgIdB = "";
      const sentB: OutboundText[] = [];
      const handleB = {
        ...handle,
        id: "ag-q-anchor-empty",
        async send(_text: string, opts: { messageId?: string }) {
          capturedMsgIdB = opts.messageId ?? "";
        },
        async waitForFinish() {
          roundB += 1;
          if (roundB === 1) {
            return { status: "idle", final: null, error: null, lastMessage: "UI 旧回复绝不可泄露" };
          }
          return { status: "idle", final: null, error: null, lastMessage: "真正 IM 回答" };
        },
        timeline: {
          refetch: async () => {
            if (roundB === 1) {
              return {
                epoch: "e2",
                entries: [
                  { turnId: "t-im-b", seqEnd: 10, item: { type: "user_message", messageId: capturedMsgIdB, text: "q" } },
                  { turnId: "t-im-b", seqEnd: 11, item: { type: "assistant_message", messageId: "tool-image:1", text: "[img]" } },
                ],
                error: null,
              };
            }
            return {
              epoch: "e2",
              entries: [
                { turnId: "t-im-b", seqEnd: 10, item: { type: "user_message", messageId: capturedMsgIdB, text: "q" } },
                { turnId: "t-im-b", seqEnd: 11, item: { type: "assistant_message", messageId: "tool-image:1", text: "[img]" } },
                { turnId: "t-im-b", seqEnd: 12, item: { type: "assistant_message", text: "真正 IM 回答" } },
              ],
              error: null,
            };
          },
          subscribe: () => Object.assign(() => {}, { ready: Promise.resolve() }),
        },
      };
      const adapterB: ChannelAdapter = {
        ...adapter,
        async sendText(out): Promise<SendResult> {
          sentB.push(out);
          return { messageId: `mb-${sentB.length}` };
        },
      };
      const configB = makeBotConfig(true, {
        id: connId,
        target: { kind: "agent", agentId: "ag-q-anchor-empty", sharedHistory: true },
      });
      const bridgeB = new Bridge(
        {
          connectionId: connId,
          config: () => configB,
          adapter: () => adapterB,
          state,
          queue,
          daemon: async () => ({ agents: { ref: () => handleB } }) as unknown as PaseoApi,
          settings: async () => imSettings.schema.parse({}),
          deferred: { track: () => {}, resolve: () => {} },
          signal: new AbortController().signal,
          log: () => {},
        },
        new Router(async () => ({ agents: { ref: () => handleB } }) as unknown as PaseoApi),
      );
      await bridgeB.handle({
        channel: "yach",
        connectionId: connId,
        kind: "dm",
        chatId: "user:owner-u1",
        senderId: "owner-u1",
        messageId: "msg-im-anchor-empty-1",
        timestamp: Date.now(),
        text: "带截图的排队问题",
        trigger: { mention: false, replyToBot: false, command: false },
      });
      await queue.idle();
      assert.equal(roundB, 2, "anchor 已入时间线但尚无有效助手回复时必须判定 pending_turn 继续等待");
      assert.equal(sentB.length, 1);
      assert.equal(sentB[0]!.text, "真正 IM 回答");
      assert.equal(sentB[0]!.text.includes("[img]"), false);

      // P1-2 regression: when all retries still only show pending_turn, MUST hand off to deferred instead of leaking stale UI lastMessage
      const trackedDeferred: string[] = [];
      const sentExhausted: OutboundText[] = [];
      let exhaustedWaits = 0;
      const handleExhausted = {
        ...handle,
        id: "ag-q-exhausted",
        async send() {},
        async waitForFinish() {
          exhaustedWaits += 1;
          await new Promise((r) => setTimeout(r, 205));
          return { status: "idle", final: null, error: null, lastMessage: "严禁泄露的 UI 旧答案" };
        },
        timeline: {
          refetch: async () => ({
            epoch: "e3",
            entries: [
              { turnId: "t-ui-only", seqEnd: 1, item: { type: "user_message", messageId: "ui-other", text: "ui" } },
              { turnId: "t-ui-only", seqEnd: 2, item: { type: "assistant_message", text: "严禁泄露的 UI 旧答案" } },
            ],
            error: null,
          }),
          subscribe: () => Object.assign(() => {}, { ready: Promise.resolve() }),
        },
      };
      const adapterExhausted: ChannelAdapter = {
        ...adapter,
        async sendText(out): Promise<SendResult> {
          sentExhausted.push(out);
          return { messageId: `me-${sentExhausted.length}` };
        },
      };
      const configEx = makeBotConfig(true, {
        id: connId,
        target: { kind: "agent", agentId: "ag-q-exhausted", sharedHistory: true },
      });
      const bridgeEx = new Bridge(
        {
          connectionId: connId,
          config: () => configEx,
          adapter: () => adapterExhausted,
          state,
          queue,
          daemon: async () => ({ agents: { ref: () => handleExhausted } }) as unknown as PaseoApi,
          settings: async () => imSettings.schema.parse({}),
          deferred: {
            track: (id) => trackedDeferred.push(id),
            resolve: () => {},
          },
          signal: new AbortController().signal,
          log: () => {},
        },
        new Router(async () => ({ agents: { ref: () => handleExhausted } }) as unknown as PaseoApi),
      );
      await bridgeEx.handle({
        channel: "yach",
        connectionId: connId,
        kind: "dm",
        chatId: "user:owner-u1",
        senderId: "owner-u1",
        messageId: "msg-im-exhausted-1",
        timestamp: Date.now(),
        text: "超时排队消息",
        trigger: { mention: false, replyToBot: false, command: false },
      });
      await queue.idle();
      assert.equal(exhaustedWaits, 8);
      assert.equal(trackedDeferred.includes("msg-im-exhausted-1"), true, "重试耗尽必须转延迟恢复");
      assert.equal(
        sentExhausted.some((m) => m.text.includes("严禁泄露")),
        false,
        "重试耗尽绝不允许回退发送上一回合的 result.lastMessage",
      );
    } finally {
      await state.drain();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("4. Global HITL Pending Permissions Atomic Claim (Cross-Surface Race Elimination)", () => {
  it("prevents IM text approval from double-responding once Paseo UI resolves via agent.permission.after", async () => {
    const dir = await mkdtemp(join(tmpdir(), "paseo-hitl-atomic-"));
    const db = new RuntimeDb(join(dir, "runtime.sqlite"));
    try {
      const connId = randomUUID();
      const state = new StateStore(connId, dir);
      await state.load();
      const respondCalls: unknown[] = [];
      const sentTexts: string[] = [];

      const config = makeBotConfig(true, { id: connId });
      const adapter: ChannelAdapter = {
        channel: "yach",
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
        async start() {},
        async stop() {},
        async sendText(out): Promise<SendResult> {
          sentTexts.push(out.text);
          return { messageId: `m-${sentTexts.length}` };
        },
      };

      const bridge = new Bridge(
        {
          connectionId: connId,
          config: () => config,
          adapter: () => adapter,
          state,
          queue: new AgentQueue(),
          daemon: async () =>
            ({
              agents: {
                ref: () => ({
                  respondToPermission: async (arg: unknown) => {
                    respondCalls.push(arg);
                  },
                }),
              },
            }) as unknown as PaseoApi,
          settings: async () => imSettings.schema.parse({}),
          deferred: { track: () => {}, resolve: () => {} },
          signal: new AbortController().signal,
          log: () => {},
          runtimeDb: db,
        },
        new Router(async () => ({}) as PaseoApi),
      );

      const now = Date.now();
      const expiresAt = now + 60_000;
      db.upsertPendingPermission({
        agentId: "ag-hitl-1",
        requestId: "req-hitl-1",
        code: "AA11BB",
        botId: connId,
        chatId: "user:owner-u1",
        conversationKey: OWNER_MAIN_CONVERSATION_KEY,
        operationLabel: "run bash",
        riskLevel: "high",
        createdAt: now,
        expiresAt,
      });
      await state.mutate((draft) => {
        draft.pendingPermissions.AA11BB = {
          code: "AA11BB",
          requestId: "req-hitl-1",
          agentId: "ag-hitl-1",
          chatId: "user:owner-u1",
          conversationKey: OWNER_MAIN_CONVERSATION_KEY,
          operationLabel: "run bash",
          riskLevel: "high",
          createdAt: now,
          expiresAt,
        };
      });

      // Paseo UI resolves first -> atomic claim succeeds once
      const firstClaim = db.resolvePendingPermissionAtomically("ag-hitl-1", "req-hitl-1", "paseo-ui");
      assert.equal(firstClaim.claimed, true);
      const secondClaim = db.resolvePendingPermissionAtomically("ag-hitl-1", "req-hitl-1", "im-text");
      assert.equal(secondClaim.claimed, false);

      // Even before state.json catches up, IM text reply hits atomic SQLite check and MUST NOT call respondToPermission
      await bridge.handle({
        channel: "yach",
        connectionId: connId,
        kind: "dm",
        chatId: "user:owner-u1",
        senderId: "owner-u1",
        messageId: "msg-approve-late",
        timestamp: Date.now(),
        text: "允许 #AA11BB",
        trigger: { mention: false, replyToBot: false, command: false },
      });

      assert.equal(respondCalls.length, 0, "已被另一端处理的审批严禁重复调用 respondToPermission");
      assert.ok(sentTexts.some((t) => t.includes("已在另一端处理完成")));
      assert.equal(state.get().pendingPermissions.AA11BB, undefined);
    } finally {
      db.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("rolls back pending_permissions from resolving -> pending on respondToPermission failure so retry succeeds (P1-5)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "paseo-hitl-rollback-"));
    const db = new RuntimeDb(join(dir, "runtime.sqlite"));
    const connId = randomUUID();
    const state = new StateStore(connId, dir);
    try {
      await state.load();
      let attempts = 0;
      const sentTexts: string[] = [];

      const config = makeBotConfig(true, { id: connId });
      const adapter: ChannelAdapter = {
        channel: "yach",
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
        async start() {},
        async stop() {},
        async sendText(out): Promise<SendResult> {
          sentTexts.push(out.text);
          return { messageId: `m-${sentTexts.length}` };
        },
      };

      const bridge = new Bridge(
        {
          connectionId: connId,
          config: () => config,
          adapter: () => adapter,
          state,
          queue: new AgentQueue(),
          daemon: async () =>
            ({
              agents: {
                ref: () => ({
                  respondToPermission: async () => {
                    attempts += 1;
                    if (attempts === 1) throw new Error("transient daemon timeout");
                  },
                }),
              },
            }) as unknown as PaseoApi,
          settings: async () => imSettings.schema.parse({}),
          deferred: { track: () => {}, resolve: () => {} },
          signal: new AbortController().signal,
          log: () => {},
          runtimeDb: db,
        },
        new Router(async () => ({}) as PaseoApi),
      );

      const now = Date.now();
      const expiresAt = now + 60_000;
      db.upsertPendingPermission({
        agentId: "ag-hitl-rb",
        requestId: "req-hitl-rb",
        code: "RB22CC",
        botId: connId,
        chatId: "user:owner-u1",
        conversationKey: OWNER_MAIN_CONVERSATION_KEY,
        operationLabel: "deploy",
        riskLevel: "high",
        createdAt: now,
        expiresAt,
      });
      await state.mutate((draft) => {
        draft.pendingPermissions.RB22CC = {
          code: "RB22CC",
          requestId: "req-hitl-rb",
          agentId: "ag-hitl-rb",
          chatId: "user:owner-u1",
          conversationKey: OWNER_MAIN_CONVERSATION_KEY,
          operationLabel: "deploy",
          riskLevel: "high",
          createdAt: now,
          expiresAt,
        };
      });

      // Attempt 1 throws -> SQLite record MUST roll back to "pending" (not locked in "resolved"/"resolving")
      await bridge.handle({
        channel: "yach",
        connectionId: connId,
        kind: "dm",
        chatId: "user:owner-u1",
        senderId: "owner-u1",
        messageId: "msg-rb-1",
        timestamp: Date.now(),
        text: "允许 #RB22CC",
        trigger: { mention: false, replyToBot: false, command: false },
      });
      assert.equal(attempts, 1);
      assert.equal(db.getPendingPermissionByRequest("ag-hitl-rb", "req-hitl-rb")?.status, "pending");

      // Attempt 2 succeeds -> commits "resolved" and cleans up state.json
      await bridge.handle({
        channel: "yach",
        connectionId: connId,
        kind: "dm",
        chatId: "user:owner-u1",
        senderId: "owner-u1",
        messageId: "msg-rb-2",
        timestamp: Date.now(),
        text: "允许 #RB22CC",
        trigger: { mention: false, replyToBot: false, command: false },
      });
      assert.equal(attempts, 2);
      assert.equal(db.getPendingPermissionByRequest("ag-hitl-rb", "req-hitl-rb")?.status, "resolved");
      assert.equal(state.get().pendingPermissions.RB22CC, undefined);

      // P2-4 regression: active `resolving` (<30s) replies "正在处理中" & preserves state.json;
      // stale `resolving` (>30s) is automatically reclaimed by beginResolvePendingPermission
      const t0 = Date.now();
      db.upsertPendingPermission({
        agentId: "ag-hitl-stale",
        requestId: "req-hitl-stale",
        code: "ST33DD",
        botId: connId,
        chatId: "user:owner-u1",
        conversationKey: OWNER_MAIN_CONVERSATION_KEY,
        operationLabel: "restart",
        riskLevel: "high",
        createdAt: t0,
        expiresAt: t0 + 120_000,
      });
      await state.mutate((draft) => {
        draft.pendingPermissions.ST33DD = {
          code: "ST33DD",
          requestId: "req-hitl-stale",
          agentId: "ag-hitl-stale",
          chatId: "user:owner-u1",
          conversationKey: OWNER_MAIN_CONVERSATION_KEY,
          operationLabel: "restart",
          riskLevel: "high",
          createdAt: t0,
          expiresAt: t0 + 120_000,
        };
      });
      const firstClaim = db.beginResolvePendingPermission("ag-hitl-stale", "req-hitl-stale", "worker-1", t0);
      assert.equal(firstClaim.claimed, true);

      // Concurrent text reply while still resolving (<30s) MUST preserve state.json and tell user it's processing
      await bridge.handle({
        channel: "yach",
        connectionId: connId,
        kind: "dm",
        chatId: "user:owner-u1",
        senderId: "owner-u1",
        messageId: "msg-inflight-1",
        timestamp: Date.now(),
        text: "允许 #ST33DD",
        trigger: { mention: false, replyToBot: false, command: false },
      });
      assert.ok(sentTexts.some((t) => t.includes("正在处理中")));
      assert.ok(state.get().pendingPermissions.ST33DD, "正在处理中时不得过早删除 state.json 中的审批记录");

      // After 31s stale resolving timeout, a fresh claim reclaims cleanly
      const reclaimed = db.beginResolvePendingPermission("ag-hitl-stale", "req-hitl-stale", "worker-2", t0 + 31_000);
      assert.equal(reclaimed.claimed, true, "超过 30s 的僵尸 resolving 必须允许超时回收");
    } finally {
      await state.drain();
      db.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("5. Origin-Aware agent.turn.after Anti-Echo & Outbox Relay", () => {
  it("parses semantic origin prefixes accurately and suppresses im/paseo-ui while delivering wake/schedule/webhook once", async () => {
    assert.equal(parseTurnOriginFromMessageId(taggedMessageIdentity("im", "c1", "m1")), "im");
    assert.equal(parseTurnOriginFromMessageId(taggedMessageIdentity("wake", "c1", "e1")), "wake");
    assert.equal(parseTurnOriginFromMessageId(taggedMessageIdentity("schedule", "c1", "s1")), "schedule");
    assert.equal(parseTurnOriginFromMessageId(taggedMessageIdentity("webhook", "c1", "w1")), "webhook");
    assert.equal(parseTurnOriginFromMessageId("550e8400-e29b-41d4-a716-446655440000"), "paseo-ui");
    assert.equal(parseTurnOriginFromMessageId(null), "paseo-ui");

    const dir = await mkdtemp(join(tmpdir(), "paseo-origin-relay-"));
    const manager = new Manager(dir, dir);
    try {
      const botId = randomUUID();
      const conn = makeBotConfig(true, { id: botId });
      await manager.registry.add(conn);

      const state = new StateStore(botId, join(dir, "connections", botId));
      await state.load();
      await state.mutate((draft) => {
        draft.ownerChatId = "user:owner-u1";
        draft.conversations[OWNER_MAIN_CONVERSATION_KEY] = {
          title: "主会话",
          agentId: "butler-agent-1",
          workspaceId: "wks-owner-1",
          configRevision: 1,
          agentConfigFingerprint: "fp1",
          sessionNonce: 0,
          updatedAt: Date.now(),
        };
      });

      const delivered: Array<{ chatId: string; text: string }> = [];
      const fakeAdapter: ChannelAdapter = {
        channel: "yach",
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
        async start() {},
        async stop() {},
        async sendText(out): Promise<SendResult> {
          delivered.push({ chatId: out.chatId, text: out.text });
          return { messageId: `im-out-${delivered.length}` };
        },
      };

      // Inject active healthy connection into Manager internals for focused hook testing
      const m = manager as unknown as {
        active: Map<string, unknown>;
        ready: Set<string>;
      };
      m.active.set(botId, {
        adapter: fakeAdapter,
        bridge: null,
        state,
        controller: new AbortController(),
        startTask: Promise.resolve(),
        orphansResumed: true,
      });
      m.ready.add(botId);

      const makeTimelineApi = (userMsgId: string, replyText: string, turnId: string) =>
        ({
          agents: {
            ref: () => ({
              timeline: {
                refetch: async () => ({
                  epoch: "e1",
                  entries: [
                    { turnId, seqEnd: 1, item: { type: "user_message", messageId: userMsgId, text: "input" } },
                    { turnId, seqEnd: 2, item: { type: "assistant_message", text: replyText } },
                  ],
                }),
              },
            }),
          },
        }) as unknown as PaseoApi;

      const hookAgent = { id: "butler-agent-1", workspaceId: "wks-owner-1", cwd: dir };

      // Case A: origin === "im" -> MUST NOT echo back to IM
      await manager.onAgentTurnAfter(
        { agent: hookAgent, turnId: "t-im-1", outcome: { kind: "completed" } },
        makeTimelineApi(taggedMessageIdentity("im", botId, "m1"), "已处理完毕", "t-im-1"),
      );
      assert.equal(delivered.length, 0, "im 来源回合严禁复推产生回声");

      // Case B: origin === "paseo-ui" -> silent by default
      await manager.onAgentTurnAfter(
        { agent: hookAgent, turnId: "t-ui-1", outcome: { kind: "completed" } },
        makeTimelineApi("ui-plain-uuid-1", "UI 直接回复", "t-ui-1"),
      );
      assert.equal(delivered.length, 0, "paseo-ui 来源默认静默不推 IM");

      // Case C: origin === "wake" with silent control token -> suppressed
      for (const token of ["HEARTBEAT_OK", "CARD_SENT", "NO_REPLY"]) {
        await manager.onAgentTurnAfter(
          { agent: hookAgent, turnId: `t-silent-${token}`, outcome: { kind: "completed" } },
          makeTimelineApi(taggedMessageIdentity("wake", botId, token), token, `t-silent-${token}`),
        );
      }
      assert.equal(delivered.length, 0, "静默控制词不得推送给主人");

      // Case D: origin === "wake" with real summary -> DLP + UnifiedOutbox + delivered once (idempotent!)
      const wakeApi = makeTimelineApi(
        taggedMessageIdentity("wake", botId, "diag-1"),
        "Worker 诊断完成：已定位配置缺失并建议修复。",
        "t-wake-1",
      );
      await manager.onAgentTurnAfter({ agent: hookAgent, turnId: "t-wake-1", outcome: { kind: "completed" } }, wakeApi);
      await manager.onAgentTurnAfter({ agent: hookAgent, turnId: "t-wake-1", outcome: { kind: "completed" } }, wakeApi);

      assert.equal(delivered.length, 1, "wake 溯源回合应通过 Outbox 精准投递一次且防重");
      assert.equal(delivered[0]!.chatId, "user:owner-u1");
      assert.ok(delivered[0]!.text.includes("Worker 诊断完成"));

      // Case E (P1-4): Filters internal tool image messages & extracts exact turnId from multi-turn tail
      const multiTurnApi = {
        agents: {
          ref: () => ({
            timeline: {
              refetch: async () => ({
                epoch: "e2",
                entries: [
                  { turnId: "t-wake-2", seqEnd: 10, item: { type: "user_message", messageId: taggedMessageIdentity("wake", botId, "diag-2"), text: "in" } },
                  { turnId: "t-wake-2", seqEnd: 11, item: { type: "assistant_message", messageId: "tool-image:1", text: "[internal screenshot]" } },
                  { turnId: "t-wake-2", seqEnd: 12, item: { type: "assistant_message", text: "精确匹配 Turn 2 结论" } },
                  { turnId: "t-ui-3", seqEnd: 13, item: { type: "user_message", messageId: "ui-3", text: "newer ui" } },
                  { turnId: "t-ui-3", seqEnd: 14, item: { type: "assistant_message", text: "不应混入的 Turn 3" } },
                ],
              }),
            },
          }),
        },
      } as unknown as PaseoApi;
      await manager.onAgentTurnAfter({ agent: hookAgent, turnId: "t-wake-2", outcome: { kind: "completed" } }, multiTurnApi);
      assert.equal(delivered.length, 2);
      assert.equal(delivered[1]!.text, "精确匹配 Turn 2 结论");

      // Case F (P1-4): Failed delivery MUST NOT lock turn_relay as "delivered", allowing retry after channel recovers
      m.ready.delete(botId);
      const retryApi = makeTimelineApi(
        taggedMessageIdentity("wake", botId, "diag-fail-retry"),
        "通道恢复后应成功送达的消息",
        "t-wake-retry",
      );
      await manager.onAgentTurnAfter({ agent: hookAgent, turnId: "t-wake-retry", outcome: { kind: "completed" } }, retryApi);
      assert.equal(manager.runtimeDb.getTurnRelay("butler-agent-1", "t-wake-retry")?.status, "failed");

      m.ready.add(botId);
      await manager.onAgentTurnAfter({ agent: hookAgent, turnId: "t-wake-retry", outcome: { kind: "completed" } }, retryApi);
      assert.equal(manager.runtimeDb.getTurnRelay("butler-agent-1", "t-wake-retry")?.status, "delivered");
      assert.equal(delivered.length, 3);
      assert.ok(delivered[2]!.text.includes("通道恢复后应成功送达的消息"));

      // Case G (P1-4): Lazy-loads butler state from disk after restart when `active` & `loadedStates` are empty
      const coldManager = new Manager(dir, dir);
      try {
        await coldManager.registry.load();
        // Persist state.json into temp root where coldManager loads from
        await mkdir(join(dir, "connections", botId), { recursive: true });
        await state.mutate((draft) => {
          draft.conversations[OWNER_MAIN_CONVERSATION_KEY]!.updatedAt = Date.now();
        });
        const coldApi = makeTimelineApi(
          taggedMessageIdentity("im", botId, "cold-im"),
          "重启后识别的 im 回合",
          "t-cold-im",
        );
        await coldManager.onAgentTurnAfter({ agent: hookAgent, turnId: "t-cold-im", outcome: { kind: "completed" } }, coldApi);
        assert.equal(
          coldManager.runtimeDb.getTurnRelay("butler-agent-1", "t-cold-im")?.status,
          "suppressed",
          "重启初期内存未热身时也必须惰性加载管家状态并识别主会话防回声",
        );
      } finally {
        await coldManager.stop();
      }
    } finally {
      await manager.stop();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
