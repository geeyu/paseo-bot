import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BotConsoleServer } from "../server/console-server.ts";
import { HealthMonitor } from "../server/health-monitor.ts";
import { Manager } from "../server/manager.ts";

test("BotConsoleServer：全量 REST API 兼容、SSE 实时事件、静态兜底页与插件内自愈重启守护", async () => {
  const fakeHome = await mkdtemp(join(tmpdir(), "paseo-bot-console-test-"));
  const spaceDir = join(fakeHome, "bot-space");
  const prevHome = process.env.PASEO_HOME;
  const prevEnabled = process.env.PASEO_BOT_CONSOLE_ENABLED;
  process.env.PASEO_HOME = fakeHome;
  process.env.PASEO_BOT_CONSOLE_ENABLED = "true";

  try {
    const manager = new Manager(fakeHome);
    await manager.registry.load();
    await manager.scheduler.load();
    await manager.webhooks.load().catch(() => {});

    const created = await manager.connect({
      channel: "internal",
      name: "内置控制台测试助手",
      target: {
        kind: "space",
        path: spaceDir,
        profile: { provider: "omp/demo-model", systemPrompt: "" },
      },
    });
    const botId = created.id;

    // Bind embedded console to an ephemeral port with fast backoff for supervision testing
    const consoleServer = new BotConsoleServer({
      home: fakeHome,
      config: { enabled: true, host: "127.0.0.1", port: 0 },
      initialBackoffMs: 60,
      maxBackoffMs: 250,
      handlers: {
        list: () => manager.list(),
        saveEnabled: async (id, enabled, revision) => {
          const cur = manager.registry.get(id);
          if (!cur) throw new Error("机器人不存在。");
          return manager.save({ id, revision: revision ?? cur.revision, enabled });
        },
        listSchedules: (connectionId) => manager.listSchedules(connectionId),
        listScheduleRuns: (opts) => manager.listScheduleRuns(opts),
        upsertSchedule: (input) => manager.upsertSchedule(input),
        deleteSchedule: (id) => manager.deleteSchedule(id),
        runScheduleNow: (id) => manager.runScheduleNow(id),
        getSpaceFiles: (id) => manager.getSpaceFiles(id),
        saveSpaceMarkdown: (id, file, content, opts) => manager.saveSpaceMarkdown(id, file, content, opts),
        getSpaceCapabilities: (id) => manager.getSpaceCapabilities(id),
        saveSpaceCapabilities: (id, capabilities) => manager.saveSpaceCapabilitiesConfig(id, capabilities),
        getMemoryOverview: (id) => manager.getMemoryOverview(id),
        searchMemory: (id, query, opts) => manager.searchMemory(id, query, opts),
        saveMemory: (id, input) => manager.saveMemory(id, input),
        forgetMemory: (id, entryId) => manager.forgetMemory(id, entryId),
        consolidateMemory: (id) => manager.consolidateMemory(id),
        readMemoryDocument: (id, uri) => manager.readMemoryDocument(id, uri),
        listRecentActivity: (opts) => manager.listRecentActivity(opts),
        listBotActivity: (id, limit) => manager.listBotActivity(id, limit),
        getHealthStatus: (refresh) => manager.getHealthStatus(refresh),
        listWebhooks: (connectionId) => manager.listWebhooks(connectionId),
        upsertWebhook: (input) => manager.upsertWebhook(input),
        deleteWebhook: (id) => manager.deleteWebhook(id),
        testWebhook: (id, payload) => manager.testWebhook(id, payload),
        listSnapshots: (limit) => manager.listConfigSnapshots(limit),
        rollbackSnapshot: (id) => manager.rollbackConfigSnapshot(id),
        subscribeEvents: (listener) => manager.subscribeEvents(listener),
        eventSnapshot: (reason, connectionId) => manager.eventSnapshot(reason, connectionId),
      },
    });

    try {
      const started = await consoleServer.start();
      assert.equal(started, true);
      assert.equal(consoleServer.active, true);
      const port = consoleServer.boundPort!;
      assert.ok(port > 0);
      const base = `http://127.0.0.1:${port}`;

      // 1. /healthz
      const healthRes = await fetch(`${base}/healthz`);
      assert.equal(healthRes.status, 200);
      const healthJson = (await healthRes.json()) as Record<string, unknown>;
      assert.equal(healthJson.ok, true);
      assert.equal(healthJson.service, "paseo-bot-console");
      assert.equal(healthJson.embedded, true);
      assert.equal(healthJson.supervised, true);
      assert.equal(healthJson.restarts, 0);

      // 2. /api/bootstrap
      const bootRes = await fetch(`${base}/api/bootstrap`);
      assert.equal(bootRes.status, 200);
      const boot = (await bootRes.json()) as {
        ok: boolean;
        bots: Array<{ id: string; name: string; status: string }>;
        schedules: unknown[];
        health: { overall: string; components: Array<{ kind: string }> };
      };
      assert.equal(boot.ok, true);
      assert.equal(boot.bots.length, 1);
      assert.equal(boot.bots[0]!.id, botId);
      assert.equal(boot.bots[0]!.name, "内置控制台测试助手");
      assert.ok(boot.health.components.some((c) => c.kind === "console"));

      // 3. Schedules CRUD + run + runs history
      const createSchedRes = await fetch(`${base}/api/schedules`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          connectionId: botId,
          name: "测试提醒",
          kind: "reminder_text",
          trigger: { type: "cron", expr: "0 9 * * *", timezone: "Asia/Shanghai" },
          payload: "早安巡检",
        }),
      });
      assert.equal(createSchedRes.status, 200);
      const createdSched = (await createSchedRes.json()) as { ok: boolean; schedule: { id: string } };
      assert.equal(createdSched.ok, true);
      const schedId = createdSched.schedule.id;

      const runSchedRes = await fetch(`${base}/api/schedules/${schedId}/run`, { method: "POST" });
      assert.equal(runSchedRes.status, 200);
      const runsRes = await fetch(`${base}/api/schedules/${schedId}/runs?limit=10`);
      const runsJson = (await runsRes.json()) as { ok: boolean; runs: unknown[] };
      assert.equal(runsJson.ok, true);
      assert.ok(runsJson.runs.length >= 1);

      const delSchedRes = await fetch(`${base}/api/schedules/${schedId}`, { method: "DELETE" });
      assert.equal(delSchedRes.status, 200);

      // 4. Space files, Heartbeat & Capabilities
      const hbPut = await fetch(`${base}/api/bots/${botId}/heartbeat`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ content: "# HEARTBEAT\n- 检查服务端口" }),
      });
      assert.equal(hbPut.status, 200);
      const hbGet = (await (await fetch(`${base}/api/bots/${botId}/heartbeat`)).json()) as {
        ok: boolean;
        heartbeat: string;
      };
      assert.equal(hbGet.ok, true);
      assert.ok(hbGet.heartbeat.includes("检查服务端口"));

      const capPut = await fetch(`${base}/api/bots/${botId}/capabilities`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          capabilities: {
            version: 1,
            builtin: { memory: true, scheduler: true, a2a: false, knowledge: false },
            knowledgeNamespaces: [],
            toolGuides: [],
            extraPrompt: "结论先行",
          },
        }),
      });
      assert.equal(capPut.status, 200);
      const capGet = (await (await fetch(`${base}/api/bots/${botId}/capabilities`)).json()) as {
        ok: boolean;
        toolsMarkdown: string;
      };
      assert.equal(capGet.ok, true);
      assert.ok(capGet.toolsMarkdown.includes("结论先行"));

      // 5. Memory CRUD + Search
      const memAdd = (await (
        await fetch(`${base}/api/bots/${botId}/memory`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ text: "控制台默认运行在 18794 端口由插件守护", category: "fact" }),
        })
      ).json()) as { ok: boolean; entry: { id: string } };
      assert.equal(memAdd.ok, true);
      const memSearch = (await (
        await fetch(`${base}/api/bots/${botId}/memory/search?q=${encodeURIComponent("18794")}`)
      ).json()) as { ok: boolean; hits: Array<{ snippet: string }> };
      assert.equal(memSearch.ok, true);
      assert.ok(memSearch.hits.length >= 1);
      const memDel = (await (
        await fetch(`${base}/api/bots/${botId}/memory/${memAdd.entry.id}`, { method: "DELETE" })
      ).json()) as { ok: boolean; removed: boolean };
      assert.equal(memDel.removed, true);

      // 6. Bot enabled toggle & Webhooks CRUD
      const toggleRes = await fetch(`${base}/api/bots/${botId}/enabled`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ enabled: false }),
      });
      assert.equal(toggleRes.status, 200);
      assert.equal(manager.registry.get(botId)?.enabled, false);
      await fetch(`${base}/api/bots/${botId}/enabled`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ enabled: true }),
      });

      const whCreate = (await (
        await fetch(`${base}/api/webhooks`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ name: "演练Hook", connectionId: botId, chatId: "user:demo", source: "generic" }),
        })
      ).json()) as { ok: boolean; webhook: { id: string } };
      assert.equal(whCreate.ok, true);
      assert.equal((await fetch(`${base}/api/webhooks/${whCreate.webhook.id}`, { method: "DELETE" })).status, 200);

      // 7. Full self-contained UI, console info & snapshots routes
      const infoRes = (await (await fetch(`${base}/api/console/info`)).json()) as {
        ok: boolean;
        console: { enabled: boolean; active: boolean; openUrl: string; localUrl: string; publicUrl: string | null };
      };
      assert.equal(infoRes.ok, true);
      assert.equal(infoRes.console.active, true);
      assert.equal(infoRes.console.publicUrl, null);
      assert.equal(infoRes.console.openUrl, infoRes.console.localUrl);

      const snapsRes = (await (await fetch(`${base}/api/snapshots?limit=10`)).json()) as {
        ok: boolean;
        snapshots: unknown[];
      };
      assert.equal(snapsRes.ok, true);
      assert.ok(Array.isArray(snapsRes.snapshots));

      const indexRes = await fetch(`${base}/`);
      assert.equal(indexRes.status, 200);
      assert.ok(indexRes.headers.get("content-security-policy")?.includes("frame-ancestors 'self'"));
      assert.equal(indexRes.headers.get("x-content-type-options"), "nosniff");
      const html = await indexRes.text();
      assert.ok(html.includes("kw-embed"));
      assert.ok(html.includes("./app.js"));
      assert.ok(html.includes("schedule-form"), "内置页应含完整定时任务表单");
      assert.ok(html.includes("mem-add-form"), "内置页应含记忆写入与检索界面");
      assert.ok(html.includes("cap-guides-list"), "内置页应含能力与工具指引编辑器");
      assert.ok(html.includes("webhook-form"), "内置页应含 Webhook 管理表单");
      assert.ok(html.includes("snapshot-list"), "内置页应含配置快照回滚列表");
      assert.equal((await fetch(`${base}/styles.css`)).status, 200);
      assert.equal((await fetch(`${base}/app.js`)).status, 200);

      // 7b. Dynamic console config persistence & URL validation (fully self-contained)
      await assert.rejects(
        () =>
          consoleServer.saveConfigAndReload({
            enabled: true,
            host: "127.0.0.1",
            port: consoleServer.boundPort!,
            publicUrl: "javascript:alert(1)",
          }),
        /仅支持 http:\/\/ 或 https:\/\//,
      );
      const updatedInfo = await consoleServer.saveConfigAndReload({
        enabled: true,
        host: "127.0.0.1",
        port: consoleServer.boundPort!,
        publicUrl: "https://console.example.com/bot",
      });
      assert.equal(updatedInfo.publicUrl, "https://console.example.com/bot");
      assert.equal(updatedInfo.openUrl, "https://console.example.com/bot");
      const restoredInfo = await consoleServer.saveConfigAndReload({
        enabled: true,
        host: "127.0.0.1",
        port: consoleServer.boundPort!,
        publicUrl: "",
      });
      assert.equal(restoredInfo.publicUrl, null);
      assert.equal(restoredInfo.openUrl, restoredInfo.localUrl);

      // 8. Live SSE /api/events
      const sseAbort = new AbortController();
      const sseRes = await fetch(`${base}/api/events`, { signal: sseAbort.signal });
      assert.equal(sseRes.status, 200);
      assert.ok(sseRes.headers.get("content-type")?.includes("text/event-stream"));
      const reader = sseRes.body!.getReader();
      const firstChunk = await reader.read();
      const textChunk = new TextDecoder().decode(firstChunk.value);
      assert.ok(textChunk.includes('"reason":"connected"'));
      sseAbort.abort();
      await reader.cancel().catch(() => {});

      // 9. Plugin-internal supervision: unexpected HTTP server close triggers auto-restart
      const rawBefore = consoleServer.rawServer;
      assert.ok(rawBefore);
      rawBefore.close();

      // Wait up to 1.5s for the supervisor backoff restart to rebind cleanly
      const deadline = Date.now() + 1_500;
      while (Date.now() < deadline && (!consoleServer.active || consoleServer.restarts < 1)) {
        await new Promise((r) => setTimeout(r, 40));
      }
      assert.equal(consoleServer.active, true, "守护进程应在意外退出后自动拉起");
      assert.ok(consoleServer.restarts >= 1, "重启计数应递增");
      const revivedHealth = (await (await fetch(`http://127.0.0.1:${consoleServer.boundPort}/healthz`)).json()) as {
        ok: boolean;
        restarts: number;
      };
      assert.equal(revivedHealth.ok, true);
      assert.ok(revivedHealth.restarts >= 1);

      // 10. HealthMonitor invokes recoverConsole when console reports down
      let recoverCalls = 0;
      const hm = new HealthMonitor({
        listChannelProbes: () => [],
        reconnectChannel: async () => {},
        probeOpenViking: async () => ({ configured: false, ok: true, detail: "off" }),
        probeCallback: () => ({ active: true, detail: "ok" }),
        probeConsole: () => ({ enabled: true, active: false, detail: "端口监听中断" }),
        recoverConsole: async () => {
          recoverCalls += 1;
        },
        notify: async () => {},
      });
      const snap = await hm.checkOnce();
      assert.equal(snap.overall, "down");
      assert.ok(snap.components.some((c) => c.kind === "console" && c.status === "down"));
      assert.equal(recoverCalls, 1);
      hm.stop();

      // 11. CSRF 防护（Sec-Fetch-Site: cross-site -> 403；非 JSON body -> 415）与失败试跑 error 字段透出
      await consoleServer.start();
      const base2 = `http://127.0.0.1:${consoleServer.boundPort!}`;
      const csrfRes = await fetch(`${base2}/api/health/refresh`, {
        method: "POST",
        headers: { "Sec-Fetch-Site": "cross-site" },
      });
      assert.equal(csrfRes.status, 403);

      const badMimeRes = await fetch(`${base2}/api/schedules`, {
        method: "POST",
        headers: { "Content-Type": "text/plain" },
        body: "not-json",
      });
      assert.equal(badMimeRes.status, 415);

      const missingRun = await fetch(`${base2}/api/schedules/nonexistent-id/run`, { method: "POST" });
      const missingJson = (await missingRun.json()) as { ok: boolean; error?: string };
      assert.equal(missingJson.ok, false);
      assert.ok(typeof missingJson.error === "string" && missingJson.error.length > 0);
    } finally {
      await consoleServer.stop();
      await manager.stop();
    }
  } finally {
    if (prevHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = prevHome;
    if (prevEnabled === undefined) delete process.env.PASEO_BOT_CONSOLE_ENABLED;
    else process.env.PASEO_BOT_CONSOLE_ENABLED = prevEnabled;
    await rm(fakeHome, { recursive: true, force: true });
  }
});
