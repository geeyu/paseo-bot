#!/usr/bin/env node
/** routing 迁移纯函数与 Router.prepare 单飞/幂等指纹/冲突收窄回归测试。 */
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { migrateBindingTargets, migrateConversationTargets, Router } from "../server/routing.ts";
import { StateStore } from "../server/state-store.ts";
import { connectionSchema, emptyPolicy, type Connection, type Target } from "../shared/config.ts";

const agent = (id: string) => ({ kind: "agent", agentId: id, sharedHistory: true }) as Target;
const workspace = (id: string) => ({ kind: "workspace", workspaceId: id }) as Target;

describe("migrateConversationTargets", () => {
  it("agent→agent：跟随旧 agent 的会话改绑新 agent", () => {
    const conversations = {
      "dm:a": { agentId: "old-agent" },
      "dm:b": { agentId: "other-agent" },
      "dm:c": { agentId: null },
    };
    migrateConversationTargets(conversations, "old-agent", agent("new-agent"));
    assert.deepEqual(
      { a: conversations["dm:a"].agentId, b: conversations["dm:b"].agentId, c: conversations["dm:c"].agentId },
      { a: "new-agent", b: "other-agent", c: null },
    );
  });

  it("agent→workspace：跟随旧 agent 的会话解除绑定（回归默认去向）", () => {
    const conversations = {
      "dm:a": { agentId: "old-agent" },
      "dm:b": { agentId: "other-agent" },
    };
    migrateConversationTargets(conversations, "old-agent", workspace("wks-1"));
    assert.equal(conversations["dm:a"].agentId, null);
    assert.equal(conversations["dm:b"].agentId, "other-agent");
  });

  it("next 为 null（清空去向）：跟随旧 agent 的会话解绑", () => {
    const conversations = { "dm:a": { agentId: "old-agent" } };
    migrateConversationTargets(conversations, "old-agent", null);
    assert.equal(conversations["dm:a"].agentId, null);
  });
});

describe("migrateBindingTargets", () => {
  it("agent→agent：指向旧 agent 的绑定迁移到新 agent，其余不动", () => {
    const result = migrateBindingTargets(
      { "dm:a": agent("old-agent"), "dm:b": agent("other-agent"), "dm:c": workspace("wks-1") },
      "old-agent",
      agent("new-agent"),
    );
    assert.deepEqual(result, {
      "dm:a": agent("new-agent"),
      "dm:b": agent("other-agent"),
      "dm:c": workspace("wks-1"),
    });
  });

  it("agent→workspace：解除指向旧 agent 的绑定，回归默认去向", () => {
    const result = migrateBindingTargets(
      { "dm:a": agent("old-agent"), "dm:b": agent("other-agent") },
      "old-agent",
      workspace("wks-1"),
    );
    assert.deepEqual(result, { "dm:b": agent("other-agent") });
  });
});

function buildSpaceConnection(dir: string, id = "00000000-0000-4000-8000-000000000321"): Connection {
  return connectionSchema.parse({
    id,
    channel: "yach",
    name: "测试助手",
    enabled: true,
    appKey: "demo-key",
    target: {
      kind: "space",
      path: dir,
      profile: { provider: "omp/demo-model", systemPrompt: "基础人设" },
    },
    policy: emptyPolicy(),
    bindings: {},
    revision: 2,
  });
}

describe("Router.prepare singleflight, narrow conflict & stable configFingerprint", () => {
  it("同一 (config.id, conversationKey) 并发 prepare() 复用单飞 Promise，不创建分叉 Agent", async () => {
    const dir = await mkdtemp(join(tmpdir(), "paseo-router-sf-"));
    try {
      let createCalls = 0;
      const fakeApi = {
        workspaces: {
          list: async () => ({
            entries: [{ id: "wks_sf_1", workspaceDirectory: dir, archivingAt: null }],
          }),
          ref: (id: string) => ({
            id,
            refresh: async () => ({ id, workspaceDirectory: dir, archivingAt: null }),
            agents: {
              create: async () => {
                createCalls += 1;
                await new Promise((r) => setTimeout(r, 40));
                const agId = `ag-sf-${createCalls}`;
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
              agent: { id, workspaceId: "wks_sf_1", archivedAt: null, status: "idle" },
            }),
          }),
        },
      };

      const router = new Router(async () => fakeApi as never);
      const config = buildSpaceConnection(dir);
      const state = new StateStore(config.id, join(dir, "state.json"));
      await state.load();

      const [r1, r2, r3] = await Promise.all([
        router.prepare(config, state, "group:g-demo-1", "群聊"),
        router.prepare(config, state, "group:g-demo-1", "群聊"),
        router.prepare(config, state, "group:g-demo-1", "群聊"),
      ]);
      assert.equal(createCalls, 1);
      assert.equal(r1.agentId, "ag-sf-1");
      assert.equal(r2.agentId, "ag-sf-1");
      assert.equal(r3.agentId, "ag-sf-1");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("isKeyConflict 仅匹配 agent_request_key_conflict，不掩盖其他含 idempotency 字样的参数错误", async () => {
    const dir = await mkdtemp(join(tmpdir(), "paseo-router-err-"));
    try {
      let createCalls = 0;
      const fakeApi = {
        workspaces: {
          list: async () => ({
            entries: [{ id: "wks_err_1", workspaceDirectory: dir, archivingAt: null }],
          }),
          ref: (id: string) => ({
            id,
            refresh: async () => ({ id, workspaceDirectory: dir, archivingAt: null }),
            agents: {
              create: async () => {
                createCalls += 1;
                throw new Error("invalid idempotency header format");
              },
            },
          }),
        },
        agents: { ref: () => ({ refresh: async () => null }) },
      };

      const router = new Router(async () => fakeApi as never);
      const config = buildSpaceConnection(dir, "00000000-0000-4000-8000-000000000322");
      const state = new StateStore(config.id, join(dir, "state.json"));
      await state.load();

      await assert.rejects(
        () => router.prepare(config, state, "dm:user-demo", "私聊"),
        /invalid idempotency header format/,
      );
      assert.equal(createCalls, 1, "非 agent_request_key_conflict 错误严禁静默轮换重试");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("每日日志变化不改变 configFingerprint 幂等键，同时仍将动态日志注入 systemPrompt", async () => {
    const dir = await mkdtemp(join(tmpdir(), "paseo-router-fp-"));
    try {
      await mkdir(join(dir, "memory"), { recursive: true });
      const seenKeys: string[] = [];
      const seenPrompts: string[] = [];
      const fakeApi = {
        workspaces: {
          list: async () => ({
            entries: [{ id: "wks_fp_1", workspaceDirectory: dir, archivingAt: null }],
          }),
          ref: (id: string) => ({
            id,
            refresh: async () => ({ id, workspaceDirectory: dir, archivingAt: null }),
            agents: {
              create: async (payload: { idempotencyKey: string; config: { systemPrompt: string } }) => {
                seenKeys.push(payload.idempotencyKey);
                seenPrompts.push(payload.config.systemPrompt);
                return {
                  id: "ag-fp-1",
                  refresh: async () => ({
                    agent: { id: "ag-fp-1", workspaceId: id, archivedAt: null, status: "idle" },
                  }),
                };
              },
            },
          }),
        },
        agents: { ref: () => ({ refresh: async () => null }) },
      };

      const router = new Router(async () => fakeApi as never);
      const config = buildSpaceConnection(dir, "00000000-0000-4000-8000-000000000323");
      const state = new StateStore(config.id, join(dir, "state.json"));
      await state.load();

      await writeFile(join(dir, "memory", "2026-12-24.md"), "- 昨日巡检记录 alpha\n", "utf8");
      await router.prepare(config, state, "schedule:daily-report", "定时简报", {
        background: true,
        persistConversation: false,
      });

      await writeFile(join(dir, "memory", "2026-12-25.md"), "- 今日巡检记录 beta\n", "utf8");
      await router.prepare(config, state, "schedule:daily-report", "定时简报", {
        background: true,
        persistConversation: false,
      });

      assert.equal(seenKeys.length, 2);
      assert.equal(seenKeys[0], seenKeys[1], "当日日志变更不得导致 configFingerprint 漂移");
      assert.ok(seenPrompts[0]!.includes("昨日巡检记录 alpha"));
      assert.ok(seenPrompts[1]!.includes("今日巡检记录 beta"));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
