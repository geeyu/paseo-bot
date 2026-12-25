/**
 * Self-contained media, `.zip` archive, and single-file HTML report storage &
 * HTTP serving engine for `CallbackServer`.
 *
 * Strictly forbids serving active/scriptable image formats (e.g. SVG) on the
 * media endpoint, enforces unguessable hex filenames + TTL expiry, and persists
 * report metadata atomically via `WriteChain`.
 */
import { randomBytes } from "node:crypto";
import { createReadStream, existsSync, readFileSync } from "node:fs";
import { mkdir, readdir, readFile, stat, unlink, writeFile } from "node:fs/promises";
import type { ServerResponse } from "node:http";
import { basename, extname, join } from "node:path";
import { LRUCache } from "lru-cache";
import { atomicWrite, WriteChain } from "./files.ts";
import {
  renderGalleryExpiredHtml,
  renderImageGalleryHtml,
  type GalleryBundleRecord,
  type GalleryBundleSpec,
} from "./image-gallery.ts";
import type {
  ArchiveFileSource,
  PublishedArchive,
  PublishedMedia,
  PublishedReport,
} from "./media/publisher-types.ts";
import { createZipBufferAsync, sanitizeZipEntryName } from "./zip.ts";

export const DEFAULT_MEDIA_TTL_MS = 7 * 24 * 60 * 60_000;
export const DATA_IMAGE_URI_RE = /^data:image\/(png|jpe?g|webp|gif|bmp);base64,([A-Za-z0-9+/=\s]+)$/i;
export const BUILT_IN_REPORT_URL_RE = /https?:\/\/[^\s)>"'\]`]+\/(?:report|s)\/[A-Za-z0-9_-]+/;

const MAX_MEDIA_BYTES = 15 * 1024 * 1024;
const MAX_ARCHIVE_BYTES = 50 * 1024 * 1024;
const MAX_ARCHIVE_FILES = 50;
const MAX_MEDIA_FILES = 500;
const MAX_REPORTS = 200;
const MAX_GALLERY_BUNDLES = 200;
const MAX_PUBLISHED_CACHE = 200;

const SAFE_MEDIA_FILENAME_RE = /^[a-f0-9]{24,64}\.(?:png|jpe?g|webp|gif|bmp|zip)$/i;
const SAFE_ARCHIVE_FILENAME_RE = /^[a-f0-9]{24,64}\.zip$/i;
const MEDIA_ROUTE_RE = /(?:^|\/)media\/([a-f0-9]{24,64}\.(?:png|jpe?g|webp|gif|bmp|zip))$/i;
const ARCHIVE_ROUTE_RE = /(?:^|\/)archive\/([a-f0-9]{24,64}\.zip)$/i;
const REPORT_ROUTE_RE = /(?:^|\/)report\/([a-f0-9]{16,64})$/i;
const GALLERY_ROUTE_RE = /(?:^|\/)gallery\/([a-f0-9]{16,64})$/i;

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

interface StoredReportMeta {
  id: string;
  title: string;
  filename: string;
  expiresAt: number;
}

export interface CallbackMediaStoreOptions {
  mediaDir: string;
  mediaTtlMs?: number;
  now?: () => number;
  getPublicBaseUrl: () => string | null;
}

export function sendHtmlResponse(res: ServerResponse, status: number, html: string): void {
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

export function sendHtmlHeadResponse(res: ServerResponse, html: string): void {
  res.writeHead(200, {
    "Content-Type": "text/html; charset=utf-8",
    "Content-Length": Buffer.byteLength(html, "utf8"),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
  });
  res.end();
}

export function sendJsonResponse(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload),
    "Cache-Control": "no-store",
  });
  res.end(payload);
}

export class CallbackMediaStore {
  readonly #mediaDir: string;
  readonly #mediaTtlMs: number;
  readonly #now: () => number;
  readonly #getPublicBaseUrl: () => string | null;
  readonly #publishedFileCache = new LRUCache<string, PublishedMedia>({ max: MAX_PUBLISHED_CACHE });
  readonly #reports: LRUCache<string, StoredReportMeta>;
  readonly #galleryBundles = new LRUCache<string, GalleryBundleRecord>({ max: MAX_GALLERY_BUNDLES });
  readonly #persistChain = new WriteChain();

  constructor(options: CallbackMediaStoreOptions) {
    this.#mediaDir = options.mediaDir;
    this.#mediaTtlMs = options.mediaTtlMs ?? DEFAULT_MEDIA_TTL_MS;
    this.#now = options.now ?? (() => Date.now());
    this.#getPublicBaseUrl = options.getPublicBaseUrl;
    this.#reports = new LRUCache<string, StoredReportMeta>({
      max: MAX_REPORTS,
      dispose: (old, _key, reason) => {
        if (reason === "evict") {
          void unlink(join(this.#mediaDir, "reports", old.filename)).catch(() => {});
        }
      },
    });
  }

  get ttlMs(): number {
    return this.#mediaTtlMs;
  }

  /** Synchronously reload persisted report & gallery metadata on gateway startup. */
  loadSync(): void {
    this.#loadReportsSync();
    this.#loadGalleryBundlesSync();
  }

  #loadReportsSync(): void {
    const primary = this.#reportsMetaPath();
    const legacy = join(this.#mediaDir, "report-bundles.json");
    const file = existsSync(primary) ? primary : existsSync(legacy) ? legacy : null;
    if (!file) return;
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8")) as StoredReportMeta[];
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

  /** Drain all pending metadata writes before shutdown. */
  async flush(): Promise<void> {
    await this.#persistChain.drain();
  }

  /** Clear in-memory caches, report metadata, and gallery bundles (used during shutdown). */
  clear(): void {
    this.#publishedFileCache.clear();
    this.#reports.clear();
    this.#galleryBundles.clear();
  }

  /**
   * Copy a local raster image into the centralized `shared-media/` store and
   * return an unguessable public HTTPS URL (`<publicBaseUrl>/media/<hex>.<ext>`).
   * Survives plugin reloads/restarts; strictly blocks non-raster formats (e.g. SVG/HTML).
   */
  async publishFile(localPath: string): Promise<PublishedMedia | null> {
    if (!this.#getPublicBaseUrl() || !localPath.trim()) return null;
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
      this.#publishedFileCache.set(cacheKey, published);
    }
    return published;
  }

  /** Decode a `data:image/<raster>;base64,...` URI into centralized `shared-media/` hosting. */
  async publishDataUri(dataUri: string): Promise<PublishedMedia | null> {
    if (!this.#getPublicBaseUrl()) return null;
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
    const baseUrl = this.#getPublicBaseUrl();
    if (!baseUrl || !files.length) return null;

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

    const zipBytes = await createZipBufferAsync(entries);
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
    void this.pruneMediaStore().catch(() => {});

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

  /** Publish a sanitized single-file HTML report directly via the built-in gateway (`/report/<id>`). */
  async publishReport(
    html: string,
    options?: { title?: string; slug?: string; ttlMs?: number },
  ): Promise<PublishedReport | null> {
    const baseUrl = this.#getPublicBaseUrl();
    if (!baseUrl || !html.trim()) return null;
    const reportsDir = join(this.#mediaDir, "reports");
    await mkdir(reportsDir, { recursive: true, mode: 0o700 });

    const now = this.#now();
    for (const [key, item] of this.#reports.entries()) {
      if (item.expiresAt <= now) {
        this.#reports.delete(key);
        await unlink(join(reportsDir, item.filename)).catch(() => {});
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

  /** Register a persistent interactive Gallery preview page (`/gallery/<id>`) for generated images. */
  registerGalleryBundle(
    spec: GalleryBundleSpec,
    ttlMs = this.#mediaTtlMs,
  ): { id: string; url: string; expiresAt: number } | null {
    const baseUrl = this.#getPublicBaseUrl();
    if (!baseUrl || !spec.images.length) return null;

    const now = this.#now();
    for (const [key, existing] of this.#galleryBundles.entries()) {
      if (existing.expiresAt <= now) this.#galleryBundles.delete(key);
    }

    const id = randomBytes(12).toString("hex");
    const expiresAt = now + ttlMs;
    this.#galleryBundles.set(id, { ...spec, id, createdAt: now, expiresAt });
    void this.#persistGalleryBundles().catch(() => {});
    return { id, url: `${baseUrl}/gallery/${id}`, expiresAt };
  }

  /** Remove expired media/archive files and enforce the max stored file cap. */
  async pruneMediaStore(): Promise<void> {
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

  /**
   * Dispatch `GET|HEAD /media/<filename>`, `GET|HEAD /archive/<filename>`,
   * `GET|HEAD /report/<id>`, and `GET|HEAD /gallery/<id>` (with optional reverse-proxy prefix).
   * Returns `true` if the request matched and was fully handled.
   */
  async handleRequest(method: string, reqUrl: URL, pathname: string, res: ServerResponse): Promise<boolean> {
    if (method !== "GET" && method !== "HEAD") return false;

    const mediaMatch = MEDIA_ROUTE_RE.exec(pathname);
    if (mediaMatch) {
      await this.handleMediaRequest(method, reqUrl, mediaMatch[1]!, res);
      return true;
    }

    const archiveMatch = ARCHIVE_ROUTE_RE.exec(pathname);
    if (archiveMatch) {
      await this.handleArchiveRequest(method, reqUrl, archiveMatch[1]!, res);
      return true;
    }

    const reportMatch = REPORT_ROUTE_RE.exec(pathname);
    if (reportMatch) {
      await this.handleReportRequest(method, reportMatch[1]!, res);
      return true;
    }

    const galleryMatch = GALLERY_ROUTE_RE.exec(pathname);
    if (galleryMatch) {
      this.handleGalleryRequest(method, galleryMatch[1]!, res);
      return true;
    }

    return false;
  }

  handleGalleryRequest(method: string, id: string, res: ServerResponse): void {
    const bundle = this.#galleryBundles.get(id);
    if (!bundle || bundle.expiresAt <= this.#now()) {
      if (bundle) this.#galleryBundles.delete(id);
      if (method === "HEAD") {
        res.writeHead(404, { "Content-Type": "text/html; charset=utf-8" });
        res.end();
      } else {
        sendHtmlResponse(res, 404, renderGalleryExpiredHtml());
      }
      return;
    }
    const html = renderImageGalleryHtml(bundle);
    if (method === "HEAD") sendHtmlHeadResponse(res, html);
    else sendHtmlResponse(res, 200, html);
  }

  async handleMediaRequest(method: string, reqUrl: URL, filename: string, res: ServerResponse): Promise<void> {
    if (!SAFE_MEDIA_FILENAME_RE.test(filename)) {
      sendJsonResponse(res, 404, { code: 404, msg: "not found" });
      return;
    }
    await this.#serveMediaFile(method, reqUrl, filename, res);
  }

  async handleArchiveRequest(method: string, reqUrl: URL, filename: string, res: ServerResponse): Promise<void> {
    if (!SAFE_ARCHIVE_FILENAME_RE.test(filename)) {
      sendJsonResponse(res, 404, { code: 404, msg: "not found" });
      return;
    }
    await this.#serveMediaFile(method, reqUrl, filename, res);
  }

  async handleReportRequest(method: string, reportId: string, res: ServerResponse): Promise<void> {
    const meta = this.#reports.get(reportId);
    const reportPath = meta ? join(this.#mediaDir, "reports", meta.filename) : null;
    if (!meta || meta.expiresAt <= this.#now() || !reportPath) {
      if (meta) this.#reports.delete(reportId);
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
      if (method === "HEAD") res.end();
      else res.end("报告链接已过期或不存在。");
      return;
    }
    const info = await stat(reportPath).catch(() => null);
    if (!info || !info.isFile()) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
      if (method === "HEAD") res.end();
      else res.end("报告文件不存在。");
      return;
    }
    const headers: Record<string, string | number> = {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Length": info.size,
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      "X-Frame-Options": "SAMEORIGIN",
    };
    if (method === "HEAD") {
      res.writeHead(200, headers);
      res.end();
      return;
    }
    await this.#streamFile(reportPath, headers, res, () => {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
      res.end("报告文件不存在。");
    });
  }

  async #serveMediaFile(method: string, reqUrl: URL, filename: string, res: ServerResponse): Promise<void> {
    const ext = extname(filename).toLowerCase();
    const contentType = SERVABLE_MEDIA_MIME_BY_EXT[ext];
    if (!SAFE_MEDIA_FILENAME_RE.test(filename) || !contentType) {
      sendJsonResponse(res, 404, { code: 404, msg: "not found" });
      return;
    }
    const fullPath = join(this.#mediaDir, filename);
    const info = await stat(fullPath).catch(() => null);
    if (!info || !info.isFile()) {
      sendJsonResponse(res, 404, { code: 404, msg: "not found" });
      return;
    }
    if (info.mtimeMs + this.#mediaTtlMs <= this.#now()) {
      await unlink(fullPath).catch(() => {});
      if (ext === ".zip") await unlink(`${fullPath}.name`).catch(() => {});
      sendJsonResponse(res, 404, { code: 404, msg: "expired" });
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
    await this.#streamFile(fullPath, headers, res, () => {
      sendJsonResponse(res, 404, { code: 404, msg: "not found" });
    });
  }

  #streamFile(
    filePath: string,
    headers: Record<string, string | number>,
    res: ServerResponse,
    onMissing: () => void,
  ): Promise<void> {
    return new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (!settled) {
          settled = true;
          resolve();
        }
      };
      const stream = createReadStream(filePath);
      const onClose = () => {
        if (!stream.destroyed) stream.destroy();
        done();
      };
      res.once("close", onClose);
      res.once("error", onClose);
      stream.once("open", () => {
        if (res.writableEnded || res.destroyed) {
          stream.destroy();
          done();
          return;
        }
        if (!res.headersSent) {
          res.writeHead(200, headers);
        }
        stream.pipe(res);
      });
      stream.once("error", () => {
        res.off("close", onClose);
        res.off("error", onClose);
        if (!res.headersSent) {
          onMissing();
        } else if (!res.writableEnded) {
          res.destroy();
        }
        done();
      });
      res.once("finish", () => {
        res.off("close", onClose);
        res.off("error", onClose);
        done();
      });
    });
  }

  async #storeMediaBuffer(bytes: Buffer, ext: string, contentType: string): Promise<PublishedMedia | null> {
    const baseUrl = this.#getPublicBaseUrl();
    if (!baseUrl) return null;
    await mkdir(this.#mediaDir, { recursive: true, mode: 0o700 });
    const id = randomBytes(16).toString("hex");
    const filename = `${id}${ext}`;
    await writeFile(join(this.#mediaDir, filename), bytes, { mode: 0o600 });
    void this.pruneMediaStore().catch(() => {});
    return {
      id,
      filename,
      url: `${baseUrl}/media/${filename}`,
      contentType,
      size: bytes.byteLength,
      expiresAt: this.#now() + this.#mediaTtlMs,
    };
  }

  #reportsMetaPath(): string {
    return join(this.#mediaDir, "reports-meta.json");
  }

  async #persistReports(): Promise<void> {
    await this.#persistChain.run(async () => {
      const now = this.#now();
      const list = [...this.#reports.values()].filter((r) => r.expiresAt > now).slice(-MAX_REPORTS);
      await atomicWrite(this.#reportsMetaPath(), list);
    });
  }

  #galleryBundlesPath(): string {
    return join(this.#mediaDir, "gallery-bundles.json");
  }

  async #persistGalleryBundles(): Promise<void> {
    await this.#persistChain.run(async () => {
      const now = this.#now();
      const list = [...this.#galleryBundles.values()].filter((g) => g.expiresAt > now).slice(-MAX_GALLERY_BUNDLES);
      await atomicWrite(this.#galleryBundlesPath(), list);
    });
  }
}
