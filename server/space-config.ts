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
import { resolveEffectiveToolPolicy } from "./tool-policy.ts";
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

/** Render human- and LLM-readable `TOOLS.md` prompt from structured `capabilities.json`. */
export function renderToolsMarkdown(botName: string, raw: SpaceCapabilitiesConfig): string {
  const cfg = spaceCapabilitiesSchema.parse(raw);
  const lines: string[] = [
    `# ${botName} · 能力配置与工具指引`,
    "",
    "> 本文件由 Bot Console 根据同目录 `capabilities.json` 自动生成。你可以随时直接读取本文件或 `capabilities.json` 获取完整配置后再决定行动步骤。",
    "",
    "## 内置运行时能力",
  ];

  const builtins: string[] = [];
  if (cfg.builtin.memory) {
    builtins.push("- **长期记忆**：可使用 `im_memory_search` / `im_memory_save` / `im_memory_forget` 检索和沉淀私域长期记忆。");
  }
  if (cfg.builtin.scheduler) {
    builtins.push("- **定时任务**：可使用 `im_schedule_create` / `im_schedule_list` / `im_schedule_update` / `im_schedule_toggle` / `im_schedule_delete` / `im_schedule_run` 全生命周期管理提醒与定时任务。");
  }
  if (cfg.builtin.a2a) {
    builtins.push("- **同伴协作（A2A）**：可使用 `im_bots_list` 发现同伴机器人，并通过 `im_bot_ask` 委派专业问题。");
  }
  if (cfg.builtin.knowledge && cfg.knowledgeNamespaces.length > 0) {
    builtins.push(
      `- **静态知识库检索**：可使用 \`im_knowledge_search\` / \`im_knowledge_read\` 检索已挂载的只读知识域（${cfg.knowledgeNamespaces.map((ns) => `\`${ns}\``).join("、")}）。`,
    );
  }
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
      toolsMarkdown: renderToolsMarkdown(botName, capabilities),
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
    toolsMarkdown = renderToolsMarkdown(botName, capabilities);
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
  const toolsMarkdown = renderToolsMarkdown(botName, capabilities);

  await atomicWrite(join(normalized, CAPABILITIES_JSON_FILE), capabilities);
  await writeFile(join(normalized, TOOLS_MD_FILE), toolsMarkdown, "utf8");

  return {
    spacePath: normalized,
    capabilities,
    toolsMarkdown,
  };
}
