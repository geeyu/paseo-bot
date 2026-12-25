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
import { formatPlainTextMarkdown } from "../../format/plain-markdown.ts";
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
  now?: () => number;
}

type QqBotPkg = typeof import("@tencent-connect/qqbot-nodejs");

const MAX_CHUNK_CHARS = 3_800;
const SEEN_TTL_MS = 24 * 60 * 60_000;
const SEEN_CAP = 1_000;
const PASSIVE_REPLY_WINDOW_MS = 55 * 60_000;
const PASSIVE_REPLY_MAX_C2C = 4;
const PASSIVE_REPLY_MAX_GROUP = 5;

type PeerScope = "c2c" | "group" | "guild";

interface PeerAddress {
  scope: PeerScope;
  targetId: string;
  openid?: string;
  groupOpenid?: string;
  channelId?: string;
}

interface PassiveReplyContext {
  lastMsgId: string;
  lastMsgReceivedAt: number;
  replyCount: number;
}

interface PeerMeta {
  address: PeerAddress;
  passive?: PassiveReplyContext;
  updatedAt: number;
}

interface PersistedQqState {
  entries: Array<[string, PeerMeta]>;
  own: string[];
}

const FENCE_OPEN_RE = /^[ \t]{0,3}(`{3,}|~{3,})([^\n]*)$/;
const FENCE_CLOSE_RE = /^[ \t]{0,3}(`{3,}|~{3,})[ \t]*$/;

function stripCodeFenceLines(chunk: string): string {
  const lines = chunk.replace(/\r\n?/g, "\n").split("\n");
  const out: string[] = [];
  let activeFence: { char: "`" | "~"; length: number } | null = null;
  for (const line of lines) {
    if (activeFence) {
      const close = FENCE_CLOSE_RE.exec(line);
      if (close && close[1]![0] === activeFence.char && close[1]!.length >= activeFence.length) {
        activeFence = null;
        continue;
      }
      out.push(line);
      continue;
    }
    const open = FENCE_OPEN_RE.exec(line);
    if (open) {
      const fence = open[1]!;
      const info = open[2] ?? "";
      if (!(fence[0] === "`" && info.includes("`"))) {
        activeFence = { char: fence[0] as "`" | "~", length: fence.length };
        continue;
      }
    }
    if (FENCE_CLOSE_RE.test(line)) continue;
    out.push(line);
  }
  while (out.length > 0 && out[0]!.trim() === "") out.shift();
  while (out.length > 0 && out[out.length - 1]!.trim() === "") out.pop();
  return out.join("\n");
}

function parsePeerScope(value: unknown): PeerScope | null {
  return value === "c2c" || value === "group" || value === "guild" ? value : null;
}

function buildPeerAddress(scope: PeerScope, targetId: string): PeerAddress {
  if (scope === "group") return { scope, targetId, groupOpenid: targetId };
  if (scope === "guild") return { scope, targetId, channelId: targetId };
  return { scope: "c2c", targetId, openid: targetId };
}

function parsePersistedState(raw: unknown): PersistedQqState {
  if (!raw || typeof raw !== "object") return { entries: [], own: [] };
  const doc = raw as { entries?: unknown; own?: unknown };
  const entries: Array<[string, PeerMeta]> = [];
  if (Array.isArray(doc.entries)) {
    for (const item of doc.entries) {
      if (!Array.isArray(item) || item.length < 2) continue;
      const [chatId, rawMeta] = item as [unknown, unknown];
      if (typeof chatId !== "string" || !chatId || !rawMeta || typeof rawMeta !== "object") continue;
      const meta = rawMeta as Record<string, unknown>;
      const updatedAt = typeof meta.updatedAt === "number" && Number.isFinite(meta.updatedAt) ? meta.updatedAt : 0;

      // Version 2 format: separated addressing & passive reply context
      if (meta.address && typeof meta.address === "object") {
        const addr = meta.address as Record<string, unknown>;
        const scope = parsePeerScope(addr.scope);
        const targetId =
          typeof addr.targetId === "string" && addr.targetId
            ? addr.targetId
            : typeof addr.groupOpenid === "string" && addr.groupOpenid
              ? addr.groupOpenid
              : typeof addr.channelId === "string" && addr.channelId
                ? addr.channelId
                : typeof addr.openid === "string" && addr.openid
                  ? addr.openid
                  : "";
        if (!scope || !targetId) continue;
        const address: PeerAddress = {
          ...buildPeerAddress(scope, targetId),
          ...(typeof addr.openid === "string" && addr.openid ? { openid: addr.openid } : {}),
          ...(typeof addr.groupOpenid === "string" && addr.groupOpenid ? { groupOpenid: addr.groupOpenid } : {}),
          ...(typeof addr.channelId === "string" && addr.channelId ? { channelId: addr.channelId } : {}),
        };
        let passive: PassiveReplyContext | undefined;
        if (meta.passive && typeof meta.passive === "object") {
          const p = meta.passive as Record<string, unknown>;
          if (
            typeof p.lastMsgId === "string" &&
            p.lastMsgId &&
            typeof p.lastMsgReceivedAt === "number" &&
            Number.isFinite(p.lastMsgReceivedAt) &&
            typeof p.replyCount === "number" &&
            Number.isFinite(p.replyCount) &&
            p.replyCount >= 0
          ) {
            passive = {
              lastMsgId: p.lastMsgId,
              lastMsgReceivedAt: p.lastMsgReceivedAt,
              replyCount: p.replyCount,
            };
          }
        }
        entries.push([chatId, { address, ...(passive ? { passive } : {}), updatedAt }]);
        continue;
      }

      // Legacy Version 1 migration: preserve addressing only, strip any stale msgId.
      if (meta.target && typeof meta.target === "object") {
        const legacy = meta.target as Record<string, unknown>;
        const scope = parsePeerScope(legacy.scope);
        const targetId = typeof legacy.targetId === "string" ? legacy.targetId : "";
        if (!scope || !targetId) continue;
        entries.push([chatId, { address: buildPeerAddress(scope, targetId), updatedAt }]);
      }
    }
  }
  const own = Array.isArray(doc.own)
    ? doc.own.filter((id): id is string => typeof id === "string" && id.length > 0).slice(-SEEN_CAP)
    : [];
  return { entries, own };
}

export class QqAdapter implements ChannelAdapter {
  readonly channel = "qq" as const;
  readonly capabilities: ChannelCapabilities = {
    progress: "none",
    markdown: "plain",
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
  private readonly now: () => number;
  private readonly seen = createPersistentDeduper(SEEN_CAP, SEEN_TTL_MS);
  private readonly own = createPersistentDeduper(SEEN_CAP);
  private readonly peers = new LRUCache<string, PeerMeta>({ max: 500 });
  private readonly inboundQuota = new LRUCache<string, { receivedAt: number; replyCount: number }>({
    max: 1_000,
    ttl: PASSIVE_REPLY_WINDOW_MS,
  });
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
    this.now = deps.now ?? Date.now;
    this.peersPath = join(ctx.dataDir, "qq-peers.json");
  }

  private async loadPeers(): Promise<void> {
    let stored: PersistedQqState | undefined;
    try {
      stored = await readJson(this.peersPath, parsePersistedState);
    } catch (error) {
      this.ctx.log(
        "warn",
        `[qq] 读取对端与已发消息状态失败（${this.peersPath}）：${error instanceof Error ? error.message : String(error)}`,
      );
      return;
    }
    if (!stored) return;
    for (const [chatId, meta] of stored.entries) {
      this.peers.set(chatId, meta);
      if (meta.passive) {
        this.inboundQuota.set(`${meta.address.targetId}:${meta.passive.lastMsgId}`, {
          receivedAt: meta.passive.lastMsgReceivedAt,
          replyCount: meta.passive.replyCount,
        });
      }
    }
    if (stored.own.length > 0) {
      this.own.hydrateIds(stored.own);
    }
  }

  private scheduleSavePeers(): void {
    const entries = [...this.peers.entries()];
    const own = this.own.snapshotIds();
    void this.peersChain
      .run(() => atomicWrite(this.peersPath, { version: 2, entries, own }))
      .catch((error) => {
        this.ctx.log(
          "warn",
          `[qq] 保存对端与已发消息状态失败（${this.peersPath}）：${error instanceof Error ? error.message : String(error)}`,
        );
      });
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
    if (!messageId || !this.own.add(messageId)) return;
    this.scheduleSavePeers();
  }

  private lookupPeer(chatId: string): {
    explicitPrefix: PeerScope | null;
    rawId: string;
    remembered: PeerMeta | undefined;
    scope: PeerScope;
    targetId: string;
  } {
    let explicitPrefix: PeerScope | null = null;
    let rawId = chatId;
    if (chatId.startsWith("group:")) {
      explicitPrefix = "group";
      rawId = chatId.slice("group:".length);
    } else if (chatId.startsWith("c2c:")) {
      explicitPrefix = "c2c";
      rawId = chatId.slice("c2c:".length);
    } else if (chatId.startsWith("guild:")) {
      explicitPrefix = "guild";
      rawId = chatId.slice("guild:".length);
    }
    const remembered = this.peers.get(chatId) ?? (explicitPrefix ? this.peers.get(rawId) : undefined);
    const scope: PeerScope = explicitPrefix ?? remembered?.address.scope ?? "c2c";
    const targetId = explicitPrefix ? rawId : remembered?.address.targetId ?? rawId;
    return { explicitPrefix, rawId, remembered, scope, targetId };
  }

  private resolveTarget(chatId: string, replyToId?: string): ReplyTarget {
    const { remembered, scope, targetId } = this.lookupPeer(chatId);
    const replyScope: ReplyTarget["scope"] = scope === "group" ? "group" : "c2c";

    // Proactive push (cron / heartbeat / webhook / cards without replyToId):
    // NEVER attach a cached msgId so the SDK routes through sendProactiveMessage.
    if (!replyToId) {
      return { scope: replyScope, targetId };
    }

    const now = this.now();
    const maxReplies = replyScope === "group" ? PASSIVE_REPLY_MAX_GROUP : PASSIVE_REPLY_MAX_C2C;
    const quotaKey = `${targetId}:${replyToId}`;

    if (remembered?.passive && remembered.passive.lastMsgId === replyToId) {
      const withinWindow = now - remembered.passive.lastMsgReceivedAt < PASSIVE_REPLY_WINDOW_MS;
      if (withinWindow && remembered.passive.replyCount < maxReplies) {
        remembered.passive.replyCount += 1;
        remembered.updatedAt = now;
        this.inboundQuota.set(quotaKey, {
          receivedAt: remembered.passive.lastMsgReceivedAt,
          replyCount: remembered.passive.replyCount,
        });
        this.scheduleSavePeers();
        return { scope: replyScope, targetId, msgId: replyToId };
      }
      return { scope: replyScope, targetId };
    }

    const tracked = this.inboundQuota.get(quotaKey);
    if (tracked && now - tracked.receivedAt < PASSIVE_REPLY_WINDOW_MS && tracked.replyCount < maxReplies) {
      tracked.replyCount += 1;
      return { scope: replyScope, targetId, msgId: replyToId };
    }

    return { scope: replyScope, targetId };
  }

  async sendText(outbound: OutboundText): Promise<SendResult> {
    if (!outbound.text.trim() && !outbound.card) return {};
    const bot = this.requireBot();
    const { cleanedText, images } = extractMarkdownImages(outbound.text);
    const bodyText = cleanedText || (images.length ? "" : outbound.text);
    const rendered = formatPlainTextMarkdown(
      formatFallbackCardText(bodyText, outbound.card),
      { preserveCodeFences: true },
    );
    let lastId: string | undefined;
    if (rendered.trim()) {
      const chunks = splitChunks(rendered, MAX_CHUNK_CHARS);
      for (const rawChunk of chunks) {
        const chunk = stripCodeFenceLines(rawChunk);
        if (!chunk.trim()) continue;
        const target = this.resolveTarget(outbound.chatId, outbound.replyToId);
        const res = await bot.sendText(target, chunk);
        lastId = res.id;
        if (res.id) this.rememberOwnMessage(res.id);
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
    const caption = outbound.caption ? formatPlainTextMarkdown(outbound.caption) : undefined;
    if (outbound.kind === "image") {
      const sent = await bot.sendImage(target, { localPath: outbound.path }, { content: caption });
      if (sent.message?.id) this.rememberOwnMessage(sent.message.id);
      return { messageId: sent.message?.id };
    }
    const sent = await bot.sendFile(
      target,
      { localPath: outbound.path },
      { fileName: outbound.name || basename(outbound.path), content: caption },
    );
    if (sent.message?.id) this.rememberOwnMessage(sent.message.id);
    return { messageId: sent.message?.id };
  }

  async sendTyping(chatId: string): Promise<void> {
    const target = this.resolveTarget(chatId);
    if (target.scope !== "c2c") return;
    await this.requireBot().sendTyping(target).catch(() => {});
  }

  async streamStart(chatId: string): Promise<{ streamId: string }> {
    const { remembered, scope, targetId } = this.lookupPeer(chatId);
    const replyScope: ReplyTarget["scope"] = scope === "group" ? "group" : "c2c";
    const passive = remembered?.passive;
    const validStreamMsgId =
      passive && this.now() - passive.lastMsgReceivedAt < PASSIVE_REPLY_WINDOW_MS ? passive.lastMsgId : undefined;
    const target: ReplyTarget = validStreamMsgId
      ? { scope: replyScope, targetId, msgId: validStreamMsgId }
      : { scope: replyScope, targetId };
    const session = this.requireBot().openStream({ target });
    const streamId = `qq:${Date.now().toString(36)}:${Math.random().toString(36).slice(2, 8)}`;
    this.streams.set(streamId, { session, chatId });
    return { streamId };
  }

  async streamAppend(streamId: string, text: string): Promise<void> {
    const active = this.streams.get(streamId);
    if (!active) return;
    await active.session.update(formatPlainTextMarkdown(text));
  }

  async streamContent(streamId: string, _delta: string, accumulated: string): Promise<void> {
    const active = this.streams.get(streamId);
    if (!active) return;
    const cleaned = formatPlainTextMarkdown(accumulated);
    const preview = cleaned.length > MAX_CHUNK_CHARS ? `${cleaned.slice(0, MAX_CHUNK_CHARS - 1)}…` : cleaned;
    await active.session.update(preview);
  }

  async streamFinish(streamId: string, text: string): Promise<{ messageId?: string }> {
    const active = this.streams.get(streamId);
    if (!active) return {};
    this.streams.delete(streamId);
    const { cleanedText, images } = extractMarkdownImages(text);
    await active.session.update(formatPlainTextMarkdown(cleanedText || text));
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

    const now = this.now();
    const isGroup = msg.kind === "group" || msg.kind === "guild";
    const scope: PeerScope = msg.kind === "group" ? "group" : msg.kind === "guild" ? "guild" : "c2c";
    const chatId = isGroup
      ? msg.groupOpenid || msg.channelId || msg.replyTarget.targetId
      : msg.author.id || msg.replyTarget.targetId;
    const address = buildPeerAddress(scope, msg.replyTarget.targetId || chatId);
    if (msg.groupOpenid) address.groupOpenid = msg.groupOpenid;
    if (msg.channelId) address.channelId = msg.channelId;
    if (scope === "c2c" && msg.author.id) address.openid = msg.author.id;

    const passive: PassiveReplyContext = {
      lastMsgId: msg.messageId,
      lastMsgReceivedAt: now,
      replyCount: 0,
    };
    this.peers.set(chatId, { address, passive, updatedAt: now });
    this.inboundQuota.set(`${address.targetId}:${msg.messageId}`, { receivedAt: now, replyCount: 0 });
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
