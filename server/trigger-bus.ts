/**
 * Single-point `TriggerBus` orchestrating managed workers and external triggers:
 *   - Consumes Paseo lifecycle hooks (`agent.turn.after`, `agent.permission.before`,
 *     `agent.close.after`, `agent.archive.after`), 3-minute `croner` stall scans,
 *     and external `TriggerEnvelope` webhooks/CLI/ops-radar calls.
 *   - Strictly scoped to agents carrying `paseo.managed-by=paseo-bot` (and NOT
 *     `paseo.wake.owner=native-subscribe`). Refreshes real `agent.labels` / `pendingPermissions`
 *     with 60s cache + timeout guard whenever `PluginHookAgent` omits `labels`.
 *   - Enforces turnId idempotency (`trigger_events`) + SQLite `managed_runs.turn_epoch`
 *     atomic CAS with `evaluating` lease to eliminate concurrent scanner / replay races.
 *   - Enforces P0-5 archive safety on `VERIFIED_DONE` / Evaluator pass (never passes `force: true`;
 *     hard-skips dirty/unmerged workspaces and surfaces dirty counts to the owner).
 *   - Supports waking the default butler master agent on external `ops-radar` P0 or
 *     `payload.delegateLaunch === true` triggers.
 */
import { Cron } from "croner";
import { LRUCache } from "lru-cache";
import {
  NATIVE_SUBSCRIBE_WAKE_OWNER,
  PASEO_BOT_OWNER_VALUE,
  PASEO_EXPECTS_CODE_CHANGE_LABEL,
  PASEO_MANAGED_BY_LABEL,
  PASEO_ORCHESTRATOR_BOT_LABEL,
  PASEO_PARENT_BOT_LABEL,
  PASEO_TASK_REF_LABEL,
  PASEO_WAKE_OWNER_LABEL,
  resolveOrchestrationPolicy,
  triggerEnvelopeSchema,
  type OrchestrationPolicy,
  type TriggerEnvelope,
  type TriggerEnvelopeInput,
} from "../shared/orchestration-policy.ts";
import { probeGitDelta, type GitDeltaReport } from "./git-gate.ts";
import { taggedMessageIdentity } from "./host-adapters.ts";
import type { PaseoApi } from "./paseo-types.ts";
import type { ManagedRunRecord, RuntimeDb } from "./runtime-db.ts";
import type { DispatchPort, EventIngress, OwnerDeliveryRouter, TriggerIngressResult, VerificationGate } from "./spi.ts";
import {
  classifyManagedTurn,
  extractWorkerSignalTag,
  formatCompactTriageBrief,
  type ManagedTurnFacts,
  type Tier0Decision,
} from "./tier0-classifier.ts";

const AGENT_LABELS_CACHE_TTL_MS = 60_000;
const AGENT_LABELS_NEGATIVE_TTL_MS = 5_000;
const AGENT_REFRESH_TIMEOUT_MS = 5_000;
const EVALUATING_LEASE_TIMEOUT_MS = 5 * 60_000;

export const PASEO_TASK_TITLE_LABEL = "paseo.task-title";
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function sanitizeTaskTitle(raw?: string | null): string | null {
  if (typeof raw !== "string") return null;
  const cleaned = raw.replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 120);
  return cleaned.length > 0 ? cleaned : null;
}

function shortTaskRef(ref?: string | null): string | null {
  const clean = ref?.trim();
  if (!clean) return null;
  return UUID_RE.test(clean) ? clean.slice(0, 8) : clean;
}

function formatTaskDisplayLabel(
  taskTitle: string | null | undefined,
  taskRef: string | null | undefined,
  agentId: string,
  fallbackPrefix = "",
): string {
  const cleanTitle = sanitizeTaskTitle(taskTitle);
  if (cleanTitle) return cleanTitle;
  const cleanRef = taskRef?.trim();
  if (cleanRef) return cleanRef;
  return `${fallbackPrefix}${agentId.slice(0, 8)}`;
}

function buildTriageWakeBrief(
  facts: ManagedTurnFacts,
  decision: Tier0Decision,
  taskTitle: string | null,
  maxChars = 1_400,
): string {
  const base = formatCompactTriageBrief(facts, decision, maxChars);
  if (!taskTitle) return base;
  const refHint = shortTaskRef(facts.taskRef);
  const titleLine = `- 任务: ${taskTitle}${refHint ? ` (${refHint})` : ""}`;
  const lines = base.split("\n");
  if (lines.length >= 2) {
    lines.splice(1, 0, titleLine);
  } else {
    lines.unshift(titleLine);
  }
  const combined = lines.join("\n");
  return combined.length <= maxChars ? combined : `${combined.slice(0, maxChars - 12)}\n…(已截断)`;
}

function formatArchiveWarning(warning: { code?: string; message?: string }): string {
  const msg = warning.message?.replace(/\s+/g, " ").trim();
  const code = warning.code?.trim();
  if (msg && code) return `${msg} [${code}]`;
  if (msg) return msg;
  if (code === "project-notes.open-decisions") return "存在未决议设计决策 [project-notes.open-decisions]";
  if (code === "project_notes_dirty_git_workspace") return "Git 工作区存在未提交或未推送改动 [project_notes_dirty_git_workspace]";
  if (code === "project-notes.active-tasks-remain") return "共享 Space 仍有未完成任务 [project-notes.active-tasks-remain]";
  return code || "存在未保存状态";
}

export interface HookAgentLike {
  id: string;
  workspaceId: string | null;
  cwd: string;
  title?: string | null;
  metadata?: Record<string, unknown>;
  labels?: Record<string, string>;
}

export interface HookTurnOutcomeLike {
  kind: "completed" | "failed" | "canceled";
  error?: { message?: string; code?: string };
  reason?: string;
}

export interface CoalescedP1Item {
  dedupeKey: string;
  agentId: string;
  taskRef: string | null;
  title: string;
  summary: string;
  at: number;
}

export interface TriggerBusDeps {
  db: RuntimeDb;
  resolvePolicy: (botId: string) => OrchestrationPolicy;
  deliveryRouter: OwnerDeliveryRouter;
  dispatchPort: DispatchPort;
  verificationGate?: VerificationGate | null;
  resolveClient: (serverId?: string | null) => Promise<PaseoApi>;
  wakeButler: (input: { botId: string; brief: string; dedupeKey: string; agentId?: string }) => Promise<void>;
  /** Resolve default personal_admin / unifiedOwnerSession butler botId when external triggers omit `botId`. */
  resolveDefaultButlerBotId?: () => string | null;
  probeGit?: (cwd: string) => Promise<GitDeltaReport>;
  scanCronExpr?: string;
  now?: () => number;
  log?: (level: "info" | "warn" | "error", message: string) => void;
}

interface RefreshedAgentFacts {
  labels: Record<string, string>;
  metadata: Record<string, string>;
  pendingPermissionsCount: number;
  workspaceId: string | null;
}

function readStringMap(raw?: Record<string, unknown> | null): Record<string, string> {
  if (!raw || typeof raw !== "object") return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === "string") out[k] = v;
    else if (typeof v === "number" || typeof v === "boolean") out[k] = String(v);
  }
  return out;
}

async function withTimeoutOrNull<T>(promise: Promise<T>, ms: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      promise,
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), ms);
        timer.unref?.();
      }),
    ]);
  } catch {
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Extract canonical orchestrator bot id (prefers `paseo.orchestrator-bot-id`, falls back to legacy `paseo.parent-bot-id`). */
export function resolveOrchestratorBotIdFromLabels(map: Readonly<Record<string, string>>): string {
  return (map[PASEO_ORCHESTRATOR_BOT_LABEL] || map[PASEO_PARENT_BOT_LABEL] || "").trim();
}

/** Hard scope boundary: only handle agents explicitly owned by paseo-bot and not delegated to native-subscribe. */
export function isManagedByPaseoBot(
  labelsOrMeta?: Record<string, unknown> | null,
  existingRun?: ManagedRunRecord | null,
): boolean {
  const map = readStringMap(labelsOrMeta);
  if (map[PASEO_WAKE_OWNER_LABEL] === NATIVE_SUBSCRIBE_WAKE_OWNER) return false;
  if (map[PASEO_MANAGED_BY_LABEL] === PASEO_BOT_OWNER_VALUE) return true;
  return Boolean(existingRun);
}

function extractTurnDetailsFromTimeline(
  entries: readonly unknown[],
  turnId?: string | null,
): { lastMessage: string; lastExecExitCode: number | null } {
  const texts: string[] = [];
  let lastExecExitCode: number | null = null;

  for (const rawEntry of entries) {
    const entry = rawEntry as {
      turnId?: string | null;
      item?: {
        type?: string;
        text?: string;
        turnId?: string | null;
        status?: string;
        exitCode?: unknown;
        error?: unknown;
        output?: unknown;
        result?: unknown;
        detail?: unknown;
      };
    };
    const entryTurnId = entry.turnId ?? entry.item?.turnId ?? null;
    if (turnId && entryTurnId && entryTurnId !== turnId) continue;
    const item = entry.item;
    if (!item) continue;

    if (item.type === "assistant_message" && typeof item.text === "string" && item.text.trim()) {
      texts.push(item.text.trim());
    } else if (item.type === "tool_call") {
      const detailObj =
        item.detail && typeof item.detail === "object" ? (item.detail as Record<string, unknown>) : null;
      const detailType = typeof detailObj?.type === "string" ? detailObj.type : null;
      const isReadOnlyDetail =
        detailType === "read" || detailType === "search" || detailType === "fetch";
      const resultObj =
        item.result && typeof item.result === "object" ? (item.result as Record<string, unknown>) : null;
      const outputObj =
        item.output && typeof item.output === "object" ? (item.output as Record<string, unknown>) : null;
      const candidateExit = detailObj?.exitCode ?? item.exitCode ?? resultObj?.exitCode ?? outputObj?.exitCode;
      if (typeof candidateExit === "number" && Number.isFinite(candidateExit)) {
        // Explicit shell/command exit code updates the latest execution verdict (0 clears prior failure after rerun).
        lastExecExitCode = candidateExit;
      } else if (!isReadOnlyDetail && (item.status === "error" || item.status === "failed" || Boolean(item.error))) {
        lastExecExitCode = 1;
      } else if (
        !isReadOnlyDetail &&
        (item.status === "completed" || item.status === "ok" || item.status === "success")
      ) {
        // Read-only or non-shell tools MUST NOT wash away a prior non-zero shell exit code.
        if (lastExecExitCode === null) lastExecExitCode = 0;
      }
    }
  }
  return {
    lastMessage: texts.join("\n\n").trim(),
    lastExecExitCode,
  };
}

export class TriggerBus implements EventIngress {
  private readonly deps: TriggerBusDeps;
  private readonly now: () => number;
  private readonly probeGit: (cwd: string) => Promise<GitDeltaReport>;
  private readonly p1Buffers = new Map<string, { items: CoalescedP1Item[]; timer: ReturnType<typeof setTimeout> | null }>();
  private readonly p1SentTimestamps = new Map<string, number[]>();
  private readonly agentFactsCache = new LRUCache<string, RefreshedAgentFacts>({
    max: 256,
    ttl: AGENT_LABELS_CACHE_TTL_MS,
  });
  private readonly inFlightRefreshes = new Map<string, Promise<RefreshedAgentFacts>>();
  private scanJob: Cron | null = null;
  private stopped = false;

  constructor(deps: TriggerBusDeps) {
    this.deps = deps;
    this.now = deps.now ?? Date.now;
    this.probeGit = deps.probeGit ?? ((cwd) => probeGitDelta(cwd));
  }

  start(): void {
    this.stopped = false;
    if (this.scanJob) return;
    const expr = this.deps.scanCronExpr ?? "*/3 * * * *";
    this.scanJob = new Cron(expr, { protect: true }, () => {
      if (this.stopped) return;
      void this.scanStalledManagedRuns().catch((err) => {
        this.deps.log?.("warn", `[trigger-bus] 静默巡检异常：${err instanceof Error ? err.message : String(err)}`);
      });
    });
  }

  stop(): void {
    this.stopped = true;
    if (this.scanJob) {
      this.scanJob.stop();
      this.scanJob = null;
    }
    for (const bucket of this.p1Buffers.values()) {
      if (bucket.timer) clearTimeout(bucket.timer);
    }
    this.p1Buffers.clear();
  }

  /** Fetch real `agent.labels`, `agent.metadata`, and `agent.pendingPermissions` via `refresh()`
   * with singleflight deduplication, 5s timeout guard, and differentiated caching:
   *   - Positive managed hit -> 60s TTL
   *   - Confirmed non-managed hit (`ag !== null`) -> 5s short negative TTL
   *   - Timeout / RPC failure (`ag === null`) -> NEVER cached! */
  private async refreshAgentFacts(
    agent: HookAgentLike,
    paseo?: PaseoApi,
    options?: { forceFresh?: boolean; serverId?: string | null },
  ): Promise<RefreshedAgentFacts> {
    const inlineMeta = readStringMap(agent.metadata);
    const inlineLabels = readStringMap(agent.labels);
    const mergeInline = (base: RefreshedAgentFacts): RefreshedAgentFacts => ({
      labels: { ...base.labels, ...inlineLabels },
      metadata: { ...base.metadata, ...inlineMeta },
      pendingPermissionsCount: base.pendingPermissionsCount,
      workspaceId: agent.workspaceId ?? base.workspaceId,
    });

    const cached = !options?.forceFresh ? this.agentFactsCache.get(agent.id) : undefined;
    if (cached) {
      return mergeInline(cached);
    }

    const existingFlight = !options?.forceFresh ? this.inFlightRefreshes.get(agent.id) : undefined;
    if (existingFlight) {
      return mergeInline(await existingFlight);
    }

    let flight!: Promise<RefreshedAgentFacts>;
    flight = Promise.resolve()
      .then(async (): Promise<RefreshedAgentFacts> => {
        const api = paseo ?? (await this.deps.resolveClient(options?.serverId).catch(() => null));
        const ref = api?.agents?.ref?.(agent.id);
        if (!ref || typeof ref.refresh !== "function") {
          return {
            labels: inlineLabels,
            metadata: inlineMeta,
            pendingPermissionsCount: 0,
            workspaceId: agent.workspaceId,
          };
        }

        const snap = await withTimeoutOrNull(
          Promise.resolve().then(() => ref.refresh()),
          AGENT_REFRESH_TIMEOUT_MS,
        );
        const ag = (snap as { agent?: Record<string, unknown> } | null)?.agent ?? null;
        if (!ag) {
          // Timeout or transient error: NEVER write negative cache so subsequent events can retry immediately.
          return {
            labels: inlineLabels,
            metadata: inlineMeta,
            pendingPermissionsCount: 0,
            workspaceId: agent.workspaceId,
          };
        }

        const remoteLabels = readStringMap((ag.labels as Record<string, unknown> | undefined) ?? null);
        const remoteMeta = readStringMap((ag.metadata as Record<string, unknown> | undefined) ?? null);
        const perms = Array.isArray(ag.pendingPermissions) ? ag.pendingPermissions.length : 0;
        const workspaceId = typeof ag.workspaceId === "string" ? ag.workspaceId : agent.workspaceId;

        const remoteFacts: RefreshedAgentFacts = {
          labels: remoteLabels,
          metadata: remoteMeta,
          pendingPermissionsCount: perms,
          workspaceId,
        };
        const isManagedHit = isManagedByPaseoBot({ ...remoteMeta, ...remoteLabels });
        this.agentFactsCache.set(agent.id, remoteFacts, {
          ttl: isManagedHit ? AGENT_LABELS_CACHE_TTL_MS : AGENT_LABELS_NEGATIVE_TTL_MS,
        });
        return remoteFacts;
      })
      .finally(() => {
        if (this.inFlightRefreshes.get(agent.id) === flight) {
          this.inFlightRefreshes.delete(agent.id);
        }
      });

    this.inFlightRefreshes.set(agent.id, flight);
    return mergeInline(await flight);
  }

  /** External & internal standardized TriggerEnvelope ingress (backed by `trigger_events` unique dedupe). */
  async ingest(rawInput: TriggerEnvelopeInput): Promise<TriggerIngressResult> {
    const envelope: TriggerEnvelope = triggerEnvelopeSchema.parse(rawInput);
    const now = this.now();
    const recorded = this.deps.db.recordTriggerEvent({
      id: envelope.id,
      source: envelope.source,
      dedupeKey: envelope.dedupeKey,
      severity: envelope.severity,
      payload: envelope,
      handledAction: "received",
      now,
    });
    if (!recorded.inserted) {
      return {
        accepted: true,
        deduplicated: true,
        eventId: recorded.record.id,
        action: recorded.record.handledAction,
        wokenButler: recorded.record.handledAction === "woken_butler",
      };
    }

    const shouldWakeButler =
      envelope.payload?.delegateLaunch === true ||
      (envelope.source === "ops-radar" && envelope.severity === "P0");

    if (shouldWakeButler) {
      const targetBotId = envelope.botId || this.deps.resolveDefaultButlerBotId?.() || null;
      if (targetBotId) {
        const briefLines = [
          `[外部触发任务 · ${envelope.source} · ${envelope.severity}]`,
          `- 标题: ${envelope.title}`,
          ...(envelope.taskRef ? [`- 任务引用: ${envelope.taskRef}`] : []),
          ...(envelope.workspaceId ? [`- 工作区: ${envelope.workspaceId}`] : []),
          ...(envelope.url ? [`- 链接: ${envelope.url}`] : []),
          ...(envelope.summary ? [`- 摘要: ${envelope.summary}`] : []),
          "（请结合上下文评估风险、按需调用看板工具或排查工具推进处理，并向主人汇报结论。）",
        ];
        try {
          await this.deps.wakeButler({
            botId: targetBotId,
            brief: briefLines.join("\n"),
            dedupeKey: envelope.dedupeKey,
            agentId: envelope.agentId,
          });
          const action = "woken_butler";
          this.deps.db.updateTriggerEventAction(envelope.dedupeKey, action);
          return {
            accepted: true,
            deduplicated: false,
            eventId: recorded.record.id,
            action,
            wokenButler: true,
          };
        } catch (err) {
          this.deps.log?.(
            "warn",
            `[trigger-bus] 唤醒管家失败，降级直推主人：${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    }

    const botId = envelope.botId ?? "";
    const policy = botId ? this.deps.resolvePolicy(botId) : resolveOrchestrationPolicy();
    let action = "logged";

    if (envelope.severity === "P0" || envelope.severity === "P2") {
      // Immediate delivery for critical / human-needed events (bypasses P1 coalescing & P1 quota).
      const text = `[${envelope.severity}] ${envelope.title}${envelope.summary ? `\n${envelope.summary}` : ""}${envelope.url ? `\n${envelope.url}` : ""}`;
      await this.deps.deliveryRouter.deliverToOwner({
        dedupeKey: `trig:${envelope.dedupeKey}`,
        source: "trigger",
        sourceId: recorded.record.id,
        sourceName: envelope.source,
        preferredBotId: botId || null,
        text,
        card: {
          kind: envelope.severity === "P0" ? "alert" : "notice",
          title: `${envelope.severity === "P0" ? "🚨" : "⚠️"} ${envelope.title}`,
          fields: [
            { label: "来源", value: envelope.source },
            ...(envelope.taskRef ? [{ label: "任务", value: envelope.taskRef }] : []),
            ...(envelope.agentId ? [{ label: "Agent", value: envelope.agentId.slice(0, 12) }] : []),
          ],
          ...(envelope.url ? { actionUrl: envelope.url, actionLabel: "查看详情" } : {}),
          footer: envelope.dedupeKey,
        },
      });
      action = `delivered_${envelope.severity.toLowerCase()}`;
    } else if (botId) {
      this.enqueueP1Item(
        botId,
        {
          dedupeKey: envelope.dedupeKey,
          agentId: envelope.agentId ?? "external",
          taskRef: envelope.taskRef ?? null,
          title: envelope.title,
          summary: envelope.summary || envelope.title,
          at: now,
        },
        policy,
      );
      action = "coalesced_p1";
    } else {
      await this.deps.deliveryRouter.deliverToOwner({
        dedupeKey: `trig:${envelope.dedupeKey}`,
        source: "trigger",
        sourceId: recorded.record.id,
        sourceName: envelope.source,
        text: `[P1] ${envelope.title}${envelope.summary ? `\n${envelope.summary}` : ""}`,
      });
      action = "delivered_p1_direct";
    }

    this.deps.db.updateTriggerEventAction(envelope.dedupeKey, action);
    return {
      accepted: true,
      deduplicated: false,
      eventId: recorded.record.id,
      action,
      wokenButler: false,
    };
  }

  /** Handle Paseo `agent.turn.after` for managed workers (returns null if unmanaged or already processed). */
  async handleAgentTurnAfter(
    payload: { agent: HookAgentLike; turnId: string | null; outcome: HookTurnOutcomeLike },
    paseo?: PaseoApi,
  ): Promise<Tier0Decision | null> {
    const existing = this.deps.db.getManagedRun(payload.agent.id);
    const inlineCombined = { ...readStringMap(payload.agent.metadata), ...readStringMap(payload.agent.labels) };
    const inlineManaged = isManagedByPaseoBot(inlineCombined, existing);

    // PluginHookAgent does not carry `labels`: refresh real `agent.labels` + `pendingPermissions`
    // whenever not yet known locally or when we need fresh runtime permissions/labels.
    const refreshed = await this.refreshAgentFacts(payload.agent, paseo, {
      forceFresh: inlineManaged || Boolean(existing),
      serverId: existing?.serverId,
    });
    const combinedLabels = { ...refreshed.metadata, ...refreshed.labels };

    if (!isManagedByPaseoBot(combinedLabels, existing)) {
      return null;
    }

    const botId =
      existing?.botId ||
      resolveOrchestratorBotIdFromLabels(combinedLabels) ||
      this.deps.resolveDefaultButlerBotId?.() ||
      "";
    if (!botId) return null;

    const now = this.now();

    // Turn-level idempotency check BEFORE epoch mutation so replayed `agent.turn.after` events never double-run.
    const turnDedupeKey = payload.turnId ? `turn_after:${payload.agent.id}:${payload.turnId}` : null;
    if (turnDedupeKey) {
      const dedupeCheck = this.deps.db.recordTriggerEvent({
        source: "paseo.agent.turn.after",
        dedupeKey: turnDedupeKey,
        severity: "P1",
        payload: { agentId: payload.agent.id, turnId: payload.turnId, outcome: payload.outcome.kind },
        handledAction: "evaluating",
        now,
      });
      if (!dedupeCheck.inserted) {
        return null;
      }
    }

    const expectsCodeChange =
      existing?.expectsCodeChange ??
      (combinedLabels[PASEO_EXPECTS_CODE_CHANGE_LABEL]?.toLowerCase() !== "false");

    const run =
      existing ??
      this.deps.db.upsertManagedRun({
        agentId: payload.agent.id,
        workspaceId: refreshed.workspaceId ?? payload.agent.workspaceId,
        botId,
        taskRef: combinedLabels[PASEO_TASK_REF_LABEL] ?? null,
        expectsCodeChange,
        status: "idle",
        now,
      });

    // Atomic CAS epoch claim + `evaluating` lease prevents 3-minute scanner from racing during `await probeGit`.
    const nextEpoch = run.turnEpoch + 1;
    if (!this.deps.db.claimTurnEpoch(run.agentId, nextEpoch, now, { setStatus: "evaluating" })) {
      return null;
    }

    try {
      const policy = this.deps.resolvePolicy(botId);
      const api = paseo ?? (await this.deps.resolveClient(run.serverId));
      let lastMessage = "";
      let lastExecExitCode: number | null = null;
      try {
        const timeline = await api.agents.ref(run.agentId).timeline.refetch({
          direction: "tail",
          limit: 20,
          wholeTurns: true,
        });
        const details = extractTurnDetailsFromTimeline(timeline.entries ?? [], payload.turnId);
        lastMessage = details.lastMessage;
        lastExecExitCode = details.lastExecExitCode;
      } catch {
        // Timeline unavailable -> proceed with git & outcome facts.
      }

      const gitDelta = payload.agent.cwd ? await this.probeGit(payload.agent.cwd).catch(() => null) : null;
      const progressChanged = Boolean(gitDelta && gitDelta.progressFp !== run.progressFp);
      const nextStallCount = progressChanged ? 0 : run.stallCount + (payload.outcome.kind === "failed" ? 1 : 0);

      const agentStatus: ManagedTurnFacts["agentStatus"] =
        refreshed.pendingPermissionsCount > 0
          ? "waiting_permission"
          : payload.outcome.kind === "failed"
            ? "error"
            : "idle";

      const facts: ManagedTurnFacts = {
        agentId: run.agentId,
        taskRef: run.taskRef,
        agentStatus,
        outcomeKind: payload.outcome.kind,
        signalTag: extractWorkerSignalTag(lastMessage),
        silentSec: 0,
        nudgeCount: run.nudgeCount,
        stallCount: nextStallCount,
        progressChanged,
        expectsCodeChange: run.expectsCodeChange,
        gitDelta,
        lastExecExitCode,
        labels: combinedLabels,
        lastMessagePreview: lastMessage,
        errorMessage: payload.outcome.error?.message ?? payload.outcome.reason ?? null,
      };

      const decision = classifyManagedTurn(facts, policy);
      const auditDedupeKey = turnDedupeKey ?? `turn_after:${run.agentId}:epoch-${nextEpoch}`;
      if (turnDedupeKey) {
        this.deps.db.updateTriggerEventAction(auditDedupeKey, `${decision.state}:${decision.action}`);
      } else {
        this.deps.db.recordTriggerEvent({
          source: "paseo.agent.turn.after",
          dedupeKey: auditDedupeKey,
          severity: decision.priority,
          payload: { agentId: run.agentId, turnId: payload.turnId, state: decision.state, action: decision.action },
          handledAction: `${decision.state}:${decision.action}`,
          now,
        });
      }

      await this.executeDecision(run, facts, decision, policy, payload.agent.cwd, now, api);
      return decision;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const fallbackStatus = payload.outcome.kind === "failed" ? "blocked" : "idle";
      this.deps.db.updateManagedRunState(run.agentId, {
        status: fallbackStatus,
        lastActivityAt: now,
        now,
      });
      if (turnDedupeKey) {
        this.deps.db.updateTriggerEventAction(turnDedupeKey, "error_fallback");
      }
      this.deps.log?.("warn", `[trigger-bus] 评估异常已释放 evaluating 租约（${run.agentId.slice(0, 8)}）：${msg}`);
      const taskTitle = sanitizeTaskTitle(combinedLabels[PASEO_TASK_TITLE_LABEL]);
      await this.deps.deliveryRouter
        .deliverToOwner({
          dedupeKey: `eval_error:${run.agentId}:${nextEpoch}`,
          source: "trigger",
          sourceId: run.agentId,
          sourceName: "trigger-bus-fallback",
          preferredBotId: run.botId,
          text: `⚠️ 托管 Worker 完工评估异常（${formatTaskDisplayLabel(taskTitle, run.taskRef, run.agentId)}）：${msg.slice(0, 240)}（已释放租约并回退状态为 ${fallbackStatus}，请确认）`,
        })
        .catch(() => {});
      return null;
    }
  }

  async handleAgentPermissionBefore(
    payload: {
      agent: HookAgentLike;
      request: { id: string; kind?: string; name?: string; title?: string };
    },
    paseo?: PaseoApi,
  ): Promise<boolean> {
    const existing = this.deps.db.getManagedRun(payload.agent.id);
    const inlineCombined = { ...readStringMap(payload.agent.metadata), ...readStringMap(payload.agent.labels) };
    let combined = inlineCombined;
    if (!isManagedByPaseoBot(inlineCombined, existing) || !inlineCombined[PASEO_TASK_TITLE_LABEL]) {
      const refreshed = await this.refreshAgentFacts(payload.agent, paseo, { serverId: existing?.serverId });
      combined = { ...refreshed.metadata, ...refreshed.labels };
    }
    if (!isManagedByPaseoBot(combined, existing)) return false;

    const botId =
      existing?.botId ||
      resolveOrchestratorBotIdFromLabels(combined) ||
      this.deps.resolveDefaultButlerBotId?.() ||
      "";
    const now = this.now();
    if (existing) {
      this.deps.db.updateManagedRunState(existing.agentId, {
        status: "blocked",
        lastActivityAt: now,
        now,
      });
    }
    const label = payload.request.title || payload.request.name || payload.request.kind || "操作权限";
    const taskTitle = sanitizeTaskTitle(combined[PASEO_TASK_TITLE_LABEL]);
    const taskDisplay = formatTaskDisplayLabel(
      taskTitle,
      existing?.taskRef ?? combined[PASEO_TASK_REF_LABEL],
      payload.agent.id,
    );
    await this.ingest({
      source: "paseo.agent.permission.before",
      dedupeKey: `perm:${payload.agent.id}:${payload.request.id}`,
      severity: "P2",
      ...(botId ? { botId } : {}),
      agentId: payload.agent.id,
      workspaceId: payload.agent.workspaceId ?? undefined,
      taskRef: existing?.taskRef ?? combined[PASEO_TASK_REF_LABEL],
      title: `托管 Worker 等待人工审批 · ${taskDisplay}`,
      summary: `请求操作：${label}（Tier-0 已禁止自动注入输入，请前往 Paseo 或 IM 审批）`,
    });
    return true;
  }

  handleAgentCloseAfter(payload: { agent: HookAgentLike }): void {
    this.agentFactsCache.delete(payload.agent.id);
    const existing = this.deps.db.getManagedRun(payload.agent.id);
    if (!existing) return;
    this.deps.db.updateManagedRunState(existing.agentId, {
      status: "closed",
      lastActivityAt: this.now(),
    });
  }

  handleAgentArchiveAfter(payload: { agent: HookAgentLike }): void {
    this.agentFactsCache.delete(payload.agent.id);
    const existing = this.deps.db.getManagedRun(payload.agent.id);
    if (!existing) return;
    this.deps.db.updateManagedRunState(existing.agentId, {
      status: "archived",
      lastActivityAt: this.now(),
    });
  }

  /** Low-frequency 3-minute backstop scan for silent/stalled managed workers (`status === 'running'` only).
   * Also reclaims zombie `'evaluating'` leases older than 5 minutes so crashed evaluations never stay stuck. */
  async scanStalledManagedRuns(): Promise<Array<{ agentId: string; decision: Tier0Decision }>> {
    const now = this.now();
    const reclaimed = this.deps.db.reclaimStaleEvaluatingRuns(now - EVALUATING_LEASE_TIMEOUT_MS, now);
    if (reclaimed.length > 0) {
      this.deps.log?.(
        "warn",
        `[trigger-bus] 回收 ${reclaimed.length} 条超时 evaluating 租约：${reclaimed.map((r) => r.agentId.slice(0, 8)).join(", ")}`,
      );
    }

    const runs = this.deps.db.listActiveManagedRuns().filter((r) => r.status === "running");
    const outcomes: Array<{ agentId: string; decision: Tier0Decision }> = [];

    for (const run of runs) {
      const policy = this.deps.resolvePolicy(run.botId);
      const silentSec = Math.max(0, (now - run.lastActivityAt) / 1_000);
      if (silentSec <= policy.silentTimeoutMin * 60) {
        continue;
      }

      const api = await this.deps.resolveClient(run.serverId).catch(() => null);
      if (!api) continue;
      const snap = await withTimeoutOrNull(api.agents.ref(run.agentId).refresh(), AGENT_REFRESH_TIMEOUT_MS);
      if (!snap || snap.agent.archivedAt || snap.agent.status === "closed") {
        this.deps.db.updateManagedRunState(run.agentId, {
          status: snap?.agent.archivedAt ? "archived" : "closed",
          now,
        });
        continue;
      }

      const cwd = snap.agent.cwd ?? "";
      const gitDelta = cwd ? await this.probeGit(cwd).catch(() => null) : null;
      const progressChanged = Boolean(gitDelta && gitDelta.progressFp !== run.progressFp);

      if (progressChanged) {
        this.deps.db.updateManagedRunState(run.agentId, {
          progressFp: gitDelta?.progressFp ?? run.progressFp,
          lastActivityAt: now,
          stallCount: 0,
          now,
        });
        continue;
      }

      // Atomic CAS epoch claim + `evaluating` lease before any stall action.
      const nextEpoch = run.turnEpoch + 1;
      if (!this.deps.db.claimTurnEpoch(run.agentId, nextEpoch, now, { setStatus: "evaluating" })) {
        continue;
      }

      const snapAgentObj = snap.agent as unknown as Record<string, unknown>;
      const snapLabels = {
        ...readStringMap((snapAgentObj.metadata as Record<string, unknown> | undefined) ?? null),
        ...readStringMap((snapAgentObj.labels as Record<string, unknown> | undefined) ?? null),
      };

      try {
        const hasPendingPerm = Array.isArray(snap.agent.pendingPermissions) && snap.agent.pendingPermissions.length > 0;
        const facts: ManagedTurnFacts = {
          agentId: run.agentId,
          taskRef: run.taskRef,
          agentStatus: hasPendingPerm
            ? "waiting_permission"
            : snap.agent.status === "running"
              ? "running"
              : snap.agent.status === "error"
                ? "error"
                : "idle",
          silentSec,
          nudgeCount: run.nudgeCount,
          stallCount: run.stallCount + 1,
          progressChanged: false,
          expectsCodeChange: run.expectsCodeChange,
          gitDelta,
          labels: snapLabels,
        };

        const decision = classifyManagedTurn(facts, policy);
        this.deps.db.recordTriggerEvent({
          source: "cron.stall_scan",
          dedupeKey: `stall_scan:${run.agentId}:${nextEpoch}`,
          severity: decision.priority,
          payload: { agentId: run.agentId, silentSec: Math.round(silentSec), state: decision.state },
          handledAction: decision.action,
          now,
        });

        await this.executeDecision(run, facts, decision, policy, cwd, now, api);
        outcomes.push({ agentId: run.agentId, decision });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.deps.db.updateManagedRunState(run.agentId, { status: "blocked", lastActivityAt: now, now });
        this.deps.log?.("warn", `[trigger-bus] 巡检处理异常已回滚租约（${run.agentId.slice(0, 8)}）：${msg}`);
        const taskLabel = formatTaskDisplayLabel(snapLabels[PASEO_TASK_TITLE_LABEL], run.taskRef, run.agentId);
        await this.deps.deliveryRouter
          .deliverToOwner({
            dedupeKey: `stall_error:${run.agentId}:${nextEpoch}`,
            source: "trigger",
            sourceId: run.agentId,
            sourceName: "stall-scan-fallback",
            preferredBotId: run.botId,
            text: `⚠️ 托管 Worker 静默巡检处置异常（${taskLabel}）：${msg.slice(0, 240)}`,
          })
          .catch(() => {});
      }
    }
    return outcomes;
  }

  /** P0-5 archive gate: NEVER pass `force: true`, hard-skip dirty/unmerged or unknown (`gitDelta === null`) workspaces. */
  private async maybeArchiveCompletedWorkspace(
    run: ManagedRunRecord,
    gitDelta: GitDeltaReport | null | undefined,
    policy: OrchestrationPolicy,
    api?: PaseoApi,
  ): Promise<string> {
    if (!run.workspaceId) return "";
    if (!gitDelta) {
      return " · 未获取仓库状态（已跳过自动归档，待人工确认）";
    }
    if (gitDelta.isGitRepo && !gitDelta.canSafeArchive) {
      const reasons: string[] = [];
      if (gitDelta.dirtyFiles.length > 0) reasons.push(`脏文件 ${gitDelta.dirtyFiles.length} 个`);
      if (gitDelta.unmergedCommits > 0) reasons.push(`未合入提交 ${gitDelta.unmergedCommits} 个`);
      return ` · 已跳过自动归档（${reasons.join("、")}，待人工确认）`;
    }
    if (policy.autonomy.archiveCleanSpace !== "auto") {
      return "";
    }
    const client = api ?? (await this.deps.resolveClient(run.serverId).catch(() => null));
    const wsRef = typeof client?.workspaces?.ref === "function" ? client.workspaces.ref(run.workspaceId) : null;
    let wsMeta: Record<string, unknown> | null = null;
    const cachedSnap = typeof wsRef?.current === "function" ? wsRef.current() : null;
    if (cachedSnap && typeof cachedSnap.metadata === "object" && cachedSnap.metadata !== null) {
      wsMeta = cachedSnap.metadata as Record<string, unknown>;
    } else if (wsRef && typeof wsRef.refresh === "function") {
      const refreshedSnap = await withTimeoutOrNull(wsRef.refresh(), AGENT_REFRESH_TIMEOUT_MS);
      if (!refreshedSnap) {
        this.deps.log?.(
          "warn",
          `[trigger-bus] 无法刷新工作区元数据（ws=${run.workspaceId}），按 Fail-Closed 跳过自动归档`,
        );
        return " · 未能确认工作区类型（已跳过自动归档，待人工确认）";
      }
      if (typeof refreshedSnap.metadata === "object" && refreshedSnap.metadata !== null) {
        wsMeta = refreshedSnap.metadata as Record<string, unknown>;
      }
    }
    if (wsMeta && wsMeta["paseo-bot.kind"] === "bot-space") {
      return " · 已跳过自动归档（机器人控制空间，保留共享工作区）";
    }

    const archiveFn =
      typeof client?.workspaces?.archive === "function"
        ? () => client.workspaces.archive(run.workspaceId!, { force: false })
        : typeof wsRef?.archive === "function"
          ? () => wsRef.archive({ force: false })
          : null;
    if (!archiveFn) return "";
    try {
      const res = await archiveFn();
      if (res?.archivedAt) {
        return " · 干净工作区已安全归档";
      }
      if (res?.warnings?.length) {
        const summary = res.warnings
          .slice(0, 3)
          .map((w) => formatArchiveWarning(w))
          .join("；");
        const extra = res.warnings.length > 3 ? ` 等 ${res.warnings.length} 项` : "";
        this.deps.log?.(
          "warn",
          `[trigger-bus] 归档被安全拦截（ws=${run.workspaceId}）：${summary}${extra}（严禁强制归档）`,
        );
        return ` · 归档已被安全拦截（${summary}${extra}，已保留工作区）`;
      }
      if (res?.error) {
        const errText = String(res.error).trim().slice(0, 120);
        this.deps.log?.("warn", `[trigger-bus] 自动归档未执行（ws=${run.workspaceId}）：${errText}`);
        return ` · 自动归档未执行（${errText}，已保留工作区）`;
      }
      return "";
    } catch (err) {
      const errText = (err instanceof Error ? err.message : String(err)).trim().slice(0, 100);
      this.deps.log?.("warn", `[trigger-bus] 自动归档异常已安全跳过（ws=${run.workspaceId}）：${errText}`);
      return ` · 自动归档跳过（${errText || "归档服务暂不可用"}，已保留工作区）`;
    }
  }

  private async executeDecision(
    run: ManagedRunRecord,
    facts: ManagedTurnFacts,
    decision: Tier0Decision,
    policy: OrchestrationPolicy,
    cwd: string,
    now: number,
    api?: PaseoApi,
  ): Promise<void> {
    const taskTitle = sanitizeTaskTitle(facts.labels?.[PASEO_TASK_TITLE_LABEL]);
    const taskDisplay = formatTaskDisplayLabel(taskTitle, run.taskRef, run.agentId);
    const workerTitle = formatTaskDisplayLabel(taskTitle, run.taskRef, run.agentId, "Worker ");

    if (decision.action === "noop") {
      this.deps.db.updateManagedRunState(run.agentId, {
        status: "running",
        progressFp: facts.gitDelta?.progressFp ?? run.progressFp,
        lastActivityAt: now,
        now,
      });
      return;
    }

    if (decision.action === "escalate_human") {
      this.deps.db.updateManagedRunState(run.agentId, {
        status: "blocked",
        progressFp: facts.gitDelta?.progressFp ?? run.progressFp,
        lastActivityAt: now,
        now,
      });
      await this.deps.deliveryRouter.deliverToOwner({
        dedupeKey: `human:${run.agentId}:${run.turnEpoch + 1}`,
        source: "trigger",
        sourceId: run.agentId,
        sourceName: "tier0-blocked",
        preferredBotId: run.botId,
        text: `⚠️ 托管 Worker 需要人工介入（${taskDisplay}）：\n${decision.reason}`,
      });
      return;
    }

    if (decision.action === "complete_and_coalesce") {
      const archiveNote = await this.maybeArchiveCompletedWorkspace(run, facts.gitDelta, policy, api);
      this.deps.db.updateManagedRunState(run.agentId, {
        status: "done",
        progressFp: facts.gitDelta?.progressFp ?? run.progressFp,
        stallCount: 0,
        lastActivityAt: now,
        now,
      });
      const filesInfo = facts.gitDelta?.isGitRepo
        ? `（改动 ${facts.gitDelta.changedFilesCount} 文件 / ${facts.gitDelta.changedLinesCount} 行）`
        : "";
      this.enqueueP1Item(
        run.botId,
        {
          dedupeKey: `done:${run.agentId}:${run.turnEpoch + 1}`,
          agentId: run.agentId,
          taskRef: run.taskRef,
          title: workerTitle,
          summary: `已完成并通过底线校验${filesInfo}${archiveNote}`,
          at: now,
        },
        policy,
      );
      return;
    }

    if (decision.action === "auto_retry" && decision.retryPrompt) {
      const nextNudges = run.nudgeCount + 1;
      this.deps.db.updateManagedRunState(run.agentId, {
        status: "running",
        nudgeCount: nextNudges,
        lastNudgeAt: now,
        lastActivityAt: now,
        progressFp: facts.gitDelta?.progressFp ?? run.progressFp,
        now,
      });
      await this.deps.dispatchPort.nudgeWorker({
        agentId: run.agentId,
        serverId: run.serverId,
        prompt: decision.retryPrompt,
        clientMessageId: taggedMessageIdentity("wake", run.botId, `nudge-${run.agentId}-${nextNudges}`),
      });
      return;
    }

    if (decision.action === "spawn_evaluator" && this.deps.verificationGate) {
      const verdict = await this.deps.verificationGate.verify({
        workerAgentId: run.agentId,
        cwd,
        workspaceId: run.workspaceId,
        serverId: run.serverId,
        taskRef: run.taskRef,
        highRiskReasons: decision.highRiskReasons,
        gitDelta: facts.gitDelta ?? null,
        workerSummary: facts.lastMessagePreview ?? "",
        provider: policy.evaluatorProvider,
      });
      if (verdict.verdict === "pass" || verdict.verdict === "pass_with_notes") {
        const archiveNote = await this.maybeArchiveCompletedWorkspace(run, facts.gitDelta, policy, api);
        this.deps.db.updateManagedRunState(run.agentId, {
          status: "done",
          progressFp: facts.gitDelta?.progressFp ?? run.progressFp,
          lastActivityAt: this.now(),
        });
        this.enqueueP1Item(
          run.botId,
          {
            dedupeKey: `eval_pass:${run.agentId}:${run.turnEpoch + 1}`,
            agentId: run.agentId,
            taskRef: run.taskRef,
            title: workerTitle,
            summary: `独立只读验收 ${verdict.verdict}：${verdict.summary}${archiveNote}`,
            at: this.now(),
          },
          policy,
        );
      } else {
        const blockers = verdict.findings
          .filter((f) => f.severity === "blocker")
          .map((f) => `- ${f.file ? `[${f.file}] ` : ""}${f.message}`)
          .join("\n");
        const brief = [
          buildTriageWakeBrief(facts, decision, taskTitle, 900),
          `[独立只读验收未通过 · blocked] ${verdict.summary}`,
          ...(blockers ? [blockers.slice(0, 450)] : []),
        ].join("\n");
        this.deps.db.updateManagedRunState(run.agentId, {
          status: "blocked",
          progressFp: facts.gitDelta?.progressFp ?? run.progressFp,
          lastActivityAt: this.now(),
        });
        try {
          await this.deps.wakeButler({
            botId: run.botId,
            brief,
            dedupeKey: `eval_blocked:${run.agentId}:${run.turnEpoch + 1}`,
            agentId: run.agentId,
          });
        } catch {
          await this.deps.deliveryRouter.deliverToOwner({
            dedupeKey: `eval_blocked_human:${run.agentId}:${run.turnEpoch + 1}`,
            source: "trigger",
            sourceId: run.agentId,
            sourceName: "evaluator-blocked-fallback",
            preferredBotId: run.botId,
            text: brief,
          });
        }
      }
      return;
    }

    // STALLED_MELTDOWN or MANAGER_TRIAGE: update state and wake butler once with <=500-token brief.
    const nextStatus = decision.state === "STALLED_MELTDOWN" ? "blocked" : "idle";
    this.deps.db.updateManagedRunState(run.agentId, {
      status: nextStatus,
      stallCount: facts.stallCount,
      progressFp: facts.gitDelta?.progressFp ?? run.progressFp,
      lastActivityAt: now,
      now,
    });
    const brief = buildTriageWakeBrief(facts, decision, taskTitle);
    try {
      await this.deps.wakeButler({
        botId: run.botId,
        brief,
        dedupeKey: `triage:${run.agentId}:${run.turnEpoch + 1}`,
        agentId: run.agentId,
      });
    } catch {
      // Fallback: if butler cannot be woken during meltdown, escalate directly to human (P2).
      await this.deps.deliveryRouter.deliverToOwner({
        dedupeKey: `meltdown_human:${run.agentId}:${run.turnEpoch + 1}`,
        source: "trigger",
        sourceId: run.agentId,
        sourceName: "meltdown-fallback",
        preferredBotId: run.botId,
        text: brief,
      });
    }
  }

  /** Buffer a routine P1 completion for coalescing within `coalesceWindowSec` and `hourlyP1Quota`. */
  enqueueP1Item(botId: string, item: CoalescedP1Item, policy: OrchestrationPolicy): void {
    if (this.stopped) return;
    let bucket = this.p1Buffers.get(botId);
    if (!bucket) {
      bucket = { items: [], timer: null };
      this.p1Buffers.set(botId, bucket);
    }
    if (!bucket.items.some((existing) => existing.dedupeKey === item.dedupeKey)) {
      bucket.items.push(item);
    }
    const windowMs = Math.max(0, policy.coalesceWindowSec * 1_000);
    if (windowMs === 0) {
      void this.flushP1Bucket(botId, policy);
      return;
    }
    if (!bucket.timer) {
      bucket.timer = setTimeout(() => {
        bucket!.timer = null;
        void this.flushP1Bucket(botId, policy);
      }, windowMs);
      bucket.timer.unref?.();
    }
  }

  /** Flush buffered P1 completion items for a bot into a single coalesced summary card. */
  async flushP1Bucket(botId: string, policy?: OrchestrationPolicy): Promise<{ flushed: number; quotaLimited: boolean }> {
    const bucket = this.p1Buffers.get(botId);
    if (!bucket || bucket.items.length === 0) {
      return { flushed: 0, quotaLimited: false };
    }
    if (bucket.timer) {
      clearTimeout(bucket.timer);
      bucket.timer = null;
    }
    const items = bucket.items.splice(0, bucket.items.length);
    this.p1Buffers.delete(botId);

    const effectivePolicy = policy ?? this.deps.resolvePolicy(botId);
    const now = this.now();
    const hourAgo = now - 60 * 60_000;
    const recent = (this.p1SentTimestamps.get(botId) ?? []).filter((ts) => ts > hourAgo);
    if (recent.length >= effectivePolicy.hourlyP1Quota) {
      this.p1SentTimestamps.set(botId, recent);
      this.deps.log?.(
        "info",
        `[trigger-bus] bot=${botId.slice(0, 8)} 触及 P1 小时配额（${recent.length}/${effectivePolicy.hourlyP1Quota}），已静默归档 ${items.length} 条常规完工通知`,
      );
      return { flushed: 0, quotaLimited: true };
    }

    recent.push(now);
    this.p1SentTimestamps.set(botId, recent);

    const dedupeKey = `p1_coalesced:${botId}:${items.map((i) => i.dedupeKey).sort().join("|").slice(0, 120)}`;
    const title =
      items.length === 1
        ? `✅ 托管任务完工 · ${items[0]!.title}`
        : `✅ 托管任务阶段汇总（${items.length} 项完工）`;
    const bodyLines = items.map((item, idx) => `${idx + 1}. **${item.title}**：${item.summary}`);
    const text = `${title}\n${bodyLines.join("\n")}`;

    await this.deps.deliveryRouter.deliverToOwner({
      dedupeKey,
      source: "trigger",
      sourceId: items[0]?.agentId ?? null,
      sourceName: "trigger-bus-p1",
      preferredBotId: botId,
      text,
      card: {
        kind: "notice",
        title,
        fields: items.slice(0, 6).map((item) => ({
          label: item.title.slice(0, 28),
          value: item.summary.slice(0, 110),
        })),
        footer: `P1 合并通知 · 本小时 ${recent.length}/${effectivePolicy.hourlyP1Quota}`,
      },
    });
    return { flushed: items.length, quotaLimited: false };
  }
}
