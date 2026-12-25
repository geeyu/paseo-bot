import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { extractChatIdFromConvKey } from "../server/manager.ts";
import { exportBotTemplate } from "../server/config-snapshots.ts";
import { buildSessionMemoryContext } from "../server/memory.ts";
import { RuntimeDb } from "../server/runtime-db.ts";
import { managedConsolidationId, parseNaturalTrigger, Scheduler, validateAndPreviewTrigger } from "../server/scheduler.ts";
import { readSpaceCapabilities, saveSpaceCapabilities } from "../server/space-config.ts";
import { buildBotAgentTools } from "../server/tools.ts";
import { connectionSchema, emptyBotConfig, emptyPolicy, type Connection } from "../shared/config.ts";

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "paseo-im-sched-"));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function makeBot(overrides?: Partial<Connection>): Connection {
  return connectionSchema.parse({
    id: randomUUID(),
    channel: "internal",
    name: "测试机器人",
    enabled: true,
    target: null,
    policy: emptyPolicy(),
    bindings: {},
    bot: emptyBotConfig(),
    revision: 0,
    ...overrides,
  });
}

test("croner 表达式校验与下次触发预览", () => {
  const next = validateAndPreviewTrigger({ type: "cron", expr: "0 23 * * *", timezone: "Asia/Shanghai" });
  assert.ok(next && !Number.isNaN(Date.parse(next)));

  assert.throws(
    () => validateAndPreviewTrigger({ type: "cron", expr: "invalid-cron-expr", timezone: "Asia/Shanghai" }),
    /无效的 Cron/,
  );

  assert.throws(
    () => validateAndPreviewTrigger({ type: "once", runAt: "not-a-date" }),
    /无效的一次性时间/,
  );
});

test("Scheduler CRUD、持久化重载、立即试跑与 once 自动停用", async () => {
  await withTempDir(async (dir) => {
    const filePath = join(dir, "schedules.json");
    const botId = randomUUID();
    const executed: string[] = [];

    const scheduler = new Scheduler({
      path: filePath,
      execute: async (entry) => {
        executed.push(`${entry.kind}:${entry.name}`);
        return { status: "ok", detail: "完成", preview: "已发送" };
      },
    });
    await scheduler.load();

    const cronTask = await scheduler.upsert({
      connectionId: botId,
      name: "晨间站会提醒",
      kind: "reminder_text",
      trigger: { type: "cron", expr: "0 9 * * 1-5", timezone: "Asia/Shanghai" },
      payload: "准备站会",
    });
    assert.ok(cronTask.nextRunAt);

    const futureIso = new Date(Date.now() + 3_600_000).toISOString();
    const onceTask = await scheduler.upsert({
      connectionId: botId,
      name: "一次性发布提醒",
      kind: "reminder_text",
      trigger: { type: "once", runAt: futureIso },
      payload: "检查灰度指标",
    });
    assert.equal(onceTask.enabled, true);

    const runResult = await scheduler.runNow(onceTask.id);
    assert.equal(runResult.ok, true);
    assert.equal(runResult.status, "ok");
    assert.deepEqual(executed, ["reminder_text:一次性发布提醒"]);

    // One-shot job auto-disables after running
    const afterRun = scheduler.get(onceTask.id);
    assert.equal(afterRun?.enabled, false);
    assert.equal(afterRun?.lastStatus, "ok");
    scheduler.stop();

    // Reload from disk in a fresh Scheduler instance
    const reloaded = new Scheduler({
      path: filePath,
      execute: async () => ({ status: "ok" }),
    });
    await reloaded.load();
    assert.equal(reloaded.list(botId).length, 2);
    assert.equal(await reloaded.remove(cronTask.id), true);
    assert.equal(reloaded.list(botId).length, 1);
    reloaded.stop();
  });
});

test("syncManagedConsolidation 自动同步并清理夜间记忆整理任务", async () => {
  await withTempDir(async (dir) => {
    const scheduler = new Scheduler({
      path: join(dir, "schedules.json"),
      execute: async () => ({ status: "ok" }),
    });
    await scheduler.load();

    const bot = makeBot();
    await scheduler.syncManagedConsolidation(bot, true);
    const managedId = managedConsolidationId(bot.id);
    const created = scheduler.get(managedId);
    assert.ok(created);
    assert.equal(created.kind, "memory_consolidate");
    assert.equal(created.managed, true);

    // Disabling memory removes the managed job
    const disabledBot = connectionSchema.parse({
      ...bot,
      bot: {
        ...emptyBotConfig(),
        memory: { ...emptyBotConfig().memory, enabled: false },
      },
    });
    await scheduler.syncManagedConsolidation(disabledBot, true);
    assert.equal(scheduler.get(managedId), undefined);

    scheduler.stop();
  });
});

test("extractChatIdFromConvKey 完整保留带冒号前缀的知音楼/QQ chatId 并兼容飞书话题", () => {
  assert.equal(extractChatIdFromConvKey("dm:user:user_demo_1001"), "user:user_demo_1001");
  assert.equal(extractChatIdFromConvKey("group:group:cid_9988"), "group:cid_9988");
  assert.equal(extractChatIdFromConvKey("dm:c2c:qq_open_1"), "c2c:qq_open_1");
  assert.equal(extractChatIdFromConvKey("dm:oc_feishu_1"), "oc_feishu_1");
  assert.equal(extractChatIdFromConvKey("group:oc_feishu_2:omt_thread_9"), "oc_feishu_2");
  assert.equal(extractChatIdFromConvKey("playground:main"), null);
  assert.equal(extractChatIdFromConvKey(undefined), null);
});

test("Scheduler 漏触发补发：24h 内未执行的 once 提醒在重启加载后自动补发并停用", async () => {
  await withTempDir(async (dir) => {
    const filePath = join(dir, "schedules.json");
    const botId = randomUUID();
    const fired: string[] = [];

    const s1 = new Scheduler({ path: filePath, execute: async () => ({ status: "ok" }), catchUpDelayMs: 30 });
    await s1.load();
    // Seed an overdue-by-2min reminder and an ancient 48h-old reminder directly via upsert
    const recent = await s1.upsert({
      connectionId: botId,
      chatId: "user:user_demo_1001",
      name: "休眠错过的提醒",
      kind: "reminder_text",
      trigger: { type: "once", runAt: new Date(Date.now() - 120_000).toISOString() },
      payload: "补发提醒",
    });
    const ancient = await s1.upsert({
      connectionId: botId,
      chatId: "user:user_demo_1001",
      name: "两天前过期提醒",
      kind: "reminder_text",
      trigger: { type: "once", runAt: new Date(Date.now() - 48 * 3_600_000).toISOString() },
      payload: "不再补发",
    });
    s1.stop();

    const s2 = new Scheduler({
      path: filePath,
      catchUpDelayMs: 30,
      execute: async (entry) => {
        fired.push(entry.id);
        return { status: "ok", detail: "补发成功" };
      },
    });
    await s2.load();
    await new Promise((r) => setTimeout(r, 120));
    assert.deepEqual(fired, [recent.id]);
    assert.equal(s2.get(recent.id)?.enabled, false);
    assert.equal(s2.get(recent.id)?.lastStatus, "ok");
    assert.equal(fired.includes(ancient.id), false);
    s2.stop();
  });
});

test("RuntimeDb.schedule_runs 与 Scheduler onRunComplete 完整记录自动/手动运行与送达状态", async () => {
  await withTempDir(async (dir) => {
    const db = new RuntimeDb(join(dir, "runtime.sqlite"));
    const botId = randomUUID();
    const scheduler = new Scheduler({
      path: join(dir, "schedules.json"),
      execute: async (entry) => ({
        status: entry.name.includes("失败") ? "error" : "ok",
        delivered: !entry.name.includes("失败"),
        detail: entry.name.includes("失败") ? "未绑定会话" : "已送达",
        preview: "早报摘要",
      }),
      onRunComplete: (ev) => {
        db.recordScheduleRun({
          scheduleId: ev.entry.id,
          botId: ev.entry.connectionId,
          scheduleName: ev.entry.name,
          kind: ev.entry.kind,
          triggerSource: ev.triggerSource,
          status: ev.status,
          delivered: ev.delivered,
          detail: ev.detail,
          outputPreview: ev.preview,
          durationMs: ev.durationMs,
          startedAt: ev.startedAt,
        });
      },
    });
    await scheduler.load();

    const okJob = await scheduler.upsert({
      connectionId: botId,
      name: "晨间早报",
      kind: "reminder_text",
      trigger: { type: "cron", expr: "0 9 * * *", timezone: "Asia/Shanghai" },
      payload: "早安",
    });
    const failJob = await scheduler.upsert({
      connectionId: botId,
      name: "投递失败任务",
      kind: "reminder_text",
      trigger: { type: "cron", expr: "0 10 * * *", timezone: "Asia/Shanghai" },
      payload: "测试",
    });

    const r1 = await scheduler.runNow(okJob.id);
    assert.equal(r1.ok, true);
    assert.equal(r1.delivered, true);

    const r2 = await scheduler.runNow(failJob.id);
    assert.equal(r2.ok, false);
    assert.equal(r2.delivered, false);

    const okRuns = db.listScheduleRuns({ scheduleId: okJob.id });
    assert.equal(okRuns.length, 1);
    assert.equal(okRuns[0]!.delivered, true);
    assert.equal(okRuns[0]!.triggerSource, "manual");

    const allRuns = db.listScheduleRuns({ botId });
    assert.equal(allRuns.length, 2);

    scheduler.stop();
    db.close();
  });
});

test("Agent 全套定时工具（create/list/update/toggle/delete/run）与 Space capabilities.json / TOOLS.md 驱动", async () => {
  await withTempDir(async (dir) => {
    const bot = makeBot();
    const saved = await saveSpaceCapabilities(dir, bot.name, {
      version: 1,
      builtin: { memory: true, scheduler: true, a2a: false, knowledge: true },
      knowledgeNamespaces: ["viking://resources/knowledge/demo/"],
      toolGuides: [
        {
          id: "tg_1",
          name: "日志巡检指引",
          enabled: true,
          category: "ops",
          whenToUse: "当用户询问线上错误率或接口超时时",
          instructions: "先查近 1 小时错误聚合，再定位具体 trace。",
          guardrails: "严禁输出密钥与手机号原文。",
        },
      ],
      extraPrompt: "结论先行，附关键数据。",
    });
    assert.ok(saved.toolsMarkdown.includes("日志巡检指引"));
    assert.ok(saved.toolsMarkdown.includes("im_schedule_update"));

    const loaded = await readSpaceCapabilities(dir, bot.name, bot.bot);
    assert.equal(loaded.exists, true);
    assert.equal(loaded.capabilities.toolGuides.length, 1);

    const ctx = await buildSessionMemoryContext(dir, bot.bot, { botName: bot.name });
    assert.ok(ctx.includes("能力配置与工具指引 (TOOLS.md"));
    assert.ok(ctx.includes("日志巡检指引"));

    const scheduler = new Scheduler({
      path: join(dir, "schedules.json"),
      execute: async () => ({ status: "ok", delivered: true, detail: "ok", preview: "ok" }),
    });
    await scheduler.load();

    const tools = buildBotAgentTools({
      bot,
      spacePath: dir,
      defaultChatId: "user:demo",
      a2aTrace: [],
      scheduler,
      a2a: {} as never,
      onMemoryChanged: () => {},
    });
    const byName = new Map(tools.map((t) => [t.name, t]));
    assert.ok(byName.has("im_schedule_create"));
    assert.ok(byName.has("im_schedule_list"));
    assert.ok(byName.has("im_schedule_update"));
    assert.ok(byName.has("im_schedule_toggle"));
    assert.ok(byName.has("im_schedule_delete"));
    assert.ok(byName.has("im_schedule_run"));
    // Space capabilities disabled a2a -> im_bot_ask must not be injected!
    assert.equal(byName.has("im_bot_ask"), false);

    const toolCtx = {} as never;
    const createdRes = await byName.get("im_schedule_create")!.execute(
      {
        name: "喝水提醒",
        kind: "reminder_text",
        cron: "0 10 * * *",
        payload: "记得喝水",
      },
      toolCtx,
    );
    const createdId = (createdRes.structuredContent as { schedule: { id: string } }).schedule.id;

    await byName.get("im_schedule_update")!.execute(
      { id: createdId, name: "早间喝水提醒", payload: "多喝温水" },
      toolCtx,
    );
    assert.equal(scheduler.get(createdId)?.name, "早间喝水提醒");

    await byName.get("im_schedule_toggle")!.execute({ id: createdId, enabled: false }, toolCtx);
    assert.equal(scheduler.get(createdId)?.enabled, false);

    const delRes = await byName.get("im_schedule_delete")!.execute({ id: createdId }, toolCtx);
    assert.equal((delRes.structuredContent as { removed: boolean }).removed, true);
    assert.equal(scheduler.get(createdId), undefined);

    // Exporting template from internal bot must also succeed
    const tpl = exportBotTemplate(bot);
    assert.equal(tpl.channel, "internal");

    await scheduler.stop();
  });
});

test("禁止 6 段秒级 Cron 表达式并支持自然语言时区校准", () => {
  assert.throws(
    () => parseNaturalTrigger("*/10 * * * * *", { timezone: "Asia/Shanghai" }),
    /6 段秒级 Cron/,
  );
  assert.throws(
    () => validateAndPreviewTrigger({ type: "cron", expr: "0/5 * * * * *", timezone: "Asia/Shanghai" }),
    /无效的 Cron.*6 段秒级/,
  );

  // 自然语言按 Asia/Shanghai 校准：2026-06-01T00:00:00Z = 08:00 CST，今天上午9点 => 01:00:00Z，30分钟后 => 00:30:00Z
  const ref = new Date("2026-06-01T00:00:00.000Z");
  const nineAm = parseNaturalTrigger("今天上午9点", { timezone: "Asia/Shanghai", referenceDate: ref });
  assert.equal(nineAm.type, "once");
  assert.equal(nineAm.runAt, "2026-06-01T01:00:00.000Z");

  const in30mZh = parseNaturalTrigger("30分钟后", { timezone: "Asia/Shanghai", referenceDate: ref });
  assert.equal(in30mZh.type, "once");
  assert.equal(in30mZh.runAt, "2026-06-01T00:30:00.000Z");

  const in30mEn = parseNaturalTrigger("in 30 minutes", { timezone: "Asia/Shanghai", referenceDate: ref });
  assert.equal(in30mEn.type, "once");
  assert.equal(in30mEn.runAt, "2026-06-01T00:30:00.000Z");

  // 群聊 group: 目标在带 channel 归一化时绝不发生二次脱壳
  assert.equal(extractChatIdFromConvKey("group:cid_9988", "yach"), "group:cid_9988");
  assert.equal(extractChatIdFromConvKey("group:group:cid_9988", "yach"), "group:cid_9988");
});

test("Cron 15 分钟 Misfire 补发、heartbeat 不补陈旧巡检、slot_key 幂等占坑防重", async () => {
  await withTempDir(async (dir) => {
    const db = new RuntimeDb(join(dir, "runtime.sqlite"));
    const botId = randomUUID();
    // 选定 2026-12-25 09:05:00+08:00，对应 09:00 触发点已错过 5 分钟（在 15m 窗口内）
    const createdAt = "2026-12-25T08:00:00.000+08:00";
    const bootTimeMs = Date.parse("2026-12-25T09:05:00.000+08:00");

    const seedEntry = (id: string, name: string, kind: "reminder_text" | "heartbeat", expr: string, lastRunAt: string | null) => {
      db.upsertScheduleRaw({
        id,
        connectionId: botId,
        updatedAt: createdAt,
        json: JSON.stringify({
          id,
          connectionId: botId,
          chatId: "group:g_ops_1",
          name,
          kind,
          trigger: { type: "cron", expr, timezone: "Asia/Shanghai" },
          payload: "检查日报",
          enabled: true,
          managed: false,
          createdAt,
          updatedAt: createdAt,
          lastRunAt,
          lastStatus: null,
          lastError: null,
          lastOutputPreview: null,
          nextRunAt: null,
        }),
      });
    };

    // 1. 错过 5 分钟的常规 Cron -> 应补跑 1 次
    seedEntry("sched_misfire_ok", "晨间简报", "reminder_text", "0 9 * * *", null);
    // 2. 错过 5 分钟的 heartbeat -> 恒为 do_nothing，不得补跑陈旧巡检
    seedEntry("sched_misfire_hb", "定时心跳", "heartbeat", "0 9 * * *", null);
    // 3. 错过 25 分钟（超出 15m 窗口）-> 不补跑
    seedEntry("sched_misfire_old", "超窗任务", "reminder_text", "40 8 * * *", null);

    const fired: Array<{ id: string; source: string; slotKey: string | null }> = [];
    const s1 = new Scheduler({
      db,
      now: () => bootTimeMs,
      catchUpDelayMs: 20,
      execute: async (entry, meta) => {
        fired.push({ id: entry.id, source: meta.triggerSource, slotKey: meta.slotKey });
        return { status: "ok", delivered: true, detail: "补发已送达" };
      },
    });
    await s1.load();
    await new Promise((r) => setTimeout(r, 120));
    await s1.stop();

    assert.equal(fired.length, 1);
    assert.equal(fired[0]?.id, "sched_misfire_ok");
    assert.equal(fired[0]?.source, "catchup");
    assert.ok(fired[0]?.slotKey?.startsWith("sched_misfire_ok:2026-12-25T01:00"));

    // 模拟 1 分钟后再次重启（仍在 15m 窗口内）且手工重置 lastRunAt=null，验证 SQLite slot_key 唯一索引仍幂等防重！
    db.upsertScheduleRaw({
      id: "sched_misfire_ok",
      connectionId: botId,
      updatedAt: createdAt,
      json: JSON.stringify({
        id: "sched_misfire_ok",
        connectionId: botId,
        chatId: "group:g_ops_1",
        name: "晨间简报",
        kind: "reminder_text",
        trigger: { type: "cron", expr: "0 9 * * *", timezone: "Asia/Shanghai" },
        payload: "检查日报",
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

    const fired2: string[] = [];
    const s2 = new Scheduler({
      db,
      now: () => bootTimeMs + 60_000,
      catchUpDelayMs: 20,
      execute: async (entry) => {
        fired2.push(entry.id);
        return { status: "ok", delivered: true };
      },
    });
    await s2.load();
    await new Promise((r) => setTimeout(r, 120));
    await s2.stop();
    assert.deepEqual(fired2, [], "同一 slot_key 已被 SQLite 唯一索引占坑，二次重启必须幂等跳过防重发");

    db.checkpointAndClose();
  });
});

test("一次性任务失败不锁死僵尸、连续 5 次失败自动熔断、以及 Boot Reaper 收割中断任务", async () => {
  await withTempDir(async (dir) => {
    const db = new RuntimeDb(join(dir, "runtime.sqlite"));
    const botId = randomUUID();

    // 预先写入一条残留 running 记录，模拟上次进程被强杀中断
    db.tryClaimScheduleSlot({
      id: "run_crashed_1",
      scheduleId: "sched_prev",
      botId,
      scheduleName: "中断巡检",
      kind: "agent_prompt",
      triggerSource: "auto",
      slotKey: "sched_prev:2026-12-25T00:00",
      startedAt: "2026-12-25T00:00:00.000Z",
    });

    const reapedIds: string[] = [];
    const circuitOpenedEvents: Array<{ id: string; detail: string }> = [];
    let shouldFailOnce = true;

    const s1 = new Scheduler({
      db,
      catchUpDelayMs: 20,
      circuitBreakerThreshold: 5,
      onCrashedRunsReaped: (runs) => {
        for (const r of runs) reapedIds.push(r.id);
      },
      onCircuitOpen: (entry, detail) => {
        circuitOpenedEvents.push({ id: entry.id, detail });
      },
      execute: async (entry) => {
        if (entry.name === "一次提醒重试") {
          if (shouldFailOnce) {
            return { status: "error", delivered: false, detail: "瞬态通道异常" };
          }
          return { status: "ok", delivered: true, detail: "补发恢复送达" };
        }
        return { status: "error", delivered: false, detail: "目标群不存在" };
      },
    });
    await s1.load();
    assert.deepEqual(reapedIds, ["run_crashed_1"], "Boot Reaper 应在 load 时收割残留 running 记录");
    assert.equal(db.getScheduleRun("run_crashed_1")?.status, "error");
    assert.equal(db.getScheduleRun("run_crashed_1")?.errorClass, "INTERRUPTED");

    // 1. 一次性任务首次补发失败会写入 lastRunAt + lastStatus=error，重启后不能变僵尸，应再次补发直到成功
    const onceTask = await s1.upsert({
      connectionId: botId,
      chatId: "user:u_owner",
      name: "一次提醒重试",
      kind: "reminder_text",
      trigger: { type: "once", runAt: new Date(Date.now() - 60_000).toISOString() },
      payload: "记得开会",
    });
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(s1.get(onceTask.id)?.lastStatus, "error");
    assert.equal(s1.get(onceTask.id)?.enabled, true, "失败的一次性任务不得被误停用");

    // 2. 连续 5 次失败自动熔断暂停
    const flakyTask = await s1.upsert({
      connectionId: botId,
      chatId: "group:g_missing",
      name: "持续失败任务",
      kind: "reminder_text",
      trigger: { type: "cron", expr: "0 23 * * *", timezone: "Asia/Shanghai" },
      payload: "测试熔断",
    });
    for (let i = 1; i <= 5; i += 1) {
      await s1.runNow(flakyTask.id);
    }
    const afterTrip = s1.get(flakyTask.id);
    assert.equal(afterTrip?.enabled, false, "连续失败 5 次必须自动熔断停用");
    assert.ok(afterTrip?.lastError?.includes("已连续失败 5 次自动熔断暂停"));
    assert.equal(circuitOpenedEvents.length, 1);
    assert.equal(circuitOpenedEvents[0]?.id, flakyTask.id);

    await s1.stop();

    // 3. 重启后，上次失败的一次性任务仍处于 24h 窗口内且 lastStatus !== "ok" -> 自动重试并成功停用！
    shouldFailOnce = false;
    const s2 = new Scheduler({
      db,
      catchUpDelayMs: 20,
      execute: async () => ({ status: "ok", delivered: true, detail: "补发恢复送达" }),
    });
    await s2.load();
    await new Promise((r) => setTimeout(r, 120));
    const recoveredOnce = s2.get(onceTask.id);
    assert.equal(recoveredOnce?.lastStatus, "ok");
    assert.equal(recoveredOnce?.enabled, false, "补发成功后一次性任务自动停用");
    await s2.stop();

    db.checkpointAndClose();
  });
});

test("Scheduler 回归修复：upsert 不触发 15 分钟 misfire、无偏移 ISO 按 Asia/Shanghai 解析、Boot Reaper 收割中断 once 后允许 :retry1、启动期 stop 防幽灵 Cron", async () => {
  // 1. once 无偏移 ISO 默认按 Asia/Shanghai 解析（09:00 CST => 01:00Z），避免 UTC 服务器偏移 8 小时
  const parsedIso = parseNaturalTrigger("2026-12-25T09:00:00");
  assert.equal(parsedIso.type, "once");
  assert.equal(parsedIso.runAt, "2026-12-25T01:00:00.000Z");
  assert.equal(
    validateAndPreviewTrigger({ type: "once", runAt: "2026-12-25T09:00:00" }),
    "2026-12-25T01:00:00.000Z",
  );

  await withTempDir(async (dir) => {
    const db = new RuntimeDb(join(dir, "runtime.sqlite"));
    const botId = randomUUID();
    const bootNowMs = Date.parse("2026-12-25T09:05:00.000+08:00");
    const createdYesterday = "2026-12-24T08:00:00.000+08:00";

    try {
      // 2. upsert() 编辑或重新启用旧 Cron 任务时，严禁误触发 15 分钟 misfire 补发
      db.upsertScheduleRaw({
        id: "sched_paused_old",
        connectionId: botId,
        updatedAt: createdYesterday,
        json: JSON.stringify({
          id: "sched_paused_old",
          connectionId: botId,
          chatId: "group:g_ops_1",
          name: "被暂停的早报",
          kind: "reminder_text",
          trigger: { type: "cron", expr: "0 9 * * *", timezone: "Asia/Shanghai" },
          payload: "早报",
          enabled: false,
          managed: false,
          createdAt: createdYesterday,
          updatedAt: createdYesterday,
          lastRunAt: null,
          lastStatus: null,
          lastError: null,
          lastOutputPreview: null,
          nextRunAt: null,
        }),
      });

      const upsertFired: string[] = [];
      const sUpsert = new Scheduler({
        db,
        now: () => bootNowMs,
        catchUpDelayMs: 20,
        execute: async (entry) => {
          upsertFired.push(entry.id);
          return { status: "ok", delivered: true };
        },
      });
      await sUpsert.load();
      // 09:05 重新启用 09:00 的旧任务 -> 不得立即补发 09:00 的 misfire 槽位
      await sUpsert.upsert({
        id: "sched_paused_old",
        connectionId: botId,
        chatId: "group:g_ops_1",
        name: "重新启用的早报",
        kind: "reminder_text",
        trigger: { type: "cron", expr: "0 9 * * *", timezone: "Asia/Shanghai" },
        payload: "早报",
        enabled: true,
      });
      await new Promise((r) => setTimeout(r, 100));
      assert.deepEqual(upsertFired, [], "upsert() 编辑/重新启用旧任务不得触发 15 分钟 misfire 补发");
      await sUpsert.stop();

      // 3. Boot Reaper 收割中断的 once 任务后回写 lastStatus="error" 与 lastRunAt=finishedAt，允许算出 :retry1 成功补发
      const onceRunAtIso = "2026-12-25T09:03:00.000+08:00"; // 对应 UTC 01:03，落后 bootNowMs 2 分钟
      db.upsertScheduleRaw({
        id: "sched_once_crashed",
        connectionId: botId,
        updatedAt: createdYesterday,
        json: JSON.stringify({
          id: "sched_once_crashed",
          connectionId: botId,
          chatId: "user:u_owner",
          name: "崩溃中断的一次性提醒",
          kind: "reminder_text",
          trigger: { type: "once", runAt: onceRunAtIso },
          payload: "发版提醒",
          enabled: true,
          managed: false,
          createdAt: createdYesterday,
          updatedAt: createdYesterday,
          lastRunAt: null,
          lastStatus: null,
          lastError: null,
          lastOutputPreview: null,
          nextRunAt: null,
        }),
      });
      // 模拟崩溃前已占坑原始槽位且处于 running 状态
      db.tryClaimScheduleSlot({
        id: "run_once_interrupted",
        scheduleId: "sched_once_crashed",
        botId,
        scheduleName: "崩溃中断的一次性提醒",
        kind: "reminder_text",
        triggerSource: "auto",
        slotKey: "sched_once_crashed:2026-12-25T01:03",
        startedAt: onceRunAtIso,
      });

      const retriedSlots: Array<{ id: string; slotKey: string | null }> = [];
      const sReap = new Scheduler({
        db,
        now: () => bootNowMs,
        catchUpDelayMs: 20,
        execute: async (entry, meta) => {
          if (entry.id === "sched_once_crashed") {
            retriedSlots.push({ id: entry.id, slotKey: meta.slotKey });
          }
          return { status: "ok", delivered: true, detail: "重试成功" };
        },
      });
      await sReap.load();
      // 刚 load 完成（补发 timer 未到前）即可见 Boot Reaper 已回写 lastStatus="error" 与 lastRunAt
      const afterReap = sReap.get("sched_once_crashed");
      assert.equal(afterReap?.lastStatus, "error");
      assert.equal(afterReap?.lastRunAt, new Date(bootNowMs).toISOString());

      await new Promise((r) => setTimeout(r, 120));
      assert.equal(retriedSlots.length, 1, "被 Boot Reaper 收割的中断 once 任务必须能算出 :retry1 成功补发");
      assert.equal(retriedSlots[0]?.slotKey, "sched_once_crashed:2026-12-25T01:03:retry1");
      assert.equal(sReap.get("sched_once_crashed")?.lastStatus, "ok");
      assert.equal(sReap.get("sched_once_crashed")?.enabled, false);
      await sReap.stop();

      // 4. 启动期并发 stop() 防止幽灵 Cron（在 load 挂起期间调用 stop，不得再 arm 任务）
      db.tryClaimScheduleSlot({
        id: "run_stop_race",
        scheduleId: "sched_paused_old",
        botId,
        scheduleName: "竞态任务",
        kind: "reminder_text",
        triggerSource: "auto",
        slotKey: "sched_paused_old:2026-12-25T00:00",
        startedAt: "2026-12-25T00:00:00.000Z",
      });
      const ghostFired: string[] = [];
      const reapDeferred: { resolve?: () => void } = {};
      const sGhost = new Scheduler({
        db,
        now: () => bootNowMs,
        catchUpDelayMs: 15,
        onCrashedRunsReaped: async () => {
          await new Promise<void>((resolve) => {
            reapDeferred.resolve = resolve;
          });
        },
        execute: async (entry) => {
          ghostFired.push(entry.id);
          return { status: "ok", delivered: true };
        },
      });
      const loadPromise = sGhost.load();
      await new Promise((r) => setTimeout(r, 10));
      await sGhost.stop();
      reapDeferred.resolve?.();
      await loadPromise;
      await new Promise((r) => setTimeout(r, 80));
      assert.deepEqual(ghostFired, [], "启动期 stop() 后 load() 必须放弃 arm，绝不产生幽灵调度");
    } finally {
      db.checkpointAndClose();
    }
  });
});
