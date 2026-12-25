/**
 * Shared Cross-Channel Card Renderer & Markdown Image Extractor (Capability Negotiation).
 *
 * Eliminates duplicated card/image rendering across Feishu, QQ, WeChat, and Yach:
 *   - Reuses `extractMarkdownImages` from `media/markdown-images.ts` as single parser SSOT.
 *   - Builds native Feishu Interactive Card 2.0 (`schema: "2.0"`) with themed header,
 *     structured fields, Markdown body, link button, and note footer.
 *   - Renders clean structured text cards for channels without native JSON cards (QQ / WeChat).
 *   - Safely materializes local or public-HTTPS Markdown images into temporary files
 *     with SSRF host checks and byte caps so any channel's `sendMedia` can upload them.
 */
import { randomBytes } from "node:crypto";
import { lookup as dnsLookupDefault } from "node:dns/promises";
import { existsSync } from "node:fs";
import { mkdir, unlink, writeFile } from "node:fs/promises";
import {
  request as httpRequestDefault,
  type ClientRequest,
  type IncomingMessage,
  type RequestOptions as HttpRequestOptions,
} from "node:http";
import { request as httpsRequestDefault, type RequestOptions as HttpsRequestOptions } from "node:https";
import { isIP } from "node:net";
import { tmpdir } from "node:os";
import { basename, extname, join } from "node:path";
import type { OutboundCard, OutboundCardKind } from "../../shared/model.ts";
import type { ChannelAdapter } from "./types.ts";
import {
  decodeDataImageUri,
  extractMarkdownImages,
  prepareOutboundImages,
  type ExtractedMarkdownImage,
} from "../media/markdown-images.ts";

export { extractMarkdownImages, prepareOutboundImages, type ExtractedMarkdownImage };

const MAX_INLINE_IMAGES = 5;
const DEFAULT_MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const DEFAULT_REMOTE_IMAGE_TIMEOUT_MS = 15_000;
const MAX_REMOTE_IMAGE_REDIRECTS = 5;
const REDIRECT_STATUS_CODES = new Set([301, 302, 303, 307, 308]);

const FEISHU_HEADER_TEMPLATE: Record<OutboundCardKind, string> = {
  notice: "blue",
  reminder: "turquoise",
  question: "indigo",
  alert: "orange",
  error: "red",
};

/** Build a native Feishu/Lark Interactive Card 2.0 JSON payload. */
export function buildFeishuInteractiveCard(markdown: string, card?: OutboundCard): object {
  const elements: Array<Record<string, unknown>> = [];

  const coverUrl = card?.coverImageUrl?.trim();
  if (coverUrl) {
    let coverIsSafeHttps = false;
    try {
      const parsedCover = new URL(coverUrl);
      coverIsSafeHttps = parsedCover.protocol === "https:" && !isPrivateOrLoopbackHost(parsedCover.hostname);
    } catch {
      coverIsSafeHttps = false;
    }
    if (coverIsSafeHttps) {
      elements.push({
        tag: "markdown",
        content: `🖼️ [查看封面图](${coverUrl})`,
      });
    } else {
      elements.push({
        tag: "markdown",
        content: `🖼️ 封面图：\`${coverUrl}\``,
      });
    }
  }

  if (card?.fields?.length) {
    const fieldLines = card.fields.map((f) => `**${f.label}**：${f.value}`).join("\n");
    elements.push({ tag: "markdown", content: fieldLines });
    elements.push({ tag: "hr" });
  }

  elements.push({
    tag: "markdown",
    content: markdown.trim() || "⏳ 正在处理…",
  });

  const actionUrl = card?.actionUrl?.trim();
  if (actionUrl) {
    if (/^https?:\/\//i.test(actionUrl)) {
      elements.push({
        tag: "button",
        text: { tag: "plain_text", content: card?.actionLabel || "查看详情" },
        type: "primary",
        url: actionUrl,
      });
    } else {
      elements.push({
        tag: "markdown",
        content: `🔗 **${card?.actionLabel || "查看详情"}**：\`${actionUrl}\`（请在对应客户端中打开）`,
      });
    }
  }

  if (card?.footer?.trim()) {
    elements.push({
      tag: "markdown",
      content: `<font color='grey'>${card.footer.trim()}</font>`,
    });
  }

  return {
    schema: "2.0",
    config: { wide_screen_mode: true },
    ...(card
      ? {
          header: {
            template: FEISHU_HEADER_TEMPLATE[card.kind] ?? "blue",
            title: { tag: "plain_text", content: card.title },
            ...(card.subtitle ? { subtitle: { tag: "plain_text", content: card.subtitle } } : {}),
          },
        }
      : {}),
    body: { elements },
  };
}

/** Render a structured, readable text card for channels without native interactive JSON cards (WeChat / QQ). */
export function formatFallbackCardText(text: string, card?: OutboundCard): string {
  if (!card) return text;
  const parts: string[] = [];
  parts.push(`【${card.title}】`);
  if (card.subtitle?.trim()) {
    parts.push(card.subtitle.trim());
  }
  if (card.fields?.length) {
    parts.push(card.fields.map((f) => `• ${f.label}：${f.value}`).join("\n"));
  }
  if (card.coverImageUrl?.trim()) {
    parts.push(`🖼️ 封面图：${card.coverImageUrl.trim()}`);
  }
  if (text.trim()) {
    parts.push(text.trim());
  }
  if (card.actionUrl?.trim()) {
    parts.push(`🔗 ${card.actionLabel || "查看详情"}：${card.actionUrl.trim()}`);
  }
  if (card.footer?.trim()) {
    parts.push(`— ${card.footer.trim()}`);
  }
  return parts.join("\n\n");
}

export type DnsLookupFn = (
  hostname: string,
  options: { all: true },
) => Promise<Array<{ address: string; family?: number }>>;

export interface ResolvedPublicAddress {
  address: string;
  family: 4 | 6;
}

export type PinnedHttpRequestFn = (
  protocol: "http:" | "https:",
  options: HttpsRequestOptions,
  callback: (res: IncomingMessage) => void,
) => ClientRequest;

function isPrivateOrReservedIpv4(ip: string): boolean {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
  if (!m) return false;
  const octets = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
  if (octets.some((n) => n < 0 || n > 255)) return true;
  const [a, b, c] = octets as [number, number, number, number];
  if (a === 0 || a === 10 || a === 127) return true; // 0.0.0.0/8, 10.0.0.0/8, 127.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT)
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local / metadata)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true; // 192.0.0.0/24, 192.0.2.0/24
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24
  if (a >= 224) return true; // 224.0.0.0/4 multicast & 240.0.0.0/4 reserved
  return false;
}

function expandIpv6Groups(raw: string): number[] | null {
  const withoutZone = raw.split("%")[0] ?? "";
  let input = withoutZone.toLowerCase();
  // Convert trailing dotted-quad IPv4 form (e.g. ::ffff:127.0.0.1) into two 16-bit hex groups.
  const lastColon = input.lastIndexOf(":");
  if (lastColon !== -1 && input.slice(lastColon + 1).includes(".")) {
    const v4 = input.slice(lastColon + 1);
    const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(v4);
    if (!m) return null;
    const nums = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
    if (nums.some((n) => n < 0 || n > 255)) return null;
    const hi = ((nums[0]! << 8) | nums[1]!).toString(16);
    const lo = ((nums[2]! << 8) | nums[3]!).toString(16);
    input = `${input.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const halves = input.split("::");
  if (halves.length > 2) return null;
  const parseSide = (part: string): number[] | null => {
    if (!part) return [];
    const segs = part.split(":");
    const out: number[] = [];
    for (const seg of segs) {
      if (!/^[0-9a-f]{1,4}$/.test(seg)) return null;
      out.push(Number.parseInt(seg, 16));
    }
    return out;
  };
  const left = parseSide(halves[0] ?? "");
  const right = halves.length === 2 ? parseSide(halves[1] ?? "") : [];
  if (!left || !right) return null;

  if (halves.length === 1) {
    return left.length === 8 ? left : null;
  }
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...Array<number>(missing).fill(0), ...right];
}

export function isPrivateOrReservedIp(ip: string): boolean {
  const normalized = ip.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (!normalized) return true;
  if (!normalized.includes(":")) {
    return isPrivateOrReservedIpv4(normalized);
  }
  const groups = expandIpv6Groups(normalized);
  if (!groups) return true; // Fail-closed on malformed IPv6 literal
  const [g0, g1, g2, g3, g4, g5, g6, g7] = groups as [
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  // :: (unspecified) or ::1 (loopback)
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0 && g6 === 0 && (g7 === 0 || g7 === 1)) {
    return true;
  }
  // IPv4-translated (::ffff:0:0:0/96, RFC 2765)
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0xffff && g5 === 0) return true;
  // Local-Use IPv4/IPv6 Translation Prefix (64:ff9b:1::/48, RFC 8215)
  if (g0 === 0x0064 && g1 === 0xff9b && g2 === 0x0001) return true;
  // 6to4 (2002::/16, RFC 3056 — deprecated/special-use embedding arbitrary IPv4)
  if (g0 === 0x2002) return true;
  // Discard-Only Address Block (100::/64, RFC 6666)
  if (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) return true;
  // IPv4-mapped (::ffff:0:0/96) or IPv4-compatible (::/96) or NAT64 (64:ff9b::/96)
  const isV4Mapped = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && (g5 === 0xffff || g5 === 0);
  const isNat64 = g0 === 0x0064 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0;
  if (isV4Mapped || isNat64) {
    const embeddedV4 = `${g6 >>> 8}.${g6 & 0xff}.${g7 >>> 8}.${g7 & 0xff}`;
    return isPrivateOrReservedIpv4(embeddedV4);
  }
  // ULA fc00::/7
  if ((g0 & 0xfe00) === 0xfc00) return true;
  // Link-local fe80::/10
  if ((g0 & 0xffc0) === 0xfe80) return true;
  // Deprecated site-local fec0::/10
  if ((g0 & 0xffc0) === 0xfec0) return true;
  // Multicast ff00::/8
  if ((g0 & 0xff00) === 0xff00) return true;
  // Documentation 2001:db8::/32
  if (g0 === 0x2001 && g1 === 0x0db8) return true;
  return false;
}

function isPrivateOrLoopbackHost(hostname: string): boolean {
  const h = hostname.trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (!h) return true;
  if (h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local") || h.endsWith(".internal")) return true;
  if (h.includes(":") || isIP(h) !== 0) {
    return isPrivateOrReservedIp(h);
  }
  return false;
}

/**
 * Resolve `hostname` and verify EVERY returned address is public/non-reserved.
 * Returns the verified public address list (to pin subsequent TCP connections against
 * DNS Rebinding TOCTOU), `[]` only when offline mock `fetchImpl` is used without `dnsLookup`,
 * or `null` when blocked by SSRF policy.
 */
async function resolveSafePublicAddresses(
  hostname: string,
  options?: { fetchImpl?: typeof fetch; dnsLookup?: DnsLookupFn },
): Promise<ResolvedPublicAddress[] | null> {
  const stripped = hostname.trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (isPrivateOrLoopbackHost(stripped)) return null;
  const ipVersion = isIP(stripped);
  if (ipVersion !== 0) {
    if (isPrivateOrReservedIp(stripped)) return null;
    return [{ address: stripped, family: ipVersion === 6 ? 6 : 4 }];
  }

  const strict = options?.dnsLookup !== undefined || options?.fetchImpl === undefined;
  const lookupFn: DnsLookupFn =
    options?.dnsLookup ?? ((host, opts) => dnsLookupDefault(host, opts));
  try {
    const records = await lookupFn(stripped, { all: true });
    if (!Array.isArray(records) || records.length === 0) {
      return strict ? null : [];
    }
    const verified: ResolvedPublicAddress[] = [];
    for (const rec of records) {
      if (!rec?.address || isPrivateOrReservedIp(rec.address)) {
        return null;
      }
      const family: 4 | 6 = rec.family === 6 || rec.address.includes(":") ? 6 : 4;
      verified.push({ address: rec.address, family });
    }
    return verified;
  } catch {
    // Fail closed on real network or explicit dnsLookup; allow offline mock fetchImpl with synthetic domains.
    return strict ? null : [];
  }
}

function parseContentLength(raw: string | string[] | null | undefined): number | null {
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (typeof value !== "string" || !value.trim()) return null;
  const parsed = Number(value.trim());
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

/** Stream a Fetch `Response` body with strict pre-check and incremental `maxBytes` cutoff (never buffers unbounded `arrayBuffer()`). */
async function readFetchBodyWithLimit(resp: Response, maxBytes: number): Promise<Buffer | null> {
  const declared = parseContentLength(resp.headers.get("content-length"));
  if (declared !== null && declared > maxBytes) {
    await resp.body?.cancel().catch(() => {});
    return null;
  }
  if (!resp.body) {
    const ab = await resp.arrayBuffer();
    if (ab.byteLength === 0 || ab.byteLength > maxBytes) return null;
    return Buffer.from(ab);
  }
  const reader = resp.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
    }
  } finally {
    reader.releaseLock();
  }
  if (total === 0) return null;
  return Buffer.concat(chunks, total);
}

type PinnedDownloadOutcome =
  | { kind: "ok"; buffer: Buffer; contentType: string | null; finalPathname: string }
  | { kind: "ssrf_blocked" }
  | { kind: "rejected" }
  | { kind: "http_error" };

function defaultPinnedHttpRequest(
  protocol: "http:" | "https:",
  options: HttpsRequestOptions,
  callback: (res: IncomingMessage) => void,
): ClientRequest {
  return protocol === "https:"
    ? httpsRequestDefault(options, callback)
    : httpRequestDefault(options as HttpRequestOptions, callback);
}

/**
 * Download a remote image over Node's `http`/`https` modules while pinning the TCP
 * `lookup` callback to the exact verified public IP(s) returned by `resolveSafePublicAddresses`.
 * Eliminates DNS Rebinding TOCTOU, validates every 3xx redirect hop, preserves TLS SNI & `Host`
 * header, enforces overall timeout/abort signal, and aborts streaming immediately past `maxBytes`.
 */
async function downloadPinnedRemoteImage(
  initialUrl: URL,
  maxBytes: number,
  options?: {
    dnsLookup?: DnsLookupFn;
    signal?: AbortSignal;
    timeoutMs?: number;
    requestImpl?: PinnedHttpRequestFn;
  },
): Promise<PinnedDownloadOutcome> {
  const timeoutMs = options?.timeoutMs ?? DEFAULT_REMOTE_IMAGE_TIMEOUT_MS;
  const requestImpl = options?.requestImpl ?? defaultPinnedHttpRequest;

  const controller = new AbortController();
  const onParentAbort = () => controller.abort(options?.signal?.reason);
  if (options?.signal) {
    if (options.signal.aborted) return { kind: "http_error" };
    options.signal.addEventListener("abort", onParentAbort, { once: true });
  }
  const timer = setTimeout(() => controller.abort(new Error("remote image download timeout")), timeoutMs);
  timer.unref?.();

  try {
    let currentUrl = initialUrl;
    for (let hop = 0; hop <= MAX_REMOTE_IMAGE_REDIRECTS; hop += 1) {
      if (controller.signal.aborted) return { kind: "http_error" };
      if (currentUrl.protocol !== "https:" && currentUrl.protocol !== "http:") {
        return { kind: "ssrf_blocked" };
      }

      const verifiedAddrs = await resolveSafePublicAddresses(currentUrl.hostname, {
        dnsLookup: options?.dnsLookup,
      });
      if (!verifiedAddrs || verifiedAddrs.length === 0) {
        return { kind: "ssrf_blocked" };
      }
      const primaryAddr = verifiedAddrs[0]!;
      const isHttps = currentUrl.protocol === "https:";
      const rawHost = currentUrl.hostname.replace(/^\[|\]$/g, "");
      const defaultPort = isHttps ? 443 : 80;
      const port = currentUrl.port ? Number(currentUrl.port) : defaultPort;
      const hostHeader = currentUrl.port ? `${currentUrl.hostname}:${currentUrl.port}` : currentUrl.hostname;

      const pinnedLookup = (
        _hostname: string,
        lookupOpts: unknown,
        cb: (
          err: NodeJS.ErrnoException | null,
          address: string | Array<{ address: string; family: number }>,
          family?: number,
        ) => void,
      ) => {
        const wantAll =
          typeof lookupOpts === "object" && lookupOpts !== null && (lookupOpts as { all?: boolean }).all === true;
        if (wantAll) {
          cb(
            null,
            verifiedAddrs.map((a) => ({ address: a.address, family: a.family })),
          );
        } else {
          cb(null, primaryAddr.address, primaryAddr.family);
        }
      };

      const reqOptions: HttpsRequestOptions = {
        protocol: currentUrl.protocol,
        hostname: currentUrl.hostname,
        port,
        path: `${currentUrl.pathname}${currentUrl.search}`,
        method: "GET",
        headers: {
          Host: hostHeader,
          "User-Agent": "paseo-bot-media/1.0",
        },
        lookup: pinnedLookup as HttpRequestOptions["lookup"],
        signal: controller.signal,
        ...(isHttps && isIP(rawHost) === 0 ? { servername: rawHost } : {}),
      };

      const hopResult = await new Promise<
        | { kind: "redirect"; location: string }
        | PinnedDownloadOutcome
      >((resolveHop) => {
        let settled = false;
        let req: ClientRequest | null = null;
        const finish = (outcome: { kind: "redirect"; location: string } | PinnedDownloadOutcome) => {
          if (settled) return;
          settled = true;
          controller.signal.removeEventListener("abort", onAbortReq);
          resolveHop(outcome);
        };
        const onAbortReq = () => {
          req?.destroy();
          finish({ kind: "http_error" });
        };
        if (controller.signal.aborted) {
          finish({ kind: "http_error" });
          return;
        }
        controller.signal.addEventListener("abort", onAbortReq, { once: true });

        try {
          req = requestImpl(currentUrl.protocol as "http:" | "https:", reqOptions, (res) => {
            const status = res.statusCode ?? 0;
            if (REDIRECT_STATUS_CODES.has(status)) {
              const rawLoc = res.headers.location;
              const location = Array.isArray(rawLoc) ? rawLoc[0] : rawLoc;
              res.resume();
              if (!location || !location.trim()) {
                finish({ kind: "http_error" });
                return;
              }
              finish({ kind: "redirect", location: location.trim() });
              return;
            }
            if (status < 200 || status >= 300) {
              res.destroy();
              finish({ kind: "http_error" });
              return;
            }

            const rawCt = res.headers["content-type"];
            const contentType = Array.isArray(rawCt) ? (rawCt[0] ?? null) : (rawCt ?? null);
            if (contentType && !contentType.toLowerCase().startsWith("image/")) {
              res.destroy();
              finish({ kind: "rejected" });
              return;
            }

            const declared = parseContentLength(res.headers["content-length"]);
            if (declared !== null && declared > maxBytes) {
              res.destroy();
              finish({ kind: "rejected" });
              return;
            }

            const chunks: Buffer[] = [];
            let total = 0;
            res.on("data", (chunk: Buffer | Uint8Array | string) => {
              if (settled) return;
              const bufChunk = Buffer.isBuffer(chunk)
                ? chunk
                : typeof chunk === "string"
                  ? Buffer.from(chunk)
                  : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
              total += bufChunk.byteLength;
              if (total > maxBytes) {
                res.destroy();
                req?.destroy();
                finish({ kind: "rejected" });
                return;
              }
              chunks.push(bufChunk);
            });
            res.on("end", () => {
              if (settled) return;
              if (total === 0) {
                finish({ kind: "rejected" });
                return;
              }
              finish({
                kind: "ok",
                buffer: Buffer.concat(chunks, total),
                contentType,
                finalPathname: currentUrl.pathname,
              });
            });
            res.on("error", () => finish({ kind: "http_error" }));
            res.on("aborted", () => finish({ kind: "http_error" }));
          });

          req.on("error", () => finish({ kind: "http_error" }));
          req.end();
        } catch {
          finish({ kind: "http_error" });
        }
      });

      if (hopResult.kind === "redirect") {
        if (hop >= MAX_REMOTE_IMAGE_REDIRECTS) {
          return { kind: "http_error" };
        }
        try {
          currentUrl = new URL(hopResult.location, currentUrl);
        } catch {
          return { kind: "http_error" };
        }
        continue;
      }
      return hopResult;
    }
    return { kind: "http_error" };
  } finally {
    clearTimeout(timer);
    if (options?.signal) {
      options.signal.removeEventListener("abort", onParentAbort);
    }
  }
}

function inferImageExtension(urlOrPath: string, contentType?: string | null): string {
  const ct = (contentType ?? "").toLowerCase();
  if (ct.includes("png")) return ".png";
  if (ct.includes("jpeg") || ct.includes("jpg")) return ".jpg";
  if (ct.includes("webp")) return ".webp";
  if (ct.includes("gif")) return ".gif";
  const ext = extname(urlOrPath.split("?")[0] ?? "").toLowerCase();
  if ([".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp"].includes(ext)) return ext;
  return ".png";
}

export interface MaterializedImage {
  path: string;
  name: string;
  hostedUrl?: string;
  cleanup: () => Promise<void>;
}

/**
 * Resolve extracted Markdown images (`local` or public `remote` HTTPS URL) into local
 * files ready for native channel `sendMedia` upload, cleaning up temporary downloads afterward.
 */
export async function materializeExtractedImages(
  images: readonly ExtractedMarkdownImage[],
  tempDir: string,
  options?: {
    maxBytes?: number;
    fetchImpl?: typeof fetch;
    dnsLookup?: DnsLookupFn;
    httpRequestImpl?: PinnedHttpRequestFn;
    signal?: AbortSignal;
  },
): Promise<MaterializedImage[]> {
  const results: MaterializedImage[] = [];
  const maxBytes = options?.maxBytes ?? DEFAULT_MAX_IMAGE_BYTES;

  for (const img of images.slice(0, MAX_INLINE_IMAGES)) {
    if (img.kind === "local") {
      if (existsSync(img.source)) {
        results.push({
          path: img.source,
          name: basename(img.source),
          ...(img.hostedUrl ? { hostedUrl: img.hostedUrl } : {}),
          cleanup: async () => {},
        });
      } else if (img.hostedUrl) {
        results.push({
          path: "",
          name: basename(img.source) || "image.png",
          hostedUrl: img.hostedUrl,
          cleanup: async () => {},
        });
      }
      continue;
    }

    if (img.kind === "data") {
      const decoded = decodeDataImageUri(img.source);
      if (decoded && decoded.buffer.byteLength <= maxBytes) {
        try {
          await mkdir(tempDir, { recursive: true });
          const name = `img-${randomBytes(6).toString("hex")}${decoded.ext}`;
          const dest = join(tempDir, name);
          await writeFile(dest, decoded.buffer);
          results.push({
            path: dest,
            name,
            ...(img.hostedUrl ? { hostedUrl: img.hostedUrl } : {}),
            cleanup: async () => {
              await unlink(dest).catch(() => {});
            },
          });
          continue;
        } catch {
          // Fall through to hostedUrl if available.
        }
      }
      if (img.hostedUrl) {
        results.push({
          path: "",
          name: "image.png",
          hostedUrl: img.hostedUrl,
          cleanup: async () => {},
        });
      }
      continue;
    }

    let parsed: URL;
    try {
      parsed = new URL(img.source);
    } catch {
      continue;
    }
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") continue;
    const fallbackUrl = img.hostedUrl || parsed.toString();

    if (options?.fetchImpl) {
      const verifiedAddrs = await resolveSafePublicAddresses(parsed.hostname, {
        fetchImpl: options.fetchImpl,
        dnsLookup: options.dnsLookup,
      });
      if (verifiedAddrs === null) {
        if (img.hostedUrl) {
          results.push({
            path: "",
            name: basename(parsed.pathname) || "image.png",
            hostedUrl: img.hostedUrl,
            cleanup: async () => {},
          });
        }
        continue;
      }

      try {
        const resp = await options.fetchImpl(parsed.toString(), {
          redirect: "error",
          signal: options.signal ?? AbortSignal.timeout(DEFAULT_REMOTE_IMAGE_TIMEOUT_MS),
        });
        if (!resp.ok) {
          await resp.body?.cancel().catch(() => {});
          if (fallbackUrl) {
            results.push({
              path: "",
              name: basename(parsed.pathname) || "image.png",
              hostedUrl: fallbackUrl,
              cleanup: async () => {},
            });
          }
          continue;
        }
        const contentType = resp.headers.get("content-type");
        if (contentType && !contentType.toLowerCase().startsWith("image/")) {
          await resp.body?.cancel().catch(() => {});
          continue;
        }
        const buf = await readFetchBodyWithLimit(resp, maxBytes);
        if (!buf) continue;
        await mkdir(tempDir, { recursive: true });
        const ext = inferImageExtension(parsed.pathname, contentType);
        const name = `img-${randomBytes(6).toString("hex")}${ext}`;
        const dest = join(tempDir, name);
        await writeFile(dest, buf);
        results.push({
          path: dest,
          name,
          ...(fallbackUrl ? { hostedUrl: fallbackUrl } : {}),
          cleanup: async () => {
            await unlink(dest).catch(() => {});
          },
        });
      } catch {
        if (fallbackUrl) {
          results.push({
            path: "",
            name: basename(parsed.pathname) || "image.png",
            hostedUrl: fallbackUrl,
            cleanup: async () => {},
          });
        }
      }
      continue;
    }

    // Real network path: pin TCP socket lookup to the verified public IP(s) via Node http/https.
    const outcome = await downloadPinnedRemoteImage(parsed, maxBytes, {
      dnsLookup: options?.dnsLookup,
      signal: options?.signal,
      requestImpl: options?.httpRequestImpl,
    });
    if (outcome.kind === "ssrf_blocked") {
      if (img.hostedUrl) {
        results.push({
          path: "",
          name: basename(parsed.pathname) || "image.png",
          hostedUrl: img.hostedUrl,
          cleanup: async () => {},
        });
      }
      continue;
    }
    if (outcome.kind === "rejected") {
      continue;
    }
    if (outcome.kind === "http_error") {
      if (fallbackUrl) {
        results.push({
          path: "",
          name: basename(parsed.pathname) || "image.png",
          hostedUrl: fallbackUrl,
          cleanup: async () => {},
        });
      }
      continue;
    }
    try {
      await mkdir(tempDir, { recursive: true });
      const ext = inferImageExtension(outcome.finalPathname, outcome.contentType);
      const name = `img-${randomBytes(6).toString("hex")}${ext}`;
      const dest = join(tempDir, name);
      await writeFile(dest, outcome.buffer);
      results.push({
        path: dest,
        name,
        ...(fallbackUrl ? { hostedUrl: fallbackUrl } : {}),
        cleanup: async () => {
          await unlink(dest).catch(() => {});
        },
      });
    } catch {
      if (fallbackUrl) {
        results.push({
          path: "",
          name: basename(parsed.pathname) || "image.png",
          hostedUrl: fallbackUrl,
          cleanup: async () => {},
        });
      }
    }
  }

  return results;
}

/**
 * Deliver extracted/collected outbound images via the channel's native `sendMedia`
 * upload pipeline (handling local files, decoded data URIs, and SSRF-checked remote
 * HTTPS images) with automatic temporary-file cleanup.
 */
export async function deliverCollectedImages(
  adapter: Pick<ChannelAdapter, "sendMedia" | "rememberOwnMessage">,
  target: { chatId: string; threadId?: string },
  images: readonly ExtractedMarkdownImage[],
  options?: {
    tempDir?: string;
    signal?: AbortSignal;
    log?: (level: "info" | "warn" | "error", message: string) => void;
  },
): Promise<number> {
  if (!images.length || !adapter.sendMedia) return 0;
  const dir = options?.tempDir ?? join(tmpdir(), "paseo-bot-outbound-media");
  const materialized = await materializeExtractedImages(images, dir, { signal: options?.signal });
  let sentCount = 0;
  try {
    for (const item of materialized) {
      try {
        const res = await adapter.sendMedia({
          chatId: target.chatId,
          threadId: target.threadId,
          kind: "image",
          path: item.path,
          name: item.name,
          ...(item.hostedUrl ? { url: item.hostedUrl } : {}),
        });
        if (res.messageId) adapter.rememberOwnMessage?.(res.messageId);
        sentCount += 1;
      } catch (error) {
        options?.log?.(
          "warn",
          `发送出站图片失败，已跳过（${item.name}）：${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  } finally {
    await Promise.all(materialized.map((item) => item.cleanup().catch(() => {})));
  }
  return sentCount;
}
