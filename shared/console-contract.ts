/**
 * Shared Bot Console HTTP & SSE API contracts.
 *
 * Kept pure (importing only `zod` and `./config.ts`) so both server routes and
 * client/external consoles can share canonical schemas and lock helpers without
 * pulling in Node or server-only runtimes.
 */
import { z } from "zod";
import {
  resolveBotConfig,
  spaceCapabilitiesSchema,
  type BotConfig,
  type BotToolPolicyConfig,
} from "./config.ts";

export const toolPolicyProfileSchema = z.enum([
  "standard",
  "ops_triage_readonly",
  "personal_admin",
  "custom",
]);
export type ToolPolicyProfile = BotToolPolicyConfig["profile"];

export const builtinCapabilityKeySchema = z.enum([
  "memory",
  "scheduler",
  "a2a",
  "knowledge",
]);
export type BuiltinCapabilityKey = z.output<typeof builtinCapabilityKeySchema>;

export const toolPolicyLocksSchema = z
  .object({
    profile: toolPolicyProfileSchema,
    lockedBuiltin: z
      .object({
        memory: z.string().optional(),
        scheduler: z.string().optional(),
        a2a: z.string().optional(),
        knowledge: z.string().optional(),
      })
      .strict(),
    allowedKnowledgeNamespaces: z.array(z.string()),
  })
  .strict();

export interface ToolPolicyLocks {
  profile: ToolPolicyProfile;
  lockedBuiltin: Partial<Record<BuiltinCapabilityKey, string>>;
  allowedKnowledgeNamespaces: string[];
}

export interface ToolPolicyBuiltinFlags {
  allowMemory: boolean;
  allowScheduler: boolean;
  allowA2a: boolean;
  allowKnowledge: boolean;
}

export const TOOL_POLICY_LOCK_REASONS: Record<BuiltinCapabilityKey, string> = {
  memory: "受安全档位锁定（当前档位禁用记忆读写）",
  scheduler: "受安全档位锁定（当前档位禁用定时管理）",
  a2a: "受安全档位锁定（当前档位禁用机器人协作 A2A）",
  knowledge: "受安全档位锁定（当前档位禁用知识库检索）",
};

/** Build UI-facing ToolPolicy lock descriptors from effective policy flags. */
export function buildToolPolicyLocks(
  profile: ToolPolicyProfile,
  flags: ToolPolicyBuiltinFlags,
  allowedKnowledgeNamespaces: readonly string[] = [],
): ToolPolicyLocks {
  const lockedBuiltin: Partial<Record<BuiltinCapabilityKey, string>> = {};
  if (!flags.allowMemory) lockedBuiltin.memory = TOOL_POLICY_LOCK_REASONS.memory;
  if (!flags.allowScheduler) lockedBuiltin.scheduler = TOOL_POLICY_LOCK_REASONS.scheduler;
  if (!flags.allowA2a) lockedBuiltin.a2a = TOOL_POLICY_LOCK_REASONS.a2a;
  if (!flags.allowKnowledge) lockedBuiltin.knowledge = TOOL_POLICY_LOCK_REASONS.knowledge;

  return {
    profile,
    lockedBuiltin,
    allowedKnowledgeNamespaces: flags.allowKnowledge
      ? allowedKnowledgeNamespaces.map((ns) => ns.trim()).filter(Boolean)
      : [],
  };
}

/**
 * Pure shared computation of `ToolPolicyLocks` mirroring `resolveEffectiveToolPolicy`
 * in `server/tool-policy.ts` without importing server-only modules.
 */
export function computeToolPolicyLocks(botConfig?: BotConfig | null): ToolPolicyLocks {
  const cfg = resolveBotConfig(botConfig);
  const raw = cfg.toolPolicy;
  const flags: ToolPolicyBuiltinFlags =
    raw.profile === "ops_triage_readonly"
      ? {
          allowMemory: cfg.memory.enabled,
          allowScheduler: true,
          allowA2a: false,
          allowKnowledge: cfg.knowledge.enabled,
        }
      : {
          allowMemory: cfg.memory.enabled && raw.allowMemory,
          allowScheduler: raw.allowScheduler,
          allowA2a: raw.allowA2a,
          allowKnowledge: cfg.knowledge.enabled && raw.allowKnowledge,
        };
  return buildToolPolicyLocks(
    raw.profile,
    flags,
    cfg.knowledge.enabled ? cfg.knowledge.namespaces : [],
  );
}

export const consoleCapabilitiesResponseSchema = z
  .object({
    ok: z.boolean().optional(),
    spacePath: z.string().nullable(),
    exists: z.boolean().optional(),
    capabilities: spaceCapabilitiesSchema,
    toolsMarkdown: z.string(),
    toolPolicyLocks: toolPolicyLocksSchema,
  })
  .strict();
export type ConsoleCapabilitiesResponse = z.output<typeof consoleCapabilitiesResponseSchema>;

export const consoleSseEventSchema = z.object({
  version: z.number().int().nonnegative().optional(),
  reason: z.string(),
  connectionId: z.string().nullable().default(null),
  at: z.union([z.number(), z.string()]),
});

export interface ConsoleSseEvent {
  version?: number;
  reason: string;
  connectionId: string | null;
  at: number | string;
}
