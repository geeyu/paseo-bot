/**
 * Single SQLite WAL runtime database (Node 22+ native `node:sqlite`) for bounded,
 * transactional bot activity streams, A2A collaboration audit logs, schedule/webhook
 * persistence, unified outbound delivery outbox, owner alert incidents, and
 * restart-surviving interaction tokens.
 */
import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { A2aLogEntry, ScheduleKind } from "../shared/config.ts";
import type { OutboundCard } from "../shared/model.ts";
import { runtimeDbPath } from "./paths.ts";

export type ActivityKind = "im_in" | "im_out" | "chat" | "schedule" | "a2a" | "memory" | "channel" | "security" | "webhook" | "health";
export type ActivityStatus = "ok" | "error" | "info";
export type ScheduleTriggerSource = "auto" | "manual" | "catchup";
export type ScheduleRunStatus = "running" | "ok" | "error" | "skipped";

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

export interface ScheduleRunDetailRecord extends Omit<ScheduleRunRecord, "status"> {
  status: ScheduleRunStatus;
  slotKey: string | null;
  finishedAt: string | null;
  errorClass: string | null;
  agentId: string | null;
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
  slotKey?: string | null;
  finishedAt?: string | null;
  errorClass?: string | null;
  agentId?: string | null;
}

export interface ClaimScheduleSlotInput {
  id: string;
  scheduleId: string;
  botId: string;
  scheduleName: string;
  kind: ScheduleKind;
  triggerSource: ScheduleTriggerSource;
  slotKey: string | null;
  startedAt: string;
  agentId?: string | null;
}

export interface FinishScheduleRunUpdate {
  status: "ok" | "error" | "skipped";
  delivered: boolean;
  detail?: string | null;
  outputPreview?: string | null;
  durationMs: number;
  errorClass?: string | null;
  agentId?: string | null;
  finishedAt?: string;
}

export interface ReapedScheduleRun {
  id: string;
  scheduleId: string;
  botId: string;
  scheduleName: string;
  startedAt: string;
  finishedAt?: string;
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

export interface RawEntityRow {
  id: string;
  connectionId: string;
  json: string;
  updatedAt: string;
}

export type OutboundSource = "schedule" | "webhook" | "card" | "deferred" | "studio" | "turn_relay" | "trigger";
export type OutboundStatus =
  | "pending"
  | "retry"
  | "delivered"
  | "uncertain"
  | "dead_letter"
  | "replayed"
  | "forwarded"
  | "discarded";

export interface OutboundPayload {
  text: string;
  card?: OutboundCard;
  threadId?: string;
  replyToId?: string;
}

export interface OutboundReplayAuditEntry {
  action: "replay" | "forward" | "discard";
  at: number;
  targetChatId?: string;
  targetBotId?: string;
  providerMsgId?: string | null;
  detail?: string;
}

export interface OutboundRecord {
  id: string;
  dedupeKey: string;
  source: OutboundSource;
  sourceId: string | null;
  sourceName: string;
  botId: string;
  channel: string;
  chatId: string;
  payload: OutboundPayload;
  status: OutboundStatus;
  errorClass: string | null;
  errorCode: string | null;
  lastError: string | null;
  attempts: number;
  maxAttempts: number;
  nextAttemptAt: number;
  expiresAt: number;
  providerMsgId: string | null;
  replayAudit: OutboundReplayAuditEntry[];
  createdAt: number;
  updatedAt: number;
}

export interface EnqueueOutboundInput {
  id?: string;
  dedupeKey: string;
  source: OutboundSource;
  sourceId?: string | null;
  sourceName?: string;
  botId: string;
  channel: string;
  chatId: string;
  payload: OutboundPayload;
  maxAttempts?: number;
  nextAttemptAt?: number;
  expiresAt: number;
  now?: number;
}

export interface ListOutboundOptions {
  botId?: string;
  status?: OutboundStatus | OutboundStatus[];
  source?: OutboundSource;
  limit?: number;
}

export interface ClaimDueOutboundOptions {
  botId?: string;
  limit?: number;
  leaseMs?: number;
}

export interface MarkOutboundRetryInput {
  errorClass: string;
  errorCode?: string | null;
  lastError: string;
  nextAttemptAt: number;
  attempts?: number;
  now?: number;
}

export interface MarkOutboundUncertainInput {
  errorClass?: string | null;
  errorCode?: string | null;
  lastError: string;
  providerMsgId?: string | null;
  attempts?: number;
  now?: number;
}

export interface MarkOutboundDeadLetterInput {
  errorClass?: string | null;
  errorCode?: string | null;
  lastError: string;
  attempts?: number;
  now?: number;
}

export interface PruneOutboundOptions {
  deliveredOlderThanMs?: number;
  deadLetterOlderThanMs?: number;
  now?: number;
}

export type AlertSeverity = "critical" | "warning" | "info";
export type AlertState = "open" | "acked" | "resolved";

export interface AlertIncidentRecord {
  id: string;
  dedupeKey: string;
  severity: AlertSeverity;
  category: string;
  botId: string | null;
  chatId: string | null;
  title: string;
  detail: string;
  playbookHint: string;
  deadLetterId: string | null;
  state: AlertState;
  occurrences: number;
  lastNotifiedAt: number | null;
  pendingNotify: boolean;
  notifiedVia: string;
  createdAt: number;
  updatedAt: number;
  resolvedAt: number | null;
}

export interface UpsertAlertIncidentInput {
  dedupeKey: string;
  severity: AlertSeverity;
  category: string;
  botId?: string | null;
  chatId?: string | null;
  title: string;
  detail: string;
  playbookHint?: string;
  deadLetterId?: string | null;
  now?: number;
}

export interface ListAlertIncidentsOptions {
  state?: AlertState | AlertState[];
  botId?: string;
  category?: string;
  limit?: number;
}

export interface MarkAlertNotifiedInput {
  notifiedVia?: string;
  pendingNotify?: boolean;
  notifiedAt?: number | null;
  now?: number;
}

export interface AlertResolveResult {
  incident: AlertIncidentRecord;
  previousState: AlertState;
  wasNotified: boolean;
}

export interface InteractionTokenRecord {
  tokenId: string;
  kind: string;
  groupId: string | null;
  botId: string;
  messageId: string | null;
  specJson: string;
  consumed: boolean;
  expiresAt: number;
  createdAt: number;
}

export interface PutInteractionTokenInput {
  tokenId: string;
  kind: string;
  groupId?: string | null;
  botId: string;
  messageId?: string | null;
  specJson: string;
  consumed?: boolean;
  expiresAt: number;
  createdAt?: number;
}

export interface ListInteractionTokensOptions {
  botId?: string;
  includeConsumed?: boolean;
  includeExpired?: boolean;
  now?: number;
  limit?: number;
}

export interface TurnRelayRecord {
  agentId: string;
  turnId: string;
  origin: string;
  clientMessageId: string | null;
  lastSeq: number;
  status: string;
  updatedAt: number;
}

export interface PendingPermissionRecord {
  id: string;
  agentId: string;
  requestId: string;
  code: string;
  botId: string;
  chatId: string;
  conversationKey: string;
  operationLabel: string;
  riskLevel: "low" | "medium" | "high";
  status: "pending" | "resolving" | "resolved" | "expired";
  resolvedBy: string | null;
  createdAt: number;
  expiresAt: number;
  updatedAt: number;
}

export interface ManagedRunRecord {
  agentId: string;
  workspaceId: string | null;
  botId: string;
  taskRef: string | null;
  serverId: string | null;
  expectsCodeChange: boolean;
  turnEpoch: number;
  progressFp: string | null;
  errorFp: string | null;
  nudgeCount: number;
  stallCount: number;
  lastNudgeAt: number | null;
  lastActivityAt: number;
  status: "running" | "evaluating" | "idle" | "blocked" | "done" | "failed" | "archived" | "closed";
  updatedAt: number;
}

export interface TriggerEventRecord {
  id: string;
  source: string;
  dedupeKey: string;
  severity: string;
  payloadJson: string;
  handledAction: string;
  createdAt: number;
}

const SCHEMA_VERSION = 3;
const MAX_EVENTS_PER_BOT = 200;
const MAX_A2A_LOGS = 500;
const MAX_RUNS_PER_SCHEDULE = 50;
const MAX_TOTAL_SCHEDULE_RUNS = 2_000;
const DEFAULT_CLAIM_LEASE_MS = 60_000;
const DAY_MS = 24 * 60 * 60 * 1000;

interface OutboundRow {
  id: string;
  dedupe_key: string;
  source: string;
  source_id: string | null;
  source_name: string;
  bot_id: string;
  channel: string;
  chat_id: string;
  payload_json: string;
  status: string;
  error_class: string | null;
  error_code: string | null;
  last_error: string | null;
  attempts: number;
  max_attempts: number;
  next_attempt_at: number;
  expires_at: number;
  provider_msg_id: string | null;
  replay_audit_json: string | null;
  created_at: number;
  updated_at: number;
}

interface AlertIncidentRow {
  id: string;
  dedupe_key: string;
  severity: string;
  category: string;
  bot_id: string | null;
  chat_id: string | null;
  title: string;
  detail: string;
  playbook_hint: string;
  dead_letter_id: string | null;
  state: string;
  occurrences: number;
  last_notified_at: number | null;
  pending_notify: number;
  notified_via: string;
  created_at: number;
  updated_at: number;
  resolved_at: number | null;
}

interface InteractionTokenRow {
  token_id: string;
  kind: string;
  group_id: string | null;
  bot_id: string;
  message_id: string | null;
  spec_json: string;
  consumed: number;
  expires_at: number;
  created_at: number;
}

interface ScheduleRunRow {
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
  slot_key?: string | null;
  finished_at?: string | null;
  error_class?: string | null;
  agent_id?: string | null;
}

interface TurnRelayRow {
  agent_id: string;
  turn_id: string;
  origin: string;
  client_message_id: string | null;
  last_seq: number;
  status: string;
  updated_at: number;
}

interface PendingPermissionRow {
  id: string;
  agent_id: string;
  request_id: string;
  code: string;
  bot_id: string;
  chat_id: string;
  conversation_key: string;
  operation_label: string;
  risk_level: string;
  status: string;
  resolved_by: string | null;
  created_at: number;
  expires_at: number;
  updated_at: number;
}

interface ManagedRunRow {
  agent_id: string;
  workspace_id: string | null;
  bot_id: string;
  task_ref: string | null;
  server_id: string | null;
  expects_code_change: number;
  turn_epoch: number;
  progress_fp: string | null;
  error_fp: string | null;
  nudge_count: number;
  stall_count: number;
  last_nudge_at: number | null;
  last_activity_at: number;
  status: string;
  updated_at: number;
}

interface TriggerEventRow {
  id: string;
  source: string;
  dedupe_key: string;
  severity: string;
  payload_json: string;
  handled_action: string;
  created_at: number;
}

function mapTurnRelayRow(row: TurnRelayRow): TurnRelayRecord {
  return {
    agentId: row.agent_id,
    turnId: row.turn_id,
    origin: row.origin,
    clientMessageId: row.client_message_id,
    lastSeq: Number(row.last_seq),
    status: row.status,
    updatedAt: Number(row.updated_at),
  };
}

function mapPendingPermissionRow(row: PendingPermissionRow): PendingPermissionRecord {
  return {
    id: row.id,
    agentId: row.agent_id,
    requestId: row.request_id,
    code: row.code,
    botId: row.bot_id,
    chatId: row.chat_id,
    conversationKey: row.conversation_key,
    operationLabel: row.operation_label,
    riskLevel: (row.risk_level === "high" || row.risk_level === "low" ? row.risk_level : "medium"),
    status: (
      row.status === "resolving" || row.status === "resolved" || row.status === "expired"
        ? row.status
        : "pending"
    ),
    resolvedBy: row.resolved_by,
    createdAt: Number(row.created_at),
    expiresAt: Number(row.expires_at),
    updatedAt: Number(row.updated_at),
  };
}

function mapManagedRunRow(row: ManagedRunRow): ManagedRunRecord {
  return {
    agentId: row.agent_id,
    workspaceId: row.workspace_id,
    botId: row.bot_id,
    taskRef: row.task_ref,
    serverId: row.server_id,
    expectsCodeChange: row.expects_code_change === 1,
    turnEpoch: Number(row.turn_epoch),
    progressFp: row.progress_fp,
    errorFp: row.error_fp,
    nudgeCount: Number(row.nudge_count),
    stallCount: Number(row.stall_count),
    lastNudgeAt: row.last_nudge_at === null ? null : Number(row.last_nudge_at),
    lastActivityAt: Number(row.last_activity_at),
    status: row.status as ManagedRunRecord["status"],
    updatedAt: Number(row.updated_at),
  };
}

function mapTriggerEventRow(row: TriggerEventRow): TriggerEventRecord {
  return {
    id: row.id,
    source: row.source,
    dedupeKey: row.dedupe_key,
    severity: row.severity,
    payloadJson: row.payload_json,
    handledAction: row.handled_action,
    createdAt: Number(row.created_at),
  };
}

function isUniqueConstraintError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const errcode = (error as { errcode?: unknown }).errcode;
  if (errcode === 2067 || errcode === 1555) return true;
  const msg = error instanceof Error ? error.message : String(error);
  return /UNIQUE constraint failed/i.test(msg);
}

function escapeSqlLike(prefix: string): string {
  return prefix.replace(/[\\%_]/g, "\\$&");
}

function parseOutboundPayload(raw: string): OutboundPayload {
  try {
    const parsed = JSON.parse(raw) as Partial<OutboundPayload>;
    if (parsed && typeof parsed === "object" && typeof parsed.text === "string") {
      return {
        text: parsed.text,
        ...(parsed.card !== undefined ? { card: parsed.card } : {}),
        ...(parsed.threadId !== undefined ? { threadId: parsed.threadId } : {}),
        ...(parsed.replyToId !== undefined ? { replyToId: parsed.replyToId } : {}),
      };
    }
  } catch {
    // fallback below
  }
  return { text: "" };
}

function parseReplayAudit(raw: string | null): OutboundReplayAuditEntry[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as OutboundReplayAuditEntry[]) : [];
  } catch {
    return [];
  }
}

function mapOutboundRow(row: OutboundRow): OutboundRecord {
  return {
    id: row.id,
    dedupeKey: row.dedupe_key,
    source: row.source as OutboundSource,
    sourceId: row.source_id,
    sourceName: row.source_name,
    botId: row.bot_id,
    channel: row.channel,
    chatId: row.chat_id,
    payload: parseOutboundPayload(row.payload_json),
    status: row.status as OutboundStatus,
    errorClass: row.error_class,
    errorCode: row.error_code,
    lastError: row.last_error,
    attempts: Number(row.attempts),
    maxAttempts: Number(row.max_attempts),
    nextAttemptAt: Number(row.next_attempt_at),
    expiresAt: Number(row.expires_at),
    providerMsgId: row.provider_msg_id,
    replayAudit: parseReplayAudit(row.replay_audit_json),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function mapAlertRow(row: AlertIncidentRow): AlertIncidentRecord {
  return {
    id: row.id,
    dedupeKey: row.dedupe_key,
    severity: row.severity as AlertSeverity,
    category: row.category,
    botId: row.bot_id,
    chatId: row.chat_id,
    title: row.title,
    detail: row.detail,
    playbookHint: row.playbook_hint,
    deadLetterId: row.dead_letter_id,
    state: row.state as AlertState,
    occurrences: Number(row.occurrences),
    lastNotifiedAt: row.last_notified_at === null ? null : Number(row.last_notified_at),
    pendingNotify: row.pending_notify === 1,
    notifiedVia: row.notified_via,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    resolvedAt: row.resolved_at === null ? null : Number(row.resolved_at),
  };
}

function mapInteractionTokenRow(row: InteractionTokenRow): InteractionTokenRecord {
  return {
    tokenId: row.token_id,
    kind: row.kind,
    groupId: row.group_id,
    botId: row.bot_id,
    messageId: row.message_id,
    specJson: row.spec_json,
    consumed: row.consumed === 1,
    expiresAt: Number(row.expires_at),
    createdAt: Number(row.created_at),
  };
}

function mapScheduleRunRow(row: ScheduleRunRow): ScheduleRunRecord {
  return {
    id: row.id,
    scheduleId: row.schedule_id,
    botId: row.bot_id,
    scheduleName: row.schedule_name,
    kind: row.kind as ScheduleKind,
    triggerSource: row.trigger_source as ScheduleTriggerSource,
    status: (row.status === "running" ? "error" : row.status) as "ok" | "error" | "skipped",
    delivered: row.delivered === 1,
    detail: row.detail,
    outputPreview: row.output_preview,
    durationMs: Number(row.duration_ms),
    startedAt: row.started_at,
  };
}

function mapScheduleRunDetailRow(row: ScheduleRunRow): ScheduleRunDetailRecord {
  return {
    id: row.id,
    scheduleId: row.schedule_id,
    botId: row.bot_id,
    scheduleName: row.schedule_name,
    kind: row.kind as ScheduleKind,
    triggerSource: row.trigger_source as ScheduleTriggerSource,
    status: row.status as ScheduleRunStatus,
    delivered: row.delivered === 1,
    detail: row.detail,
    outputPreview: row.output_preview,
    durationMs: Number(row.duration_ms),
    startedAt: row.started_at,
    slotKey: row.slot_key ?? null,
    finishedAt: row.finished_at ?? null,
    errorClass: row.error_class ?? null,
    agentId: row.agent_id ?? null,
  };
}

export class RuntimeDb {
  private readonly path: string;
  private db: DatabaseSync | null = null;
  private closed = false;

  constructor(path: string = runtimeDbPath()) {
    this.path = path;
  }

  private inTransaction<T>(db: DatabaseSync, fn: () => T): T {
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      db.exec("COMMIT");
      return result;
    } catch (error) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // ignore rollback failure if transaction is not active
      }
      throw error;
    }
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
    // Keep WAL + NORMAL + 5s busy_timeout (NEVER use synchronous = FULL on btrfs).
    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 5000;
    `);
    this.migrate(db);
    this.db = db;
    return db;
  }

  private migrate(db: DatabaseSync): void {
    const versionRow = db.prepare("PRAGMA user_version").get() as { user_version: number } | undefined;
    let version = Number(versionRow?.user_version ?? 0);

    if (version < 1) {
      this.inTransaction(db, () => {
        db.exec(`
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
          PRAGMA user_version = 1;
        `);
      });
      version = 1;
    }

    if (version < 2) {
      this.inTransaction(db, () => {
        const columns = db.prepare("PRAGMA table_info(schedule_runs)").all() as Array<{ name: string }>;
        const existingCols = new Set(columns.map((c) => c.name));
        if (!existingCols.has("slot_key")) {
          db.exec("ALTER TABLE schedule_runs ADD COLUMN slot_key TEXT");
        }
        if (!existingCols.has("finished_at")) {
          db.exec("ALTER TABLE schedule_runs ADD COLUMN finished_at TEXT");
        }
        if (!existingCols.has("error_class")) {
          db.exec("ALTER TABLE schedule_runs ADD COLUMN error_class TEXT");
        }
        if (!existingCols.has("agent_id")) {
          db.exec("ALTER TABLE schedule_runs ADD COLUMN agent_id TEXT");
        }

        db.exec(`
          CREATE UNIQUE INDEX IF NOT EXISTS uq_sched_runs_slot
            ON schedule_runs (slot_key) WHERE slot_key IS NOT NULL;

          CREATE TABLE IF NOT EXISTS outbound_queue (
            id TEXT PRIMARY KEY,
            dedupe_key TEXT NOT NULL UNIQUE,
            source TEXT NOT NULL,
            source_id TEXT,
            source_name TEXT NOT NULL DEFAULT '',
            bot_id TEXT NOT NULL,
            channel TEXT NOT NULL,
            chat_id TEXT NOT NULL,
            payload_json TEXT NOT NULL,
            status TEXT NOT NULL,
            error_class TEXT,
            error_code TEXT,
            last_error TEXT,
            attempts INTEGER NOT NULL DEFAULT 0,
            max_attempts INTEGER NOT NULL DEFAULT 5,
            next_attempt_at INTEGER NOT NULL,
            expires_at INTEGER NOT NULL,
            provider_msg_id TEXT,
            replay_audit_json TEXT,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL
          );
          CREATE INDEX IF NOT EXISTS idx_outbox_due
            ON outbound_queue (status, next_attempt_at);
          CREATE INDEX IF NOT EXISTS idx_outbox_bot
            ON outbound_queue (bot_id, status, updated_at DESC);

          CREATE TABLE IF NOT EXISTS alert_incidents (
            id TEXT PRIMARY KEY,
            dedupe_key TEXT NOT NULL UNIQUE,
            severity TEXT NOT NULL,
            category TEXT NOT NULL,
            bot_id TEXT,
            chat_id TEXT,
            title TEXT NOT NULL,
            detail TEXT NOT NULL,
            playbook_hint TEXT NOT NULL DEFAULT '',
            dead_letter_id TEXT,
            state TEXT NOT NULL DEFAULT 'open',
            occurrences INTEGER NOT NULL DEFAULT 1,
            last_notified_at INTEGER,
            pending_notify INTEGER NOT NULL DEFAULT 0,
            notified_via TEXT NOT NULL DEFAULT '',
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL,
            resolved_at INTEGER
          );
          CREATE INDEX IF NOT EXISTS idx_alerts_state
            ON alert_incidents (state, updated_at DESC);

          CREATE TABLE IF NOT EXISTS interaction_tokens (
            token_id TEXT PRIMARY KEY,
            kind TEXT NOT NULL,
            group_id TEXT,
            bot_id TEXT NOT NULL,
            message_id TEXT,
            spec_json TEXT NOT NULL,
            consumed INTEGER NOT NULL DEFAULT 0,
            expires_at INTEGER NOT NULL,
            created_at INTEGER NOT NULL
          );
          CREATE INDEX IF NOT EXISTS idx_tokens_group
            ON interaction_tokens (group_id);
          CREATE INDEX IF NOT EXISTS idx_tokens_expires
            ON interaction_tokens (expires_at);

          PRAGMA user_version = 2;
        `);
      });
      version = 2;
    }

    if (version < 3) {
      this.inTransaction(db, () => {
        db.exec(`
          CREATE TABLE IF NOT EXISTS turn_relay (
            agent_id TEXT NOT NULL,
            turn_id TEXT NOT NULL,
            origin TEXT NOT NULL,
            client_message_id TEXT,
            last_seq INTEGER NOT NULL DEFAULT 0,
            status TEXT NOT NULL DEFAULT 'active',
            updated_at INTEGER NOT NULL,
            PRIMARY KEY (agent_id, turn_id)
          );
          CREATE INDEX IF NOT EXISTS idx_turn_relay_updated
            ON turn_relay (updated_at DESC);
          CREATE INDEX IF NOT EXISTS idx_turn_relay_client_msg
            ON turn_relay (agent_id, client_message_id);

          CREATE TABLE IF NOT EXISTS pending_permissions (
            id TEXT PRIMARY KEY,
            agent_id TEXT NOT NULL,
            request_id TEXT NOT NULL,
            code TEXT NOT NULL,
            bot_id TEXT NOT NULL,
            chat_id TEXT NOT NULL,
            conversation_key TEXT NOT NULL,
            operation_label TEXT NOT NULL,
            risk_level TEXT NOT NULL DEFAULT 'medium',
            status TEXT NOT NULL DEFAULT 'pending',
            resolved_by TEXT,
            created_at INTEGER NOT NULL,
            expires_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL,
            UNIQUE (agent_id, request_id)
          );
          CREATE INDEX IF NOT EXISTS idx_pending_perm_code
            ON pending_permissions (code, status);
          CREATE INDEX IF NOT EXISTS idx_pending_perm_agent
            ON pending_permissions (agent_id, status);

          CREATE TABLE IF NOT EXISTS managed_runs (
            agent_id TEXT PRIMARY KEY,
            workspace_id TEXT,
            bot_id TEXT NOT NULL,
            task_ref TEXT,
            server_id TEXT,
            expects_code_change INTEGER NOT NULL DEFAULT 1,
            turn_epoch INTEGER NOT NULL DEFAULT 0,
            progress_fp TEXT,
            error_fp TEXT,
            nudge_count INTEGER NOT NULL DEFAULT 0,
            stall_count INTEGER NOT NULL DEFAULT 0,
            last_nudge_at INTEGER,
            last_activity_at INTEGER NOT NULL,
            status TEXT NOT NULL DEFAULT 'running',
            updated_at INTEGER NOT NULL
          );
          CREATE INDEX IF NOT EXISTS idx_managed_runs_bot_status
            ON managed_runs (bot_id, status);
          CREATE INDEX IF NOT EXISTS idx_managed_runs_activity
            ON managed_runs (status, last_activity_at);

          CREATE TABLE IF NOT EXISTS trigger_events (
            id TEXT PRIMARY KEY,
            source TEXT NOT NULL,
            dedupe_key TEXT NOT NULL UNIQUE,
            severity TEXT NOT NULL,
            payload_json TEXT NOT NULL,
            handled_action TEXT NOT NULL DEFAULT 'received',
            created_at INTEGER NOT NULL
          );
          CREATE INDEX IF NOT EXISTS idx_trigger_events_created
            ON trigger_events (created_at DESC);

          PRAGMA user_version = ${SCHEMA_VERSION};
        `);
      });
    }
  }

  getSchemaVersion(): number {
    if (this.closed) return 0;
    const db = this.open();
    const row = db.prepare("PRAGMA user_version").get() as { user_version: number } | undefined;
    return Number(row?.user_version ?? 0);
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
    this.inTransaction(db, () => {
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
    });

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

  private pruneScheduleRunsUnlocked(db: DatabaseSync, scheduleId: string): void {
    db.prepare(
      `DELETE FROM schedule_runs
       WHERE schedule_id = ?
         AND id NOT IN (
           SELECT id FROM schedule_runs
           WHERE schedule_id = ?
           ORDER BY started_at DESC, rowid DESC
           LIMIT ?
         )`,
    ).run(scheduleId, scheduleId, MAX_RUNS_PER_SCHEDULE);
    db.prepare(
      `DELETE FROM schedule_runs
       WHERE id NOT IN (
         SELECT id FROM schedule_runs
         ORDER BY started_at DESC, rowid DESC
         LIMIT ?
       )`,
    ).run(MAX_TOTAL_SCHEDULE_RUNS);
  }

  recordScheduleRun(input: RecordScheduleRunInput): ScheduleRunRecord {
    const slotKey = input.slotKey?.trim() || null;
    const finishedAt = input.finishedAt ?? null;
    const errorClass = input.errorClass ?? null;
    const agentId = input.agentId ?? null;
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
    this.inTransaction(db, () => {
      db.prepare(
        `INSERT INTO schedule_runs
         (id, schedule_id, bot_id, schedule_name, kind, trigger_source, status, delivered, detail, output_preview, duration_ms, started_at, slot_key, finished_at, error_class, agent_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
        slotKey,
        finishedAt,
        errorClass,
        agentId,
      );
      this.pruneScheduleRunsUnlocked(db, record.scheduleId);
    });
    return record;
  }

  tryClaimScheduleSlot(input: ClaimScheduleSlotInput): boolean {
    if (this.closed) return false;
    const db = this.open();
    const slotKey = input.slotKey?.trim() || null;
    try {
      return this.inTransaction(db, () => {
        db.prepare(
          `INSERT INTO schedule_runs
           (id, schedule_id, bot_id, schedule_name, kind, trigger_source, status, delivered, detail, output_preview, duration_ms, started_at, slot_key, agent_id)
           VALUES (?, ?, ?, ?, ?, ?, 'running', 0, '', '', 0, ?, ?, ?)`,
        ).run(
          input.id,
          input.scheduleId,
          input.botId,
          input.scheduleName.trim().slice(0, 140),
          input.kind,
          input.triggerSource,
          input.startedAt,
          slotKey,
          input.agentId ?? null,
        );
        return true;
      });
    } catch (error) {
      if (isUniqueConstraintError(error)) {
        return false;
      }
      throw error;
    }
  }

  finishScheduleRun(id: string, update: FinishScheduleRunUpdate): void {
    if (this.closed) return;
    const db = this.open();
    const finishedAt = update.finishedAt ?? new Date().toISOString();
    const detail = (update.detail ?? "").trim().slice(0, 500);
    const outputPreview = (update.outputPreview ?? "").trim().slice(0, 1_000);
    const durationMs = Math.max(0, Math.round(update.durationMs));
    this.inTransaction(db, () => {
      const existing = db
        .prepare("SELECT schedule_id FROM schedule_runs WHERE id = ?")
        .get(id) as { schedule_id: string } | undefined;
      if (!existing) return;

      if (update.agentId !== undefined) {
        db.prepare(
          `UPDATE schedule_runs
           SET status = ?, delivered = ?, detail = ?, output_preview = ?, duration_ms = ?, error_class = ?, agent_id = ?, finished_at = ?
           WHERE id = ?`,
        ).run(
          update.status,
          update.delivered ? 1 : 0,
          detail,
          outputPreview,
          durationMs,
          update.errorClass ?? null,
          update.agentId,
          finishedAt,
          id,
        );
      } else {
        db.prepare(
          `UPDATE schedule_runs
           SET status = ?, delivered = ?, detail = ?, output_preview = ?, duration_ms = ?, error_class = ?, finished_at = ?
           WHERE id = ?`,
        ).run(
          update.status,
          update.delivered ? 1 : 0,
          detail,
          outputPreview,
          durationMs,
          update.errorClass ?? null,
          finishedAt,
          id,
        );
      }
      this.pruneScheduleRunsUnlocked(db, existing.schedule_id);
    });
  }

  reapCrashedScheduleRuns(nowIso: string = new Date().toISOString()): ReapedScheduleRun[] {
    if (this.closed) return [];
    const db = this.open();
    return this.inTransaction(db, () => {
      const rows = db
        .prepare(
          `SELECT id, schedule_id, bot_id, schedule_name, started_at
           FROM schedule_runs
           WHERE status = 'running'
           ORDER BY started_at ASC, rowid ASC`,
        )
        .all() as Array<{
        id: string;
        schedule_id: string;
        bot_id: string;
        schedule_name: string;
        started_at: string;
      }>;
      if (rows.length > 0) {
        db.prepare(
          `UPDATE schedule_runs
           SET status = 'error',
               detail = '进程重启中断，原运行已被收割',
               error_class = COALESCE(error_class, 'INTERRUPTED'),
               finished_at = COALESCE(finished_at, ?)
           WHERE status = 'running'`,
        ).run(nowIso);
      }
      return rows.map((row) => ({
        id: row.id,
        scheduleId: row.schedule_id,
        botId: row.bot_id,
        scheduleName: row.schedule_name,
        startedAt: row.started_at,
        finishedAt: nowIso,
      }));
    });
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
    let rows: ScheduleRunRow[];
    if (options?.scheduleId) {
      rows = db
        .prepare(
          `SELECT * FROM schedule_runs WHERE schedule_id = ? AND status != 'running' ORDER BY started_at DESC, rowid DESC LIMIT ?`,
        )
        .all(options.scheduleId, limit) as unknown as ScheduleRunRow[];
    } else if (options?.botId) {
      rows = db
        .prepare(
          `SELECT * FROM schedule_runs WHERE bot_id = ? AND status != 'running' ORDER BY started_at DESC, rowid DESC LIMIT ?`,
        )
        .all(options.botId, limit) as unknown as ScheduleRunRow[];
    } else {
      rows = db
        .prepare(`SELECT * FROM schedule_runs WHERE status != 'running' ORDER BY started_at DESC, rowid DESC LIMIT ?`)
        .all(limit) as unknown as ScheduleRunRow[];
    }
    return rows.map(mapScheduleRunRow);
  }

  getScheduleRun(id: string): ScheduleRunDetailRecord | null {
    if (this.closed) return null;
    const db = this.open();
    const row = db
      .prepare("SELECT * FROM schedule_runs WHERE id = ?")
      .get(id) as ScheduleRunRow | undefined;
    return row ? mapScheduleRunDetailRow(row) : null;
  }

  listScheduleRunDetails(options?: { scheduleId?: string; botId?: string; limit?: number }): ScheduleRunDetailRecord[] {
    if (this.closed) return [];
    const db = this.open();
    const limit = Math.max(1, Math.min(100, options?.limit ?? 30));
    let rows: ScheduleRunRow[];
    if (options?.scheduleId) {
      rows = db
        .prepare(`SELECT * FROM schedule_runs WHERE schedule_id = ? ORDER BY started_at DESC, rowid DESC LIMIT ?`)
        .all(options.scheduleId, limit) as unknown as ScheduleRunRow[];
    } else if (options?.botId) {
      rows = db
        .prepare(`SELECT * FROM schedule_runs WHERE bot_id = ? ORDER BY started_at DESC, rowid DESC LIMIT ?`)
        .all(options.botId, limit) as unknown as ScheduleRunRow[];
    } else {
      rows = db
        .prepare(`SELECT * FROM schedule_runs ORDER BY started_at DESC, rowid DESC LIMIT ?`)
        .all(limit) as unknown as ScheduleRunRow[];
    }
    return rows.map(mapScheduleRunDetailRow);
  }

  recordA2aLog(entry: A2aLogEntry): void {
    if (this.closed) return;
    const db = this.open();
    this.inTransaction(db, () => {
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
    });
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

  // ── Schedules (row-level UPSERT) ─────────────────────────────────────────

  listSchedulesRaw(): string[] {
    if (this.closed) return [];
    const db = this.open();
    const rows = db
      .prepare(`SELECT payload_json FROM schedules ORDER BY rowid ASC`)
      .all() as Array<{ payload_json: string }>;
    return rows.map((row) => row.payload_json);
  }

  upsertScheduleRaw(row: RawEntityRow): void {
    if (this.closed) return;
    const db = this.open();
    this.inTransaction(db, () => {
      db.prepare(
        `INSERT INTO schedules (id, connection_id, payload_json, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           connection_id = excluded.connection_id,
           payload_json = excluded.payload_json,
           updated_at = excluded.updated_at`,
      ).run(row.id, row.connectionId, row.json, row.updatedAt);
      db.prepare(`INSERT OR REPLACE INTO runtime_meta (key, value) VALUES ('schedules_migrated', '1')`).run();
    });
  }

  deleteScheduleRaw(id: string): boolean {
    if (this.closed) return false;
    const db = this.open();
    return this.inTransaction(db, () => {
      const res = db.prepare("DELETE FROM schedules WHERE id = ?").run(id);
      db.prepare(`INSERT OR REPLACE INTO runtime_meta (key, value) VALUES ('schedules_migrated', '1')`).run();
      return Number(res.changes) > 0;
    });
  }

  deleteSchedulesForConnection(connectionId: string): number {
    if (this.closed) return 0;
    const db = this.open();
    return this.inTransaction(db, () => {
      const res = db.prepare("DELETE FROM schedules WHERE connection_id = ?").run(connectionId);
      db.prepare(`INSERT OR REPLACE INTO runtime_meta (key, value) VALUES ('schedules_migrated', '1')`).run();
      return Number(res.changes);
    });
  }

  // ── Webhooks (row-level UPSERT) ──────────────────────────────────────────

  listWebhooksRaw(): string[] {
    if (this.closed) return [];
    const db = this.open();
    const rows = db
      .prepare(`SELECT payload_json FROM webhooks ORDER BY rowid ASC`)
      .all() as Array<{ payload_json: string }>;
    return rows.map((row) => row.payload_json);
  }

  upsertWebhookRaw(row: RawEntityRow): void {
    if (this.closed) return;
    const db = this.open();
    this.inTransaction(db, () => {
      db.prepare(
        `INSERT INTO webhooks (id, connection_id, payload_json, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           connection_id = excluded.connection_id,
           payload_json = excluded.payload_json,
           updated_at = excluded.updated_at`,
      ).run(row.id, row.connectionId, row.json, row.updatedAt);
      db.prepare(`INSERT OR REPLACE INTO runtime_meta (key, value) VALUES ('webhooks_migrated', '1')`).run();
    });
  }

  deleteWebhookRaw(id: string): boolean {
    if (this.closed) return false;
    const db = this.open();
    return this.inTransaction(db, () => {
      const res = db.prepare("DELETE FROM webhooks WHERE id = ?").run(id);
      db.prepare(`INSERT OR REPLACE INTO runtime_meta (key, value) VALUES ('webhooks_migrated', '1')`).run();
      return Number(res.changes) > 0;
    });
  }

  deleteWebhooksForConnection(connectionId: string): number {
    if (this.closed) return 0;
    const db = this.open();
    return this.inTransaction(db, () => {
      const res = db.prepare("DELETE FROM webhooks WHERE connection_id = ?").run(connectionId);
      db.prepare(`INSERT OR REPLACE INTO runtime_meta (key, value) VALUES ('webhooks_migrated', '1')`).run();
      return Number(res.changes);
    });
  }

  // ── Unified Outbound Queue (Outbox + Retry + DLQ) ──────────────────────────

  enqueueOutbound(input: EnqueueOutboundInput): { record: OutboundRecord; existing: boolean } {
    const now = input.now ?? Date.now();
    const id = input.id ?? `out_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const maxAttempts = Math.max(1, Math.round(input.maxAttempts ?? 5));
    const nextAttemptAt = input.nextAttemptAt ?? now;
    const sourceName = (input.sourceName ?? "").trim().slice(0, 140);
    const payloadJson = JSON.stringify(input.payload);
    const synthetic: OutboundRecord = {
      id,
      dedupeKey: input.dedupeKey,
      source: input.source,
      sourceId: input.sourceId ?? null,
      sourceName,
      botId: input.botId,
      channel: input.channel,
      chatId: input.chatId,
      payload: input.payload,
      status: "pending",
      errorClass: null,
      errorCode: null,
      lastError: null,
      attempts: 0,
      maxAttempts,
      nextAttemptAt,
      expiresAt: input.expiresAt,
      providerMsgId: null,
      replayAudit: [],
      createdAt: now,
      updatedAt: now,
    };
    if (this.closed) {
      return { record: synthetic, existing: false };
    }
    const db = this.open();
    return this.inTransaction(db, () => {
      const existingRow = db
        .prepare("SELECT * FROM outbound_queue WHERE dedupe_key = ?")
        .get(input.dedupeKey) as OutboundRow | undefined;
      if (existingRow) {
        return { record: mapOutboundRow(existingRow), existing: true };
      }
      db.prepare(
        `INSERT INTO outbound_queue
         (id, dedupe_key, source, source_id, source_name, bot_id, channel, chat_id, payload_json,
          status, error_class, error_code, last_error, attempts, max_attempts, next_attempt_at,
          expires_at, provider_msg_id, replay_audit_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, NULL, NULL, 0, ?, ?, ?, NULL, NULL, ?, ?)`,
      ).run(
        id,
        input.dedupeKey,
        input.source,
        input.sourceId ?? null,
        sourceName,
        input.botId,
        input.channel,
        input.chatId,
        payloadJson,
        maxAttempts,
        nextAttemptAt,
        input.expiresAt,
        now,
        now,
      );
      return { record: synthetic, existing: false };
    });
  }

  getOutbound(id: string): OutboundRecord | null {
    if (this.closed) return null;
    const db = this.open();
    const row = db
      .prepare("SELECT * FROM outbound_queue WHERE id = ?")
      .get(id) as OutboundRow | undefined;
    return row ? mapOutboundRow(row) : null;
  }

  getOutboundByDedupeKey(dedupeKey: string): OutboundRecord | null {
    if (this.closed) return null;
    const db = this.open();
    const row = db
      .prepare("SELECT * FROM outbound_queue WHERE dedupe_key = ?")
      .get(dedupeKey) as OutboundRow | undefined;
    return row ? mapOutboundRow(row) : null;
  }

  listOutbound(options?: ListOutboundOptions): OutboundRecord[] {
    if (this.closed) return [];
    const db = this.open();
    const where: string[] = [];
    const params: Array<string | number> = [];

    if (options?.botId) {
      where.push("bot_id = ?");
      params.push(options.botId);
    }
    if (options?.source) {
      where.push("source = ?");
      params.push(options.source);
    }
    if (options?.status) {
      const statuses = Array.isArray(options.status) ? options.status : [options.status];
      if (statuses.length > 0) {
        where.push(`status IN (${statuses.map(() => "?").join(", ")})`);
        params.push(...statuses);
      }
    }

    const limit = Math.max(1, Math.min(500, options?.limit ?? 50));
    params.push(limit);
    const clause = where.length ? `WHERE ${where.join(" AND ")}` : "";
    const rows = db
      .prepare(`SELECT * FROM outbound_queue ${clause} ORDER BY updated_at DESC, rowid DESC LIMIT ?`)
      .all(...params) as unknown as OutboundRow[];
    return rows.map(mapOutboundRow);
  }

  claimDueOutbound(now: number, options?: ClaimDueOutboundOptions): OutboundRecord[] {
    if (this.closed) return [];
    const db = this.open();
    const limit = Math.max(1, Math.min(200, options?.limit ?? 20));
    const leaseMs = Math.max(1_000, options?.leaseMs ?? DEFAULT_CLAIM_LEASE_MS);
    const leaseUntil = now + leaseMs;
    return this.inTransaction(db, () => {
      const rows = (
        options?.botId
          ? db
              .prepare(
                `SELECT * FROM outbound_queue
                 WHERE status IN ('pending', 'retry') AND next_attempt_at <= ? AND bot_id = ?
                 ORDER BY next_attempt_at ASC, created_at ASC
                 LIMIT ?`,
              )
              .all(now, options.botId, limit)
          : db
              .prepare(
                `SELECT * FROM outbound_queue
                 WHERE status IN ('pending', 'retry') AND next_attempt_at <= ?
                 ORDER BY next_attempt_at ASC, created_at ASC
                 LIMIT ?`,
              )
              .all(now, limit)
      ) as unknown as OutboundRow[];

      if (rows.length > 0) {
        const bump = db.prepare(
          `UPDATE outbound_queue SET next_attempt_at = ?, updated_at = ? WHERE id = ?`,
        );
        for (const row of rows) {
          bump.run(leaseUntil, now, row.id);
        }
      }
      return rows.map((row) => ({
        ...mapOutboundRow(row),
        nextAttemptAt: leaseUntil,
        updatedAt: now,
      }));
    });
  }

  wakeOutboundForBot(botId: string, now = Date.now()): number {
    if (this.closed) return 0;
    const db = this.open();
    const res = db
      .prepare(
        `UPDATE outbound_queue
         SET next_attempt_at = ?, updated_at = ?
         WHERE bot_id = ? AND status IN ('pending', 'retry') AND next_attempt_at > ?`,
      )
      .run(now, now, botId, now);
    return Number(res.changes);
  }

  markOutboundDelivered(
    id: string,
    providerMsgId?: string | null,
    opts?: { attempts?: number; now?: number },
  ): OutboundRecord | null {
    if (this.closed) return null;
    const db = this.open();
    const now = opts?.now ?? Date.now();
    return this.inTransaction(db, () => {
      const existing = db
        .prepare("SELECT * FROM outbound_queue WHERE id = ?")
        .get(id) as OutboundRow | undefined;
      if (!existing) return null;
      const nextAttempts = opts?.attempts ?? Number(existing.attempts) + 1;
      db.prepare(
        `UPDATE outbound_queue
         SET status = 'delivered',
             provider_msg_id = ?,
             error_class = NULL,
             error_code = NULL,
             last_error = NULL,
             attempts = ?,
             updated_at = ?
         WHERE id = ?`,
      ).run(providerMsgId ?? null, nextAttempts, now, id);
      const updated = db
        .prepare("SELECT * FROM outbound_queue WHERE id = ?")
        .get(id) as OutboundRow | undefined;
      return updated ? mapOutboundRow(updated) : null;
    });
  }

  markOutboundRetry(id: string, update: MarkOutboundRetryInput): OutboundRecord | null {
    if (this.closed) return null;
    const db = this.open();
    const now = update.now ?? Date.now();
    return this.inTransaction(db, () => {
      const existing = db
        .prepare("SELECT * FROM outbound_queue WHERE id = ?")
        .get(id) as OutboundRow | undefined;
      if (!existing) return null;
      const nextAttempts = update.attempts ?? Number(existing.attempts) + 1;
      db.prepare(
        `UPDATE outbound_queue
         SET status = 'retry',
             error_class = ?,
             error_code = ?,
             last_error = ?,
             attempts = ?,
             next_attempt_at = ?,
             updated_at = ?
         WHERE id = ?`,
      ).run(
        update.errorClass,
        update.errorCode ?? null,
        update.lastError.trim().slice(0, 1_000),
        nextAttempts,
        update.nextAttemptAt,
        now,
        id,
      );
      const updated = db
        .prepare("SELECT * FROM outbound_queue WHERE id = ?")
        .get(id) as OutboundRow | undefined;
      return updated ? mapOutboundRow(updated) : null;
    });
  }

  markOutboundUncertain(id: string, update: MarkOutboundUncertainInput): OutboundRecord | null {
    if (this.closed) return null;
    const db = this.open();
    const now = update.now ?? Date.now();
    return this.inTransaction(db, () => {
      const existing = db
        .prepare("SELECT * FROM outbound_queue WHERE id = ?")
        .get(id) as OutboundRow | undefined;
      if (!existing) return null;
      const nextAttempts = update.attempts ?? Number(existing.attempts) + 1;
      db.prepare(
        `UPDATE outbound_queue
         SET status = 'uncertain',
             error_class = ?,
             error_code = ?,
             last_error = ?,
             provider_msg_id = COALESCE(?, provider_msg_id),
             attempts = ?,
             updated_at = ?
         WHERE id = ?`,
      ).run(
        update.errorClass ?? "AMBIGUOUS",
        update.errorCode ?? null,
        update.lastError.trim().slice(0, 1_000),
        update.providerMsgId ?? null,
        nextAttempts,
        now,
        id,
      );
      const updated = db
        .prepare("SELECT * FROM outbound_queue WHERE id = ?")
        .get(id) as OutboundRow | undefined;
      return updated ? mapOutboundRow(updated) : null;
    });
  }

  markOutboundDeadLetter(id: string, update: MarkOutboundDeadLetterInput): OutboundRecord | null {
    if (this.closed) return null;
    const db = this.open();
    const now = update.now ?? Date.now();
    return this.inTransaction(db, () => {
      const existing = db
        .prepare("SELECT * FROM outbound_queue WHERE id = ?")
        .get(id) as OutboundRow | undefined;
      if (!existing) return null;
      const nextAttempts = update.attempts ?? Number(existing.attempts) + 1;
      db.prepare(
        `UPDATE outbound_queue
         SET status = 'dead_letter',
             error_class = ?,
             error_code = ?,
             last_error = ?,
             attempts = ?,
             updated_at = ?
         WHERE id = ?`,
      ).run(
        update.errorClass ?? "PERMANENT",
        update.errorCode ?? null,
        update.lastError.trim().slice(0, 1_000),
        nextAttempts,
        now,
        id,
      );
      const updated = db
        .prepare("SELECT * FROM outbound_queue WHERE id = ?")
        .get(id) as OutboundRow | undefined;
      return updated ? mapOutboundRow(updated) : null;
    });
  }

  markOutboundReplayed(
    id: string,
    audit: OutboundReplayAuditEntry,
    opts?: { status?: "replayed" | "forwarded"; providerMsgId?: string | null; now?: number },
  ): OutboundRecord | null {
    if (this.closed) return null;
    const db = this.open();
    const now = opts?.now ?? audit.at ?? Date.now();
    const nextStatus = opts?.status ?? (audit.action === "forward" ? "forwarded" : "replayed");
    return this.inTransaction(db, () => {
      const existing = db
        .prepare("SELECT * FROM outbound_queue WHERE id = ?")
        .get(id) as OutboundRow | undefined;
      if (!existing) return null;
      const history = parseReplayAudit(existing.replay_audit_json);
      history.push(audit);
      db.prepare(
        `UPDATE outbound_queue
         SET status = ?,
             provider_msg_id = COALESCE(?, provider_msg_id),
             replay_audit_json = ?,
             updated_at = ?
         WHERE id = ?`,
      ).run(nextStatus, opts?.providerMsgId ?? audit.providerMsgId ?? null, JSON.stringify(history), now, id);
      const updated = db
        .prepare("SELECT * FROM outbound_queue WHERE id = ?")
        .get(id) as OutboundRow | undefined;
      return updated ? mapOutboundRow(updated) : null;
    });
  }

  discardOutbound(id: string, reason?: string, now = Date.now()): OutboundRecord | null {
    if (this.closed) return null;
    const db = this.open();
    return this.inTransaction(db, () => {
      const existing = db
        .prepare("SELECT * FROM outbound_queue WHERE id = ?")
        .get(id) as OutboundRow | undefined;
      if (!existing) return null;
      if (
        existing.status === "delivered" ||
        existing.status === "replayed" ||
        existing.status === "forwarded" ||
        existing.status === "discarded"
      ) {
        return null;
      }
      const history = parseReplayAudit(existing.replay_audit_json);
      history.push({ action: "discard", at: now, ...(reason ? { detail: reason } : {}) });
      db.prepare(
        `UPDATE outbound_queue
         SET status = 'discarded',
             replay_audit_json = ?,
             updated_at = ?
         WHERE id = ?`,
      ).run(JSON.stringify(history), now, id);
      const updated = db
        .prepare("SELECT * FROM outbound_queue WHERE id = ?")
        .get(id) as OutboundRow | undefined;
      return updated ? mapOutboundRow(updated) : null;
    });
  }

  countUnresolvedOutbound(
    botId: string,
    chatId: string,
    statuses: OutboundStatus[] = ["dead_letter", "uncertain"],
  ): number {
    if (this.closed || !botId || !chatId || statuses.length === 0) return 0;
    const db = this.open();
    const placeholders = statuses.map(() => "?").join(", ");
    const row = db
      .prepare(
        `SELECT COUNT(*) AS cnt
         FROM outbound_queue
         WHERE bot_id = ? AND chat_id = ? AND status IN (${placeholders})`,
      )
      .get(botId, chatId, ...statuses) as { cnt: number } | undefined;
    return Number(row?.cnt ?? 0);
  }

  pruneOutbound(options?: PruneOutboundOptions): number {
    if (this.closed) return 0;
    const db = this.open();
    const now = options?.now ?? Date.now();
    const deliveredCutoff = now - Math.max(0, options?.deliveredOlderThanMs ?? 7 * DAY_MS);
    const dlqCutoff = now - Math.max(0, options?.deadLetterOlderThanMs ?? 30 * DAY_MS);
    return this.inTransaction(db, () => {
      const r1 = db
        .prepare(
          `DELETE FROM outbound_queue
           WHERE status IN ('delivered', 'replayed', 'forwarded', 'discarded') AND updated_at < ?`,
        )
        .run(deliveredCutoff);
      const r2 = db
        .prepare(
          `DELETE FROM outbound_queue
           WHERE status IN ('dead_letter', 'uncertain') AND updated_at < ?`,
        )
        .run(dlqCutoff);
      return Number(r1.changes) + Number(r2.changes);
    });
  }

  // ── Alert Incidents ────────────────────────────────────────────────────────

  upsertAlertIncident(
    input: UpsertAlertIncidentInput,
  ): { incident: AlertIncidentRecord; isNew: boolean; reopened: boolean } {
    const now = input.now ?? Date.now();
    const title = input.title.trim().slice(0, 200);
    const detail = input.detail.trim().slice(0, 2_000);
    const playbookHint = (input.playbookHint ?? "").trim().slice(0, 1_000);
    const synthetic: AlertIncidentRecord = {
      id: `alt_${randomUUID().replace(/-/g, "").slice(0, 16)}`,
      dedupeKey: input.dedupeKey,
      severity: input.severity,
      category: input.category,
      botId: input.botId ?? null,
      chatId: input.chatId ?? null,
      title,
      detail,
      playbookHint,
      deadLetterId: input.deadLetterId ?? null,
      state: "open",
      occurrences: 1,
      lastNotifiedAt: null,
      pendingNotify: false,
      notifiedVia: "",
      createdAt: now,
      updatedAt: now,
      resolvedAt: null,
    };
    if (this.closed) {
      return { incident: synthetic, isNew: false, reopened: false };
    }
    const db = this.open();
    return this.inTransaction(db, () => {
      const existing = db
        .prepare("SELECT * FROM alert_incidents WHERE dedupe_key = ?")
        .get(input.dedupeKey) as AlertIncidentRow | undefined;
      if (!existing) {
        db.prepare(
          `INSERT INTO alert_incidents
           (id, dedupe_key, severity, category, bot_id, chat_id, title, detail, playbook_hint,
            dead_letter_id, state, occurrences, last_notified_at, pending_notify, notified_via,
            created_at, updated_at, resolved_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', 1, NULL, 0, '', ?, ?, NULL)`,
        ).run(
          synthetic.id,
          synthetic.dedupeKey,
          synthetic.severity,
          synthetic.category,
          synthetic.botId,
          synthetic.chatId,
          synthetic.title,
          synthetic.detail,
          synthetic.playbookHint,
          synthetic.deadLetterId,
          now,
          now,
        );
        return { incident: synthetic, isNew: true, reopened: false };
      }

      const reopened = existing.state === "resolved";
      const nextState: AlertState = reopened ? "open" : (existing.state as AlertState);
      db.prepare(
        `UPDATE alert_incidents
         SET severity = ?,
             category = ?,
             bot_id = COALESCE(?, bot_id),
             chat_id = COALESCE(?, chat_id),
             title = ?,
             detail = ?,
             playbook_hint = ?,
             dead_letter_id = COALESCE(?, dead_letter_id),
             state = ?,
             occurrences = occurrences + 1,
             last_notified_at = ?,
             notified_via = ?,
             pending_notify = ?,
             updated_at = ?,
             resolved_at = ?
         WHERE id = ?`,
      ).run(
        input.severity,
        input.category,
        input.botId ?? null,
        input.chatId ?? null,
        title,
        detail,
        playbookHint,
        input.deadLetterId ?? null,
        nextState,
        reopened ? null : existing.last_notified_at,
        reopened ? "" : existing.notified_via,
        reopened ? 0 : existing.pending_notify,
        now,
        reopened ? null : existing.resolved_at,
        existing.id,
      );
      const updated = db
        .prepare("SELECT * FROM alert_incidents WHERE id = ?")
        .get(existing.id) as unknown as AlertIncidentRow;
      return { incident: mapAlertRow(updated), isNew: false, reopened };
    });
  }

  getAlertIncident(idOrDedupeKey: string): AlertIncidentRecord | null {
    if (this.closed) return null;
    const db = this.open();
    const row = db
      .prepare("SELECT * FROM alert_incidents WHERE id = ? OR dedupe_key = ? LIMIT 1")
      .get(idOrDedupeKey, idOrDedupeKey) as AlertIncidentRow | undefined;
    return row ? mapAlertRow(row) : null;
  }

  getAlertIncidentByDedupeKey(dedupeKey: string): AlertIncidentRecord | null {
    if (this.closed) return null;
    const db = this.open();
    const row = db
      .prepare("SELECT * FROM alert_incidents WHERE dedupe_key = ?")
      .get(dedupeKey) as AlertIncidentRow | undefined;
    return row ? mapAlertRow(row) : null;
  }

  listAlertIncidents(options?: ListAlertIncidentsOptions): AlertIncidentRecord[] {
    if (this.closed) return [];
    const db = this.open();
    const where: string[] = [];
    const params: Array<string | number> = [];

    if (options?.state) {
      const states = Array.isArray(options.state) ? options.state : [options.state];
      if (states.length > 0) {
        where.push(`state IN (${states.map(() => "?").join(", ")})`);
        params.push(...states);
      }
    }
    if (options?.botId) {
      where.push("bot_id = ?");
      params.push(options.botId);
    }
    if (options?.category) {
      where.push("category = ?");
      params.push(options.category);
    }

    const limit = Math.max(1, Math.min(500, options?.limit ?? 50));
    params.push(limit);
    const clause = where.length ? `WHERE ${where.join(" AND ")}` : "";
    const rows = db
      .prepare(`SELECT * FROM alert_incidents ${clause} ORDER BY updated_at DESC, rowid DESC LIMIT ?`)
      .all(...params) as unknown as AlertIncidentRow[];
    return rows.map(mapAlertRow);
  }

  markAlertNotified(id: string, update: MarkAlertNotifiedInput): AlertIncidentRecord | null {
    if (this.closed) return null;
    const db = this.open();
    const now = update.now ?? Date.now();
    return this.inTransaction(db, () => {
      const existing = db
        .prepare("SELECT * FROM alert_incidents WHERE id = ?")
        .get(id) as AlertIncidentRow | undefined;
      if (!existing) return null;

      const pendingNotify = update.pendingNotify ? 1 : 0;
      const nextNotifiedAt =
        update.notifiedAt !== undefined
          ? update.notifiedAt
          : update.pendingNotify
            ? existing.last_notified_at
            : now;
      const nextNotifiedVia =
        update.notifiedVia !== undefined ? update.notifiedVia : existing.notified_via;

      db.prepare(
        `UPDATE alert_incidents
         SET last_notified_at = ?,
             pending_notify = ?,
             notified_via = ?,
             updated_at = ?
         WHERE id = ?`,
      ).run(nextNotifiedAt, pendingNotify, nextNotifiedVia, now, id);
      const updated = db
        .prepare("SELECT * FROM alert_incidents WHERE id = ?")
        .get(id) as unknown as AlertIncidentRow;
      return mapAlertRow(updated);
    });
  }

  ackAlertIncident(idOrDedupeKey: string, now = Date.now()): AlertIncidentRecord | null {
    if (this.closed) return null;
    const db = this.open();
    return this.inTransaction(db, () => {
      const existing = db
        .prepare("SELECT * FROM alert_incidents WHERE id = ? OR dedupe_key = ? LIMIT 1")
        .get(idOrDedupeKey, idOrDedupeKey) as AlertIncidentRow | undefined;
      if (!existing) return null;
      if (existing.state !== "resolved") {
        db.prepare(
          `UPDATE alert_incidents
           SET state = 'acked', pending_notify = 0, updated_at = ?
           WHERE id = ?`,
        ).run(now, existing.id);
      }
      const updated = db
        .prepare("SELECT * FROM alert_incidents WHERE id = ?")
        .get(existing.id) as unknown as AlertIncidentRow;
      return mapAlertRow(updated);
    });
  }

  resolveAlertIncident(idOrDedupeKey: string, now = Date.now()): AlertResolveResult | null {
    if (this.closed) return null;
    const db = this.open();
    return this.inTransaction(db, () => {
      const existing = db
        .prepare("SELECT * FROM alert_incidents WHERE id = ? OR dedupe_key = ? LIMIT 1")
        .get(idOrDedupeKey, idOrDedupeKey) as AlertIncidentRow | undefined;
      if (!existing) return null;
      const previousState = existing.state as AlertState;
      const wasNotified = existing.last_notified_at !== null;
      if (previousState !== "resolved") {
        db.prepare(
          `UPDATE alert_incidents
           SET state = 'resolved',
               pending_notify = 0,
               resolved_at = ?,
               updated_at = ?
           WHERE id = ?`,
        ).run(now, now, existing.id);
      }
      const updated = db
        .prepare("SELECT * FROM alert_incidents WHERE id = ?")
        .get(existing.id) as unknown as AlertIncidentRow;
      return { incident: mapAlertRow(updated), previousState, wasNotified };
    });
  }

  resolveAlertsByPrefix(prefix: string, now = Date.now()): AlertResolveResult[] {
    if (this.closed || !prefix) return [];
    const db = this.open();
    const pattern = `${escapeSqlLike(prefix)}%`;
    return this.inTransaction(db, () => {
      const rows = db
        .prepare(
          `SELECT * FROM alert_incidents
           WHERE dedupe_key LIKE ? ESCAPE '\\' AND state != 'resolved'
           ORDER BY updated_at DESC`,
        )
        .all(pattern) as unknown as AlertIncidentRow[];
      if (rows.length === 0) return [];
      const updateStmt = db.prepare(
        `UPDATE alert_incidents
         SET state = 'resolved', pending_notify = 0, resolved_at = ?, updated_at = ?
         WHERE id = ?`,
      );
      const results: AlertResolveResult[] = [];
      for (const row of rows) {
        updateStmt.run(now, now, row.id);
        results.push({
          incident: {
            ...mapAlertRow(row),
            state: "resolved",
            pendingNotify: false,
            resolvedAt: now,
            updatedAt: now,
          },
          previousState: row.state as AlertState,
          wasNotified: row.last_notified_at !== null,
        });
      }
      return results;
    });
  }

  resolveAlertByDeadLetterId(
    deadLetterId: string,
    now = Date.now(),
  ): Array<{ incident: AlertIncidentRecord; previousState: AlertState; wasNotified: boolean }> {
    if (this.closed || !deadLetterId) return [];
    const db = this.open();
    return this.inTransaction(db, () => {
      const rows = db
        .prepare(
          `SELECT * FROM alert_incidents
           WHERE dead_letter_id = ? AND state != 'resolved'
           ORDER BY updated_at DESC`,
        )
        .all(deadLetterId) as unknown as AlertIncidentRow[];
      if (rows.length === 0) return [];
      const updateStmt = db.prepare(
        `UPDATE alert_incidents
         SET state = 'resolved', pending_notify = 0, resolved_at = ?, updated_at = ?
         WHERE id = ?`,
      );
      const results: Array<{ incident: AlertIncidentRecord; previousState: AlertState; wasNotified: boolean }> = [];
      for (const row of rows) {
        updateStmt.run(now, now, row.id);
        results.push({
          incident: {
            ...mapAlertRow(row),
            state: "resolved",
            pendingNotify: false,
            resolvedAt: now,
            updatedAt: now,
          },
          previousState: row.state as AlertState,
          wasNotified: row.last_notified_at !== null,
        });
      }
      return results;
    });
  }

  listPendingNotifyAlerts(limit = 50): AlertIncidentRecord[] {
    if (this.closed) return [];
    const db = this.open();
    const safeLimit = Math.max(1, Math.min(200, limit));
    const rows = db
      .prepare(
        `SELECT * FROM alert_incidents
         WHERE pending_notify = 1 AND state = 'open'
         ORDER BY created_at ASC, rowid ASC
         LIMIT ?`,
      )
      .all(safeLimit) as unknown as AlertIncidentRow[];
    return rows.map(mapAlertRow);
  }

  // ── Interaction Tokens (Card callbacks + Studio sessions) ──────────────────

  putInteractionToken(input: PutInteractionTokenInput): InteractionTokenRecord {
    const createdAt = input.createdAt ?? Date.now();
    const consumed = Boolean(input.consumed);
    const record: InteractionTokenRecord = {
      tokenId: input.tokenId,
      kind: input.kind,
      groupId: input.groupId ?? null,
      botId: input.botId,
      messageId: input.messageId ?? null,
      specJson: input.specJson,
      consumed,
      expiresAt: input.expiresAt,
      createdAt,
    };
    if (this.closed) return record;
    const db = this.open();
    db.prepare(
      `INSERT INTO interaction_tokens
       (token_id, kind, group_id, bot_id, message_id, spec_json, consumed, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(token_id) DO UPDATE SET
         kind = excluded.kind,
         group_id = excluded.group_id,
         bot_id = excluded.bot_id,
         message_id = COALESCE(excluded.message_id, interaction_tokens.message_id),
         spec_json = excluded.spec_json,
         consumed = excluded.consumed,
         expires_at = excluded.expires_at`,
    ).run(
      record.tokenId,
      record.kind,
      record.groupId,
      record.botId,
      record.messageId,
      record.specJson,
      record.consumed ? 1 : 0,
      record.expiresAt,
      record.createdAt,
    );
    return record;
  }

  getInteractionToken(
    tokenId: string,
    opts?: { includeExpired?: boolean; now?: number },
  ): InteractionTokenRecord | null {
    if (this.closed) return null;
    const db = this.open();
    const row = db
      .prepare("SELECT * FROM interaction_tokens WHERE token_id = ?")
      .get(tokenId) as InteractionTokenRow | undefined;
    if (!row) return null;
    const now = opts?.now ?? Date.now();
    if (!opts?.includeExpired && Number(row.expires_at) <= now) {
      return null;
    }
    return mapInteractionTokenRow(row);
  }

  /** Atomically consumes all unconsumed, unexpired tokens in a mutually exclusive group.
   * Returns the number of tokens marked consumed (>0 on first claim, 0 if already consumed or expired). */
  consumeInteractionGroup(groupId: string, now = Date.now()): number {
    if (this.closed || !groupId) return 0;
    const db = this.open();
    return this.inTransaction(db, () => {
      const already = db
        .prepare("SELECT COUNT(*) AS cnt FROM interaction_tokens WHERE group_id = ? AND consumed = 1")
        .get(groupId) as { cnt: number };
      if (Number(already.cnt) > 0) {
        return 0;
      }
      const res = db
        .prepare(
          `UPDATE interaction_tokens
           SET consumed = 1
           WHERE group_id = ? AND consumed = 0 AND expires_at > ?`,
        )
        .run(groupId, now);
      return Number(res.changes);
    });
  }

  /** Atomically consumes a single ungrouped interaction token. Returns true on first claim. */
  consumeInteractionToken(tokenId: string, now = Date.now()): boolean {
    if (this.closed || !tokenId) return false;
    const db = this.open();
    const res = db
      .prepare(
        `UPDATE interaction_tokens
         SET consumed = 1
         WHERE token_id = ? AND consumed = 0 AND expires_at > ?`,
      )
      .run(tokenId, now);
    return Number(res.changes) > 0;
  }

  attachInteractionGroupMessageId(groupId: string, messageId: string): number {
    if (this.closed || !groupId) return 0;
    const db = this.open();
    const res = db
      .prepare("UPDATE interaction_tokens SET message_id = ? WHERE group_id = ?")
      .run(messageId, groupId);
    return Number(res.changes);
  }

  listInteractionTokensByKind(
    kind: string,
    options?: ListInteractionTokensOptions,
  ): InteractionTokenRecord[] {
    if (this.closed) return [];
    const db = this.open();
    const where: string[] = ["kind = ?"];
    const params: Array<string | number> = [kind];
    const now = options?.now ?? Date.now();

    if (options?.botId) {
      where.push("bot_id = ?");
      params.push(options.botId);
    }
    if (!options?.includeConsumed) {
      where.push("consumed = 0");
    }
    if (!options?.includeExpired) {
      where.push("expires_at > ?");
      params.push(now);
    }
    const limit = Math.max(1, Math.min(1_000, options?.limit ?? 200));
    params.push(limit);

    const rows = db
      .prepare(
        `SELECT * FROM interaction_tokens
         WHERE ${where.join(" AND ")}
         ORDER BY created_at DESC, rowid DESC
         LIMIT ?`,
      )
      .all(...params) as unknown as InteractionTokenRow[];
    return rows.map(mapInteractionTokenRow);
  }

  deleteInteractionToken(tokenId: string): boolean {
    if (this.closed) return false;
    const db = this.open();
    const res = db.prepare("DELETE FROM interaction_tokens WHERE token_id = ?").run(tokenId);
    return Number(res.changes) > 0;
  }

  pruneExpiredInteractionTokens(now = Date.now()): number {
    if (this.closed) return 0;
    const db = this.open();
    const res = db.prepare("DELETE FROM interaction_tokens WHERE expires_at <= ?").run(now);
    return Number(res.changes);
  }

  // ── Turn Relay State (Unified Session Anti-Echo & Dedupe) ──────────────────

  upsertTurnRelay(input: {
    agentId: string;
    turnId: string;
    origin: string;
    clientMessageId?: string | null;
    lastSeq?: number;
    status?: string;
    now?: number;
  }): TurnRelayRecord {
    const now = input.now ?? Date.now();
    const record: TurnRelayRecord = {
      agentId: input.agentId,
      turnId: input.turnId,
      origin: input.origin,
      clientMessageId: input.clientMessageId ?? null,
      lastSeq: input.lastSeq ?? 0,
      status: input.status ?? "active",
      updatedAt: now,
    };
    if (this.closed) return record;
    const db = this.open();
    db.prepare(
      `INSERT INTO turn_relay (agent_id, turn_id, origin, client_message_id, last_seq, status, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(agent_id, turn_id) DO UPDATE SET
         origin = excluded.origin,
         client_message_id = COALESCE(excluded.client_message_id, turn_relay.client_message_id),
         last_seq = MAX(turn_relay.last_seq, excluded.last_seq),
         status = excluded.status,
         updated_at = excluded.updated_at`,
    ).run(
      record.agentId,
      record.turnId,
      record.origin,
      record.clientMessageId,
      record.lastSeq,
      record.status,
      record.updatedAt,
    );
    return this.getTurnRelay(record.agentId, record.turnId) ?? record;
  }

  getTurnRelay(agentId: string, turnId: string): TurnRelayRecord | null {
    if (this.closed || !agentId || !turnId) return null;
    const db = this.open();
    const row = db
      .prepare("SELECT * FROM turn_relay WHERE agent_id = ? AND turn_id = ?")
      .get(agentId, turnId) as TurnRelayRow | undefined;
    return row ? mapTurnRelayRow(row) : null;
  }

  findTurnRelayByClientMessageId(agentId: string, clientMessageId: string): TurnRelayRecord | null {
    if (this.closed || !agentId || !clientMessageId) return null;
    const db = this.open();
    const row = db
      .prepare("SELECT * FROM turn_relay WHERE agent_id = ? AND client_message_id = ? ORDER BY updated_at DESC LIMIT 1")
      .get(agentId, clientMessageId) as TurnRelayRow | undefined;
    return row ? mapTurnRelayRow(row) : null;
  }

  markTurnRelayDelivered(agentId: string, turnId: string, lastSeq = 0, now = Date.now()): boolean {
    if (this.closed || !agentId || !turnId) return false;
    const db = this.open();
    const res = db
      .prepare(
        `UPDATE turn_relay
         SET status = 'delivered', last_seq = MAX(last_seq, ?), updated_at = ?
         WHERE agent_id = ? AND turn_id = ? AND status != 'delivered'`,
      )
      .run(lastSeq, now, agentId, turnId);
    return Number(res.changes) > 0;
  }

  // ── Global HITL Pending Permissions (Cross-Channel / UI Atomic Claim) ──────

  upsertPendingPermission(input: {
    agentId: string;
    requestId: string;
    code: string;
    botId: string;
    chatId: string;
    conversationKey: string;
    operationLabel: string;
    riskLevel?: "low" | "medium" | "high";
    createdAt?: number;
    expiresAt: number;
  }): PendingPermissionRecord {
    const now = input.createdAt ?? Date.now();
    const record: PendingPermissionRecord = {
      id: randomUUID(),
      agentId: input.agentId,
      requestId: input.requestId,
      code: input.code.trim().toUpperCase(),
      botId: input.botId,
      chatId: input.chatId,
      conversationKey: input.conversationKey,
      operationLabel: input.operationLabel.slice(0, 200),
      riskLevel: input.riskLevel ?? "medium",
      status: "pending",
      resolvedBy: null,
      createdAt: now,
      expiresAt: input.expiresAt,
      updatedAt: now,
    };
    if (this.closed) return record;
    const db = this.open();
    return this.inTransaction(db, () => {
      db.prepare("UPDATE pending_permissions SET status = 'expired', updated_at = ? WHERE status = 'pending' AND expires_at <= ?").run(
        now,
        now,
      );
      db.prepare(
        `INSERT INTO pending_permissions
         (id, agent_id, request_id, code, bot_id, chat_id, conversation_key, operation_label, risk_level, status, resolved_by, created_at, expires_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, ?, ?, ?)
         ON CONFLICT(agent_id, request_id) DO UPDATE SET
           code = excluded.code,
           bot_id = excluded.bot_id,
           chat_id = excluded.chat_id,
           conversation_key = excluded.conversation_key,
           operation_label = excluded.operation_label,
           risk_level = excluded.risk_level,
           expires_at = excluded.expires_at,
           updated_at = excluded.updated_at`,
      ).run(
        record.id,
        record.agentId,
        record.requestId,
        record.code,
        record.botId,
        record.chatId,
        record.conversationKey,
        record.operationLabel,
        record.riskLevel,
        record.createdAt,
        record.expiresAt,
        record.updatedAt,
      );
      const saved = db
        .prepare("SELECT * FROM pending_permissions WHERE agent_id = ? AND request_id = ?")
        .get(record.agentId, record.requestId) as unknown as PendingPermissionRow;
      return mapPendingPermissionRow(saved);
    });
  }

  getPendingPermissionByCode(code: string, botId?: string): PendingPermissionRecord | null {
    if (this.closed || !code.trim()) return null;
    const db = this.open();
    const normalized = code.trim().toUpperCase();
    const row = (
      botId
        ? db
            .prepare(
              `SELECT * FROM pending_permissions
               WHERE code = ? AND bot_id = ? AND status = 'pending'
               ORDER BY created_at DESC LIMIT 1`,
            )
            .get(normalized, botId)
        : db
            .prepare(
              `SELECT * FROM pending_permissions
               WHERE code = ? AND status = 'pending'
               ORDER BY created_at DESC LIMIT 1`,
            )
            .get(normalized)
    ) as PendingPermissionRow | undefined;
    return row ? mapPendingPermissionRow(row) : null;
  }

  getPendingPermissionByRequest(agentId: string, requestId: string): PendingPermissionRecord | null {
    if (this.closed || !agentId || !requestId) return null;
    const db = this.open();
    const row = db
      .prepare("SELECT * FROM pending_permissions WHERE agent_id = ? AND request_id = ?")
      .get(agentId, requestId) as PendingPermissionRow | undefined;
    return row ? mapPendingPermissionRow(row) : null;
  }

  /** Phase 1 of two-phase HITL resolution: atomically claim `pending -> resolving` before calling daemon RPC.
   * Also reclaims zombie `resolving` rows older than 30s (e.g. crashed mid-RPC) so approvals never deadlock permanently. */
  beginResolvePendingPermission(
    agentId: string,
    requestId: string,
    resolvedBy: string,
    now = Date.now(),
  ): { claimed: boolean; record: PendingPermissionRecord | null } {
    if (this.closed || !agentId || !requestId) return { claimed: false, record: null };
    const db = this.open();
    const staleResolvingBefore = now - 30_000;
    return this.inTransaction(db, () => {
      const res = db
        .prepare(
          `UPDATE pending_permissions
           SET status = 'resolving', resolved_by = ?, updated_at = ?
           WHERE agent_id = ? AND request_id = ?
             AND (status = 'pending' OR (status = 'resolving' AND updated_at <= ?))`,
        )
        .run(resolvedBy.slice(0, 128), now, agentId, requestId, staleResolvingBefore);
      const row = db
        .prepare("SELECT * FROM pending_permissions WHERE agent_id = ? AND request_id = ?")
        .get(agentId, requestId) as PendingPermissionRow | undefined;
      return {
        claimed: Number(res.changes) > 0,
        record: row ? mapPendingPermissionRow(row) : null,
      };
    });
  }

  /** Phase 2 commit: finalize `pending | resolving -> resolved | expired`. */
  commitPendingPermissionResolution(
    agentId: string,
    requestId: string,
    resolvedBy: string,
    options?: { status?: "resolved" | "expired"; now?: number },
  ): { claimed: boolean; record: PendingPermissionRecord | null } {
    if (this.closed || !agentId || !requestId) return { claimed: false, record: null };
    const db = this.open();
    const now = options?.now ?? Date.now();
    const targetStatus = options?.status ?? "resolved";
    return this.inTransaction(db, () => {
      const res = db
        .prepare(
          `UPDATE pending_permissions
           SET status = ?, resolved_by = ?, updated_at = ?
           WHERE agent_id = ? AND request_id = ? AND status IN ('pending', 'resolving')`,
        )
        .run(targetStatus, resolvedBy.slice(0, 128), now, agentId, requestId);
      const row = db
        .prepare("SELECT * FROM pending_permissions WHERE agent_id = ? AND request_id = ?")
        .get(agentId, requestId) as PendingPermissionRow | undefined;
      return {
        claimed: Number(res.changes) > 0,
        record: row ? mapPendingPermissionRow(row) : null,
      };
    });
  }

  /** Phase 2 rollback: revert `resolving -> pending` when daemon RPC fails so another retry can succeed. */
  rollbackPendingPermissionResolution(agentId: string, requestId: string, now = Date.now()): boolean {
    if (this.closed || !agentId || !requestId) return false;
    const db = this.open();
    const res = db
      .prepare(
        `UPDATE pending_permissions
         SET status = 'pending', resolved_by = NULL, updated_at = ?
         WHERE agent_id = ? AND request_id = ? AND status = 'resolving'`,
      )
      .run(now, agentId, requestId);
    return Number(res.changes) > 0;
  }

  /** Atomically transition a pending permission to `resolved` (or `expired`); only the first claimant gets `claimed: true`. */
  resolvePendingPermissionAtomically(
    agentId: string,
    requestId: string,
    resolvedBy: string,
    options?: { status?: "resolved" | "expired"; now?: number },
  ): { claimed: boolean; record: PendingPermissionRecord | null } {
    return this.commitPendingPermissionResolution(agentId, requestId, resolvedBy, options);
  }

  // ── Managed Worker Runs (TriggerBus State + CAS Epoch Lock) ────────────────

  upsertManagedRun(input: {
    agentId: string;
    workspaceId?: string | null;
    botId: string;
    taskRef?: string | null;
    serverId?: string | null;
    expectsCodeChange?: boolean;
    status?: ManagedRunRecord["status"];
    progressFp?: string | null;
    errorFp?: string | null;
    now?: number;
  }): ManagedRunRecord {
    const now = input.now ?? Date.now();
    const record: ManagedRunRecord = {
      agentId: input.agentId,
      workspaceId: input.workspaceId ?? null,
      botId: input.botId,
      taskRef: input.taskRef ?? null,
      serverId: input.serverId ?? null,
      expectsCodeChange: input.expectsCodeChange !== false,
      turnEpoch: 0,
      progressFp: input.progressFp ?? null,
      errorFp: input.errorFp ?? null,
      nudgeCount: 0,
      stallCount: 0,
      lastNudgeAt: null,
      lastActivityAt: now,
      status: input.status ?? "running",
      updatedAt: now,
    };
    if (this.closed) return record;
    const db = this.open();
    db.prepare(
      `INSERT INTO managed_runs
       (agent_id, workspace_id, bot_id, task_ref, server_id, expects_code_change, turn_epoch, progress_fp, error_fp, nudge_count, stall_count, last_nudge_at, last_activity_at, status, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, 0, 0, NULL, ?, ?, ?)
       ON CONFLICT(agent_id) DO UPDATE SET
         workspace_id = COALESCE(excluded.workspace_id, managed_runs.workspace_id),
         bot_id = excluded.bot_id,
         task_ref = COALESCE(excluded.task_ref, managed_runs.task_ref),
         server_id = COALESCE(excluded.server_id, managed_runs.server_id),
         expects_code_change = excluded.expects_code_change,
         progress_fp = COALESCE(excluded.progress_fp, managed_runs.progress_fp),
         error_fp = COALESCE(excluded.error_fp, managed_runs.error_fp),
         last_activity_at = excluded.last_activity_at,
         status = excluded.status,
         updated_at = excluded.updated_at`,
    ).run(
      record.agentId,
      record.workspaceId,
      record.botId,
      record.taskRef,
      record.serverId,
      record.expectsCodeChange ? 1 : 0,
      record.progressFp,
      record.errorFp,
      record.lastActivityAt,
      record.status,
      record.updatedAt,
    );
    return this.getManagedRun(record.agentId) ?? record;
  }

  getManagedRun(agentId: string): ManagedRunRecord | null {
    if (this.closed || !agentId) return null;
    const db = this.open();
    const row = db.prepare("SELECT * FROM managed_runs WHERE agent_id = ?").get(agentId) as ManagedRunRow | undefined;
    return row ? mapManagedRunRow(row) : null;
  }

  listActiveManagedRuns(botId?: string): ManagedRunRecord[] {
    if (this.closed) return [];
    const db = this.open();
    const rows = (
      botId
        ? db
            .prepare(
              `SELECT * FROM managed_runs
               WHERE bot_id = ? AND status IN ('running', 'idle', 'blocked')
               ORDER BY updated_at DESC`,
            )
            .all(botId)
        : db
            .prepare(
              `SELECT * FROM managed_runs
               WHERE status IN ('running', 'idle', 'blocked')
               ORDER BY updated_at DESC`,
            )
            .all()
    ) as unknown as ManagedRunRow[];
    return rows.map(mapManagedRunRow);
  }

  /** Reclaim zombie `'evaluating'` leases older than `staleBeforeMs` back to `'running'` (preserving `last_activity_at`). */
  reclaimStaleEvaluatingRuns(staleBeforeMs: number, now = Date.now()): ManagedRunRecord[] {
    if (this.closed) return [];
    const db = this.open();
    return this.inTransaction(db, () => {
      const staleRows = db
        .prepare(
          `SELECT * FROM managed_runs
           WHERE status = 'evaluating' AND updated_at <= ?
           ORDER BY updated_at ASC`,
        )
        .all(staleBeforeMs) as unknown as ManagedRunRow[];
      if (staleRows.length === 0) return [];
      db.prepare(
        `UPDATE managed_runs
         SET status = 'running', updated_at = ?
         WHERE status = 'evaluating' AND updated_at <= ?`,
      ).run(now, staleBeforeMs);
      return staleRows.map((row) => ({ ...mapManagedRunRow(row), status: "running" as const, updatedAt: now }));
    });
  }

  /** Atomic CAS claim on `turn_epoch`: returns true iff `nextEpoch > current turn_epoch`.
   * Optionally transitions `status` atomically (e.g. `"evaluating"`) to prevent concurrent scanner races. */
  claimTurnEpoch(
    agentId: string,
    nextEpoch: number,
    now = Date.now(),
    options?: { setStatus?: ManagedRunRecord["status"] },
  ): boolean {
    if (this.closed || !agentId || !Number.isFinite(nextEpoch)) return false;
    const db = this.open();
    const epochInt = Math.floor(nextEpoch);
    if (options?.setStatus) {
      const res = db
        .prepare(
          `UPDATE managed_runs
           SET turn_epoch = ?, status = ?, updated_at = ?
           WHERE agent_id = ? AND turn_epoch < ?`,
        )
        .run(epochInt, options.setStatus, now, agentId, epochInt);
      return Number(res.changes) > 0;
    }
    const res = db
      .prepare(
        `UPDATE managed_runs
         SET turn_epoch = ?, updated_at = ?
         WHERE agent_id = ? AND turn_epoch < ?`,
      )
      .run(epochInt, now, agentId, epochInt);
    return Number(res.changes) > 0;
  }

  updateManagedRunState(
    agentId: string,
    patch: Partial<{
      workspaceId: string | null;
      progressFp: string | null;
      errorFp: string | null;
      nudgeCount: number;
      stallCount: number;
      lastNudgeAt: number | null;
      lastActivityAt: number;
      status: ManagedRunRecord["status"];
      now: number;
    }>,
  ): ManagedRunRecord | null {
    if (this.closed || !agentId) return null;
    const db = this.open();
    const current = this.getManagedRun(agentId);
    if (!current) return null;
    const now = patch.now ?? Date.now();
    db.prepare(
      `UPDATE managed_runs
       SET workspace_id = ?,
           progress_fp = ?,
           error_fp = ?,
           nudge_count = ?,
           stall_count = ?,
           last_nudge_at = ?,
           last_activity_at = ?,
           status = ?,
           updated_at = ?
       WHERE agent_id = ?`,
    ).run(
      patch.workspaceId !== undefined ? patch.workspaceId : current.workspaceId,
      patch.progressFp !== undefined ? patch.progressFp : current.progressFp,
      patch.errorFp !== undefined ? patch.errorFp : current.errorFp,
      patch.nudgeCount !== undefined ? patch.nudgeCount : current.nudgeCount,
      patch.stallCount !== undefined ? patch.stallCount : current.stallCount,
      patch.lastNudgeAt !== undefined ? patch.lastNudgeAt : current.lastNudgeAt,
      patch.lastActivityAt !== undefined ? patch.lastActivityAt : current.lastActivityAt,
      patch.status !== undefined ? patch.status : current.status,
      now,
      agentId,
    );
    return this.getManagedRun(agentId);
  }

  // ── Append-Only Trigger Events Audit & Dedupe Log ──────────────────────────

  recordTriggerEvent(input: {
    id?: string;
    source: string;
    dedupeKey: string;
    severity: string;
    payload: unknown;
    handledAction?: string;
    now?: number;
  }): { inserted: boolean; record: TriggerEventRecord } {
    const now = input.now ?? Date.now();
    const id = input.id ?? randomUUID();
    const payloadJson = JSON.stringify(input.payload ?? {});
    const handledAction = input.handledAction ?? "received";
    const fallback: TriggerEventRecord = {
      id,
      source: input.source,
      dedupeKey: input.dedupeKey,
      severity: input.severity,
      payloadJson,
      handledAction,
      createdAt: now,
    };
    if (this.closed) return { inserted: true, record: fallback };
    const db = this.open();
    return this.inTransaction(db, () => {
      const existing = db
        .prepare("SELECT * FROM trigger_events WHERE dedupe_key = ?")
        .get(input.dedupeKey) as TriggerEventRow | undefined;
      if (existing) {
        return { inserted: false, record: mapTriggerEventRow(existing) };
      }
      try {
        db.prepare(
          `INSERT INTO trigger_events (id, source, dedupe_key, severity, payload_json, handled_action, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        ).run(id, input.source, input.dedupeKey, input.severity, payloadJson, handledAction, now);
        return { inserted: true, record: fallback };
      } catch (err) {
        if (isUniqueConstraintError(err)) {
          const raced = db
            .prepare("SELECT * FROM trigger_events WHERE dedupe_key = ?")
            .get(input.dedupeKey) as TriggerEventRow | undefined;
          if (raced) return { inserted: false, record: mapTriggerEventRow(raced) };
        }
        throw err;
      }
    });
  }

  updateTriggerEventAction(dedupeKey: string, handledAction: string): boolean {
    if (this.closed || !dedupeKey) return false;
    const db = this.open();
    const res = db
      .prepare("UPDATE trigger_events SET handled_action = ? WHERE dedupe_key = ?")
      .run(handledAction.slice(0, 128), dedupeKey);
    return Number(res.changes) > 0;
  }

  listTriggerEvents(limit = 50): TriggerEventRecord[] {
    if (this.closed) return [];
    const db = this.open();
    const safeLimit = Math.max(1, Math.min(500, limit));
    const rows = db
      .prepare("SELECT * FROM trigger_events ORDER BY created_at DESC, rowid DESC LIMIT ?")
      .all(safeLimit) as unknown as TriggerEventRow[];
    return rows.map(mapTriggerEventRow);
  }

  // ── Lifecycle ──────────────────────────────────────────────────────────────

  clearBot(botId: string): void {
    if (this.closed) return;
    const db = this.open();
    const now = Date.now();
    this.inTransaction(db, () => {
      db.prepare("DELETE FROM activity_events WHERE bot_id = ?").run(botId);
      db.prepare("DELETE FROM schedule_runs WHERE bot_id = ?").run(botId);
      db.prepare("DELETE FROM interaction_tokens WHERE bot_id = ?").run(botId);
      db.prepare("DELETE FROM pending_permissions WHERE bot_id = ?").run(botId);
      db.prepare("DELETE FROM managed_runs WHERE bot_id = ?").run(botId);
      db.prepare(
        `UPDATE outbound_queue
         SET status = 'discarded',
             last_error = '所属机器人已断开删除',
             updated_at = ?
         WHERE bot_id = ?
           AND status IN ('pending', 'retry', 'sending', 'dead_letter', 'uncertain')`,
      ).run(now, botId);
      db.prepare(
        `UPDATE alert_incidents
         SET state = 'resolved',
             pending_notify = 0,
             resolved_at = ?,
             updated_at = ?
         WHERE bot_id = ?
           AND state != 'resolved'`,
      ).run(now, now, botId);
    });
  }

  checkpointAndClose(): void {
    if (this.db) {
      try {
        this.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      } catch {
        // Ignore checkpoint error if DB is read-only or busy during shutdown
      }
    }
    this.close();
  }

  close(): void {
    this.closed = true;
    if (this.db) {
      this.db.close();
      this.db = null;
    }
  }
}
