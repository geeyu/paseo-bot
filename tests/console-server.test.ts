import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CONSOLE_APP_JS } from "../server/console-assets.ts";
import { BotConsoleServer } from "../server/console-server.ts";
import { HealthMonitor } from "../server/health-monitor.ts";
import { Manager } from "../server/manager.ts";
import type { AlertIncidentView, OutboundQueueItemView } from "../shared/contracts.ts";
import { imSettings } from "../shared/settings.ts";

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

test("BotConsoleServer：真实 daemonConnected、Outbox 死信与告警 API、活跃 SSE 极速关停与前端归一化", async () => {
  const fakeHome = await mkdtemp(join(tmpdir(), "paseo-bot-console-ops-test-"));
  const prevHome = process.env.PASEO_HOME;
  const prevEnabled = process.env.PASEO_BOT_CONSOLE_ENABLED;
  process.env.PASEO_HOME = fakeHome;
  process.env.PASEO_BOT_CONSOLE_ENABLED = "true";

  try {
    // 1. shared/settings.ts 新增主人告警与免打扰设置向后兼容
    const defaults = imSettings.schema.parse({});
    assert.equal(defaults.ownerAlertBotId, "");
    assert.equal(defaults.ownerAlertChatId, "");
    assert.equal(defaults.alertQuietHoursEnabled, false);
    assert.equal(defaults.alertQuietHoursStart, "23:00");
    assert.equal(defaults.alertQuietHoursEnd, "08:00");
    assert.equal(imSettings.schema.safeParse({ alertQuietHoursStart: "9:00" }).success, false);
    assert.equal(
      imSettings.schema.safeParse({
        ownerAlertBotId: "bot-demo-owner",
        ownerAlertChatId: "user:demo_owner",
        alertQuietHoursEnabled: true,
        alertQuietHoursStart: "22:30",
        alertQuietHoursEnd: "07:30",
      }).success,
      true,
    );

    // 2. 前端 JS 语法合法 + normalizeConversationChatId 正确归一化各渠道（修复飞书话题尾缀 Bug）
    assert.doesNotThrow(() => new Function(CONSOLE_APP_JS), "CONSOLE_APP_JS 应保持合法 JS 语法");
    const normStart = CONSOLE_APP_JS.indexOf("function normalizeConversationChatId(");
    const normEnd = CONSOLE_APP_JS.indexOf("function refreshScheduleChatPicker()");
    assert.ok(normStart >= 0 && normEnd > normStart, "CONSOLE_APP_JS 应包含 normalizeConversationChatId");
    const extractNormalizer = new Function(
      `${CONSOLE_APP_JS.slice(normStart, normEnd)}\nreturn normalizeConversationChatId;`,
    ) as () => (channel: string, rawKey: string) => string;
    const normalizeConversationChatId = extractNormalizer();
    assert.equal(normalizeConversationChatId("feishu", "group:oc_demo_chat:omt_demo_thread"), "oc_demo_chat");
    assert.equal(normalizeConversationChatId("feishu", "dm:oc_demo_dm"), "oc_demo_dm");
    assert.equal(normalizeConversationChatId("feishu", "oc_demo_chat:omt_demo_thread"), "oc_demo_chat");
    assert.equal(normalizeConversationChatId("yach", "group:group:demo_group_1"), "group:demo_group_1");
    assert.equal(normalizeConversationChatId("yach", "dm:user:demo_user_1"), "user:demo_user_1");
    assert.equal(normalizeConversationChatId("qq", "group:group:demo_qq_grp"), "group:demo_qq_grp");
    assert.equal(normalizeConversationChatId("qq", "dm:c2c:demo_qq_u1"), "c2c:demo_qq_u1");
    assert.equal(normalizeConversationChatId("weixin", "dm:wx_demo@im.wechat"), "wx_demo@im.wechat");
    assert.equal(normalizeConversationChatId("feishu", "playground:internal"), "");

    // 3. 构造带 Outbox / Alerts / isDaemonHealthy 桩的 BotConsoleServer
    let daemonHealthy = false;
    const now = Date.now();
    const outboxRecords = new Map<string, OutboundQueueItemView>([
      [
        "ob-dead-1",
        {
          id: "ob-dead-1",
          dedupeKey: "sched:demo:1",
          source: "schedule",
          sourceId: "sched-1",
          sourceName: "每日巡检播报",
          botId: "bot-demo-1",
          channel: "feishu",
          chatId: "oc_demo_chat",
          status: "dead_letter",
          errorClass: "PERMANENT",
          errorCode: "230002",
          lastError: "机器人不在该群聊中",
          attempts: 1,
          maxAttempts: 5,
          nextAttemptAt: now,
          expiresAt: now + 3_600_000,
          providerMsgId: null,
          createdAt: now - 60_000,
          updatedAt: now - 10_000,
          payload: { text: "今日服务巡检汇总：核心接口可用率 99.98%" },
        },
      ],
      [
        "ob-unc-1",
        {
          id: "ob-unc-1",
          dedupeKey: "sched:demo:2",
          source: "schedule",
          sourceId: "sched-2",
          sourceName: "晚间提醒",
          botId: "bot-demo-1",
          channel: "yach",
          chatId: "group:demo_grp",
          status: "uncertain",
          errorClass: "AMBIGUOUS",
          errorCode: "TIMEOUT",
          lastError: "上游超时，结果不确定",
          attempts: 1,
          maxAttempts: 5,
          nextAttemptAt: now,
          expiresAt: now + 3_600_000,
          providerMsgId: null,
          createdAt: now - 30_000,
          updatedAt: now - 5_000,
          payload: { text: "请查收今日任务进展" },
        },
      ],
    ]);

    const alertRecords = new Map<string, AlertIncidentView>([
      [
        "al-open-1",
        {
          id: "al-open-1",
          dedupeKey: "outbox:dead_letter:ob-dead-1",
          severity: "critical",
          category: "delivery_dead_letter",
          botId: "bot-demo-1",
          chatId: "oc_demo_chat",
          title: "定时任务投递进入死信",
          detail: "机器人不在目标群聊中",
          playbookHint: "请将机器人拉回群聊或在控制台转发给主人",
          deadLetterId: "ob-dead-1",
          state: "open",
          occurrences: 2,
          lastNotifiedAt: now - 5_000,
          pendingNotify: false,
          notifiedVia: "yach:bot-owner:user:demo_owner",
          createdAt: now - 120_000,
          updatedAt: now - 5_000,
          resolvedAt: null,
        },
      ],
    ]);

    const recordedCalls: {
      listOutbox?: unknown;
      replay?: { id: string; targetChatId?: string };
      forward?: string;
      discard?: string;
      listAlerts?: unknown;
      ack?: string;
    } = {};

    const consoleServer = new BotConsoleServer({
      home: fakeHome,
      config: { enabled: true, host: "127.0.0.1", port: 0 },
      handlers: {
        isDaemonHealthy: () => daemonHealthy,
        list: async () => ({ channels: [], internalBots: [] }),
        saveEnabled: async () => {
          throw new Error("unused");
        },
        listSchedules: () => ({ schedules: [] }),
        listScheduleRuns: () => ({ runs: [] }),
        upsertSchedule: async () => {
          throw new Error("unused");
        },
        deleteSchedule: async () => ({ removed: false }),
        runScheduleNow: async () => ({ ok: true, status: "ok", delivered: true, detail: null }),
        getSpaceFiles: async () => {
          throw new Error("unused");
        },
        saveSpaceMarkdown: async () => ({ ok: true, spacePath: "" }),
        getSpaceCapabilities: async () => {
          throw new Error("unused");
        },
        saveSpaceCapabilities: async () => {
          throw new Error("unused");
        },
        getMemoryOverview: async () => {
          throw new Error("unused");
        },
        searchMemory: async () => ({ hits: [] }),
        saveMemory: async () => {
          throw new Error("unused");
        },
        forgetMemory: async () => ({ removed: false }),
        consolidateMemory: async () => ({ ok: true, summary: "" }),
        readMemoryDocument: async () => {
          throw new Error("unused");
        },
        listRecentActivity: () => ({ events: [] }),
        listBotActivity: () => ({ events: [] }),
        getHealthStatus: async () => ({ overall: "healthy", checkedAt: new Date(now).toISOString(), components: [] }),
        listWebhooks: () => ({ publicBaseUrl: null, webhooks: [] }),
        upsertWebhook: async () => ({}),
        deleteWebhook: async () => ({ deleted: false }),
        testWebhook: async () => ({}),
        listOutbox: (opts) => {
          recordedCalls.listOutbox = opts;
          let items = [...outboxRecords.values()];
          if (opts?.botId) items = items.filter((i) => i.botId === opts.botId);
          if (opts?.status) items = items.filter((i) => i.status === opts.status);
          return { items: items.slice(0, opts?.limit ?? 30) };
        },
        replayOutbox: async (id, opts) => {
          recordedCalls.replay = { id, targetChatId: opts?.targetChatId };
          const rec = outboxRecords.get(id);
          if (!rec) return { ok: false, record: null, detail: "记录不存在" };
          const updated: OutboundQueueItemView = {
            ...rec,
            status: "replayed",
            chatId: opts?.targetChatId ?? rec.chatId,
          };
          outboxRecords.set(id, updated);
          return { ok: true, record: updated, detail: "重发成功" };
        },
        forwardOutboxToOwner: async (id) => {
          recordedCalls.forward = id;
          const rec = outboxRecords.get(id);
          if (!rec) return { ok: false, detail: "记录不存在" };
          outboxRecords.set(id, { ...rec, status: "forwarded" });
          return { ok: true, detail: "已转发至主人私聊" };
        },
        discardOutbox: (id) => {
          recordedCalls.discard = id;
          const rec = outboxRecords.get(id);
          if (!rec) return { ok: false, record: null };
          const updated: OutboundQueueItemView = { ...rec, status: "discarded" };
          outboxRecords.set(id, updated);
          return { ok: true, record: updated };
        },
        listAlerts: (opts) => {
          recordedCalls.listAlerts = opts;
          let alerts = [...alertRecords.values()];
          if (opts?.state) alerts = alerts.filter((a) => a.state === opts.state);
          if (opts?.botId) alerts = alerts.filter((a) => a.botId === opts.botId);
          return { alerts: alerts.slice(0, opts?.limit ?? 30) };
        },
        ackAlert: (id) => {
          recordedCalls.ack = id;
          const al = alertRecords.get(id);
          if (!al) return { ok: false, alert: null };
          const updated: AlertIncidentView = { ...al, state: "acked" };
          alertRecords.set(id, updated);
          return { ok: true, alert: updated };
        },
        subscribeEvents: () => () => {},
        eventSnapshot: (reason = "snapshot", connectionId = null) => ({
          version: 1,
          reason,
          connectionId,
          at: new Date().toISOString(),
        }),
      },
    });

    try {
      const started = await consoleServer.start();
      assert.equal(started, true);
      const base = `http://127.0.0.1:${consoleServer.boundPort!}`;

      // A. /healthz 真实反映 isDaemonHealthy() === false / true
      const hFalse = (await (await fetch(`${base}/healthz`)).json()) as { ok: boolean; daemonConnected: boolean };
      assert.equal(hFalse.ok, true);
      assert.equal(hFalse.daemonConnected, false);

      daemonHealthy = true;
      const hTrue = (await (await fetch(`${base}/healthz`)).json()) as { ok: boolean; daemonConnected: boolean };
      assert.equal(hTrue.daemonConnected, true);

      // B. /api/bootstrap 返回 alerts (open) 与 deadLetters (dead_letter)
      const boot = (await (await fetch(`${base}/api/bootstrap`)).json()) as {
        ok: boolean;
        alerts: AlertIncidentView[];
        deadLetters: OutboundQueueItemView[];
      };
      assert.equal(boot.ok, true);
      assert.equal(boot.alerts.length, 1);
      assert.equal(boot.alerts[0]!.id, "al-open-1");
      assert.equal(boot.deadLetters.length, 1);
      assert.equal(boot.deadLetters[0]!.id, "ob-dead-1");

      // C. HTML 运维页包含告警/死信卡片与顶栏红点角标
      const html = await (await fetch(`${base}/`)).text();
      assert.ok(html.includes('id="alert-list"'));
      assert.ok(html.includes('id="dead-letter-list"'));
      assert.ok(html.includes('id="btn-ops-alert-badge"'));

      // D. GET /api/outbox 与状态/机器人筛选
      const obList = (await (
        await fetch(`${base}/api/outbox?botId=bot-demo-1&status=uncertain&limit=10`)
      ).json()) as { ok: boolean; items: OutboundQueueItemView[] };
      assert.equal(obList.ok, true);
      assert.equal(obList.items.length, 1);
      assert.equal(obList.items[0]!.id, "ob-unc-1");
      assert.deepEqual(recordedCalls.listOutbox, { botId: "bot-demo-1", status: "uncertain", limit: 10 });

      // E. POST /api/outbox/:id/replay（支持可选 targetChatId）
      const replayRes = (await (
        await fetch(`${base}/api/outbox/ob-dead-1/replay`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ targetChatId: "oc_demo_alt" }),
        })
      ).json()) as { ok: boolean; record: OutboundQueueItemView; detail: string };
      assert.equal(replayRes.ok, true);
      assert.equal(replayRes.record.status, "replayed");
      assert.equal(replayRes.record.chatId, "oc_demo_alt");
      assert.deepEqual(recordedCalls.replay, { id: "ob-dead-1", targetChatId: "oc_demo_alt" });

      // F. POST /api/outbox/:id/forward
      const fwdRes = (await (
        await fetch(`${base}/api/outbox/ob-unc-1/forward`, { method: "POST" })
      ).json()) as { ok: boolean; detail: string };
      assert.equal(fwdRes.ok, true);
      assert.equal(recordedCalls.forward, "ob-unc-1");

      // G. POST /api/outbox/:id/discard
      const discRes = (await (
        await fetch(`${base}/api/outbox/ob-unc-1/discard`, { method: "POST" })
      ).json()) as { ok: boolean; record: OutboundQueueItemView };
      assert.equal(discRes.ok, true);
      assert.equal(discRes.record.status, "discarded");
      assert.equal(recordedCalls.discard, "ob-unc-1");

      // H. GET /api/alerts & POST /api/alerts/:id/ack
      const alertsList = (await (
        await fetch(`${base}/api/alerts?state=open&botId=bot-demo-1&limit=15`)
      ).json()) as { ok: boolean; alerts: AlertIncidentView[] };
      assert.equal(alertsList.ok, true);
      assert.equal(alertsList.alerts.length, 1);
      assert.deepEqual(recordedCalls.listAlerts, { state: "open", botId: "bot-demo-1", limit: 15 });

      const ackRes = (await (
        await fetch(`${base}/api/alerts/al-open-1/ack`, { method: "POST" })
      ).json()) as { ok: boolean; alert: AlertIncidentView };
      assert.equal(ackRes.ok, true);
      assert.equal(ackRes.alert.state, "acked");
      assert.equal(recordedCalls.ack, "al-open-1");

      // I. 新增路由受 CSRF 防护保护（含 cross-site / same-site 跨端口 / 异源 Origin / 非 JSON Body）
      const csrfBlocked = await fetch(`${base}/api/alerts/al-open-1/ack`, {
        method: "POST",
        headers: { "Sec-Fetch-Site": "cross-site" },
      });
      assert.equal(csrfBlocked.status, 403);

      const csrfSameSiteCrossPort = await fetch(`${base}/api/alerts/al-open-1/ack`, {
        method: "POST",
        headers: { "Sec-Fetch-Site": "same-site" },
      });
      assert.equal(csrfSameSiteCrossPort.status, 403);

      const csrfOriginMismatch = await fetch(`${base}/api/outbox/ob-unc-1/discard`, {
        method: "POST",
        headers: { Origin: "http://127.0.0.1:3000" },
      });
      assert.equal(csrfOriginMismatch.status, 403);

      const csrfMissingContentType = await fetch(`${base}/api/outbox/ob-dead-1/replay`, {
        method: "POST",
        headers: { "Content-Type": "text/plain" },
        body: "targetChatId=evil",
      });
      assert.equal(csrfMissingContentType.status, 415);

      // J. 活跃 SSE 连接下 stop() 应在 500ms 内迅速完成（避免阻塞宿主 2s 强杀）
      const sseController = new AbortController();
      const sseRes = await fetch(`${base}/api/events`, { signal: sseController.signal });
      assert.equal(sseRes.status, 200);
      const sseReader = sseRes.body!.getReader();
      const first = await sseReader.read();
      assert.ok(new TextDecoder().decode(first.value).includes('"reason":"connected"'));

      // 保持 SSE 连接活跃不主动 abort，直接调用 stop() 验证极速关停
      const stopStart = Date.now();
      await consoleServer.stop();
      const stopElapsed = Date.now() - stopStart;
      assert.ok(stopElapsed < 500, `存在活跃 SSE 连接时 stop() 应 < 500ms，实际耗时 ${stopElapsed}ms`);

      sseController.abort();
      await sseReader.cancel().catch(() => {});
    } finally {
      await consoleServer.stop();
    }
  } finally {
    if (prevHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = prevHome;
    if (prevEnabled === undefined) delete process.env.PASEO_BOT_CONSOLE_ENABLED;
    else process.env.PASEO_BOT_CONSOLE_ENABLED = prevEnabled;
    await rm(fakeHome, { recursive: true, force: true });
  }
});
