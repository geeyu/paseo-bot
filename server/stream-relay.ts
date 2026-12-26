import type { BotDlpConfig } from "../shared/config.ts";
import { redactStreamChunkSync } from "./dlp.ts";
import {
  findPendingImageTokenStart,
  prepareOutboundImages,
  type ExtractedMarkdownImage,
} from "./media/markdown-images.ts";
import type { MediaPublisher } from "./media/publisher-types.ts";
import type { PaseoAgentHandle } from "./paseo-types.ts";
import type { ProgressSink } from "./progress.ts";

const DEFAULT_FLUSH_INTERVAL_MS = 80;
const DEFAULT_FLUSH_MIN_CHARS = 12;
const READY_TIMEOUT_MS = 2_000;

const DLP_BOUNDARY_LOOKBACK_CHARS = 64;
const DLP_FALLBACK_HOLDBACK_CHARS = 48;
const DLP_SENSITIVE_LINE_MAX_HOLDBACK = 512;
const DLP_PEM_MAX_HOLDBACK = 16_384;

const DLP_BOUNDARY_CHAR_RE = /[\s，。！？；：、（）【】《》“”‘’]/;
const DLP_SENSITIVE_LINE_PREFIX_RE =
  /(?<![A-Za-z0-9_])(?:authorization|cookie|app_?secret|client_secret|access_key_secret|raw_token|access_token|refresh_token|api_?key|password|passwd|db_password)\b/i;
const DLP_LONG_TOKEN_START_RE =
  /(?:whk_|sk-(?:proj-|ant-|live-|test-)?|kw_|(?:ghp|gho|ghu|ghs|ghr)_|LTAI|AKIA|eyJ|(?:mysql|postgres|postgresql|mongodb|redis|amqp)(?:\+[a-z]+)?:\/\/|(?:file:\/\/)?\/(?:Users|home)\/)/g;
const DLP_PATH_TERMINATOR_RE = /[\s"'`<>)\]},;]/;
const DLP_TOKEN_TERMINATOR_RE = /[\s"'`<>()\[\]{},;，。！？；：、（）【】《》“”‘’]/;
const DLP_PEM_END_RE = /-----END [A-Z0-9 ]*PRIVATE KEY-----/;

/**
 * Compute the largest prefix length of `text` that is safe to sanitize and flush
 * mid-stream when DLP is enabled, holding back any trailing incomplete secret
 * token, host path (`/home/<user>/...`), header/kv-secret line, or PEM block
 * so patterns split across streaming chunk seams never leak onto append-only cards.
 */
export function computeDlpSafeCutoff(text: string): number {
  if (!text) return 0;
  let cutoff = text.length;

  // 1. Hold back an unclosed PEM private key block (may span multiple lines).
  const pemBegin = text.lastIndexOf("-----BEGIN");
  if (pemBegin >= 0 && text.length - pemBegin <= DLP_PEM_MAX_HOLDBACK) {
    if (!DLP_PEM_END_RE.test(text.slice(pemBegin))) {
      cutoff = Math.min(cutoff, pemBegin);
    }
  }

  // 2. Hold back an incomplete line containing a sensitive header or kv-secret prefix
  //    (e.g. `Authorization: Bearer ...`, `Cookie: ...`, `appSecret=...`) until `\n` or finalize.
  const lastNl = text.lastIndexOf("\n");
  const currentLine = text.slice(lastNl + 1);
  if (currentLine && currentLine.length <= DLP_SENSITIVE_LINE_MAX_HOLDBACK) {
    const match = DLP_SENSITIVE_LINE_PREFIX_RE.exec(currentLine);
    if (match) {
      cutoff = Math.min(cutoff, lastNl + 1 + match.index);
    }
  }

  // 3. Hold back any active long secret token, DSN, or host path in the trailing window
  //    (even when longer than 64 chars) until terminated by a delimiter or finalize.
  const scanStart = Math.max(0, text.length - DLP_SENSITIVE_LINE_MAX_HOLDBACK);
  const tailWindow = text.slice(scanStart);
  DLP_LONG_TOKEN_START_RE.lastIndex = 0;
  let tokMatch: RegExpExecArray | null;
  while ((tokMatch = DLP_LONG_TOKEN_START_RE.exec(tailWindow)) !== null) {
    const absStart = scanStart + tokMatch.index;
    if (absStart >= cutoff) break;
    const afterStart = text.slice(absStart + tokMatch[0].length);
    const isPath = /^(?:file:\/\/)?\/(?:Users|home)\//i.test(tokMatch[0]);
    const termRe = isPath ? DLP_PATH_TERMINATOR_RE : DLP_TOKEN_TERMINATOR_RE;
    if (!termRe.test(afterStart)) {
      cutoff = Math.min(cutoff, absStart);
      break;
    }
  }

  // 4. General trailing boundary window: hold back to the last whitespace / newline /
  //    CJK punctuation boundary within the last 64 chars, or keep a 48-char tail buffer
  //    when no boundary exists, so partial prefixes (`whk_`, `sk-`, `file:///ho`, PII)
  //    never flush prematurely across chunk seams.
  const lookbackStart = Math.max(0, text.length - DLP_BOUNDARY_LOOKBACK_CHARS);
  let boundaryCutoff = Math.max(0, text.length - DLP_FALLBACK_HOLDBACK_CHARS);
  for (let i = text.length - 1; i >= lookbackStart; i -= 1) {
    if (DLP_BOUNDARY_CHAR_RE.test(text[i]!)) {
      boundaryCutoff = i + 1;
      break;
    }
  }
  cutoff = Math.min(cutoff, boundaryCutoff);

  return Math.max(0, cutoff);
}

const PROTOCOL_PLACEHOLDERS = [
  "[system: empty message content sanitised to satisfy protocol]",
  "[system: empty message content sanitized to satisfy protocol]",
] as const;

const PROTOCOL_PLACEHOLDER_LINE_RE =
  /^\s*\[System:\s*Empty message content saniti[sz]ed to satisfy protocol\]\s*$/gim;
const TURN_MARKER_PREFIX_RE = /^\s*§\d+§\s*/;
const PASEO_INTERNAL_ATTACHMENT_IMG_RE =
  /^\s*!\[[^\]]*\]\(file:\/\/[^)\n]*[\\/]\.paseo[\\/]paseo-attachments[\\/][^)\n]+\)\s*$/i;
const PASEO_INTERNAL_ATTACHMENT_LINE_RE =
  /^\s*!\[[^\]]*\]\(file:\/\/[^)\n]*[\\/]\.paseo[\\/]paseo-attachments[\\/][^)\n]+\)\s*$/gim;
const SILENT_CONTROL_TOKENS = ["card_sent", "heartbeat_ok", "no_reply"] as const;
const SILENT_CONTROL_LINE_RE = /^\s*(?:CARD_SENT|HEARTBEAT_OK|NO_REPLY)\s*$/gim;

/** True when Paseo synthesized an `assistant_message` solely to display a tool's
 * internal image attachment (e.g. `read` on a reference image or headless browser
 * `browser_screenshot` stored under `~/.paseo/paseo-attachments/`). These must
 * never be forwarded into IM chats or re-sent as outbound media cards. */
export function isInternalToolImageMessage(messageId?: string | null, text?: string | null): boolean {
  if (typeof messageId === "string" && /^tool-image:/i.test(messageId.trim())) {
    return true;
  }
  if (typeof text === "string" && PASEO_INTERNAL_ATTACHMENT_IMG_RE.test(text.trim())) {
    return true;
  }
  return false;
}

/** True when `text` is solely an internal control sentinel (`CARD_SENT` / `HEARTBEAT_OK`). */
export function isSilentControlToken(text: string): boolean {
  const normalized = text.replace(TURN_MARKER_PREFIX_RE, "").trim().toLowerCase();
  if (!normalized) return false;
  return SILENT_CONTROL_TOKENS.includes(normalized as (typeof SILENT_CONTROL_TOKENS)[number]);
}

function isControlTokenPrefix(text: string): boolean {
  const normalized = text.replace(TURN_MARKER_PREFIX_RE, "").trimStart().toLowerCase();
  if (!normalized) return false;
  return SILENT_CONTROL_TOKENS.some((token) => token.startsWith(normalized) && normalized.length < token.length);
}

/** True when `text` is solely an upstream/OMP protocol empty-content placeholder. */
export function isProtocolPlaceholder(text: string): boolean {
  const normalized = text.replace(TURN_MARKER_PREFIX_RE, "").trim().toLowerCase();
  if (!normalized) return false;
  return PROTOCOL_PLACEHOLDERS.includes(normalized as (typeof PROTOCOL_PLACEHOLDERS)[number]);
}

function isPlaceholderPrefix(text: string): boolean {
  const normalized = text.replace(TURN_MARKER_PREFIX_RE, "").trimStart().toLowerCase();
  if (!normalized) return false;
  return PROTOCOL_PLACEHOLDERS.some((phrase) => phrase.startsWith(normalized) && normalized.length < phrase.length);
}

function isTurnMarkerPrefix(text: string): boolean {
  return /^\s*§\d*$/.test(text);
}

/** Strip upstream protocol placeholders, internal control sentinels, Paseo
 * tool-attachment image lines, and OMP internal turn markers (`§12§ `) from outbound replies. */
export function sanitizeAssistantOutput(text: string): string {
  if (!text) return "";
  return text
    .replace(TURN_MARKER_PREFIX_RE, "")
    .replace(PROTOCOL_PLACEHOLDER_LINE_RE, "")
    .replace(PASEO_INTERNAL_ATTACHMENT_LINE_RE, "")
    .replace(SILENT_CONTROL_LINE_RE, "")
    .replace(TURN_MARKER_PREFIX_RE, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Map internal tool names to concise user-facing Chinese progress descriptions. */
export function describeToolActivity(toolName?: string | null): string {
  const raw = (toolName ?? "").trim();
  if (!raw) return "正在调用工具处理";
  const lower = raw.toLowerCase();
  if (lower.includes("im_memory_search")) return "正在检索历史记忆";
  if (lower.includes("im_memory_")) return "正在整理记忆";
  if (lower.includes("im_schedule_")) return "正在处理定时任务";
  if (lower.includes("im_bot_ask") || lower.includes("im_bots_list")) return "正在协同其他机器人";
  if (lower.includes("im_knowledge_")) return "正在检索知识库";
  if (lower.includes("im_report_")) return "正在生成报告";
  if (lower.includes("im_image_generate")) return "正在生成图片";
  if (lower.includes("im_image_studio")) return "正在打开生图工作台";
  if (lower.includes("im_image_publish")) return "正在上传并托管图片";
  if (lower.includes("im_archive_publish")) return "正在打包文件";
  if (lower.includes("im_card_send")) return "正在发送交互卡片";
  if (lower.includes("paseo_")) return "正在查看 Paseo 状态";
  if (lower === "bash" || lower === "shell" || lower === "exec" || lower.includes("run_command")) {
    return "正在执行命令查询";
  }
  if (lower === "read" || lower === "read_file" || lower === "view_file") return "正在读取文件";
  if (lower === "write" || lower === "edit" || lower === "edit_file" || lower === "write_file") return "正在修改文件";
  if (lower.includes("grep") || lower.includes("glob") || lower.includes("find") || lower.includes("search")) {
    return "正在检索相关内容";
  }
  if (lower.includes("web") || lower.includes("fetch") || lower.includes("browser")) return "正在获取外部信息";
  const short = raw.length > 28 ? `${raw.slice(0, 27)}…` : raw;
  return `正在调用 ${short}`;
}

export type RelayPhase = "waiting_anchor" | "capturing" | "sealed";

export interface TimelineStreamRelayOptions {
  flushIntervalMs?: number;
  flushMinChars?: number;
  dlp?: BotDlpConfig | null;
  /** Optional centralized media publisher (built-in `CallbackServer`) for hosting local images mid-stream. */
  mediaPublisher?: MediaPublisher | null;
  /** Bot Space root for resolving relative image paths during streaming. */
  spacePath?: string | null;
  /** Enforce local image containment within `spacePath` (true for non-admin bots). */
  enforceLocalContainment?: boolean;
  /** Replace inline Markdown/HTML images with clean links (or strip broken tags) during streaming. */
  replaceInlineImages?: boolean;
  /** Anchor `user_message.messageId` (or `clientMessageId`) to enforce 3-state turn isolation:
   * `waiting_anchor -> capturing -> sealed`. Omit for legacy unanchored streaming compatibility. */
  anchorMessageId?: string;
  /** True when resuming an already-dispatched message (`alreadySent === true`); immediately resolves
   * `anchorMessageId` from persisted timeline history so the relay never deadlocks in `waiting_anchor`. */
  alreadyAnchored?: boolean;
  /** Invoked when the relay binds to the target turn's `turnId` upon observing `anchorMessageId`. */
  onTurnBound?: (turnId: string) => void;
  /** Invoked as timeline events/sequence numbers advance during `capturing`. */
  onSeqAdvance?: (seq: number, turnId?: string) => void;
  onError?: (error: unknown) => void;
}

export interface TimelineStreamRelay {
  /** Begin capturing live `assistant_message`, `tool_call`, and `reasoning` events for the current turn. */
  arm(): void;
  /** Inspect persisted timeline tail to bind `anchorMessageId` immediately on recovery/reconnect. */
  syncAnchorFromTimeline(): Promise<boolean>;
  /** Flush any buffered delta, wait for all in-flight pushes, and unsubscribe. */
  finalize(): Promise<void>;
  /** Immediately unsubscribe without pushing further deltas. */
  dispose(): void;
  /** All Markdown/HTML images encountered across intermediate and final streamed blocks (pre-DLP). */
  collectedImages(): ExtractedMarkdownImage[];
  /** Current 3-state relay phase (`waiting_anchor` | `capturing` | `sealed`). */
  phase(): RelayPhase;
  /** Bound turnId once observed from the anchored `user_message` or timeline event. */
  boundTurnId(): string | null;
}

interface TimelineLikeEvent {
  seq?: number;
  seqEnd?: number;
  turnId?: string | null;
  event?: {
    type?: string;
    seq?: number;
    seqEnd?: number;
    turnId?: string | null;
    item?: {
      type?: string;
      text?: string;
      messageId?: string;
      clientMessageId?: string;
      turnId?: string | null;
      name?: string;
      status?: string;
      callId?: string;
    };
  };
}

/**
 * Bridges Paseo's live `agent.timeline.subscribe()` stream to a channel
 * `ProgressSink`.
 *
 * - On `stream` / `edit` channels (Yach, Feishu): streams token deltas in real
 *   time and surfaces lightweight tool/thinking status notices.
 * - On `typing`-only channels (WeChat, QQ): buffers each intermediate assistant
 *   narrative block and sends it immediately as a standalone progressive message
 *   when a `tool_call` or `messageId` boundary arrives, while surfacing throttled
 *   tool/thinking status notices so users never stare at a silent chat.
 */
export async function attachTimelineStreamRelay(
  agent: PaseoAgentHandle,
  sink: ProgressSink,
  signal: AbortSignal,
  options: TimelineStreamRelayOptions = {},
): Promise<TimelineStreamRelay> {
  const noop: TimelineStreamRelay = {
    arm() {},
    async syncAnchorFromTimeline() {
      return false;
    },
    async finalize() {},
    dispose() {},
    collectedImages() {
      return [];
    },
    phase() {
      return "sealed";
    },
    boundTurnId() {
      return null;
    },
  };

  const canStreamContent = sink.supportsContentStream;
  const canStreamSegments = !canStreamContent && sink.supportsSegmentStream;
  if (!canStreamContent && !canStreamSegments) return noop;
  const subscribe = agent.timeline?.subscribe;
  if (typeof subscribe !== "function") return noop;

  const flushIntervalMs = options.flushIntervalMs ?? DEFAULT_FLUSH_INTERVAL_MS;
  const flushMinChars = options.flushMinChars ?? DEFAULT_FLUSH_MIN_CHARS;
  const dlpHoldbackEnabled = options.dlp?.enabled === true;
  const anchorMessageId = options.anchorMessageId?.trim() || undefined;

  let armed = false;
  let disposed = false;
  let relayPhase: RelayPhase = anchorMessageId ? "waiting_anchor" : "capturing";
  let anchoredTurnId: string | null = null;
  let observedSeqCounter = 0;
  let hasFlushedAny = false;
  let sawCumulative = false;
  let currentMessageId: string | undefined;
  let currentSegment = "";
  let rawSegment = "";
  let segmentConfirmed = false;
  let segmentSuppressed = false;
  let accumulated = "";
  let sanitizedAccumulated = "";
  let needsBlockBreak = false;
  let pendingDelta = "";
  let flushTimer: ReturnType<typeof setTimeout> | null = null;
  let pushChain: Promise<void> = Promise.resolve();
  const seenToolCalls = new Set<string>();
  const capturedImages: ExtractedMarkdownImage[] = [];
  const capturedImageKeys = new Set<string>();

  function recordCapturedImages(images: readonly ExtractedMarkdownImage[]): void {
    for (const img of images) {
      if (capturedImageKeys.has(img.source)) continue;
      capturedImageKeys.add(img.source);
      capturedImages.push(img);
    }
  }

  function applySyncDlp(text: string): string {
    const dlpOpts = options.dlp;
    if (dlpOpts?.enabled === false) return text;
    return redactStreamChunkSync(text, dlpOpts).text;
  }

  async function sanitizeChunkWithImages(rawText: string): Promise<string> {
    if (!rawText) return "";
    const shouldInspectImages =
      (rawText.includes("![") || /<img\b/i.test(rawText)) &&
      (Boolean(options.replaceInlineImages) || Boolean(options.mediaPublisher?.active));
    if (!shouldInspectImages) {
      return applySyncDlp(rawText);
    }
    const prepared = await prepareOutboundImages(rawText, {
      baseDir: options.spacePath,
      enforceLocalContainment: options.enforceLocalContainment,
      mediaPublisher: options.mediaPublisher,
      replaceInlineWithLink: true,
      stripUnresolved: Boolean(options.replaceInlineImages),
    });
    recordCapturedImages(prepared.images);
    return applySyncDlp(prepared.text);
  }

  function emitCleanDelta(delta: string): void {
    if (!delta) return;
    if (needsBlockBreak && accumulated && !accumulated.endsWith("\n\n") && !delta.startsWith("\n")) {
      const separator = accumulated.endsWith("\n") ? "\n" : "\n\n";
      accumulated += separator;
      pendingDelta += separator;
    }
    needsBlockBreak = false;
    accumulated += delta;
    pendingDelta += delta;
    if (canStreamContent) {
      scheduleFlush();
    }
  }

  function flushPendingSegment(): void {
    if (segmentConfirmed || segmentSuppressed || !rawSegment) return;
    const cleaned = sanitizeAssistantOutput(rawSegment);
    rawSegment = "";
    if (!cleaned) {
      segmentSuppressed = true;
      return;
    }
    segmentConfirmed = true;
    currentSegment = cleaned;
    emitCleanDelta(cleaned);
  }

  function emitProgressiveSegment(): void {
    if (!canStreamSegments || disposed || signal.aborted) return;
    flushPendingSegment();
    const cleaned = sanitizeAssistantOutput(currentSegment);
    if (!cleaned) return;
    pushChain = pushChain
      .then(async () => {
        if (disposed || signal.aborted) return;
        const safe = await sanitizeChunkWithImages(cleaned);
        if (!safe.trim()) return;
        return sink.pushSegment(safe);
      })
      .catch((error) => {
        options.onError?.(error);
      });
  }

  function resetSegment(markBreak: boolean, emitSegmentIfNeeded = false): void {
    if (canStreamSegments && emitSegmentIfNeeded) {
      emitProgressiveSegment();
    } else {
      flushPendingSegment();
      if (canStreamContent && markBreak && pendingDelta) {
        enqueueFlush(true);
      }
    }
    if (markBreak && accumulated && currentSegment) {
      needsBlockBreak = true;
    }
    currentSegment = "";
    rawSegment = "";
    segmentConfirmed = false;
    segmentSuppressed = false;
    currentMessageId = undefined;
  }

  function enqueueStatus(label: string): void {
    if (!label || disposed || signal.aborted) return;
    pushChain = pushChain
      .then(() => {
        if (disposed || signal.aborted) return;
        return sink.pushStatus(label);
      })
      .catch((error) => {
        options.onError?.(error);
      });
  }

  function enqueueFlush(forceComplete = false): void {
    if (flushTimer !== null) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    if (!canStreamContent || !pendingDelta || disposed || signal.aborted) return;
    let rawDelta = pendingDelta;
    if (!forceComplete) {
      let cutoff = pendingDelta.length;
      if (options.replaceInlineImages || options.mediaPublisher?.active) {
        const holdIdx = findPendingImageTokenStart(pendingDelta);
        if (holdIdx >= 0) {
          cutoff = Math.min(cutoff, holdIdx);
        }
      }
      if (dlpHoldbackEnabled && cutoff > 0) {
        cutoff = Math.min(cutoff, computeDlpSafeCutoff(pendingDelta.slice(0, cutoff)));
      }
      if (cutoff <= 0) {
        return;
      }
      rawDelta = pendingDelta.slice(0, cutoff);
      pendingDelta = pendingDelta.slice(cutoff);
    } else {
      pendingDelta = "";
    }
    if (!rawDelta) return;
    hasFlushedAny = true;
    pushChain = pushChain
      .then(async () => {
        if (disposed || signal.aborted) return;
        const delta = await sanitizeChunkWithImages(rawDelta);
        if (!delta) return;
        sanitizedAccumulated += delta;
        return sink.pushContent(delta, sanitizedAccumulated);
      })
      .catch((error) => {
        options.onError?.(error);
      });
  }

  function scheduleFlush(): void {
    if (!canStreamContent) return;
    if (!hasFlushedAny || pendingDelta.length >= flushMinChars) {
      enqueueFlush();
      return;
    }
    if (flushTimer === null) {
      flushTimer = setTimeout(() => {
        flushTimer = null;
        enqueueFlush();
      }, flushIntervalMs);
    }
  }

  function sealRelay(): void {
    if (relayPhase === "sealed") return;
    relayPhase = "sealed";
    if (canStreamContent) {
      flushPendingSegment();
      enqueueFlush(true);
    } else if (canStreamSegments) {
      emitProgressiveSegment();
    }
  }

  async function syncAnchorFromTimeline(): Promise<boolean> {
    if (!anchorMessageId || disposed || signal.aborted || relayPhase !== "waiting_anchor") {
      return relayPhase === "capturing";
    }
    const refetch = agent.timeline?.refetch;
    if (typeof refetch !== "function") return false;
    try {
      const page = await refetch.call(agent.timeline, { direction: "tail", limit: 20 });
      const entries = (page?.entries ?? []) as Array<{
        seqEnd?: number;
        turnId?: string | null;
        item?: { type?: string; messageId?: string; clientMessageId?: string; turnId?: string | null };
      }>;
      let matchedIndex = -1;
      let matchedTurnId: string | null = null;
      let maxSeq = 0;
      for (let i = 0; i < entries.length; i += 1) {
        const entry = entries[i]!;
        if (typeof entry.seqEnd === "number" && entry.seqEnd > maxSeq) maxSeq = entry.seqEnd;
        const item = entry.item;
        if (item?.type === "user_message" && (item.messageId === anchorMessageId || item.clientMessageId === anchorMessageId)) {
          matchedIndex = i;
          matchedTurnId =
            (typeof entry.turnId === "string" && entry.turnId) ||
            (typeof item.turnId === "string" && item.turnId) ||
            null;
        }
      }
      if (matchedIndex < 0) return false;

      // Check if a newer non-matching user_message already followed our anchor.
      const hasSubsequentUserTurn = entries.slice(matchedIndex + 1).some((entry) => {
        if (entry.item?.type !== "user_message") return false;
        const msgMatch =
          entry.item.messageId === anchorMessageId || entry.item.clientMessageId === anchorMessageId;
        const turnMatch = Boolean(matchedTurnId && (entry.turnId === matchedTurnId || entry.item.turnId === matchedTurnId));
        return !msgMatch && !turnMatch;
      });
      if (hasSubsequentUserTurn) {
        sealRelay();
        return false;
      }

      if (relayPhase === "waiting_anchor") {
        relayPhase = "capturing";
        if (matchedTurnId) {
          anchoredTurnId = matchedTurnId;
          options.onTurnBound?.(matchedTurnId);
        }
        observedSeqCounter = Math.max(observedSeqCounter, maxSeq);
        if (observedSeqCounter > 0) {
          options.onSeqAdvance?.(observedSeqCounter, anchoredTurnId ?? undefined);
        }
      }
      return true;
    } catch {
      return false;
    }
  }

  function handleEvent(raw: TimelineLikeEvent): void {
    if (!armed || disposed || signal.aborted) return;
    if (relayPhase === "sealed") return;
    const topType = (raw as { type?: string } | null)?.type;
    // Recover anchor automatically after websocket reconnect or timeline replacement (top-level or nested event)
    // so waiting_anchor never deadlocks.
    if (
      topType === "subscription_restored" ||
      topType === "replacement" ||
      raw?.event?.type === "subscription_restored" ||
      raw?.event?.type === "replacement"
    ) {
      if (anchorMessageId && relayPhase === "waiting_anchor") {
        void syncAnchorFromTimeline();
      }
      return;
    }
    const event = raw?.event;
    if (!event) return;
    if (event.type !== "timeline") return;
    const item = event.item;
    if (!item || typeof item.type !== "string") return;

    const eventTurnId =
      (typeof item.turnId === "string" && item.turnId) ||
      (typeof event.turnId === "string" && event.turnId) ||
      (typeof raw.turnId === "string" && raw.turnId) ||
      null;
    const eventSeq =
      typeof event.seqEnd === "number"
        ? event.seqEnd
        : typeof event.seq === "number"
          ? event.seq
          : typeof raw.seqEnd === "number"
            ? raw.seqEnd
            : typeof raw.seq === "number"
              ? raw.seq
              : null;

    if (item.type === "user_message") {
      if (anchorMessageId) {
        const msgMatch =
          item.messageId === anchorMessageId || item.clientMessageId === anchorMessageId;
        if (relayPhase === "waiting_anchor") {
          if (msgMatch) {
            relayPhase = "capturing";
            if (eventTurnId) {
              anchoredTurnId = eventTurnId;
              options.onTurnBound?.(eventTurnId);
            }
            observedSeqCounter = eventSeq !== null ? Math.max(observedSeqCounter, eventSeq) : observedSeqCounter + 1;
            options.onSeqAdvance?.(observedSeqCounter, anchoredTurnId ?? undefined);
          }
          return;
        }
        // Currently capturing: any subsequent user_message not belonging to our anchor/turn seals the relay immediately.
        const sameTurn =
          msgMatch || (Boolean(anchoredTurnId) && Boolean(eventTurnId) && eventTurnId === anchoredTurnId);
        if (!sameTurn) {
          sealRelay();
          return;
        }
      }
      // Unanchored or same-turn steered user message resets block tracking for the turn.
      resetSegment(false, false);
      needsBlockBreak = false;
      return;
    }

    if (anchorMessageId) {
      if (relayPhase === "waiting_anchor") {
        // Ignore stale output from previous or concurrent turns before our anchor arrives.
        return;
      }
      if (!anchoredTurnId && eventTurnId) {
        anchoredTurnId = eventTurnId;
        options.onTurnBound?.(eventTurnId);
      } else if (anchoredTurnId && eventTurnId && eventTurnId !== anchoredTurnId) {
        sealRelay();
        return;
      }
    }

    // Live `agent_stream` frames may omit `seq`: fall back to monotonic observed counter so `turn_relay` advances.
    observedSeqCounter = eventSeq !== null ? Math.max(observedSeqCounter, eventSeq) : observedSeqCounter + 1;
    options.onSeqAdvance?.(observedSeqCounter, anchoredTurnId ?? undefined);

    if (item.type === "tool_call") {
      // Intervening tool call completes any preceding narrative segment (flush as standalone msg on typing channels).
      resetSegment(true, true);
      if (!item.status || item.status === "running") {
        const callKey = item.callId || `${item.name ?? "tool"}:${seenToolCalls.size}`;
        if (!item.callId || !seenToolCalls.has(callKey)) {
          seenToolCalls.add(callKey);
          enqueueStatus(describeToolActivity(item.name));
        }
      }
      return;
    }

    if (item.type === "reasoning") {
      resetSegment(true, true);
      enqueueStatus("正在深度思考");
      return;
    }

    if (item.type === "compaction") {
      resetSegment(true, false);
      if (item.status === "loading") {
        enqueueStatus("正在压缩整理上下文");
      }
      return;
    }

    if (item.type !== "assistant_message") {
      resetSegment(true, false);
      return;
    }

    const text = typeof item.text === "string" ? item.text : "";
    if (!text) return;

    const msgId = typeof item.messageId === "string" && item.messageId ? item.messageId : undefined;
    // Ignore Paseo's synthetic tool-result image timeline entries (e.g. `read` or browser QA screenshots).
    if (isInternalToolImageMessage(msgId, text)) return;
    const switchedMessage = Boolean(msgId && currentMessageId && msgId !== currentMessageId);

    if (switchedMessage) {
      resetSegment(true, true);
    }
    if (msgId) currentMessageId = msgId;

    // Guard against upstream protocol placeholders (e.g. "[System: Empty message content sanitised...]"),
    // internal control sentinels ("CARD_SENT", "HEARTBEAT_OK"), and OMP turn markers ("§12§ ").
    if (segmentSuppressed) return;
    if (!segmentConfirmed) {
      if (rawSegment && text.startsWith(rawSegment) && text.length > rawSegment.length) {
        sawCumulative = true;
        rawSegment = text;
      } else if (rawSegment && (sawCumulative || text.length >= 4) && rawSegment.startsWith(text)) {
        return;
      } else {
        rawSegment += text;
      }

      if (isProtocolPlaceholder(rawSegment) || isSilentControlToken(rawSegment)) {
        rawSegment = "";
        segmentSuppressed = true;
        return;
      }
      if (isPlaceholderPrefix(rawSegment) || isControlTokenPrefix(rawSegment) || isTurnMarkerPrefix(rawSegment)) {
        return;
      }

      const cleaned = rawSegment
        .replace(TURN_MARKER_PREFIX_RE, "")
        .replace(PROTOCOL_PLACEHOLDER_LINE_RE, "")
        .replace(SILENT_CONTROL_LINE_RE, "");
      if (!cleaned.trim()) {
        rawSegment = "";
        return;
      }
      segmentConfirmed = true;
      currentSegment = cleaned;
      emitCleanDelta(cleaned);
      return;
    }

    // Confirmed segment: strip any leading turn marker & protocol placeholders for accurate prefix diffing.
    const normalizedText = text
      .replace(TURN_MARKER_PREFIX_RE, "")
      .replace(PROTOCOL_PLACEHOLDER_LINE_RE, "")
      .replace(SILENT_CONTROL_LINE_RE, "");
    let delta = "";
    if (currentSegment && normalizedText.startsWith(currentSegment) && normalizedText.length > currentSegment.length) {
      // Cumulative snapshot update on the same assistant block.
      sawCumulative = true;
      delta = normalizedText.slice(currentSegment.length);
      currentSegment = normalizedText;
    } else if (currentSegment && (sawCumulative ? currentSegment.startsWith(normalizedText) : normalizedText === currentSegment)) {
      // Duplicate or older cumulative snapshot — ignore without dropping valid repeated incremental chunks.
      return;
    } else {
      // Incremental chunk or fresh block.
      delta = normalizedText;
      currentSegment += normalizedText;
    }

    if (!delta || isProtocolPlaceholder(delta) || isSilentControlToken(delta)) return;
    emitCleanDelta(delta);
  }

  let unsubscribe: (() => void) | null = null;
  try {
    const sub = subscribe.call(agent.timeline, (event: unknown) => {
      handleEvent(event as TimelineLikeEvent);
    });
    unsubscribe = () => {
      try {
        sub();
      } catch {
        // ignore unsubscribe cleanup failures
      }
    };
    if (sub && "ready" in sub && sub.ready instanceof Promise) {
      let readyTimer: ReturnType<typeof setTimeout> | null = null;
      try {
        await Promise.race([
          sub.ready.catch(() => undefined),
          new Promise<void>((resolve) => {
            readyTimer = setTimeout(resolve, READY_TIMEOUT_MS);
          }),
        ]);
      } finally {
        if (readyTimer !== null) clearTimeout(readyTimer);
      }
    }
  } catch (error) {
    options.onError?.(error);
    return noop;
  }

  if (options.alreadyAnchored && anchorMessageId) {
    await syncAnchorFromTimeline();
  }

  return {
    arm() {
      armed = true;
    },
    syncAnchorFromTimeline,
    async finalize() {
      if (disposed) return;
      if (unsubscribe) {
        unsubscribe();
        unsubscribe = null;
      }
      if (relayPhase !== "sealed") {
        relayPhase = "sealed";
        if (canStreamContent) {
          flushPendingSegment();
          enqueueFlush(true);
        }
      }
      await pushChain;
      disposed = true;
    },
    dispose() {
      disposed = true;
      relayPhase = "sealed";
      if (flushTimer !== null) {
        clearTimeout(flushTimer);
        flushTimer = null;
      }
      pendingDelta = "";
      if (unsubscribe) {
        unsubscribe();
        unsubscribe = null;
      }
    },
    collectedImages() {
      return [...capturedImages];
    },
    phase() {
      return relayPhase;
    },
    boundTurnId() {
      return anchoredTurnId;
    },
  };
}
