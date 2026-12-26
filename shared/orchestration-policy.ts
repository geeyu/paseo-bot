/**
 * Declarative Orchestration Policy, Managed Labels, and TriggerEnvelope contracts.
 *
 * Zero Node/React dependencies so shared/, server/, and client/ can all import cleanly.
 */
import { z } from "zod";

export const PASEO_MANAGED_BY_LABEL = "paseo.managed-by";
export const PASEO_NOTIFY_OWNER_LABEL = "paseo.notify.owner";
export const PASEO_WAKE_OWNER_LABEL = "paseo.wake.owner";
export const PASEO_DISPATCH_DEPTH_LABEL = "paseo.dispatch-depth";
export const PASEO_TASK_REF_LABEL = "paseo.task-ref";
/** Canonical orchestrator bot label aligned across `paseo-bot` and `paseo-project-notes`. */
export const PASEO_ORCHESTRATOR_BOT_LABEL = "paseo.orchestrator-bot-id";
/** Legacy read-only fallback alias for backward compatibility. */
export const PASEO_PARENT_BOT_LABEL = "paseo.parent-bot-id";
export const PASEO_EXPECTS_CODE_CHANGE_LABEL = "paseo.expects-code-change";

export const PASEO_BOT_OWNER_VALUE = "paseo-bot";
export const PASEO_WAKE_OWNER_DEFAULT = "trigger-bus";
export const NATIVE_SUBSCRIBE_WAKE_OWNER = "native-subscribe";

export const orchestrationPresetSchema = z.enum(["fast", "balanced", "strict"]);
export type OrchestrationPreset = z.output<typeof orchestrationPresetSchema>;

export const autonomyLevelSchema = z.enum(["auto", "ask_human", "never"]);
export type AutonomyLevel = z.output<typeof autonomyLevelSchema>;

/** Hard guardrail: archiving a dirty/unmerged workspace can NEVER be set to "auto". */
export const archiveDirtySpaceLevelSchema = z.enum(["ask_human", "never"]);
export type ArchiveDirtySpaceLevel = z.output<typeof archiveDirtySpaceLevelSchema>;

export const DEFAULT_SENSITIVE_PATH_PATTERNS = [
  "auth",
  "security",
  "permission",
  "migration",
  "schema",
  "ddl",
  ".sql",
  "secret",
  "token",
  "billing",
  "payment",
  "policy",
  "deploy",
] as const;

export const orchestrationAutonomySchema = z
  .object({
    nudgeWorker: autonomyLevelSchema.default("auto"),
    spawnEvaluator: autonomyLevelSchema.default("auto"),
    archiveCleanSpace: autonomyLevelSchema.default("ask_human"),
    archiveDirtySpace: archiveDirtySpaceLevelSchema.default("ask_human"),
  })
  .strict();
export type OrchestrationAutonomy = z.output<typeof orchestrationAutonomySchema>;

export const orchestrationPolicySchema = z
  .object({
    preset: orchestrationPresetSchema.default("balanced"),
    silentTimeoutMin: z.number().int().min(3).max(120).default(15),
    maxNudges: z.number().int().min(0).max(5).default(2),
    maxStalls: z.number().int().min(1).max(5).default(2),
    coalesceWindowSec: z.number().int().min(0).max(300).default(40),
    hourlyP1Quota: z.number().int().min(1).max(60).default(6),
    highRiskFilesThreshold: z.number().int().min(1).max(100).default(8),
    highRiskLinesThreshold: z.number().int().min(20).max(5_000).default(300),
    sensitivePathPatterns: z
      .array(z.string().trim().min(1).max(128))
      .max(32)
      .default(() => [...DEFAULT_SENSITIVE_PATH_PATTERNS]),
    evaluatorProvider: z
      .string()
      .regex(/^[^/]+\/.+/)
      .max(256)
      .default("antigravity/gemini-4-neon"),
    autonomy: orchestrationAutonomySchema.default(() => orchestrationAutonomySchema.parse({})),
  })
  .strict();
export type OrchestrationPolicy = z.output<typeof orchestrationPolicySchema>;
export type OrchestrationPolicyInput = z.input<typeof orchestrationPolicySchema>;

export const ORCHESTRATION_PRESETS: Record<OrchestrationPreset, OrchestrationPolicy> = {
  fast: orchestrationPolicySchema.parse({
    preset: "fast",
    silentTimeoutMin: 20,
    maxNudges: 1,
    maxStalls: 2,
    coalesceWindowSec: 60,
    hourlyP1Quota: 4,
    highRiskFilesThreshold: 12,
    highRiskLinesThreshold: 500,
    autonomy: {
      nudgeWorker: "auto",
      spawnEvaluator: "ask_human",
      archiveCleanSpace: "auto",
      archiveDirtySpace: "ask_human",
    },
  }),
  balanced: orchestrationPolicySchema.parse({
    preset: "balanced",
    silentTimeoutMin: 15,
    maxNudges: 2,
    maxStalls: 2,
    coalesceWindowSec: 40,
    hourlyP1Quota: 6,
    highRiskFilesThreshold: 8,
    highRiskLinesThreshold: 300,
    autonomy: {
      nudgeWorker: "auto",
      spawnEvaluator: "auto",
      archiveCleanSpace: "ask_human",
      archiveDirtySpace: "ask_human",
    },
  }),
  strict: orchestrationPolicySchema.parse({
    preset: "strict",
    silentTimeoutMin: 10,
    maxNudges: 2,
    maxStalls: 1,
    coalesceWindowSec: 20,
    hourlyP1Quota: 10,
    highRiskFilesThreshold: 4,
    highRiskLinesThreshold: 150,
    autonomy: {
      nudgeWorker: "auto",
      spawnEvaluator: "auto",
      archiveCleanSpace: "ask_human",
      archiveDirtySpace: "never",
    },
  }),
};

/** Resolve an effective policy from optional partial overrides + preset defaults. */
export function resolveOrchestrationPolicy(input?: Partial<OrchestrationPolicyInput> | null): OrchestrationPolicy {
  const preset: OrchestrationPreset =
    input?.preset && orchestrationPresetSchema.safeParse(input.preset).success ? input.preset : "balanced";
  const base = ORCHESTRATION_PRESETS[preset];
  if (!input) return base;
  return orchestrationPolicySchema.parse({
    ...base,
    ...input,
    preset,
    autonomy: {
      ...base.autonomy,
      ...(input.autonomy ?? {}),
    },
  });
}

export const triggerSourceSchema = z.enum([
  "paseo.agent.turn.after",
  "paseo.agent.permission.before",
  "paseo.agent.close.after",
  "paseo.agent.archive.after",
  "cron.stall_scan",
  "external.webhook",
  "external.cli",
  "external.ci",
  "external.project_notes",
  "ops-radar",
  "project-notes",
]);
export type TriggerSource = z.output<typeof triggerSourceSchema>;

export const canonicalTriggerSeveritySchema = z.enum(["P0", "P1", "P2"]);
export type TriggerSeverity = z.output<typeof canonicalTriggerSeveritySchema>;

export const triggerSeverityInputSchema = z.enum(["P0", "P1", "P2", "critical", "warning", "info"]);
export type TriggerSeverityInput = z.output<typeof triggerSeverityInputSchema>;

/** Normalize external/legacy severity strings (`critical -> P0`, `warning -> P2`, `info -> P1`). */
export function normalizeTriggerSeverity(input: TriggerSeverityInput): TriggerSeverity {
  if (input === "critical") return "P0";
  if (input === "warning") return "P2";
  if (input === "info") return "P1";
  return input;
}

export const triggerSeveritySchema = triggerSeverityInputSchema.transform(normalizeTriggerSeverity);

const optionalNullableString = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .nullish()
    .transform((v) => (typeof v === "string" && v.length > 0 ? v : undefined));

export const triggerEnvelopeSchema = z
  .object({
    id: optionalNullableString(128),
    source: triggerSourceSchema,
    dedupeKey: z.string().trim().min(1).max(256),
    severity: triggerSeverityInputSchema.default("P1").transform(normalizeTriggerSeverity),
    botId: optionalNullableString(128),
    poolId: optionalNullableString(128),
    agentId: optionalNullableString(256),
    workspaceId: optionalNullableString(256),
    taskRef: optionalNullableString(256),
    serverId: optionalNullableString(128),
    url: optionalNullableString(2_000),
    title: z.string().trim().min(1).max(200),
    summary: z
      .string()
      .max(4_000)
      .nullish()
      .transform((v) => (typeof v === "string" ? v : "")),
    payload: z
      .record(z.string(), z.unknown())
      .nullish()
      .transform((v) => (v && typeof v === "object" ? v : {})),
    occurredAt: optionalNullableString(64),
    createdAt: optionalNullableString(64),
  })
  .transform(({ createdAt, occurredAt, ...rest }) => ({
    ...rest,
    occurredAt: occurredAt ?? createdAt,
  }));
export type TriggerEnvelope = z.output<typeof triggerEnvelopeSchema>;
export type TriggerEnvelopeInput = z.input<typeof triggerEnvelopeSchema>;

/** Return standard attribution labels for workers managed by paseo-bot. */
export function buildManagedWorkerLabels(input: {
  botId: string;
  taskRef?: string | null;
  dispatchDepth?: number;
  expectsCodeChange?: boolean;
  extra?: Record<string, string>;
}): Record<string, string> {
  const depth = Math.max(1, Math.min(3, Math.floor(input.dispatchDepth ?? 1)));
  return {
    ...(input.extra ?? {}),
    [PASEO_MANAGED_BY_LABEL]: PASEO_BOT_OWNER_VALUE,
    [PASEO_NOTIFY_OWNER_LABEL]: PASEO_BOT_OWNER_VALUE,
    [PASEO_WAKE_OWNER_LABEL]: PASEO_WAKE_OWNER_DEFAULT,
    [PASEO_DISPATCH_DEPTH_LABEL]: String(depth),
    [PASEO_ORCHESTRATOR_BOT_LABEL]: input.botId,
    ...(input.expectsCodeChange !== undefined
      ? { [PASEO_EXPECTS_CODE_CHANGE_LABEL]: String(input.expectsCodeChange) }
      : {}),
    ...(input.taskRef?.trim() ? { [PASEO_TASK_REF_LABEL]: input.taskRef.trim().slice(0, 128) } : {}),
  };
}
