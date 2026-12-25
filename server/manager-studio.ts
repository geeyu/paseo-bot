/**
 * Rich outbound card sending, Gemini Image Subagent orchestration, and
 * interactive sidebar Image Studio session/job coordinator extracted from `Manager`.
 */
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { LRUCache } from "lru-cache";
import type { Connection } from "../shared/config.ts";
import { resolveBotConfig } from "../shared/config.ts";
import { UserFacingError } from "../shared/errors.ts";
import type { OutboundCard } from "../shared/model.ts";
import { normalizeChannelTarget } from "./channels/errors.ts";
import { redactOutboundText } from "./dlp.ts";
import type {
  StudioGeneratePayload,
  StudioJobSnapshot,
  StudioSessionRecord,
  StudioSessionSpec,
} from "./image-studio.ts";
import {
  resolveContainedSpaceFile,
  runGeminiImageSubagent,
  type GenerateImageSubagentInput,
  type GenerateImageSubagentResult,
  type ImageSubagentDeps,
} from "./image-subagent.ts";
import { decodeDataImageUri } from "./media/markdown-images.ts";
import type { MediaPublisher } from "./media/publisher-types.ts";
import type { PaseoApi } from "./paseo-types.ts";
import { connectionRoot } from "./paths.ts";
import type { Registry } from "./registry.ts";
import type { RuntimeDb } from "./runtime-db.ts";
import type { SendCardToolInput, SendCardToolResult } from "./tools.ts";

export interface StudioCallbackGateway extends MediaPublisher {
  readonly publicBaseUrl: string | null;
  registerStudioSession(spec: StudioSessionSpec): { token: string; url: string; expiresAt: number } | null;
}

export interface ManagerStudioDeps {
  registry: Registry;
  runtimeDb: RuntimeDb;
  callbackServer: StudioCallbackGateway;
  signal: AbortSignal;
  daemon: () => Promise<PaseoApi>;
  requireSpacePath: (id: string) => Promise<{ connection: Connection; spacePath: string }>;
  resolveSpacePath: (connection: Connection) => Promise<string | null>;
  resolveTargetChatIdForSchedule: (connection: Connection, explicitChatId: string | null) => string | null;
  deliverOutboundText: (
    connection: Connection,
    explicitChatId: string | null,
    rawText: string,
    card?: OutboundCard,
    options?: { source?: "card" | "studio"; sourceId?: string; sourceName?: string; dedupeKey?: string },
  ) => Promise<{
    delivered: boolean;
    queued?: boolean;
    chatId: string | null;
    messageId?: string;
    uncertain?: boolean;
    error?: string;
  }>;
  paseoUrlForAgent: (agentId?: string | null) => string | undefined;
  makeLogger: (connection: Connection) => (level: "info" | "warn" | "error", message: string) => void;
  emitChange: (reason: string, connectionId?: string | null) => void;
}

export class ManagerStudioService {
  private readonly deps: ManagerStudioDeps;
  private readonly studioJobs = new LRUCache<string, StudioJobSnapshot>({ max: 100 });

  constructor(deps: ManagerStudioDeps) {
    this.deps = deps;
  }

  clearJobs(): void {
    this.studioJobs.clear();
  }

  async sendBotCard(
    input: { id: string } & Omit<SendCardToolInput, "chatId"> & { chatId?: string | null },
  ): Promise<SendCardToolResult> {
    const connection = this.deps.registry.get(input.id);
    if (!connection) throw new UserFacingError("机器人不存在。");
    const botCfg = resolveBotConfig(connection.bot);
    const spacePath = await this.deps.resolveSpacePath(connection).catch(() => botCfg.spacePath ?? null);

    let coverImageUrl: string | undefined;
    let coverImagePath: string | undefined;
    const rawCover = input.coverImage?.trim();
    if (rawCover) {
      if (/^https?:\/\//i.test(rawCover)) {
        coverImageUrl = rawCover;
      } else {
        const enforceSpace = botCfg.toolPolicy.profile !== "personal_admin";
        let candidate: string | null = null;
        if (enforceSpace) {
          if (!spacePath) {
            throw new UserFacingError("当前机器人未绑定 Space 目录，无法读取本地封面图。");
          }
          candidate =
            (await resolveContainedSpaceFile(spacePath, rawCover)) ??
            (await resolveContainedSpaceFile(join(connectionRoot(connection.id), "media"), rawCover));
          if (!candidate) {
            throw new UserFacingError("封面图路径必须位于当前机器人的 Space 目录内。");
          }
        } else {
          candidate = isAbsolute(rawCover) || !spacePath ? rawCover : resolve(spacePath, rawCover);
        }
        if (candidate && existsSync(candidate)) {
          const published = await this.deps.callbackServer.publishFile(candidate).catch(() => null);
          if (published?.url) {
            coverImageUrl = published.url;
          } else {
            coverImagePath = candidate;
          }
        }
      }
    }

    const rawActionUrl = input.actionUrl?.trim();
    const safeActionUrl = rawActionUrl && /^(?:https?|paseo):\/\//i.test(rawActionUrl) ? rawActionUrl : undefined;
    if (rawActionUrl && !safeActionUrl) {
      throw new UserFacingError("卡片跳转链接仅支持 https://、http:// 或 paseo:// 协议。");
    }

    const safeTitle = (await redactOutboundText(input.title, botCfg.dlp)).text;
    const safeSubtitle = input.subtitle ? (await redactOutboundText(input.subtitle, botCfg.dlp)).text : undefined;
    const safeFooter = input.footer ? (await redactOutboundText(input.footer, botCfg.dlp)).text : undefined;
    const safeSummary = (await redactOutboundText(input.summary, botCfg.dlp)).text;
    const safeFields = input.fields
      ? await Promise.all(
          input.fields.slice(0, 6).map(async (f) => ({
            label: (await redactOutboundText(f.label, botCfg.dlp)).text,
            value: (await redactOutboundText(f.value, botCfg.dlp)).text,
          })),
        )
      : undefined;

    const card: OutboundCard = {
      kind: input.kind ?? "notice",
      style: input.style ?? "action_card",
      title: safeTitle,
      ...(safeSubtitle ? { subtitle: safeSubtitle } : {}),
      ...(coverImageUrl ? { coverImageUrl } : {}),
      ...(coverImagePath ? { coverImagePath } : {}),
      ...(safeFields?.length ? { fields: safeFields } : {}),
      ...(safeActionUrl
        ? {
            actionUrl: safeActionUrl,
            actionLabel: input.actionLabel?.trim() || "查看完整报告",
          }
        : {}),
      ...(safeFooter ? { footer: safeFooter } : {}),
    };

    const normalizedChatId = normalizeChannelTarget(connection.channel, input.chatId);
    const delivery = await this.deps.deliverOutboundText(connection, normalizedChatId, safeSummary, card, {
      source: "card",
      sourceName: safeTitle.slice(0, 80),
    });
    const queued = Boolean(delivery.queued) && !delivery.uncertain;
    const deliveredOk = (Boolean(delivery.delivered) || queued) && !delivery.uncertain;
    this.deps.runtimeDb.record({
      botId: connection.id,
      kind: "im_out",
      title: queued ? `富卡片已入队等待发送：${safeTitle.slice(0, 48)}` : `发送富卡片：${safeTitle.slice(0, 48)}`,
      summary: `${delivery.chatId ?? "未送达"} · ${safeSummary.slice(0, 140)}`,
      status: deliveredOk ? "ok" : "error",
    });
    this.deps.emitChange("card_sent", connection.id);
    return {
      delivered: deliveredOk,
      ...(delivery.queued !== undefined ? { queued } : {}),
      chatId: delivery.chatId,
      messageId: delivery.messageId ?? null,
      coverImageUrl: coverImageUrl ?? null,
    };
  }

  async generateBotImages(
    input: { id: string } & GenerateImageSubagentInput,
    hooks?: { onProgress?: ImageSubagentDeps["onProgress"] },
  ): Promise<GenerateImageSubagentResult> {
    const { connection, spacePath } = await this.deps.requireSpacePath(input.id);
    const result = await runGeminiImageSubagent(connection, spacePath, input, {
      daemon: this.deps.daemon,
      mediaPublisher: this.deps.callbackServer,
      allowedRefDirs: [join(connectionRoot(connection.id), "media")],
      paseoUrlForAgent: this.deps.paseoUrlForAgent,
      onProgress: hooks?.onProgress,
      signal: this.deps.signal,
      log: this.deps.makeLogger(connection),
    });
    this.deps.runtimeDb.record({
      botId: connection.id,
      kind: "a2a",
      title: `Gemini 子 Agent 生图完成（${result.images.length} 张）`,
      summary: `${result.provider} · ${result.relativeOutputDir}${result.archive ? ` · ${result.archive.downloadName}` : ""}`,
      status: "ok",
      agentId: result.subagentId,
    });
    this.deps.emitChange("images_generated", connection.id);
    return result;
  }

  async openBotImageStudio(input: {
    id: string;
    chatId?: string | null;
    initialPrompt?: string;
    title?: string;
  }): Promise<{ delivered: boolean; chatId: string | null; messageId: string | null; studioUrl: string | null }> {
    const connection = this.deps.registry.get(input.id);
    if (!connection) throw new UserFacingError("机器人不存在。");
    if (!this.deps.callbackServer.active) {
      throw new UserFacingError("公网回调与媒体服务未就绪（请先配置 callback.json 的 publicBaseUrl），无法打开生图工作台。");
    }
    const explicitChatId = normalizeChannelTarget(connection.channel, input.chatId);
    const resolvedChatId = this.deps.resolveTargetChatIdForSchedule(connection, explicitChatId);
    const targetChatId = normalizeChannelTarget(connection.channel, resolvedChatId);
    if (!targetChatId) {
      return { delivered: false, chatId: null, messageId: null, studioUrl: null };
    }
    const session = this.deps.callbackServer.registerStudioSession({
      botId: connection.id,
      botName: connection.name,
      chatId: targetChatId,
      ...(input.initialPrompt?.trim() ? { initialPrompt: input.initialPrompt.trim() } : {}),
    });
    if (!session) {
      throw new UserFacingError("无法生成生图工作台会话地址。");
    }

    const title = input.title?.trim() || `🎨 ${connection.name} · 生图工作台`;
    const shortPrompt = input.initialPrompt?.trim().slice(0, 60) ?? "";
    const summary = shortPrompt
      ? `侧边栏上传参考图并生成配图（已预填：${shortPrompt}${input.initialPrompt!.trim().length > 60 ? "…" : ""}）。`
      : "点击下方在侧边栏粘贴或上传参考图，生成后自动回发本群。";

    const delivery = await this.deps.deliverOutboundText(
      connection,
      targetChatId,
      summary,
      {
        kind: "notice",
        style: "action_card",
        title,
        actionUrl: session.url,
        actionLabel: "打开生图工作台",
      },
      {
        source: "studio",
        sourceId: session.token,
        sourceName: title,
      },
    );
    const deliveredOk = (Boolean(delivery.delivered) || Boolean(delivery.queued)) && !delivery.uncertain;

    this.deps.runtimeDb.record({
      botId: connection.id,
      kind: "im_out",
      title: "发送交互式生图工作台卡片",
      summary: `${targetChatId} · ${session.url}`,
      status: deliveredOk ? "ok" : "error",
    });
    return {
      delivered: deliveredOk,
      chatId: delivery.chatId,
      messageId: delivery.messageId ?? null,
      studioUrl: session.url,
    };
  }

  async handleStudioGenerate(
    session: StudioSessionRecord,
    payload: StudioGeneratePayload,
  ): Promise<{ jobId: string; status: "running" }> {
    const { connection, spacePath } = await this.deps.requireSpacePath(session.botId);
    const jobId = `st_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const startedAt = Date.now();

    const savedRefPaths: string[] = [];
    if (payload.references.length > 0) {
      const now = new Date();
      const dateDir = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
      const refsDir = resolve(spacePath, "generated-images", "refs", dateDir, jobId);
      await mkdir(refsDir, { recursive: true, mode: 0o700 });
      for (let i = 0; i < payload.references.length; i += 1) {
        const decoded = decodeDataImageUri(payload.references[i]!.dataUri);
        if (!decoded) continue;
        const dest = join(refsDir, `ref-${String(i + 1).padStart(2, "0")}${decoded.ext}`);
        await writeFile(dest, decoded.buffer, { mode: 0o600 });
        savedRefPaths.push(dest);
      }
    }

    const job: StudioJobSnapshot = {
      jobId,
      token: session.token,
      botId: connection.id,
      chatId: session.chatId,
      status: "running",
      phase: "saving_refs",
      phaseMessage: "正在保存参考图并连接 Paseo…",
      startedAt,
      elapsedMs: 0,
    };
    this.studioJobs.set(jobId, job);

    const updateJob = (patch: Partial<StudioJobSnapshot>) => {
      const current = this.studioJobs.get(jobId) ?? job;
      this.studioJobs.set(jobId, { ...current, ...patch, elapsedMs: Date.now() - startedAt });
    };

    void (async () => {
      try {
        const studioUrl = this.deps.callbackServer.publicBaseUrl
          ? `${this.deps.callbackServer.publicBaseUrl}/studio/${session.token}`
          : undefined;
        const result = await this.generateBotImages(
          {
            id: connection.id,
            prompt: payload.prompt,
            count: payload.count,
            aspectRatio: payload.aspectRatio,
            bundleName: payload.bundleName,
            visibleInPaseo: payload.visibleInPaseo !== false,
            ...(studioUrl ? { studioUrl } : {}),
            ...(savedRefPaths.length ? { referenceImages: savedRefPaths } : {}),
          },
          {
            onProgress: (ev) => {
              updateJob({
                phase: ev.phase,
                phaseMessage: ev.message,
                ...(ev.subagentId ? { subagentId: ev.subagentId } : {}),
                ...(ev.provider ? { provider: ev.provider } : {}),
                ...(ev.paseoUrl ? { paseoUrl: ev.paseoUrl } : {}),
              });
            },
          },
        );
        const paseoUrl = this.deps.paseoUrlForAgent(result.subagentId);
        updateJob({
          phase: "delivering",
          phaseMessage: "正在回发配图卡片到群聊…",
          subagentId: result.subagentId,
          provider: result.provider,
          ...(paseoUrl ? { paseoUrl } : {}),
        });
        const finishedAt = Date.now();
        const firstUrl = result.images.find((img) => img.url)?.url ?? undefined;
        const galleryUrl = result.galleryUrl ?? undefined;
        const shortName = payload.bundleName?.trim().slice(0, 22);
        const cardTitle = shortName
          ? `🎨 ${shortName}（${result.images.length} 张）`
          : `🎨 生图完成（${result.images.length} 张）`;
        const metaParts = [
          payload.aspectRatio,
          savedRefPaths.length ? `已融合 ${savedRefPaths.length} 张参考图` : null,
        ].filter(Boolean);
        const conciseBody = `${metaParts.join(" · ")}，点击查看全部高清图并按需下载。`;
        const targetJumpUrl = galleryUrl ?? firstUrl ?? result.archive?.url;

        const replyChatId = normalizeChannelTarget(connection.channel, session.chatId) ?? session.chatId;
        let delivery: {
          delivered: boolean;
          queued?: boolean;
          chatId: string | null;
          messageId?: string;
          uncertain?: boolean;
          error?: string;
        };
        try {
          delivery = await this.deps.deliverOutboundText(
            connection,
            replyChatId,
            conciseBody,
            {
              kind: "notice",
              style: "action_card",
              title: cardTitle,
              ...(firstUrl ? { coverImageUrl: firstUrl } : {}),
              ...(targetJumpUrl
                ? {
                    actionUrl: targetJumpUrl,
                    actionLabel: galleryUrl ? "查看配图详情" : "查看高清原图",
                  }
                : {}),
            },
            {
              source: "studio",
              sourceId: jobId,
              sourceName: cardTitle,
              dedupeKey: `studio:${session.token}:${jobId}`,
            },
          );
        } catch (err) {
          delivery = {
            delivered: false,
            chatId: replyChatId,
            error: err instanceof Error ? err.message : String(err),
          };
        }
        const deliveredOk = (Boolean(delivery.delivered) || Boolean(delivery.queued)) && !delivery.uncertain;

        this.deps.runtimeDb.record({
          botId: connection.id,
          kind: "im_out",
          title: deliveredOk
            ? `回发配图卡片（${result.images.length} 张）`
            : `回发配图卡片失败（${result.images.length} 张）`,
          summary: deliveredOk
            ? `${replyChatId} · msg=${delivery.messageId ?? "-"} · ${galleryUrl ?? firstUrl ?? ""}`.trim()
            : `${replyChatId} · ${delivery.error || (delivery.uncertain ? "送达结果不确定" : "投递未送达")}`.trim(),
          status: deliveredOk ? "ok" : "error",
          agentId: result.subagentId,
          durationMs: finishedAt - startedAt,
        });
        this.deps.emitChange("activity", connection.id);

        updateJob({
          status: "done",
          phase: "done",
          phaseMessage: deliveredOk ? "生成完成，已同步配图卡片到群聊" : "生成完成（回发群聊卡片失败，可直接在当前页下载）",
          subagentId: result.subagentId,
          provider: result.provider,
          ...(paseoUrl ? { paseoUrl } : {}),
          finishedAt,
          elapsedMs: finishedAt - startedAt,
          cardDelivered: deliveredOk,
          messageId: delivery.messageId ?? null,
          result: {
            provider: result.provider,
            relativeOutputDir: result.relativeOutputDir,
            galleryUrl: result.galleryUrl ?? null,
            images: result.images.map(({ filename, relativePath, url, size }) => ({
              filename,
              relativePath,
              url,
              size,
            })),
            archive: result.archive,
          },
        });
      } catch (error) {
        const finishedAt = Date.now();
        updateJob({
          status: "error",
          phase: "error",
          phaseMessage: "生成失败",
          finishedAt,
          elapsedMs: finishedAt - startedAt,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    })();

    return { jobId, status: "running" };
  }

  getStudioJobStatus(session: StudioSessionRecord, jobId: string): StudioJobSnapshot | null {
    const job = this.studioJobs.get(jobId);
    if (!job || job.token !== session.token) return null;
    if (job.status === "running") {
      return { ...job, elapsedMs: Date.now() - job.startedAt };
    }
    return job;
  }
}
