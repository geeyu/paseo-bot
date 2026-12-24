/**
 * Deterministic, narrowly scoped native Paseo tools:
 *   - `im_report_publish`: Self-contained HTML report → DLP redaction → built-in gateway `/report/<id>` share
 *
 * Every boundary is enforced in deterministic TypeScript code (not prompt text).
 * Domain-specific external CLIs/databases belong in each bot's own Space
 * `capabilities.json` → `TOOLS.md` rather than hardcoding them into the plugin.
 */
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { defineAgentTool, type AgentToolDefinition } from "@getpaseo/plugin/server";
import { z } from "zod";
import type { BotDlpConfig } from "../shared/config.ts";
import type { MediaPublisher } from "./media/publisher-types.ts";
import { redactOutboundText } from "./dlp.ts";
import { validateReportHtml, validateReportSlug } from "./tool-policy.ts";

const MAX_OUTPUT_CHARS = 24_000;

export interface NarrowToolDeps {
  spacePath: string | null;
  dlp: BotDlpConfig;
  mediaPublisher?: MediaPublisher | null;
  onSecurityAudit?: (title: string, summary: string, status?: "ok" | "error" | "info") => void;
}

function truncateText(text: string, maxChars = MAX_OUTPUT_CHARS): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}\n…（结果已截断，原始长度 ${text.length} 字符）`;
}

function formatDateStamp(): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}${m}${d}`;
}

/** Build strictly scoped single-file HTML report publisher (fully self-contained built-in hosting). */
export function buildReportPublishTool(deps: NarrowToolDeps): AgentToolDefinition {
  const TTL_MS: Record<"1h" | "6h" | "24h" | "72h", number> = {
    "1h": 3_600_000,
    "6h": 6 * 3_600_000,
    "24h": 24 * 3_600_000,
    "72h": 72 * 3_600_000,
  };

  return defineAgentTool({
    name: "im_report_publish",
    title: "发布脱敏单页 HTML 报告",
    description:
      "将自包含单文件 HTML 报告写入当前机器人专属 reports/ 目录，经 DLP 脱敏校验后通过插件内置媒体网关发布只读分享链接（支持 1h/6h/24h/72h 有效期，无需外部托管服务）。",
    input: z.object({
      slug: z.string().trim().min(2).max(48).describe("简短英文标识（如 daily-summary）"),
      title: z.string().trim().min(1).max(80).describe("报告标题"),
      html: z.string().min(20).max(2_000_000).describe("完整自包含 HTML 文档源码"),
      ttl: z.enum(["1h", "6h", "24h", "72h"]).default("24h").describe("临时分享有效期，默认 24h"),
    }),
    async execute(input) {
      if (!deps.spacePath) {
        return { isError: true, text: "当前机器人未配置专属 Space 目录，无法发布报告。" };
      }
      let safeSlug: string;
      try {
        safeSlug = validateReportSlug(input.slug);
      } catch (error) {
        return { isError: true, text: (error as Error).message };
      }
      const htmlCheck = validateReportHtml(input.html);
      if (!htmlCheck.ok) {
        deps.onSecurityAudit?.("拦截不合规 HTML 报告", htmlCheck.reason, "error");
        return { isError: true, text: htmlCheck.reason };
      }

      const sanitized = await redactOutboundText(input.html, deps.dlp);
      const fileName = `report-${formatDateStamp()}-${safeSlug}.html`;
      const reportsDir = resolve(deps.spacePath, "reports");
      const filePath = join(reportsDir, fileName);

      try {
        await mkdir(reportsDir, { recursive: true, mode: 0o700 });
        await writeFile(filePath, sanitized.text, { encoding: "utf8", mode: 0o600 });

        if (deps.mediaPublisher?.active && deps.mediaPublisher.publishReport) {
          const published = await deps.mediaPublisher.publishReport(sanitized.text, {
            title: input.title,
            slug: safeSlug,
            ttlMs: TTL_MS[input.ttl],
          });
          if (published?.url) {
            const expiresIso = new Date(published.expiresAt).toISOString();
            deps.onSecurityAudit?.("已发布单页报告", `${fileName} (ttl=${input.ttl}, dlp=${sanitized.redacted})`, "ok");
            return {
              text: `报告已发布（单页分享，有效期 ${input.ttl}${sanitized.redacted ? "，已自动 DLP 脱敏" : ""}）：\n${published.url}`,
              structuredContent: {
                fileName,
                shareUrl: published.url,
                expiresAt: expiresIso,
                dlpRedacted: sanitized.redacted,
              },
            };
          }
        }

        deps.onSecurityAudit?.("已保存本地单页报告", `${fileName} (未配置公网回调基址)`, "info");
        return {
          text: `报告已脱敏归档至本地 ${filePath}（如需签发公网访问链接，请配置插件 callback.json 的 publicBaseUrl）。`,
          structuredContent: {
            fileName,
            shareUrl: null,
            expiresAt: null,
            dlpRedacted: sanitized.redacted,
          },
        };
      } catch (error) {
        const err = error as { stderr?: string; message?: string };
        const msg = await redactOutboundText(err.stderr || err.message || "发布失败", deps.dlp);
        return { isError: true, text: `报告发布失败：${truncateText(msg.text, 1_500)}` };
      }
    },
  });
}
