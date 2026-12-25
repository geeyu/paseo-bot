/**
 * Route-A Feishu/Lark channel adapter backed directly by the official
 * `@larksuite/channel` SDK (MIT): WebSocket transport, event normalization,
 * CardKit 2.0 streaming cards, and streaming media I/O.
 *
 * SDK packages are loaded at runtime via `loadPackage` so `@larksuiteoapi/node-sdk`'s
 * top-level `__dirname` reference never breaks Paseo's ESM server bundle.
 */
import { mkdir } from "node:fs/promises";
import { basename, join } from "node:path";
import type { BotAddedEvent, BotIdentity, NormalizedMessage as LarkMessage, ResourceType, SendInput, SendOptions } from "@larksuite/channel";
import { z } from "zod";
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
import { buildFeishuInteractiveCard, extractMarkdownImages, materializeExtractedImages } from "../card-renderer.ts";
import { defaultConfigure, requireFields } from "../configure.ts";
import { createPersistentDeduper } from "../middleware.ts";
import { loadPackage } from "../runtime-loader.ts";
import type { AdapterContext, ChannelAdapter, ChannelDefinition, ConfiguredFields } from "../types.ts";

export type FeishuConnection = Extract<Connection, { channel: "feishu" }>;

/** Minimal structural subset of `@larksuite/channel`'s `LarkChannel` (allows clean DI in tests). */
export interface LarkChannelLike {
  botIdentity?: BotIdentity;
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  getBotIdentity(): BotIdentity;
  getChatInfo(chatId: string): Promise<{ name?: string } | undefined>;
  on(name: "message", handler: (msg: LarkMessage) => void): () => void;
  on(name: "botAdded", handler: (evt: BotAddedEvent) => void): () => void;
  on(name: "error", handler: (err: unknown) => void): () => void;
  send(to: string, input: SendInput, opts?: SendOptions): Promise<{ messageId: string }>;
  updateCard(messageId: string, card: object): Promise<void>;
  createCard(cardJson: object): Promise<{ cardId: string }>;
  updateCardById(cardId: string, cardJson: object, sequence: number): Promise<void>;
  addReaction(messageId: string, emojiType: string): Promise<string>;
  downloadResourceToFile(
    messageId: string,
    fileKey: string,
    type: ResourceType,
    destPath: string,
  ): Promise<{ contentType?: string; bytesWritten: number }>;
}

export interface FeishuAdapterDeps {
  createChannel?: (opts: { appId: string; appSecret: string; domain: "feishu" | "lark" }) => Promise<LarkChannelLike>;
  /** Minimum interval (ms) between coalesced CardKit `streamContent` updates. Defaults to 220ms. */
  streamMinIntervalMs?: number;
  /** Clock hook for deterministic throttling tests. Defaults to `Date.now`. */
  now?: () => number;
}

type LarkChannelPkg = typeof import("@larksuite/channel");
type LarkNodeSdkPkg = typeof import("@larksuiteoapi/node-sdk");

const MAX_CHUNK_CHARS = 4_000;
const SEEN_CAP = 1_000;
const PROGRESS_PLACEHOLDER = "⏳ 正在处理…";
const DEFAULT_STREAM_MIN_INTERVAL_MS = 220;

const stateSchema = z
  .object({
    version: z.literal(1),
    seen: z.array(z.string()).max(SEEN_CAP).default([]),
    own: z.array(z.string()).max(SEEN_CAP).default([]),
  })
  .strict();

function buildCardJson(markdown: string, card?: OutboundText["card"]): object {
  return buildFeishuInteractiveCard(markdown || PROGRESS_PLACEHOLDER, card);
}

async function defaultCreateChannel(opts: {
  appId: string;
  appSecret: string;
  domain: "feishu" | "lark";
}): Promise<LarkChannelLike> {
  const [{ createLarkChannel }, { Domain }] = await Promise.all([
    loadPackage<LarkChannelPkg>("@larksuite/channel"),
    loadPackage<LarkNodeSdkPkg>("@larksuiteoapi/node-sdk"),
  ]);
  return createLarkChannel({
    appId: opts.appId,
    appSecret: opts.appSecret,
    transport: "websocket",
    domain: opts.domain === "lark" ? Domain.Lark : Domain.Feishu,
    connectTimeoutMs: 20_000,
  }) as unknown as LarkChannelLike;
}

interface ActiveStream {
  cardId: string;
  messageId: string;
  chatId: string;
  threadId?: string;
  sequence: number;
  writeChain: WriteChain;
  lastPushAt: number | null;
  pendingText: string | null;
  flushTimer: ReturnType<typeof setTimeout> | null;
  minIntervalMs: number;
  closed: boolean;
}

export class FeishuAdapter implements ChannelAdapter {
  readonly channel = "feishu" as const;
  readonly capabilities: ChannelCapabilities = {
    progress: "stream",
    markdown: "native",
    uploadImage: true,
    uploadFile: true,
    reactions: true,
    typing: false,
    maxChunkChars: MAX_CHUNK_CHARS,
    threads: false,
  };
  readonly remembersOwnMessages = true;

  private readonly ctx: AdapterContext<FeishuConnection>;
  private readonly createChannelImpl: NonNullable<FeishuAdapterDeps["createChannel"]>;
  private readonly streamMinIntervalMs: number;
  private readonly nowImpl: () => number;
  private readonly statePath: string;
  private readonly writeChain = new WriteChain();
  private readonly seen = createPersistentDeduper(SEEN_CAP);
  private readonly own = createPersistentDeduper(SEEN_CAP);
  private readonly streams = new Map<string, ActiveStream>();
  private lark: LarkChannelLike | null = null;
  private stopped = false;
  private abortHandler: (() => void) | null = null;

  constructor(ctx: AdapterContext<FeishuConnection>, deps?: FeishuAdapterDeps) {
    this.ctx = ctx;
    this.createChannelImpl = deps?.createChannel ?? defaultCreateChannel;
    this.streamMinIntervalMs = Math.max(0, deps?.streamMinIntervalMs ?? DEFAULT_STREAM_MIN_INTERVAL_MS);
    this.nowImpl = deps?.now ?? Date.now;
    this.statePath = join(ctx.dataDir, "feishu-state.json");
  }

  private async openChannel(): Promise<LarkChannelLike> {
    const appSecret = this.ctx.secrets.appSecret?.trim();
    if (!appSecret) {
      throw new UserFacingError("缺少飞书 App Secret，请在机器人设置中重新保存凭据。");
    }
    return this.createChannelImpl({
      appId: this.ctx.config.appId,
      appSecret,
      domain: this.ctx.config.domain === "lark" ? "lark" : "feishu",
    });
  }

  async start(): Promise<void> {
    this.stopped = false;
    await this.loadState();

    const channel = await this.openChannel();
    this.lark = channel;

    channel.on("message", (msg) => {
      void this.handleInbound(msg).catch((error) => {
        this.ctx.log("warn", `[feishu] 入站消息处理异常：${error instanceof Error ? error.message : String(error)}`);
      });
    });

    channel.on("botAdded", (evt) => {
      void channel
        .getChatInfo(evt.chatId)
        .then((info) => {
          this.ctx.onGroups([{ chatId: evt.chatId, title: info?.name || undefined, added: true }]);
        })
        .catch(() => {
          this.ctx.onGroups([{ chatId: evt.chatId, added: true }]);
        });
    });

    channel.on("error", (err) => {
      if (!this.stopped) {
        this.ctx.onError(err instanceof Error ? err : new Error(String(err)));
      }
    });

    this.abortHandler = () => {
      void this.stop();
    };
    this.ctx.signal.addEventListener("abort", this.abortHandler, { once: true });

    try {
      await channel.connect();
    } catch (error) {
      await this.stop().catch(() => {});
      throw error;
    }
    this.ctx.onReady?.();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.abortHandler) {
      this.ctx.signal.removeEventListener("abort", this.abortHandler);
      this.abortHandler = null;
    }
    const current = this.lark;
    this.lark = null;
    for (const active of this.streams.values()) {
      active.closed = true;
      this.clearStreamTimer(active);
    }
    this.streams.clear();
    if (current) {
      await current.disconnect().catch(() => {});
    }
    await this.saveState();
  }

  async testConnection(): Promise<{ ok: boolean; detail?: string }> {
    if (this.lark?.botIdentity) {
      return { ok: true, detail: `已连接飞书机器人「${this.lark.botIdentity.name}」` };
    }
    const probe = await this.openChannel();
    try {
      await probe.connect();
      const identity = probe.getBotIdentity();
      return { ok: true, detail: `飞书凭据有效：${identity.name} (${identity.openId})` };
    } catch (error) {
      return { ok: false, detail: error instanceof Error ? error.message : String(error) };
    } finally {
      await probe.disconnect().catch(() => {});
    }
  }

  isOwnMessage(messageId: string): boolean {
    return this.own.has(messageId);
  }

  rememberOwnMessage(messageId: string): void {
    if (!messageId || !this.own.add(messageId)) return;
    void this.saveState();
  }

  async sendText(outbound: OutboundText): Promise<SendResult> {
    if (!outbound.text.trim() && !outbound.card) return {};
    const channel = this.requireChannel();
    const { cleanedText, images } = extractMarkdownImages(outbound.text);
    let lastId: string | undefined;
    const sendOpts: SendOptions = {
      ...(outbound.replyToId ? { replyTo: outbound.replyToId } : {}),
      ...(outbound.replyToId && outbound.threadId ? { replyInThread: true } : {}),
    };

    if (outbound.card) {
      const res = await channel.send(
        outbound.chatId,
        { card: buildCardJson(cleanedText || outbound.text, outbound.card) },
        sendOpts,
      );
      lastId = res.messageId;
      this.rememberOwnMessage(res.messageId);
    } else {
      const bodyText = cleanedText || (images.length ? "" : outbound.text);
      if (bodyText.trim()) {
        const chunks = splitChunks(bodyText, MAX_CHUNK_CHARS);
        for (const chunk of chunks) {
          const res = await channel.send(
            outbound.chatId,
            { markdown: chunk },
            sendOpts,
          );
          lastId = res.messageId;
          this.rememberOwnMessage(res.messageId);
        }
      }
    }

    if (images.length > 0) {
      const imgId = await this.sendExtractedImages(outbound.chatId, images, outbound.threadId, outbound.replyToId);
      if (imgId) lastId = imgId;
    }

    return { messageId: lastId };
  }

  async updateCard(messageId: string, _chatId: string, text: string, card: NonNullable<OutboundText["card"]>): Promise<void> {
    await this.requireChannel().updateCard(messageId, buildCardJson(text, card));
  }

  private async sendExtractedImages(
    chatId: string,
    images: ReturnType<typeof extractMarkdownImages>["images"],
    threadId?: string,
    replyToId?: string,
  ): Promise<string | undefined> {
    const items = await materializeExtractedImages(images, join(this.ctx.mediaDir, "outbound"));
    let lastId: string | undefined;
    for (const item of items) {
      try {
        if (!item.path) continue;
        const res = await this.sendMedia({ chatId, threadId, replyToId, kind: "image", path: item.path, name: item.name });
        if (res.messageId) lastId = res.messageId;
      } catch (error) {
        this.ctx.log("warn", `飞书自动发图失败（${item.name}）：${(error as Error).message}`);
      } finally {
        await item.cleanup();
      }
    }
    return lastId;
  }

  async sendMedia(outbound: OutboundMedia): Promise<SendResult> {
    const channel = this.requireChannel();
    const fileName = outbound.name || basename(outbound.path);
    const input: SendInput =
      outbound.kind === "image"
        ? { image: { source: outbound.path } }
        : { file: { source: outbound.path, fileName } };
    const res = await channel.send(outbound.chatId, input, {
      ...(outbound.replyToId ? { replyTo: outbound.replyToId } : {}),
      ...(outbound.replyToId && outbound.threadId ? { replyInThread: true } : {}),
    });
    this.rememberOwnMessage(res.messageId);
    if (outbound.caption?.trim()) {
      await this.sendText({
        chatId: outbound.chatId,
        threadId: outbound.threadId,
        text: outbound.caption,
        replyToId: outbound.replyToId,
      });
    }
    return { messageId: res.messageId };
  }

  async editMessage(messageId: string, _chatId: string, text: string): Promise<void> {
    await this.requireChannel().updateCard(messageId, buildCardJson(text));
  }

  async streamStart(chatId: string, threadId?: string): Promise<{ streamId: string }> {
    const channel = this.requireChannel();
    const { cardId } = await channel.createCard(buildCardJson(PROGRESS_PLACEHOLDER));
    const effectiveThreadId = this.capabilities.threads ? threadId : undefined;
    const sent = await channel.send(
      chatId,
      { cardId },
      effectiveThreadId ? { replyInThread: true } : undefined,
    );
    this.rememberOwnMessage(sent.messageId);
    const streamId = `feishu:${cardId}`;
    this.streams.set(streamId, {
      cardId,
      messageId: sent.messageId,
      chatId,
      threadId: effectiveThreadId,
      sequence: 1,
      writeChain: new WriteChain(),
      lastPushAt: null,
      pendingText: null,
      flushTimer: null,
      minIntervalMs: this.streamMinIntervalMs,
      closed: false,
    });
    return { streamId };
  }

  private clearStreamTimer(active: ActiveStream): void {
    if (active.flushTimer !== null) {
      clearTimeout(active.flushTimer);
      active.flushTimer = null;
    }
    active.pendingText = null;
  }

  private formatStreamPreview(accumulated: string): string {
    return accumulated.length > MAX_CHUNK_CHARS ? `${accumulated.slice(0, MAX_CHUNK_CHARS - 1)}…` : accumulated;
  }

  private async flushPendingStream(streamId: string, active: ActiveStream): Promise<void> {
    if (active.closed || this.stopped || this.streams.get(streamId) !== active) return;
    const text = active.pendingText;
    if (text === null) return;
    active.pendingText = null;
    active.lastPushAt = this.nowImpl();
    const preview = this.formatStreamPreview(text);
    try {
      await active.writeChain.run(async () => {
        if (active.closed || this.stopped || !this.lark) return;
        active.sequence += 1;
        await this.lark.updateCardById(active.cardId, buildCardJson(preview), active.sequence);
      });
    } catch (error) {
      this.ctx.log("warn", `[feishu] 流式卡片刷新失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  async streamAppend(streamId: string, text: string): Promise<void> {
    const active = this.streams.get(streamId);
    if (!active || active.closed) return;
    await active.writeChain.run(async () => {
      if (active.closed || this.stopped || !this.lark) return;
      active.sequence += 1;
      await this.requireChannel().updateCardById(active.cardId, buildCardJson(text), active.sequence);
    });
  }

  async streamContent(streamId: string, _delta: string, accumulated: string): Promise<void> {
    const active = this.streams.get(streamId);
    if (!active || active.closed) return;
    const now = this.nowImpl();
    const canPushNow = active.lastPushAt === null || now - active.lastPushAt >= active.minIntervalMs;

    if (canPushNow) {
      this.clearStreamTimer(active);
      active.lastPushAt = now;
      const preview = this.formatStreamPreview(accumulated);
      await active.writeChain.run(async () => {
        if (active.closed || this.stopped || !this.lark) return;
        active.sequence += 1;
        await this.requireChannel().updateCardById(active.cardId, buildCardJson(preview), active.sequence);
      });
      return;
    }

    active.pendingText = accumulated;
    if (active.flushTimer === null) {
      const waitMs = Math.max(1, active.minIntervalMs - (now - active.lastPushAt!));
      const timer = setTimeout(() => {
        if (active.flushTimer === timer) active.flushTimer = null;
        void this.flushPendingStream(streamId, active);
      }, waitMs);
      timer.unref?.();
      active.flushTimer = timer;
    }
  }

  async streamFinish(streamId: string, text: string): Promise<{ messageId?: string }> {
    const active = this.streams.get(streamId);
    if (!active) return {};
    active.closed = true;
    this.clearStreamTimer(active);
    this.streams.delete(streamId);
    const { cleanedText, images } = extractMarkdownImages(text);
    await active.writeChain.run(async () => {
      active.sequence += 1;
      await this.requireChannel().updateCardById(active.cardId, buildCardJson(cleanedText || text), active.sequence);
    });
    if (images.length > 0 && active.chatId) {
      await this.sendExtractedImages(active.chatId, images, active.threadId);
    }
    return { messageId: active.messageId };
  }

  async streamAbort(streamId: string): Promise<void> {
    const active = this.streams.get(streamId);
    this.streams.delete(streamId);
    if (!active) return;
    active.closed = true;
    this.clearStreamTimer(active);
    if (!this.lark) return;
    await active.writeChain
      .run(async () => {
        active.sequence += 1;
        await this.lark?.updateCardById(active.cardId, buildCardJson("任务未完成，请在 Paseo 中查看详情。"), active.sequence);
      })
      .catch(() => {});
  }

  async addReaction(messageId: string, _chatId: string, emoji: string): Promise<void> {
    await this.requireChannel().addReaction(messageId, emoji).catch(() => {});
  }

  private requireChannel(): LarkChannelLike {
    if (!this.lark) throw new UserFacingError("飞书通道尚未连接。");
    return this.lark;
  }

  private async handleInbound(msg: LarkMessage): Promise<void> {
    if (this.stopped || msg.senderIsBot) return;
    if (!this.seen.add(msg.messageId)) return;
    void this.saveState();

    const media: NormalizedMedia[] = [];
    if (msg.resources?.length && this.lark) {
      await mkdir(this.ctx.mediaDir, { recursive: true });
      for (const resource of msg.resources.slice(0, 6)) {
        const safeName = (resource.fileName || resource.fileKey).replace(/[^a-zA-Z0-9._-]/g, "_");
        const destPath = join(this.ctx.mediaDir, `${Date.now()}-${safeName}`);
        const larkType: ResourceType = resource.type === "image" ? "image" : "file";
        try {
          const downloaded = await this.lark.downloadResourceToFile(
            msg.messageId,
            resource.fileKey,
            larkType,
            destPath,
          );
          media.push({
            kind: resource.type === "image" || resource.type === "sticker" ? "image" : "file",
            path: destPath,
            mime: downloaded.contentType || "application/octet-stream",
            name: resource.fileName,
          });
        } catch (error) {
          this.ctx.log("warn", `[feishu] 下载附件失败：${error instanceof Error ? error.message : String(error)}`);
        }
      }
    }

    const text = (msg.content || "").trim();
    if (!text && media.length === 0) return;

    const replyToBot = Boolean(msg.replyToMessageId && this.own.has(msg.replyToMessageId));
    const normalized: NormalizedMessage = {
      channel: "feishu",
      connectionId: this.ctx.connectionId,
      kind: msg.chatType === "p2p" ? "dm" : "group",
      chatId: msg.chatId,
      threadId: msg.threadId,
      senderId: msg.senderId,
      senderName: msg.senderName,
      messageId: msg.messageId,
      timestamp: msg.createTime || Date.now(),
      text: text || undefined,
      media: media.length ? media : undefined,
      replyTo: msg.replyToMessageId ? { id: msg.replyToMessageId } : undefined,
      trigger: {
        mention: msg.mentionedBot,
        replyToBot,
        command: text.startsWith("/"),
      },
    };
    this.ctx.onMessage(normalized);
  }

  private async loadState(): Promise<void> {
    try {
      const stored = await readJson(this.statePath, stateSchema.parse);
      if (stored) {
        this.seen.hydrateIds(stored.seen);
        this.own.hydrateIds(stored.own);
      }
    } catch (error) {
      this.ctx.log(
        "warn",
        `[feishu] 读取状态文件失败（${this.statePath}）：${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  private async saveState(): Promise<void> {
    try {
      await this.writeChain.run(() =>
        atomicWrite(this.statePath, {
          version: 1,
          seen: this.seen.snapshotIds(),
          own: this.own.snapshotIds(),
        }),
      );
    } catch (error) {
      this.ctx.log(
        "warn",
        `[feishu] 保存状态文件失败（${this.statePath}）：${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}

export function createAdapter(ctx: AdapterContext<FeishuConnection>, deps?: FeishuAdapterDeps): ChannelAdapter {
  return new FeishuAdapter(ctx, deps);
}

export const definition: ChannelDefinition<FeishuConnection> = {
  channel: "feishu",
  create: (ctx) => createAdapter(ctx),
  configure: (fields: Record<string, string>): ConfiguredFields => {
    requireFields(CHANNEL_SPECS.feishu.fields, fields);
    const domain = (fields.domain ?? "").trim().toLowerCase() || "feishu";
    if (domain !== "feishu" && domain !== "lark") {
      throw new UserFacingError("飞书域名仅支持 feishu 或 lark。");
    }
    const result = defaultConfigure("feishu", fields);
    result.config.domain = domain;
    return result;
  },
};
