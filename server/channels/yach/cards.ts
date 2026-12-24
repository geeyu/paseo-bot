/**
 * 知音楼（Yach）富卡片（sscard / action_card）、链接封装、Markdown 图片拆离与流式尾段对齐工具。
 * Schema strictly aligned with https://yach-open.zhiyinlou.com/api/reference/ent/notification/消息类型与数据格式.html
 * and https://yach-open.zhiyinlou.com/cli/reference/sscard.html (verified live with code=200).
 */
import { existsSync, realpathSync } from "node:fs";
import { extname, isAbsolute, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { OutboundCard, OutboundCardKind } from "../../../shared/model.ts";
import type { MediaPublisher } from "../../callback-server.ts";
import type { YachActionCardPayload, YachLinkPayload, YachSscardComponent, YachSscardPayload } from "./api.ts";

const MAX_TITLE_CHARS = 100;
const MAX_SINGLE_TITLE_CHARS = 20;
const MAX_MARKDOWN_CHARS = 4_800;
const MAX_LAST_MSG_CHARS = 100;
const MAX_FIELDS = 6;

const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp"]);

const CARD_ACCENT_HEX: Record<OutboundCardKind, string> = {
  reminder: "1677ff",
  alert: "d46b08",
  question: "722ed1",
  notice: "1f2227",
  error: "cf1322",
};

const DEFAULT_ACTION_LABELS: Record<OutboundCardKind, string> = {
  reminder: "在 Paseo 中打开",
  alert: "查看详情",
  question: "在 Paseo 中查看",
  notice: "查看详情",
  error: "在 Paseo 中处理",
};

/** Wrap an external/Paseo URL with Yach's official webview jump scheme so desktop
 * and mobile clients can invoke `paseo://` or open HTTPS cleanly.
 * For HTTP(S) URLs, pass `pcSlide: true` to open in Yach's PC right sidebar and
 * `browserUrl: true` to expose the native "Open in Browser" button in the sidebar header. */
export function toYachWebviewUrl(
  targetUrl: string,
  options?: { pcSlide?: boolean; browserUrl?: boolean },
): string {
  const trimmed = targetUrl.trim();
  if (!trimmed) return "";
  if (/^yach:\/\//i.test(trimmed)) return trimmed;
  const encoded = encodeURIComponent(trimmed);
  const isHttp = /^https?:\/\//i.test(trimmed);
  let url = `yach://yach.zhiyinlou.com/session/webview?url=${encoded}`;
  if (isHttp && options?.pcSlide) url += "&pc_slide=true";
  if (isHttp && options?.browserUrl) url += `&browser_url=${encoded}`;
  return url;
}

/** Build a Paseo deep-link URL (`paseo://h/<serverId>/agent/<agentId>`). */
export function buildPaseoAgentUrl(serverId: string | null | undefined, agentId?: string | null): string | undefined {
  const host = serverId?.trim();
  if (!host) return undefined;
  const agent = agentId?.trim();
  return agent ? `paseo://h/${host}/agent/${agent}` : `paseo://h/${host}`;
}

function clampText(value: string, maxChars: number): string {
  const normalized = value.trim();
  if (normalized.length <= maxChars) return normalized;
  return `${normalized.slice(0, Math.max(1, maxChars - 1))}…`;
}

function plainPreview(markdown: string, maxChars: number): string {
  const stripped = markdown
    .replace(/```[\s\S]*?```/g, " [代码] ")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/<[^>]+>/g, " ")
    .replace(/^[#>*\-+\s]+/gm, "")
    .replace(/[*_~]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return clampText(stripped || "消息通知", maxChars);
}

function i18n(zh: string, en?: string): { i18n: { zh_cn: string; en_us: string } } {
  const text = zh.trim();
  return { i18n: { zh_cn: text, en_us: (en ?? text).trim() } };
}

/** Build an official Yach `sscard` interactive card payload. */
export function buildYachSscardPayload(text: string, card: OutboundCard): YachSscardPayload {
  const title = clampText(card.title || "通知", MAX_TITLE_CHARS);
  const body = clampText(text.trim() || title, MAX_MARKDOWN_CHARS);
  const accent = CARD_ACCENT_HEX[card.kind] ?? "1f2227";

  const components: YachSscardComponent[] = [
    {
      id: "card_header",
      type: "header",
      title: i18n(title),
      text_color: accent,
    },
  ];

  const coverUrl = card.coverImageUrl?.trim() && /^https?:\/\//i.test(card.coverImageUrl.trim())
    ? card.coverImageUrl.trim()
    : "";
  if (coverUrl) {
    components.push({
      id: "cover_image",
      type: "image",
      url: coverUrl,
      preview: 1,
      width: 200,
      height: 100,
    });
  }

  const fields = (card.fields ?? [])
    .filter((entry) => entry.label.trim() && entry.value.trim())
    .slice(0, MAX_FIELDS);

  fields.forEach((field, index) => {
    components.push({
      id: `meta_${index + 1}`,
      type: "double_text",
      left_width: 3,
      left_content: {
        type: "plain_text",
        ...i18n(clampText(field.label, 30)),
        text_color: "8c8c8c",
        text_align: "left",
      },
      right_content: {
        type: "plain_text",
        ...i18n(clampText(field.value, 120)),
        text_color: "1f2227",
        text_align: "left",
      },
    });
  });

  if (fields.length > 0) {
    components.push({ id: "meta_divider", type: "line", color: "e9e9e9" });
  }

  components.push({
    id: "body_md",
    type: "text",
    content: {
      type: "markdown",
      ...i18n(body),
    },
  });

  const jumpUrl = card.actionUrl?.trim()
    ? toYachWebviewUrl(card.actionUrl, { pcSlide: true, browserUrl: true })
    : "";
  const interactiveActions = (card.actions ?? []).filter((act) => act.label.trim() && act.callbackUrl.trim()).slice(0, 6);
  const footerText = (card.footer ?? card.subtitle ?? "").trim();

  if (jumpUrl && interactiveActions.length === 0) {
    components.push({
      id: "card_link",
      type: "link",
      url: jumpUrl,
    });
  }

  if (interactiveActions.length > 0 || jumpUrl || footerText) {
    components.push({ id: "footer_divider", type: "line", color: "e9e9e9" });
  }

  if (interactiveActions.length > 0) {
    components.push({
      id: "interactive_actions",
      type: "button",
      frame_style: 1,
      ...(card.mutuallyExclusive === false ? {} : { mutually_exclusive: 1 as const }),
      update_msg: false,
      content: interactiveActions.map((act, index) => {
        const colors =
          act.style === "primary"
            ? { text_color: "ffffff", border_color: "1677ff", background_color: "1677ff" }
            : act.style === "danger"
              ? { text_color: "ffffff", border_color: "cf1322", background_color: "cf1322" }
              : { text_color: "286cfb", border_color: "286cfb", background_color: "ffffff" };
        const label = clampText(act.label, MAX_SINGLE_TITLE_CHARS);
        const safeId = act.id.replace(/[^a-zA-Z0-9_]/g, "_").slice(0, 40) || `act_${index + 1}`;
        return {
          id: safeId,
          disable: 0 as const,
          text: i18n(label),
          action_type: "request" as const,
          url: act.callbackUrl,
          extra: act.extra,
          repeat_commit: 0 as const,
          ...colors,
          ...(act.clickedLabel
            ? {
                click_success: {
                  ...i18n(clampText(act.clickedLabel, MAX_SINGLE_TITLE_CHARS)),
                  text_color: "595959",
                  border_color: "d9d9d9",
                  background_color: "f5f5f5",
                },
              }
            : {}),
          ...(act.confirm
            ? {
                confirm: {
                  title: i18n(clampText(act.confirm.title, 40)),
                  content: i18n(clampText(act.confirm.content, 160)),
                },
              }
            : {}),
        };
      }),
    });
  }

  if (jumpUrl) {
    const label = clampText(card.actionLabel?.trim() || DEFAULT_ACTION_LABELS[card.kind], MAX_SINGLE_TITLE_CHARS);
    components.push({
      id: "actions",
      type: "button",
      frame_style: 1,
      content: [
        {
          id: "open_action",
          disable: 0,
          text: i18n(label),
          action_type: "forward",
          url: jumpUrl,
          text_color: "286cfb",
          border_color: "286cfb",
          background_color: "ffffff",
        },
      ],
    });
  }

  if (footerText) {
    components.push({
      id: "footnote",
      type: "note",
      text_color: "8c8c8c",
      text_alignment: 0,
      title: i18n(clampText(footerText, 120)),
    });
  }

  return {
    msgtype: "sscard",
    last_msg: plainPreview(`${title}：${body}`, MAX_LAST_MSG_CHARS),
    sscard: components,
  };
}

/** Build an official Yach `action_card` payload (native cover image + title +
 * Markdown summary + bottom jump bar with PC sidebar & browser-open support). */
export function buildYachActionCardPayload(text: string, card: OutboundCard): YachActionCardPayload {
  const title = clampText(card.title || "通知", MAX_TITLE_CHARS);
  const fields = (card.fields ?? [])
    .filter((entry) => entry.label.trim() && entry.value.trim())
    .slice(0, MAX_FIELDS);

  const sections: string[] = [];
  if (fields.length > 0) {
    sections.push(fields.map((field) => `- **${field.label.trim()}**：${field.value.trim()}`).join("\n"));
  }
  if (text.trim()) {
    sections.push(text.trim());
  }
  const footerText = (card.footer ?? card.subtitle ?? "").trim();
  if (footerText) {
    sections.push(`> ${footerText}`);
  }

  const markdown = clampText(sections.join("\n\n") || title, MAX_MARKDOWN_CHARS);
  const coverUrl = card.coverImageUrl?.trim() && /^https?:\/\//i.test(card.coverImageUrl.trim())
    ? card.coverImageUrl.trim()
    : "";
  const jumpUrl = card.actionUrl?.trim()
    ? toYachWebviewUrl(card.actionUrl, { pcSlide: true, browserUrl: true })
    : "";
  const singleTitle = clampText(
    card.actionLabel?.trim() || DEFAULT_ACTION_LABELS[card.kind],
    MAX_SINGLE_TITLE_CHARS,
  );

  return {
    msgtype: "action_card",
    action_card: {
      title,
      content_title: title,
      markdown,
      ...(coverUrl ? { image: coverUrl } : {}),
      ...(jumpUrl
        ? {
            single_title: singleTitle,
            single_url: jumpUrl,
            btn_type: 1,
          }
        : {}),
    },
  };
}

/** Build an official Yach `link` card payload (compact cover thumbnail + title +
 * short summary + whole-card jump URL). */
export function buildYachLinkPayload(text: string, card: OutboundCard): YachLinkPayload {
  const title = clampText(card.title || "通知", MAX_TITLE_CHARS);
  const fields = (card.fields ?? [])
    .filter((entry) => entry.label.trim() && entry.value.trim())
    .slice(0, MAX_FIELDS);
  const combined = [
    fields.map((field) => `${field.label.trim()}：${field.value.trim()}`).join(" · "),
    text.trim(),
  ]
    .filter(Boolean)
    .join(" — ");
  const summary = plainPreview(combined || title, 500);
  const coverUrl = card.coverImageUrl?.trim() && /^https?:\/\//i.test(card.coverImageUrl.trim())
    ? card.coverImageUrl.trim()
    : "";
  const rawUrl = card.actionUrl?.trim() || "";
  const messageUrl = /^https?:\/\//i.test(rawUrl)
    ? rawUrl
    : toYachWebviewUrl(rawUrl);

  return {
    msgtype: "link",
    link: {
      title,
      text: summary,
      pic_url: coverUrl,
      message_url: messageUrl,
    },
  };
}

export interface ExtractedMarkdownImage {
  alt: string;
  source: string;
  kind: "remote" | "local" | "data";
  /** Optional public HTTPS URL published to built-in gateway `shared-media/`. */
  hostedUrl?: string;
}

const DATA_IMAGE_URI_RE = /^data:image\/(png|jpe?g|webp|gif|bmp);base64,([A-Za-z0-9+/=\s]+)$/i;
const HTML_IMG_TAG_RE = /<img\b[^>]*\bsrc\s*=\s*(?:"([^"\n]+)"|'([^'\n]+)'|([^\s>"']+))[^>]*>/gi;
const HTML_ALT_ATTR_RE = /\balt\s*=\s*(?:"([^"]*)"|'([^']*)')/i;

export function decodeDataImageUri(dataUri: string): { buffer: Buffer; ext: string; mime: string } | null {
  const match = DATA_IMAGE_URI_RE.exec(dataUri.trim());
  if (!match) return null;
  const sub = match[1]!.toLowerCase();
  const ext = sub === "jpeg" ? ".jpg" : `.${sub}`;
  const mime = sub === "jpg" ? "image/jpeg" : `image/${sub}`;
  const buffer = Buffer.from(match[2]!.replace(/\s+/g, ""), "base64");
  if (buffer.byteLength === 0) return null;
  return { buffer, ext, mime };
}

function classifyImageSource(
  raw: string,
  baseDir?: string | null,
): { source: string; kind: "remote" | "local" | "data" } | null {
  let trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("<") && trimmed.endsWith(">")) {
    trimmed = trimmed.slice(1, -1).trim();
  }
  // Drop optional Markdown title suffix: `url "title"` or `url 'title'`
  const titleMatch = /^(\S+)\s+["'][^"']*["']$/.exec(trimmed);
  if (titleMatch) trimmed = titleMatch[1]!;

  if (DATA_IMAGE_URI_RE.test(trimmed)) {
    return { source: trimmed, kind: "data" };
  }

  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      if (!parsed.hostname) return null;
      return { source: trimmed, kind: "remote" };
    } catch {
      return null;
    }
  }

  if (/^file:\/\//i.test(trimmed)) {
    try {
      const localPath = fileURLToPath(trimmed);
      if (/[\\/]\.paseo[\\/]paseo-attachments[\\/]/i.test(localPath)) return null;
      if (IMAGE_EXTENSIONS.has(extname(localPath).toLowerCase())) {
        return { source: localPath, kind: "local" };
      }
    } catch {
      return null;
    }
    return null;
  }

  if (trimmed.startsWith("/") && IMAGE_EXTENSIONS.has(extname(trimmed).toLowerCase())) {
    if (/[\\/]\.paseo[\\/]paseo-attachments[\\/]/i.test(trimmed)) return null;
    return { source: trimmed, kind: "local" };
  }

  if (
    baseDir?.trim() &&
    !isAbsolute(trimmed) &&
    !trimmed.includes("://") &&
    IMAGE_EXTENSIONS.has(extname(trimmed).toLowerCase())
  ) {
    const candidate = resolve(baseDir, trimmed);
    if (existsSync(candidate)) {
      return { source: candidate, kind: "local" };
    }
  }

  return null;
}

export interface ExtractMarkdownImagesOptions {
  baseDir?: string | null;
  /** Strip unresolvable/redacted `![alt](...)` and `<img ...>` tags too so Yach never renders broken image icons. */
  stripUnresolved?: boolean;
}

/**
 * Extract Markdown images (`![alt](url-or-local-path-or-data-uri)`) and raw HTML `<img>` tags
 * outside fenced and inline code blocks so IM channels can host/upload them reliably instead of
 * relying on buggy inline-markdown image renderers.
 */
export function extractMarkdownImages(
  markdown: string,
  options: ExtractMarkdownImagesOptions = {},
): {
  cleanedText: string;
  images: ExtractedMarkdownImage[];
} {
  if (!markdown.includes("![") && !/<img\b/i.test(markdown)) {
    return { cleanedText: markdown, images: [] };
  }

  const images: ExtractedMarkdownImage[] = [];
  const seen = new Set<string>();
  const lines = markdown.split(/\r?\n/);
  const outputLines: string[] = [];
  let activeFence: string | null = null;

  const recordImage = (alt: string, classified: { source: string; kind: "remote" | "local" | "data" }) => {
    if (!seen.has(classified.source)) {
      seen.add(classified.source);
      images.push({ alt: alt.trim(), source: classified.source, kind: classified.kind });
    }
  };

  for (const line of lines) {
    const fenceMatch = /^\s*(`{3,}|~{3,})/.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1]![0]!;
      if (!activeFence) {
        activeFence = marker;
      } else if (activeFence === marker) {
        activeFence = null;
      }
      outputLines.push(line);
      continue;
    }

    if (activeFence) {
      outputLines.push(line);
      continue;
    }

    // Split by inline code spans so `` `![alt](url)` `` stays untouched.
    const parts = line.split(/(`+[^`]*`+)/g);
    let lineExtracted = false;
    const rebuilt = parts
      .map((part, index) => {
        if (index % 2 === 1) return part; // inline code span
        // Do not strip clickable badge images `[![alt](img)](href)`
        let next = part.replace(/(?<!\[)!\[([^\]]*)\]\(([^)\n]+)\)/g, (full, alt: string, rawTarget: string) => {
          const classified = classifyImageSource(rawTarget, options.baseDir);
          if (!classified) {
            if (!options.stripUnresolved) return full;
            lineExtracted = true;
            return "";
          }
          lineExtracted = true;
          recordImage(alt, classified);
          return "";
        });
        next = next.replace(HTML_IMG_TAG_RE, (full, d1?: string, d2?: string, d3?: string) => {
          const rawSrc = (d1 ?? d2 ?? d3 ?? "").trim();
          const altMatch = HTML_ALT_ATTR_RE.exec(full);
          const alt = (altMatch?.[1] ?? altMatch?.[2] ?? "").trim();
          const classified = classifyImageSource(rawSrc, options.baseDir);
          if (!classified) {
            if (!options.stripUnresolved) return full;
            lineExtracted = true;
            return "";
          }
          lineExtracted = true;
          recordImage(alt, classified);
          return "";
        });
        return next;
      })
      .join("");

    if (lineExtracted && !rebuilt.trim()) {
      continue; // Drop now-empty standalone image line
    }
    outputLines.push(rebuilt);
  }

  const cleanedText = outputLines.join("\n").replace(/\n{3,}/g, "\n\n").trim();
  return { cleanedText, images };
}

/**
 * Detect whether `text` ends with an incomplete Markdown image `![alt](...` or
 * raw `<img ...` tag so streaming relays can buffer just that tail until complete
 * instead of flushing broken fragments into append-only stream cards.
 */
export function findPendingImageTokenStart(text: string): number {
  if (!text) return -1;
  // Check trailing Markdown image prefix `![`
  const mdIdx = text.lastIndexOf("![");
  if (mdIdx >= 0) {
    const tail = text.slice(mdIdx);
    const maxWindow = tail.includes("data:image/") ? 32_768 : 1_024;
    if (tail.length <= maxWindow && !tail.includes("\n\n")) {
      const complete = /^!\[[^\]]*\]\([^)\n]+\)/.test(tail);
      if (!complete) return mdIdx;
    }
  }
  // Check trailing raw HTML `<img ` prefix
  const lower = text.toLowerCase();
  const imgIdx = lower.lastIndexOf("<img");
  if (imgIdx >= 0) {
    const tail = text.slice(imgIdx);
    const maxWindow = tail.includes("data:image/") ? 32_768 : 1_024;
    if (tail.length <= maxWindow && !tail.includes(">")) {
      return imgIdx;
    }
  }
  return -1;
}

export interface PrepareOutboundImagesOptions {
  baseDir?: string | null;
  /** Additional trusted local directories (e.g. bot inbound `mediaDir`) from which local images may be hosted. */
  allowedLocalDirs?: readonly string[];
  /** When true, refuse hosting local files outside `baseDir` / `allowedLocalDirs`. */
  enforceLocalContainment?: boolean;
  mediaPublisher?: MediaPublisher | null;
  /** Replace inline `![alt](src)` / `<img>` with a clean clickable link `🖼️ [alt](url)` when a public URL is available (prevents broken inline images in Yach cards). */
  replaceInlineWithLink?: boolean;
  /** Strip unresolvable/redacted `![alt](...)` tags so broken icons never render. */
  stripUnresolved?: boolean;
}

function isLocalFileContained(localPath: string, roots: readonly string[]): boolean {
  if (!roots.length) return false;
  let realFile: string;
  try {
    realFile = realpathSync(localPath);
  } catch {
    return false;
  }
  for (const root of roots) {
    if (!root?.trim()) continue;
    let realRoot: string;
    try {
      realRoot = realpathSync(root);
    } catch {
      realRoot = resolve(root);
    }
    const prefix = realRoot.endsWith(sep) ? realRoot : `${realRoot}${sep}`;
    if (realFile === realRoot || realFile.startsWith(prefix)) return true;
  }
  return false;
}

/**
 * Resolve and host Markdown / HTML images BEFORE outbound DLP redacts host paths:
 * - Publishes local image files & `data:image/...` URIs into built-in gateway `shared-media/` when `mediaPublisher` is active.
 * - Replaces inline image syntax with clean clickable hosted links (or strips broken image tags) so append-only stream cards never show broken `[Image]` icons.
 * - Returns all resolved images (including original local path + hosted URL) for native IM `sendMedia` / `msgtype: "image"` delivery.
 */
export async function prepareOutboundImages(
  markdown: string,
  options: PrepareOutboundImagesOptions = {},
): Promise<{ text: string; images: ExtractedMarkdownImage[] }> {
  if (!markdown.includes("![") && !/<img\b/i.test(markdown)) {
    return { text: markdown, images: [] };
  }

  const { images } = extractMarkdownImages(markdown, {
    baseDir: options.baseDir,
    stripUnresolved: false,
  });

  // Publish local & data-URI images into built-in gateway `shared-media/` when active.
  const hostedBySource = new Map<string, string>();
  const allowedRoots = [options.baseDir ?? "", ...(options.allowedLocalDirs ?? [])].filter((r) => Boolean(r?.trim()));
  const checkLocalContainment = Boolean(options.enforceLocalContainment) || allowedRoots.length > 0;
  const publisher = options.mediaPublisher?.active ? options.mediaPublisher : null;
  const acceptedImages: ExtractedMarkdownImage[] = [];
  for (const img of images) {
    if (img.kind === "local" && checkLocalContainment && !isLocalFileContained(img.source, allowedRoots)) {
      continue;
    }
    acceptedImages.push(img);
    if (img.kind === "remote") {
      hostedBySource.set(img.source, img.source);
      continue;
    }
    if (!publisher) continue;
    try {
      const published =
        img.kind === "local"
          ? await publisher.publishFile(img.source)
          : await publisher.publishDataUri(img.source);
      if (published?.url) {
        img.hostedUrl = published.url;
        hostedBySource.set(img.source, published.url);
      }
    } catch {
      // Best-effort hosting; native channel upload still runs as fallback.
    }
  }

  const formatReplacement = (alt: string, source: string): string => {
    const publicUrl = hostedBySource.get(source);
    if (options.replaceInlineWithLink && publicUrl) {
      const cleanAlt = alt.trim();
      const label = cleanAlt && cleanAlt.toLowerCase() !== "image" ? cleanAlt : "查看图片";
      return `🖼️ [${label}](${publicUrl})`;
    }
    return "";
  };

  const lines = markdown.split(/\r?\n/);
  const outputLines: string[] = [];
  let activeFence: string | null = null;

  for (const line of lines) {
    const fenceMatch = /^\s*(`{3,}|~{3,})/.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1]![0]!;
      if (!activeFence) activeFence = marker;
      else if (activeFence === marker) activeFence = null;
      outputLines.push(line);
      continue;
    }
    if (activeFence) {
      outputLines.push(line);
      continue;
    }

    const parts = line.split(/(`+[^`]*`+)/g);
    let lineTouched = false;
    const rebuilt = parts
      .map((part, index) => {
        if (index % 2 === 1) return part;
        let next = part.replace(/(?<!\[)!\[([^\]]*)\]\(([^)\n]+)\)/g, (full, alt: string, rawTarget: string) => {
          const classified = classifyImageSource(rawTarget, options.baseDir);
          if (!classified) {
            if (!options.stripUnresolved) return full;
            lineTouched = true;
            return "";
          }
          lineTouched = true;
          return formatReplacement(alt, classified.source);
        });
        next = next.replace(HTML_IMG_TAG_RE, (full, d1?: string, d2?: string, d3?: string) => {
          const rawSrc = (d1 ?? d2 ?? d3 ?? "").trim();
          const altMatch = HTML_ALT_ATTR_RE.exec(full);
          const alt = (altMatch?.[1] ?? altMatch?.[2] ?? "").trim();
          const classified = classifyImageSource(rawSrc, options.baseDir);
          if (!classified) {
            if (!options.stripUnresolved) return full;
            lineTouched = true;
            return "";
          }
          lineTouched = true;
          return formatReplacement(alt, classified.source);
        });
        return next;
      })
      .join("");

    if (lineTouched && !rebuilt.trim()) {
      continue;
    }
    outputLines.push(rebuilt);
  }

  return {
    text: outputLines.join("\n").replace(/\n{3,}/g, "\n\n"),
    images: acceptedImages,
  };
}

/**
 * Compute the exact unsent tail for Yach's append-only stream card
 * (`/openapi/v2/msg_content/push`) when `streamFinish` receives the final turn
 * answer. Handles single-block turns, multi-tool-call turns (where earlier
 * narration + `\n\n` + final block were already pushed), leading whitespace
 * differences, and full divergence cleanly without duplicating prose.
 */
export function computeYachStreamTail(pushedText: string, finalText: string): string {
  if (!finalText) return "";
  if (!pushedText) return finalText;

  const normalize = (value: string) => value.replace(/\r\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  const normPushed = normalize(pushedText);
  const normFinal = normalize(finalText);
  if (!normFinal) return "";
  if (!normPushed) return finalText;

  if (finalText === pushedText || pushedText.endsWith(finalText) || normFinal === normPushed || normPushed.endsWith(normFinal)) {
    return "";
  }
  if (finalText.startsWith(pushedText)) {
    return finalText.slice(pushedText.length);
  }
  if (normFinal.startsWith(normPushed)) {
    return normFinal.slice(normPushed.length);
  }

  const trimmedPushed = pushedText.trimStart();
  if (trimmedPushed && finalText.startsWith(trimmedPushed)) {
    return finalText.slice(trimmedPushed.length);
  }

  // Multi-block turn (tool calls between assistant messages): check suffixes across
  // paragraph boundaries (not only the single last paragraph, since finalText itself
  // may contain multiple paragraphs).
  const blocks = normPushed.split("\n\n");
  for (let i = 1; i < blocks.length; i += 1) {
    const suffix = blocks.slice(i).join("\n\n");
    if (!suffix) continue;
    if (normFinal === suffix) return "";
    if (normFinal.startsWith(suffix)) {
      return normFinal.slice(suffix.length);
    }
  }

  // Fallback when final answer was rewritten or diverged from streamed chunks.
  return `\n\n---\n\n${finalText}`;
}
