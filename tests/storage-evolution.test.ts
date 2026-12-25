import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ensureSpaceScaffold, saveMemoryEntry, searchSpaceMemory } from "../server/memory.ts";
import { OpenVikingMemoryAdapter } from "../server/memory-openviking.ts";
import { RuntimeDb } from "../server/runtime-db.ts";
import { Scheduler } from "../server/scheduler.ts";
import { SecretStore } from "../server/secret-store.ts";
import { WebhookManager } from "../server/webhooks.ts";
import { emptyBotConfig } from "../shared/config.ts";

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "paseo-bot-storage-evo-"));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("SecretStore global secrets: writeGlobal/readGlobal/deleteGlobal, 0o600 mode & scope traversal guard", async () => {
  await withTempDir(async (dir) => {
    const store = new SecretStore(dir);

    assert.equal(await store.readGlobal("openviking"), undefined);
    await store.writeGlobal("openviking", { apiKey: "token-abc" });
    await store.writeGlobal("callback_hmac", { secret: "hmac-secret-demo" });

    assert.deepEqual(await store.readGlobal("openviking"), { apiKey: "token-abc" });
    assert.deepEqual(await store.readGlobal("callback_hmac"), { secret: "hmac-secret-demo" });

    const ovFile = join(dir, "_global.openviking.json");
    const info = await stat(ovFile);
    assert.equal(info.mode & 0o777, 0o600);

    await store.deleteGlobal("openviking");
    assert.equal(await store.readGlobal("openviking"), undefined);
    // Deleting a non-existent scope is a clean no-op
    await store.deleteGlobal("openviking");

    // Path traversal & invalid scope characters must be rejected
    for (const badScope of ["../escape", "a/b", "scope.json", "", "a".repeat(49), "has space"]) {
      await assert.rejects(() => store.readGlobal(badScope), /Invalid global secret scope/);
      await assert.rejects(() => store.writeGlobal(badScope, { k: "v" }), /Invalid global secret scope/);
      await assert.rejects(() => store.deleteGlobal(badScope), /Invalid global secret scope/);
    }
  });
});

test("Scheduler SQLite consolidation: legacy schedules.json auto-imports once and persists mutations in RuntimeDb", async () => {
  await withTempDir(async (dir) => {
    const legacyPath = join(dir, "schedules.json");
    const db = new RuntimeDb(join(dir, "runtime.sqlite"));
    const botId = randomUUID();
    const now = new Date().toISOString();

    const legacyDoc = {
      version: 1,
      schedules: [
        {
          id: "sched_legacy01",
          connectionId: botId,
          chatId: "user:u_owner",
          name: "旧版晨间提醒",
          kind: "reminder_text",
          trigger: { type: "cron", expr: "0 9 * * *", timezone: "Asia/Shanghai" },
          payload: "旧版内容",
          enabled: true,
          managed: false,
          createdAt: now,
          updatedAt: now,
          lastRunAt: null,
          lastStatus: null,
          lastError: null,
          lastOutputPreview: null,
          nextRunAt: null,
        },
      ],
    };
    const legacyRaw = JSON.stringify(legacyDoc, null, 2);
    await writeFile(legacyPath, legacyRaw, "utf8");

    try {
      const s1 = new Scheduler({
        path: legacyPath,
        db,
        execute: async () => ({ status: "ok" }),
      });
      await s1.load();
      assert.equal(s1.list(botId).length, 1);
      assert.equal(s1.get("sched_legacy01")?.name, "旧版晨间提醒");
      assert.equal(db.listSchedulesRaw().length, 1);

      // Upsert a new schedule and remove the legacy one -> persisted in SQLite, legacy JSON untouched
      const created = await s1.upsert({
        connectionId: botId,
        name: "新版周报提醒",
        kind: "reminder_text",
        trigger: { type: "cron", expr: "0 17 * * 5", timezone: "Asia/Shanghai" },
        payload: "写周报",
      });
      assert.equal(await s1.remove("sched_legacy01"), true);
      s1.stop();

      assert.equal(await readFile(legacyPath, "utf8"), legacyRaw, "legacy schedules.json should not be rewritten");

      // Fresh Scheduler instance reads directly from SQLite
      const s2 = new Scheduler({
        path: legacyPath,
        db,
        execute: async () => ({ status: "ok" }),
      });
      await s2.load();
      const loaded = s2.list(botId);
      assert.equal(loaded.length, 1);
      assert.equal(loaded[0]?.id, created.id);
      assert.equal(loaded[0]?.name, "新版周报提醒");

      // Removing all entries should NOT resurrect legacy schedules.json on subsequent reload
      assert.equal(await s2.remove(created.id), true);
      s2.stop();

      const s3 = new Scheduler({
        path: legacyPath,
        db,
        execute: async () => ({ status: "ok" }),
      });
      await s3.load();
      assert.equal(s3.list(botId).length, 0);
      s3.stop();

      // Row-level schedule & webhook persistence mutates targeted rows without full-table replacement
      db.upsertScheduleRaw({
        id: "sched_row_a",
        connectionId: botId,
        json: JSON.stringify({ id: "sched_row_a" }),
        updatedAt: now,
      });
      db.upsertScheduleRaw({
        id: "sched_row_b",
        connectionId: botId,
        json: JSON.stringify({ id: "sched_row_b" }),
        updatedAt: now,
      });
      assert.equal(db.listSchedulesRaw().length, 2);
      assert.equal(db.deleteScheduleRaw("sched_row_a"), true);
      assert.equal(db.listSchedulesRaw().length, 1);
      assert.equal(db.deleteScheduleRaw("sched_row_b"), true);
      assert.equal(db.listSchedulesRaw().length, 0);

      db.upsertWebhookRaw({
        id: "wh_row_a",
        connectionId: botId,
        json: JSON.stringify({ id: "wh_row_a" }),
        updatedAt: now,
      });
      db.upsertWebhookRaw({
        id: "wh_row_b",
        connectionId: botId,
        json: JSON.stringify({ id: "wh_row_b" }),
        updatedAt: now,
      });
      assert.equal(db.listWebhooksRaw().length, 2);
      assert.equal(db.deleteWebhookRaw("wh_row_a"), true);
      assert.equal(db.listWebhooksRaw().length, 1);
      assert.equal(db.deleteWebhookRaw("wh_row_b"), true);
      assert.equal(db.listWebhooksRaw().length, 0);
    } finally {
      db.close();
    }

    // Closed RuntimeDb guards return safely
    assert.deepEqual(db.listSchedulesRaw(), []);
    assert.deepEqual(db.listWebhooksRaw(), []);
    db.upsertScheduleRaw({ id: "sched_closed", connectionId: botId, json: "{}", updatedAt: now });
    assert.equal(db.deleteScheduleRaw("sched_closed"), false);
    db.upsertWebhookRaw({ id: "wh_closed", connectionId: botId, json: "{}", updatedAt: now });
    assert.equal(db.deleteWebhookRaw("wh_closed"), false);
  });
});

test("Scheduler deferCatchUp: missed one-shot waits until notifyConnectionReady(connId) or flushDeferredCatchUps()", async () => {
  await withTempDir(async (dir) => {
    const db = new RuntimeDb(join(dir, "runtime.sqlite"));
    const connA = randomUUID();
    const connB = randomUUID();
    const fired: string[] = [];

    try {
      // Seed two overdue one-shot schedules into SQLite via a stopped/initial scheduler
      const seed = new Scheduler({
        path: join(dir, "schedules.json"),
        db,
        deferCatchUp: true,
        catchUpDelayMs: 25,
        execute: async () => ({ status: "ok" }),
      });
      await seed.load();
      const missedA = await seed.upsert({
        connectionId: connA,
        chatId: "user:u_owner",
        name: "A 通道离线提醒",
        kind: "reminder_text",
        trigger: { type: "once", runAt: new Date(Date.now() - 90_000).toISOString() },
        payload: "补发 A",
      });
      const missedB = await seed.upsert({
        connectionId: connB,
        chatId: "user:u_owner",
        name: "B 通道离线提醒",
        kind: "reminder_text",
        trigger: { type: "once", runAt: new Date(Date.now() - 90_000).toISOString() },
        payload: "补发 B",
      });
      seed.stop();

      // Reload with deferCatchUp: true — nothing should fire before notifyConnectionReady
      const live = new Scheduler({
        path: join(dir, "schedules.json"),
        db,
        deferCatchUp: true,
        catchUpDelayMs: 25,
        execute: async (entry) => {
          fired.push(entry.id);
          return { status: "ok", delivered: true, detail: "补发成功" };
        },
      });
      await live.load();
      await new Promise((r) => setTimeout(r, 90));
      assert.deepEqual(fired, [], "deferred catchups must not fire before channel ready");

      // Marking connA ready fires only missedA, not missedB
      live.notifyConnectionReady(connA);
      await new Promise((r) => setTimeout(r, 90));
      assert.deepEqual(fired, [missedA.id]);
      assert.equal(live.get(missedA.id)?.enabled, false);
      assert.equal(live.get(missedA.id)?.lastStatus, "ok");
      assert.equal(live.get(missedB.id)?.enabled, true);

      // Safety flush triggers remaining deferred catchups
      live.flushDeferredCatchUps();
      await new Promise((r) => setTimeout(r, 90));
      assert.deepEqual(fired, [missedA.id, missedB.id]);
      assert.equal(live.get(missedB.id)?.enabled, false);
      assert.equal(live.get(missedB.id)?.lastStatus, "ok");
      live.stop();
    } finally {
      db.close();
    }
  });
});

test("WebhookManager SQLite consolidation: legacy webhooks.json auto-imports once and persists across reloads", async () => {
  await withTempDir(async (dir) => {
    const legacyPath = join(dir, "webhooks.json");
    const db = new RuntimeDb(join(dir, "runtime.sqlite"));
    const botId = randomUUID();
    const now = new Date().toISOString();

    const legacyDoc = {
      version: 1,
      webhooks: [
        {
          id: "wh_legacy01",
          name: "旧版告警钩子",
          connectionId: botId,
          chatId: "group:g_ops",
          source: "grafana",
          enabled: true,
          promptTemplate: "",
          cooldownSec: 120,
          secretHash: "a".repeat(64),
          createdAt: now,
          updatedAt: now,
          lastTriggeredAt: null,
          lastStatus: null,
          lastSummary: null,
        },
      ],
    };
    const legacyRaw = JSON.stringify(legacyDoc, null, 2);
    await writeFile(legacyPath, legacyRaw, "utf8");

    try {
      const m1 = new WebhookManager({
        path: legacyPath,
        db,
        dispatch: async () => ({ ok: true }),
      });
      await m1.load();
      assert.equal(m1.list(botId).length, 1);
      assert.equal(m1.get("wh_legacy01")?.name, "旧版告警钩子");
      assert.equal(db.listWebhooksRaw().length, 1);

      const created = await m1.upsert({
        name: "新版 CI 钩子",
        connectionId: botId,
        chatId: "group:g_ops",
        source: "github",
      });
      assert.equal(await m1.remove("wh_legacy01"), true);
      m1.stop();

      assert.equal(await readFile(legacyPath, "utf8"), legacyRaw, "legacy webhooks.json should not be rewritten");

      const m2 = new WebhookManager({
        path: legacyPath,
        db,
        dispatch: async () => ({ ok: true }),
      });
      await m2.load();
      const loaded = m2.list(botId);
      assert.equal(loaded.length, 1);
      assert.equal(loaded[0]?.id, created.webhook.id);
      assert.equal(loaded[0]?.name, "新版 CI 钩子");

      // Removing all webhooks should NOT resurrect legacy webhooks.json
      assert.equal(await m2.remove(created.webhook.id), true);
      m2.stop();

      const m3 = new WebhookManager({
        path: legacyPath,
        db,
        dispatch: async () => ({ ok: true }),
      });
      await m3.load();
      assert.equal(m3.list(botId).length, 0);
      m3.stop();
    } finally {
      db.close();
    }
  });
});

test("searchSpaceMemory: automatic OpenViking -> local Orama fallback on offline/5xx, with strictOpenViking opt-in", async () => {
  await withTempDir(async (dir) => {
    const space = join(dir, "space-fallback");
    await ensureSpaceScaffold(space, { name: "弹性记忆助手" });
    await saveMemoryEntry(space, {
      text: "生产环境回滚优先使用蓝绿流量切换。",
      category: "decision",
    });

    const botCfg = emptyBotConfig();
    botCfg.memory.backend = "openviking";
    botCfg.memory.openVikingUrl = "http://127.0.0.1:1";

    // Unreachable port degrades cleanly to local Orama SSOT instead of throwing
    const hits = await searchSpaceMemory(space, {
      query: "蓝绿流量",
      includeShared: false,
      sharedRoot: join(dir, "no-shared"),
      openViking: { botId: "bot-fallback", memory: botCfg.memory, apiKey: "token-abc" },
    });
    assert.ok(hits.length >= 1);
    assert.equal(hits[0]?.source, "private");
    assert.ok(hits[0]?.snippet.includes("蓝绿流量"));

    // Explicit strictOpenViking preserves error propagation
    await assert.rejects(
      () =>
        searchSpaceMemory(space, {
          query: "蓝绿流量",
          includeShared: false,
          sharedRoot: join(dir, "no-shared"),
          openViking: { botId: "bot-fallback", memory: botCfg.memory, apiKey: "token-abc" },
          strictOpenViking: true,
        }),
      /OpenViking/,
    );

    // 503 server error also falls back gracefully to local Orama
    const server503 = createServer((_req, res) => {
      res.statusCode = 503;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ status: "error", detail: "service unavailable" }));
    });
    await new Promise<void>((r) => server503.listen(0, "127.0.0.1", () => r()));
    const addr = server503.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    try {
      botCfg.memory.openVikingUrl = `http://127.0.0.1:${port}`;
      const hits503 = await searchSpaceMemory(space, {
        query: "蓝绿流量",
        includeShared: false,
        sharedRoot: join(dir, "no-shared"),
        openViking: { botId: "bot-fallback", memory: botCfg.memory, apiKey: "token-abc" },
      });
      assert.ok(hits503.length >= 1);
      assert.ok(hits503[0]?.snippet.includes("蓝绿流量"));
    } finally {
      await new Promise<void>((r) => server503.close(() => r()));
    }
  });
});

test("OpenVikingMemoryAdapter: generic shared node labeling & deterministic sorting", async () => {
  const server = createServer((req, res) => {
    const url = req.url ?? "/";
    res.setHeader("content-type", "application/json");
    if (url.includes("/fs/ls")) {
      const target = new URL(url, "http://127.0.0.1").searchParams.get("uri") ?? "";
      if (target.endsWith("/preferences")) {
        res.end(
          JSON.stringify({
            status: "ok",
            result: [
              { name: "writing-style.md", isDir: false, size: 100, uri: "viking://user/demo/memories/preferences/writing-style.md" },
              { name: "owner.md", isDir: false, size: 200, uri: "viking://user/demo/memories/preferences/owner.md" },
              { name: "团队规范.md", isDir: false, size: 150, uri: "viking://user/demo/memories/preferences/团队规范.md" },
            ],
          }),
        );
        return;
      }
      if (target.endsWith("/experiences")) {
        res.end(
          JSON.stringify({
            status: "ok",
            result: [
              { name: "engineering_lessons.md", isDir: false, size: 100, uri: "viking://user/demo/memories/experiences/engineering_lessons.md" },
            ],
          }),
        );
        return;
      }
      if (target.endsWith("/events")) {
        res.end(
          JSON.stringify({
            status: "ok",
            result: [
              { name: "milestones-2026-11.md", isDir: false, size: 100, uri: "viking://user/demo/memories/events/milestones-2026-11.md" },
              { name: "milestones-2026-12.md", isDir: false, size: 100, uri: "viking://user/demo/memories/events/milestones-2026-12.md" },
            ],
          }),
        );
        return;
      }
      res.end(JSON.stringify({ status: "ok", result: [] }));
      return;
    }
    res.end(JSON.stringify({ status: "ok", result: {} }));
  });

  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;

  try {
    const adapter = new OpenVikingMemoryAdapter({ botId: "bot1", baseUrl: `http://127.0.0.1:${port}` });
    const nodes = await adapter.listSharedNodes();

    const prefs = nodes.filter((n) => n.group === "preferences");
    assert.equal(prefs[0]?.name, "owner.md");
    assert.equal(prefs[0]?.label, "Owner 偏好与规范");
    assert.equal(prefs.find((n) => n.name === "writing-style.md")?.label, "writing style");
    assert.equal(prefs.find((n) => n.name === "团队规范.md")?.label, "团队规范");

    const exp = nodes.find((n) => n.group === "experiences");
    assert.equal(exp?.label, "engineering lessons");

    const events = nodes.filter((n) => n.group === "events");
    assert.equal(events[0]?.name, "milestones-2026-12.md");
    assert.equal(events[0]?.label, "2026-12 里程碑");
    assert.equal(events[1]?.label, "2026-11 里程碑");
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
});
