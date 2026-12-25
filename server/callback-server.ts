/**
 * 内置轻量 HTTP 回调网关（仅监听 127.0.0.1，可配合任意 HTTPS 反向代理或隧道暴露公网）。
 * 承接知音楼 `sscard` 按钮点击回调（POST /yach/action），所有动作载荷均做：
 *  1) HMAC-SHA256 签名校验（防伪造）；
 *  2) 服务端内存态 + 24h TTL + 同组互斥单次消费（防重放与二次点击）；
 *  3) 操作者 userId / allowedActorIds 归属核验（防越权且拒绝时不消费按钮组）。
 *
 * 媒体/压缩包/单页 HTML 报告/配图详情页存储与投递已拆分至 `callback-media.ts`，
 * 配置加载与 SecretStore 覆盖逻辑已拆分至 `callback-config.ts`。
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { LRUCache } from "lru-cache";
import { z } from "zod";
import { loadCallbackConfig, type CallbackConfig } from "./callback-config.ts";
import {
  CallbackMediaStore,
  DATA_IMAGE_URI_RE,
  DEFAULT_MEDIA_TTL_MS,
  sendHtmlHeadResponse,
  sendHtmlResponse,
  sendJsonResponse as sendJson,
} from "./callback-media.ts";
import { atomicWrite, WriteChain } from "./files.ts";
import type { GalleryBundleSpec } from "./image-gallery.ts";
import {
  renderImageStudioHtml,
  renderStudioExpiredHtml,
  type StudioGeneratePayload,
  type StudioJobSnapshot,
  type StudioSessionRecord,
  type StudioSessionSpec,
} from "./image-studio.ts";
import type {
  ArchiveFileSource,
  MediaPublisher,
  PublishedArchive,
  PublishedMedia,
  PublishedReport,
} from "./media/publisher-types.ts";
import { sharedMediaRoot } from "./paths.ts";
import type { RuntimeDb } from "./runtime-db.ts";

export { BUILT_IN_REPORT_URL_RE } from "./callback-media.ts";
export {
  callbackConfigSchema,
  hasLegacyInlineCallbackSecret,
  loadCallbackConfig,
  stripInlineCallbackSecret,
  type CallbackConfig,
} from "./callback-config.ts";
export type {
  ArchiveFileSource,
  MediaPublisher,
  PublishedArchive,
  PublishedMedia,
  PublishedReport,
} from "./media/publisher-types.ts";

const MAX_BODY_BYTES = 64 * 1024;
const MAX_STUDIO_BODY_BYTES = 32 * 1024 * 1024;
const MAX_PENDING_ACTIONS = 2_000;
const MAX_STUDIO_SESSIONS = 200;
const MAX_STUDIO_RUNS_PER_SESSION = 10;
const DEFAULT_TTL_MS = 24 * 60 * 60_000;
const HANDLER_AWAIT_MS = 3_000;

const STUDIO_ROUTE_RE = /(?:^|\/)studio\/([a-f0-9]{24,64})(?:\/(generate|jobs\/([a-zA-Z0-9_-]{6,64})))?$/i;
const WEBHOOK_ROUTE_RE = /(?:^|\/)(?:webhook|hooks)\/([a-zA-Z0-9_-]{4,64})$/;

const studioInputSchema = z.object({
  prompt: z.string().trim().min(1).max(2_000),
  count: z.number().int().min(1).max(4).default(1),
  aspectRatio: z.enum(["1:1", "16:9", "9:16", "4:3", "3:4", "2:1"]).default("16:9"),
  bundleName: z.string().trim().max(48).optional(),
  visibleInPaseo: z.boolean().default(true),
  references: z
    .array(
      z.object({
        name: z.string().trim().min(1).max(120),
        dataUri: z.string().trim().min(20).max(16 * 1024 * 1024),
      }),
    )
    .max(4)
    .default([]),
});

interface CardActionBase {
  connectionId: string;
  chatId: string;
  /** Structured group flag so non-`group:` channel chat IDs (e.g. Feishu `oc_xxx`) enforce group policies. */
  isGroup?: boolean;
  expectedUserId?: string;
  cardTitle: string;
  cardBody: string;
  actionUrl?: string;
}

export type CardActionSpec =
  | (CardActionBase & {
      kind: "question_choice";
      jobId: string;
      agentId: string;
      requestId: string;
      header: string;
      optionLabel: string;
    })
  | (CardActionBase & {
      kind: "permission_decision";
      /** Optional group operator allowlist checked BEFORE consuming the button group. */
      allowedActorIds?: string[];
      agentId: string;
      requestId: string;
      decision: "allow" | "deny";
      operationLabel: string;
    })
  | (CardActionBase & {
      kind: "reminder_ack";
      scheduleName: string;
    })
  | (CardActionBase & {
      kind: "reminder_snooze";
      scheduleName: string;
      reminderText: string;
      snoozeMinutes: number;
    });

export interface CallbackContext {
  actionId: string;
  groupId: string;
  messageId: string | null;
  actorUserId: string;
  actorUserName: string;
  sessionId: string;
  sessionType: string;
  element: Record<string, unknown>;
}

interface StoredAction {
  id: string;
  groupId: string;
  spec: CardActionSpec;
  messageId: string | null;
  createdAt: number;
  expiresAt: number;
  consumed: boolean;
}

export interface CallbackServerOptions {
  config?: CallbackConfig | null;
  configPath?: string;
  /** Optional HMAC secret override (e.g. from SecretStore); used when env var is unset. */
  secretOverride?: string;
  /** Optional SQLite runtime database for restart-surviving card actions & Studio sessions. */
  db?: RuntimeDb;
  mediaDir?: string;
  mediaTtlMs?: number;
  onAction: (spec: CardActionSpec, ctx: CallbackContext) => Promise<void>;
  onWebhook?: (
    hookId: string,
    rawBody: string,
    headers: IncomingMessage["headers"],
  ) => Promise<{ status: number; body: Record<string, unknown> }>;
  onStudioGenerate?: (
    session: StudioSessionRecord,
    payload: StudioGeneratePayload,
  ) => Promise<{ jobId: string; status: "running" }>;
  onStudioJobStatus?: (
    session: StudioSessionRecord,
    jobId: string,
  ) => Promise<StudioJobSnapshot | null> | StudioJobSnapshot | null;
  log?: (level: "info" | "warn" | "error", message: string) => void;
  now?: () => number;
}

class PayloadTooLargeError extends Error {}

function readJsonBody(req: IncomingMessage, maxBytes = MAX_BODY_BYTES): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    req.on("data", (chunk: Buffer) => {
      if (settled) return;
      total += chunk.byteLength;
      if (total > maxBytes) {
        settled = true;
        reject(new PayloadTooLargeError());
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks).toString("utf8"));
    });
    req.on("error", (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

async function readBodyOrReply(
  req: IncomingMessage,
  res: ServerResponse,
  maxBytes: number,
  tooLargeBody: unknown,
  badBody: unknown,
): Promise<string | null> {
  try {
    return await readJsonBody(req, maxBytes);
  } catch (error) {
    sendJson(res, error instanceof PayloadTooLargeError ? 413 : 400, error instanceof PayloadTooLargeError ? tooLargeBody : badBody);
    return null;
  }
}

export class CallbackServer implements MediaPublisher {
  readonly #options: CallbackServerOptions;
  readonly #log: (level: "info" | "warn" | "error", message: string) => void;
  readonly #now: () => number;
  readonly #db?: RuntimeDb;
  readonly #mediaDir: string;
  readonly #mediaStore: CallbackMediaStore;
  readonly #groups = new Map<string, Set<string>>();
  readonly #actions: LRUCache<string, StoredAction>;
  readonly #studioSessions = new LRUCache<string, StudioSessionRecord>({ max: MAX_STUDIO_SESSIONS });
  readonly #persistChain = new WriteChain();

  #config: CallbackConfig | null = null;
  #server: Server | null = null;
  #boundPort: number | null = null;
  #stopping = false;

  constructor(options: CallbackServerOptions) {
    this.#options = options;
    this.#log = options.log ?? (() => {});
    this.#now = options.now ?? (() => Date.now());
    this.#db = options.db;
    this.#mediaDir = options.mediaDir ?? sharedMediaRoot();
    this.#actions = new LRUCache<string, StoredAction>({
      max: MAX_PENDING_ACTIONS,
      dispose: (entry, id, reason) => {
        if (reason === "set") return;
        const group = this.#groups.get(entry.groupId);
        if (group) {
          group.delete(id);
          if (group.size === 0) this.#groups.delete(entry.groupId);
        }
      },
    });
    this.#mediaStore = new CallbackMediaStore({
      mediaDir: this.#mediaDir,
      mediaTtlMs: options.mediaTtlMs ?? DEFAULT_MEDIA_TTL_MS,
      now: this.#now,
      getPublicBaseUrl: () => this.publicBaseUrl,
    });
  }

  get active(): boolean {
    return Boolean(this.#server && this.#config?.publicBaseUrl);
  }

  get publicBaseUrl(): string | null {
    return this.active ? (this.#config?.publicBaseUrl ?? null) : null;
  }

  get yachActionUrl(): string | null {
    return this.publicBaseUrl ? `${this.publicBaseUrl}/yach/action` : null;
  }

  webhookUrl(hookId: string): string | null {
    return this.publicBaseUrl ? `${this.publicBaseUrl}/webhook/${hookId}` : null;
  }

  get boundPort(): number | null {
    return this.#boundPort;
  }

  async start(secretOverride?: string): Promise<boolean> {
    if (this.#server) return true;
    this.#stopping = false;
    const effectiveSecret = secretOverride?.trim() || this.#options.secretOverride?.trim();
    const cfg =
      this.#options.config !== undefined
        ? this.#options.config
        : loadCallbackConfig(this.#options.configPath, effectiveSecret);
    if (!cfg || !cfg.enabled || !cfg.publicBaseUrl) {
      return false;
    }
    this.#config = {
      ...cfg,
      publicBaseUrl: cfg.publicBaseUrl.replace(/\/+$/, ""),
      secret: cfg.secret || effectiveSecret || randomBytes(32).toString("hex"),
    };
    this.#loadStudioSessionsSync();
    if (this.#db) {
      try {
        this.#db.pruneExpiredInteractionTokens(this.#now());
      } catch (error) {
        this.#log("warn", `清理过期交互令牌失败：${error instanceof Error ? error.message : String(error)}`);
      }
    }
    this.#mediaStore.loadSync();

    const server = createServer((req, res) => {
      void this.#handleRequest(req, res).catch((error) => {
        this.#log("error", `回调服务异常：${error instanceof Error ? error.message : String(error)}`);
        if (!res.headersSent) sendJson(res, 500, { code: 500, msg: "internal error" });
      });
    });

    try {
      const bound = await new Promise<boolean>((resolve, reject) => {
        server.once("error", reject);
        server.listen(this.#config!.port, this.#config!.host || "127.0.0.1", () => {
          server.off("error", reject);
          if (this.#stopping) {
            try {
              server.close();
            } catch {
              // ignore
            }
            resolve(false);
            return;
          }
          resolve(true);
        });
      });
      if (!bound || this.#stopping) {
        try {
          server.close();
        } catch {
          // ignore
        }
        this.#server = null;
        this.#boundPort = null;
        return false;
      }
      const address = server.address() as AddressInfo | null;
      this.#boundPort = address?.port ?? this.#config.port;
      this.#server = server;
      this.#log(
        "info",
        `互动卡片回调服务已启动：http://${this.#config.host}:${this.#boundPort} → ${this.#config.publicBaseUrl}`,
      );
      return true;
    } catch (error) {
      this.#log(
        "warn",
        `互动卡片回调服务启动失败（已降级为无按钮模式）：${error instanceof Error ? error.message : String(error)}`,
      );
      server.close();
      this.#server = null;
      this.#boundPort = null;
      return false;
    }
  }

  async stop(): Promise<void> {
    this.#stopping = true;
    await Promise.all([
      this.#persistChain.drain().catch(() => {}),
      this.#mediaStore.flush().catch(() => {}),
    ]);
    const current = this.#server;
    this.#server = null;
    this.#boundPort = null;
    this.#actions.clear();
    this.#groups.clear();
    this.#mediaStore.clear();
    this.#studioSessions.clear();
    if (!current) return;
    await new Promise<void>((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(forceTimer);
        resolve();
      };
      const forceTimer = setTimeout(finish, 1_200);
      forceTimer.unref?.();
      try {
        current.close(finish);
        current.closeIdleConnections?.();
        current.closeAllConnections?.();
      } catch {
        finish();
      }
    });
  }

  publishFile(localPath: string): Promise<PublishedMedia | null> {
    return this.#mediaStore.publishFile(localPath);
  }

  publishDataUri(dataUri: string): Promise<PublishedMedia | null> {
    return this.#mediaStore.publishDataUri(dataUri);
  }

  publishArchive(
    files: readonly (string | ArchiveFileSource)[],
    options?: { name?: string },
  ): Promise<PublishedArchive | null> {
    return this.#mediaStore.publishArchive(files, options);
  }

  publishReport(
    html: string,
    options?: { title?: string; slug?: string; ttlMs?: number },
  ): Promise<PublishedReport | null> {
    return this.#mediaStore.publishReport(html, options);
  }

  registerGalleryBundle(
    spec: GalleryBundleSpec,
    ttlMs?: number,
  ): { id: string; url: string; expiresAt: number } | null {
    return this.#mediaStore.registerGalleryBundle(spec, ttlMs);
  }

  createGroupId(): string {
    return randomBytes(8).toString("hex");
  }

  /** Register an ephemeral signed Image Studio sidebar session bound to `(botId, chatId)`. */
  registerStudioSession(
    spec: StudioSessionSpec,
    ttlMs = DEFAULT_TTL_MS,
  ): { token: string; url: string; expiresAt: number } | null {
    const baseUrl = this.publicBaseUrl;
    if (!baseUrl) return null;

    const now = this.#now();
    for (const [key, existing] of this.#studioSessions.entries()) {
      if (existing.expiresAt <= now) this.#studioSessions.delete(key);
    }

    const token = randomBytes(16).toString("hex");
    const expiresAt = now + ttlMs;
    const record: StudioSessionRecord = { ...spec, token, createdAt: now, expiresAt, runCount: 0 };
    this.#studioSessions.set(token, record);
    if (this.#db) {
      this.#db.putInteractionToken({
        tokenId: token,
        kind: "studio_session",
        groupId: null,
        botId: spec.botId,
        messageId: null,
        specJson: JSON.stringify(record),
        consumed: false,
        expiresAt,
        createdAt: now,
      });
    } else {
      void this.#persistStudioSessions().catch(() => {});
    }
    return { token, url: `${baseUrl}/studio/${token}`, expiresAt };
  }

  /** Retrieve an active Studio session from memory or SQLite `interaction_tokens` (surviving reloads). */
  getStudioSession(token: string): StudioSessionRecord | null {
    const now = this.#now();
    let session = this.#studioSessions.get(token);
    if (session && session.expiresAt <= now) {
      this.#studioSessions.delete(token);
      if (this.#db) this.#db.deleteInteractionToken(token);
      return null;
    }
    if (!session && this.#db) {
      const row = this.#db.getInteractionToken(token, { now });
      if (row && row.kind === "studio_session") {
        try {
          const parsed = JSON.parse(row.specJson) as StudioSessionRecord;
          if (parsed && typeof parsed.token === "string" && typeof parsed.expiresAt === "number" && parsed.expiresAt > now) {
            session = parsed;
            this.#studioSessions.set(token, parsed);
          }
        } catch {
          this.#db.deleteInteractionToken(token);
        }
      }
    }
    return session ?? null;
  }

  /** Increment and persist the Studio session run counter in SQLite (or JSON fallback). */
  markStudioRun(token: string): StudioSessionRecord | null {
    const session = this.getStudioSession(token);
    if (!session) return null;
    session.runCount += 1;
    this.#studioSessions.set(token, session);
    if (this.#db) {
      this.#db.putInteractionToken({
        tokenId: session.token,
        kind: "studio_session",
        groupId: null,
        botId: session.botId,
        messageId: null,
        specJson: JSON.stringify(session),
        consumed: false,
        expiresAt: session.expiresAt,
        createdAt: session.createdAt,
      });
    } else {
      void this.#persistStudioSessions().catch(() => {});
    }
    return session;
  }

  #studioSessionsPath(): string {
    return join(this.#mediaDir, "studio-sessions.json");
  }

  #loadStudioSessionsSync(): void {
    const now = this.#now();
    if (this.#db) {
      try {
        const rows = this.#db.listInteractionTokensByKind("studio_session", {
          includeConsumed: false,
          includeExpired: false,
          now,
          limit: MAX_STUDIO_SESSIONS,
        });
        for (const row of rows) {
          try {
            const parsed = JSON.parse(row.specJson) as StudioSessionRecord;
            if (parsed && typeof parsed.token === "string" && typeof parsed.expiresAt === "number" && parsed.expiresAt > now) {
              this.#studioSessions.set(parsed.token, parsed);
            }
          } catch {
            // ignore corrupted row
          }
        }
      } catch (error) {
        this.#log("warn", `从 SQLite 恢复生图工作台会话失败：${error instanceof Error ? error.message : String(error)}`);
      }
      return;
    }
    const file = this.#studioSessionsPath();
    if (!existsSync(file)) return;
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8")) as StudioSessionRecord[];
      if (!Array.isArray(parsed)) return;
      for (const item of parsed) {
        if (item && typeof item.token === "string" && typeof item.expiresAt === "number" && item.expiresAt > now) {
          this.#studioSessions.set(item.token, item);
        }
      }
    } catch {
      // ignore corrupted session file
    }
  }

  async #persistStudioSessions(): Promise<void> {
    if (this.#db) return;
    await this.#persistChain.run(async () => {
      const now = this.#now();
      const list = [...this.#studioSessions.values()].filter((s) => s.expiresAt > now).slice(-MAX_STUDIO_SESSIONS);
      await atomicWrite(this.#studioSessionsPath(), list);
    });
  }

  /** Register a signed interactive action button and return its opaque `extra` token + callback URL. */
  registerAction(
    groupId: string,
    spec: CardActionSpec,
    ttlMs = DEFAULT_TTL_MS,
  ): { id: string; callbackUrl: string; extra: string } | null {
    const url = this.yachActionUrl;
    const secret = this.#config?.secret;
    if (!url || !secret) return null;

    this.#pruneExpired();

    const id = randomBytes(12).toString("hex");
    const now = this.#now();
    const expiresAt = now + ttlMs;
    this.#actions.set(id, {
      id,
      groupId,
      spec,
      messageId: null,
      createdAt: now,
      expiresAt,
      consumed: false,
    });
    let members = this.#groups.get(groupId);
    if (!members) {
      members = new Set();
      this.#groups.set(groupId, members);
    }
    members.add(id);

    if (this.#db) {
      this.#db.putInteractionToken({
        tokenId: id,
        kind: "card_action",
        groupId,
        botId: spec.connectionId,
        messageId: null,
        specJson: JSON.stringify(spec),
        consumed: false,
        expiresAt,
        createdAt: now,
      });
    }

    const sig = this.#sign(id, secret);
    return { id, callbackUrl: url, extra: JSON.stringify({ v: 1, id, s: sig }) };
  }

  /** Bind the platform `msg_id` (`yachMid`) to every button in the group after card delivery. */
  attachMessageId(groupId: string, messageId: string | undefined): void {
    if (!messageId) return;
    if (this.#db) {
      this.#db.attachInteractionGroupMessageId(groupId, messageId);
    }
    const ids = this.#groups.get(groupId);
    if (!ids) return;
    for (const id of ids) {
      const entry = this.#actions.get(id);
      if (entry) entry.messageId = messageId;
    }
  }

  #sign(actionId: string, secret: string): string {
    return createHmac("sha256", secret).update(`yach-card-action:v1:${actionId}`).digest("base64url");
  }

  #verifyToken(extraRaw: string): string | null {
    const secret = this.#config?.secret;
    if (!secret || !extraRaw) return null;
    try {
      const parsed = JSON.parse(extraRaw) as { v?: unknown; id?: unknown; s?: unknown };
      if (parsed.v !== 1 || typeof parsed.id !== "string" || typeof parsed.s !== "string") return null;
      if (!/^[a-f0-9]{16,64}$/.test(parsed.id)) return null;
      const expected = Buffer.from(this.#sign(parsed.id, secret));
      const actual = Buffer.from(parsed.s);
      if (expected.byteLength !== actual.byteLength) return null;
      if (!timingSafeEqual(expected, actual)) return null;
      return parsed.id;
    } catch {
      return null;
    }
  }

  #deleteAction(id: string): void {
    this.#actions.delete(id);
  }

  #consumeGroup(groupId: string): void {
    const ids = this.#groups.get(groupId);
    if (!ids) return;
    for (const id of ids) {
      const item = this.#actions.get(id);
      if (item) item.consumed = true;
    }
  }

  #pruneExpired(): void {
    const now = this.#now();
    for (const [id, entry] of this.#actions.entries()) {
      if (entry.expiresAt <= now) this.#deleteAction(id);
    }
    if (this.#db) {
      this.#db.pruneExpiredInteractionTokens(now);
    }
  }

  async #handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = (req.method || "GET").toUpperCase();
    const reqUrl = new URL(req.url || "/", "http://127.0.0.1");
    const pathname = reqUrl.pathname.replace(/\/+$/, "") || "/";

    if (method === "GET" && (pathname === "/healthz" || pathname.endsWith("/healthz"))) {
      this.#pruneExpired();
      sendJson(res, 200, { ok: true, service: "paseo-bot-callback", activeActions: this.#actions.size });
      return;
    }

    if (await this.#mediaStore.handleRequest(method, reqUrl, pathname, res)) {
      return;
    }

    const studioMatch = STUDIO_ROUTE_RE.exec(pathname);
    if (studioMatch) {
      await this.#handleStudioRequest(method, req, res, studioMatch[1]!, studioMatch[2] || "", studioMatch[3] || "");
      return;
    }

    const webhookMatch = WEBHOOK_ROUTE_RE.exec(pathname);
    if (method === "POST" && webhookMatch && this.#options.onWebhook) {
      await this.#handleWebhookRequest(req, res, webhookMatch[1]!);
      return;
    }

    if (method === "POST" && (pathname === "/yach/action" || pathname.endsWith("/yach/action"))) {
      await this.#handleYachActionRequest(req, res);
      return;
    }

    sendJson(res, 404, { code: 404, msg: "not found" });
  }

  async #handleStudioRequest(
    method: string,
    req: IncomingMessage,
    res: ServerResponse,
    token: string,
    subRoute: string,
    jobId: string,
  ): Promise<void> {
    const session = this.getStudioSession(token);
    if (!session) {
      if (method === "GET" && !subRoute) {
        sendHtmlResponse(res, 404, renderStudioExpiredHtml());
      } else {
        sendJson(res, 404, { error: "生图工作台会话已过期，请在群聊中重新发送 /生图 获取新卡片。" });
      }
      return;
    }

    if ((method === "GET" || method === "HEAD") && !subRoute) {
      const html = renderImageStudioHtml(session);
      if (method === "HEAD") sendHtmlHeadResponse(res, html);
      else sendHtmlResponse(res, 200, html);
      return;
    }

    if (method === "GET" && subRoute.startsWith("jobs/") && jobId) {
      if (!this.#options.onStudioJobStatus) {
        sendJson(res, 503, { error: "生图状态查询服务未就绪。" });
        return;
      }
      const snap = await this.#options.onStudioJobStatus(session, jobId);
      if (!snap) {
        sendJson(res, 404, { error: "未找到对应的生图任务。" });
        return;
      }
      sendJson(res, 200, snap);
      return;
    }

    if (method === "POST" && subRoute === "generate") {
      if (!this.#options.onStudioGenerate) {
        sendJson(res, 503, { error: "生图服务未就绪。" });
        return;
      }
      if (session.runCount >= MAX_STUDIO_RUNS_PER_SESSION) {
        sendJson(res, 429, { error: "当前工作台链接已达最大生成次数上限，请在群聊重新发送 /生图 获取新链接。" });
        return;
      }
      const rawStudioBody = await readBodyOrReply(
        req,
        res,
        MAX_STUDIO_BODY_BYTES,
        { error: "参考图总大小超过 32 MB 限制，请减少张数或压缩后再试。" },
        { error: "请求体读取失败。" },
      );
      if (rawStudioBody === null) return;

      let parsedInput: z.output<typeof studioInputSchema>;
      try {
        const check = studioInputSchema.safeParse(JSON.parse(rawStudioBody || "{}"));
        if (!check.success) {
          sendJson(res, 400, { error: "参数校验失败：请填写有效的画面描述与参考图格式。" });
          return;
        }
        parsedInput = check.data;
      } catch {
        sendJson(res, 400, { error: "JSON 格式无效。" });
        return;
      }
      for (const ref of parsedInput.references) {
        if (!DATA_IMAGE_URI_RE.test(ref.dataUri)) {
          sendJson(res, 400, { error: `参考图格式不受支持（仅允许 PNG/JPG/WebP/GIF）：${ref.name}` });
          return;
        }
      }

      const updatedSession = this.markStudioRun(token) ?? session;
      try {
        const started = await this.#options.onStudioGenerate(updatedSession, parsedInput);
        sendJson(res, 202, started);
      } catch (error) {
        sendJson(res, 500, { error: error instanceof Error ? error.message : String(error) });
      }
      return;
    }

    sendJson(res, 405, { error: "method not allowed" });
  }

  async #handleWebhookRequest(req: IncomingMessage, res: ServerResponse, hookId: string): Promise<void> {
    const rawWebhookBody = await readBodyOrReply(
      req,
      res,
      MAX_BODY_BYTES,
      { ok: false, error: "payload too large" },
      { ok: false, error: "bad body" },
    );
    if (rawWebhookBody === null) return;
    try {
      const result = await this.#options.onWebhook!(hookId, rawWebhookBody, req.headers);
      sendJson(res, result.status, result.body);
    } catch (error) {
      this.#log("error", `Webhook 处理异常：${error instanceof Error ? error.message : String(error)}`);
      sendJson(res, 500, { ok: false, error: "internal error" });
    }
  }

  async #handleYachActionRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const rawBody = await readBodyOrReply(
      req,
      res,
      MAX_BODY_BYTES,
      { code: 413, msg: "payload too large" },
      { code: 400, msg: "bad body" },
    );
    if (rawBody === null) return;

    let body: {
      element?: Record<string, unknown>;
      current_user_id?: unknown;
      current_user_name?: unknown;
      msg_id?: unknown;
      session_id?: unknown;
      session_type?: unknown;
      extra?: unknown;
    };
    try {
      body = JSON.parse(rawBody || "{}") as typeof body;
    } catch {
      sendJson(res, 400, { code: 400, msg: "invalid json" });
      return;
    }

    const extraStr = typeof body.extra === "string" ? body.extra : "";
    const actionId = this.#verifyToken(extraStr);
    if (!actionId) {
      sendJson(res, 403, { code: 403, msg: "invalid signature" });
      return;
    }

    let stored = this.#actions.get(actionId);
    const now = this.#now();
    if (!stored && this.#db) {
      const persisted = this.#db.getInteractionToken(actionId, { includeExpired: true, now });
      if (persisted && persisted.kind === "card_action") {
        if (persisted.expiresAt <= now) {
          this.#db.deleteInteractionToken(actionId);
          sendJson(res, 200, { code: 200, msg: "action expired" });
          return;
        }
        try {
          const parsedSpec = JSON.parse(persisted.specJson) as CardActionSpec;
          stored = {
            id: persisted.tokenId,
            groupId: persisted.groupId ?? persisted.tokenId,
            spec: parsedSpec,
            messageId: persisted.messageId,
            createdAt: persisted.createdAt,
            expiresAt: persisted.expiresAt,
            consumed: persisted.consumed,
          };
          this.#actions.set(actionId, stored);
          let members = this.#groups.get(stored.groupId);
          if (!members) {
            members = new Set();
            this.#groups.set(stored.groupId, members);
          }
          members.add(actionId);
        } catch {
          this.#db.deleteInteractionToken(actionId);
        }
      }
    }
    if (!stored || stored.expiresAt <= now) {
      if (stored) this.#deleteAction(actionId);
      if (this.#db) this.#db.deleteInteractionToken(actionId);
      sendJson(res, 200, { code: 200, msg: "action expired" });
      return;
    }

    const actorUserId =
      typeof body.current_user_id === "string"
        ? body.current_user_id.trim()
        : typeof body.current_user_id === "number" && Number.isFinite(body.current_user_id)
          ? String(body.current_user_id)
          : "";
    const actorUserName = typeof body.current_user_name === "string" ? body.current_user_name.trim() : "";
    if (stored.spec.expectedUserId && actorUserId !== stored.spec.expectedUserId) {
      this.#log("warn", `拒绝越权卡片回调：expected=${stored.spec.expectedUserId} actual=${actorUserId || "<missing>"}`);
      sendJson(res, 403, { code: 403, msg: "forbidden actor" });
      return;
    }
    if (
      stored.spec.kind === "permission_decision" &&
      (stored.spec.allowedActorIds !== undefined || stored.spec.isGroup) &&
      (!actorUserId || !(stored.spec.allowedActorIds ?? []).includes(actorUserId))
    ) {
      this.#log(
        "warn",
        `拒绝非管理员群成员点击高危审批按钮（不消费按钮组）：actual=${actorUserId || "<missing>"} chat=${stored.spec.chatId}`,
      );
      sendJson(res, 403, { code: 403, msg: "forbidden operator" });
      return;
    }

    if (stored.consumed) {
      sendJson(res, 200, { code: 200, msg: "already handled" });
      return;
    }

    // 立即标记整组互斥按钮已消费，防止并发或双击重放（启用 SQLite 时走原子事务消费）
    if (this.#db) {
      const claimed = stored.groupId
        ? this.#db.consumeInteractionGroup(stored.groupId, now)
        : (this.#db.consumeInteractionToken(actionId, now) ? 1 : 0);
      this.#consumeGroup(stored.groupId);
      stored.consumed = true;
      if (claimed === 0) {
        sendJson(res, 200, { code: 200, msg: "already handled" });
        return;
      }
    } else {
      this.#consumeGroup(stored.groupId);
    }

    // 保留原始 64 位 msg_id 字符串精度（严格匹配完整数字字面量边界，避免错误截断非纯数字串）
    const msgIdMatch = /"msg_id"\s*:\s*(?:"(\d+)"|(\d+)(?=\s*[,}]))/.exec(rawBody);
    const exactBodyMsgId = msgIdMatch?.[1] ?? msgIdMatch?.[2];
    const msgId =
      exactBodyMsgId ||
      (typeof body.msg_id === "string" && body.msg_id.trim() ? body.msg_id.trim() : null) ||
      stored.messageId;

    const ctx: CallbackContext = {
      actionId,
      groupId: stored.groupId,
      messageId: msgId,
      actorUserId,
      actorUserName,
      sessionId: typeof body.session_id === "string" ? body.session_id : "",
      sessionType: body.session_type !== undefined && body.session_type !== null ? String(body.session_type) : "1",
      element: body.element && typeof body.element === "object" ? body.element : {},
    };

    const runPromise = Promise.resolve()
      .then(() => this.#options.onAction(stored.spec, ctx))
      .catch((error) => {
        this.#log("error", `执行卡片回调动作失败（${stored.spec.kind}）：${error instanceof Error ? error.message : String(error)}`);
      });

    // 知音楼要求 5 秒内响应，最多等待 3 秒尽量同步完成卡片更新，超时后继续后台完成。
    let awaitTimer: ReturnType<typeof setTimeout> | null = null;
    try {
      await Promise.race([
        runPromise,
        new Promise<void>((resolve) => {
          awaitTimer = setTimeout(resolve, HANDLER_AWAIT_MS);
        }),
      ]);
    } finally {
      if (awaitTimer !== null) clearTimeout(awaitTimer);
    }

    sendJson(res, 200, { code: 200, msg: "ok" });
  }
}
