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
import { managedConsolidationId, Scheduler, validateAndPreviewTrigger } from "../server/scheduler.ts";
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

    scheduler.stop();
  });
});
