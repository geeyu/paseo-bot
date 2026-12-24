/**
 * Single SQLite WAL runtime database (Node 22 native `node:sqlite`) for bounded,
 * transactional bot activity streams and A2A collaboration audit logs.
 */
import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { A2aLogEntry, ScheduleKind } from "../shared/config.ts";
import { runtimeDbPath } from "./paths.ts";

export type ActivityKind = "im_in" | "im_out" | "chat" | "schedule" | "a2a" | "memory" | "channel" | "security" | "webhook" | "health";
export type ActivityStatus = "ok" | "error" | "info";
export type ScheduleTriggerSource = "auto" | "manual" | "catchup";

export interface ScheduleRunRecord {
  id: string;
  scheduleId: string;
  botId: string;
  scheduleName: string;
  kind: ScheduleKind;
  triggerSource: ScheduleTriggerSource;
  status: "ok" | "error" | "skipped";
  delivered: boolean;
  detail: string;
  outputPreview: string;
  durationMs: number;
  startedAt: string;
}

export interface RecordScheduleRunInput {
  scheduleId: string;
  botId: string;
  scheduleName: string;
  kind: ScheduleKind;
  triggerSource: ScheduleTriggerSource;
  status: "ok" | "error" | "skipped";
  delivered: boolean;
  detail?: string | null;
  outputPreview?: string | null;
  durationMs: number;
  startedAt: string;
}

export interface ActivityEvent {
  id: string;
  botId: string;
  kind: ActivityKind;
  title: string;
  summary: string;
  status: ActivityStatus;
  agentId: string | null;
  durationMs: number | null;
  createdAt: string;
}

export interface RecordActivityInput {
  botId: string;
  kind: ActivityKind;
  title: string;
  summary?: string;
  status?: ActivityStatus;
  agentId?: string | null;
  durationMs?: number | null;
}

const MAX_EVENTS_PER_BOT = 200;
const MAX_A2A_LOGS = 500;
const MAX_RUNS_PER_SCHEDULE = 50;

export class RuntimeDb {
  private readonly path: string;
  private db: DatabaseSync | null = null;
  private closed = false;

  constructor(path: string = runtimeDbPath()) {
    this.path = path;
  }

  private open(): DatabaseSync {
    if (this.closed) {
      throw new Error("RuntimeDb 已关闭");
    }
    if (this.db) return this.db;
    const dir = dirname(this.path);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
      chmodSync(dir, 0o700);
    } catch {
      // ignore on platforms without POSIX chmod
    }
    const db = new DatabaseSync(this.path);
    try {
      chmodSync(this.path, 0o600);
    } catch {
      // ignore
    }
    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS activity_events (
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
      CREATE INDEX IF NOT EXISTS idx_activity_bot_time
        ON activity_events (bot_id, created_at DESC);
      CREATE TABLE IF NOT EXISTS a2a_logs (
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
      CREATE INDEX IF NOT EXISTS idx_a2a_created
        ON a2a_logs (created_at DESC);
      CREATE TABLE IF NOT EXISTS schedule_runs (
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
      CREATE INDEX IF NOT EXISTS idx_sched_runs_sched_time
        ON schedule_runs (schedule_id, started_at DESC);
      CREATE INDEX IF NOT EXISTS idx_sched_runs_bot_time
        ON schedule_runs (bot_id, started_at DESC);
      CREATE TABLE IF NOT EXISTS schedules (
        id TEXT PRIMARY KEY,
        connection_id TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_schedules_conn
        ON schedules (connection_id);
      CREATE TABLE IF NOT EXISTS webhooks (
        id TEXT PRIMARY KEY,
        connection_id TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_webhooks_conn
        ON webhooks (connection_id);
      CREATE TABLE IF NOT EXISTS runtime_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `);
    this.db = db;
    return db;
  }

  record(input: RecordActivityInput): ActivityEvent {
    const event: ActivityEvent = {
      id: randomUUID(),
      botId: input.botId,
      kind: input.kind,
      title: input.title.trim().slice(0, 140),
      summary: (input.summary ?? "").replace(/\s+/g, " ").trim().slice(0, 400),
      status: input.status ?? "info",
      agentId: input.agentId ?? null,
      durationMs: input.durationMs ?? null,
      createdAt: new Date().toISOString(),
    };
    if (this.closed) return event;
    const db = this.open();
    db.prepare(
      `INSERT INTO activity_events (id, bot_id, kind, title, summary, status, agent_id, duration_ms, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      event.id,
      event.botId,
      event.kind,
      event.title,
      event.summary,
      event.status,
      event.agentId,
      event.durationMs,
      event.createdAt,
    );

    db.prepare(
      `DELETE FROM activity_events
       WHERE bot_id = ?
         AND id NOT IN (
           SELECT id FROM activity_events
           WHERE bot_id = ?
           ORDER BY created_at DESC, rowid DESC
           LIMIT ?
         )`,
    ).run(event.botId, event.botId, MAX_EVENTS_PER_BOT);

    return event;
  }

  list(botId: string, limit = 30): ActivityEvent[] {
    if (this.closed) return [];
    const db = this.open();
    const safeLimit = Math.max(1, Math.min(limit, 100));
    const rows = db
      .prepare(
        `SELECT id, bot_id, kind, title, summary, status, agent_id, duration_ms, created_at
         FROM activity_events
         WHERE bot_id = ?
         ORDER BY created_at DESC, rowid DESC
         LIMIT ?`,
      )
      .all(botId, safeLimit) as Array<{
      id: string;
      bot_id: string;
      kind: string;
      title: string;
      summary: string;
      status: string;
      agent_id: string | null;
      duration_ms: number | null;
      created_at: string;
    }>;
    return rows.map((row) => ({
      id: row.id,
      botId: row.bot_id,
      kind: row.kind as ActivityKind,
      title: row.title,
      summary: row.summary,
      status: row.status as ActivityStatus,
      agentId: row.agent_id,
      durationMs: row.duration_ms,
      createdAt: row.created_at,
    }));
  }

  listAllActivity(limit = 50): ActivityEvent[] {
    if (this.closed) return [];
    const db = this.open();
    const safeLimit = Math.max(1, Math.min(limit, 100));
    const rows = db
      .prepare(
        `SELECT id, bot_id, kind, title, summary, status, agent_id, duration_ms, created_at
         FROM activity_events
         ORDER BY created_at DESC, rowid DESC
         LIMIT ?`,
      )
      .all(safeLimit) as Array<{
      id: string;
      bot_id: string;
      kind: string;
      title: string;
      summary: string;
      status: string;
      agent_id: string | null;
      duration_ms: number | null;
      created_at: string;
    }>;
    return rows.map((row) => ({
      id: row.id,
      botId: row.bot_id,
      kind: row.kind as ActivityKind,
      title: row.title,
      summary: row.summary,
      status: row.status as ActivityStatus,
      agentId: row.agent_id,
      durationMs: row.duration_ms,
      createdAt: row.created_at,
    }));
  }

  recordScheduleRun(input: RecordScheduleRunInput): ScheduleRunRecord {
    const record: ScheduleRunRecord = {
      id: randomUUID(),
      scheduleId: input.scheduleId,
      botId: input.botId,
      scheduleName: input.scheduleName.trim().slice(0, 140),
      kind: input.kind,
      triggerSource: input.triggerSource,
      status: input.status,
      delivered: Boolean(input.delivered),
      detail: (input.detail ?? "").trim().slice(0, 500),
      outputPreview: (input.outputPreview ?? "").trim().slice(0, 1_000),
      durationMs: Math.max(0, Math.round(input.durationMs)),
      startedAt: input.startedAt,
    };
    if (this.closed) return record;
    const db = this.open();
    db.prepare(
      `INSERT INTO schedule_runs
       (id, schedule_id, bot_id, schedule_name, kind, trigger_source, status, delivered, detail, output_preview, duration_ms, started_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      record.id,
      record.scheduleId,
      record.botId,
      record.scheduleName,
      record.kind,
      record.triggerSource,
      record.status,
      record.delivered ? 1 : 0,
      record.detail,
      record.outputPreview,
      record.durationMs,
      record.startedAt,
    );
    db.prepare(
      `DELETE FROM schedule_runs
       WHERE schedule_id = ?
         AND id NOT IN (
           SELECT id FROM schedule_runs
           WHERE schedule_id = ?
           ORDER BY started_at DESC, rowid DESC
           LIMIT ?
         )`,
    ).run(record.scheduleId, record.scheduleId, MAX_RUNS_PER_SCHEDULE);
    db.prepare(
      `DELETE FROM schedule_runs
       WHERE id NOT IN (
         SELECT id FROM schedule_runs
         ORDER BY started_at DESC, rowid DESC
         LIMIT 2000
       )`,
    ).run();
    return record;
  }

  deleteScheduleRuns(scheduleId: string): void {
    if (this.closed) return;
    const db = this.open();
    db.prepare(`DELETE FROM schedule_runs WHERE schedule_id = ?`).run(scheduleId);
  }

  listScheduleRuns(options?: { scheduleId?: string; botId?: string; limit?: number }): ScheduleRunRecord[] {
    if (this.closed) return [];
    const db = this.open();
    const limit = Math.max(1, Math.min(100, options?.limit ?? 30));
    let rows: Array<{
      id: string;
      schedule_id: string;
      bot_id: string;
      schedule_name: string;
      kind: string;
      trigger_source: string;
      status: string;
      delivered: number;
      detail: string;
      output_preview: string;
      duration_ms: number;
      started_at: string;
    }>;
    if (options?.scheduleId) {
      rows = db
        .prepare(
          `SELECT * FROM schedule_runs WHERE schedule_id = ? ORDER BY started_at DESC, rowid DESC LIMIT ?`,
        )
        .all(options.scheduleId, limit) as typeof rows;
    } else if (options?.botId) {
      rows = db
        .prepare(
          `SELECT * FROM schedule_runs WHERE bot_id = ? ORDER BY started_at DESC, rowid DESC LIMIT ?`,
        )
        .all(options.botId, limit) as typeof rows;
    } else {
      rows = db
        .prepare(`SELECT * FROM schedule_runs ORDER BY started_at DESC, rowid DESC LIMIT ?`)
        .all(limit) as typeof rows;
    }
    return rows.map((row) => ({
      id: row.id,
      scheduleId: row.schedule_id,
      botId: row.bot_id,
      scheduleName: row.schedule_name,
      kind: row.kind as ScheduleKind,
      triggerSource: row.trigger_source as ScheduleTriggerSource,
      status: row.status as "ok" | "error" | "skipped",
      delivered: row.delivered === 1,
      detail: row.detail,
      outputPreview: row.output_preview,
      durationMs: row.duration_ms,
      startedAt: row.started_at,
    }));
  }

  recordA2aLog(entry: A2aLogEntry): void {
    if (this.closed) return;
    const db = this.open();
    db.prepare(
      `INSERT OR REPLACE INTO a2a_logs
       (id, trace_id, from_bot_id, from_bot_name, to_bot_id, to_bot_name, mode, hop, prompt, reply, status, error, duration_ms, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      entry.id,
      entry.traceId,
      entry.fromBotId,
      entry.fromBotName,
      entry.toBotId,
      entry.toBotName,
      entry.mode,
      entry.hop,
      entry.prompt,
      entry.reply,
      entry.status,
      entry.error,
      entry.durationMs,
      entry.createdAt,
    );

    db.prepare(
      `DELETE FROM a2a_logs
       WHERE id NOT IN (
         SELECT id FROM a2a_logs
         ORDER BY created_at DESC, rowid DESC
         LIMIT ?
       )`,
    ).run(MAX_A2A_LOGS);
  }

  listA2aLogs(options?: { botId?: string; limit?: number }): A2aLogEntry[] {
    if (this.closed) return [];
    const db = this.open();
    const limit = Math.max(1, Math.min(100, options?.limit ?? 40));
    const sql = options?.botId
      ? `SELECT * FROM a2a_logs WHERE from_bot_id = ? OR to_bot_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?`
      : `SELECT * FROM a2a_logs ORDER BY created_at DESC, rowid DESC LIMIT ?`;
    const rows = (
      options?.botId
        ? db.prepare(sql).all(options.botId, options.botId, limit)
        : db.prepare(sql).all(limit)
    ) as Array<{
      id: string;
      trace_id: string;
      from_bot_id: string;
      from_bot_name: string;
      to_bot_id: string;
      to_bot_name: string;
      mode: "sync" | "notify";
      hop: number;
      prompt: string;
      reply: string | null;
      status: "ok" | "error" | "blocked";
      error: string | null;
      duration_ms: number;
      created_at: string;
    }>;
    return rows.map((row) => ({
      id: row.id,
      traceId: row.trace_id,
      fromBotId: row.from_bot_id,
      fromBotName: row.from_bot_name,
      toBotId: row.to_bot_id,
      toBotName: row.to_bot_name,
      mode: row.mode,
      hop: row.hop,
      prompt: row.prompt,
      reply: row.reply,
      status: row.status,
      error: row.error,
      durationMs: row.duration_ms,
      createdAt: row.created_at,
    }));
  }

  getMeta(key: string): string | null {
    if (this.closed) return null;
    const db = this.open();
    const row = db
      .prepare(`SELECT value FROM runtime_meta WHERE key = ?`)
      .get(key) as { value: string } | undefined;
    return row ? row.value : null;
  }

  setMeta(key: string, value: string): void {
    if (this.closed) return;
    const db = this.open();
    db.prepare(`INSERT OR REPLACE INTO runtime_meta (key, value) VALUES (?, ?)`).run(key, value);
  }

  listSchedulesRaw(): string[] {
    if (this.closed) return [];
    const db = this.open();
    const rows = db
      .prepare(`SELECT payload_json FROM schedules ORDER BY rowid ASC`)
      .all() as Array<{ payload_json: string }>;
    return rows.map((row) => row.payload_json);
  }

  replaceSchedulesRaw(
    rows: Array<{ id: string; connectionId: string; json: string; updatedAt: string }>,
  ): void {
    if (this.closed) return;
    const db = this.open();
    db.exec("BEGIN IMMEDIATE");
    try {
      db.prepare("DELETE FROM schedules").run();
      const insert = db.prepare(
        `INSERT INTO schedules (id, connection_id, payload_json, updated_at)
         VALUES (?, ?, ?, ?)`,
      );
      for (const row of rows) {
        insert.run(row.id, row.connectionId, row.json, row.updatedAt);
      }
      db.prepare(`INSERT OR REPLACE INTO runtime_meta (key, value) VALUES (?, ?)`).run(
        "schedules_migrated",
        "1",
      );
      db.exec("COMMIT");
    } catch (error) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // ignore rollback failure if transaction is not active
      }
      throw error;
    }
  }

  listWebhooksRaw(): string[] {
    if (this.closed) return [];
    const db = this.open();
    const rows = db
      .prepare(`SELECT payload_json FROM webhooks ORDER BY rowid ASC`)
      .all() as Array<{ payload_json: string }>;
    return rows.map((row) => row.payload_json);
  }

  replaceWebhooksRaw(
    rows: Array<{ id: string; connectionId: string; json: string; updatedAt: string }>,
  ): void {
    if (this.closed) return;
    const db = this.open();
    db.exec("BEGIN IMMEDIATE");
    try {
      db.prepare("DELETE FROM webhooks").run();
      const insert = db.prepare(
        `INSERT INTO webhooks (id, connection_id, payload_json, updated_at)
         VALUES (?, ?, ?, ?)`,
      );
      for (const row of rows) {
        insert.run(row.id, row.connectionId, row.json, row.updatedAt);
      }
      db.prepare(`INSERT OR REPLACE INTO runtime_meta (key, value) VALUES (?, ?)`).run(
        "webhooks_migrated",
        "1",
      );
      db.exec("COMMIT");
    } catch (error) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // ignore rollback failure if transaction is not active
      }
      throw error;
    }
  }

  clearBot(botId: string): void {
    if (this.closed) return;
    const db = this.open();
    db.prepare("DELETE FROM activity_events WHERE bot_id = ?").run(botId);
    db.prepare("DELETE FROM schedule_runs WHERE bot_id = ?").run(botId);
  }

  close(): void {
    this.closed = true;
    if (this.db) {
      this.db.close();
      this.db = null;
    }
  }
}
