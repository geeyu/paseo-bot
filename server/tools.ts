/**
 * Paseo Native Agent Tools (`defineAgentTool`) injected via `agent.open.before`
 * into every Bot's Space sessions:
 *   - im_memory_search / im_memory_save / im_memory_forget (Local Orama + OpenViking dual engine)
 *   - im_schedule_create / im_schedule_list (Cron + chrono-node natural language)
 *   - im_bots_list / im_bot_ask (A2A AgentCard discovery & delegation with trace propagation)
 */
import { existsSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { defineAgentTool, type AgentToolDefinition } from "@getpaseo/plugin/server";
import { z } from "zod";
import type { Connection } from "../shared/config.ts";
import { resolveBotConfig, scheduleKindSchema } from "../shared/config.ts";
import { memoryCategorySchema } from "../shared/contracts.ts";
import type { OutboundCardField, OutboundCardKind, OutboundCardStyle } from "../shared/model.ts";
import type { A2aRouter } from "./a2a.ts";
import type { MediaPublisher } from "./media/publisher-types.ts";
import {
  DEFAULT_GEMINI_IMAGE_PROVIDER,
  normalizeGeminiImageProvider,
  resolveContainedSpaceFile,
  type GenerateImageSubagentInput,
  type GenerateImageSubagentResult,
} from "./image-subagent.ts";
import { forgetMemoryEntry, saveMemoryEntry, searchSpaceMemory } from "./memory.ts";
import { OpenVikingMemoryAdapter } from "./memory-openviking.ts";
import { buildReportPublishTool } from "./narrow-tools.ts";
import { buildPaseoAdminTools } from "./paseo-admin.ts";
import { parseNaturalTrigger, type Scheduler } from "./scheduler.ts";
import { readSpaceCapabilitiesSync } from "./space-config.ts";
import type { DispatchPort } from "./spi.ts";
import { filterToolsByPolicy, resolveEffectiveToolCatalog } from "./tool-policy.ts";

export interface SendCardToolInput {
  chatId: string | null;
  kind: OutboundCardKind;
  style?: OutboundCardStyle;
  title: string;
  subtitle?: string;
  summary: string;
  coverImage?: string;
  fields?: OutboundCardField[];
  actionUrl?: string;
  actionLabel?: string;
  footer?: string;
}

export interface SendCardToolResult {
  delivered: boolean;
  queued?: boolean;
  chatId: string | null;
  messageId: string | null;
  coverImageUrl: string | null;
}

export interface OpenImageStudioToolInput {
  chatId: string | null;
  initialPrompt?: string;
  title?: string;
}

export interface OpenImageStudioToolResult {
  delivered: boolean;
  chatId: string | null;
  messageId: string | null;
  studioUrl: string | null;
}

export interface BotToolDeps {
  bot: Connection;
  spacePath: string | null;
  defaultChatId: string | null;
  a2aTrace: string[];
  scheduler: Scheduler;
  a2a: A2aRouter;
  mediaPublisher?: MediaPublisher | null;
  sendCard?: (input: SendCardToolInput) => Promise<SendCardToolResult>;
  generateImages?: (input: GenerateImageSubagentInput) => Promise<GenerateImageSubagentResult>;
  openImageStudio?: (input: OpenImageStudioToolInput) => Promise<OpenImageStudioToolResult>;
  openVikingApiKey?: string;
  /** Tool names already attached to this session before paseo-bot runs (for lazy `pm_dispatch` detection). */
  existingToolNames?: ReadonlySet<string>;
  /** True when `paseo-project-notes` is enabled on this host (closes alphabetical hook-order race where paseo-bot runs before paseo-project-notes). */
  projectNotesInstalled?: boolean;
  /** True when the current session is a background run (`request.background === true`). */
  sessionBackground?: boolean;
  /** Session labels from `agent.open.before` (`request.labels`) used to verify whether `pm_dispatch` will actually be injected. */
  sessionLabels?: Readonly<Record<string, string>>;
  /** True when remote Paseo hosts are configured so cross-host `im_dispatch_worker` remains available. */
  hasRemoteHosts?: boolean;
  /** Optional SDK DispatchPort backing `im_dispatch_worker` and non-blocking `im_paseo_agent(run)`. */
  dispatchPort?: DispatchPort;
  onMemoryChanged: (botId: string) => void;
  onCardSent?: (res: SendCardToolResult) => void;
  onSecurityAudit?: (title: string, summary: string, status?: "ok" | "error" | "info") => void;
}

export type BotAgentToolDeps = BotToolDeps;

const RESTRICTED_WORKER_DISPATCH_PROFILES = new Set(["ops_triage_readonly", "standard"]);
const STRICT_NONNEG_INT_RE = /^\d+$/;

/**
 * Determine whether the current `agent.open.before` session ACTUALLY qualifies for
 * `paseo-project-notes`'s `pm_dispatch` tool.
 *
 * Prevents tool-gating deadlocks where `paseo-bot` suppresses fallback dispatch tools
 * on hosts with `paseo-project-notes` enabled even though `paseo-project-notes` itself
 * skips `pm_dispatch` (e.g. `background: true` scheduled/heartbeat/webhook runs, or
 * direct Paseo UI opens in a bot Space without `im/connection` / `paseo.role="orchestrator"`).
 */
export function sessionQualifiesForPmDispatch(input: {
  background?: boolean;
  labels?: Readonly<Record<string, string>> | null;
  existingToolNames?: ReadonlySet<string>;
  tools?: ReadonlyArray<{ name: string }>;
}): boolean {
  if (input.existingToolNames?.has("pm_dispatch")) return true;
  if (input.tools?.some((t) => t.name === "pm_dispatch")) return true;
  if (input.background) return false;
  const labels = input.labels;
  if (!labels) return false;
  if (labels["paseo.parent-agent-id"]?.trim()) return false;
  if (labels["im/subagent"]?.trim()) return false;
  if (
    Object.prototype.hasOwnProperty.call(labels, "paseo.dispatch-depth") &&
    labels["paseo.dispatch-depth"] !== undefined
  ) {
    const rawDepth = labels["paseo.dispatch-depth"];
    if (!STRICT_NONNEG_INT_RE.test(rawDepth) || Number(rawDepth) !== 0) return false;
  }
  const policyProfile = labels["im/policy-profile"]?.trim() ?? "";
  if (RESTRICTED_WORKER_DISPATCH_PROFILES.has(policyProfile)) return false;
  if (labels["paseo.role"] === "orchestrator") return true;
  if (Boolean(labels["im/connection"]?.trim())) {
    return true;
  }
  return false;
}

export function buildBotAgentTools(deps: BotToolDeps): AgentToolDefinition[] {
  const botConfig = resolveBotConfig(deps.bot.bot);
  const spaceCaps = readSpaceCapabilitiesSync(deps.spacePath);
  const effectiveProfile = botConfig.toolPolicy.profile;
  const sessionPolicyProfile = deps.sessionLabels?.["im/policy-profile"]?.trim() ?? "";
  // Restricted profiles (`ops_triage_readonly` / `standard`) stay strictly blocked from
  // spawning workers regardless of `paseo-project-notes` presence.
  const isRestrictedWorkerProfile =
    RESTRICTED_WORKER_DISPATCH_PROFILES.has(effectiveProfile) ||
    RESTRICTED_WORKER_DISPATCH_PROFILES.has(sessionPolicyProfile);

  // Lazy + session-aware `pm_dispatch` detection:
  //   - Suppress fallback dispatch ONLY when `pm_dispatch` is already present OR the host has
  //     `paseo-project-notes` enabled AND this session actually qualifies for `pm_dispatch`.
  //   - When legacy direct callers omit both `sessionLabels` and `sessionBackground`, fall back
  //     to `projectNotesInstalled && !isRestrictedWorkerProfile` for backward compatibility.
  const hasSessionContext = deps.sessionLabels !== undefined || deps.sessionBackground !== undefined;
  const hasPmDispatch =
    Boolean(deps.existingToolNames?.has("pm_dispatch")) ||
    (Boolean(deps.projectNotesInstalled) &&
      (hasSessionContext
        ? sessionQualifiesForPmDispatch({
            background: deps.sessionBackground,
            labels: deps.sessionLabels,
            existingToolNames: deps.existingToolNames,
          })
        : !isRestrictedWorkerProfile));
  const allowDispatchWorker =
    !isRestrictedWorkerProfile &&
    Boolean(deps.dispatchPort) &&
    (!hasPmDispatch || Boolean(deps.hasRemoteHosts));
  // Single source of truth for effective capabilities: bot.toolPolicy ∩ spaceCaps ∩ runtime deps ∩ allow/deny lists.
  const catalog = resolveEffectiveToolCatalog({
    bot: botConfig,
    spaceCaps,
    hasSpacePath: Boolean(deps.spacePath),
    hasMediaPublisher: Boolean(deps.mediaPublisher?.active),
    hasSendCard: Boolean(deps.sendCard),
    hasGenerateImages: Boolean(deps.generateImages),
    hasOpenImageStudio: Boolean(deps.openImageStudio),
    hasPaseoAdmin: true,
    hasDispatchWorker: allowDispatchWorker,
    hasKnowledgeDeps: true,
  });
  const { policy, knowledgeNamespaces: effectiveKnowledgeNamespaces, tools: activeToolNames } = catalog;
  const ovOpts =
    botConfig.memory.backend === "openviking"
      ? { botId: deps.bot.id, memory: botConfig.memory, apiKey: deps.openVikingApiKey }
      : undefined;
  const tools: AgentToolDefinition[] = [];

  if (deps.spacePath && policy.allowMemory) {
    const spaceRoot = deps.spacePath;

    tools.push(
      defineAgentTool({
        name: "im_memory_search",
        title: "检索机器人记忆",
        description:
          "在 OpenViking 语义记忆库（本机器人私域 + 只读共享层 preferences/entities/experiences/events）中执行检索；仅在离线降级模式时回退本机 Orama。",
        input: z.object({
          query: z.string().max(500).describe("检索关键词或自然语言查询（支持中英文）"),
          includeShared: z
            .boolean()
            .optional()
            .describe("是否包含 OpenViking 全局只读共享知识层（preferences/entities/experiences/events），默认跟随本机器人配置"),
          limit: z.number().int().min(1).max(20).optional().describe("最多返回条数，默认 8"),
        }),
        async execute(input) {
          const hits = await searchSpaceMemory(spaceRoot, {
            query: input.query,
            // Hard-cap shared recall: when inheritShared is false on this bot, model cannot override it to true.
            includeShared: botConfig.memory.inheritShared ? (input.includeShared ?? true) : false,
            limit: input.limit ?? 8,
            openViking: ovOpts,
          });
          if (!hits.length) {
            return { text: "未检索到匹配的记忆条目。", structuredContent: { hits: [] } };
          }
          const lines = hits.map((hit, idx) => {
            const tag =
              hit.source === "shared"
                ? "共享只读"
                : hit.source === "openviking"
                  ? `OpenViking${hit.tier ? `·${hit.tier}` : ""}`
                  : "本空间";
            return `${idx + 1}. [${tag}] ${hit.file}: ${hit.snippet}`;
          });
          return { text: lines.join("\n"), structuredContent: { hits } };
        },
      }),

      defineAgentTool({
        name: "im_memory_save",
        title: "写入精炼长期记忆",
        description:
          "向本机器人私域记忆（OpenViking `paseo-bots/<botId>/` 并同步本地 `MEMORY.md` 双写备份）保存提炼后的完整陈述句。禁止转存原始聊天记录，绝不改写共享知识层与 `preferences/owner.md`。",
        input: z.object({
          text: z.string().trim().min(1).max(1_500).describe("提炼后的完整陈述句（含清晰主语与结论）"),
          category: memoryCategorySchema
            .default("fact")
            .describe("记忆类别：preference / decision / fact / lesson / project / contact"),
          supersedes: z
            .string()
            .max(64)
            .optional()
            .describe("若本条取代某条旧记忆，填旧条目 ID（如 mem_a1b2c3d4）"),
          dailyOnly: z.boolean().optional().describe("仅记入今日日志而不写入长期 MEMORY.md"),
        }),
        async execute(input) {
          const entry = await saveMemoryEntry(spaceRoot, {
            text: input.text,
            category: input.category,
            supersedes: input.supersedes,
            dailyOnly: input.dailyOnly,
            timeZone: botConfig.memory.timezone,
            openViking: ovOpts,
            seed: {
              name: deps.bot.name,
              role: botConfig.identity.role,
              description: botConfig.identity.description,
              skills: botConfig.identity.skills,
              greeting: botConfig.identity.greeting,
            },
          });
          deps.onMemoryChanged(deps.bot.id);
          return {
            text: `已保存记忆 [${entry.id} | ${entry.category} | ${entry.date}] ${entry.text}`,
            structuredContent: { entry },
          };
        },
      }),

      defineAgentTool({
        name: "im_memory_forget",
        title: "删除过期长期记忆",
        description: "根据条目 ID（如 mem_a1b2c3d4）从本 Space 的 MEMORY.md（及 OpenViking）中删除已过期或错误的长期记忆。",
        input: z.object({
          entryId: z.string().trim().min(1).max(64).describe("要删除的记忆条目 ID"),
        }),
        async execute(input) {
          const removed = await forgetMemoryEntry(spaceRoot, input.entryId, ovOpts);
          if (removed) deps.onMemoryChanged(deps.bot.id);
          return {
            text: removed ? `已删除记忆 ${input.entryId}。` : `未找到记忆条目 ${input.entryId}。`,
            structuredContent: { removed, entryId: input.entryId },
          };
        },
      }),
    );
  }

  if (policy.allowScheduler) {
    // Fail-closed chat scoping for ops_triage_readonly even if defaultChatId is missing.
    const scopedChatOnly = policy.profile === "ops_triage_readonly";
    const resolveScopedChatId = (
      requested: string | null | undefined,
      fallback: string | null,
    ): { ok: true; chatId: string | null } | { ok: false; error: string } => {
      if (!scopedChatOnly) {
        return { ok: true, chatId: requested !== undefined ? requested : fallback };
      }
      if (!deps.defaultChatId) {
        deps.onSecurityAudit?.(
          "拦截无会话上下文的定时操作",
          "ops_triage_readonly 在缺少当前会话上下文时尝试创建或修改定时投递目标",
          "error",
        );
        return {
          ok: false,
          error: "群聊只读排查模式下缺少当前会话上下文，禁止创建或修改定时任务投递目标。",
        };
      }
      const trimmed = requested?.trim();
      if (trimmed && trimmed !== deps.defaultChatId) {
        deps.onSecurityAudit?.(
          "拦截跨会话定时投递",
          `ops_triage_readonly 尝试向非当前会话 ${trimmed} 投递定时任务（允许会话：${deps.defaultChatId}）`,
          "error",
        );
        return {
          ok: false,
          error: `群聊只读排查模式下，定时任务仅允许投递到当前会话（${deps.defaultChatId}），禁止跨群或跨私聊推送。`,
        };
      }
      return { ok: true, chatId: deps.defaultChatId };
    };

    const canAccessSchedule = (chatId: string | null): boolean =>
      !scopedChatOnly || (Boolean(deps.defaultChatId) && chatId === deps.defaultChatId);

    tools.push(
      defineAgentTool({
        name: "im_schedule_create",
        title: "创建定时任务或提醒",
        description:
          "为当前机器人创建基于 Cron、ISO 时间或自然语言时间（如「明天上午9点」「in 30 minutes」）的定时提醒、Agent 定时简报、心跳巡检或记忆整理任务，并自动推送到当前群聊或指定 IM 会话。",
        input: z.object({
          name: z.string().trim().min(1).max(120).describe("任务名称"),
          kind: scheduleKindSchema
            .default("reminder_text")
            .describe("reminder_text=直接推送提醒文本；agent_prompt=定时执行指令并汇报；heartbeat=心跳巡检；memory_consolidate=记忆整理"),
          cron: z.string().trim().max(120).optional().describe("5 段 Cron 表达式（与 runAt/when 任选其一），如 '0 9 * * 1-5'"),
          runAt: z.string().trim().max(64).optional().describe("一次性 ISO 8601 时间点，如 '2026-12-23T09:00:00+08:00'"),
          when: z.string().trim().max(120).optional().describe("自然语言时间或 Cron 表达式，如「明天上午9点」「30分钟后」「0 9 * * 1-5」"),
          timezone: z.string().trim().max(64).optional().describe("时区，默认 Asia/Shanghai"),
          payload: z.string().max(4_000).default("").describe("提醒内容或定时执行的指令"),
          chatId: z.string().max(256).optional().describe("目标 IM 会话 ID，缺省自动投递到当前会话（含当前群聊）"),
        }),
        async execute(input) {
          const targetScope = resolveScopedChatId(input.chatId, deps.defaultChatId);
          if (!targetScope.ok) return { isError: true, text: targetScope.error };

          const tz = input.timezone || botConfig.memory.timezone || "Asia/Shanghai";
          let trigger;
          if (input.cron) {
            trigger = { type: "cron", expr: input.cron, timezone: tz } as const;
          } else if (input.runAt) {
            trigger = { type: "once", runAt: input.runAt } as const;
          } else if (input.when) {
            trigger = parseNaturalTrigger(input.when, { timezone: tz });
          } else {
            return { isError: true, text: "必须提供 cron、runAt 或 when 之一。" };
          }
          const created = await deps.scheduler.upsert({
            connectionId: deps.bot.id,
            chatId: targetScope.chatId,
            name: input.name,
            kind: input.kind,
            trigger,
            payload: input.payload,
            enabled: true,
          });
          const localNext = created.nextRunAt
            ? new Date(created.nextRunAt).toLocaleString("zh-CN", { timeZone: tz, hour12: false })
            : "无";
          return {
            text: `已创建定时任务「${created.name}」（ID: ${created.id}），目标会话：${created.chatId ?? "默认会话"}，下次触发时间：${localNext} (${tz}) [${created.nextRunAt ?? "无"}]`,
            structuredContent: { schedule: created },
          };
        },
      }),

      defineAgentTool({
        name: "im_schedule_list",
        title: "查看机器人定时任务",
        description: "列出当前机器人已配置的全部定时任务（含 ID、触发方式、下次执行时间和上次运行结果）。",
        input: z.object({}),
        async execute() {
          const items = deps.scheduler.list(deps.bot.id).filter((item) => canAccessSchedule(item.chatId));
          if (!items.length) {
            return { text: "当前会话尚未配置定时任务。", structuredContent: { schedules: [] } };
          }
          const lines = items.map(
            (item) =>
              `- [id=${item.id} | ${item.enabled ? "启用" : "停用"}${item.managed ? " | 系统托管" : ""}] ${item.name} (${item.kind}, ${item.trigger.type === "cron" ? item.trigger.expr : item.trigger.runAt}) 目标=${item.chatId ?? "默认会话"} 下次: ${item.nextRunAt ?? "无"} 上次: ${item.lastStatus ?? "未运行"}`,
          );
          return { text: lines.join("\n"), structuredContent: { schedules: items } };
        },
      }),

      defineAgentTool({
        name: "im_schedule_update",
        title: "修改已有定时任务",
        description: "修改当前机器人已有定时任务的名称、时间触发规则、提醒内容/指令、目标会话或启停状态。",
        input: z.object({
          id: z.string().trim().min(1).max(128).describe("任务 ID（可先调用 im_schedule_list 查询）"),
          name: z.string().trim().min(1).max(120).optional().describe("新任务名称"),
          kind: scheduleKindSchema.optional().describe("新任务类型"),
          cron: z.string().trim().max(120).optional().describe("新 5 段 Cron 表达式"),
          runAt: z.string().trim().max(64).optional().describe("新一次性 ISO 8601 时间"),
          when: z.string().trim().max(120).optional().describe("新自然语言时间或 Cron 表达式"),
          timezone: z.string().trim().max(64).optional().describe("时区"),
          payload: z.string().max(4_000).optional().describe("新的提醒内容或执行指令"),
          chatId: z.string().max(256).nullable().optional().describe("新目标会话 ID"),
          enabled: z.boolean().optional().describe("是否启用"),
        }),
        async execute(input) {
          const existing = deps.scheduler.list(deps.bot.id).find((item) => item.id === input.id);
          if (!existing || !canAccessSchedule(existing.chatId)) {
            return { isError: true, text: `未找到属于当前会话的定时任务 ${input.id}，请先调用 im_schedule_list 确认。` };
          }
          const targetScope = resolveScopedChatId(input.chatId, existing.chatId);
          if (!targetScope.ok) return { isError: true, text: targetScope.error };

          const tz =
            input.timezone ||
            (existing.trigger.type === "cron" ? existing.trigger.timezone : botConfig.memory.timezone) ||
            "Asia/Shanghai";
          let trigger = existing.trigger;
          if (input.cron) trigger = { type: "cron", expr: input.cron, timezone: tz };
          else if (input.runAt) trigger = { type: "once", runAt: input.runAt };
          else if (input.when) trigger = parseNaturalTrigger(input.when, { timezone: tz });

          const updated = await deps.scheduler.upsert({
            id: existing.id,
            connectionId: deps.bot.id,
            chatId: targetScope.chatId,
            name: input.name ?? existing.name,
            kind: input.kind ?? existing.kind,
            trigger,
            payload: input.payload !== undefined ? input.payload : existing.payload,
            enabled: input.enabled !== undefined ? input.enabled : existing.enabled,
            managed: existing.managed,
          });
          return {
            text: `已更新定时任务「${updated.name}」（ID: ${updated.id}，状态：${updated.enabled ? "启用" : "停用"}，下次触发：${updated.nextRunAt ?? "无"}）。`,
            structuredContent: { schedule: updated },
          };
        },
      }),

      defineAgentTool({
        name: "im_schedule_toggle",
        title: "暂停或恢复定时任务",
        description: "按任务 ID 快速暂停（enabled=false）或恢复（enabled=true）定时任务。",
        input: z.object({
          id: z.string().trim().min(1).max(128).describe("任务 ID"),
          enabled: z.boolean().describe("true=恢复启用；false=暂停"),
        }),
        async execute(input) {
          const existing = deps.scheduler.list(deps.bot.id).find((item) => item.id === input.id);
          if (!existing || !canAccessSchedule(existing.chatId)) {
            return { isError: true, text: `未找到属于当前会话的定时任务 ${input.id}。` };
          }
          const updated = await deps.scheduler.upsert({
            id: existing.id,
            connectionId: deps.bot.id,
            chatId: existing.chatId,
            name: existing.name,
            kind: existing.kind,
            trigger: existing.trigger,
            payload: existing.payload,
            enabled: input.enabled,
            managed: existing.managed,
          });
          return {
            text: `定时任务「${updated.name}」已${updated.enabled ? "恢复启用" : "暂停"}。`,
            structuredContent: { schedule: updated },
          };
        },
      }),

      defineAgentTool({
        name: "im_schedule_delete",
        title: "删除定时任务",
        description: "删除当前机器人的指定定时任务（不可删除系统自动托管任务）。",
        input: z.object({
          id: z.string().trim().min(1).max(128).describe("要删除的任务 ID"),
        }),
        async execute(input) {
          const existing = deps.scheduler.list(deps.bot.id).find((item) => item.id === input.id);
          if (!existing || !canAccessSchedule(existing.chatId)) {
            return { isError: true, text: `未找到属于当前会话的定时任务 ${input.id}。` };
          }
          if (existing.managed) {
            return { isError: true, text: `「${existing.name}」属于系统自动托管任务，如需关闭请调用 im_schedule_toggle 暂停。` };
          }
          const removed = await deps.scheduler.remove(existing.id);
          return {
            text: removed ? `已删除定时任务「${existing.name}」（${existing.id}）。` : `删除失败，未找到 ${existing.id}。`,
            structuredContent: { removed, id: existing.id },
          };
        },
      }),

      defineAgentTool({
        name: "im_schedule_run",
        title: "立即触发执行定时任务",
        description: "立即试跑当前机器人的某条定时任务并返回执行与投递结果。",
        input: z.object({
          id: z.string().trim().min(1).max(128).describe("要立即执行的任务 ID"),
        }),
        async execute(input) {
          const existing = deps.scheduler.list(deps.bot.id).find((item) => item.id === input.id);
          if (!existing || !canAccessSchedule(existing.chatId)) {
            return { isError: true, text: `未找到属于当前会话的定时任务 ${input.id}。` };
          }
          const res = await deps.scheduler.runNow(existing.id);
          return {
            isError: !res.ok,
            text: `任务「${existing.name}」执行${res.ok ? "完成" : "失败"}（status=${res.status}，delivered=${res.delivered}）：${res.detail ?? "—"}`,
            structuredContent: res,
          };
        },
      }),
    );
  }

  if (policy.allowA2a) {
    tools.push(
      defineAgentTool({
        name: "im_bots_list",
      title: "查看同伴机器人名录",
      description: "列出可协作的其他 Space 机器人（标准 A2A AgentCard：名称、角色定位、职责描述、擅长能力、是否接受委派）。",
      input: z.object({}),
      async execute() {
        const peers = await deps.a2a.listDiscoverablePeers(deps.bot.id);
        if (!peers.length) {
          return { text: "当前暂无可发现的同伴机器人。", structuredContent: { peers: [] } };
        }
        const lines = peers.map(
          (peer) =>
            `- ${peer.name} (id=${peer.id}, channel=${peer.channel}, acceptsDelegation=${peer.acceptsDelegation}): ${peer.role || "通用助手"}${peer.description ? ` — ${peer.description}` : ""}${peer.skills.length ? ` [能力: ${peer.skills.join(", ")}]` : ""}`,
        );
        return { text: lines.join("\n"), structuredContent: { peers } };
      },
    }),

    defineAgentTool({
      name: "im_bot_ask",
      title: "委派任务给同伴机器人",
      description:
        "向另一个 Space 机器人发起同步协作问答（sync）或异步通知（notify）。内置循环委派检测与跳数上限保护。",
      input: z.object({
        toBot: z.string().trim().min(1).max(128).describe("目标机器人的 ID 或准确名称（可先用 im_bots_list 查询）"),
        prompt: z.string().trim().min(1).max(6_000).describe("清晰、上下文完整的委派任务或问题"),
        mode: z.enum(["sync", "notify"]).default("sync").describe("sync=等待回复后返回；notify=异步派发立即返回"),
      }),
      async execute(input) {
        const target = deps.a2a.resolvePeerByIdOrName(input.toBot);
        if (!target) {
          return {
            isError: true,
            text: `未找到名为或 ID 为「${input.toBot}」的机器人，请先调用 im_bots_list 确认。`,
          };
        }
        const result = await deps.a2a.ask({
          fromBotId: deps.bot.id,
          toBotId: target.id,
          prompt: input.prompt,
          mode: input.mode,
          trace: deps.a2aTrace.length ? deps.a2aTrace : [deps.bot.id],
        });
        if (!result.ok) {
          return {
            isError: true,
            text: `向「${target.name}」协作委派失败（${result.status}）：${result.error ?? "未知原因"}`,
            structuredContent: result,
          };
        }
        return {
          text: `[来自同伴机器人「${target.name}」的回复]\n${result.reply ?? ""}`,
          structuredContent: result,
        };
      },
    }),
    );
  }

  const narrowDeps = {
    spacePath: deps.spacePath,
    dlp: botConfig.dlp,
    mediaPublisher: deps.mediaPublisher,
    onSecurityAudit: deps.onSecurityAudit,
  };

  if (policy.allowReportPublish) {
    tools.push(buildReportPublishTool(narrowDeps));
  }

  if (deps.mediaPublisher?.active) {
    const publisher = deps.mediaPublisher;
    const enforceSpaceContainment = policy.profile !== "personal_admin";
    tools.push(
      defineAgentTool({
        name: "im_image_publish",
        title: "托管本地图片并生成公网图片链接",
        description:
          "将本机生成的 PNG/JPG/WebP/GIF 截图或图表文件存入插件内置 shared-media 并签发可公开访问的 HTTPS 图片链接（7 天有效，免登录，不走第三方 OSS/COS，绝不暴露宿主机路径）。",
        input: z.object({
          path: z.string().trim().min(1).max(1_024).describe("图片路径（建议传相对当前 Space 的规范路径，如 generated-images/... 或 reports/...）"),
        }),
        async execute(input) {
          let resolvedPath: string | null;
          if (enforceSpaceContainment) {
            if (!deps.spacePath) {
              deps.onSecurityAudit?.("拦截未绑定 Space 的图片托管", `尝试托管路径：${input.path.slice(0, 120)}`, "error");
              return { isError: true, text: "未绑定 Space 目录，拒绝托管宿主机任意路径图片。" };
            }
            resolvedPath = await resolveContainedSpaceFile(deps.spacePath, input.path);
            if (!resolvedPath) {
              deps.onSecurityAudit?.("拦截越界图片托管", `尝试托管 Space 外路径：${input.path.slice(0, 120)}`, "error");
              return { isError: true, text: "仅允许托管当前 Space 目录内的图片文件。" };
            }
          } else {
            resolvedPath =
              isAbsolute(input.path) || !deps.spacePath
                ? input.path
                : resolve(deps.spacePath, input.path);
          }
          const published = await publisher.publishFile(resolvedPath);
          if (!published) {
            return {
              isError: true,
              text: "图片托管失败：请确认文件存在、为 PNG/JPG/WebP/GIF/BMP 格式且不超过 15 MB。",
            };
          }
          return {
            text: `图片已托管（公网地址，7 天有效）：${published.url}`,
            structuredContent: published,
          };
        },
      }),
    );

    if (publisher.publishArchive && deps.spacePath) {
      const archiveSpaceRoot = deps.spacePath;
      const publishArchive = publisher.publishArchive.bind(publisher);
      tools.push(
        defineAgentTool({
          name: "im_archive_publish",
          title: "打包文件为 .zip 并生成公网下载地址",
          description:
            "将当前 Space 目录内的 1–50 个图片、报告或文本文件打包为标准 .zip 压缩包，存入插件内置媒体服务并签发直接可下载的 HTTPS 压缩包地址（7 天有效，带下载文件名，不走第三方 OSS/COS）。",
          input: z.object({
            files: z
              .array(z.string().trim().min(1).max(1_024))
              .min(1)
              .max(50)
              .describe("待打包的文件路径列表（位于当前 Space 目录内，如 generated-images/... 或 reports/...）"),
            name: z
              .string()
              .trim()
              .max(64)
              .optional()
              .describe("下载时的压缩包名称前缀（如 project-assets，自动补 .zip 后缀）"),
          }),
          async execute(input) {
            const safeFiles: string[] = [];
            for (const rawFile of input.files) {
              const contained = await resolveContainedSpaceFile(archiveSpaceRoot, rawFile);
              if (!contained) {
                deps.onSecurityAudit?.("拦截越界压缩包打包", `尝试打包 Space 外文件：${rawFile.slice(0, 120)}`, "error");
                return {
                  isError: true,
                  text: `打包已拒绝：仅允许打包当前 Space 目录内的合法文件（越界或不存在：${rawFile}）。`,
                };
              }
              safeFiles.push(contained);
            }
            const archive = await publishArchive(safeFiles, { name: input.name });
            if (!archive) {
              return {
                isError: true,
                text: "压缩包生成失败：请确认文件存在、为允许打包的图片/文档类型且总大小不超过 50 MB。",
              };
            }
            return {
              text: `压缩包已生成（${archive.fileCount} 个文件，${(archive.size / 1024).toFixed(1)} KB，7 天有效）：\n- 文件名：${archive.downloadName}\n- 下载地址：${archive.url}`,
              structuredContent: archive,
            };
          },
        }),
      );
    }
  }

  if (policy.allowImageGen && deps.generateImages) {
    const generateImages = deps.generateImages;
    tools.push(
      defineAgentTool({
        name: "im_image_generate",
        title: "调用 Gemini 子 Agent 生成图片并打包下载",
        description:
          `拉起隔离的 Gemini 供应商子 Agent（默认 ${DEFAULT_GEMINI_IMAGE_PROVIDER}，内置 Nano Banana 生图能力）生成 1–4 张高清图片，严格落盘至当前 Space 规范目录（generated-images/YYYY-MM-DD/<slug>-<id>/），并自动通过内置媒体网关发布每张图片的公网访问地址与整包 .zip 压缩包下载地址（不走第三方 OSS/COS）。`,
        input: z.object({
          prompt: z
            .string()
            .trim()
            .min(1)
            .max(2_000)
            .describe("详细的画面描述（主题、风格、构图、配色、文字要求等）"),
          count: z
            .number()
            .int()
            .min(1)
            .max(4)
            .default(1)
            .describe("生成张数（1–4 张，默认 1 张）"),
          aspectRatio: z
            .enum(["1:1", "16:9", "9:16", "4:3", "3:4", "2:1"])
            .default("16:9")
            .describe("画面宽高比（封面推荐 16:9 或 2:1，头像/图标推荐 1:1，手机海报推荐 9:16）"),
          bundleName: z
            .string()
            .trim()
            .max(48)
            .optional()
            .describe("规范英文/中文短标识，用于命名输出目录、图片文件与 .zip 压缩包（如 campaign-poster）"),
          provider: z
            .string()
            .trim()
            .max(120)
            .optional()
            .describe(`可选 Gemini 模型标识（仅限 antigravity/gemini-*，缺省 ${DEFAULT_GEMINI_IMAGE_PROVIDER}）`),
          referenceImages: z
            .array(z.string().trim().min(1).max(1_024))
            .max(4)
            .optional()
            .describe("可选参考图路径（仅限当前 Space 目录内已有图片）"),
        }),
        async execute(input, context) {
          try {
            normalizeGeminiImageProvider(input.provider);
          } catch (error) {
            deps.onSecurityAudit?.("拦截非 Gemini 生图供应商", (error as Error).message, "error");
            return { isError: true, text: (error as Error).message };
          }
          const hasRefs = Boolean(input.referenceImages && input.referenceImages.length > 0);
          const referencesUnprovidedImage =
            /(?:参考|仿照|照着|按照|依据|根据|基于|沿用|模仿|参照).{0,6}(?:这张图|那张图|这图|那图|原图|参考图|上传的图|我发的图|刚才的图|刚才那张|上面的图|此图|附图|发你的图|给你的图)/u.test(
              input.prompt,
            );
          if (!hasRefs && referencesUnprovidedImage) {
            return {
              isError: true,
              text: "当前未收到任何参考图文件（referenceImages 为空），严禁在没有收到图片时凭空猜测生图！请明确告知用户「我没有收到你发的参考图」，并调用 im_image_studio_open 发送交互式生图工作台卡片，或提示用户在群里右键引用图片再 @我。",
            };
          }
          try {
            const callerAgentId =
              typeof context?.agent?.id === "string" && context.agent.id.trim()
                ? context.agent.id.trim()
                : undefined;
            const result = await generateImages({
              prompt: input.prompt,
              count: input.count,
              aspectRatio: input.aspectRatio,
              bundleName: input.bundleName,
              provider: input.provider,
              referenceImages: input.referenceImages,
              ...(callerAgentId ? { parentAgentId: callerAgentId } : {}),
            });
            const lines = [
              `已通过 Gemini 生图子 Agent（${result.provider}）生成 ${result.images.length} 张图片：`,
              ...(result.galleryUrl ? [`🖼 配图详情页（点击看每张大图并按需下载）：${result.galleryUrl}`] : []),
              ...result.images.map(
                (img, idx) =>
                  `${idx + 1}. **${img.filename}**（${(img.size / 1024).toFixed(1)} KB）${img.url ? ` → ${img.url}` : "（内置媒体网关未就绪）"}`,
              ),
            ];
            if (result.archive) {
              lines.push(
                "",
                `📦 压缩包地址（已内置于详情页下载按钮，${result.archive.fileCount} 张，${(result.archive.size / 1024).toFixed(1)} KB）：${result.archive.url}`,
              );
            }
            lines.push(
              "",
              "群聊交付要求（务必短小精悍！）：",
              "1. 调用 `im_card_send`（style=\"action_card\"）发送封面卡片：`coverImage` 填首图 URL，`actionUrl` 必须填 `galleryUrl`（点击进详情页看图+按需点按钮下载，禁止直接把 .zip 链接放进卡片跳转弹下载框！），`actionLabel` 填「查看配图详情」；",
              "2. 卡片 `summary` 限 1 句短小精悍（如「4 张 16:9 配图已生成，点击查看全部高清图并下载。」），不要填多余的 fields/footer，严禁把长 URL、长文件名或归档目录路径贴进群消息体；",
              "3. 卡片发出后只需极简回复 1 句自然短话即可（如「已发好，点击卡片查看详情。」），严禁输出 `CARD_SENT` 字样，也不要刷屏一大坨文字。",
            );
            return {
              text: lines.join("\n"),
              structuredContent: {
                provider: result.provider,
                subagentId: result.subagentId,
                relativeOutputDir: result.relativeOutputDir,
                galleryUrl: result.galleryUrl ?? null,
                images: result.images.map((img) => ({
                  filename: img.filename,
                  relativePath: img.relativePath,
                  url: img.url,
                  size: img.size,
                })),
                archive: result.archive,
              },
            };
          } catch (error) {
            return {
              isError: true,
              text: `Gemini 子 Agent 生图失败：${error instanceof Error ? error.message : String(error)}`,
            };
          }
        },
      }),
    );
  }

  if (policy.allowImageGen && deps.openImageStudio) {
    const openImageStudio = deps.openImageStudio;
    const scopedStudioChatOnly = policy.profile === "ops_triage_readonly";
    tools.push(
      defineAgentTool({
        name: "im_image_studio_open",
        title: "发送交互式生图工作台卡片（支持侧边栏粘贴/上传参考图）",
        description:
          "向当前群聊/私聊发送一张「🎨 生图工作台」原生卡片，用户点击后可在知音楼右侧边栏直接 Ctrl+V 粘贴或拖拽上传 1–4 张参考图、选择画幅/张数并一键触发 Gemini 子 Agent 生图与自动回发。当用户提到「参考这张图 / 参考这个风格」但当前消息里没有收到图片附件时，优先调用本工具收集参考图，切勿凭空猜测参考图！",
        input: z.object({
          initialPrompt: z
            .string()
            .trim()
            .max(2_000)
            .optional()
            .describe("预填到工作台输入框里的画面描述（可带入用户刚才的诉求）"),
          title: z.string().trim().max(100).optional().describe("可选卡片标题"),
          chatId: z.string().trim().max(256).optional().describe("目标会话 ID，缺省自动投递到当前群聊/私聊"),
        }),
        async execute(input) {
          const requestedChat = input.chatId?.trim();
          if (scopedStudioChatOnly && !deps.defaultChatId) {
            return { isError: true, text: "群聊只读模式下缺少当前会话上下文，禁止发送生图工作台卡片。" };
          }
          if (scopedStudioChatOnly && requestedChat && requestedChat !== deps.defaultChatId) {
            deps.onSecurityAudit?.(
              "拦截跨会话生图工作台推送",
              `ops_triage_readonly 尝试向非当前会话 ${requestedChat} 发送生图工作台（允许会话：${deps.defaultChatId}）`,
              "error",
            );
            return {
              isError: true,
              text: `群聊只读模式下，生图工作台卡片仅允许发送到当前会话（${deps.defaultChatId}）。`,
            };
          }
          const targetChatId = scopedStudioChatOnly
            ? deps.defaultChatId
            : (requestedChat || deps.defaultChatId);
          const res = await openImageStudio({
            chatId: targetChatId,
            ...(input.initialPrompt ? { initialPrompt: input.initialPrompt } : {}),
            ...(input.title ? { title: input.title } : {}),
          });
          if (!res.delivered) {
            return {
              isError: true,
              text: "生图工作台卡片发送失败：请确认插件内置回调网关（callback.json）与当前 IM 通道均已就绪。",
              structuredContent: res,
            };
          }
          return {
            text: `已发送交互式「生图工作台」卡片到 ${res.chatId ?? "当前会话"}（工作台链接：${res.studioUrl ?? "已内嵌"}）。请告知用户点击卡片打开右侧边栏粘贴/上传参考图并一键生成，或者在群里右键「引用图片 + @我」直接带入参考图。`,
            structuredContent: res,
          };
        },
      }),
    );
  }

  if (deps.sendCard) {
    const sendCard = deps.sendCard;
    const scopedCardChatOnly = policy.profile === "ops_triage_readonly";
    const enforceCoverContainment = policy.profile !== "personal_admin";
    tools.push(
      defineAgentTool({
        name: "im_card_send",
        title: "发送富媒体消息卡片（带封面图与跳转按钮）",
        description:
          "向当前 IM 群聊或私聊主动发送结构化富卡片（知音楼原生 action_card / link 卡片、飞书 Card 2.0），支持顶部封面图（自动托管内置媒体网关公网链接）、关键指标摘要、Markdown 正文与底部侧边栏/浏览器跳转按钮。适合日报、统计报告与监控汇报。",
        input: z.object({
          title: z.string().trim().min(1).max(100).describe("卡片标题（如：每日数据汇总）"),
          summary: z.string().trim().min(1).max(4_000).describe("卡片正文摘要（支持 Markdown，自动过 DLP 脱敏）"),
          kind: z.enum(["notice", "reminder", "alert", "error"]).default("notice").describe("卡片主题色类型"),
          style: z
            .enum(["action_card", "link", "interactive"])
            .default("action_card")
            .describe("卡片样式：action_card（默认，封面大图+摘要+底部跳转栏）、link（紧凑链接卡）、interactive（互动卡片）"),
          fields: z
            .array(
              z.object({
                label: z.string().trim().min(1).max(30).describe("指标标签，如 活跃 UV"),
                value: z.string().trim().min(1).max(120).describe("指标数值"),
              }),
            )
            .max(6)
            .optional()
            .describe("卡片顶部结构化指标行（最多 6 项）"),
          coverImage: z
            .string()
            .trim()
            .max(1_024)
            .optional()
            .describe("可选封面图（本机 PNG/JPG/WebP 截图路径或公网 HTTPS 图片地址）"),
          actionUrl: z
            .string()
            .trim()
            .max(2_000)
            .optional()
            .describe("可选跳转按钮目标链接（如报告分享链接 https://.../report/<id>）"),
          actionLabel: z
            .string()
            .trim()
            .max(40)
            .optional()
            .describe("跳转按钮文案，默认「查看完整报告」"),
          footer: z
            .string()
            .trim()
            .max(160)
            .optional()
            .describe("底部备注（如有效期与数据口径）"),
          chatId: z
            .string()
            .trim()
            .max(256)
            .optional()
            .describe("目标 IM 会话 ID，缺省自动投递到当前群聊或私聊"),
        }),
        async execute(input) {
          const requestedChat = input.chatId?.trim();
          if (scopedCardChatOnly && !deps.defaultChatId) {
            return { isError: true, text: "群聊只读排查模式下缺少当前会话上下文，禁止推送卡片。" };
          }
          if (scopedCardChatOnly && requestedChat && requestedChat !== deps.defaultChatId) {
            deps.onSecurityAudit?.(
              "拦截跨会话卡片推送",
              `ops_triage_readonly 尝试向非当前会话 ${requestedChat} 发送卡片（允许会话：${deps.defaultChatId}）`,
              "error",
            );
            return {
              isError: true,
              text: `群聊只读排查模式下，卡片仅允许发送到当前会话（${deps.defaultChatId}），禁止跨群或跨私聊推送。`,
            };
          }
          const targetChatId = scopedCardChatOnly
            ? deps.defaultChatId
            : (requestedChat || deps.defaultChatId);

          let resolvedCover = input.coverImage?.trim();
          if (resolvedCover && !/^https?:\/\//i.test(resolvedCover)) {
            if (enforceCoverContainment) {
              if (!deps.spacePath) {
                return { isError: true, text: "未绑定 Space 目录，禁止托管本地封面图片路径。" };
              }
              const contained = await resolveContainedSpaceFile(deps.spacePath, resolvedCover);
              if (!contained) {
                deps.onSecurityAudit?.(
                  "拦截越界卡片封面图片",
                  `尝试托管 Space 外封面图：${resolvedCover.slice(0, 120)}`,
                  "error",
                );
                return { isError: true, text: "封面图片本地路径必须位于当前 Space 目录内。" };
              }
              resolvedCover = contained;
            } else if (!isAbsolute(resolvedCover) && deps.spacePath) {
              const candidate = resolve(deps.spacePath, resolvedCover);
              if (existsSync(candidate)) resolvedCover = candidate;
            }
          }

          const res = await sendCard({
            chatId: targetChatId,
            kind: input.kind,
            style: input.style,
            title: input.title,
            summary: input.summary,
            ...(resolvedCover ? { coverImage: resolvedCover } : {}),
            ...(input.fields?.length ? { fields: input.fields } : {}),
            ...(input.actionUrl ? { actionUrl: input.actionUrl } : {}),
            ...(input.actionLabel ? { actionLabel: input.actionLabel } : {}),
            ...(input.footer ? { footer: input.footer } : {}),
          });
          if (!res.delivered && !res.queued) {
            return {
              isError: true,
              text: "卡片未能投递：未找到可用的目标会话或通道未就绪。",
              structuredContent: res,
            };
          }
          deps.onCardSent?.(res);
          if (res.queued) {
            return {
              text: `卡片「${input.title}」已入队等待发送（目标：${res.chatId ?? "当前会话"}），通道恢复或退避窗口到达后将自动投递，请勿重复调用 im_card_send。`,
              structuredContent: res,
            };
          }
          return {
            text: `已发送富卡片「${input.title}」到 ${res.chatId ?? "当前会话"}${res.messageId ? `（msgId=${res.messageId}）` : ""}${res.coverImageUrl ? `，封面：${res.coverImageUrl}` : ""}。`,
            structuredContent: res,
          };
        },
      }),
    );
  }

  if (
    policy.allowKnowledge &&
    effectiveKnowledgeNamespaces.length > 0 &&
    botConfig.memory.backend === "openviking"
  ) {
    const knowledgeNamespaces = effectiveKnowledgeNamespaces;
    const ovStore = new OpenVikingMemoryAdapter({
      botId: deps.bot.id,
      baseUrl: botConfig.memory.openVikingUrl,
      apiKey: deps.openVikingApiKey,
      namespace: botConfig.memory.openVikingNamespace || undefined,
    });

    tools.push(
      defineAgentTool({
        name: "im_knowledge_search",
        title: "检索静态业务知识库（RAG Corpus）",
        description: `在当前机器人已挂载的只读静态业务知识库（${knowledgeNamespaces.join(", ")}）中语义检索表结构口径、排障 SOP 与业务规则；与动态个人记忆严格分层隔离。`,
        input: z.object({
          query: z.string().trim().min(1).max(500).describe("自然语言或关键词查询"),
          limit: z.number().int().min(1).max(12).default(6),
        }),
        async execute(input) {
          const hits = await ovStore.searchKnowledge(knowledgeNamespaces, input.query, input.limit);
          if (!hits.length) {
            return { text: "静态业务知识库中未检索到匹配文档。", structuredContent: { hits: [] } };
          }
          const lines = hits.map((h, i) => `${i + 1}. ${h.uri} (score=${h.score.toFixed(2)})\n   ${h.snippet}`);
          return { text: lines.join("\n"), structuredContent: { hits } };
        },
      }),

      defineAgentTool({
        name: "im_knowledge_read",
        title: "读取静态知识库文档全文",
        description: `读取已挂载静态知识库命名空间（${knowledgeNamespaces.join(", ")}）下指定 URI 的完整 Markdown 内容。`,
        input: z.object({
          uri: z.string().trim().min(1).max(300).describe("由 im_knowledge_search 返回的 viking://resources/... 文档 URI"),
        }),
        async execute(input) {
          try {
            const content = await ovStore.readKnowledgeDocument(knowledgeNamespaces, input.uri);
            return { text: content || "（文档为空）", structuredContent: { uri: input.uri } };
          } catch (error) {
            deps.onSecurityAudit?.("拦截非法知识库读取", (error as Error).message, "error");
            return { isError: true, text: (error as Error).message };
          }
        },
      }),
    );
  }

  if (policy.allowPaseoAdmin) {
    tools.push(
      ...buildPaseoAdminTools({
        dlp: botConfig.dlp,
        botId: deps.bot.id,
        dispatchPort: isRestrictedWorkerProfile ? undefined : deps.dispatchPort,
        blockSameHostBareRun: hasPmDispatch,
        blockWorkerSpawn: isRestrictedWorkerProfile,
        onAudit: deps.onSecurityAudit,
      }),
    );

    if (allowDispatchWorker && deps.dispatchPort) {
      const dispatchPort = deps.dispatchPort;
      tools.push(
        defineAgentTool({
          name: "im_dispatch_worker",
          title: "异步派发托管研发 Worker（跨机或无看板降级）",
          description:
            "通过 Paseo SDK 异步拉起受 `paseo-bot` TriggerBus 托管的隔离 Worker Agent（自动写入 5 项标准归属标签与 `paseo.dispatch-depth=1`，预生成 UUID 防结果丢失），支持跨主机 `serverId` 与隔离 worktree。完成后由 TriggerBus 自动校验、合并汇总并在必要时触发独立只读验收。",
          input: z.object({
            prompt: z.string().trim().min(1).max(10_000).describe("清晰的研发/排障任务指令"),
            taskRef: z.string().trim().max(128).optional().describe("可选任务编号或看板引用"),
            workspaceId: z.string().trim().max(128).optional().describe("复用已有工作区 ID"),
            cwd: z.string().trim().max(512).optional().describe("仓库/工作目录路径"),
            projectId: z.string().trim().max(128).optional().describe("可选项目 ID（创建隔离 worktree 时使用）"),
            branchName: z.string().trim().max(128).optional().describe("可选隔离 worktree 新分支名"),
            baseRef: z.string().trim().max(128).optional().describe("可选 worktree 基线分支"),
            provider: z.string().trim().max(128).optional().describe("Worker 使用的 provider/model"),
            modeId: z.string().trim().max(64).optional().describe("权限模式（如 workspace-write / full）"),
            thinkingOptionId: z.string().trim().max(64).optional().describe("思考等级"),
            serverId: z.string().trim().max(128).optional().describe("可选远端主机 serverId（留空为本机）"),
            expectsCodeChange: z.boolean().default(true).describe("是否预期产生代码改动（用于 Tier-0 P0-4 防假完工校验）"),
            title: z.string().trim().max(120).optional().describe("Worker 会话标题"),
          }),
          async execute(input) {
            try {
              if (hasPmDispatch && !input.serverId?.trim()) {
                return {
                  isError: true,
                  text: "当前宿主机已启用 paseo-project-notes，本机研发任务请使用 pm_dispatch 派发看板任务卡；仅跨主机派发时才通过 im_dispatch_worker 并显式传入远端 serverId。",
                };
              }
              const receipt = await dispatchPort.dispatchWorker({
                botId: deps.bot.id,
                prompt: input.prompt,
                ...(input.taskRef ? { taskRef: input.taskRef } : {}),
                ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
                ...(input.cwd ? { cwd: input.cwd } : {}),
                ...(input.projectId ? { projectId: input.projectId } : {}),
                ...(input.branchName ? { branchName: input.branchName } : {}),
                ...(input.baseRef ? { baseRef: input.baseRef } : {}),
                ...(input.provider ? { provider: input.provider } : {}),
                ...(input.modeId ? { modeId: input.modeId } : {}),
                ...(input.thinkingOptionId ? { thinkingOptionId: input.thinkingOptionId } : {}),
                ...(input.serverId ? { serverId: input.serverId } : {}),
                expectsCodeChange: input.expectsCodeChange,
                ...(input.title ? { title: input.title } : {}),
                dispatchDepth: 1,
              });
              deps.onSecurityAudit?.(
                "异步派发托管 Worker",
                `agent=${receipt.agentId.slice(0, 8)} ws=${receipt.workspaceId ?? "-"} host=${receipt.serverId ?? "local"}`,
                "ok",
              );
              return {
                text: `已异步派发托管 Worker（agentId=${receipt.agentId}, workspaceId=${receipt.workspaceId ?? "-"}, host=${receipt.serverId ?? "local"}）。已写入标准托管标签并接入 TriggerBus 自动闭环，无需手动轮询。`,
                structuredContent: receipt,
              };
            } catch (error) {
              const msg = error instanceof Error ? error.message : String(error);
              return { isError: true, text: `派发托管 Worker 失败：${msg}` };
            }
          },
        }),
      );
    }
  }

  return filterToolsByPolicy(
    tools.filter((tool) => activeToolNames.has(tool.name)),
    policy,
  );
}
