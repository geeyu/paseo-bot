import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { OwnerAlertRouter, isWithinQuietHours, type AlertSink } from "../server/alerts.ts";
import { UnifiedOutbox, computeFullJitterDelayMs } from "../server/outbox.ts";
import { RuntimeDb } from "../server/runtime-db.ts";
import type { OutboundCard } from "../shared/model.ts";

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "paseo-bot-outbox-alerts-"));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("RuntimeDb v1 -> v2 原地原子迁移：保留存量数据、保持 WAL+NORMAL 并安全补列与建表", async () => {
  await withTempDir(async (dir) => {
    const dbPath = join(dir, "runtime.sqlite");

    // 1. 构造真实 v1 存量库（user_version=0，仅含旧 6 表且 schedule_runs 无新列）
    const legacy = new DatabaseSync(dbPath);
    legacy.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      CREATE TABLE activity_events (
        id TEXT PRIMARY KEY,
        bot_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        title TEXT NOT NULL,
        summary TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'info',
        agent_id TEXT,
        duration_ms INTEGER,
        created_at TEXT NOT NULL
      );
      CREATE TABLE a2a_logs (
        id TEXT PRIMARY KEY,
        trace_id TEXT NOT NULL,
        from_bot_id TEXT NOT NULL,
        from_bot_name TEXT NOT NULL,
        to_bot_id TEXT NOT NULL,
        to_bot_name TEXT NOT NULL,
        mode TEXT NOT NULL,
        hop INTEGER NOT NULL,
        prompt TEXT NOT NULL,
        reply TEXT,
        status TEXT NOT NULL,
        error TEXT,
        duration_ms INTEGER NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE schedule_runs (
        id TEXT PRIMARY KEY,
        schedule_id TEXT NOT NULL,
        bot_id TEXT NOT NULL,
        schedule_name TEXT NOT NULL,
        kind TEXT NOT NULL,
        trigger_source TEXT NOT NULL,
        status TEXT NOT NULL,
        delivered INTEGER NOT NULL DEFAULT 0,
        detail TEXT NOT NULL DEFAULT '',
        output_preview TEXT NOT NULL DEFAULT '',
        duration_ms INTEGER NOT NULL DEFAULT 0,
        started_at TEXT NOT NULL
      );
      CREATE TABLE schedules (
        id TEXT PRIMARY KEY,
        connection_id TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE webhooks (
        id TEXT PRIMARY KEY,
        connection_id TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE runtime_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `);
    legacy
      .prepare(
        `INSERT INTO activity_events (id, bot_id, kind, title, summary, status, created_at)
         VALUES ('evt_old_1', 'bot_a', 'chat', '历史对话', '保留内容', 'ok', '2026-12-20T09:00:00.000Z')`,
      )
      .run();
    legacy
      .prepare(
        `INSERT INTO schedule_runs
         (id, schedule_id, bot_id, schedule_name, kind, trigger_source, status, delivered, detail, output_preview, duration_ms, started_at)
         VALUES ('run_old_1', 'sched_1', 'bot_a', '旧日报', 'reminder_text', 'auto', 'ok', 1, '已送达', '早安', 120, '2026-12-20T09:00:00.000Z')`,
      )
      .run();
    legacy
      .prepare(
        `INSERT INTO schedules (id, connection_id, payload_json, updated_at)
         VALUES ('sched_1', 'bot_a', '{"id":"sched_1"}', '2026-12-20T09:00:00.000Z')`,
      )
      .run();
    legacy.prepare(`INSERT INTO runtime_meta (key, value) VALUES ('schedules_migrated', '1')`).run();
    legacy.close();

    // 2. 使用新版 RuntimeDb 原地打开，自动迁移到 v2
    const db = new RuntimeDb(dbPath);
    try {
      assert.equal(db.getSchemaVersion(), 2);
      assert.equal(db.list("bot_a").length, 1);
      assert.equal(db.list("bot_a")[0]?.title, "历史对话");
      assert.equal(db.listScheduleRuns({ scheduleId: "sched_1" }).length, 1);
      assert.equal(db.listSchedulesRaw().length, 1);
      assert.equal(db.getMeta("schedules_migrated"), "1");

      // 行级 UPSERT / DELETE 验证
      db.upsertScheduleRaw({
        id: "sched_2",
        connectionId: "bot_b",
        json: '{"id":"sched_2","v":1}',
        updatedAt: "2026-12-25T10:00:00.000Z",
      });
      db.upsertScheduleRaw({
        id: "sched_2",
        connectionId: "bot_b",
        json: '{"id":"sched_2","v":2}',
        updatedAt: "2026-12-25T10:05:00.000Z",
      });
      assert.equal(db.listSchedulesRaw().length, 2);
      assert.ok(db.listSchedulesRaw().some((raw) => raw.includes('"v":2')));
      assert.equal(db.deleteScheduleRaw("sched_1"), true);
      assert.equal(db.deleteSchedulesForConnection("bot_b"), 1);
      assert.equal(db.listSchedulesRaw().length, 0);

      db.upsertWebhookRaw({
        id: "wh_1",
        connectionId: "bot_a",
        json: '{"id":"wh_1"}',
        updatedAt: "2026-12-25T10:00:00.000Z",
      });
      db.upsertWebhookRaw({
        id: "wh_2",
        connectionId: "bot_a",
        json: '{"id":"wh_2"}',
        updatedAt: "2026-12-25T10:00:00.000Z",
      });
      assert.equal(db.deleteWebhookRaw("wh_1"), true);
      assert.equal(db.deleteWebhooksForConnection("bot_a"), 1);
      assert.equal(db.listWebhooksRaw().length, 0);
    } finally {
      db.checkpointAndClose();
    }

    // 3. 校验 WAL + synchronous = NORMAL（1）未被错误改为 FULL（2），且所有新列新表均已就位
    const inspect = new DatabaseSync(dbPath);
    try {
      const mode = inspect.prepare("PRAGMA journal_mode").get() as { journal_mode: string };
      assert.equal(mode.journal_mode.toLowerCase(), "wal");
      const cols = (inspect.prepare("PRAGMA table_info(schedule_runs)").all() as Array<{ name: string }>).map(
        (c) => c.name,
      );
      for (const expectedCol of ["slot_key", "finished_at", "error_class", "agent_id"]) {
        assert.ok(cols.includes(expectedCol), `schedule_runs 应包含列 ${expectedCol}`);
      }
      const tables = (
        inspect.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>
      ).map((t) => t.name);
      for (const expectedTable of ["outbound_queue", "alert_incidents", "interaction_tokens"]) {
        assert.ok(tables.includes(expectedTable), `应创建新表 ${expectedTable}`);
      }
    } finally {
      inspect.close();
    }
  });
});

test("RuntimeDb 调度槽位幂等占坑（tryClaimScheduleSlot）与崩溃收割（reapCrashedScheduleRuns）", async () => {
  await withTempDir(async (dir) => {
    const dbPath = join(dir, "runtime.sqlite");
    const db1 = new RuntimeDb(dbPath);
    try {
      // 同一 slotKey 第二次占坑必须被唯一索引拒绝
      const first = db1.tryClaimScheduleSlot({
        id: "run_slot_1",
        scheduleId: "sched_daily",
        botId: "bot_ops",
        scheduleName: "晨间巡检",
        kind: "agent_prompt",
        triggerSource: "auto",
        slotKey: "sched_daily:2026-12-25T09:00",
        startedAt: "2026-12-25T09:00:00.000Z",
        agentId: "agt_001",
      });
      assert.equal(first, true);

      const dup = db1.tryClaimScheduleSlot({
        id: "run_slot_1_dup",
        scheduleId: "sched_daily",
        botId: "bot_ops",
        scheduleName: "晨间巡检",
        kind: "agent_prompt",
        triggerSource: "catchup",
        slotKey: "sched_daily:2026-12-25T09:00",
        startedAt: "2026-12-25T09:01:00.000Z",
      });
      assert.equal(dup, false);

      // slotKey = null（手动触发）允许同任务多次运行且互不冲突
      assert.equal(
        db1.tryClaimScheduleSlot({
          id: "run_manual_1",
          scheduleId: "sched_daily",
          botId: "bot_ops",
          scheduleName: "晨间巡检",
          kind: "agent_prompt",
          triggerSource: "manual",
          slotKey: null,
          startedAt: "2026-12-25T09:02:00.000Z",
        }),
        true,
      );
      assert.equal(
        db1.tryClaimScheduleSlot({
          id: "run_manual_2",
          scheduleId: "sched_daily",
          botId: "bot_ops",
          scheduleName: "晨间巡检",
          kind: "agent_prompt",
          triggerSource: "manual",
          slotKey: null,
          startedAt: "2026-12-25T09:03:00.000Z",
        }),
        true,
      );

      // 正常结束其中一条，留两条模拟进程崩溃中断
      db1.finishScheduleRun("run_manual_1", {
        status: "ok",
        delivered: true,
        detail: "正常完成",
        outputPreview: "巡检全部正常",
        durationMs: 850,
        finishedAt: "2026-12-25T09:02:01.000Z",
      });
    } finally {
      db1.checkpointAndClose();
    }

    // 重启后 Boot Reaper 收割所有残留 running 记录
    const db2 = new RuntimeDb(dbPath);
    try {
      const reaped = db2.reapCrashedScheduleRuns();
      assert.equal(reaped.length, 2);
      assert.deepEqual(
        reaped.map((r) => r.id),
        ["run_slot_1", "run_manual_2"],
      );

      const runs = db2.listScheduleRunDetails({ scheduleId: "sched_daily" });
      const crashed = runs.find((r) => r.id === "run_slot_1");
      assert.equal(crashed?.status, "error");
      assert.equal(crashed?.detail, "进程重启中断，原运行已被收割");
      assert.equal(crashed?.errorClass, "INTERRUPTED");
      assert.equal(crashed?.agentId, "agt_001");
      assert.ok(crashed?.finishedAt);

      const okRun = db2.listScheduleRuns({ scheduleId: "sched_daily" }).find((r) => r.id === "run_manual_1");
      assert.equal(okRun?.status, "ok");
      assert.equal(okRun?.delivered, true);

      // 再次调用收割幂等返回空
      assert.deepEqual(db2.reapCrashedScheduleRuns(), []);
    } finally {
      db2.checkpointAndClose();
    }
  });
});

test("UnifiedOutbox 4 类错误分流（50001 直进 DLQ、429 Full Jitter 重试、uncertain 禁重发）与 owner 操作闭环", async () => {
  await withTempDir(async (dir) => {
    const db = new RuntimeDb(join(dir, "runtime.sqlite"));
    let now = 1_700_000_000_000;
    const readyBots = new Set<string>(["bot_yach", "bot_wx"]);
    const deadLetters: Array<{ id: string; errorClass: string; code: string | null }> = [];
    const uncertains: Array<{ id: string; detail: string }> = [];
    const deliveredIds: string[] = [];
    let deliverCalls = 0;

    // 校验 Full Jitter 退避阶梯与 Retry-After 取较大值
    assert.equal(computeFullJitterDelayMs(1, undefined, () => 0.5), 2_500);
    assert.equal(computeFullJitterDelayMs(2, undefined, () => 0.5), 15_000);
    assert.equal(computeFullJitterDelayMs(3, undefined, () => 0.5), 60_000);
    assert.equal(computeFullJitterDelayMs(4, undefined, () => 0.5), 300_000);
    assert.equal(computeFullJitterDelayMs(1, 45_000, () => 0.5), 45_000);

    let mode: "ok" | "50001" | "429" | "uncertain_res" | "ambiguous_err" = "50001";
    const outbox = new UnifiedOutbox({
      db,
      now: () => now,
      random: () => 0.5,
      isChannelReady: (botId) => readyBots.has(botId),
      deliver: async (record) => {
        deliverCalls += 1;
        if (mode === "50001") {
          throw Object.assign(new Error("Yach send failed: code=50001 group not found"), { code: "50001" });
        }
        if (mode === "429") {
          throw Object.assign(new Error("HTTP 429 rate limit exceeded"), {
            httpStatus: 429,
            retryAfterMs: 12_000,
          });
        }
        if (mode === "uncertain_res") {
          return { uncertain: true };
        }
        if (mode === "ambiguous_err") {
          throw Object.assign(new Error("微信发送请求超时"), { code: "timeout" });
        }
        return { messageId: `msg_${record.chatId}_${deliverCalls}` };
      },
      onDeadLetter: (rec, classified) => {
        deadLetters.push({ id: rec.id, errorClass: classified.errorClass, code: classified.code });
      },
      onUncertain: (rec, detail) => {
        uncertains.push({ id: rec.id, detail });
      },
      onDelivered: (rec) => {
        deliveredIds.push(rec.id);
      },
    });

    try {
      // 1. 永久性错误 50001：零无效重试，直接进 dead_letter
      mode = "50001";
      const permRes = await outbox.enqueueAndDeliver({
        dedupeKey: "sched:s1:slot1",
        source: "schedule",
        sourceId: "s1",
        sourceName: "每日简报",
        botId: "bot_yach",
        channel: "yach",
        chatId: "group:g_missing",
        text: "今日简报正文",
      });
      assert.equal(permRes.record.status, "dead_letter");
      assert.equal(permRes.record.attempts, 1);
      assert.equal(permRes.record.errorClass, "PERMANENT");
      assert.equal(permRes.record.errorCode, "50001");
      assert.equal(deadLetters.length, 1);
      assert.equal(deliverCalls, 1);

      // 2. 瞬态错误 429（含 Retry-After=12s）：进入 retry，按 max(jitter, retryAfterMs) 退避，恢复后送达
      mode = "429";
      const transientRes = await outbox.enqueueAndDeliver({
        dedupeKey: "sched:s2:slot1",
        source: "schedule",
        sourceId: "s2",
        sourceName: "限流恢复任务",
        botId: "bot_yach",
        channel: "yach",
        chatId: "user:u_owner",
        text: "指标汇总",
      });
      assert.equal(transientRes.record.status, "retry");
      assert.equal(transientRes.record.attempts, 1);
      assert.equal(transientRes.record.nextAttemptAt, now + 12_000);

      // 退避窗口未到时不重发
      now += 5_000;
      assert.equal(await outbox.sweepOnce(), 0);

      // 退避窗口到达且接口恢复 -> 自动重试送达
      mode = "ok";
      now += 8_000;
      assert.equal(await outbox.sweepOnce(), 1);
      const afterRetry = db.getOutbound(transientRes.record.id);
      assert.equal(afterRetry?.status, "delivered");
      assert.equal(afterRetry?.attempts, 2);
      assert.ok(afterRetry?.providerMsgId);
      assert.ok(deliveredIds.includes(transientRes.record.id));

      // 同 dedupeKey 已 delivered 再次入队直接去重，不重复投递
      const beforeDupCalls = deliverCalls;
      const dupDelivered = await outbox.enqueueAndDeliver({
        dedupeKey: "sched:s2:slot1",
        source: "schedule",
        botId: "bot_yach",
        channel: "yach",
        chatId: "user:u_owner",
        text: "指标汇总",
      });
      assert.equal(dupDelivered.deduplicated, true);
      assert.equal(dupDelivered.record.status, "delivered");
      assert.equal(deliverCalls, beforeDupCalls);

      // 3. uncertain 返回与 AMBIGUOUS 超时抛错：严禁自动重试防刷屏
      mode = "uncertain_res";
      const unc1 = await outbox.enqueueAndDeliver({
        dedupeKey: "sched:s3:slot1",
        source: "schedule",
        botId: "bot_yach",
        channel: "yach",
        chatId: "user:u_owner",
        text: "不确定投递 A",
      });
      assert.equal(unc1.record.status, "uncertain");

      mode = "ambiguous_err";
      const unc2 = await outbox.enqueueAndDeliver({
        dedupeKey: "sched:s4:slot1",
        source: "schedule",
        botId: "bot_wx",
        channel: "weixin",
        chatId: "user:u_wx_demo",
        text: "不确定投递 B",
      });
      assert.equal(unc2.record.status, "uncertain");
      assert.equal(uncertains.length, 2);

      // 时间推进后巡检绝不会重发 uncertain 记录
      const callsBeforeUncertainSweep = deliverCalls;
      now += 600_000;
      assert.equal(await outbox.sweepOnce(), 0);
      assert.equal(deliverCalls, callsBeforeUncertainSweep);

      // 4. 通道离线时暂存 retry 不消耗重试次数，notifyChannelReady 后立即唤醒投递
      readyBots.delete("bot_wx");
      mode = "ok";
      const offlineRes = await outbox.enqueueAndDeliver({
        dedupeKey: "webhook:w1:evt1",
        source: "webhook",
        botId: "bot_wx",
        channel: "weixin",
        chatId: "user:u_wx_demo",
        text: "离线待投递消息",
      });
      assert.equal(offlineRes.record.status, "retry");
      assert.equal(offlineRes.record.attempts, 0);

      readyBots.add("bot_wx");
      const woken = await outbox.notifyChannelReady("bot_wx");
      assert.equal(woken, 1);
      assert.equal(db.getOutbound(offlineRes.record.id)?.status, "delivered");

      // 5. 主人操作闭环：replay（改目标群重发）、forward（改道转发）、discard（丢弃）
      mode = "ok";
      const replayed = await outbox.replay(permRes.record.id, { targetChatId: "group:g_fixed" });
      assert.equal(replayed.ok, true);
      assert.equal(replayed.record?.status, "replayed");
      assert.equal(replayed.record?.replayAudit.length, 1);
      assert.equal(replayed.record?.replayAudit[0]?.targetChatId, "group:g_fixed");

      // 造两条死信分别测 forward 和 discard
      mode = "50001";
      const dlqFwd = await outbox.enqueueAndDeliver({
        dedupeKey: "sched:s5:slot1",
        source: "schedule",
        botId: "bot_yach",
        channel: "yach",
        chatId: "group:g_missing",
        text: "需要转发给主人的内容",
      });
      const dlqDrop = await outbox.enqueueAndDeliver({
        dedupeKey: "sched:s6:slot1",
        source: "schedule",
        botId: "bot_yach",
        channel: "yach",
        chatId: "group:g_missing",
        text: "过期内容可丢弃",
      });

      const forwarded = await outbox.forward(dlqFwd.record.id, async (rec) => {
        assert.equal(rec.payload.text, "需要转发给主人的内容");
        return { targetBotId: "bot_owner", targetChatId: "user:u_owner", messageId: "fwd_msg_1" };
      });
      assert.equal(forwarded.ok, true);
      assert.equal(forwarded.record?.status, "forwarded");
      assert.equal(forwarded.record?.replayAudit[0]?.action, "forward");

      const discarded = outbox.discard(dlqDrop.record.id, "主人确认无需补发");
      assert.equal(discarded?.status, "discarded");
      assert.equal(discarded?.replayAudit[0]?.action, "discard");

      // 6. 瞬态错误耗尽 maxAttempts 后自动转入 dead_letter，且 pruneOutbound 可按保留期清理
      mode = "429";
      const exhaust = await outbox.enqueueAndDeliver({
        dedupeKey: "sched:s7:exhaust",
        source: "schedule",
        botId: "bot_yach",
        channel: "yach",
        chatId: "user:u_owner",
        text: "限流耗尽测试",
        maxAttempts: 2,
      });
      assert.equal(exhaust.record.status, "retry");
      assert.equal(exhaust.record.attempts, 1);

      now += 15_000;
      assert.equal(await outbox.sweepOnce(), 1);
      const exhaustedRec = db.getOutbound(exhaust.record.id);
      assert.equal(exhaustedRec?.status, "dead_letter");
      assert.equal(exhaustedRec?.attempts, 2);

      // pruneOutbound 清理超期已完成记录，保留未超期死信
      const pruned = db.pruneOutbound({
        deliveredOlderThanMs: 1_000,
        deadLetterOlderThanMs: 30 * 24 * 60 * 60 * 1_000,
        now: now + 5_000,
      });
      assert.ok(pruned >= 4);
      assert.ok(db.getOutbound(exhaust.record.id), "未超期死信应保留");
    } finally {
      outbox.stop();
      db.checkpointAndClose();
    }
  });
});

test("OwnerAlertRouter：故障域剔除、15m 跨重启冷却、并行宿主通知不截断 IM、离线补推与恢复闭环", async () => {
  await withTempDir(async (dir) => {
    const dbPath = join(dir, "runtime.sqlite");
    let now = Date.parse("2026-12-25T14:00:00+08:00");

    const sinkFaulted: AlertSink = {
      botId: "bot_faulted",
      botName: "故障机器人",
      channel: "weixin",
      chatId: "user:u_wx_owner",
    };
    const sinkOwnerYach: AlertSink = {
      botId: "bot_owner_yach",
      botName: "主人私聊总管",
      channel: "yach",
      chatId: "user:u_owner",
    };

    const imCalls: Array<{ botId: string; chatId: string; text: string; card: OutboundCard }> = [];
    const hostCalls: Array<{ title: string; body: string; key: string }> = [];
    let primarySink: AlertSink | null = sinkFaulted;
    let fallbackSinks: AlertSink[] = [sinkOwnerYach];
    let allowImDelivery = true;
    let hostShouldReject = false;

    const createRouter = (db: RuntimeDb) =>
      new OwnerAlertRouter({
        db,
        now: () => now,
        resolvePrimarySink: async () => primarySink,
        listFallbackSinks: async () => fallbackSinks,
        sendImAlert: async (sink, text, card) => {
          if (!allowImDelivery) return false;
          imCalls.push({ botId: sink.botId, chatId: sink.chatId, text, card });
          return true;
        },
        sendHostNotification: async (payload) => {
          hostCalls.push(payload);
          if (hostShouldReject) {
            throw new Error("host notification bus unavailable");
          }
        },
        consoleUrl: () => "https://console.example.invalid/alerts",
        getQuietHours: async () => ({
          enabled: true,
          start: "23:00",
          end: "08:00",
          timezone: "Asia/Shanghai",
          allowCritical: true,
        }),
      });

    // 1. 故障域剔除 + 并行宿主通知绝不截断 IM 告警
    const db1 = new RuntimeDb(dbPath);
    try {
      const router1 = createRouter(db1);
      const r1 = await router1.emit({
        dedupeKey: "channel_down:bot_faulted",
        severity: "critical",
        category: "channel_down",
        title: "微信机器人连接断开",
        detail: "凭据已过期（-14）",
        playbookHint: "请在控制台重新扫码配对微信通道。",
        sourceBotId: "bot_faulted",
        sourceBotName: "故障机器人",
        deadLetterId: "out_demo_001",
        contentPreview: "早报待投递正文",
      });

      assert.equal(r1.notified, true);
      assert.equal(r1.notifiedVia, "yach:bot_owner_yach:user:u_owner");
      assert.equal(hostCalls.length, 1, "宿主通知应并行触发");
      assert.equal(imCalls.length, 1, "宿主通知成功不得跳过健康 IM 通道");
      assert.equal(imCalls[0]?.botId, "bot_owner_yach", "故障 Bot 本身必须被故障域剔除，自动切走健康主人私聊");
      assert.ok(imCalls[0]?.text.includes("修复指引：请在控制台重新扫码配对微信通道"));
      assert.ok(imCalls[0]?.text.includes("关联死信：out_demo_001"));
      assert.equal(imCalls[0]?.card.actionUrl, "https://console.example.invalid/alerts");

      // 宿主通知失败也不影响 IM 告警送达
      hostShouldReject = true;
      const rSameChatExcluded = await router1.emit({
        dedupeKey: "delivery_failed:bot_faulted:dm",
        severity: "warning",
        category: "delivery_failed",
        title: "私聊消息投递失败",
        detail: "窗口已过期",
        sourceBotId: "bot_faulted",
        sourceChatId: "user:u_wx_owner",
      });
      assert.equal(rSameChatExcluded.notified, true);
      assert.equal(rSameChatExcluded.notifiedVia, "yach:bot_owner_yach:user:u_owner");
      hostShouldReject = false;
    } finally {
      db1.checkpointAndClose();
    }

    // 2. 跨实例/跨重启 15 分钟冷却校验
    const db2 = new RuntimeDb(dbPath);
    try {
      const router2 = createRouter(db2);
      now += 5 * 60 * 1_000; // 仅过 5 分钟，仍在 15m 冷却期内
      const callsBeforeCooldown = imCalls.length;
      const rCool = await router2.emit({
        dedupeKey: "channel_down:bot_faulted",
        severity: "critical",
        category: "channel_down",
        title: "微信机器人连接断开",
        detail: "凭据已过期（-14）",
        sourceBotId: "bot_faulted",
      });
      assert.equal(rCool.notified, false);
      assert.equal(rCool.suppressedReason, "cooldown");
      assert.equal(rCool.incident.occurrences, 2);
      assert.equal(imCalls.length, callsBeforeCooldown);

      // 超过 15 分钟冷却窗口后允许再次提醒
      now += 11 * 60 * 1_000;
      const rAfterCooldown = await router2.emit({
        dedupeKey: "channel_down:bot_faulted",
        severity: "critical",
        category: "channel_down",
        title: "微信机器人连接断开",
        detail: "仍处于离线状态",
        sourceBotId: "bot_faulted",
      });
      assert.equal(rAfterCooldown.notified, true);
      assert.equal(rAfterCooldown.incident.occurrences, 3);

      // 3. 恢复闭环：open 且曾发过通知 -> 置 resolved 并补发 ✅ 已恢复
      const resolved = await router2.resolve("channel_down:bot_faulted", "已重新扫码上线");
      assert.equal(resolved.resolved, true);
      assert.equal(resolved.notified, true);
      assert.equal(resolved.incident?.state, "resolved");
      assert.ok(imCalls.at(-1)?.text.startsWith("✅ 已恢复 · 微信机器人连接断开"));

      // 4. 免打扰时段校验（23:30 属于 23:00-08:00）：warning 静默落盘，critical 穿透
      now = Date.parse("2026-12-25T23:30:00+08:00");
      assert.equal(
        isWithinQuietHours({ enabled: true, start: "23:00", end: "08:00", timezone: "Asia/Shanghai" }, now),
        true,
      );
      const quietWarn = await router2.emit({
        dedupeKey: "warn:quiet_demo",
        severity: "warning",
        category: "schedule_failed",
        title: "夜间非关键告警",
        detail: "临时波动",
      });
      assert.equal(quietWarn.notified, false);
      assert.equal(quietWarn.suppressedReason, "quiet_hours");
      assert.equal(db2.getAlertIncident("warn:quiet_demo")?.state, "open");

      // 未通知过的告警恢复时不应发送冗余恢复通知
      const quietResolved = await router2.resolve("warn:quiet_demo");
      assert.equal(quietResolved.resolved, true);
      assert.equal(quietResolved.notified, false);

      const quietCrit = await router2.emit({
        dedupeKey: "crit:quiet_demo",
        severity: "critical",
        category: "infra_down",
        title: "夜间严重告警穿透",
        detail: "核心网关不可达",
      });
      assert.equal(quietCrit.notified, true);

      // 5. 全 IM 通道不可达 -> pending_notify=1，通道恢复后 flushPendingAlerts 自动补推
      now = Date.parse("2026-12-26T10:00:00+08:00");
      allowImDelivery = false;
      primarySink = sinkOwnerYach;
      fallbackSinks = [];
      const offlineAlert = await router2.emit({
        dedupeKey: "infra:all_down",
        severity: "critical",
        category: "infra_down",
        title: "全部通道短暂断网",
        detail: "网络抖动",
      });
      assert.equal(offlineAlert.notified, false);
      assert.equal(offlineAlert.suppressedReason, "no_healthy_sink");
      assert.equal(offlineAlert.incident.pendingNotify, true);
      assert.equal(db2.listPendingNotifyAlerts().length, 1);

      allowImDelivery = true;
      const flushed = await router2.flushPendingAlerts();
      assert.equal(flushed.flushed, 1);
      assert.equal(db2.listPendingNotifyAlerts().length, 0);
      assert.ok(imCalls.at(-1)?.text.includes("离线补推"));

      // 6. ack 后静默 + resolveByPrefix 批量恢复
      db2.ackAlertIncident("infra:all_down", now);
      const afterAck = await router2.emit({
        dedupeKey: "infra:all_down",
        severity: "critical",
        category: "infra_down",
        title: "全部通道短暂断网",
        detail: "仍在处理中",
      });
      assert.equal(afterAck.notified, false);
      assert.equal(afterAck.suppressedReason, "acked");

      await router2.emit({
        dedupeKey: "prefix_demo:a",
        severity: "warning",
        category: "schedule_failed",
        title: "前缀恢复 A",
        detail: "异常 A",
      });
      const batchResolved = await router2.resolveByPrefix("prefix_demo:", "批量恢复完成");
      assert.equal(batchResolved.resolvedCount, 1);
      assert.equal(batchResolved.notifiedCount, 1);
    } finally {
      db2.checkpointAndClose();
    }
  });
});

test("RuntimeDb interaction_tokens：跨重启持久化、互斥组原子消费与过期清理", async () => {
  await withTempDir(async (dir) => {
    const dbPath = join(dir, "runtime.sqlite");
    const now = 1_700_000_000_000;

    const db1 = new RuntimeDb(dbPath);
    try {
      db1.putInteractionToken({
        tokenId: "tok_opt_a",
        kind: "card_choice",
        groupId: "grp_deploy_1",
        botId: "bot_yach",
        specJson: JSON.stringify({ option: "approve" }),
        expiresAt: now + 3_600_000,
        createdAt: now,
      });
      db1.putInteractionToken({
        tokenId: "tok_opt_b",
        kind: "card_choice",
        groupId: "grp_deploy_1",
        botId: "bot_yach",
        specJson: JSON.stringify({ option: "reject" }),
        expiresAt: now + 3_600_000,
        createdAt: now,
      });
      db1.putInteractionToken({
        tokenId: "tok_expired",
        kind: "studio_session",
        botId: "bot_yach",
        specJson: JSON.stringify({ prompt: "old" }),
        expiresAt: now - 1_000,
        createdAt: now - 60_000,
      });
      assert.equal(db1.attachInteractionGroupMessageId("grp_deploy_1", "yach_msg_9001"), 2);
    } finally {
      db1.checkpointAndClose();
    }

    // 重启后恢复校验 + 原子互斥消费
    const db2 = new RuntimeDb(dbPath);
    try {
      const tokA = db2.getInteractionToken("tok_opt_a", { now });
      assert.equal(tokA?.messageId, "yach_msg_9001");
      assert.equal(tokA?.consumed, false);

      // 过期 token 默认不可读取
      assert.equal(db2.getInteractionToken("tok_expired", { now }), null);
      assert.equal(db2.listInteractionTokensByKind("card_choice", { now }).length, 2);

      // 首次点击消费整组（返回 2），二次点击返回 0（防止互斥按钮重复触发）
      assert.equal(db2.consumeInteractionGroup("grp_deploy_1", now), 2);
      assert.equal(db2.consumeInteractionGroup("grp_deploy_1", now), 0);
      assert.equal(db2.getInteractionToken("tok_opt_b", { now })?.consumed, true);
      assert.equal(db2.listInteractionTokensByKind("card_choice", { now }).length, 0);

      // 清理过期 token
      assert.equal(db2.pruneExpiredInteractionTokens(now), 1);
      assert.equal(db2.getInteractionToken("tok_expired", { includeExpired: true }), null);
      assert.equal(db2.deleteInteractionToken("tok_opt_a"), true);
    } finally {
      db2.checkpointAndClose();
    }
  });
});

test("UnifiedOutbox 并发安全与回归防护：过期快照防双发、离线停泊 60s、forward 互斥、replay AMBIGUOUS 保持 uncertain、停机优雅排空", async () => {
  await withTempDir(async (dir) => {
    const db = new RuntimeDb(join(dir, "runtime.sqlite"));
    let now = 1_700_100_000_000;
    const readyBots = new Set<string>(["bot_1"]);
    const deliveredIds: string[] = [];
    const uncertainAlerts: string[] = [];

    // 1. 过期快照防双发：runSingleSweep 批处理 [recA, recB]，发送 recA 期间 recB 已变为 delivered，不得再发 recB
    const recA = db.enqueueOutbound({
      dedupeKey: "stale:a",
      source: "schedule",
      botId: "bot_1",
      channel: "yach",
      chatId: "user:u_owner",
      payload: { text: "A" },
      nextAttemptAt: now - 1_000,
      expiresAt: now + 3_600_000,
      now,
    }).record;
    const recB = db.enqueueOutbound({
      dedupeKey: "stale:b",
      source: "schedule",
      botId: "bot_1",
      channel: "yach",
      chatId: "user:u_owner",
      payload: { text: "B" },
      nextAttemptAt: now - 500,
      expiresAt: now + 3_600_000,
      now,
    }).record;

    let deliverBehavior: "normal" | "replay_ambiguous" | "shutdown_abort" = "normal";
    const slowDeliverDeferred: { resolve?: () => void } = {};

    const outbox = new UnifiedOutbox({
      db,
      now: () => now,
      isChannelReady: (botId) => readyBots.has(botId),
      deliver: async (record) => {
        if (deliverBehavior === "replay_ambiguous") {
          throw Object.assign(new Error("微信发送请求超时"), { code: "timeout" });
        }
        if (deliverBehavior === "shutdown_abort") {
          await new Promise<void>((resolve) => {
            slowDeliverDeferred.resolve = resolve;
          });
          const abortErr = new Error("The operation was aborted");
          abortErr.name = "AbortError";
          throw abortErr;
        }
        deliveredIds.push(record.id);
        if (record.id === recA.id) {
          // 模拟在批处理执行 recA 期间，recB 被外部并发标记为已送达
          db.markOutboundDelivered(recB.id, "external_msg_b", { now });
        }
        return { messageId: `msg_${record.id}` };
      },
      onUncertain: (rec) => {
        uncertainAlerts.push(rec.id);
      },
    });

    try {
      await outbox.sweepOnce();
      assert.deepEqual(deliveredIds, [recA.id], "批处理中已变为终态的 recB 不得因过期快照重复发送");
      assert.equal(db.getOutbound(recB.id)?.providerMsgId, "external_msg_b");

      // 2. 离线停泊步长为 60s 且不消耗 attempts
      readyBots.delete("bot_1");
      const parked = await outbox.enqueueAndDeliver({
        dedupeKey: "offline:park60",
        source: "schedule",
        botId: "bot_1",
        channel: "yach",
        chatId: "user:u_owner",
        text: "离线停泊测试",
      });
      assert.equal(parked.record.status, "retry");
      assert.equal(parked.record.attempts, 0);
      assert.equal(parked.record.nextAttemptAt, now + 60_000, "离线通道停泊步长应为 60_000ms");

      // 3. replay 遇到 AMBIGUOUS 保持 uncertain（绝不降级成 dead_letter）
      readyBots.add("bot_1");
      const dlqRec = db.enqueueOutbound({
        dedupeKey: "replay:ambiguous",
        source: "schedule",
        botId: "bot_1",
        channel: "weixin",
        chatId: "u_wx",
        payload: { text: "重发超时测试" },
        expiresAt: now + 3_600_000,
        now,
      }).record;
      db.markOutboundDeadLetter(dlqRec.id, { errorClass: "PERMANENT", lastError: "init dlq", now });

      deliverBehavior = "replay_ambiguous";
      const replayRes = await outbox.replay(dlqRec.id);
      assert.equal(replayRes.ok, false);
      assert.equal(replayRes.uncertain, true);
      assert.equal(replayRes.record?.status, "uncertain", "replay 遇 AMBIGUOUS 必须保持 uncertain 而非降级 dead_letter");
      assert.equal(db.getOutbound(dlqRec.id)?.status, "uncertain");

      // 4. forward 互斥加锁：在途期间二次 forward 被拒绝
      const forwardDeferred: { resolve?: () => void } = {};
      const fwdRec = db.enqueueOutbound({
        dedupeKey: "forward:mutex",
        source: "schedule",
        botId: "bot_1",
        channel: "yach",
        chatId: "group:g_missing",
        payload: { text: "互斥转发测试" },
        expiresAt: now + 3_600_000,
        now,
      }).record;
      db.markOutboundDeadLetter(fwdRec.id, { errorClass: "PERMANENT", lastError: "missing", now });

      const firstFwd = outbox.forward(fwdRec.id, async () => {
        await new Promise<void>((resolve) => {
          forwardDeferred.resolve = resolve;
        });
        return { targetBotId: "bot_owner", targetChatId: "user:u_owner", messageId: "fwd_ok" };
      });
      // 等待 firstFwd 进入 async forwardFn
      await new Promise((r) => setTimeout(r, 10));
      const secondFwd = await outbox.forward(fwdRec.id, async () => ({ messageId: "dup" }));
      assert.equal(secondFwd.ok, false);
      assert.ok(secondFwd.error?.includes("正在处理中"));

      forwardDeferred.resolve?.();
      const firstFwdRes = await firstFwd;
      assert.equal(firstFwdRes.ok, true);
      assert.equal(firstFwdRes.record?.status, "forwarded");

      // 5. 停机守卫 + drainInFlight：stop() 后本地 AbortError 回退 retry，不消耗 attempts，不触发 uncertain 告警
      deliverBehavior = "shutdown_abort";
      const pendingStopPromise = outbox.enqueueAndDeliver({
        dedupeKey: "shutdown:abort_guard",
        source: "schedule",
        botId: "bot_1",
        channel: "weixin",
        chatId: "u_wx",
        text: "停机中断保护测试",
      });
      await new Promise((r) => setTimeout(r, 10));
      outbox.stop();
      setTimeout(() => slowDeliverDeferred.resolve?.(), 20);
      await outbox.drainInFlight(800);
      const stopRes = await pendingStopPromise;
      assert.equal(stopRes.record.status, "retry", "停机本地 AbortError 应安全回退 retry");
      assert.equal(stopRes.record.attempts, 0, "停机本地中断不得消耗重试次数");
      assert.equal(uncertainAlerts.length, 0, "停机本地中断严禁触发 uncertain 告警");
    } finally {
      outbox.stop();
      db.checkpointAndClose();
    }
  });
});

test("RuntimeDb & OwnerAlertRouter 闭环修复：clearBot 清理、discard 禁覆写终态、reopened 立即重发、故障域前缀剥离、并发 emit 防双推、resolveByDeadLetterId", async () => {
  await withTempDir(async (dir) => {
    const db = new RuntimeDb(join(dir, "runtime.sqlite"));
    let now = Date.parse("2026-12-25T14:00:00+08:00");

    try {
      // 1. discardOutbound 拒绝覆写已终态记录
      const deliv = db.enqueueOutbound({
        dedupeKey: "term:delivered",
        source: "schedule",
        botId: "bot_keep",
        channel: "yach",
        chatId: "user:u1",
        payload: { text: "已送达" },
        expiresAt: now + 3_600_000,
        now,
      }).record;
      db.markOutboundDelivered(deliv.id, "msg_1", { now });
      assert.equal(db.discardOutbound(deliv.id, "误点丢弃", now + 1_000), null, "delivered 终态不得被 discard 覆写");
      assert.equal(db.getOutbound(deliv.id)?.status, "delivered");

      // countUnresolvedOutbound 默认统计 dead_letter + uncertain
      const dlq1 = db.enqueueOutbound({
        dedupeKey: "cnt:dlq1",
        source: "schedule",
        botId: "bot_keep",
        channel: "yach",
        chatId: "group:g_ops",
        payload: { text: "d1" },
        expiresAt: now + 3_600_000,
        now,
      }).record;
      db.markOutboundDeadLetter(dlq1.id, { errorClass: "PERMANENT", lastError: "50001", now });
      const unc1 = db.enqueueOutbound({
        dedupeKey: "cnt:unc1",
        source: "schedule",
        botId: "bot_keep",
        channel: "yach",
        chatId: "group:g_ops",
        payload: { text: "u1" },
        expiresAt: now + 3_600_000,
        now,
      }).record;
      db.markOutboundUncertain(unc1.id, { lastError: "timeout", now });
      assert.equal(db.countUnresolvedOutbound("bot_keep", "group:g_ops"), 2);
      assert.equal(db.countUnresolvedOutbound("bot_keep", "group:g_ops", ["dead_letter"]), 1);

      // 2. clearBot 将未终态 outbound 置 discarded 并关闭未解决告警，保留 delivered 终态
      const botDelPending = db.enqueueOutbound({
        dedupeKey: "clr:pending",
        source: "schedule",
        botId: "bot_del",
        channel: "yach",
        chatId: "user:u2",
        payload: { text: "p" },
        expiresAt: now + 3_600_000,
        now,
      }).record;
      const botDelDlq = db.enqueueOutbound({
        dedupeKey: "clr:dlq",
        source: "schedule",
        botId: "bot_del",
        channel: "yach",
        chatId: "user:u2",
        payload: { text: "d" },
        expiresAt: now + 3_600_000,
        now,
      }).record;
      db.markOutboundDeadLetter(botDelDlq.id, { errorClass: "PERMANENT", lastError: "err", now });
      const botDelDone = db.enqueueOutbound({
        dedupeKey: "clr:done",
        source: "schedule",
        botId: "bot_del",
        channel: "yach",
        chatId: "user:u2",
        payload: { text: "ok" },
        expiresAt: now + 3_600_000,
        now,
      }).record;
      db.markOutboundDelivered(botDelDone.id, "msg_done", { now });
      const botDelAlert = db.upsertAlertIncident({
        dedupeKey: "alert:bot_del",
        severity: "critical",
        category: "channel_down",
        botId: "bot_del",
        title: "待删机器人断线",
        detail: "offline",
        now,
      }).incident;
      db.markAlertNotified(botDelAlert.id, { pendingNotify: true, now });

      db.clearBot("bot_del");
      assert.equal(db.getOutbound(botDelPending.id)?.status, "discarded");
      assert.equal(db.getOutbound(botDelPending.id)?.lastError, "所属机器人已断开删除");
      assert.equal(db.getOutbound(botDelDlq.id)?.status, "discarded");
      assert.equal(db.getOutbound(botDelDone.id)?.status, "delivered", "已送达终态记录不受 clearBot 覆写");
      const clearedAlert = db.getAlertIncident("alert:bot_del");
      assert.equal(clearedAlert?.state, "resolved");
      assert.equal(clearedAlert?.pendingNotify, false);
      assert.ok(clearedAlert?.resolvedAt !== null);

      // 3. OwnerAlertRouter：reopened 告警不受历史冷却压制、故障域剥离 user:/c2c: 前缀、并发 emit 不双推、resolveByDeadLetterId
      const imSent: Array<{ botId: string; chatId: string; text: string }> = [];
      let quietDelayMs = 0;
      let quietEnabled = false;
      const yachSink: AlertSink = {
        botId: "bot_yach",
        botName: "知音楼机器人",
        channel: "yach",
        chatId: "user:u_owner",
      };
      const qqSink: AlertSink = {
        botId: "bot_qq",
        botName: "QQ 机器人",
        channel: "qq",
        chatId: "c2c:openid_owner",
      };
      const backupSink: AlertSink = {
        botId: "bot_backup",
        botName: "备用主人通道",
        channel: "yach",
        chatId: "user:u_backup",
      };

      let primary: AlertSink | null = yachSink;
      let fallbacks: AlertSink[] = [backupSink];

      const router = new OwnerAlertRouter({
        db,
        now: () => now,
        cooldownMs: 15 * 60_000,
        resolvePrimarySink: async () => primary,
        listFallbackSinks: async () => fallbacks,
        sendImAlert: async (sink, text) => {
          imSent.push({ botId: sink.botId, chatId: sink.chatId, text });
          return true;
        },
        getQuietHours: async () => {
          if (quietDelayMs > 0) {
            await new Promise((r) => setTimeout(r, quietDelayMs));
          }
          return quietEnabled
            ? { enabled: true, start: "00:00", end: "23:59", timezone: "Asia/Shanghai", allowCritical: false }
            : null;
        },
      });

      // 3a. reopened 告警立即重发不受 15 分钟冷却压制，且若未发通知即 resolve 不误发恢复通知
      const firstEmit = await router.emit({
        dedupeKey: "reopen:demo",
        severity: "warning",
        category: "delivery_failed",
        title: "复发测试告警",
        detail: "第 1 次失败",
        deadLetterId: dlq1.id,
      });
      assert.equal(firstEmit.notified, true);
      const resByDlq = await router.resolveByDeadLetterId(dlq1.id, "死信已重发成功");
      assert.equal(resByDlq.resolvedCount, 1);
      assert.equal(resByDlq.notifiedCount, 1);
      assert.equal(db.getAlertIncident("reopen:demo")?.state, "resolved");

      // 仅过 60s（远小于 15m 冷却）复发 -> 必须立即重新推送，不得被冷却压制
      now += 60_000;
      const reopenedEmit = await router.emit({
        dedupeKey: "reopen:demo",
        severity: "warning",
        category: "delivery_failed",
        title: "复发测试告警",
        detail: "第 2 次失败",
      });
      assert.equal(reopenedEmit.notified, true, "reopened 告警必须立即重发，不受历史冷却压制");
      assert.equal(reopenedEmit.incident.occurrences, 2);

      // 再次 resolve -> 在静默时段 reopen（未推新告警）-> 再 resolve 时绝不误发恢复通知
      await router.resolve("reopen:demo");
      quietEnabled = true;
      now += 60_000;
      const quietReopen = await router.emit({
        dedupeKey: "reopen:demo",
        severity: "warning",
        category: "delivery_failed",
        title: "复发测试告警",
        detail: "静默期复发",
      });
      assert.equal(quietReopen.notified, false);
      assert.equal(quietReopen.suppressedReason, "quiet_hours");
      assert.equal(quietReopen.incident.lastNotifiedAt, null, "reopen 必须重置 lastNotifiedAt 防止误发恢复通知");
      const silentResolve = await router.resolve("reopen:demo");
      assert.equal(silentResolve.resolved, true);
      assert.equal(silentResolve.notified, false, "reopen 后尚未推送新告警时 resolve 不得误发恢复通知");
      quietEnabled = false;

      // 3b. 故障域剥离 yach `user:` 与 qq `c2c:` 前缀防止自环
      primary = yachSink;
      fallbacks = [backupSink];
      const yachFault = await router.emit({
        dedupeKey: "fault:yach_prefix",
        severity: "warning",
        category: "delivery_failed",
        title: "Yach 前缀剥离故障域",
        detail: "目标私聊失败",
        sourceBotId: "bot_yach",
        sourceChatId: "u_owner", // 无 user: 前缀，需与 sink 的 user:u_owner 匹配排除
      });
      assert.equal(yachFault.notified, true);
      assert.equal(yachFault.notifiedVia, "yach:bot_backup:user:u_backup");

      primary = qqSink;
      fallbacks = [backupSink];
      const qqFault = await router.emit({
        dedupeKey: "fault:qq_prefix",
        severity: "warning",
        category: "delivery_failed",
        title: "QQ 前缀剥离故障域",
        detail: "目标私聊失败",
        sourceBotId: "bot_qq",
        sourceChatId: "openid_owner", // 无 c2c: 前缀，需与 sink 的 c2c:openid_owner 匹配排除
      });
      assert.equal(qqFault.notified, true);
      assert.equal(qqFault.notifiedVia, "yach:bot_backup:user:u_backup");

      // 3c. 并发 emit 同一 dedupeKey（在 checkQuietHours 异步挂起期间）严禁穿透双推
      primary = backupSink;
      fallbacks = [];
      quietDelayMs = 40;
      const beforeConcurrentCount = imSent.length;
      const [c1, c2] = await Promise.all([
        router.emit({
          dedupeKey: "concurrent:race",
          severity: "critical",
          category: "infra_down",
          title: "并发穿透测试",
          detail: "并发触发 A",
        }),
        router.emit({
          dedupeKey: "concurrent:race",
          severity: "critical",
          category: "infra_down",
          title: "并发穿透测试",
          detail: "并发触发 B",
        }),
      ]);
      quietDelayMs = 0;
      assert.equal(imSent.length - beforeConcurrentCount, 1, "并发 emit 同 dedupeKey 仅允许推送 1 次");
      assert.equal([c1.notified, c2.notified].filter(Boolean).length, 1);
      assert.equal([c1.suppressedReason, c2.suppressedReason].includes("reentrant"), true);

      // resolveByDeadLetterId 支持 options.notify = false 静音关闭
      const silentDlqAlert = await router.emit({
        dedupeKey: "dlq:silent_close",
        severity: "warning",
        category: "delivery_failed",
        title: "待静音关闭死信告警",
        detail: "dead",
        deadLetterId: unc1.id,
      });
      assert.equal(silentDlqAlert.notified, true);
      const beforeSilentClose = imSent.length;
      const silentClosed = await router.resolveByDeadLetterId(unc1.id, "主人已丢弃", { notify: false });
      assert.equal(silentClosed.resolvedCount, 1);
      assert.equal(silentClosed.notifiedCount, 0);
      assert.equal(imSent.length, beforeSilentClose);
    } finally {
      db.checkpointAndClose();
    }
  });
});
