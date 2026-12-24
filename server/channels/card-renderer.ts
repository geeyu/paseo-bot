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
import { existsSync } from "node:fs";
import { mkdir, unlink, writeFile } from "node:fs/promises";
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

  if (card?.fields?.length) {
    const fieldLines = card.fields.map((f) => `**${f.label}**：${f.value}`).join("\n");
    elements.push({ tag: "markdown", content: fieldLines });
    elements.push({ tag: "hr" });
  }

  elements.push({
    tag: "markdown",
    content: markdown.trim() || "⏳ 正在处理…",
  });

  if (card?.actionUrl && /^https?:\/\//i.test(card.actionUrl)) {
    elements.push({
      tag: "button",
      text: { tag: "plain_text", content: card.actionLabel || "查看详情" },
      type: "primary",
      url: card.actionUrl,
    });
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

function isPrivateOrLoopbackHost(hostname: string): boolean {
  const h = hostname.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (!h) return true;
  if (h === "localhost" || h.endsWith(".local") || h.endsWith(".internal")) return true;
  if (h.includes(":")) {
    // Only apply IPv6 loopback/ULA/link-local checks to actual IPv6 literals, never public DNS names like fc*.example.com
    if (h === "::1" || h === "::" || /^f[cd][0-9a-f]{2}:/i.test(h) || /^fe[89ab][0-9a-f]:/i.test(h) || h.startsWith("::ffff:")) {
      return true;
    }
    return false;
  }
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  if (a === 127 || a === 10 || a === 0) return true;
  if (a === 169 && b === 254) return true;
  if (a === 192 && b === 168) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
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
  options?: { maxBytes?: number; fetchImpl?: typeof fetch; signal?: AbortSignal },
): Promise<MaterializedImage[]> {
  const results: MaterializedImage[] = [];
  const maxBytes = options?.maxBytes ?? DEFAULT_MAX_IMAGE_BYTES;
  const fetchImpl = options?.fetchImpl ?? fetch;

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
    const fallbackUrl = img.hostedUrl || (!isPrivateOrLoopbackHost(parsed.hostname) ? parsed.toString() : undefined);
    if (isPrivateOrLoopbackHost(parsed.hostname)) {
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
      const resp = await fetchImpl(parsed.toString(), {
        redirect: "error",
        signal: options?.signal ?? AbortSignal.timeout(15_000),
      });
      if (!resp.ok) {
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
      if (contentType && !contentType.toLowerCase().startsWith("image/")) continue;
      const buf = Buffer.from(await resp.arrayBuffer());
      if (buf.byteLength === 0 || buf.byteLength > maxBytes) continue;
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
