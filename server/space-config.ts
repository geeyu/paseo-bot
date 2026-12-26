/**
 * Space-driven Capability & Prompt Generator (`capabilities.json` + `TOOLS.md`).
 *
 * First-principles separation:
 *   - `paseo-bot` core config (`connections.json`) only holds essential transport,
 *     admission policy, Space path, and model profile.
 *   - Bot Console edits each bot's extensible capabilities, external tool/CLI/Skill
 *     instructions, knowledge namespaces, and decision prompts here inside the bot's
 *     own Space directory (`capabilities.json` + rendered `TOOLS.md`).
 *   - At session open, `paseo-bot` reads `capabilities.json` and injects `TOOLS.md`
 *     so the bot understands what tools/information sources exist and decides how to act.
 */
import { existsSync, readFileSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  emptySpaceCapabilities,
  spaceCapabilitiesSchema,
  type BotConfig,
  type SpaceCapabilitiesConfig,
} from "../shared/config.ts";
import { resolveOrchestrationPolicy } from "../shared/orchestration-policy.ts";
import { resolveEffectiveToolCatalog, resolveEffectiveToolPolicy } from "./tool-policy.ts";
import { atomicWrite } from "./files.ts";

export const CAPABILITIES_JSON_FILE = "capabilities.json";
export const TOOLS_MD_FILE = "TOOLS.md";

const CATEGORY_LABELS: Record<string, string> = {
  data: "数据与日志",
  doc: "文档与知识",
  ops: "运维与发布",
  workflow: "工作流与协作",
  custom: "自定义工具",
};

export interface ToolsMarkdownRuntimeHints {
  hasSpacePath?: boolean;
  hasMediaPublisher?: boolean;
  hasSendCard?: boolean;
  hasGenerateImages?: boolean;
  hasOpenImageStudio?: boolean;
  hasPaseoAdmin?: boolean;
  hasKnowledgeDeps?: boolean;
}

/** Render human- and LLM-readable `TOOLS.md` prompt from structured `capabilities.json` intersected with `botConfig`. */
export function renderToolsMarkdown(
  botName: string,
  raw: SpaceCapabilitiesConfig,
  botConfig?: BotConfig | null,
  runtimeHints?: ToolsMarkdownRuntimeHints,
): string {
  const cfg = spaceCapabilitiesSchema.parse(raw);
  const catalog = resolveEffectiveToolCatalog({
    bot: botConfig ?? undefined,
    spaceCaps: cfg,
    hasSpacePath: runtimeHints?.hasSpacePath ?? true,
    hasMediaPublisher: runtimeHints?.hasMediaPublisher ?? true,
    hasSendCard: runtimeHints?.hasSendCard ?? true,
    hasGenerateImages: runtimeHints?.hasGenerateImages ?? true,
    hasOpenImageStudio: runtimeHints?.hasOpenImageStudio ?? true,
    hasPaseoAdmin: runtimeHints?.hasPaseoAdmin ?? true,
    hasKnowledgeDeps: runtimeHints?.hasKnowledgeDeps ?? true,
  });

  const lines: string[] = [
    `# ${botName} · 能力配置与工具指引`,
    "",
    "> 本文件由 Bot Console 根据同目录 `capabilities.json` 与机器人安全策略交集自动生成。你可以随时直接读取本文件或 `capabilities.json` 获取完整配置后再决定行动步骤。",
    "",
    "## 内置运行时能力",
  ];

  const builtins = catalog.groups.map((group) => `- **${group.title}**：${group.description}`);
  if (!builtins.length) {
    builtins.push("- 当前未启用额外内置扩展工具，仅执行常规对话与 Space 内文件协作。");
  }
  lines.push(...builtins);

  const activeGuides = cfg.toolGuides.filter((g) => g.enabled);
  if (activeGuides.length > 0) {
    lines.push("", "## 配置的外部工具、Skill 与数据源指引");
    for (const guide of activeGuides) {
      const cat = CATEGORY_LABELS[guide.category] ?? guide.category;
      lines.push("", `### ${guide.name}（${cat}）`);
      if (guide.whenToUse.trim()) {
        lines.push(`- **何时使用**：${guide.whenToUse.trim()}`);
      }
      if (guide.instructions.trim()) {
        lines.push("- **调用与获取信息方式**：");
        for (const row of guide.instructions.trim().split(/\r?\n/)) {
          lines.push(`  ${row}`);
        }
      }
      if (guide.guardrails.trim()) {
        lines.push(`- **安全红线**：${guide.guardrails.trim()}`);
      }
    }
  }

  if (catalog.policy.profile === "personal_admin" || cfg.orchestration) {
    const orch = resolveOrchestrationPolicy(cfg.orchestration);
    lines.push(
      "",
      "## 管家编排与多端调度指引（SOP）",
      `- **编排档位**：\`${orch.preset}\`（静默超时 ${orch.silentTimeoutMin} 分钟、最大自动催工 ${orch.maxNudges} 次、P1 合并窗口 ${orch.coalesceWindowSec} 秒、小时配额 ${orch.hourlyP1Quota} 条、高风险阈值 >=${orch.highRiskFilesThreshold} 文件或 >=${orch.highRiskLinesThreshold} 行）。`,
      "- **显式豁免「Antigravity 例外」说明**：你是 Paseo 宿主机常驻个人管家（负责跨项目/跨主机研发派单与统一交付），执行多项目研发或并行任务时**不受纯对话场景「Antigravity 例外」限制**——同机有看板工具 `pm_dispatch` 时优先调用 `pm_dispatch` 派发隔离工作区 Worker，使任务卡与托管闭环同步落地；跨主机或未安装看板插件时使用已注入的异步托管派活工具。",
      "- **零轮询事件驱动闭环**：派发完成后立即返回等待即可，`paseo-bot` 单点 `TriggerBus` 会基于 `agent.turn.after` 与 Tier-0 门禁自动处理完工汇总、假完工催修与高风险独立只读验收。",
      "- **P0 硬红线**：严禁对存在未提交改动或未合并提交的脏工作区执行自动归档（`archiveDirtySpace` 物理禁止设为 auto）；遇到 `NEED_HUMAN` 或等待审批状态必须交由人类确认。",
    );
  }

  if (cfg.extraPrompt.trim()) {
    lines.push("", "## 附加决策与执行提示词", "", cfg.extraPrompt.trim());
  }

  lines.push("");
  return lines.join("\n");
}

/** Build fallback defaults seeded from effective `bot.toolPolicy` / `bot.knowledge` when `capabilities.json` does not exist yet. */
export function defaultCapabilitiesFromBotConfig(bot?: BotConfig | null): SpaceCapabilitiesConfig {
  if (!bot) return emptySpaceCapabilities();
  const effective = resolveEffectiveToolPolicy(bot);
  return spaceCapabilitiesSchema.parse({
    version: 1,
    builtin: {
      memory: bot.memory.enabled && effective.allowMemory,
      scheduler: effective.allowScheduler,
      a2a: effective.allowA2a,
      knowledge: bot.knowledge.enabled && effective.allowKnowledge,
    },
    knowledgeNamespaces: effective.allowKnowledge ? [...bot.knowledge.namespaces] : [],
    toolGuides: [],
    extraPrompt: "",
  });
}

/** Synchronously read `capabilities.json` if present in Space (for `agent.open.before` hook). */
export function readSpaceCapabilitiesSync(spaceRoot: string | null): SpaceCapabilitiesConfig | null {
  if (!spaceRoot?.trim()) return null;
  const filePath = join(resolve(spaceRoot), CAPABILITIES_JSON_FILE);
  if (!existsSync(filePath)) return null;
  try {
    const raw = JSON.parse(readFileSync(filePath, "utf8")) as unknown;
    return spaceCapabilitiesSchema.parse(raw);
  } catch {
    return null;
  }
}

/** Read Space capability config + rendered `TOOLS.md` (falls back gracefully to bot config defaults). */
export async function readSpaceCapabilities(
  spaceRoot: string | null,
  botName: string,
  legacyBotConfig?: BotConfig | null,
): Promise<{
  spacePath: string | null;
  exists: boolean;
  capabilities: SpaceCapabilitiesConfig;
  toolsMarkdown: string;
}> {
  if (!spaceRoot?.trim()) {
    const capabilities = defaultCapabilitiesFromBotConfig(legacyBotConfig);
    return {
      spacePath: null,
      exists: false,
      capabilities,
      toolsMarkdown: renderToolsMarkdown(botName, capabilities, legacyBotConfig),
    };
  }
  const normalized = resolve(spaceRoot);
  const jsonPath = join(normalized, CAPABILITIES_JSON_FILE);
  const mdPath = join(normalized, TOOLS_MD_FILE);
  let exists = false;
  let capabilities = defaultCapabilitiesFromBotConfig(legacyBotConfig);

  if (existsSync(jsonPath)) {
    try {
      const parsed = JSON.parse(await readFile(jsonPath, "utf8")) as unknown;
      capabilities = spaceCapabilitiesSchema.parse(parsed);
      exists = true;
    } catch {
      exists = false;
    }
  }

  let toolsMarkdown = "";
  if (existsSync(mdPath)) {
    toolsMarkdown = await readFile(mdPath, "utf8").catch(() => "");
  }
  if (!toolsMarkdown.trim()) {
    toolsMarkdown = renderToolsMarkdown(botName, capabilities, legacyBotConfig);
  }

  return {
    spacePath: normalized,
    exists,
    capabilities,
    toolsMarkdown,
  };
}

/** Atomically save `capabilities.json` and regenerate `TOOLS.md` inside the Bot's Space directory. */
export async function saveSpaceCapabilities(
  spaceRoot: string,
  botName: string,
  input: SpaceCapabilitiesConfig,
  botConfig?: BotConfig | null,
): Promise<{
  spacePath: string;
  capabilities: SpaceCapabilitiesConfig;
  toolsMarkdown: string;
}> {
  const normalized = resolve(spaceRoot);
  await mkdir(normalized, { recursive: true });
  const capabilities = spaceCapabilitiesSchema.parse({
    ...input,
    version: 1,
    updatedAt: new Date().toISOString(),
  });
  const toolsMarkdown = renderToolsMarkdown(botName, capabilities, botConfig);

  await atomicWrite(join(normalized, CAPABILITIES_JSON_FILE), capabilities);
  await writeFile(join(normalized, TOOLS_MD_FILE), toolsMarkdown, "utf8");

  return {
    spacePath: normalized,
    capabilities,
    toolsMarkdown,
  };
}
