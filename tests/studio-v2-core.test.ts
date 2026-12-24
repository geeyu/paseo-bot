import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import cronstrue from "cronstrue/i18n";
import { colord } from "colord";
import { AbortError, createPersistentDeduper, withRetry } from "../server/channels/middleware.ts";
import { buildStandardAgentCard } from "../server/a2a.ts";
import { parseSoulDocument, syncSoulFrontmatter } from "../server/memory.ts";
import { Router } from "../server/routing.ts";
import { RuntimeDb } from "../server/runtime-db.ts";
import { parseNaturalTrigger } from "../server/scheduler.ts";
import { StateStore } from "../server/state-store.ts";
import { connectionSchema, emptyPolicy, type Connection } from "../shared/config.ts";

test("RuntimeDb (SQLite WAL)：记录、按时间倒序读取与按机器人清空", async () => {
  const dir = await mkdtemp(join(tmpdir(), "paseo-bot-rtdb-"));
  const db = new RuntimeDb(join(dir, "runtime.sqlite"));
  try {
    const botId = "00000000-0000-4000-8000-000000000099";
    db.record({ botId, kind: "chat", title: "试聊：你好", summary: "我是小助手", status: "ok", durationMs: 420 });
    db.record({ botId, kind: "schedule", title: "每日记忆整理", summary: "整理完成", status: "ok" });
    const list = db.list(botId, 10);
    assert.equal(list.length, 2);
    assert.equal(list[0]!.kind, "schedule");
    assert.equal(list[1]!.durationMs, 420);

    db.clearBot(botId);
    assert.equal(db.list(botId, 10).length, 0);
  } finally {
    db.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("gray-matter SSOT：同步 SOUL.md YAML frontmatter 同时完整保留正文", async () => {
  const dir = await mkdtemp(join(tmpdir(), "paseo-bot-soul-"));
  try {
    const soulPath = join(dir, "SOUL.md");
    await writeFile(soulPath, "# 自定义准则\n\n- 严禁编造数据。\n", "utf8");
    await syncSoulFrontmatter(dir, {
      name: "小助手",
      role: "个人全能管家",
      description: "负责事务协调",
      skills: ["记忆管理", "日程提醒"],
      greeting: "你好",
    });
    const updated = await readFile(soulPath, "utf8");
    const parsed = parseSoulDocument(updated);
    assert.equal(parsed.meta.name, "小助手");
    assert.equal(parsed.meta.role, "个人全能管家");
    assert.deepEqual(parsed.meta.skills, ["记忆管理", "日程提醒"]);
    assert.ok(parsed.body.includes("严禁编造数据"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("p-retry 通道中间件：瞬时失败自动重试，AbortError 立即中止", async () => {
  let attempts = 0;
  const ok = await withRetry(
    async () => {
      attempts += 1;
      if (attempts < 3) throw new Error("transient");
      return "recovered";
    },
    { retries: 3, minTimeoutMs: 5, maxTimeoutMs: 10 },
  );
  assert.equal(ok, "recovered");
  assert.equal(attempts, 3);

  let fatalCalls = 0;
  await assert.rejects(
    withRetry(
      async () => {
        fatalCalls += 1;
        throw new AbortError("invalid credential");
      },
      { retries: 3, minTimeoutMs: 5, maxTimeoutMs: 10 },
    ),
    /invalid credential/,
  );
  assert.equal(fatalCalls, 1);
});

test("cronstrue 与 colord：中文自然语言周期翻译与主题色解析", () => {
  const desc = cronstrue.toString("0 23 * * *", { locale: "zh_CN", use24HourTimeFormat: true });
  assert.ok(desc.includes("23:00"));
  assert.equal(colord("#FAF9F6").isDark(), false);
  assert.equal(colord("#0E1116").isDark(), true);
  assert.match(colord("#1B5E3F").alpha(0.12).toRgbString(), /^rgba\(/);
});

test("Router.prepare：幂等键隔离配置指纹并在 agent_request_key_conflict 时自动轮换恢复", async () => {
  const dir = await mkdtemp(join(tmpdir(), "paseo-bot-router-conflict-"));
  try {
    const keysSeen: string[] = [];
    let attempt = 0;
    const fakeApi = {
      workspaces: {
        list: async () => ({
          entries: [{ id: "wks_existing", workspaceDirectory: dir, archivingAt: null }],
        }),
        ref: (id: string) => ({
          id,
          refresh: async () => ({ id, workspaceDirectory: dir, archivingAt: null }),
          agents: {
            create: async (payload: { idempotencyKey: string }) => {
              keysSeen.push(payload.idempotencyKey);
              attempt += 1;
              if (attempt === 1) throw new Error("agent_request_key_conflict");
              return {
                id: "agent_recovered_1",
                refresh: async () => ({
                  agent: { id: "agent_recovered_1", workspaceId: id, archivedAt: null, status: "idle" },
                }),
              };
            },
          },
        }),
      },
      agents: {
        ref: () => ({
          refresh: async () => null,
        }),
      },
    };
    const router = new Router(async () => fakeApi as never);
    const config = connectionSchema.parse({
      id: "00000000-0000-4000-8000-000000000123",
      channel: "yach",
      name: "小助手",
      enabled: true,
      appKey: "test-key",
      target: {
        kind: "space",
        path: dir,
        profile: { provider: "omp/deepseek-v4.1-flash", systemPrompt: "" },
      },
      policy: emptyPolicy(),
      bindings: {},
      revision: 1,
    }) as Connection;
    const state = new StateStore(config.id, join(dir, "state.json"));
    await state.load();
    const res = await router.prepare(config, state, "dm:user:1001", "私聊");
    assert.equal(res.agentId, "agent_recovered_1");
    assert.equal(keysSeen.length, 2);
    assert.notEqual(keysSeen[0], keysSeen[1]);
    assert.ok(keysSeen[1]!.includes("-c"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("chrono-node parseNaturalTrigger：支持中英文自然语言与标准 Cron 解析", () => {
  const ref = new Date("2026-12-23T08:00:00+08:00");
  const cronTrig = parseNaturalTrigger("0 9 * * 1-5", { referenceDate: ref });
  assert.equal(cronTrig.type, "cron");
  assert.equal(cronTrig.expr, "0 9 * * 1-5");

  const zhTrig = parseNaturalTrigger("明天上午9点", { referenceDate: ref });
  assert.equal(zhTrig.type, "once");
  assert.ok(!Number.isNaN(Date.parse(zhTrig.runAt)));

  const enTrig = parseNaturalTrigger("in 30 minutes", { referenceDate: ref });
  assert.equal(enTrig.type, "once");
  assert.ok(Date.parse(enTrig.runAt) > ref.getTime());
});

test("@a2a-js/sdk buildStandardAgentCard：生成符合 A2A 1.0 标准的 AgentCard", () => {
  const conn = connectionSchema.parse({
    id: "00000000-0000-4000-8000-000000000124",
    channel: "internal",
    name: "代码审查助手",
    enabled: true,
    target: null,
    policy: emptyPolicy(),
    bindings: {},
    bot: {
      identity: {
        role: "架构审查专家",
        description: "专注并发与安全审查",
        skills: ["并发审查", "安全审计"],
        greeting: "你好",
      },
      memory: { enabled: true },
      collaboration: { discoverable: true, acceptsDelegation: true },
    },
    revision: 0,
  }) as Connection;
  const card = buildStandardAgentCard(conn);
  assert.equal(card.name, "代码审查助手");
  assert.equal(card.version, "1.0");
  assert.equal(card.skills.length, 2);
  assert.equal(card.supportedInterfaces[0]?.protocolBinding, "JSONRPC");
});

test("lru-cache PersistentDeduper：O(1) 去重、容量淘汰与快照还原", () => {
  const deduper = createPersistentDeduper(3);
  assert.equal(deduper.add("m1"), true);
  assert.equal(deduper.add("m1"), false);
  assert.equal(deduper.add("m2"), true);
  assert.equal(deduper.add("m3"), true);
  assert.equal(deduper.add("m4"), true);
  assert.equal(deduper.has("m1"), false);
  assert.deepEqual(deduper.snapshotIds(), ["m2", "m3", "m4"]);

  const restored = createPersistentDeduper(3);
  restored.hydrateIds(deduper.snapshotIds());
  assert.equal(restored.has("m4"), true);
  assert.equal(restored.has("m1"), false);
});
