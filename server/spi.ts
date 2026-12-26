/**
 * 4 Thin Extensible SPIs for `paseo-bot` orchestration & multi-channel delivery:
 *   1. ChannelBridge / OwnerDeliveryRouter — route owner notifications to the freshest healthy IM sink
 *   2. EventIngress / TriggerEnvelope      — uniform ingress for internal hooks & external triggers
 *   3. DispatchPort                        — async managed worker dispatch / nudge / stop abstraction
 *   4. VerificationGate                    — independent read-only verification gate (Verdict contract)
 */
import type { OutboundCard } from "../shared/model.ts";
import type { TriggerEnvelope } from "../shared/orchestration-policy.ts";
import type { GitDeltaReport } from "./git-gate.ts";

// ── 1. ChannelBridge & OwnerDeliveryRouter ─────────────────────────────────

export interface OwnerDeliveryTarget {
  botId: string;
  botName: string;
  channel: string;
  chatId: string;
  lastActiveAt?: number;
}

export interface OwnerDeliveryMessage {
  dedupeKey: string;
  source: "turn_relay" | "trigger" | "schedule" | "webhook";
  sourceId?: string | null;
  sourceName?: string;
  text: string;
  card?: OutboundCard;
  preferredBotId?: string | null;
  explicitChatId?: string | null;
}

export interface OwnerDeliveryReceipt {
  delivered: boolean;
  queued?: boolean;
  botId: string | null;
  chatId: string | null;
  messageId?: string;
  error?: string;
}

export interface ChannelBridge {
  readonly channel: string;
  readonly botId: string;
  isHealthy(): boolean;
  sendToOwner(chatId: string, text: string, card?: OutboundCard): Promise<{ messageId?: string; uncertain?: boolean }>;
}

export interface OwnerDeliveryRouter {
  resolveOwnerTarget(preferredBotId?: string | null): Promise<OwnerDeliveryTarget | null>;
  deliverToOwner(message: OwnerDeliveryMessage): Promise<OwnerDeliveryReceipt>;
}

// ── 2. EventIngress & TriggerEnvelope ──────────────────────────────────────

export type { TriggerEnvelope };

export interface TriggerIngressResult {
  accepted: boolean;
  deduplicated: boolean;
  eventId: string;
  action: string;
  wokenButler: boolean;
}

export interface EventIngress {
  ingest(envelope: TriggerEnvelope): Promise<TriggerIngressResult>;
}

// ── 3. DispatchPort ────────────────────────────────────────────────────────

export interface DispatchWorkerRequest {
  botId: string;
  prompt: string;
  workspaceId?: string;
  cwd?: string;
  projectId?: string;
  branchName?: string;
  baseRef?: string;
  provider?: string;
  modeId?: string;
  thinkingOptionId?: string;
  title?: string;
  taskRef?: string;
  serverId?: string;
  expectsCodeChange?: boolean;
  dispatchDepth?: number;
  background?: boolean;
  extraLabels?: Record<string, string>;
}

export interface DispatchWorkerReceipt {
  agentId: string;
  workspaceId: string | null;
  serverId: string | null;
  labels: Record<string, string>;
}

export interface DispatchPort {
  dispatchWorker(request: DispatchWorkerRequest): Promise<DispatchWorkerReceipt>;
  nudgeWorker(input: {
    agentId: string;
    prompt: string;
    serverId?: string | null;
    clientMessageId?: string;
  }): Promise<void>;
  stopWorker(input: { agentId: string; serverId?: string | null }): Promise<void>;
}

// ── 4. VerificationGate ────────────────────────────────────────────────────

export interface VerificationFinding {
  severity: "blocker" | "warning" | "note";
  file?: string;
  message: string;
}

export interface VerificationVerdict {
  verdict: "pass" | "pass_with_notes" | "blocked";
  summary: string;
  findings: VerificationFinding[];
  evaluatorAgentId?: string | null;
}

export interface VerificationRequest {
  workerAgentId: string;
  cwd: string;
  workspaceId?: string | null;
  serverId?: string | null;
  taskRef?: string | null;
  highRiskReasons: string[];
  gitDelta: GitDeltaReport | null;
  workerSummary: string;
  provider: string;
  signal?: AbortSignal;
}

export interface VerificationGate {
  verify(request: VerificationRequest): Promise<VerificationVerdict>;
}
