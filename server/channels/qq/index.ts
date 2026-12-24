/**
 * Route-A QQ Open Platform channel adapter backed directly by the official
 * `@tencent-connect/qqbot-nodejs` SDK (MIT): WebSocket gateway with heartbeat
 * and RESUME, token auto-refresh, C2C typing/streaming, and media upload.
 */
import { mkdir, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import type { QQBotInboundMessage, ReplyTarget, StreamSession } from "@tencent-connect/qqbot-nodejs";
import { LRUCache } from "lru-cache";
import { CHANNEL_SPECS } from "../../../shared/channels.ts";
import type { Connection } from "../../../shared/config.ts";
import { UserFacingError } from "../../../shared/errors.ts";
import type {
  ChannelCapabilities,
  NormalizedMedia,
  NormalizedMessage,
  OutboundMedia,
  OutboundText,
  SendResult,
} from "../../../shared/model.ts";
import { atomicWrite, readJson, WriteChain } from "../../files.ts";
import { splitChunks } from "../../format/chunks.ts";
import { extractMarkdownImages, formatFallbackCardText, materializeExtractedImages } from "../card-renderer.ts";
import { defaultConfigure, requireFields } from "../configure.ts";
import { createPersistentDeduper } from "../middleware.ts";
import { loadPackage } from "../runtime-loader.ts";
import type { AdapterContext, ChannelAdapter, ChannelDefinition } from "../types.ts";

export type QqConnection = Extract<Connection, { channel: "qq" }>;

/** Minimal structural subset of `@tencent-connect/qqbot-nodejs`'s `QQBot` (enables clean DI in tests). */
export interface QqBotLike {
  api: { getToken(): Promise<string> };
  on(event: "message", handler: (ctx: unknown, msg: QQBotInboundMessage) => void | Promise<void>): unknown;
  on(event: "error", handler: (err: unknown) => void): unknown;
  start(signal?: AbortSignal): Promise<void>;
  stop(): void;
  sendText(target: ReplyTarget, content: string): Promise<{ id?: string }>;
  sendImage(
    target: ReplyTarget,
    source: { localPath: string },
    opts?: { content?: string },
  ): Promise<{ message?: { id?: string } }>;
  sendFile(
    target: ReplyTarget,
    source: { localPath: string },
    opts?: { fileName?: string; content?: string },
  ): Promise<{ message?: { id?: string } }>;
  sendTyping(target: ReplyTarget): Promise<unknown>;
  openStream(opts: { target: ReplyTarget }): StreamSession;
}

export interface QqAdapterDeps {
  createBot?: (opts: { appId: string; appSecret: string; accountId: string }) => Promise<QqBotLike>;
  fetchImpl?: typeof fetch;
}

type QqBotPkg = typeof import("@tencent-connect/qqbot-nodejs");

const MAX_CHUNK_CHARS = 3_800;
const SEEN_TTL_MS = 24 * 60 * 60_000;
const SEEN_CAP = 1_000;

interface PeerMeta {
  target: ReplyTarget;
  updatedAt: number;
}

export class QqAdapter implements ChannelAdapter {
  readonly channel = "qq" as const;
  readonly capabilities: ChannelCapabilities = {
    progress: "typing",
    markdown: "custom",
    uploadImage: true,
    uploadFile: true,
    reactions: false,
    typing: true,
    maxChunkChars: MAX_CHUNK_CHARS,
    threads: false,
  };
  readonly remembersOwnMessages = true;

  private readonly ctx: AdapterContext<QqConnection>;
  private readonly deps: QqAdapterDeps;
  private readonly seen = createPersistentDeduper(SEEN_CAP, SEEN_TTL_MS);
  private readonly own = createPersistentDeduper(SEEN_CAP);
  private readonly peers = new LRUCache<string, PeerMeta>({ max: 500 });
  private readonly peersPath: string;
  private readonly peersChain = new WriteChain();
  private readonly streams = new Map<string, { session: StreamSession; chatId: string }>();
  private bot: QqBotLike | null = null;
  private startPromise: Promise<void> | null = null;
  private abortHandler: (() => void) | null = null;
  private stopped = false;

  constructor(ctx: AdapterContext<QqConnection>, deps: QqAdapterDeps = {}) {
    this.ctx = ctx;
    this.deps = deps;
    this.peersPath = join(ctx.dataDir, "qq-peers.json");
  }

  private async loadPeers(): Promise<void> {
    const stored = await readJson(this.peersPath, (raw) =>
      raw && typeof raw === "object" && Array.isArray((raw as { entries?: unknown }).entries)
        ? ((raw as { entries: Array<[string, PeerMeta]> }).entries)
        : [],
    ).catch(() => []);
    if (!stored) return;
    for (const [chatId, meta] of stored) {
      if (typeof chatId === "string" && meta?.target?.targetId) {
        this.peers.set(chatId, meta);
      }
    }
  }

  private scheduleSavePeers(): void {
    const entries = [...this.peers.entries()];
    void this.peersChain.run(() => atomicWrite(this.peersPath, { version: 1, entries })).catch(() => {});
  }

  private async buildBot(): Promise<QqBotLike> {
    const appSecret = this.ctx.secrets.appSecret?.trim();
    if (!appSecret) {
      throw new UserFacingError("缺少 QQ AppSecret，请在机器人设置中重新保存凭据。");
    }
    if (this.deps.createBot) {
      return this.deps.createBot({
        appId: this.ctx.config.appId,
        appSecret,
        accountId: this.ctx.connectionId,
      });
    }
    const { QQBot } = await loadPackage<QqBotPkg>("@tencent-connect/qqbot-nodejs");
    return new QQBot({
      appId: this.ctx.config.appId,
      appSecret,
      accountId: this.ctx.connectionId,
      markdownSupport: false,
      logger: {
        info: (msg) => this.ctx.log("info", `[qq] ${msg}`),
        warn: (msg) => this.ctx.log("warn", `[qq] ${msg}`),
        error: (msg) => this.ctx.log("error", `[qq] ${msg}`),
        debug: () => {},
      },
    }) as unknown as QqBotLike;
  }

  async start(): Promise<void> {
    this.stopped = false;
    await this.loadPeers();
    const bot = await this.buildBot();
    this.bot = bot;

    bot.on("message", (_ctx, msg) =>
      this.handleInbound(msg).catch((err) => {
        this.ctx.log("warn", `[qq] 入站消息处理异常：${err instanceof Error ? err.message : String(err)}`);
      }),
    );

    bot.on("error", (err) => {
      if (!this.stopped) {
        this.ctx.onError(err instanceof Error ? err : new Error(String(err)));
      }
    });

    await bot.api.getToken();

    this.abortHandler = () => {
      void this.stop();
    };
    this.ctx.signal.addEventListener("abort", this.abortHandler, { once: true });

    this.startPromise = bot.start(this.ctx.signal).catch((error) => {
      if (!this.stopped) {
        this.ctx.onError(error instanceof Error ? error : new Error(String(error)));
      }
    });
    this.ctx.onReady?.();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.abortHandler) {
      this.ctx.signal.removeEventListener("abort", this.abortHandler);
      this.abortHandler = null;
    }
    this.streams.clear();
    const current = this.bot;
    this.bot = null;
    if (current) {
      current.stop();
    }
    await this.startPromise?.catch(() => {});
    this.startPromise = null;
    await this.peersChain.drain().catch(() => {});
  }

  async testConnection(): Promise<{ ok: boolean; detail?: string }> {
    let tempBot: QqBotLike | null = null;
    try {
      const bot = this.bot ?? (tempBot = await this.buildBot());
      await bot.api.getToken();
      return { ok: true, detail: `QQ 机器人凭据校验通过（AppID ${this.ctx.config.appId}）` };
    } catch (error) {
      return { ok: false, detail: error instanceof Error ? error.message : String(error) };
    } finally {
      tempBot?.stop();
    }
  }

  isOwnMessage(messageId: string): boolean {
    return this.own.has(messageId);
  }

  rememberOwnMessage(messageId: string): void {
    if (messageId) this.own.add(messageId);
  }

  private resolveTarget(chatId: string, replyToId?: string): ReplyTarget {
    const remembered = this.peers.get(chatId);
    if (remembered) {
      return {
        ...remembered.target,
        ...(replyToId ? { msgId: replyToId } : {}),
      };
    }
    const isGroup = chatId.startsWith("group:");
    const rawId = chatId.replace(/^(?:c2c|group):/, "");
    return {
      scope: isGroup ? "group" : "c2c",
      targetId: rawId,
      ...(replyToId ? { msgId: replyToId } : {}),
    };
  }

  async sendText(outbound: OutboundText): Promise<SendResult> {
    if (!outbound.text.trim() && !outbound.card) return {};
    const bot = this.requireBot();
    const target = this.resolveTarget(outbound.chatId, outbound.replyToId);
    const { cleanedText, images } = extractMarkdownImages(outbound.text);
    const rendered = formatFallbackCardText(cleanedText || (images.length ? "" : outbound.text), outbound.card);
    let lastId: string | undefined;
    if (rendered.trim()) {
      const chunks = splitChunks(rendered, MAX_CHUNK_CHARS);
      for (const chunk of chunks) {
        const res = await bot.sendText(target, chunk);
        lastId = res.id;
        if (res.id) this.own.add(res.id);
      }
    }
    if (images.length > 0) {
      const items = await materializeExtractedImages(images, join(this.ctx.mediaDir, "outbound"), {
        fetchImpl: this.deps.fetchImpl,
      });
      for (const item of items) {
        try {
          if (!item.path) continue;
          const sent = await this.sendMedia({ chatId: outbound.chatId, replyToId: outbound.replyToId, kind: "image", path: item.path, name: item.name });
          if (sent.messageId) lastId = sent.messageId;
        } catch (error) {
          this.ctx.log("warn", `QQ 自动发图失败（${item.name}）：${(error as Error).message}`);
        } finally {
          await item.cleanup();
        }
      }
    }
    return { messageId: lastId };
  }

  async sendMedia(outbound: OutboundMedia): Promise<SendResult> {
    const bot = this.requireBot();
    const target = this.resolveTarget(outbound.chatId, outbound.replyToId);
    if (outbound.kind === "image") {
      const sent = await bot.sendImage(target, { localPath: outbound.path }, { content: outbound.caption });
      if (sent.message?.id) this.own.add(sent.message.id);
      return { messageId: sent.message?.id };
    }
    const sent = await bot.sendFile(
      target,
      { localPath: outbound.path },
      { fileName: outbound.name || basename(outbound.path), content: outbound.caption },
    );
    if (sent.message?.id) this.own.add(sent.message.id);
    return { messageId: sent.message?.id };
  }

  async sendTyping(chatId: string): Promise<void> {
    const target = this.resolveTarget(chatId);
    if (target.scope !== "c2c") return;
    await this.requireBot().sendTyping(target).catch(() => {});
  }

  async streamStart(chatId: string): Promise<{ streamId: string }> {
    const target = this.resolveTarget(chatId);
    const session = this.requireBot().openStream({ target });
    const streamId = `qq:${Date.now().toString(36)}:${Math.random().toString(36).slice(2, 8)}`;
    this.streams.set(streamId, { session, chatId });
    return { streamId };
  }

  async streamAppend(streamId: string, text: string): Promise<void> {
    const active = this.streams.get(streamId);
    if (!active) return;
    await active.session.update(text);
  }

  async streamContent(streamId: string, _delta: string, accumulated: string): Promise<void> {
    const active = this.streams.get(streamId);
    if (!active) return;
    const preview = accumulated.length > MAX_CHUNK_CHARS ? `${accumulated.slice(0, MAX_CHUNK_CHARS - 1)}…` : accumulated;
    await active.session.update(preview);
  }

  async streamFinish(streamId: string, text: string): Promise<{ messageId?: string }> {
    const active = this.streams.get(streamId);
    if (!active) return {};
    this.streams.delete(streamId);
    const { cleanedText, images } = extractMarkdownImages(text);
    await active.session.update(cleanedText || text);
    await active.session.complete();
    if (images.length > 0) {
      const items = await materializeExtractedImages(images, join(this.ctx.mediaDir, "outbound"), {
        fetchImpl: this.deps.fetchImpl,
      });
      for (const item of items) {
        try {
          if (!item.path) continue;
          await this.sendMedia({ chatId: active.chatId, kind: "image", path: item.path, name: item.name });
        } catch (error) {
          this.ctx.log("warn", `QQ 流式自动发图失败（${item.name}）：${(error as Error).message}`);
        } finally {
          await item.cleanup();
        }
      }
    }
    return {};
  }

  async streamAbort(streamId: string): Promise<void> {
    this.streams.delete(streamId);
  }

  private requireBot(): QqBotLike {
    if (!this.bot) throw new UserFacingError("QQ 通道尚未连接。");
    return this.bot;
  }

  private async handleInbound(msg: QQBotInboundMessage): Promise<void> {
    if (this.stopped || msg.author.isBot) return;
    if (this.own.has(msg.messageId) || !this.seen.add(msg.messageId)) return;

    const isGroup = msg.kind === "group" || msg.kind === "guild";
    const chatId = isGroup
      ? msg.groupOpenid || msg.channelId || msg.replyTarget.targetId
      : msg.author.id || msg.replyTarget.targetId;
    this.peers.set(chatId, { target: msg.replyTarget, updatedAt: Date.now() });
    this.scheduleSavePeers();

    const fetchImpl = this.deps.fetchImpl ?? fetch;
    const settings = await this.ctx.settings().catch(() => null);
    const maxMediaBytes = Math.max(1, settings?.imageMaxDownloadMb ?? 20) * 1024 * 1024;
    const media: NormalizedMedia[] = [];
    if (msg.attachments?.length) {
      await mkdir(this.ctx.mediaDir, { recursive: true });
      for (const att of msg.attachments.slice(0, 6)) {
        if (!att.url) continue;
        try {
          const resp = await fetchImpl(att.url, { signal: AbortSignal.timeout(15_000) });
          if (!resp.ok) continue;
          const declaredLen = Number(resp.headers.get("content-length") ?? 0);
          if (declaredLen > maxMediaBytes) continue;
          const buf = Buffer.from(await resp.arrayBuffer());
          if (buf.byteLength === 0 || buf.byteLength > maxMediaBytes) continue;
          const safeName = (att.filename || "attachment").replace(/[^a-zA-Z0-9._-]/g, "_");
          const destPath = join(this.ctx.mediaDir, `${Date.now()}-${safeName}`);
          await writeFile(destPath, buf);
          const mime = att.content_type || "application/octet-stream";
          media.push({
            kind: mime.startsWith("image/") ? "image" : "file",
            path: destPath,
            mime,
            name: att.filename,
          });
        } catch {
          // Skip failed attachment download without blocking text turn
        }
      }
    }

    const text = (msg.content ?? "").replace(/<@!?\d+>/g, "").trim();
    if (!text && media.length === 0) return;

    const normalized: NormalizedMessage = {
      channel: "qq",
      connectionId: this.ctx.connectionId,
      kind: isGroup ? "group" : "dm",
      chatId,
      senderId: msg.author.id,
      senderName: msg.author.name,
      messageId: msg.messageId,
      timestamp: Date.parse(msg.timestamp) || Date.now(),
      text: text || undefined,
      media: media.length ? media : undefined,
      trigger: {
        mention: isGroup,
        replyToBot: false,
        command: text.startsWith("/"),
      },
    };
    this.ctx.onMessage(normalized);
  }
}

export function createAdapter(ctx: AdapterContext<QqConnection>, deps?: QqAdapterDeps): ChannelAdapter {
  return new QqAdapter(ctx, deps);
}

export const definition: ChannelDefinition<QqConnection> = {
  channel: "qq",
  create: (ctx) => createAdapter(ctx),
  configure: (fields) => {
    requireFields(CHANNEL_SPECS.qq.fields, fields);
    return defaultConfigure("qq", fields);
  },
};
