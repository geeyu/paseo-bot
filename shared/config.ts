/** Connection & Bot configuration documents. Secrets never appear here; they live in
 * server-side per-connection secret files. */
import { z } from "zod";
import { CHANNEL_IDS, type ChannelId } from "./model.ts";
import { orchestrationPolicySchema } from "./orchestration-policy.ts";

export const idSchema = z.string().min(1).max(256);
export const maxConnections = 50;

export const profileSchema = z
  .object({
    /** Optional Paseo `daemon.agentProfiles` preset id for one-click agent selection. */
    agentProfileId: z.string().max(128).optional(),
    provider: z.string().regex(/^[^/]+\/.+/).max(256),
    modeId: z.string().max(128).optional(),
    thinkingOptionId: z.string().max(128).optional(),
    systemPrompt: z.string().max(32_000).default(""),
  })
  .strict();

export const targetSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("space"),
      /** Absolute local directory path acting as this bot's dedicated Space & memory root. */
      path: z.string().trim().min(1).max(1024),
      profile: profileSchema,
    })
    .strict(),
  z
    .object({
      kind: z.literal("project"),
      projectId: idSchema,
      workspaceMode: z.enum(["directory", "worktree"]).default("directory"),
      profile: profileSchema,
    })
    .strict(),
  z
    .object({
      kind: z.literal("agent"),
      agentId: idSchema,
      sharedHistory: z.boolean().default(false),
    })
    .strict(),
  z
    .object({
      kind: z.literal("workspace"),
      workspaceId: idSchema,
      profile: profileSchema,
    })
    .strict(),
]);
export type Target = z.output<typeof targetSchema>;

export const policySchema = z
  .object({
    groupAdmission: z.enum(["operators", "approval", "everyone"]).default("approval"),
    directMessages: z.enum(["operators", "everyone"]).default("everyone"),
    groupUsers: z.enum(["operators", "admins", "everyone"]).default("operators"),
    operators: z.array(z.string().min(1).max(256)).max(100).default([]),
    invocation: z.enum(["mentions", "all"]).default("mentions"),
  })
  .strict();
export type Policy = z.output<typeof policySchema>;

export const botIdentitySchema = z
  .object({
    role: z.string().max(80).default(""),
    description: z.string().max(500).default(""),
    skills: z.array(z.string().trim().min(1).max(64)).max(24).default([]),
    greeting: z.string().max(500).default(""),
  })
  .strict();
export type BotIdentityConfig = z.output<typeof botIdentitySchema>;

export const memoryBackendSchema = z.enum(["local", "openviking"]);
export type MemoryBackend = z.output<typeof memoryBackendSchema>;

export const botMemoryConfigSchema = z
  .object({
    enabled: z.boolean().default(true),
    /** Memory engine: `local` (Markdown SSOT + Orama) or `openviking` (ByteDance OpenViking HTTP SDK). */
    backend: memoryBackendSchema.default("local"),
    /** Base URL of an OpenViking server when `backend === "openviking"`. API key is stored in SecretStore. */
    openVikingUrl: z.string().trim().max(300).default("http://127.0.0.1:1933"),
    /** Optional viking:// namespace URI override (defaults to `viking://user/paseo-bots/<botId>`). */
    openVikingNamespace: z.string().trim().max(160).default(""),
    /** Optional read-only recall of OpenViking native shared categories (`preferences/`, `entities/`, `experiences/`, `events/`). */
    inheritShared: z.boolean().default(true),
    /** Recent daily memory/YYYY-MM-DD.md files injected into new sessions. */
    autoLoadDays: z.number().int().min(0).max(14).default(2),
    /** Hard character budget for identity + soul + memory context injected into system prompt. */
    maxInjectChars: z.number().int().min(500).max(20_000).default(4_000),
    /** Nightly cron expression for automatic memory consolidation (empty disables). */
    consolidationCron: z.string().max(100).default("0 23 * * *"),
    timezone: z.string().max(64).default("Asia/Shanghai"),
  })
  .strict();
export type BotMemoryConfig = z.output<typeof botMemoryConfigSchema>;

export const botCollaborationSchema = z
  .object({
    /** Visible to peer bots via im_bots_list (A2A Agent Card discovery). */
    discoverable: z.boolean().default(true),
    /** Accepts incoming im_bot_ask delegation calls from peer bots. */
    acceptsDelegation: z.boolean().default(true),
    /** Whitelist of caller bot IDs; empty allows any enabled bot. */
    allowedCallers: z.array(z.string().min(1).max(128)).max(50).default([]),
    /** Maximum delegation hop depth to guard against loops/chains. */
    maxHops: z.number().int().min(1).max(6).default(3),
    /** Timeout in seconds for synchronous A2A ask calls. */
    timeoutSec: z.number().int().min(10).max(600).default(120),
  })
  .strict();
export type BotCollaborationConfig = z.output<typeof botCollaborationSchema>;

export const botDlpConfigSchema = z
  .object({
    enabled: z.boolean().default(true),
    redactSecrets: z.boolean().default(true),
    redactHostPaths: z.boolean().default(true),
    redactPii: z.boolean().default(true),
  })
  .strict();
export type BotDlpConfig = z.output<typeof botDlpConfigSchema>;

export const spaceToolGuideSchema = z
  .object({
    id: z.string().trim().min(1).max(64),
    name: z.string().trim().min(1).max(80),
    enabled: z.boolean().default(true),
    category: z.enum(["data", "doc", "ops", "workflow", "custom"]).default("custom"),
    whenToUse: z.string().max(400).default(""),
    instructions: z.string().max(3_000).default(""),
    guardrails: z.string().max(1_000).default(""),
  })
  .strict();
export type SpaceToolGuide = z.output<typeof spaceToolGuideSchema>;

export const spaceCapabilitiesSchema = z
  .object({
    version: z.literal(1).default(1),
    updatedAt: z.string().optional(),
    builtin: z
      .object({
        memory: z.boolean().default(true),
        scheduler: z.boolean().default(true),
        a2a: z.boolean().default(true),
        knowledge: z.boolean().default(true),
      })
      .strict()
      .default({ memory: true, scheduler: true, a2a: true, knowledge: true }),
    knowledgeNamespaces: z.array(z.string().trim().min(1).max(256)).max(16).default([]),
    toolGuides: z.array(spaceToolGuideSchema).max(32).default([]),
    extraPrompt: z.string().max(4_000).default(""),
    orchestration: orchestrationPolicySchema.optional(),
  })
  .strict();
export type SpaceCapabilitiesConfig = z.output<typeof spaceCapabilitiesSchema>;

export function emptySpaceCapabilities(): SpaceCapabilitiesConfig {
  return spaceCapabilitiesSchema.parse({});
}

const botToolPolicyRawSchema = z
  .object({
    profile: z.enum(["standard", "ops_triage_readonly", "personal_admin", "custom"]).default("standard"),
    allowMemory: z.boolean().default(true),
    allowScheduler: z.boolean().default(true),
    allowA2a: z.boolean().default(true),
    allowKnowledge: z.boolean().default(true),
    allowReportPublish: z.boolean().default(false),
    allowImageGen: z.boolean().default(false),
    allowPaseoAdmin: z.boolean().default(false),
    allowedTools: z.array(z.string().trim().min(1).max(128)).max(64).default([]),
    deniedTools: z.array(z.string().trim().min(1).max(128)).max(64).default([]),
    hitlApproval: z.boolean().default(true),
  })
  .strict();

const KNOWN_TOOL_POLICY_KEYS = new Set(Object.keys(botToolPolicyRawSchema.shape));

/** Strip retired legacy policy toggles so existing on-disk configs load cleanly across upgrades. */
export const botToolPolicySchema = z.preprocess((val) => {
  if (!val || typeof val !== "object" || Array.isArray(val)) return val;
  const cleaned: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
    if (KNOWN_TOOL_POLICY_KEYS.has(k)) cleaned[k] = v;
  }
  return cleaned;
}, botToolPolicyRawSchema);
export type BotToolPolicyConfig = z.output<typeof botToolPolicyRawSchema>;

export const botKnowledgeConfigSchema = z
  .object({
    enabled: z.boolean().default(true),
    namespaces: z.array(z.string().trim().min(1).max(256)).max(16).default([]),
  })
  .strict();
export type BotKnowledgeConfig = z.output<typeof botKnowledgeConfigSchema>;

const botConfigRawSchema = z
  .object({
    /** Optional explicit Space directory override; otherwise inferred from target. */
    spacePath: z.string().max(1024).optional(),
    /** Unify Paseo UI chat and authorized owner IM DM onto canonical `"owner:main"` session. */
    unifiedOwnerSession: z.boolean().default(false),
    identity: botIdentitySchema.default(() => botIdentitySchema.parse({})),
    memory: botMemoryConfigSchema.default(() => botMemoryConfigSchema.parse({})),
    collaboration: botCollaborationSchema.default(() => botCollaborationSchema.parse({})),
    dlp: botDlpConfigSchema.default(() => botDlpConfigSchema.parse({})),
    toolPolicy: botToolPolicySchema.default(() => botToolPolicySchema.parse({})),
    knowledge: botKnowledgeConfigSchema.default(() => botKnowledgeConfigSchema.parse({})),
  })
  .strict();

/** Strip retired legacy keys (e.g. unwired `sandbox`) so existing on-disk configs load cleanly. */
export const botConfigSchema = z.preprocess((val) => {
  if (val && typeof val === "object" && !Array.isArray(val) && "sandbox" in val) {
    const { sandbox: _retired, ...rest } = val as Record<string, unknown>;
    return rest;
  }
  return val;
}, botConfigRawSchema);
export type BotConfig = z.output<typeof botConfigRawSchema>;

export function emptyBotConfig(): BotConfig {
  return botConfigSchema.parse({});
}

export function resolveBotConfig(bot?: BotConfig | null): BotConfig {
  return bot ? botConfigSchema.parse(bot) : emptyBotConfig();
}

export const scheduleTriggerSchema = z.discriminatedUnion("type", [
  z
    .object({
      type: z.literal("cron"),
      expr: z.string().trim().min(1).max(120),
      timezone: z.string().trim().min(1).max(64).default("Asia/Shanghai"),
    })
    .strict(),
  z
    .object({
      type: z.literal("once"),
      runAt: z.string().trim().min(1).max(64),
    })
    .strict(),
]);
export type ScheduleTrigger = z.output<typeof scheduleTriggerSchema>;

export const scheduleKindSchema = z.enum([
  "memory_consolidate",
  "heartbeat",
  "reminder_text",
  "agent_prompt",
]);
export type ScheduleKind = z.output<typeof scheduleKindSchema>;

export const scheduleEntrySchema = z
  .object({
    id: z.string().min(1).max(128),
    connectionId: z.uuid(),
    chatId: z.string().max(256).nullable().default(null),
    name: z.string().trim().min(1).max(120),
    kind: scheduleKindSchema,
    trigger: scheduleTriggerSchema,
    payload: z.string().max(8_000).default(""),
    enabled: z.boolean().default(true),
    managed: z.boolean().default(false),
    createdAt: z.string(),
    updatedAt: z.string(),
    lastRunAt: z.string().nullable().default(null),
    lastStatus: z.enum(["ok", "error", "skipped"]).nullable().default(null),
    lastError: z.string().max(1_000).nullable().default(null),
    lastOutputPreview: z.string().max(500).nullable().default(null),
    nextRunAt: z.string().nullable().default(null),
  })
  .strict();
export type ScheduleEntry = z.output<typeof scheduleEntrySchema>;

export const webhookSourceSchema = z.enum(["generic", "grafana", "sls", "github"]);
export type WebhookSource = z.output<typeof webhookSourceSchema>;

export const webhookEntrySchema = z
  .object({
    id: z.string().min(1).max(128),
    name: z.string().trim().min(1).max(120),
    connectionId: z.uuid(),
    chatId: z.string().trim().min(1).max(256),
    source: webhookSourceSchema.default("generic"),
    enabled: z.boolean().default(true),
    promptTemplate: z.string().max(4_000).default(""),
    cooldownSec: z.number().int().min(0).max(86_400).default(120),
    secretHash: z.string().max(128).default(""),
    createdAt: z.string(),
    updatedAt: z.string(),
    lastTriggeredAt: z.string().nullable().default(null),
    lastStatus: z.enum(["ok", "error", "deduped", "rate_limited"]).nullable().default(null),
    lastSummary: z.string().max(500).nullable().default(null),
  })
  .strict();
export type WebhookEntry = z.output<typeof webhookEntrySchema>;

export const a2aLogEntrySchema = z
  .object({
    id: z.string(),
    traceId: z.string(),
    fromBotId: z.string(),
    fromBotName: z.string(),
    toBotId: z.string(),
    toBotName: z.string(),
    mode: z.enum(["sync", "notify"]),
    hop: z.number().int().nonnegative(),
    prompt: z.string(),
    reply: z.string().nullable(),
    status: z.enum(["ok", "error", "blocked"]),
    error: z.string().nullable().default(null),
    durationMs: z.number().int().nonnegative(),
    createdAt: z.string(),
  })
  .strict();
export type A2aLogEntry = z.output<typeof a2aLogEntrySchema>;

export const convKeySchema = z.string().min(1).max(400);

const common = {
  id: z.uuid(),
  name: z.string().trim().min(1).max(80),
  enabled: z.boolean(),
  target: targetSchema.nullable(),
  policy: policySchema,
  bindings: z.record(convKeySchema, targetSchema).default({}),
  bot: botConfigSchema.optional(),
  revision: z.number().int().nonnegative(),
};

const strictObject = <T extends z.ZodRawShape>(shape: T) => z.object(shape).strict();

export const connectionSchema = z.discriminatedUnion("channel", [
  strictObject({ ...common, channel: z.literal("internal") }),
  strictObject({ ...common, channel: z.literal("feishu"), appId: z.string().min(1).max(64), domain: z.enum(["feishu", "lark"]).default("feishu") }),
  strictObject({ ...common, channel: z.literal("qq"), appId: z.string().min(1).max(64) }),
  strictObject({ ...common, channel: z.literal("weixin"), accountId: z.string().max(128).default(""), ownerUserId: z.string().max(128).optional(), baseUrl: z.string().url().max(200).optional() }),
  strictObject({
    ...common,
    channel: z.literal("yach"),
    appKey: z.string().min(1).max(128),
    baseUrl: z.string().url().max(200).default("https://yach-oapi.zhiyinlou.com"),
    channelAppId: z.string().min(1).max(64).default("yach20001"),
    typingExpression: z.string().max(64).default("[认真工作]"),
  }),
]);
export type Connection = z.output<typeof connectionSchema>;

export const registryDocumentSchema = z
  .object({
    version: z.literal(1),
    connections: z.array(connectionSchema).max(maxConnections).default([]),
  })
  .strict();

export type RegistryDocument = z.output<typeof registryDocumentSchema>;

export function channelOf(value: unknown): ChannelId | null {
  const parsed = z.object({ channel: z.enum(CHANNEL_IDS) }).safeParse(value);
  return parsed.success ? parsed.data.channel : null;
}

export function emptyPolicy(): Policy {
  return policySchema.parse({});
}
