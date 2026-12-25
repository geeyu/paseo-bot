/**
 * 知音楼（Yach）渠道适配器 — TalMsgClient Channel SDK 长连接 + OAPI 流式卡片/消息发送。
 * Protocol facts ported from @xes/yach 2.0.0 (monitor.channel.ts, monitor.ts, bot.ts, oapi.ts, streaming-card.ts).
 */
import { existsSync, readFileSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { basename, dirname, extname, join } from "node:path";
import vm from "node:vm";
import { LRUCache } from "lru-cache";
import { z } from "zod";
import type { Connection } from "../../../shared/config.ts";
import { CHANNEL_SPECS } from "../../../shared/channels.ts";
import { UserFacingError } from "../../../shared/errors.ts";
import type {
  ChannelCapabilities,
  NormalizedMedia,
  NormalizedMessage,
  OutboundCard,
  OutboundMedia,
  OutboundText,
  SendResult,
} from "../../../shared/model.ts";
import { atomicWrite, readJson, WriteChain } from "../../files.ts";
import { splitChunks } from "../../format/chunks.ts";
import { defaultConfigure, requireFields } from "../configure.ts";
import { classifyDeliveryError } from "../errors.ts";
import { createPersistentDeduper } from "../middleware.ts";
import { loadPackage, pluginDirectories } from "../runtime-loader.ts";
import type {
  AdapterContext,
  ChannelAdapter,
  ChannelDefinition,
  ConfiguredFields,
} from "../types.ts";
import { aesDecrypt } from "./aes.ts";
import {
  DEFAULT_YACH_BASE_URL,
  detectYachContentType,
  detectYachMediaKind,
  resolveYachTarget,
  YachApiClient,
  type CosUploadLike,
  type FetchLike,
  type YachConversationType,
  type YachMessagePayload,
} from "./api.ts";
import {
  buildYachActionCardPayload,
  buildYachLinkPayload,
  buildYachSscardPayload,
  clampText,
  computeYachStreamTail,
  decodeDataImageUri,
  extractMarkdownImages,
  type ExtractedMarkdownImage,
} from "./cards.ts";

export type YachConnection = Extract<Connection, { channel: "yach" }>;

export const DEFAULT_YACH_CHANNEL_APP_ID = "yach20001";
export const DEFAULT_YACH_TYPING_EXPRESSION = "[认真工作]";

const CHANNEL_BIZ_ID = "97";
const CHANNEL_SDK_CONFIG = {
  proxy: {
    protocol: "https",
    hostname: "chatconf.msg.xescdn.com",
    port: 443,
    url: "/v4/proxy/config",
  },
  logServer: {
    protocol: "https",
    hostname: "log.xescdn.com",
    port: 443,
    url: "/log",
  },
} as const;

// tal-msg-sdk Channel NetStatus$2 enum:
// 1 = DisConnected, 2 = Connected, 3 = ReConnecting, 4 = ReConnected
const NET_STATUS_DISCONNECTED = 1;
const NET_STATUS_CONNECTED = 2;
const NET_STATUS_RECONNECTED = 4;

const RECONNECT_BASE_MS = 5_000;
const RECONNECT_MAX_MS = 5 * 60_000;
const MESSAGE_EXPIRY_MS = 30 * 60_000;
const CARD_ROTATE_MS = 9 * 60_000;
const DENIED_CACHE_TTL_MS = 30 * 60_000;
const INBOUND_META_CAP = 500;
const INBOUND_META_TTL_MS = 30 * 60_000;
const STREAM_PUSH_CHUNK_CHARS = 2_000;
const MAX_CHUNK_CHARS = 4_000;
const MAX_UPLOAD_BYTES = 30 * 1024 * 1024;
const MAX_INLINE_IMAGES = 6;
const SEEN_CAP = 1_000;
const STREAMS_CAP = 32;

const HANDLED_MSG_TYPES = new Set([
  "text",
  "audio",
  "image",
  "file",
  "video",
  "reply",
  "fold",
  "link",
  "merge_forward",
  "start_new_session",
]);

const adapterStateSchema = z
  .object({
    version: z.literal(1),
    seen: z.array(z.string().min(1).max(256)).max(SEEN_CAP).default([]),
    own: z.array(z.string().min(1).max(256)).max(SEEN_CAP).default([]),
  })
  .strict();

export interface YachReceiveMessage {
  msgtype: string;
  content: string;
  appID?: string;
  msgId?: string;
  msgIdClient?: string;
  createAt?: string;
  conversationType?: YachConversationType | string;
  conversationId?: string;
  conversationTitle?: string;
  senderId: string;
  senderNick?: string;
  chatbotUserId?: string;
  replyMsgType?: string;
  replyMsgId?: string;
  replyContent?: string;
  originName?: string;
  userJson?: string;
  chatbotUserName?: string;
  audio_text?: string;
  image_recognize_code?: number;
  image_text?: string;
}

export interface TalMsgChannelLike {
  init(bizId: string, options: { userId: string; auth?: { params: Map<string, string> } }): number;
  unInit(): void;
  on(event: string, handler: (...args: unknown[]) => void): void;
  off?(event: string, handler: (...args: unknown[]) => void): void;
}

export interface TalMsgClientLike {
  setSdkConfig(config: unknown): void;
  getInstance(type: number): TalMsgChannelLike;
}

export interface TalMsgClientConstructorLike {
  new (appId: string, appVersion?: string, bizId?: string): TalMsgClientLike;
  readonly CHANNEL: number;
  getVersion?(): string;
}

export interface YachAdapterDeps {
  loadSdk?: () => Promise<TalMsgClientConstructorLike>;
  api?: YachApiClient;
  fetchImpl?: FetchLike;
  cosUploadImpl?: CosUploadLike;
  now?: () => number;
  reconnectBaseMs?: number;
}

interface InboundReplyMeta {
  expressionMsgId: string;
  fromUserId: string;
  sessionId: string;
  sessionType: YachConversationType;
}

interface StreamRecord {
  chatId: string;
  toId: string;
  sessionType: YachConversationType;
  cardMsgId: string | null;
  createdAt: number;
  broken: boolean;
  pushedText: string;
  pushedContentText: string;
  lastPushWasStatus: boolean;
  statusPushCount: number;
  pushCount: number;
  streamedChars: number;
  streamedImages: ExtractedMarkdownImage[];
  pushChain: WriteChain;
  expressionMeta: InboundReplyMeta | null;
  expressionActive: boolean;
}

const CAPABILITIES: ChannelCapabilities = {
  progress: "stream",
  markdown: "native",
  uploadImage: true,
  uploadFile: true,
  reactions: true,
  typing: false,
  maxChunkChars: MAX_CHUNK_CHARS,
  threads: false,
  streamFullMessage: true,
  interactiveCards: true,
};

let cachedSdkCtor: TalMsgClientConstructorLike | null = null;
const sdkLeakedIntervals = new Set<ReturnType<typeof setInterval>>();
const sdkLeakedTimeouts = new Set<ReturnType<typeof setTimeout>>();
const sdkActiveWebSockets = new Set<{ on?: (ev: string, fn: () => void) => void; terminate?: () => void; _socket?: { destroy?: () => void } }>();
let activeYachAdapters = 0;

function cleanupSharedSdkResources(): void {
  for (const t of sdkLeakedIntervals) {
    clearInterval(t);
  }
  sdkLeakedIntervals.clear();
  for (const t of sdkLeakedTimeouts) {
    clearTimeout(t);
  }
  sdkLeakedTimeouts.clear();
  for (const ws of [...sdkActiveWebSockets]) {
    try {
      ws.on?.("error", () => {});
      ws.terminate?.();
      ws._socket?.destroy?.();
    } catch {
      // ignore teardown errors
    }
  }
  sdkActiveWebSockets.clear();
}

/**
 * Load the vendored CJS `tal-msg-sdk` inside an isolated module-scoped timer & WebSocket wrapper.
 *
 * Why: vendored `tal-msg-sdk` has two shutdown leaks inside minified code:
 *   1) `SimpleCache.init()` sets `this.timer = setInterval(...), this.timer = null`, making `destroy()` unable
 *      to clear the interval; `RemoteLog`/`MessageManager` also create unref-less intervals asynchronously.
 *   2) `Channel.mUnInit()` defers `proxy.logout()` via `setTimeout(..., 0)` without calling `ws.terminate()`.
 *
 * Wrapping only this CJS module's local `setInterval`, `setTimeout`, and `require("ws")` guarantees:
 *   - zero mutation of `globalThis` timers or the vendored bundle
 *   - every sync & async SDK timer is `.unref()`'d immediately and cleared on shutdown
 *   - every SDK WebSocket is deterministically terminated when all Yach adapters stop
 */
export function loadVendoredSdkSandboxed(): TalMsgClientConstructorLike | null {
  for (const dir of pluginDirectories()) {
    const filePath = join(dir, "server", "channels", "yach", "vendor", "tal-msg-sdk", "index.cjs");
    if (!existsSync(filePath)) continue;
    const source = readFileSync(filePath, "utf8");
    const realRequire = createRequire(filePath);
    const wrappedRequire = (specifier: string): unknown => {
      const mod = realRequire(specifier);
      if (specifier === "ws" && typeof mod === "function") {
        const RawWs = mod as new (...args: unknown[]) => {
          on?: (ev: string, fn: (...a: unknown[]) => void) => void;
          once?: (ev: string, fn: (...a: unknown[]) => void) => void;
          terminate?: () => void;
          _socket?: { destroy?: () => void };
        };
        return new Proxy(RawWs, {
          construct(target, args, newTarget) {
            const ws = Reflect.construct(target, args, newTarget) as {
              on?: (ev: string, fn: (...a: unknown[]) => void) => void;
              once?: (ev: string, fn: (...a: unknown[]) => void) => void;
              terminate?: () => void;
              _socket?: { destroy?: () => void };
            };
            sdkActiveWebSockets.add(ws);
            ws.once?.("close", () => {
              sdkActiveWebSockets.delete(ws);
            });
            return ws;
          },
        });
      }
      return mod;
    };
    const wrappedSetInterval = ((...args: Parameters<typeof setInterval>) => {
      const handle = setInterval(...args);
      (handle as { unref?: () => void }).unref?.();
      sdkLeakedIntervals.add(handle);
      return handle;
    }) as typeof setInterval;
    const wrappedSetTimeout = ((
      fn: (...args: unknown[]) => void,
      delay?: number,
      ...args: unknown[]
    ) => {
      let handle!: ReturnType<typeof setTimeout>;
      handle = setTimeout(
        (...cbArgs: unknown[]) => {
          sdkLeakedTimeouts.delete(handle);
          fn(...cbArgs);
        },
        delay,
        ...args,
      );
      (handle as { unref?: () => void }).unref?.();
      sdkLeakedTimeouts.add(handle);
      return handle;
    }) as typeof setTimeout;

    const cjsModule: { exports: unknown } = { exports: {} };
    const wrapper = vm.runInThisContext(
      `(function(exports, require, module, __filename, __dirname, setInterval, setTimeout) {\n${source}\n})`,
      { filename: filePath },
    ) as (
      exports: unknown,
      require: (id: string) => unknown,
      module: { exports: unknown },
      filename: string,
      dir: string,
      si: typeof setInterval,
      st: typeof setTimeout,
    ) => void;
    wrapper(
      cjsModule.exports,
      wrappedRequire,
      cjsModule,
      filePath,
      dirname(filePath),
      wrappedSetInterval,
      wrappedSetTimeout,
    );
    const exported = cjsModule.exports as { default?: TalMsgClientConstructorLike } & TalMsgClientConstructorLike;
    return (exported.default ?? exported) as TalMsgClientConstructorLike;
  }
  return null;
}

async function defaultLoadSdk(): Promise<TalMsgClientConstructorLike> {
  if (!cachedSdkCtor) {
    const sandboxed = loadVendoredSdkSandboxed();
    if (sandboxed) {
      cachedSdkCtor = sandboxed;
    } else {
      const loaded = await loadPackage<{ default?: TalMsgClientConstructorLike } & TalMsgClientConstructorLike>(
        "./server/channels/yach/vendor/tal-msg-sdk/index.cjs",
      );
      cachedSdkCtor = (loaded.default ?? loaded) as TalMsgClientConstructorLike;
    }
  }
  return cachedSdkCtor;
}

export function shouldHandleYachMessage(msgtype: string | undefined): boolean {
  return typeof msgtype === "string" && HANDLED_MSG_TYPES.has(msgtype);
}

export function isYachMessageExpired(
  createAt: string | undefined,
  nowMs = Date.now(),
  expiryMs = MESSAGE_EXPIRY_MS,
): boolean {
  if (!createAt) return false;
  const parsed = Number.parseInt(createAt, 10);
  if (Number.isNaN(parsed)) return false;
  return nowMs - parsed > expiryMs;
}

/** 群聊消息去除前置 @机器人 mention（优先匹配完整 chatbotUserName 及去括号简称）。 */
export function stripYachBotMention(text: string, botName?: string): string {
  if (botName) {
    const full = botName.trim();
    const short = full.replace(/\(.*\)$/, "").trim();
    const candidates = [...new Set([full, short].filter(Boolean))].sort((a, b) => b.length - a.length);
    if (candidates.length > 0) {
      const pattern = candidates.map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
      return text.replace(new RegExp(`^(@(?:${pattern})\\s*)+`, "u"), "").trim();
    }
  }
  return text.replace(/^(@\S+\s*)*/u, "").trim();
}

export function resolveYachMessageBody(message: Pick<
  YachReceiveMessage,
  "msgtype" | "content" | "audio_text" | "image_recognize_code" | "image_text"
>): string {
  if (message.msgtype === "start_new_session") return "/new";
  if (message.msgtype === "audio" && message.audio_text?.trim()) {
    return message.audio_text.trim();
  }
  if (message.msgtype === "image") {
    if (message.image_recognize_code === 200 && message.image_text) {
      try {
        const parsed = JSON.parse(message.image_text) as Array<{ texts?: string }>;
        if (Array.isArray(parsed)) {
          return parsed
            .map((entry) => entry?.texts ?? "")
            .filter(Boolean)
            .join("\n")
            .trim();
        }
      } catch {
        return "";
      }
    }
    return "";
  }
  if (message.msgtype === "file" || message.msgtype === "video") {
    return "";
  }
  return (message.content ?? "").trim();
}

function parseEnvelopeMessage(data: unknown): YachReceiveMessage | null {
  try {
    const envelope = (typeof data === "string" ? JSON.parse(data) : data) as Record<string, unknown> | null;
    if (!envelope || typeof envelope !== "object") return null;
    const inner = "data" in envelope ? envelope.data : envelope;
    const message = (typeof inner === "string" ? JSON.parse(inner) : inner) as YachReceiveMessage | null;
    if (!message || typeof message !== "object" || typeof message.msgtype !== "string") return null;
    return message;
  } catch {
    return null;
  }
}

function sanitizeFileName(raw: string | undefined, fallback: string): string {
  const base = basename((raw ?? "").trim() || fallback).replace(/[^A-Za-z0-9._\-\u4e00-\u9fa5]/g, "_");
  return base.slice(0, 120) || fallback;
}

function inferImageExt(contentType: string | null): string {
  if (!contentType) return ".jpg";
  if (contentType.includes("png")) return ".png";
  if (contentType.includes("gif")) return ".gif";
  if (contentType.includes("webp")) return ".webp";
  if (contentType.includes("bmp")) return ".bmp";
  return ".jpg";
}

function markdownTitle(text: string): string {
  const firstLine = text.split(/\r?\n/).find((line) => line.trim())?.trim() ?? "回复";
  return clampText(firstLine.replace(/^[#>*`\-+\s]+/, ""), 50) || "回复";
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

class YachAdapter implements ChannelAdapter {
  readonly channel = "yach" as const;
  readonly capabilities = CAPABILITIES;
  readonly remembersOwnMessages = true;

  readonly #ctx: AdapterContext<YachConnection>;
  readonly #deps: YachAdapterDeps;
  readonly #statePath: string;
  readonly #writeChain = new WriteChain();
  readonly #now: () => number;
  readonly #reconnectBaseMs: number;
  readonly #streams = new Map<string, StreamRecord>();
  readonly #latestInbound = new LRUCache<string, InboundReplyMeta>({
    max: INBOUND_META_CAP,
    ttl: INBOUND_META_TTL_MS,
  });
  readonly #inboundByMsgId = new LRUCache<string, InboundReplyMeta>({
    max: INBOUND_META_CAP,
    ttl: INBOUND_META_TTL_MS,
  });

  #api: YachApiClient | null = null;
  #channel: TalMsgChannelLike | null = null;
  #stopController = new AbortController();
  #reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  #countedActive = false;
  #failCount = 0;
  #abortHandler: (() => void) | null = null;
  #stopped = false;
  #seen = createPersistentDeduper(SEEN_CAP);
  #own = createPersistentDeduper(SEEN_CAP);
  #streamSeq = 0;
  #cosUploadDeniedUntil = 0;
  #externalImageMsgDeniedUntil = 0;
  #handlers: {
    onNetStatus: (data: unknown) => void;
    onAuthResponse: (data: unknown) => void;
    onKickout: (data: unknown) => void;
    onRecvMsg: (data: unknown) => void;
  } | null = null;

  constructor(ctx: AdapterContext<YachConnection>, deps: YachAdapterDeps = {}) {
    this.#ctx = ctx;
    this.#deps = deps;
    this.#statePath = join(ctx.dataDir, "yach-state.json");
    this.#now = deps.now ?? (() => Date.now());
    this.#reconnectBaseMs = deps.reconnectBaseMs ?? RECONNECT_BASE_MS;
  }

  async start(): Promise<void> {
    this.#stopped = false;
    this.#stopController = new AbortController();
    this.#abortHandler = () => {
      void this.stop();
    };
    this.#ctx.signal.addEventListener("abort", this.#abortHandler, { once: true });
    const appKey = this.#ctx.config.appKey?.trim();
    const appSecret = this.#ctx.secrets.appSecret?.trim();
    if (!appKey || !appSecret) {
      throw new UserFacingError("缺少知音楼 App Key 或 App Secret 凭据。");
    }

    await this.#loadState();

    this.#api =
      this.#deps.api ??
      new YachApiClient({
        baseUrl: this.#ctx.config.baseUrl ?? DEFAULT_YACH_BASE_URL,
        appKey,
        appSecret,
        fetchImpl: this.#deps.fetchImpl,
        cosUploadImpl: this.#deps.cosUploadImpl,
        now: this.#now,
        signal: this.#stopController.signal,
      });

    // 启动前先校验 OAPI 凭据可用，凭据无效立即报错给 UI。
    await this.#api.getAccessToken(true);

    const loadSdk = this.#deps.loadSdk ?? defaultLoadSdk;
    let TalMsgClient: TalMsgClientConstructorLike;
    try {
      TalMsgClient = await loadSdk();
    } catch (error) {
      throw new UserFacingError(`加载知音楼 Channel SDK 失败：${describeError(error)}`);
    }

    const channelAppId = this.#ctx.config.channelAppId?.trim() || DEFAULT_YACH_CHANNEL_APP_ID;
    const client = new TalMsgClient(channelAppId, "1.0.0");
    client.setSdkConfig({
      proxyConfig: { ...CHANNEL_SDK_CONFIG.proxy },
      remoteLogConfig: { ...CHANNEL_SDK_CONFIG.logServer },
      extra: { location: "China", logLevel: "warn" },
    });
    const channel = client.getInstance(TalMsgClient.CHANNEL);
    this.#channel = channel;
    if (!this.#countedActive) {
      this.#countedActive = true;
      activeYachAdapters += 1;
    }

    const onNetStatus = (data: unknown) => this.#onNetStatus(data);
    const onAuthResponse = (data: unknown) => this.#onAuthResponse(data);
    const onKickout = (data: unknown) => this.#onKickout(data);
    const onRecvMsg = (data: unknown) => {
      void this.#onRecvMsg(data).catch((error) => {
        this.#ctx.log("error", `处理知音楼消息异常：${describeError(error)}`);
      });
    };
    this.#handlers = { onNetStatus, onAuthResponse, onKickout, onRecvMsg };

    channel.on("netStatusChange", onNetStatus);
    channel.on("authResponse", onAuthResponse);
    channel.on("kickout", onKickout);
    channel.on("recvMsg", onRecvMsg);

    this.#doInit(false);
    this.#ctx.log("info", `知音楼 Channel SDK 已启动（appId=${channelAppId}, version=${TalMsgClient.getVersion?.() ?? "unknown"}）`);
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    if (this.#abortHandler) {
      this.#ctx.signal.removeEventListener("abort", this.#abortHandler);
      this.#abortHandler = null;
    }
    if (this.#reconnectTimer !== null) {
      clearTimeout(this.#reconnectTimer);
      this.#reconnectTimer = null;
    }
    this.#stopController.abort();

    for (const streamId of [...this.#streams.keys()]) {
      await this.streamAbort(streamId).catch(() => {});
    }

    if (this.#channel) {
      if (this.#handlers && this.#channel.off) {
        this.#channel.off("netStatusChange", this.#handlers.onNetStatus);
        this.#channel.off("authResponse", this.#handlers.onAuthResponse);
        this.#channel.off("kickout", this.#handlers.onKickout);
        this.#channel.off("recvMsg", this.#handlers.onRecvMsg);
      }
      try {
        this.#channel.unInit();
      } catch (error) {
        this.#ctx.log("warn", `知音楼 Channel SDK 停止时 unInit 失败：${describeError(error)}`);
      }
      // Work around vendored tal-msg-sdk quirk: `mUnInit()` defers `proxy.logout()` via `setTimeout(..., 0)`
      // and leaves the underlying `ws` TLSSocket / business `heartbeatManager` ref'd during shutdown, causing
      // Paseo's 2000ms soft-shutdown timer to SIGTERM the plugin worker. Deterministically tear them down here.
      try {
        const chAny = this.#channel as unknown as {
          core?: {
            heartbeatManager?: { stop?: () => void };
            remoteLog?: { sendMessageTask?: ReturnType<typeof setInterval> | null; destroy?: () => void };
            messageManager?: { timer?: Map<unknown, ReturnType<typeof setInterval>> };
            timers?: Map<unknown, ReturnType<typeof setTimeout>> | Record<string, ReturnType<typeof setTimeout>>;
            proxy?: {
              logout?: () => void;
              closeConn?: () => void;
              heartbeatManager?: { stop?: () => void };
              remoteLog?: { sendMessageTask?: ReturnType<typeof setInterval> | null; destroy?: () => void };
              conn?: {
                clearConnectTimeout?: () => void;
                close?: () => void;
                websocket?: {
                  on?: (ev: string, fn: () => void) => void;
                  terminate?: () => void;
                  close?: () => void;
                  _socket?: { destroy?: () => void; unref?: () => void };
                };
              };
            };
          };
        };
        const core = chAny.core;
        core?.heartbeatManager?.stop?.();
        if (core?.remoteLog?.sendMessageTask) clearInterval(core.remoteLog.sendMessageTask);
        core?.remoteLog?.destroy?.();
        if (core?.messageManager?.timer instanceof Map) {
          for (const t of core.messageManager.timer.values()) clearInterval(t);
          core.messageManager.timer.clear();
        }
        if (core?.timers instanceof Map) {
          for (const t of core.timers.values()) clearTimeout(t);
          core.timers.clear();
        }
        const proxy = core?.proxy;
        proxy?.heartbeatManager?.stop?.();
        if (proxy?.remoteLog?.sendMessageTask) clearInterval(proxy.remoteLog.sendMessageTask);
        proxy?.remoteLog?.destroy?.();
        proxy?.logout?.();
        proxy?.closeConn?.();
        const ws = proxy?.conn?.websocket;
        if (ws) {
          ws.on?.("error", () => {});
          ws.terminate?.();
          ws._socket?.destroy?.();
        }
        proxy?.conn?.clearConnectTimeout?.();
      } catch {
        // best-effort teardown of internal SDK handles
      }
      this.#channel = null;
    }
    if (this.#countedActive) {
      this.#countedActive = false;
      activeYachAdapters = Math.max(0, activeYachAdapters - 1);
      if (activeYachAdapters === 0) {
        cleanupSharedSdkResources();
      }
    }
    this.#handlers = null;
    await this.#writeChain.drain().catch(() => {});
  }

  async testConnection(): Promise<{ ok: boolean; detail?: string }> {
    try {
      const api =
        this.#api ??
        this.#deps.api ??
        new YachApiClient({
          baseUrl: this.#ctx.config.baseUrl ?? DEFAULT_YACH_BASE_URL,
          appKey: this.#ctx.config.appKey?.trim() ?? "",
          appSecret: this.#ctx.secrets.appSecret?.trim() ?? "",
          fetchImpl: this.#deps.fetchImpl,
          cosUploadImpl: this.#deps.cosUploadImpl,
          now: this.#now,
        });
      await api.getAccessToken(true);
      return { ok: true };
    } catch (error) {
      return { ok: false, detail: describeError(error) };
    }
  }

  isOwnMessage(messageId: string): boolean {
    return this.#own.has(messageId);
  }

  rememberOwnMessage(messageId: string): void {
    this.#rememberOwn(messageId);
  }

  async sendText(outbound: OutboundText): Promise<SendResult> {
    const api = this.#requireApi();
    const { toId, conversationType } = resolveYachTarget(outbound.chatId);
    const { cleanedText, images } = extractMarkdownImages(outbound.text);
    const bodyText = cleanedText || outbound.text;

    let msgId: string | undefined;

    if (outbound.card) {
      let effectiveCard = outbound.card;
      const hasFallbackCoverUrl = Boolean(effectiveCard.coverImageUrl && /^https?:\/\//i.test(effectiveCard.coverImageUrl));
      if (effectiveCard.coverImagePath && existsSync(effectiveCard.coverImagePath) && !(this.#isCosUploadDenied() && hasFallbackCoverUrl)) {
        try {
          const data = await readFile(effectiveCard.coverImagePath);
          if (data.byteLength > 0 && data.byteLength <= MAX_UPLOAD_BYTES) {
            const filename = sanitizeFileName(basename(effectiveCard.coverImagePath), "cover.png");
            const cosUrl = await api.uploadMedia({
              filename,
              data,
              contentType: detectYachContentType(filename),
              cosType: "image",
            });
            effectiveCard = { ...effectiveCard, coverImageUrl: cosUrl };
          }
        } catch (error) {
          const classified = classifyDeliveryError("yach", error);
          const msg = describeError(error);
          if (classified.code === "170012" || msg.includes("170012")) this.#markCosUploadDenied();
          this.#ctx.log("warn", `知音楼卡片封面 COS 上传失败，回退已有链接：${msg}`);
        }
      }
      msgId = await this.#sendCardWithFallback(api, toId, conversationType, bodyText, effectiveCard);
    } else if (cleanedText || images.length === 0) {
      msgId = await this.#sendMarkdownWithTextFallback(api, toId, conversationType, bodyText);
    }

    if (images.length > 0) {
      const lastImageId = await this.#sendExtractedImages(outbound.chatId, toId, conversationType, images);
      if (!msgId && lastImageId) msgId = lastImageId;
    }

    return msgId ? { messageId: msgId } : {};
  }

  async updateCard(messageId: string, chatId: string, text: string, card: OutboundCard): Promise<void> {
    if (!messageId.trim()) return;
    const api = this.#requireApi();
    const { toId, conversationType } = resolveYachTarget(chatId);
    // 官方 /normal/message/sscard/update 当前仅支持私聊 (conversation_type=1)；
    // 群聊降级发送一条简洁文本状态回执，确保群聊审批与操作有明确反馈。
    if (conversationType !== "1") {
      const rawTitle = (card.title || "").trim();
      const summary = rawTitle
        ? (/^[✅❌⚠️🔔⏳]/.test(rawTitle) ? rawTitle : `✅ ${rawTitle}`)
        : (text.trim() ? `✅ ${text.trim()}` : "✅ 已处理");
      const receipt = clampText(summary, 200);
      const sentId = await api.sendMessage({
        toId,
        conversationType,
        payload: { msgtype: "text", text: { content: receipt } },
      });
      if (sentId) this.#rememberOwn(sentId);
      return;
    }
    const payload = buildYachSscardPayload(text, card);
    try {
      await api.updateSscard({
        msgId: messageId,
        toId,
        conversationType,
        payload,
      });
    } catch (error) {
      const classified = classifyDeliveryError("yach", error);
      // 特例：若机器人尚未在开放平台开通 sscard/update 权限（code=170013），或格式不兼容（FORMAT_UNSUPPORTED），
      // 降级发送一张状态回执卡确保用户可见结果；其余不可恢复/瞬时/不确定错误直接短路抛出。
      if (classified.code !== "170013" && classified.errorClass !== "FORMAT_UNSUPPORTED") {
        throw error;
      }
      this.#ctx.log("warn", `知音楼原地更新 sscard 失败，降级补发结果卡片：${describeError(error)}`);
      await this.#sendCardWithFallback(api, toId, conversationType, text, { ...card, style: "interactive" });
    }
  }

  async #sendCardWithFallback(
    api: YachApiClient,
    toId: string,
    conversationType: YachConversationType,
    bodyText: string,
    card: NonNullable<OutboundText["card"]>,
  ): Promise<string | undefined> {
    const hasInteractiveCallbacks = Boolean(card.actions?.some((act) => act.label.trim() && act.callbackUrl.trim()));
    const hasCover = Boolean(card.coverImageUrl?.trim() && /^https?:\/\//i.test(card.coverImageUrl.trim()));
    const hasJumpUrl = Boolean(card.actionUrl?.trim());

    type CardTier = "action_card" | "link" | "sscard";
    let tiers: CardTier[];
    if (hasInteractiveCallbacks || card.style === "interactive") {
      tiers = hasJumpUrl ? ["sscard", "action_card"] : ["sscard"];
    } else if (card.style === "link" && hasCover && hasJumpUrl) {
      tiers = ["link", "action_card"];
    } else if ((card.style === "action_card" || hasCover) && hasJumpUrl) {
      // Yach action_card strictly requires a jump target (single_url or btn_json_list; otherwise code=10003).
      tiers = ["action_card", "sscard"];
    } else {
      tiers = hasJumpUrl ? ["sscard", "action_card"] : ["sscard"];
    }

    for (let i = 0; i < tiers.length; i += 1) {
      const tier = tiers[i]!;
      const nextTier = tiers[i + 1] ?? "markdown";
      try {
        const payload: YachMessagePayload =
          tier === "action_card"
            ? buildYachActionCardPayload(bodyText, card)
            : tier === "link"
              ? buildYachLinkPayload(bodyText, card)
              : buildYachSscardPayload(bodyText, card);
        const msgId = await api.sendMessage({
          toId,
          conversationType,
          payload,
        });
        if (msgId) this.#rememberOwn(msgId);
        return msgId;
      } catch (cardError) {
        const classified = classifyDeliveryError("yach", cardError);
        if (classified.errorClass !== "FORMAT_UNSUPPORTED") {
          throw cardError;
        }
        this.#ctx.log("warn", `知音楼 ${tier} 发送失败，降级 ${nextTier}：${describeError(cardError)}`);
      }
    }

    // Final fallback: `markdown` -> `text`
    const fallbackTitle = card.title?.trim() || markdownTitle(bodyText);
    const fallbackBody = card.actionUrl
      ? `${bodyText}\n\n[${card.actionLabel || "查看详情"}](${card.actionUrl})`
      : bodyText;
    return this.#sendMarkdownWithTextFallback(api, toId, conversationType, fallbackBody, fallbackTitle);
  }

  async #sendMarkdownWithTextFallback(
    api: YachApiClient,
    toId: string,
    conversationType: YachConversationType,
    text: string,
    explicitTitle?: string,
  ): Promise<string | undefined> {
    try {
      const msgId = await api.sendMessage({
        toId,
        conversationType,
        payload: {
          msgtype: "markdown",
          markdown: { title: explicitTitle || markdownTitle(text), text },
        },
      });
      if (msgId) this.#rememberOwn(msgId);
      return msgId;
    } catch (markdownError) {
      const classified = classifyDeliveryError("yach", markdownError);
      if (classified.errorClass !== "FORMAT_UNSUPPORTED") {
        throw markdownError;
      }
      // 若 markdown 消息被平台格式拒收，回退纯文本重试一次。
      this.#ctx.log("warn", `知音楼 markdown 发送失败，回退纯文本：${describeError(markdownError)}`);
      const msgId = await api.sendMessage({
        toId,
        conversationType,
        payload: { msgtype: "text", text: { content: text } },
      });
      if (msgId) this.#rememberOwn(msgId);
      return msgId;
    }
  }

  async #sendExtractedImages(
    chatId: string,
    toId: string,
    conversationType: YachConversationType,
    images: readonly ExtractedMarkdownImage[],
  ): Promise<string | undefined> {
    const api = this.#requireApi();
    let lastMsgId: string | undefined;
    for (const img of images.slice(0, MAX_INLINE_IMAGES)) {
      try {
        if (img.kind === "remote") {
          const url = img.hostedUrl || img.source;
          const sent = await this.sendMedia({
            chatId,
            kind: "image",
            path: "",
            name: "image.png",
            url,
          });
          if (sent.messageId) lastMsgId = sent.messageId;
        } else if (img.kind === "data") {
          const decoded = decodeDataImageUri(img.source);
          if (decoded && !(this.#isCosUploadDenied() && img.hostedUrl)) {
            try {
              const filename = `image${decoded.ext}`;
              const cosUrl = await api.uploadMedia({
                filename,
                data: decoded.buffer,
                contentType: decoded.mime,
                cosType: "image",
              });
              const msgId = await api.sendMessage({
                toId,
                conversationType,
                payload: {
                  msgtype: "image",
                  image: { url: cosUrl, file_name: filename, file_size: String(decoded.buffer.byteLength) },
                },
              });
              if (msgId) {
                this.#rememberOwn(msgId);
                lastMsgId = msgId;
              }
              continue;
            } catch (cosErr) {
              const classified = classifyDeliveryError("yach", cosErr);
              if (classified.code === "170012" || describeError(cosErr).includes("170012")) {
                this.#markCosUploadDenied();
              }
              if (!img.hostedUrl || (classified.code !== "170012" && classified.errorClass !== "FORMAT_UNSUPPORTED")) {
                throw cosErr;
              }
            }
          }
          if (img.hostedUrl) {
            const sent = await this.sendMedia({
              chatId,
              kind: "image",
              path: "",
              name: "image.png",
              url: img.hostedUrl,
            });
            if (sent.messageId) lastMsgId = sent.messageId;
          }
        } else if (existsSync(img.source)) {
          const sent = await this.sendMedia({
            chatId,
            kind: "image",
            path: img.source,
            name: basename(img.source),
            ...(img.hostedUrl ? { url: img.hostedUrl } : {}),
          });
          if (sent.messageId) lastMsgId = sent.messageId;
        } else if (img.hostedUrl) {
          const sent = await this.sendMedia({
            chatId,
            kind: "image",
            path: "",
            name: basename(img.source) || "image.png",
            url: img.hostedUrl,
          });
          if (sent.messageId) lastMsgId = sent.messageId;
        }
      } catch (error) {
        this.#ctx.log("warn", `知音楼独立图片发送失败，已跳过（${img.source.slice(0, 80)}）：${describeError(error)}`);
      }
    }
    return lastMsgId;
  }

  async sendMedia(outbound: OutboundMedia): Promise<SendResult> {
    const api = this.#requireApi();
    const { toId, conversationType } = resolveYachTarget(outbound.chatId);
    const fallbackUrl = outbound.url?.trim() && /^https?:\/\//i.test(outbound.url.trim()) ? outbound.url.trim() : "";

    let data: Buffer | null = null;
    if (outbound.path) {
      try {
        data = await readFile(outbound.path);
      } catch {
        if (!fallbackUrl || outbound.kind !== "image") {
          throw new UserFacingError(`待发送的本地文件不存在或无法读取：${outbound.path}`);
        }
      }
    } else if (!fallbackUrl || outbound.kind !== "image") {
      throw new UserFacingError("待发送的本地文件路径为空。");
    }

    if (data && data.byteLength > MAX_UPLOAD_BYTES) {
      throw new UserFacingError(`文件超过知音楼 30 MB 上传上限（当前 ${(data.byteLength / (1024 * 1024)).toFixed(1)} MB）。`);
    }

    if (outbound.caption?.trim()) {
      await this.sendText({ chatId: outbound.chatId, text: outbound.caption });
    }

    const filename = sanitizeFileName(
      outbound.name ?? (outbound.path ? basename(outbound.path) : undefined),
      outbound.kind === "image" ? "image.png" : "file.bin",
    );
    const kind = outbound.kind === "image" ? "image" : detectYachMediaKind(filename);
    const contentType = outbound.mime || detectYachContentType(filename);
    const cosType = kind === "file" ? "file" : "image";

    let mediaUrl: string | null = null;
    if (data && !(this.#isCosUploadDenied() && kind === "image" && fallbackUrl)) {
      try {
        mediaUrl = await api.uploadMedia({ filename, data, contentType, cosType });
      } catch (error) {
        const classified = classifyDeliveryError("yach", error);
        const msg = describeError(error);
        if (classified.code === "170012" || msg.includes("170012")) {
          this.#markCosUploadDenied();
        }
        // 特例：COS 无权限（code=170012）或格式不兼容时降级托管外链；其余不可恢复/瞬时错误短路抛出。
        if (
          kind === "image" &&
          fallbackUrl &&
          (classified.code === "170012" || classified.errorClass === "FORMAT_UNSUPPORTED")
        ) {
          this.#ctx.log("warn", `知音楼 COS 上传图片失败，回退公网托管链接：${msg}`);
          mediaUrl = fallbackUrl;
        } else {
          throw error;
        }
      }
    } else if (kind === "image" && fallbackUrl) {
      mediaUrl = fallbackUrl;
    }

    if (!mediaUrl) {
      throw new UserFacingError(`待发送的文件上传失败：${filename}`);
    }

    let payload: YachMessagePayload;
    if (kind === "image") {
      payload = {
        msgtype: "image",
        image: {
          url: mediaUrl,
          file_name: filename,
          ...(data ? { file_size: String(data.byteLength) } : {}),
        },
      };
    } else if (kind === "video") {
      payload = { msgtype: "video", video: { name: filename, url: mediaUrl, size: String(data?.byteLength ?? 0) } };
    } else {
      payload = { msgtype: "file", file: { name: filename, url: mediaUrl, size: String(data?.byteLength ?? 0) } };
    }

    let msgId: string | undefined;
    const isExternalFallbackImage = kind === "image" && Boolean(fallbackUrl) && mediaUrl === fallbackUrl;
    const readableCardTitle = (() => {
      const explicit = outbound.caption?.trim();
      if (explicit) return explicit;
      if (!filename || /^(?:image\.[a-z0-9]+|[a-f0-9]{16,}\.[a-z0-9]+)$/i.test(filename)) {
        return "图片预览";
      }
      return filename;
    })();
    const sendAsCoverCard = () =>
      this.#sendCardWithFallback(api, toId, conversationType, outbound.caption?.trim() || "点击下方查看高清原图", {
        kind: "notice",
        style: "action_card",
        title: readableCardTitle,
        coverImageUrl: mediaUrl!,
        actionUrl: mediaUrl!,
        actionLabel: "查看高清原图",
      });

    if (isExternalFallbackImage && this.#isExternalImageMsgDenied()) {
      msgId = await sendAsCoverCard();
    } else {
      try {
        msgId = await api.sendMessage({ toId, conversationType, payload });
      } catch (error) {
        const classified = classifyDeliveryError("yach", error);
        if (kind !== "image" || !fallbackUrl || classified.errorClass !== "FORMAT_UNSUPPORTED") {
          throw error;
        }
        const msg = describeError(error);
        if (isExternalFallbackImage && (classified.code === "20007" || classified.code === "10003")) {
          this.#markExternalImageMsgDenied();
        }
        this.#ctx.log("warn", `知音楼原生图片消息发送失败，降级封面卡片发送：${msg}`);
        msgId = await sendAsCoverCard();
      }
    }
    if (msgId) this.#rememberOwn(msgId);
    return msgId ? { messageId: msgId } : {};
  }

  async addReaction(messageId: string, chatId: string, emoji: string): Promise<void> {
    const api = this.#requireApi();
    const { toId, conversationType } = resolveYachTarget(chatId);
    const meta = this.#resolveInboundMeta(chatId, messageId);
    const fromUserId = meta?.fromUserId ?? toId;
    await api.toggleExpression({
      sessionId: meta?.sessionId ?? toId,
      sessionType: meta?.sessionType ?? conversationType,
      msgId: meta?.expressionMsgId ?? messageId,
      expression: emoji,
      fromUserId,
    });
  }

  async streamStart(chatId: string, replyToId?: string): Promise<{ streamId: string }> {
    const api = this.#requireApi();
    const { toId, conversationType } = resolveYachTarget(chatId);
    const streamId = `yach-stream-${++this.#streamSeq}`;
    if (this.#streams.size >= STREAMS_CAP) {
      const oldest = this.#streams.keys().next().value;
      if (oldest) this.#streams.delete(oldest);
    }

    const expression = this.#typingExpression();
    const expressionMeta = expression ? this.#resolveInboundMeta(chatId, replyToId) : null;
    let expressionActive = false;
    if (expression && expressionMeta) {
      try {
        await api.toggleExpression({
          sessionId: expressionMeta.sessionId,
          sessionType: expressionMeta.sessionType,
          msgId: expressionMeta.expressionMsgId,
          expression,
          fromUserId: expressionMeta.fromUserId,
        });
        expressionActive = true;
      } catch (error) {
        this.#ctx.log("warn", `知音楼贴处理中表情失败，已忽略：${describeError(error)}`);
      }
    }

    let cardMsgId: string | null = null;
    let broken = false;
    try {
      cardMsgId = await api.createStreamCard({ toId, sessionType: conversationType });
    } catch (error) {
      const classified = classifyDeliveryError("yach", error);
      if (classified.errorClass === "PERMANENT") {
        if (expressionActive && expression && expressionMeta) {
          await api
            .toggleExpression({
              sessionId: expressionMeta.sessionId,
              sessionType: expressionMeta.sessionType,
              msgId: expressionMeta.expressionMsgId,
              expression,
              fromUserId: expressionMeta.fromUserId,
            })
            .catch(() => {});
        }
        throw error;
      }
      broken = true;
      this.#ctx.log("warn", `知音楼流式卡片创建失败，完成时将降级普通消息发送：${describeError(error)}`);
    }

    this.#streams.set(streamId, {
      chatId,
      toId,
      sessionType: conversationType,
      cardMsgId,
      createdAt: this.#now(),
      broken,
      pushedText: "",
      pushedContentText: "",
      lastPushWasStatus: false,
      statusPushCount: 0,
      pushCount: 0,
      streamedChars: 0,
      streamedImages: [],
      pushChain: new WriteChain(),
      expressionMeta,
      expressionActive,
    });
    return { streamId };
  }

  /** 知音楼 /openapi/v2/msg_content/push 为增量追加语义（非覆盖替换），
   * 不写入 "⏳ Xs" 避免污染最终回复；仅在未推正文且接近 10 分钟有效期时自动轮换新卡片。 */
  async streamAppend(streamId: string, _text: string): Promise<void> {
    const record = this.#streams.get(streamId);
    if (!record || record.broken || !record.cardMsgId) return;
    await record.pushChain.run(async () => {
      await this.#rotateCardIfStale(record);
    });
  }

  /** 在思考或调用工具阶段向流式卡片追加低调灰色状态行（不计入 pushedContentText，避免影响尾段对齐）。 */
  async streamStatus(streamId: string, label: string): Promise<void> {
    const trimmed = label.trim();
    if (!trimmed) return;
    const record = this.#streams.get(streamId);
    if (!record || record.broken || !record.cardMsgId || record.statusPushCount >= 5) return;
    await record.pushChain.run(async () => {
      if (record.broken || !record.cardMsgId || record.statusPushCount >= 5) return;
      await this.#rotateCardIfStale(record);
      if (record.broken || !record.cardMsgId) return;
      const api = this.#requireApi();
      const safe = trimmed.replace(/[<>]/g, "");
      const prefix = record.pushedText && !record.pushedText.endsWith("\n\n")
        ? (record.pushedText.endsWith("\n") ? "\n" : "\n\n")
        : "";
      const line = `${prefix}<span style="font-size:12px;color:#8c8c8c;">${safe}</span>\n\n`;
      try {
        await api.pushStreamContent({ msgId: record.cardMsgId, content: line });
        record.pushedText += line;
        record.lastPushWasStatus = true;
        record.statusPushCount += 1;
      } catch (error) {
        this.#ctx.log("warn", `知音楼流式状态行推送失败，已忽略：${describeError(error)}`);
      }
    });
  }

  /** 实时增量推送模型正文 delta 到知音楼流式卡片（串行保序）。 */
  async streamContent(streamId: string, delta: string, _accumulated: string): Promise<void> {
    if (!delta) return;
    const record = this.#streams.get(streamId);
    if (!record || record.broken || !record.cardMsgId) return;
    await record.pushChain.run(async () => {
      if (record.broken || !record.cardMsgId) return;
      await this.#rotateCardIfStale(record);
      if (record.broken || !record.cardMsgId) return;
      const api = this.#requireApi();
      try {
        // Defensively strip any raw Markdown/HTML image syntax before pushing to Yach's
        // append-only stream card so broken `[Image]` icons never get baked into the card.
        let toPush = delta;
        if (toPush.includes("![") || /<img\b/i.test(toPush)) {
          const extracted = extractMarkdownImages(toPush, { stripUnresolved: true });
          for (const img of extracted.images) {
            if (!record.streamedImages.some((existing) => existing.source === img.source)) {
              record.streamedImages.push(img);
            }
          }
          toPush = extracted.cleanedText;
          if (!toPush) return;
        }
        let remainingPrefix = "";
        if (record.lastPushWasStatus) {
          record.lastPushWasStatus = false;
          if (record.pushedText && !record.pushedText.endsWith("\n\n") && !toPush.startsWith("\n")) {
            remainingPrefix = "\n\n";
            toPush = `\n\n${toPush}`;
          }
        }
        for (const chunk of splitChunks(toPush, STREAM_PUSH_CHUNK_CHARS)) {
          await api.pushStreamContent({ msgId: record.cardMsgId, content: chunk });
          record.pushedText += chunk;
          let contentPart = chunk;
          if (remainingPrefix) {
            if (contentPart.startsWith(remainingPrefix)) {
              contentPart = contentPart.slice(remainingPrefix.length);
              remainingPrefix = "";
            } else {
              const overlap = Math.min(remainingPrefix.length, contentPart.length);
              contentPart = contentPart.slice(overlap);
              remainingPrefix = remainingPrefix.slice(overlap);
            }
          }
          record.pushedContentText += contentPart;
          record.pushCount += 1;
          record.streamedChars += contentPart.length;
        }
      } catch (error) {
        record.broken = true;
        this.#ctx.log("warn", `知音楼流式增量推送失败，完成时将降级普通消息：${describeError(error)}`);
      }
    });
  }

  async #rotateCardIfStale(record: StreamRecord): Promise<void> {
    if (record.broken || !record.cardMsgId || record.pushedContentText.length > 0) return;
    if (this.#now() - record.createdAt <= CARD_ROTATE_MS) return;

    const api = this.#requireApi();
    const oldId = record.cardMsgId;
    try {
      await api.closeStreamCard(oldId).catch(() => {});
      record.cardMsgId = await api.createStreamCard({
        toId: record.toId,
        sessionType: record.sessionType,
      });
      record.createdAt = this.#now();
      record.pushedText = "";
      record.lastPushWasStatus = false;
      this.#ctx.log("info", `知音楼流式卡片已轮换：${oldId} → ${record.cardMsgId}`);
    } catch (error) {
      record.broken = true;
      this.#ctx.log("warn", `知音楼流式卡片轮换失败，完成时将降级普通消息：${describeError(error)}`);
    }
  }

  async streamFinish(streamId: string, text: string): Promise<{ messageId?: string }> {
    const record = this.#streams.get(streamId);
    this.#streams.delete(streamId);
    if (!record) return {};

    await record.pushChain.drain().catch(() => {});
    await this.#clearExpression(record);

    const api = this.#requireApi();
    const { cleanedText, images } = extractMarkdownImages(text, { stripUnresolved: true });
    const allImages: ExtractedMarkdownImage[] = [...record.streamedImages];
    for (const img of images) {
      if (!allImages.some((existing) => existing.source === img.source)) {
        allImages.push(img);
      }
    }

    if (!record.broken && record.cardMsgId) {
      try {
        const finalBody = cleanedText || (allImages.length > 0 ? "" : text);
        const tail = record.pushedContentText
          ? computeYachStreamTail(record.pushedContentText, finalBody)
          : finalBody;
        if (tail) {
          const needsStatusGap =
            record.lastPushWasStatus && record.pushedText && !record.pushedText.endsWith("\n\n") && !tail.startsWith("\n");
          const prefixedTail = needsStatusGap ? `\n\n${tail}` : tail;
          record.lastPushWasStatus = false;
          let remainingPrefix = needsStatusGap ? "\n\n" : "";
          for (const chunk of splitChunks(prefixedTail, STREAM_PUSH_CHUNK_CHARS)) {
            await api.pushStreamContent({ msgId: record.cardMsgId, content: chunk });
            record.pushedText += chunk;
            let contentPart = chunk;
            if (remainingPrefix) {
              if (contentPart.startsWith(remainingPrefix)) {
                contentPart = contentPart.slice(remainingPrefix.length);
                remainingPrefix = "";
              } else {
                const overlap = Math.min(remainingPrefix.length, contentPart.length);
                contentPart = contentPart.slice(overlap);
                remainingPrefix = remainingPrefix.slice(overlap);
              }
            }
            record.pushedContentText += contentPart;
            record.streamedChars += contentPart.length;
          }
        }
        await api.closeStreamCard(record.cardMsgId).catch((error) => {
          this.#ctx.log("warn", `知音楼关闭流式卡片失败：${describeError(error)}`);
        });
        this.#ctx.log(
          "info",
          `知音楼流式卡片完成：msgId=${record.cardMsgId}，实时推送 ${record.pushCount} 次（${record.streamedChars} 字），尾段补齐 ${tail.length} 字，总耗时 ${this.#now() - record.createdAt}ms`,
        );
        this.#rememberOwn(record.cardMsgId);
        if (allImages.length > 0) {
          await this.#sendExtractedImages(record.chatId, record.toId, record.sessionType, allImages);
        }
        return { messageId: record.cardMsgId };
      } catch (error) {
        record.broken = true;
        this.#ctx.log("warn", `知音楼流式推送失败，降级普通消息发送：${describeError(error)}`);
        await api.closeStreamCard(record.cardMsgId).catch(() => {});
      }
    } else if (record.cardMsgId) {
      // Ensure broken stream cards are still closed instead of spinning indefinitely.
      await api.closeStreamCard(record.cardMsgId).catch(() => {});
    }

    if (record.cardMsgId && record.streamedChars > 0) {
      this.#rememberOwn(record.cardMsgId);
    }

    const fallbackText = cleanedText || (allImages.length > 0 ? "" : text);
    // 已向流式卡片推过前半段后中途断流时，仅补发未推尾段，避免关掉半截卡后整篇全文复读刷屏。
    const textToSend =
      record.broken && record.streamedChars > 0 && record.pushedContentText
        ? computeYachStreamTail(record.pushedContentText, fallbackText)
        : fallbackText;
    let fallbackMsgId: string | undefined;
    if (textToSend.trim()) {
      const fallback = await this.sendText({ chatId: record.chatId, text: textToSend });
      fallbackMsgId = fallback.messageId;
    } else if (record.cardMsgId && record.streamedChars > 0) {
      fallbackMsgId = record.cardMsgId;
    }
    if (allImages.length > 0) {
      const imgMsgId = await this.#sendExtractedImages(record.chatId, record.toId, record.sessionType, allImages);
      if (imgMsgId) fallbackMsgId = imgMsgId;
    }
    return { messageId: fallbackMsgId };
  }

  async streamAbort(streamId: string): Promise<void> {
    const record = this.#streams.get(streamId);
    this.#streams.delete(streamId);
    if (!record) return;
    await record.pushChain.drain().catch(() => {});
    await this.#clearExpression(record);
    if (record.cardMsgId && this.#api) {
      await this.#api.closeStreamCard(record.cardMsgId).catch(() => {});
    }
  }

  #typingExpression(): string {
    const raw = this.#ctx.config.typingExpression;
    if (raw === undefined) return DEFAULT_YACH_TYPING_EXPRESSION;
    const trimmed = raw.trim();
    if (!trimmed || trimmed.toLowerCase() === "off" || trimmed.toLowerCase() === "none") return "";
    return trimmed;
  }

  async #clearExpression(record: StreamRecord): Promise<void> {
    if (!record.expressionActive || !record.expressionMeta || !this.#api) return;
    const expression = this.#typingExpression();
    if (!expression) return;
    record.expressionActive = false;
    await this.#api
      .toggleExpression({
        sessionId: record.expressionMeta.sessionId,
        sessionType: record.expressionMeta.sessionType,
        msgId: record.expressionMeta.expressionMsgId,
        expression,
        fromUserId: record.expressionMeta.fromUserId,
      })
      .catch((error) => {
        this.#ctx.log("warn", `知音楼撤销处理中表情失败：${describeError(error)}`);
      });
  }

  #doInit(isReconnect: boolean): void {
    const channel = this.#channel;
    if (!channel || this.#stopped) return;
    if (isReconnect) {
      try {
        channel.unInit();
      } catch (error) {
        this.#ctx.log("warn", `知音楼重连前 unInit 失败：${describeError(error)}`);
      }
    }
    const appKey = this.#ctx.config.appKey;
    const appSecret = this.#ctx.secrets.appSecret ?? "";
    try {
      const code = channel.init(CHANNEL_BIZ_ID, {
        userId: appKey,
        auth: {
          params: new Map([
            ["app_key", appKey],
            ["app_secret", appSecret],
          ]),
        },
      });
      this.#ctx.log("info", `知音楼 Channel ${isReconnect ? "重连 " : ""}init 返回码=${code}`);
      if (typeof code === "number" && code !== 0) {
        this.#ctx.log("warn", `知音楼 Channel init 返回非零错误码=${code}，准备重连`);
        this.#scheduleReconnect(`init code=${code}`);
      }
    } catch (error) {
      this.#ctx.log("error", `知音楼 Channel init 抛出异常：${describeError(error)}`);
      this.#ctx.onError(new Error(`知音楼长连接初始化失败：${describeError(error)}`));
      this.#scheduleReconnect("init threw");
    }
  }

  #scheduleReconnect(reason: string): void {
    if (this.#stopped || this.#reconnectTimer !== null) return;
    this.#failCount += 1;
    const cap = Math.min(this.#reconnectBaseMs * 2 ** (this.#failCount - 1), RECONNECT_MAX_MS);
    const minDelay = Math.min(1_000, this.#reconnectBaseMs);
    const delay = Math.max(minDelay, Math.round(Math.random() * cap));
    this.#ctx.log("warn", `知音楼长连接触发重连（${reason}），${delay}ms 后第 ${this.#failCount} 次重试`);
    this.#reconnectTimer = setTimeout(() => {
      this.#reconnectTimer = null;
      if (!this.#stopped) this.#doInit(true);
    }, delay);
    this.#reconnectTimer.unref?.();
  }

  #onNetStatus(data: unknown): void {
    const raw = data !== null && typeof data === "object" ? (data as Record<string, unknown>) : {};
    const statusNum =
      typeof raw.netStatus === "number"
        ? raw.netStatus
        : typeof raw.status === "number"
          ? raw.status
          : undefined;
    if (statusNum === NET_STATUS_CONNECTED || statusNum === NET_STATUS_RECONNECTED) {
      if (this.#failCount > 0) {
        this.#ctx.log("info", "知音楼长连接已恢复，重置重连退避计数");
        this.#failCount = 0;
      }
      this.#ctx.onReady?.();
      return;
    }
    if (statusNum === NET_STATUS_DISCONNECTED) {
      this.#ctx.onError(new Error("知音楼长连接已断开，正在尝试重连"));
      this.#scheduleReconnect(`netStatus=${statusNum}`);
    }
  }

  #onAuthResponse(data: unknown): void {
    const raw = data !== null && typeof data === "object" ? (data as Record<string, unknown>) : {};
    const code = typeof raw.code === "number" ? raw.code : 0;
    if (code !== 0) {
      const detail = typeof raw.msg === "string" && raw.msg ? `（${raw.msg}）` : "";
      this.#ctx.onError(new Error(`知音楼长连接鉴权失败 code=${code}${detail}`));
      try {
        this.#channel?.unInit();
      } catch {
        // ignore
      }
      this.#scheduleReconnect(`auth error code=${code}`);
    } else {
      this.#ctx.onReady?.();
    }
  }

  #onKickout(data: unknown): void {
    this.#ctx.log("warn", `知音楼长连接被踢下线：${JSON.stringify(data)}`);
    this.#ctx.onError(new Error("知音楼长连接被踢下线，正在尝试重连"));
    this.#scheduleReconnect("kicked out");
  }

  async #onRecvMsg(data: unknown): Promise<void> {
    if (this.#stopped) return;
    const message = parseEnvelopeMessage(data);
    if (!message || !shouldHandleYachMessage(message.msgtype)) return;
    if (isYachMessageExpired(message.createAt, this.#now())) {
      this.#ctx.log("info", `知音楼丢弃过期重放消息（createAt=${message.createAt}）`);
      return;
    }

    const appKey = this.#ctx.config.appKey;
    let senderId: string;
    let conversationId: string;
    let msgId: string;
    let content = message.content ?? "";

    try {
      senderId = aesDecrypt(message.senderId, appKey);
      conversationId = message.conversationId ? aesDecrypt(message.conversationId, appKey) : "";
      msgId = message.msgId ? aesDecrypt(message.msgId, appKey) : "";
      if (message.msgtype === "file" && content) {
        content = aesDecrypt(content, appKey);
      }
    } catch (error) {
      this.#ctx.log("error", `知音楼消息字段 AES 解密失败：${describeError(error)}`);
      return;
    }

    const messageId = msgId || message.msgIdClient || "";
    if (!messageId) return;
    if (!this.#seen.add(messageId)) return;

    const conversationType: YachConversationType = message.conversationType === "2" ? "2" : "1";
    const isGroup = conversationType === "2";
    const toId = isGroup ? conversationId : senderId;
    if (!toId) return;
    const chatId = isGroup ? `group:${conversationId}` : `user:${senderId}`;

    let senderName = message.senderNick?.trim() || senderId;
    if (message.userJson) {
      try {
        const parsedUser = JSON.parse(message.userJson) as { name?: string };
        if (parsedUser?.name?.trim()) senderName = parsedUser.name.trim();
      } catch {
        // ignore invalid userJson
      }
    }

    const inboundMeta: InboundReplyMeta = {
      expressionMsgId: message.msgIdClient || messageId,
      fromUserId: senderId,
      sessionId: toId,
      sessionType: conversationType,
    };
    this.#latestInbound.set(chatId, inboundMeta);
    this.#inboundByMsgId.set(messageId, inboundMeta);
    if (message.msgIdClient && message.msgIdClient !== messageId) {
      this.#inboundByMsgId.set(message.msgIdClient, inboundMeta);
    }

    const rawBody = resolveYachMessageBody({ ...message, content });
    const text = isGroup ? stripYachBotMention(rawBody, message.chatbotUserName) : rawBody;

    let replyMsgId: string | undefined;
    if (message.replyMsgId?.trim()) {
      const rawReplyId = message.replyMsgId.trim();
      if (/^\d+$/.test(rawReplyId)) {
        replyMsgId = rawReplyId;
      } else {
        try {
          replyMsgId = aesDecrypt(rawReplyId, appKey) || rawReplyId;
        } catch {
          replyMsgId = rawReplyId;
        }
      }
    }

    const media = await this.#downloadInboundMedia(message.msgtype, content, message.originName, messageId);

    // When a user quotes/replies to an image in group or DM (`replyMsgType === "image"`),
    // download the quoted image as an inbound reference attachment so the AI & Gemini subagent receive it.
    let replyText = message.replyContent?.trim() || "";
    if (message.replyMsgType === "image" && replyText) {
      let quotedUrl = "";
      if (/^https?:\/\//i.test(replyText)) {
        quotedUrl = replyText;
      } else {
        try {
          const decrypted = aesDecrypt(replyText, appKey).trim();
          if (/^https?:\/\//i.test(decrypted)) quotedUrl = decrypted;
        } catch {
          // ignore non-AES replyContent
        }
      }
      if (quotedUrl) {
        const quotedMedia = await this.#downloadInboundMedia(
          "image",
          quotedUrl,
          "quoted-ref.jpg",
          `reply-${messageId}`,
        );
        media.push(...quotedMedia);
      }
      replyText = "[引用图片]";
    }

    const timestamp = (() => {
      const parsed = message.createAt ? Number.parseInt(message.createAt, 10) : Number.NaN;
      return Number.isFinite(parsed) && parsed > 0 ? parsed : this.#now();
    })();

    const normalized: NormalizedMessage = {
      channel: "yach",
      connectionId: this.#ctx.connectionId,
      kind: isGroup ? "group" : "dm",
      chatId,
      senderId,
      senderName,
      messageId,
      timestamp,
      ...(text ? { text } : {}),
      ...(media.length > 0 ? { media } : {}),
      ...(replyMsgId || replyText
        ? {
            replyTo: {
              ...(replyMsgId ? { id: replyMsgId } : {}),
              ...(replyText ? { text: replyText } : {}),
            },
          }
        : {}),
      trigger: {
        // 知音楼群机器人仅接收被 @ 的消息，与 QQ 群同理视为已显式提及。
        mention: isGroup,
        replyToBot: Boolean(replyMsgId && this.isOwnMessage(replyMsgId)),
        command: text.startsWith("/"),
      },
    };

    await this.#flushState();
    if (!normalized.text && (normalized.media?.length ?? 0) === 0) return;
    this.#ctx.onMessage(normalized);
  }

  async #downloadInboundMedia(
    msgtype: string,
    url: string,
    originName: string | undefined,
    messageId: string,
  ): Promise<NormalizedMedia[]> {
    if (!["image", "file", "video"].includes(msgtype)) return [];
    const trimmed = url.trim();
    if (!/^https?:\/\//i.test(trimmed)) return [];
    const api = this.#api;
    if (!api) return [];

    try {
      const settings = await this.#ctx.settings();
      const maxBytes =
        msgtype === "image"
          ? Math.max(1, settings.imageMaxDownloadMb) * 1024 * 1024
          : MAX_UPLOAD_BYTES;
      const { data, contentType } = await api.downloadMedia(trimmed, maxBytes, this.#stopController.signal);
      if (data.byteLength === 0) return [];

      await mkdir(this.#ctx.mediaDir, { recursive: true });
      const fallback =
        msgtype === "image"
          ? `image${inferImageExt(contentType)}`
          : msgtype === "video"
            ? "video.mp4"
            : "file.bin";
      const safeName = sanitizeFileName(originName || (extname(new URL(trimmed).pathname) ? basename(new URL(trimmed).pathname) : fallback), fallback);
      const savedPath = join(this.#ctx.mediaDir, `${messageId.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 48)}-${safeName}`);
      await writeFile(savedPath, data);
      return [
        {
          kind: msgtype === "image" ? "image" : "file",
          path: savedPath,
          mime: contentType?.split(";")[0]?.trim() || detectYachContentType(safeName),
          name: safeName,
        },
      ];
    } catch (error) {
      this.#ctx.log("warn", `知音楼入站媒体下载失败，已跳过：${describeError(error)}`);
      return [];
    }
  }

  #isCosUploadDenied(): boolean {
    return this.#now() < this.#cosUploadDeniedUntil;
  }

  #markCosUploadDenied(): void {
    this.#cosUploadDeniedUntil = this.#now() + DENIED_CACHE_TTL_MS;
  }

  #isExternalImageMsgDenied(): boolean {
    return this.#now() < this.#externalImageMsgDeniedUntil;
  }

  #markExternalImageMsgDenied(): void {
    this.#externalImageMsgDeniedUntil = this.#now() + DENIED_CACHE_TTL_MS;
  }

  #resolveInboundMeta(chatId: string, replyToId?: string): InboundReplyMeta | null {
    if (replyToId) {
      const exact = this.#inboundByMsgId.get(replyToId);
      if (exact) return exact;
    }
    return this.#latestInbound.get(chatId) ?? null;
  }

  #requireApi(): YachApiClient {
    if (!this.#api) throw new UserFacingError("知音楼适配器尚未启动。");
    return this.#api;
  }

  async #loadState(): Promise<void> {
    try {
      const state = await readJson(this.#statePath, (value) => adapterStateSchema.parse(value));
      this.#seen.hydrateIds(state?.seen ?? []);
      this.#own.hydrateIds(state?.own ?? []);
    } catch (error) {
      this.#seen.clear();
      this.#own.clear();
      this.#ctx.log("warn", `知音楼状态文件损坏，已重置去重记录：${describeError(error)}`);
    }
  }

  async #flushState(): Promise<void> {
    const seen = this.#seen.snapshotIds();
    const own = this.#own.snapshotIds();
    await this.#writeChain.run(() => atomicWrite(this.#statePath, { version: 1, seen, own }));
  }

  #rememberOwn(messageId: string): void {
    if (!messageId) return;
    if (this.#own.add(messageId)) {
      void this.#flushState().catch(() => {});
    }
  }
}

export function createAdapter(ctx: AdapterContext<YachConnection>, deps?: YachAdapterDeps): ChannelAdapter {
  return new YachAdapter(ctx, deps);
}

export const definition: ChannelDefinition<YachConnection> = {
  channel: "yach",
  create: (ctx) => createAdapter(ctx),
  configure: (fields: Record<string, string>): ConfiguredFields => {
    requireFields(CHANNEL_SPECS.yach.fields, fields);
    const result = defaultConfigure("yach", fields);
    const baseUrlRaw = (fields.baseUrl ?? "").trim();
    if (baseUrlRaw) {
      let parsed: URL;
      try {
        parsed = new URL(baseUrlRaw);
      } catch {
        throw new UserFacingError("知音楼 OAPI 基址必须是有效的 http/https URL。");
      }
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        throw new UserFacingError("知音楼 OAPI 基址仅支持 http 或 https 协议。");
      }
      result.config.baseUrl = baseUrlRaw.replace(/\/+$/, "");
    } else {
      result.config.baseUrl = DEFAULT_YACH_BASE_URL;
    }

    const channelAppId = (fields.channelAppId ?? "").trim();
    result.config.channelAppId = channelAppId || DEFAULT_YACH_CHANNEL_APP_ID;

    const typingExpression = fields.typingExpression?.trim();
    if (typingExpression !== undefined && typingExpression !== "") {
      result.config.typingExpression = typingExpression;
    } else {
      result.config.typingExpression = DEFAULT_YACH_TYPING_EXPRESSION;
    }
    return result;
  },
};
