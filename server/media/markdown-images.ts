/**
 * Platform-agnostic Markdown / HTML image extraction, outbound media hosting,
 * streaming token holdback detection, and append-only stream-tail alignment.
 *
 * Shared across all IM channel adapters and `stream-relay` with zero channel or
 * HTTP-server imports (depends only on leaf `publisher-types.ts`).
 */
import { existsSync, realpathSync } from "node:fs";
import { extname, isAbsolute, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { MediaPublisher } from "./publisher-types.ts";

const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp"]);
const DATA_IMAGE_URI_RE = /^data:image\/(png|jpe?g|webp|gif|bmp);base64,([A-Za-z0-9+/=\s]+)$/i;
const HTML_IMG_TAG_RE = /<img\b[^>]*\bsrc\s*=\s*(?:"([^"\n]+)"|'([^'\n]+)'|([^\s>"']+))[^>]*>/gi;
const HTML_ALT_ATTR_RE = /\balt\s*=\s*(?:"([^"]*)"|'([^']*)')/i;

export interface ExtractedMarkdownImage {
  alt: string;
  source: string;
  kind: "remote" | "local" | "data";
  /** Optional public HTTPS URL published to built-in gateway `shared-media/`. */
  hostedUrl?: string;
}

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
  /** Strip unresolvable/redacted `![alt](...)` and `<img ...>` tags too so IM cards never render broken image icons. */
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
  /** Replace inline `![alt](src)` / `<img>` with a clean clickable link `🖼️ [alt](url)` when a public URL is available (prevents broken inline images in IM cards). */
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
 * Compute the exact unsent tail for append-only stream cards when `streamFinish`
 * receives the final turn answer. Handles single-block turns, multi-tool-call
 * turns (where earlier narration + `\n\n` + final block were already pushed),
 * leading whitespace differences, and full divergence cleanly without duplicating prose.
 */
export function computeStreamTail(pushedText: string, finalText: string): string {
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
