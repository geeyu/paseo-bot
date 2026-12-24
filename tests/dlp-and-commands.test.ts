import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { isValidCnIdCard, redactOutboundText, redactStreamChunkSync } from "../server/dlp.ts";
import { Bridge, parseControlCommand } from "../server/bridge.ts";
import { AgentQueue } from "../server/queue.ts";
import { Router } from "../server/routing.ts";
import { StateStore } from "../server/state-store.ts";
import type { Connection } from "../shared/config.ts";
import type { ChannelAdapter } from "../server/channels/types.ts";

describe("DLP outbound redaction gateway", () => {
  it("redacts secrets via @secretlint/core + domain rules while keeping safe text intact", async () => {
    const sample = [
      "订单 261215200258120235 共 3900 分",
      "ghp_1234567890abcdef1234567890abcdef1234",
      "AKIAIOSFODNN7EXAMPLE",
      "LTAI5tAbCdEfGhIjKlMnOpQr",
      "kw_abcdef1234567890abcdef",
      "sk-proj-abcdefghijklmnopqrstuvwxyz123456",
      "Authorization: Bearer super_secret_token_value_9999",
      "mysql://admin:SuperPass123@10.0.0.5:3306/app",
      "路径 /Users/alice/.ssh/id_rsa",
      "手机 13812345678",
      "身份证 11010519491231002X",
    ].join("\n");

    const res = await redactOutboundText(sample, {
      enabled: true,
      redactSecrets: true,
      redactHostPaths: true,
      redactPii: true,
    });

    assert.equal(res.redacted, true);
    assert.ok(res.findings.length >= 8, `expected >=8 finding groups, got ${JSON.stringify(res.findings)}`);
    assert.ok(res.text.includes("订单 261215200258120235 共 3900 分"), "normal 18-digit order id must not be falsely redacted");
    assert.equal(res.text.includes("ghp_1234567890"), false);
    assert.equal(res.text.includes("AKIAIOSFODNN7EXAMPLE"), false);
    assert.equal(res.text.includes("LTAI5tAbCdEf"), false);
    assert.equal(res.text.includes("kw_abcdef123456"), false);
    assert.equal(res.text.includes("sk-proj-abcdef"), false);
    assert.equal(res.text.includes("super_secret_token_value_9999"), false);
    assert.equal(res.text.includes("SuperPass123"), false);
    assert.equal(res.text.includes("/Users/alice"), false);
    assert.ok(res.text.includes("138****5678"));
    assert.ok(res.text.includes("110***********002X"));
  });

  it("validates CN resident ID checksum strictly to avoid order-ID false positives", () => {
    assert.equal(isValidCnIdCard("11010519491231002X"), true);
    assert.equal(isValidCnIdCard("110105194912310021"), false);
    assert.equal(isValidCnIdCard("261215200258120235"), false);
  });

  it("performs synchronous mid-stream redaction", () => {
    const res = redactStreamChunkSync("token=kw_1234567890abcdef1234 path=/Users/demo/secret.txt");
    assert.equal(res.redacted, true);
    assert.equal(res.text.includes("kw_1234567890"), false);
    assert.equal(res.text.includes("/Users/demo"), false);
  });
});

describe("Control commands & config revision hot-refresh", () => {
  it("parses slash control commands in both DM and group @mention formats", () => {
    assert.equal(parseControlCommand("/new"), "new");
    assert.equal(parseControlCommand("  /RESET  "), "new");
    assert.equal(parseControlCommand("@线上排查助手 /new"), "new");
    assert.equal(parseControlCommand("@bot /stop now"), "stop");
    assert.equal(parseControlCommand("/cancel"), "stop");
    assert.equal(parseControlCommand("/status"), "status");
    assert.equal(parseControlCommand("/help"), "help");
    assert.equal(parseControlCommand("请帮我查一下 /new 接口"), null);
    assert.equal(parseControlCommand("普通消息"), null);
  });

  it("handles /new, /stop, /status, /help immediately in Bridge without queuing LLM turns", async () => {
    const dir = mkdtempSync(join(tmpdir(), "paseo-bot-cmd-"));
    try {
      const state = new StateStore("00000000-0000-4000-8000-000000000001", dir);
      await state.load();
      await state.mutate((draft) => {
        draft.conversations["group:g1"] = {
          title: "测试群",
          agentId: "agent-old-1234",
          workspaceId: "wks-1",
          configRevision: 1,
          sessionNonce: 0,
          updatedAt: Date.now(),
        };
      });

      const sent: Array<{ text: string; cardTitle?: string }> = [];
      let stopCalls = 0;
      const adapter: ChannelAdapter = {
        channel: "yach",
        capabilities: {
          progress: "stream",
          markdown: "native",
          uploadImage: true,
          uploadFile: true,
          streamFullMessage: true,
          interactiveCards: true,
          reactions: false,
          typing: false,
          threads: false,
          maxChunkChars: 4000,
        },
        start: async () => {},
        stop: async () => {},
        sendText: async (out) => {
          sent.push({ text: out.text, cardTitle: out.card?.title });
          return { messageId: `m-${sent.length}` };
        },
      };

      const config: Connection = {
        id: "00000000-0000-4000-8000-000000000001",
        name: "线上排查助手",
        channel: "yach",
        appKey: "demo-app",
        baseUrl: "https://example.invalid",
        channelAppId: "yach20001",
        typingExpression: "[认真工作]",
        enabled: true,
        target: {
          kind: "workspace",
          workspaceId: "wks-1",
          profile: { provider: "omp/deepseek", systemPrompt: "" },
        },
        policy: {
          groupAdmission: "everyone",
          directMessages: "everyone",
          groupUsers: "everyone",
          operators: ["u1"],
          invocation: "mentions",
        },
        bindings: {},
        revision: 4,
      };

      const fakeApi = {
        agents: {
          ref: () => ({
            stop: async () => {
              stopCalls += 1;
            },
          }),
        },
      };

      const ac = new AbortController();
      const router = new Router(async () => fakeApi as never, () => {});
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
        router,
      );

      // 1. /status
      await bridge.handle({
        messageId: "msg-status",
        channel: "yach",
        connectionId: config.id,
        kind: "group",
        chatId: "g1",
        senderId: "u2",
        text: "/status",
        trigger: { mention: true, replyToBot: false, command: true },
        timestamp: Date.now(),
      });
      assert.ok(sent[0]?.text.includes("v4"));
      assert.ok(sent[0]?.text.includes("agent-ol"));

      // 2. /stop
      await bridge.handle({
        messageId: "msg-stop",
        channel: "yach",
        connectionId: config.id,
        kind: "group",
        chatId: "g1",
        senderId: "u2",
        text: "/stop",
        trigger: { mention: true, replyToBot: false, command: true },
        timestamp: Date.now(),
      });
      assert.equal(stopCalls, 1);

      // 3. /new clears conversation binding and increments sessionNonce
      await bridge.handle({
        messageId: "msg-new",
        channel: "yach",
        connectionId: config.id,
        kind: "group",
        chatId: "g1",
        senderId: "u2",
        text: "/new",
        trigger: { mention: true, replyToBot: false, command: true },
        timestamp: Date.now(),
      });
      assert.equal(state.get().conversations["group:g1"], undefined);
      assert.equal(state.get().conversationResets["group:g1"], 1);

      // 4. /help
      await bridge.handle({
        messageId: "msg-help",
        channel: "yach",
        connectionId: config.id,
        kind: "group",
        chatId: "g1",
        senderId: "u2",
        text: "/help",
        trigger: { mention: true, replyToBot: false, command: true },
        timestamp: Date.now(),
      });
      assert.ok(sent[sent.length - 1]?.text.includes("/new"));
      assert.ok(sent[sent.length - 1]?.text.includes("/stop"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("auto-rotates stale agent binding in Router.prepare() when config.revision increases", async () => {
    const dir = mkdtempSync(join(tmpdir(), "paseo-bot-rev-"));
    try {
      const state = new StateStore("00000000-0000-4000-8000-000000000002", dir);
      await state.load();
      await state.mutate((draft) => {
        draft.conversations["group:g1"] = {
          title: "群1",
          agentId: "agent-v1",
          workspaceId: "wks-1",
          configRevision: 1,
          sessionNonce: 0,
          updatedAt: Date.now(),
        };
      });

      const createdKeys: string[] = [];
      const fakeApi = {
        workspaces: {
          ref: (id: string) => ({
            id,
            refresh: async () => ({ id, archivingAt: null, workspaceDirectory: null }),
            agents: {
              create: async (payload: { idempotencyKey: string }) => {
                createdKeys.push(payload.idempotencyKey);
                return {
                  id: "agent-v2",
                  refresh: async () => ({ agent: { id: "agent-v2", workspaceId: "wks-1", status: "idle", archivedAt: null } }),
                };
              },
            },
          }),
        },
        agents: {
          ref: () => ({
            refresh: async () => ({ agent: { id: "agent-v1", workspaceId: "wks-1", status: "idle", archivedAt: null } }),
          }),
        },
      };

      const config: Connection = {
        id: "00000000-0000-4000-8000-000000000002",
        name: "线上排查助手",
        channel: "yach",
        appKey: "demo-app",
        baseUrl: "https://example.invalid",
        channelAppId: "yach20001",
        typingExpression: "[认真工作]",
        enabled: true,
        target: {
          kind: "workspace",
          workspaceId: "wks-1",
          profile: { provider: "omp/deepseek", systemPrompt: "v2" },
        },
        policy: {
          groupAdmission: "everyone",
          directMessages: "everyone",
          groupUsers: "everyone",
          operators: [],
          invocation: "mentions",
        },
        bindings: {},
        revision: 2,
      };

      const router = new Router(async () => fakeApi as never, () => {});
      const prepared = await router.prepare(config, state, "group:g1", "群1");
      assert.equal(prepared.agentId, "agent-v2");
      assert.ok(createdKeys[0]?.includes("-rev2"));
      assert.equal(state.get().conversations["group:g1"]?.configRevision, 2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
