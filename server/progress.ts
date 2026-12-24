import type { ChannelAdapter, AdapterContext } from "./channels/types.ts";
import type { SendResult } from "../shared/model.ts";
import { splitChunks } from "./format/chunks.ts";

const PLACEHOLDER = "⏳ 正在处理…";
const TYPING_FIRST_STATUS_MS = 8_000;
const TYPING_NEXT_STATUS_MS = 15_000;
const TYPING_MAX_STATUS_MESSAGES = 3;
const STREAM_STATUS_MIN_INTERVAL_MS = 6_000;
const STREAM_INITIAL_STATUS_MS = 4_000;

export interface ProgressSinkOptions {
  /** Override silence threshold (ms) before emitting a status notice on typing channels (for tests). */
  typingStatusDelayMs?: number;
  /** Override minimum interval (ms) between consecutive status notices (for tests). */
  statusThrottleMs?: number;
  /** Clock provider for deterministic testing. */
  now?: () => number;
}

/** Per-conversation progress lifecycle driven by the bridge. The backend
 * follows the channel capability: edit in place, native stream, progressive
 * multi-message (for typing-only channels like WeChat/QQ), or nothing. */
export interface ProgressSink {
  readonly messageId: string | null;
  readonly hasStreamedContent: boolean;
  readonly supportsContentStream: boolean;
  /** True on typing-only channels (WeChat/QQ) where intermediate narrative blocks
   * are sent immediately as standalone progressive messages. */
  readonly supportsSegmentStream: boolean;
  /** Latest human-readable tool/thinking activity label for busy-queue acks. */
  readonly lastActivity: string | null;
  start(): Promise<void>;
  refresh(elapsedSeconds: number, activity?: string): Promise<void>;
  /** Forward live assistant text (`delta` for append-only streams, `accumulated`
   * for overwrite cards/messages). Never throws into the turn runner. */
  pushContent(delta: string, accumulated: string): Promise<void>;
  /** Send an intermediate completed assistant block immediately on non-stream
   * channels (e.g. WeChat) so users see progress before/between tool calls. */
  pushSegment(text: string): Promise<void>;
  /** Surface lightweight tool/thinking progress (throttled per channel mode). */
  pushStatus(label: string, elapsedSeconds?: number): Promise<void>;
  /** True when the final answer text was already emitted verbatim as the last
   * standalone progressive segment on a typing-only channel. */
  wasFinalAlreadySent(answer: string): boolean;
  /** Pause/resume periodic status notices while waiting on HITL or clarification questions. */
  pause(): void;
  resume(): void;
  /** In-place completion for edit/stream channels; null means the bridge must
   * deliver every chunk itself. */
  finish(answer: string): Promise<SendResult | null>;
  abandon(): Promise<void>;
}

export function createProgressSink(
  adapter: ChannelAdapter,
  chatId: string,
  threadId: string | undefined,
  log: AdapterContext["log"],
  options: ProgressSinkOptions = {},
): ProgressSink {
  const mode = adapter.capabilities.progress;
  const maxChunkChars = adapter.capabilities.maxChunkChars;
  const now = options.now ?? (() => Date.now());
  const firstStatusDelayMs = options.typingStatusDelayMs ?? TYPING_FIRST_STATUS_MS;
  const nextStatusThrottleMs = options.statusThrottleMs ?? TYPING_NEXT_STATUS_MS;
  const streamStatusThrottleMs = options.statusThrottleMs ?? STREAM_STATUS_MIN_INTERVAL_MS;

  let messageId: string | null = null;
  let streamId: string | null = null;
  let streamedAny = false;
  let startedAt = now();
  let lastOutboundAt = startedAt;
  let lastStatusSentAt = 0;
  let lastStatusLabel: string | null = null;
  let statusSentCount = 0;
  let currentActivity: string | null = null;
  let paused = false;
  let abandoned = false;
  const emittedSegments: string[] = [];

  async function editInPlace(text: string): Promise<void> {
    if (!messageId || abandoned) return;
    await adapter.editMessage!(messageId, chatId, text).catch((error) => {
      log("warn", `进度消息更新失败：${(error as Error).message}`);
    });
  }

  function formatStatusText(label: string, elapsedSeconds?: number): string {
    const clean = label.trim();
    if (!clean) return "";
    const withElapsed =
      elapsedSeconds !== undefined && elapsedSeconds >= 8 && !clean.includes("已用")
        ? `${clean}（已用 ${elapsedSeconds}s）`
        : clean;
    if (/^[🔍💭⏳⚙️📄🔧]/.test(withElapsed)) return withElapsed;
    return `🔍 ${withElapsed}…`;
  }

  return {
    get messageId() {
      return messageId;
    },
    get hasStreamedContent() {
      return streamedAny;
    },
    get supportsContentStream() {
      return (mode === "stream" && Boolean(adapter.streamContent)) || (mode === "edit" && Boolean(adapter.editMessage));
    },
    get supportsSegmentStream() {
      return mode === "typing";
    },
    get lastActivity() {
      return currentActivity;
    },
    pause() {
      paused = true;
    },
    resume() {
      paused = false;
      lastOutboundAt = now();
    },
    async start() {
      startedAt = now();
      lastOutboundAt = startedAt;
      if (mode === "none" || abandoned) return;
      if (mode === "typing") {
        await adapter.sendTyping?.(chatId).catch(() => {});
        return;
      }
      if (mode === "edit") {
        const sent = await adapter.sendText({ chatId, threadId, text: PLACEHOLDER }).catch((error) => {
          log("warn", `进度占位消息发送失败，已降级静默处理：${(error as Error).message}`);
          return null;
        });
        messageId = sent?.messageId ?? null;
        return;
      }
      if (adapter.streamStart) {
        const stream = await adapter.streamStart(chatId, threadId).catch((error) => {
          log("warn", `流式进度卡片初始化失败，已降级完成时发送：${(error as Error).message}`);
          return null;
        });
        streamId = stream?.streamId ?? null;
      }
    },
    async refresh(elapsedSeconds, activity) {
      if (abandoned || paused) return;
      const effectiveActivity = activity ?? currentActivity ?? undefined;
      if (mode === "typing") {
        await adapter.sendTyping?.(chatId).catch(() => {});
        const silentMs = now() - lastOutboundAt;
        const threshold = statusSentCount === 0 ? firstStatusDelayMs : nextStatusThrottleMs;
        if (silentMs >= Math.max(0, threshold - 250) && statusSentCount < TYPING_MAX_STATUS_MESSAGES) {
          const label = effectiveActivity || `💭 仍在深度思考中（已用 ${elapsedSeconds}s）…`;
          await this.pushStatus(label, elapsedSeconds);
        }
        return;
      }
      const line = effectiveActivity ? `⏳ ${elapsedSeconds}s · ${effectiveActivity}` : `⏳ ${elapsedSeconds}s`;
      if (mode === "edit") {
        if (streamedAny) return;
        return editInPlace(line);
      }
      if (streamId) {
        if (adapter.streamStatus && !streamedAny && statusSentCount === 0 && elapsedSeconds >= 8) {
          const label = effectiveActivity || `💭 正在思考处理中（已用 ${elapsedSeconds}s）…`;
          await this.pushStatus(label, elapsedSeconds);
        }
        if (adapter.streamAppend) {
          // Once live text has been streamed, do not overwrite overwrite-mode cards
          // with elapsed timers; append-only channels only rotate idle cards.
          if (streamedAny && !adapter.capabilities.streamFullMessage) return;
          await adapter.streamAppend(streamId, line).catch(() => {});
        }
      }
    },
    async pushContent(delta, accumulated) {
      if (!delta || abandoned) return;
      lastOutboundAt = now();
      if (mode === "stream" && streamId && adapter.streamContent) {
        streamedAny = true;
        await adapter.streamContent(streamId, delta, accumulated).catch((error) => {
          log("warn", `流式内容推送失败：${(error as Error).message}`);
        });
        return;
      }
      if (mode === "edit" && messageId) {
        streamedAny = true;
        const preview = accumulated.length > maxChunkChars ? `${accumulated.slice(0, maxChunkChars - 1)}…` : accumulated;
        await editInPlace(preview);
      }
    },
    async pushSegment(text) {
      const trimmed = text.trim();
      if (!trimmed || mode !== "typing" || abandoned) return;
      // Avoid sending exact duplicate consecutive segments
      if (emittedSegments.at(-1) === trimmed) return;
      try {
        const chunks = splitChunks(trimmed, maxChunkChars);
        for (const chunk of chunks) {
          const sent = await adapter.sendText({ chatId, threadId, text: chunk });
          if (sent.messageId) adapter.rememberOwnMessage?.(sent.messageId);
        }
        emittedSegments.push(trimmed);
        lastOutboundAt = now();
        await adapter.sendTyping?.(chatId).catch(() => {});
      } catch (error) {
        log("warn", `分段渐进回复发送失败：${(error as Error).message}`);
      }
    },
    async pushStatus(label, elapsedSeconds) {
      const trimmed = label.trim();
      if (!trimmed || abandoned || paused) return;
      currentActivity = trimmed;
      const t = now();

      if (mode === "edit") {
        if (streamedAny) return;
        const sec = elapsedSeconds ?? Math.max(1, Math.round((t - startedAt) / 1000));
        await editInPlace(`⏳ ${sec}s · ${trimmed}`);
        lastStatusSentAt = t;
        lastStatusLabel = trimmed;
        return;
      }

      if (mode === "stream" && streamId) {
        if (adapter.streamStatus) {
          const sinceStart = t - startedAt;
          const sinceLastStatus = lastStatusSentAt > 0 ? t - lastStatusSentAt : Infinity;
          const sinceLastOutbound = t - lastOutboundAt;
          // Push status to Yach stream card when:
          // - Never pushed yet and silent >= 4s (or explicit refresh >= 8s), OR
          // - Distinct tool activity and >= throttle interval since last status & outbound
          const allowFirst = statusSentCount === 0 && (sinceStart >= STREAM_INITIAL_STATUS_MS || (elapsedSeconds ?? 0) >= 8 || !trimmed.includes("思考"));
          const allowNext = statusSentCount > 0 && trimmed !== lastStatusLabel && sinceLastStatus >= streamStatusThrottleMs && sinceLastOutbound >= 2_000;
          if (!allowFirst && !allowNext) return;
          const formatted = formatStatusText(trimmed, elapsedSeconds);
          await adapter.streamStatus(streamId, formatted).catch(() => {});
          lastStatusSentAt = t;
          lastOutboundAt = t;
          lastStatusLabel = trimmed;
          statusSentCount += 1;
          return;
        }
        if (!streamedAny && adapter.streamAppend && trimmed !== lastStatusLabel) {
          const sec = elapsedSeconds ?? Math.max(1, Math.round((t - startedAt) / 1000));
          await adapter.streamAppend(streamId, `⏳ ${sec}s · ${trimmed}`).catch(() => {});
          lastStatusSentAt = t;
          lastStatusLabel = trimmed;
        }
        return;
      }

      if (mode === "typing") {
        await adapter.sendTyping?.(chatId).catch(() => {});
        if (statusSentCount >= TYPING_MAX_STATUS_MESSAGES) return;
        const sinceOutbound = t - lastOutboundAt;
        const threshold = statusSentCount === 0 ? firstStatusDelayMs : nextStatusThrottleMs;
        if (sinceOutbound < Math.max(0, threshold - 250)) return;
        if (trimmed === lastStatusLabel && t - lastStatusSentAt < nextStatusThrottleMs) return;
        const formatted = formatStatusText(trimmed, elapsedSeconds);
        try {
          const sent = await adapter.sendText({ chatId, threadId, text: formatted });
          if (sent.messageId) adapter.rememberOwnMessage?.(sent.messageId);
          lastStatusSentAt = t;
          lastOutboundAt = t;
          lastStatusLabel = trimmed;
          statusSentCount += 1;
        } catch (error) {
          log("warn", `进度提示发送失败：${(error as Error).message}`);
        }
      }
    },
    wasFinalAlreadySent(answer) {
      if (mode !== "typing") return false;
      const trimmed = answer.trim();
      if (!trimmed) return false;
      return emittedSegments.at(-1) === trimmed;
    },
    async finish(answer): Promise<SendResult | null> {
      if (mode === "edit" && messageId) {
        await editInPlace(answer);
        return { messageId };
      }
      if (mode === "stream" && streamId && adapter.streamFinish) {
        const result = await adapter.streamFinish(streamId, answer);
        return { messageId: result.messageId };
      }
      return null;
    },
    async abandon() {
      if (abandoned) return;
      abandoned = true;
      if (mode === "edit" && messageId) {
        const targetId = messageId;
        messageId = null;
        await adapter.editMessage!(targetId, chatId, "任务未完成，请在 Paseo 中查看详情。").catch((error) => {
          log("warn", `进度消息更新失败：${(error as Error).message}`);
        });
      }
      if (mode === "stream" && streamId && adapter.streamAbort) {
        const sid = streamId;
        streamId = null;
        await adapter.streamAbort(sid).catch(() => {});
      }
    },
  };
}
