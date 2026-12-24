/**
 * 内置轻量 HTTP 回调网关（仅监听 127.0.0.1，可配合任意 HTTPS 反向代理或隧道暴露公网）。
 * 承接知音楼 `sscard` 按钮点击回调（POST /yach/action），所有动作载荷均做：
 *  1) HMAC-SHA256 签名校验（防伪造）；
 *  2) 服务端内存态 + 24h TTL + 同组互斥单次消费（防重放与二次点击）；
 *  3) 操作者 userId 归属核验（防越权）。
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, readdir, readFile, stat, unlink, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { basename, extname, join } from "node:path";
import { z } from "zod";
import { atomicWrite, WriteChain } from "./files.ts";
import { callbackConfigPath, sharedMediaRoot } from "./paths.ts";
import {
  renderImageStudioHtml,
  renderStudioExpiredHtml,
  type StudioGeneratePayload,
  type StudioJobSnapshot,
  type StudioSessionRecord,
  type StudioSessionSpec,
} from "./image-studio.ts";
import {
  renderGalleryExpiredHtml,
  renderImageGalleryHtml,
  type GalleryBundleRecord,
  type GalleryBundleSpec,
} from "./image-gallery.ts";
import { buildZipBuffer, sanitizeZipEntryName } from "./zip.ts";

const MAX_BODY_BYTES = 64 * 1024;
const MAX_STUDIO_BODY_BYTES = 32 * 1024 * 1024;
const MAX_PENDING_ACTIONS = 2_000;
const MAX_STUDIO_SESSIONS = 200;
const MAX_GALLERY_BUNDLES = 200;
const MAX_STUDIO_RUNS_PER_SESSION = 10;
const DEFAULT_TTL_MS = 24 * 60 * 60_000;
const HANDLER_AWAIT_MS = 3_000;
const DEFAULT_MEDIA_TTL_MS = 7 * 24 * 60 * 60_000;
const MAX_MEDIA_BYTES = 15 * 1024 * 1024;
const MAX_ARCHIVE_BYTES = 50 * 1024 * 1024;
const MAX_ARCHIVE_FILES = 50;
const MAX_MEDIA_FILES = 500;
const SAFE_MEDIA_FILENAME_RE = /^[a-f0-9]{24,64}\.(?:png|jpe?g|webp|gif|bmp|zip)$/i;
const DATA_IMAGE_URI_RE = /^data:image\/(png|jpe?g|webp|gif|bmp);base64,([A-Za-z0-9+/=\s]+)$/i;

const IMAGE_MIME_BY_EXT: Readonly<Record<string, string>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".bmp": "image/bmp",
};

const SERVABLE_MEDIA_MIME_BY_EXT: Readonly<Record<string, string>> = {
  ...IMAGE_MIME_BY_EXT,
  ".zip": "application/zip",
};

const ARCHIVABLE_FILE_EXTS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".gif",
  ".bmp",
  ".svg",
  ".html",
  ".htm",
  ".pdf",
  ".csv",
  ".json",
  ".txt",
  ".md",
  ".log",
  ".yaml",
  ".yml",
]);

const EXT_BY_DATA_SUBTYPE: Readonly<Record<string, string>> = {
  png: ".png",
  jpg: ".jpg",
  jpeg: ".jpg",
  webp: ".webp",
  gif: ".gif",
  bmp: ".bmp",
};

export interface PublishedMedia {
  id: string;
  filename: string;
  url: string;
  contentType: string;
  size: number;
  expiresAt: number;
}

export interface PublishedArchive extends PublishedMedia {
  downloadName: string;
  fileCount: number;
}

export interface ArchiveFileSource {
  localPath: string;
  entryName?: string;
}

export interface PublishedReport {
  id: string;
  url: string;
  title: string;
  expiresAt: number;
}

export interface MediaPublisher {
  readonly active: boolean;
  publishFile(localPath: string): Promise<PublishedMedia | null>;
  publishDataUri(dataUri: string): Promise<PublishedMedia | null>;
  publishArchive?(
    files: readonly (string | ArchiveFileSource)[],
    options?: { name?: string },
  ): Promise<PublishedArchive | null>;
  publishReport?(
    html: string,
    options?: { title?: string; slug?: string; ttlMs?: number },
  ): Promise<PublishedReport | null>;
  registerGalleryBundle?(
    spec: GalleryBundleSpec,
    ttlMs?: number,
  ): { id: string; url: string; expiresAt: number } | null;
}

export const callbackConfigSchema = z
  .object({
    enabled: z.boolean().default(false),
    host: z.string().trim().default("127.0.0.1"),
    port: z.number().int().min(0).max(65535).default(18791),
    publicBaseUrl: z.string().trim().default(""),
    secret: z.string().trim().default(""),
  })
  .strict();

export type CallbackConfig = z.output<typeof callbackConfigSchema>;

export type CardActionSpec =
  | {
      kind: "question_choice";
      connectionId: string;
      chatId: string;
      expectedUserId?: string;
      jobId: string;
      agentId: string;
      requestId: string;
      header: string;
      optionLabel: string;
      cardTitle: string;
      cardBody: string;
      actionUrl?: string;
    }
    | {
      kind: "permission_decision";
      connectionId: string;
      chatId: string;
      expectedUserId?: string;
      /** Optional group operator allowlist checked BEFORE consuming the button group. */
      allowedActorIds?: string[];
      agentId: string;
      requestId: string;
      decision: "allow" | "deny";
      operationLabel: string;
      cardTitle: string;
      cardBody: string;
      actionUrl?: string;
    }
  | {
      kind: "reminder_ack";
      connectionId: string;
      chatId: string;
      expectedUserId?: string;
      scheduleName: string;
      cardTitle: string;
      cardBody: string;
      actionUrl?: string;
    }
  | {
      kind: "reminder_snooze";
      connectionId: string;
      chatId: string;
      expectedUserId?: string;
      scheduleName: string;
      reminderText: string;
      snoozeMinutes: number;
      cardTitle: string;
      cardBody: string;
      actionUrl?: string;
    };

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

export function loadCallbackConfig(filePath = callbackConfigPath()): CallbackConfig | null {
  const envUrl = process.env.PASEO_BOT_CALLBACK_URL?.trim();
  const envSecret = process.env.PASEO_BOT_CALLBACK_SECRET?.trim();
  const envPort = process.env.PASEO_BOT_CALLBACK_PORT?.trim();

  let raw: Record<string, unknown> = {};
  if (existsSync(filePath)) {
    try {
      raw = JSON.parse(readFileSync(filePath, "utf8")) as Record<string, unknown>;
    } catch {
      return null;
    }
  } else if (!envUrl) {
    return null;
  }

  const parsed = callbackConfigSchema.safeParse({
    enabled: raw.enabled ?? Boolean(envUrl),
    host: raw.host ?? "127.0.0.1",
    port: envPort ? Number.parseInt(envPort, 10) : (raw.port ?? 18791),
    publicBaseUrl: envUrl || (typeof raw.publicBaseUrl === "string" ? raw.publicBaseUrl : ""),
    secret: envSecret || (typeof raw.secret === "string" ? raw.secret : ""),
  });
  if (!parsed.success) return null;
  const cfg = parsed.data;
  if (!cfg.enabled || !cfg.publicBaseUrl || !/^https?:\/\//i.test(cfg.publicBaseUrl)) {
    return null;
  }
  return {
    ...cfg,
    publicBaseUrl: cfg.publicBaseUrl.replace(/\/+$/, ""),
    secret: cfg.secret || randomBytes(32).toString("hex"),
  };
}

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

function sendHtml(res: ServerResponse, status: number, html: string): void {
  const bytes = Buffer.from(html, "utf8");
  res.writeHead(status, {
    "Content-Type": "text/html; charset=utf-8",
    "Content-Length": bytes.byteLength,
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Content-Security-Policy":
      "default-src 'none'; img-src 'self' https: http: data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; font-src 'self' data:",
  });
  res.end(bytes);
}

class PayloadTooLargeError extends Error {}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload),
    "Cache-Control": "no-store",
  });
  res.end(payload);
}

export class CallbackServer implements MediaPublisher {
  readonly #options: CallbackServerOptions;
  readonly #log: (level: "info" | "warn" | "error", message: string) => void;
  readonly #now: () => number;
  readonly #mediaDir: string;
  readonly #mediaTtlMs: number;
  readonly #actions = new Map<string, StoredAction>();
  readonly #groups = new Map<string, Set<string>>();
  readonly #publishedFileCache = new Map<string, PublishedMedia>();
  readonly #studioSessions = new Map<string, StudioSessionRecord>();
  readonly #galleryBundles = new Map<string, GalleryBundleRecord>();
  readonly #reports = new Map<string, { id: string; title: string; filename: string; expiresAt: number }>();
  readonly #persistChain = new WriteChain();

  #config: CallbackConfig | null = null;
  #server: Server | null = null;
  #boundPort: number | null = null;

  constructor(options: CallbackServerOptions) {
    this.#options = options;
    this.#log = options.log ?? (() => {});
    this.#now = options.now ?? (() => Date.now());
    this.#mediaDir = options.mediaDir ?? sharedMediaRoot();
    this.#mediaTtlMs = options.mediaTtlMs ?? DEFAULT_MEDIA_TTL_MS;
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

  async start(): Promise<boolean> {
    if (this.#server) return true;
    const cfg =
      this.#options.config !== undefined
        ? this.#options.config
        : loadCallbackConfig(this.#options.configPath);
    if (!cfg || !cfg.enabled || !cfg.publicBaseUrl) {
      return false;
    }
    this.#config = {
      ...cfg,
      publicBaseUrl: cfg.publicBaseUrl.replace(/\/+$/, ""),
      secret: cfg.secret || randomBytes(32).toString("hex"),
    };
    this.#loadStudioSessionsSync();
    this.#loadGalleryBundlesSync();
    this.#loadReportsSync();

    const server = createServer((req, res) => {
      void this.#handleRequest(req, res).catch((error) => {
        this.#log("error", `回调服务异常：${error instanceof Error ? error.message : String(error)}`);
        if (!res.headersSent) sendJson(res, 500, { code: 500, msg: "internal error" });
      });
    });

    try {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(this.#config!.port, this.#config!.host || "127.0.0.1", () => {
          server.off("error", reject);
          resolve();
        });
      });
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
    await this.#persistChain.drain().catch(() => {});
    const current = this.#server;
    this.#server = null;
    this.#boundPort = null;
    this.#actions.clear();
    this.#groups.clear();
    this.#publishedFileCache.clear();
    this.#studioSessions.clear();
    this.#galleryBundles.clear();
    this.#reports.clear();
    if (!current) return;
    current.closeIdleConnections?.();
    await new Promise<void>((resolve) => {
      current.close(() => resolve());
    });
  }

  /**
   * Copy a local raster image into the centralized `shared-media/` store and
   * return an unguessable public HTTPS URL (`<publicBaseUrl>/media/<hex>.<ext>`).
   * Survives plugin reloads/restarts; strictly blocks non-raster formats (e.g. SVG/HTML).
   */
  async publishFile(localPath: string): Promise<PublishedMedia | null> {
    if (!this.active || !localPath.trim()) return null;
    const ext = extname(localPath).toLowerCase();
    const contentType = IMAGE_MIME_BY_EXT[ext];
    if (!contentType) return null;

    let fileStat;
    try {
      fileStat = await stat(localPath);
    } catch {
      return null;
    }
    if (!fileStat.isFile() || fileStat.size <= 0 || fileStat.size > MAX_MEDIA_BYTES) {
      return null;
    }

    const cacheKey = `${localPath}:${fileStat.size}:${Math.trunc(fileStat.mtimeMs)}`;
    const cached = this.#publishedFileCache.get(cacheKey);
    if (cached && cached.expiresAt > this.#now() + 60_000 && existsSync(join(this.#mediaDir, cached.filename))) {
      return cached;
    }

    let bytes: Buffer;
    try {
      bytes = await readFile(localPath);
    } catch {
      return null;
    }
    const published = await this.#storeMediaBuffer(bytes, ext, contentType);
    if (published) {
      if (this.#publishedFileCache.size >= 200) {
        const oldestKey = this.#publishedFileCache.keys().next().value;
        if (oldestKey) this.#publishedFileCache.delete(oldestKey);
      }
      this.#publishedFileCache.set(cacheKey, published);
    }
    return published;
  }

  /** Decode a `data:image/<raster>;base64,...` URI into centralized `shared-media/` hosting. */
  async publishDataUri(dataUri: string): Promise<PublishedMedia | null> {
    if (!this.active) return null;
    const match = DATA_IMAGE_URI_RE.exec(dataUri.trim());
    if (!match) return null;
    const subtype = match[1]!.toLowerCase();
    const ext = EXT_BY_DATA_SUBTYPE[subtype];
    const contentType = ext ? IMAGE_MIME_BY_EXT[ext] : undefined;
    if (!ext || !contentType) return null;
    const bytes = Buffer.from(match[2]!.replace(/\s+/g, ""), "base64");
    if (bytes.byteLength === 0 || bytes.byteLength > MAX_MEDIA_BYTES) return null;
    return this.#storeMediaBuffer(bytes, ext, contentType);
  }

  /**
   * Package one or more local files into a standards-compliant `.zip` archive inside
   * `shared-media/` and return an unguessable public download URL
   * (`<publicBaseUrl>/media/<hex>.zip`, served with `Content-Disposition: attachment`).
   */
  async publishArchive(
    files: readonly (string | ArchiveFileSource)[],
    options?: { name?: string },
  ): Promise<PublishedArchive | null> {
    if (!this.active || !files.length) return null;
    const baseUrl = this.publicBaseUrl;
    if (!baseUrl) return null;

    const entries: Array<{ name: string; data: Buffer; mtime?: Date }> = [];
    let totalRawBytes = 0;

    for (const item of files.slice(0, MAX_ARCHIVE_FILES)) {
      const localPath = typeof item === "string" ? item.trim() : item.localPath.trim();
      if (!localPath) continue;
      const ext = extname(localPath).toLowerCase();
      if (!ARCHIVABLE_FILE_EXTS.has(ext)) continue;
      const info = await stat(localPath).catch(() => null);
      if (!info || !info.isFile() || info.size <= 0) continue;
      if (totalRawBytes + info.size > MAX_ARCHIVE_BYTES) break;
      const bytes = await readFile(localPath).catch(() => null);
      if (!bytes || bytes.byteLength === 0) continue;
      totalRawBytes += bytes.byteLength;
      const rawEntryName =
        typeof item === "string" ? basename(localPath) : (item.entryName?.trim() || basename(localPath));
      entries.push({
        name: sanitizeZipEntryName(rawEntryName, `file-${entries.length + 1}${ext}`),
        data: bytes,
        mtime: info.mtime,
      });
    }

    if (entries.length === 0) return null;

    const zipBytes = buildZipBuffer(entries);
    if (zipBytes.byteLength === 0 || zipBytes.byteLength > MAX_ARCHIVE_BYTES) return null;

    const rawLabel = [
      ...(options?.name ?? "bundle")
        .replace(/\.zip$/i, "")
        .replace(/[\\/\0\r\n"<>|:*?]+/g, "-")
        .replace(/\s+/g, "-")
        .replace(/^-+|-+$/g, ""),
    ]
      .slice(0, 64)
      .join("");
    const downloadName = `${rawLabel || "bundle"}.zip`;

    await mkdir(this.#mediaDir, { recursive: true, mode: 0o700 });
    const id = randomBytes(16).toString("hex");
    const filename = `${id}.zip`;
    await writeFile(join(this.#mediaDir, filename), zipBytes, { mode: 0o600 });
    await writeFile(join(this.#mediaDir, `${filename}.name`), downloadName, { encoding: "utf8", mode: 0o600 }).catch(
      () => {},
    );
    void this.#pruneMediaStore().catch(() => {});

    return {
      id,
      filename,
      downloadName,
      url: `${baseUrl}/media/${filename}`,
      contentType: "application/zip",
      size: zipBytes.byteLength,
      fileCount: entries.length,
      expiresAt: this.#now() + this.#mediaTtlMs,
    };
  }

  async #storeMediaBuffer(bytes: Buffer, ext: string, contentType: string): Promise<PublishedMedia | null> {
    const baseUrl = this.publicBaseUrl;
    if (!baseUrl) return null;
    await mkdir(this.#mediaDir, { recursive: true, mode: 0o700 });
    const id = randomBytes(16).toString("hex");
    const filename = `${id}${ext}`;
    const dest = join(this.#mediaDir, filename);
    await writeFile(dest, bytes, { mode: 0o600 });
    void this.#pruneMediaStore().catch(() => {});
    return {
      id,
      filename,
      url: `${baseUrl}/media/${filename}`,
      contentType,
      size: bytes.byteLength,
      expiresAt: this.#now() + this.#mediaTtlMs,
    };
  }

  async #pruneMediaStore(): Promise<void> {
    const names = await readdir(this.#mediaDir).catch(() => [] as string[]);
    const now = this.#now();
    const valid: Array<{ path: string; mtimeMs: number }> = [];
    for (const name of names) {
      if (!SAFE_MEDIA_FILENAME_RE.test(name)) continue;
      const full = join(this.#mediaDir, name);
      const info = await stat(full).catch(() => null);
      if (!info || !info.isFile()) continue;
      if (info.mtimeMs + this.#mediaTtlMs <= now) {
        await unlink(full).catch(() => {});
        if (name.endsWith(".zip")) await unlink(`${full}.name`).catch(() => {});
        continue;
      }
      valid.push({ path: full, mtimeMs: info.mtimeMs });
    }
    if (valid.length > MAX_MEDIA_FILES) {
      valid.sort((a, b) => a.mtimeMs - b.mtimeMs);
      for (const old of valid.slice(0, valid.length - MAX_MEDIA_FILES)) {
        await unlink(old.path).catch(() => {});
        if (old.path.endsWith(".zip")) await unlink(`${old.path}.name`).catch(() => {});
      }
    }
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
    for (const [key, existing] of this.#studioSessions) {
      if (existing.expiresAt <= now) this.#studioSessions.delete(key);
    }
    if (this.#studioSessions.size >= MAX_STUDIO_SESSIONS) {
      const oldest = this.#studioSessions.keys().next().value;
      if (oldest) this.#studioSessions.delete(oldest);
    }

    const token = randomBytes(16).toString("hex");
    const expiresAt = now + ttlMs;
    this.#studioSessions.set(token, {
      ...spec,
      token,
      createdAt: now,
      expiresAt,
      runCount: 0,
    });
    void this.#persistStudioSessions().catch(() => {});
    return {
      token,
      url: `${baseUrl}/studio/${token}`,
      expiresAt,
    };
  }

  #studioSessionsPath(): string {
    return join(this.#mediaDir, "studio-sessions.json");
  }

  #loadStudioSessionsSync(): void {
    const file = this.#studioSessionsPath();
    if (!existsSync(file)) return;
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8")) as StudioSessionRecord[];
      if (!Array.isArray(parsed)) return;
      const now = this.#now();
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
    await this.#persistChain.run(async () => {
      const now = this.#now();
      const list = [...this.#studioSessions.values()].filter((s) => s.expiresAt > now).slice(-MAX_STUDIO_SESSIONS);
      await atomicWrite(this.#studioSessionsPath(), list);
    });
  }

  /** Publish a sanitized single-file HTML report directly via the built-in gateway (`/report/<id>`). */
  async publishReport(
    html: string,
    options?: { title?: string; slug?: string; ttlMs?: number },
  ): Promise<PublishedReport | null> {
    const baseUrl = this.publicBaseUrl;
    if (!baseUrl || !html.trim()) return null;
    const reportsDir = join(this.#mediaDir, "reports");
    await mkdir(reportsDir, { recursive: true, mode: 0o700 });

    const now = this.#now();
    for (const [key, item] of this.#reports) {
      if (item.expiresAt <= now) {
        this.#reports.delete(key);
        await unlink(join(reportsDir, item.filename)).catch(() => {});
      }
    }
    if (this.#reports.size >= MAX_GALLERY_BUNDLES) {
      const oldest = this.#reports.keys().next().value;
      if (oldest) {
        const old = this.#reports.get(oldest);
        this.#reports.delete(oldest);
        if (old) await unlink(join(reportsDir, old.filename)).catch(() => {});
      }
    }

    const id = randomBytes(12).toString("hex");
    const filename = `${id}.html`;
    const expiresAt = now + (options?.ttlMs ?? this.#mediaTtlMs);
    const title = options?.title?.trim() || "报告";
    await writeFile(join(reportsDir, filename), html, { encoding: "utf8", mode: 0o600 });
    this.#reports.set(id, { id, title, filename, expiresAt });
    await this.#persistReports().catch(() => {});
    return {
      id,
      title,
      url: `${baseUrl}/report/${id}`,
      expiresAt,
    };
  }

  #reportsMetaPath(): string {
    return join(this.#mediaDir, "report-bundles.json");
  }

  #loadReportsSync(): void {
    const file = this.#reportsMetaPath();
    if (!existsSync(file)) return;
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8")) as Array<{
        id: string;
        title: string;
        filename: string;
        expiresAt: number;
      }>;
      if (!Array.isArray(parsed)) return;
      const now = this.#now();
      for (const item of parsed) {
        if (item && typeof item.id === "string" && typeof item.filename === "string" && item.expiresAt > now) {
          this.#reports.set(item.id, item);
        }
      }
    } catch {
      // ignore corrupted metadata
    }
  }

  async #persistReports(): Promise<void> {
    const now = this.#now();
    const list = [...this.#reports.values()].filter((r) => r.expiresAt > now).slice(-MAX_GALLERY_BUNDLES);
    await this.#persistChain.run(async () => {
      await atomicWrite(this.#reportsMetaPath(), list);
    });
  }

  /** Register a persistent interactive Gallery preview page (`/gallery/<id>`) for generated images. */
  registerGalleryBundle(
    spec: GalleryBundleSpec,
    ttlMs = this.#mediaTtlMs,
  ): { id: string; url: string; expiresAt: number } | null {
    const baseUrl = this.publicBaseUrl;
    if (!baseUrl || !spec.images.length) return null;

    const now = this.#now();
    for (const [key, existing] of this.#galleryBundles) {
      if (existing.expiresAt <= now) this.#galleryBundles.delete(key);
    }
    if (this.#galleryBundles.size >= MAX_GALLERY_BUNDLES) {
      const oldest = this.#galleryBundles.keys().next().value;
      if (oldest) this.#galleryBundles.delete(oldest);
    }

    const id = randomBytes(12).toString("hex");
    const expiresAt = now + ttlMs;
    this.#galleryBundles.set(id, {
      ...spec,
      id,
      createdAt: now,
      expiresAt,
    });
    void this.#persistGalleryBundles().catch(() => {});
    return {
      id,
      url: `${baseUrl}/gallery/${id}`,
      expiresAt,
    };
  }

  #galleryBundlesPath(): string {
    return join(this.#mediaDir, "gallery-bundles.json");
  }

  #loadGalleryBundlesSync(): void {
    const file = this.#galleryBundlesPath();
    if (!existsSync(file)) return;
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8")) as GalleryBundleRecord[];
      if (!Array.isArray(parsed)) return;
      const now = this.#now();
      for (const item of parsed) {
        if (
          item &&
          typeof item.id === "string" &&
          Array.isArray(item.images) &&
          typeof item.expiresAt === "number" &&
          item.expiresAt > now
        ) {
          this.#galleryBundles.set(item.id, item);
        }
      }
    } catch {
      // ignore corrupted gallery metadata file
    }
  }

  async #persistGalleryBundles(): Promise<void> {
    await this.#persistChain.run(async () => {
      const now = this.#now();
      const list = [...this.#galleryBundles.values()].filter((g) => g.expiresAt > now).slice(-MAX_GALLERY_BUNDLES);
      await atomicWrite(this.#galleryBundlesPath(), list);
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
    if (this.#actions.size >= MAX_PENDING_ACTIONS) {
      const oldest = this.#actions.keys().next().value;
      if (oldest) this.#deleteAction(oldest);
    }

    const id = randomBytes(12).toString("hex");
    const now = this.#now();
    this.#actions.set(id, {
      id,
      groupId,
      spec,
      messageId: null,
      createdAt: now,
      expiresAt: now + ttlMs,
      consumed: false,
    });
    let members = this.#groups.get(groupId);
    if (!members) {
      members = new Set();
      this.#groups.set(groupId, members);
    }
    members.add(id);

    const sig = this.#sign(id, secret);
    return {
      id,
      callbackUrl: url,
      extra: JSON.stringify({ v: 1, id, s: sig }),
    };
  }

  /** Bind the platform `msg_id` (`yachMid`) to every button in the group after card delivery. */
  attachMessageId(groupId: string, messageId: string | undefined): void {
    if (!messageId) return;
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
    const existing = this.#actions.get(id);
    if (!existing) return;
    this.#actions.delete(id);
    const group = this.#groups.get(existing.groupId);
    if (group) {
      group.delete(id);
      if (group.size === 0) this.#groups.delete(existing.groupId);
    }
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
    for (const [id, entry] of this.#actions) {
      if (entry.expiresAt <= now) {
        this.#deleteAction(id);
      }
    }
  }

  async #handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = (req.method || "GET").toUpperCase();
    const reqUrl = new URL(req.url || "/", "http://127.0.0.1");
    const pathname = reqUrl.pathname.replace(/\/+$/, "") || "/";

    if (method === "GET" && (pathname === "/healthz" || pathname.endsWith("/healthz"))) {
      this.#pruneExpired();
      sendJson(res, 200, {
        ok: true,
        service: "paseo-bot-callback",
        activeActions: this.#actions.size,
      });
      return;
    }

    // Centralized ephemeral raster image & zip archive hosting (`GET|HEAD /media/<hex>.<ext>` or `/p/paseo-bot/media/<hex>.<ext>`)
    const mediaMatch = /(?:^|\/)media\/([a-f0-9]{24,64}\.(?:png|jpe?g|webp|gif|bmp|zip))$/i.exec(pathname);
    if ((method === "GET" || method === "HEAD") && mediaMatch) {
      const filename = mediaMatch[1]!;
      const ext = extname(filename).toLowerCase();
      const contentType = SERVABLE_MEDIA_MIME_BY_EXT[ext];
      if (!SAFE_MEDIA_FILENAME_RE.test(filename) || !contentType) {
        sendJson(res, 404, { code: 404, msg: "not found" });
        return;
      }
      const fullPath = join(this.#mediaDir, filename);
      const info = await stat(fullPath).catch(() => null);
      if (!info || !info.isFile()) {
        sendJson(res, 404, { code: 404, msg: "not found" });
        return;
      }
      if (info.mtimeMs + this.#mediaTtlMs <= this.#now()) {
        await unlink(fullPath).catch(() => {});
        if (ext === ".zip") await unlink(`${fullPath}.name`).catch(() => {});
        sendJson(res, 404, { code: 404, msg: "expired" });
        return;
      }
      const headers: Record<string, string | number> = {
        "Content-Type": contentType,
        "Content-Length": info.size,
        "Cache-Control": "public, max-age=86400",
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": ext === ".zip" ? "default-src 'none'" : "default-src 'none'; img-src 'self'",
        "Referrer-Policy": "no-referrer",
      };
      if (ext === ".zip") {
        const storedName = (await readFile(`${fullPath}.name`, "utf8").catch(() => "")).trim();
        const dlName = (storedName || filename).replace(/[\r\n"\\]/g, "_");
        const asciiName = dlName.replace(/[^\x20-\x7e]/g, "_") || filename;
        headers["Content-Disposition"] = `attachment; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(dlName)}`;
      } else if (reqUrl.searchParams.get("download") === "1") {
        const rawName = (reqUrl.searchParams.get("name") || "").trim();
        const safeName = [...rawName.replace(/[\r\n"\\/]/g, "_")].slice(0, 120).join("") || filename;
        const withExt = safeName.toLowerCase().endsWith(ext) ? safeName : `${safeName}${ext}`;
        const asciiName = withExt.replace(/[^\x20-\x7e]/g, "_") || filename;
        headers["Content-Disposition"] = `attachment; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(withExt)}`;
      }
      if (method === "HEAD") {
        res.writeHead(200, headers);
        res.end();
        return;
      }
      const bytes = await readFile(fullPath).catch(() => null);
      if (!bytes) {
        sendJson(res, 404, { code: 404, msg: "not found" });
        return;
      }
      res.writeHead(200, { ...headers, "Content-Length": bytes.byteLength });
      res.end(bytes);
      return;
    }

    // Built-in single-file HTML report viewer: GET|HEAD /report/<id>
    const reportMatch = /(?:^|\/)report\/([a-f0-9]{16,64})$/i.exec(pathname);
    if (reportMatch && (method === "GET" || method === "HEAD")) {
      const reportId = reportMatch[1]!;
      const meta = this.#reports.get(reportId);
      const reportPath = meta ? join(this.#mediaDir, "reports", meta.filename) : null;
      if (!meta || meta.expiresAt <= this.#now() || !reportPath || !existsSync(reportPath)) {
        if (meta) this.#reports.delete(reportId);
        res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
        res.end("报告链接已过期或不存在。");
        return;
      }
      const html = await readFile(reportPath, "utf8").catch(() => null);
      if (!html) {
        res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
        res.end("报告文件不存在。");
        return;
      }
      const headers: Record<string, string> = {
        "Content-Type": "text/html; charset=utf-8",
        "Content-Length": String(Buffer.byteLength(html, "utf8")),
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer",
        "X-Frame-Options": "SAMEORIGIN",
      };
      res.writeHead(200, headers);
      if (method === "HEAD") res.end();
      else res.end(html);
      return;
    }

    // Interactive Image Gallery preview page (`GET|HEAD /gallery/<id>`)
    const galleryMatch = /(?:^|\/)gallery\/([a-f0-9]{16,64})$/i.exec(pathname);
    if ((method === "GET" || method === "HEAD") && galleryMatch) {
      const id = galleryMatch[1]!;
      const bundle = this.#galleryBundles.get(id);
      if (!bundle || bundle.expiresAt <= this.#now()) {
        if (bundle) this.#galleryBundles.delete(id);
        if (method === "HEAD") {
          res.writeHead(404, { "Content-Type": "text/html; charset=utf-8" });
          res.end();
        } else {
          sendHtml(res, 404, renderGalleryExpiredHtml());
        }
        return;
      }
      const html = renderImageGalleryHtml(bundle);
      if (method === "HEAD") {
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Content-Length": Buffer.byteLength(html, "utf8"),
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
          "Referrer-Policy": "no-referrer",
        });
        res.end();
      } else {
        sendHtml(res, 200, html);
      }
      return;
    }

    // Interactive sidebar Image Studio routes:
    //   GET  /studio/<token>                 (render Porcelain Light reference-upload & prompt form)
    //   POST /studio/<token>/generate        (submit reference images + prompt → 202 { jobId })
    //   GET  /studio/<token>/jobs/<jobId>    (poll generation status & preview/zip URLs)
    const studioMatch = /(?:^|\/)studio\/([a-f0-9]{24,64})(?:\/(generate|jobs\/([a-zA-Z0-9_-]{6,64})))?$/i.exec(pathname);
    if (studioMatch) {
      const token = studioMatch[1]!;
      const subRoute = studioMatch[2] || "";
      const jobId = studioMatch[3] || "";
      const session = this.#studioSessions.get(token);
      if (!session || session.expiresAt <= this.#now()) {
        if (session) this.#studioSessions.delete(token);
        if (method === "GET" && !subRoute) {
          sendHtml(res, 404, renderStudioExpiredHtml());
        } else {
          sendJson(res, 404, { error: "生图工作台会话已过期，请在群聊中重新发送 /生图 获取新卡片。" });
        }
        return;
      }

      if ((method === "GET" || method === "HEAD") && !subRoute) {
        const html = renderImageStudioHtml(session);
        if (method === "HEAD") {
          res.writeHead(200, {
            "Content-Type": "text/html; charset=utf-8",
            "Content-Length": Buffer.byteLength(html, "utf8"),
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
            "Referrer-Policy": "no-referrer",
          });
          res.end();
        } else {
          sendHtml(res, 200, html);
        }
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
        let rawStudioBody: string;
        try {
          rawStudioBody = await readJsonBody(req, MAX_STUDIO_BODY_BYTES);
        } catch (error) {
          if (error instanceof PayloadTooLargeError) {
            sendJson(res, 413, { error: "参考图总大小超过 32 MB 限制，请减少张数或压缩后再试。" });
            return;
          }
          sendJson(res, 400, { error: "请求体读取失败。" });
          return;
        }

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
        let parsedInput: z.output<typeof studioInputSchema>;
        try {
          const rawJson = JSON.parse(rawStudioBody || "{}");
          const check = studioInputSchema.safeParse(rawJson);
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

        session.runCount += 1;
        void this.#persistStudioSessions().catch(() => {});
        try {
          const started = await this.#options.onStudioGenerate(session, parsedInput);
          sendJson(res, 202, started);
        } catch (error) {
          sendJson(res, 500, { error: error instanceof Error ? error.message : String(error) });
        }
        return;
      }

      sendJson(res, 405, { error: "method not allowed" });
      return;
    }

    // Event-driven inbound webhooks (`POST /webhook/:hookId` or `/p/paseo-bot/webhook/:hookId`)
    const webhookMatch = /(?:^|\/)webhook\/([a-zA-Z0-9_-]{4,64})$/.exec(pathname);
    if (method === "POST" && webhookMatch && this.#options.onWebhook) {
      let rawWebhookBody: string;
      try {
        rawWebhookBody = await readJsonBody(req);
      } catch (error) {
        if (error instanceof PayloadTooLargeError) {
          sendJson(res, 413, { ok: false, error: "payload too large" });
          return;
        }
        sendJson(res, 400, { ok: false, error: "bad body" });
        return;
      }
      try {
        const result = await this.#options.onWebhook(webhookMatch[1]!, rawWebhookBody, req.headers);
        sendJson(res, result.status, result.body);
      } catch (error) {
        this.#log("error", `Webhook 处理异常：${error instanceof Error ? error.message : String(error)}`);
        sendJson(res, 500, { ok: false, error: "internal error" });
      }
      return;
    }

    if (method !== "POST" || (pathname !== "/yach/action" && !pathname.endsWith("/yach/action"))) {
      sendJson(res, 404, { code: 404, msg: "not found" });
      return;
    }

    let rawBody: string;
    try {
      rawBody = await readJsonBody(req);
    } catch (error) {
      if (error instanceof PayloadTooLargeError) {
        sendJson(res, 413, { code: 413, msg: "payload too large" });
        return;
      }
      sendJson(res, 400, { code: 400, msg: "bad body" });
      return;
    }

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

    const stored = this.#actions.get(actionId);
    const now = this.#now();
    if (!stored || stored.expiresAt <= now) {
      if (stored) this.#deleteAction(actionId);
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
      stored.spec.allowedActorIds &&
      stored.spec.allowedActorIds.length > 0 &&
      (!actorUserId || !stored.spec.allowedActorIds.includes(actorUserId))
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

    // 立即标记整组互斥按钮已消费，防止并发或双击重放
    this.#consumeGroup(stored.groupId);

    // 保留原始 64 位 msg_id 字符串精度
    const exactBodyMsgId = /"msg_id"\s*:\s*"?(\d+)"?/.exec(rawBody)?.[1];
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
