/**
 * Paseo Project / Workspace / Plugin / Agent Management Tools (`im_paseo_*`).
 *
 * Anti-NIH architecture:
 *   Delegates directly to the official `paseo` CLI (`--json` structured output,
 *   argument arrays via `execFile`, zero shell string interpolation).
 *   Strictly gated by `bot.toolPolicy.allowPaseoAdmin` (enabled only for owner
 *   personal bots, physically unavailable to untrusted group bots).
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { defineAgentTool, type AgentToolDefinition } from "@getpaseo/plugin/server";
import { z } from "zod";
import type { BotDlpConfig } from "../shared/config.ts";
import { redactOutboundText } from "./dlp.ts";
import type { DispatchPort } from "./spi.ts";

const execFileAsync = promisify(execFile);
const PASEO_CLI_TIMEOUT_MS = 45_000;
const MAX_TEXT_CHARS = 18_000;

export interface PaseoCliRunner {
  (args: readonly string[], timeoutMs?: number): Promise<{ stdout: string; stderr: string }>;
}

const defaultRunner: PaseoCliRunner = async (args, timeoutMs = PASEO_CLI_TIMEOUT_MS) => {
  const res = await execFileAsync("paseo", [...args], {
    timeout: timeoutMs,
    maxBuffer: 4 * 1024 * 1024,
  });
  return { stdout: String(res.stdout ?? ""), stderr: String(res.stderr ?? "") };
};

function parseJsonSafe<T>(raw: string, fallback: T): T {
  const trimmed = raw.trim();
  if (!trimmed) return fallback;
  try {
    return JSON.parse(trimmed) as T;
  } catch {
    return fallback;
  }
}

function truncate(text: string, limit = MAX_TEXT_CHARS): string {
  return text.length > limit ? `${text.slice(0, limit)}\n…（已截断）` : text;
}

export interface PaseoProjectSummary {
  projectId: string;
  name: string;
  kind?: string;
  path?: string;
}

export interface PaseoPluginSummary {
  id: string;
  name?: string;
  description?: string;
  path?: string;
  enabled?: boolean;
  required?: boolean;
  status?: string;
}

export interface PaseoAgentSummary {
  id: string;
  shortId?: string;
  name?: string;
  provider?: string;
  status?: string;
  cwd?: string;
  workspaceId?: string | null;
  updatedAt?: string;
  waitingOn?: number;
}

export interface PaseoOverviewSnapshot {
  projects: PaseoProjectSummary[];
  plugins: PaseoPluginSummary[];
  agents: PaseoAgentSummary[];
  fetchedAt: string;
}

/** Collect a unified live snapshot of Paseo projects, plugins, and active agents. */
export async function fetchPaseoOverview(runner: PaseoCliRunner = defaultRunner): Promise<PaseoOverviewSnapshot> {
  const [projRes, plugRes, agentRes] = await Promise.all([
    runner(["project", "ls", "--json"]).catch(() => ({ stdout: "[]", stderr: "" })),
    runner(["plugin", "ls", "--json"]).catch(() => ({ stdout: "[]", stderr: "" })),
    runner(["ls", "--json"]).catch(() => ({ stdout: "[]", stderr: "" })),
  ]);

  const projects = parseJsonSafe<PaseoProjectSummary[]>(projRes.stdout, []);
  const plugins = parseJsonSafe<PaseoPluginSummary[]>(plugRes.stdout, []);
  const agents = parseJsonSafe<PaseoAgentSummary[]>(agentRes.stdout, []);

  return {
    projects: Array.isArray(projects) ? projects : [],
    plugins: Array.isArray(plugins) ? plugins : [],
    agents: Array.isArray(agents) ? agents : [],
    fetchedAt: new Date().toISOString(),
  };
}

export async function runPaseoPluginControl(
  input: {
    action: "list" | "logs" | "init" | "reload" | "enable" | "disable" | "install";
    pluginId?: string;
    directory?: string;
    source?: string;
  },
  runner: PaseoCliRunner = defaultRunner,
): Promise<{ ok: boolean; output: string; data?: unknown }> {
  let args: string[];
  switch (input.action) {
    case "list":
      args = ["plugin", "ls", "--json"];
      break;
    case "logs":
      if (!input.pluginId) throw new Error("action=logs 需要提供 pluginId。");
      args = ["plugin", "logs", input.pluginId];
      break;
    case "init":
      if (!input.directory) throw new Error("action=init 需要提供目标目录 directory。");
      args = ["plugin", "init", input.directory];
      break;
    case "reload":
      if (!input.pluginId) throw new Error("action=reload 需要提供 pluginId。");
      args = ["plugin", "reload", input.pluginId];
      break;
    case "enable":
      if (!input.pluginId) throw new Error("action=enable 需要提供 pluginId。");
      args = ["plugin", "enable", input.pluginId];
      break;
    case "disable":
      if (!input.pluginId) throw new Error("action=disable 需要提供 pluginId。");
      args = ["plugin", "disable", input.pluginId];
      break;
    case "install":
      if (!input.source) throw new Error("action=install 需要提供 source（目录/Git/包名）。");
      args = ["plugin", "install", input.source];
      break;
  }

  const res = await runner(args);
  const combined = (res.stdout || res.stderr || "OK").trim();
  const parsed = input.action === "list" ? parseJsonSafe(res.stdout, null) : undefined;
  return { ok: true, output: truncate(combined), ...(parsed !== undefined ? { data: parsed } : {}) };
}

export interface PaseoAdminToolDeps {
  dlp: BotDlpConfig;
  botId?: string;
  dispatchPort?: DispatchPort;
  /** When true (paseo-project-notes enabled on same host AND session qualifies for pm_dispatch), refuse bare local `im_paseo_agent(action=run)` bypassing Kanban. */
  blockSameHostBareRun?: boolean;
  /** When true (restricted profile like `ops_triage_readonly` / `standard`), hard-block worker spawning via `im_paseo_agent(action=run)` regardless of `paseo-project-notes`. */
  blockWorkerSpawn?: boolean;
  runner?: PaseoCliRunner;
  onAudit?: (title: string, summary: string, status?: "ok" | "error" | "info") => void;
}

export function buildPaseoAdminTools(deps: PaseoAdminToolDeps): AgentToolDefinition[] {
  const runner = deps.runner ?? defaultRunner;

  const sanitize = async (text: string): Promise<string> => {
    // Owner personal bots may legitimately see their own project paths, so keep redactHostPaths=false here while always redacting secrets.
    const res = await redactOutboundText(truncate(text), {
      enabled: deps.dlp.enabled,
      redactSecrets: true,
      redactHostPaths: false,
      redactPii: deps.dlp.redactPii,
    });
    return res.text;
  };

  return [
    defineAgentTool({
      name: "im_paseo_overview",
      title: "总览 Paseo 项目、插件与活跃智能体",
      description:
        "一次性获取当前 Paseo 宿主机上已注册的项目列表、全部插件运行状态以及活跃/等待中的研发 Agent 进展。",
      input: z.object({}),
      async execute() {
        const snap = await fetchPaseoOverview(runner);
        const lines: string[] = [
          `【Paseo 项目（${snap.projects.length}）】`,
          ...snap.projects.map((p) => `- ${p.name} (${p.projectId}) · ${p.path ?? "-"}`),
          "",
          `【Paseo 插件（${snap.plugins.length}）】`,
          ...snap.plugins.map(
            (p) =>
              `- ${p.name || p.id} (${p.id}) · status=${p.status ?? "unknown"} · enabled=${Boolean(p.enabled)}`,
          ),
          "",
          `【活跃智能体（${snap.agents.length}）】`,
          ...snap.agents.slice(0, 20).map(
            (a) =>
              `- [${a.status ?? "unknown"}] ${a.shortId || a.id.slice(0, 8)} · ${a.provider ?? "-"} · ${(a.name || "未命名").slice(0, 60)}`,
          ),
        ];
        return { text: await sanitize(lines.join("\n")), structuredContent: snap };
      },
    }),

    defineAgentTool({
      name: "im_paseo_project",
      title: "管理 Paseo 项目注册表",
      description: "列出、注册本地仓库为 Paseo 项目，或重命名现有 Paseo 项目（仅限授权个人机器人）。",
      input: z.object({
        action: z.enum(["list", "create", "rename"]).describe("list=列出；create=注册项目路径；rename=重命名"),
        path: z.string().trim().max(512).optional().describe("action=create 时的本地项目目录路径"),
        projectId: z.string().trim().max(128).optional().describe("action=rename 时的项目 ID"),
        name: z.string().trim().max(120).optional().describe("action=rename 时的新名称"),
      }),
      async execute(input) {
        try {
          let args: string[];
          if (input.action === "list") {
            args = ["project", "ls", "--json"];
          } else if (input.action === "create") {
            if (!input.path) return { isError: true, text: "action=create 需要提供项目目录 path。" };
            args = ["project", "create", input.path];
          } else {
            if (!input.projectId || !input.name) {
              return { isError: true, text: "action=rename 需要提供 projectId 与 name。" };
            }
            args = ["project", "rename", input.projectId, input.name];
          }
          const res = await runner(args);
          deps.onAudit?.("Paseo 项目操作", `${input.action} ${input.projectId || input.path || ""}`.trim(), "ok");
          return { text: await sanitize(res.stdout || res.stderr || "操作成功") };
        } catch (error) {
          const err = error as { stderr?: string; message?: string };
          return { isError: true, text: await sanitize(`Paseo 项目操作失败：${err.stderr || err.message}`) };
        }
      },
    }),

    defineAgentTool({
      name: "im_paseo_workspace",
      title: "管理 Paseo 工作区",
      description: "列出工作区、为项目/插件创建本地或隔离 worktree 工作区、查看详情或归档工作区。",
      input: z.object({
        action: z.enum(["list", "create", "inspect", "archive"]),
        workspaceId: z.string().trim().max(128).optional().describe("inspect / archive 时必填"),
        isolation: z.enum(["local", "worktree"]).default("worktree").describe("create 时隔离方式"),
        cwd: z.string().trim().max(512).optional().describe("create 时的仓库路径"),
        newBranch: z.string().trim().max(128).optional().describe("worktree branch-off 新分支名"),
        baseBranch: z.string().trim().max(128).optional().describe("基线分支，如 origin/main 或 main"),
        branch: z.string().trim().max(128).optional().describe("checkout-branch 已有分支名"),
      }),
      async execute(input) {
        try {
          let args: string[];
          if (input.action === "list") {
            args = ["workspace", "ls", "--json"];
          } else if (input.action === "inspect") {
            if (!input.workspaceId) return { isError: true, text: "action=inspect 需要提供 workspaceId。" };
            args = ["workspace", "inspect", input.workspaceId, "--json"];
          } else if (input.action === "archive") {
            if (!input.workspaceId) return { isError: true, text: "action=archive 需要提供 workspaceId。" };
            args = ["workspace", "archive", input.workspaceId];
          } else {
            args = ["workspace", "create", "--isolation", input.isolation, "--json"];
            if (input.cwd) args.push("--path", input.cwd);
            if (input.isolation === "worktree") {
              if (input.newBranch) {
                args.push("--mode", "branch-off", "--new-branch", input.newBranch);
                if (input.baseBranch) args.push("--base", input.baseBranch);
              } else if (input.branch) {
                args.push("--mode", "checkout-branch", "--branch", input.branch);
              }
            }
          }
          const res = await runner(args);
          deps.onAudit?.("Paseo 工作区操作", `${input.action} ${input.workspaceId || input.newBranch || ""}`.trim(), "ok");
          return { text: await sanitize(res.stdout || res.stderr || "操作成功") };
        } catch (error) {
          const err = error as { stderr?: string; message?: string };
          return { isError: true, text: await sanitize(`Paseo 工作区操作失败：${err.stderr || err.message}`) };
        }
      },
    }),

    defineAgentTool({
      name: "im_paseo_plugin",
      title: "创建与管理 Paseo 插件",
      description:
        "列出全部 Paseo 插件、查看插件运行日志、使用官方脚手架 init 初始化新插件、install 安装本地插件、reload 热重载或 enable/disable 启停插件。",
      input: z.object({
        action: z.enum(["list", "logs", "init", "reload", "enable", "disable", "install"]),
        pluginId: z.string().trim().max(128).optional().describe("logs / reload / enable / disable 时必填"),
        directory: z.string().trim().max(512).optional().describe("init 新建插件目录路径"),
        source: z.string().trim().max(512).optional().describe("install 安装源（本地目录/Git/npm）"),
      }),
      async execute(input) {
        try {
          const res = await runPaseoPluginControl(input, runner);
          deps.onAudit?.("Paseo 插件管理", `${input.action} ${input.pluginId || input.directory || input.source || ""}`.trim(), "ok");
          return { text: await sanitize(res.output), structuredContent: res.data ? { plugins: res.data } : undefined };
        } catch (error) {
          const err = error as { stderr?: string; message?: string };
          return { isError: true, text: await sanitize(`Paseo 插件操作失败：${err.stderr || err.message}`) };
        }
      },
    }),

    defineAgentTool({
      name: "im_paseo_agent",
      title: "派发与跟踪 Paseo 研发智能体",
      description:
        "在指定项目/插件工作区启动新研发 Agent、给已有 Agent 发送追问指令、查看任务状态/最新日志、或中断/归档 Agent，协助持续推进插件与项目进展。",
      input: z.object({
        action: z.enum(["list", "run", "send", "inspect", "logs", "stop", "archive"]),
        agentId: z.string().trim().max(128).optional().describe("send / inspect / logs / stop / archive 时必填"),
        workspaceId: z.string().trim().max(128).optional().describe("run 时绑定的目标工作区 ID"),
        provider: z.string().trim().max(128).optional().describe("run 时使用的 provider/model（如 anthropic/claude-sonnet-4-5）"),
        mode: z.string().trim().max(64).optional().describe("run 时的权限模式（如 full / full-access）"),
        prompt: z.string().trim().max(8_000).optional().describe("run 或 send 时的任务指令"),
        behavior: z.enum(["steer", "queue", "interrupt"]).optional().describe("send 时若 Agent 运行中的处理策略"),
      }),
      async execute(input) {
        try {
          let args: string[];
          switch (input.action) {
            case "list":
              args = ["ls", "--json"];
              break;
            case "inspect":
              if (!input.agentId) return { isError: true, text: "action=inspect 需要提供 agentId。" };
              args = ["inspect", input.agentId, "--json"];
              break;
            case "logs":
              if (!input.agentId) return { isError: true, text: "action=logs 需要提供 agentId。" };
              args = ["logs", input.agentId];
              break;
            case "stop":
              if (!input.agentId) return { isError: true, text: "action=stop 需要提供 agentId。" };
              args = ["stop", input.agentId];
              break;
            case "archive":
              if (!input.agentId) return { isError: true, text: "action=archive 需要提供 agentId。" };
              args = ["archive", input.agentId];
              break;
            case "send":
              if (!input.agentId || !input.prompt) {
                return { isError: true, text: "action=send 需要提供 agentId 与 prompt。" };
              }
              args = ["send", input.agentId];
              if (input.behavior) args.push("--behavior", input.behavior);
              args.push(input.prompt);
              break;
            case "run": {
              if (!input.prompt) return { isError: true, text: "action=run 需要提供任务 prompt。" };
              if (deps.blockWorkerSpawn) {
                deps.onAudit?.(
                  "拦截受限档位派发 Worker",
                  "受限权限档位（ops_triage_readonly / standard）禁止通过 im_paseo_agent(action=run) 启动新 Worker",
                  "error",
                );
                return {
                  isError: true,
                  text: "当前机器人权限档位受限（ops_triage_readonly / standard），严禁通过 im_paseo_agent(action=run) 派发或启动新 Worker。",
                };
              }
              if (deps.blockSameHostBareRun) {
                deps.onAudit?.(
                  "拦截绕过看板裸派活",
                  "宿主机已启用 paseo-project-notes，拒绝 im_paseo_agent(action=run)",
                  "error",
                );
                return {
                  isError: true,
                  text: "当前宿主机已启用 paseo-project-notes 看板插件，禁止绕过看板直接通过 im_paseo_agent(action=run) 裸派发本机 Worker；请改用 pm_dispatch 创建任务卡并派发隔离工作区（跨主机派发请使用 im_dispatch_worker 并显式指定远端 serverId）。",
                };
              }
              // Prefer non-blocking SDK DispatchPort when available (eliminates 45s CLI wait timeout).
              if (deps.dispatchPort && deps.botId) {
                const receipt = await deps.dispatchPort.dispatchWorker({
                  botId: deps.botId,
                  prompt: input.prompt,
                  ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
                  ...(input.provider ? { provider: input.provider } : {}),
                  ...(input.mode ? { modeId: input.mode } : {}),
                });
                deps.onAudit?.(
                  "Paseo Agent 异步派发",
                  `run(sdk) agent=${receipt.agentId.slice(0, 8)} ws=${receipt.workspaceId ?? "-"}`,
                  "ok",
                );
                return {
                  text: await sanitize(
                    `已异步拉起托管研发 Agent（agentId=${receipt.agentId}, workspaceId=${receipt.workspaceId ?? "-"}），TriggerBus 将自动跟踪闭环。`,
                  ),
                  structuredContent: receipt,
                };
              }
              args = ["run", "--no-wait", "--json"];
              if (input.provider) args.push("--provider", input.provider);
              if (input.mode) args.push("--mode", input.mode);
              if (input.workspaceId) args.push("--workspace", input.workspaceId);
              args.push(input.prompt);
              break;
            }
          }
          const res = await runner(args);
          deps.onAudit?.("Paseo Agent 调度", `${input.action} ${input.agentId || input.workspaceId || ""}`.trim(), "ok");
          return { text: await sanitize(res.stdout || res.stderr || "操作成功") };
        } catch (error) {
          const err = error as { stderr?: string; message?: string };
          return { isError: true, text: await sanitize(`Paseo Agent 操作失败：${err.stderr || err.message}`) };
        }
      },
    }),
  ];
}
