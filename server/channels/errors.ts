/**
 * 渠道统一送达错误分类器与幂等目标地址归一化模块。
 *
 * 为各 IM 渠道（Yach / Weixin / QQ / Feishu / Internal）提供统一的：
 *  - 错误语义分层（AUTH_REFRESHABLE / FORMAT_UNSUPPORTED / TRANSIENT / AMBIGUOUS / PERMANENT）
 *  - 幂等 `chatId` 目标地址归一化（严格满足 f(f(x)) === f(x)）
 *  - 群聊目标识别
 */
import type { BotChannelId } from "../../shared/model.ts";

export type DeliveryErrorClass =
  | "AUTH_REFRESHABLE"
  | "FORMAT_UNSUPPORTED"
  | "TRANSIENT"
  | "AMBIGUOUS"
  | "PERMANENT";

export interface ClassifiedDeliveryError {
  errorClass: DeliveryErrorClass;
  code: string | null;
  message: string;
  retryAfterMs?: number;
  playbookHint: string;
}

interface ExtractedErrorInfo {
  message: string;
  combined: string;
  code: string | null;
  rawCode: string | null;
  providerCode: string | null;
  httpStatus: number | null;
  retryAfterMs?: number;
  name: string;
  causeCode: string | null;
}

const BARE_TARGET_PREFIXES = new Set([
  "user",
  "group",
  "c2c",
  "dm",
  "guild",
  "channel",
  "user:",
  "group:",
  "c2c:",
  "dm:",
  "guild:",
  "channel:",
]);

const SYNTHETIC_TARGET_PREFIX_RE = /^(?:playground|schedule|heartbeat|webhook|a2a|consolidate|owner):/i;

const EXPLICIT_CONNECT_ERROR_RE =
  /\b(?:ECONNREFUSED|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|UND_ERR_CONNECT_TIMEOUT)\b|connect\s+ETIMEDOUT/i;

const GENERIC_NETWORK_ERROR_RE =
  /\b(?:ECONNRESET|ETIMEDOUT|EAI_AGAIN|ECONNREFUSED|ENOTFOUND|EHOSTUNREACH|ENETUNREACH|EPIPE|UND_ERR_CONNECT_TIMEOUT|UND_ERR_SOCKET)\b|fetch failed|network[-_\s]?error|socket hang up/i;

const TIMEOUT_OR_AMBIGUOUS_RE =
  /\b(?:timeout|timed?\s*out|aborted|AbortError|TimeoutError|uncertain|UND_ERR_HEADERS_TIMEOUT|UND_ERR_BODY_TIMEOUT)\b|请求超时|已超时|结果不确定/i;

const RATE_LIMIT_RE = /\b(?:429|rate[\s_-]?limit|too many requests|throttl(?:ed|ing)?)\b|频控|频率限制|限流|请求过于频繁/i;

const YACH_TOKEN_EXPIRED_RE =
  /(?:access_token|token)[^。;\n]{0,40}(?:expired|invalid|失效|无效|过期)|(?:expired|invalid|失效|无效|过期)[^。;\n]{0,40}(?:access_token|token)/i;

const YACH_FORMAT_UNSUPPORTED_RE =
  /\b(?:markdown|sscard|action_card|link|msgtype|message[\s_-]?type|format)\s*(?:unsupported|denied|invalid|error|not\s*supported|rejected)\b|格式错误|参数错误|不支持(?:该)?(?:消息|卡片|格式)|卡片(?:格式|内容)?(?:不支持|无效)/i;

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function readHeader(headers: unknown, key: string): string | null {
  if (!headers) return null;
  if (typeof (headers as { get?: unknown }).get === "function") {
    const val = (headers as { get(name: string): string | null }).get(key);
    return typeof val === "string" && val.trim() ? val.trim() : null;
  }
  const rec = asRecord(headers);
  if (!rec) return null;
  const lower = key.toLowerCase();
  for (const [k, v] of Object.entries(rec)) {
    if (k.toLowerCase() === lower && v !== undefined && v !== null) {
      const str = Array.isArray(v) ? String(v[0] ?? "") : String(v);
      if (str.trim()) return str.trim();
    }
  }
  return null;
}

function parseRetryAfterHeader(raw: string | null): number | undefined {
  if (!raw) return undefined;
  const numeric = Number(raw);
  if (Number.isFinite(numeric) && numeric > 0) {
    return Math.round(numeric * 1000);
  }
  const dateMs = Date.parse(raw);
  if (Number.isFinite(dateMs)) {
    const delta = dateMs - Date.now();
    if (delta > 0) return Math.round(delta);
  }
  return undefined;
}

function extractRetryAfterMs(obj: Record<string, unknown> | null, message: string): number | undefined {
  if (obj) {
    if (typeof obj.retryAfterMs === "number" && Number.isFinite(obj.retryAfterMs) && obj.retryAfterMs > 0) {
      return Math.round(obj.retryAfterMs);
    }
    if (typeof obj.retryAfter === "number" && Number.isFinite(obj.retryAfter) && obj.retryAfter > 0) {
      return obj.retryAfter <= 3_600 ? Math.round(obj.retryAfter * 1000) : Math.round(obj.retryAfter);
    }
    if (typeof obj.retryAfter === "string") {
      const parsed = parseRetryAfterHeader(obj.retryAfter.trim());
      if (parsed !== undefined) return parsed;
    }
    const response = asRecord(obj.response);
    const headerVal = readHeader(obj.headers, "retry-after") ?? readHeader(response?.headers, "retry-after");
    const parsedHeader = parseRetryAfterHeader(headerVal);
    if (parsedHeader !== undefined) return parsedHeader;
  }

  const msgMatch = /retry[-_\s]?after\s*[=:]?\s*(\d+(?:\.\d+)?)\s*(ms|s|sec|seconds|秒)?/i.exec(message);
  if (msgMatch?.[1]) {
    const val = Number(msgMatch[1]);
    if (Number.isFinite(val) && val > 0) {
      const unit = (msgMatch[2] ?? "s").toLowerCase();
      return unit === "ms" ? Math.round(val) : Math.round(val * 1000);
    }
  }
  const cnMatch = /(\d+(?:\.\d+)?)\s*秒后重试/.exec(message);
  if (cnMatch?.[1]) {
    const val = Number(cnMatch[1]);
    if (Number.isFinite(val) && val > 0) return Math.round(val * 1000);
  }
  return undefined;
}

function parseHttpStatus(obj: Record<string, unknown> | null, message: string): number | null {
  if (obj) {
    const response = asRecord(obj.response);
    for (const candidate of [obj.httpStatus, obj.status, obj.statusCode, response?.status]) {
      if (typeof candidate === "number" && Number.isInteger(candidate) && candidate >= 100 && candidate <= 599) {
        return candidate;
      }
    }
  }
  const match = /\b(?:HTTP|status)\s*[=:]?\s*([1-5]\d{2})\b/i.exec(message);
  if (match?.[1]) {
    const parsed = Number.parseInt(match[1], 10);
    if (parsed >= 100 && parsed <= 599) return parsed;
  }
  return null;
}

function extractErrorInfo(error: unknown): ExtractedErrorInfo {
  const obj = asRecord(error);
  const message =
    error instanceof Error
      ? error.message
      : typeof obj?.message === "string"
        ? obj.message
        : String(error ?? "");
  const name = error instanceof Error ? error.name : typeof obj?.name === "string" ? obj.name : "";
  const cause = asRecord(obj?.cause);
  const causeMessage = typeof cause?.message === "string" ? cause.message : "";
  const causeCode =
    cause?.code !== undefined && cause?.code !== null && String(cause.code).trim()
      ? String(cause.code).trim()
      : null;
  const providerCode =
    obj?.providerCode !== undefined && obj?.providerCode !== null && String(obj.providerCode).trim()
      ? String(obj.providerCode).trim()
      : null;

  const response = asRecord(obj?.response);
  const responseData = asRecord(response?.data);
  let rawCode: string | null = null;
  for (const candidate of [obj?.code, obj?.errcode, responseData?.code, responseData?.errcode]) {
    if (candidate !== undefined && candidate !== null && String(candidate).trim() !== "") {
      rawCode = String(candidate).trim();
      break;
    }
  }
  if (!rawCode) {
    const codeMatch = /\b(?:code|errcode|ret)\s*[=:]\s*(-?\d+)\b/i.exec(message);
    if (codeMatch?.[1]) rawCode = codeMatch[1];
  }

  const httpStatus = parseHttpStatus(obj, message);
  const retryAfterMs = extractRetryAfterMs(obj, `${message} ${causeMessage}`);
  const code =
    (rawCode && rawCode !== "http-error" ? rawCode : null) ??
    providerCode ??
    (httpStatus !== null ? String(httpStatus) : null) ??
    rawCode ??
    causeCode ??
    null;

  const combined = [name, message, causeMessage, rawCode ?? "", providerCode ?? "", causeCode ?? ""]
    .filter(Boolean)
    .join(" | ");

  return {
    message: message || "未知发送错误",
    combined,
    code,
    rawCode,
    providerCode,
    httpStatus,
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    name,
    causeCode,
  };
}

function buildResult(
  info: ExtractedErrorInfo,
  errorClass: DeliveryErrorClass,
  playbookHint: string,
  codeOverride?: string | null,
): ClassifiedDeliveryError {
  return {
    errorClass,
    code: codeOverride !== undefined ? codeOverride : info.code,
    message: info.message,
    ...(info.retryAfterMs !== undefined ? { retryAfterMs: info.retryAfterMs } : {}),
    playbookHint,
  };
}

function hasCode(info: ExtractedErrorInfo, ...targets: string[]): boolean {
  for (const target of targets) {
    if (info.rawCode === target || info.providerCode === target || info.code === target) {
      return true;
    }
  }
  return false;
}

function isHttp4xxPermanent(status: number | null): boolean {
  return status === 400 || status === 401 || status === 403 || status === 404;
}

function isHttp5xx(status: number | null): boolean {
  return status !== null && status >= 500 && status <= 599;
}

function classifyYach(info: ExtractedErrorInfo): ClassifiedDeliveryError | null {
  if (hasCode(info, "50001", "50002")) {
    return buildResult(
      info,
      "PERMANENT",
      "目标用户或群聊不存在，或机器人不在目标群内，请核对目标群/用户 ID 并确认机器人已加入群聊。",
    );
  }
  if (hasCode(info, "10003")) {
    return buildResult(
      info,
      "FORMAT_UNSUPPORTED",
      "知音楼拒绝了当前卡片或参数格式（code=10003），将自动降级卡片样式或文本格式重试。",
    );
  }
  if (hasCode(info, "20007")) {
    return buildResult(
      info,
      "FORMAT_UNSUPPORTED",
      "知音楼原生图片消息拒收外链图片（code=20007），将降级封面卡片或通过 COS 上传后发送。",
    );
  }
  if (hasCode(info, "170012", "170013")) {
    return buildResult(
      info,
      "PERMANENT",
      "知音楼应用缺少对应接口权限（170012/170013），请在知音楼开放平台开通相应接口权限。",
    );
  }
  if (hasCode(info, "40001", "40014", "42001") || YACH_TOKEN_EXPIRED_RE.test(info.combined)) {
    return buildResult(
      info,
      "AUTH_REFRESHABLE",
      "知音楼 access_token 已过期或失效，将自动强制刷新凭据并重试一次；若持续失败请核对 App Key/Secret。",
    );
  }
  // 明确格式/卡片类型拒收（排除 HTTP 401/403/404 鉴权或路由错误）
  if (
    info.httpStatus !== 401 &&
    info.httpStatus !== 403 &&
    info.httpStatus !== 404 &&
    YACH_FORMAT_UNSUPPORTED_RE.test(info.combined)
  ) {
    return buildResult(
      info,
      "FORMAT_UNSUPPORTED",
      "知音楼拒收当前消息格式，将自动降级为更通用的消息类型重试。",
    );
  }
  if (info.httpStatus === 429 || hasCode(info, "429") || RATE_LIMIT_RE.test(info.combined)) {
    return buildResult(
      info,
      "TRANSIENT",
      "知音楼接口触发频控限流（429），请等待退避窗口后重试。",
      info.code ?? "429",
    );
  }
  if (
    isHttp5xx(info.httpStatus) ||
    (info.rawCode !== null && /^5\d{2}$/.test(info.rawCode)) ||
    info.combined.includes("无法连接知音楼") ||
    GENERIC_NETWORK_ERROR_RE.test(info.combined)
  ) {
    return buildResult(
      info,
      "TRANSIENT",
      "知音楼服务端或网络连接暂时不可用，请稍后重试。",
    );
  }
  if (isHttp4xxPermanent(info.httpStatus)) {
    return buildResult(
      info,
      "PERMANENT",
      "知音楼接口返回 4xx 客户端错误，请检查请求参数、目标地址及应用配置。",
    );
  }
  return null;
}

function classifyWeixin(info: ExtractedErrorInfo): ClassifiedDeliveryError | null {
  if (
    hasCode(info, "stale-token", "-14") ||
    /stale-token|\b-14\b|重新扫码|凭据已失效/i.test(info.combined)
  ) {
    return buildResult(
      info,
      "PERMANENT",
      "微信登录凭据已失效（-14），请在机器人设置中重新扫码配对。",
    );
  }
  if (
    hasCode(info, "window-expired", "send-rejected") ||
    /window-expired|context_token[^。;\n]{0,20}(?:过期|失效|expired)|微信服务拒绝了回复消息|send-rejected/i.test(
      info.combined,
    )
  ) {
    return buildResult(
      info,
      "PERMANENT",
      "微信主动回复窗口已过（约 24 小时），请先向微信机器人发送任意消息刷新窗口后再重发。",
    );
  }
  // 明确连接未发出错误为 TRANSIENT；已发出后读超时/中断/响应无法解析为 AMBIGUOUS
  if (EXPLICIT_CONNECT_ERROR_RE.test(info.combined)) {
    return buildResult(
      info,
      "TRANSIENT",
      "无法建立到微信服务的网络连接，请检查网络连通性后重试。",
    );
  }
  if (
    hasCode(info, "timeout", "invalid-response") ||
    TIMEOUT_OR_AMBIGUOUS_RE.test(info.combined)
  ) {
    return buildResult(
      info,
      "AMBIGUOUS",
      "微信消息发送超时或结果不确定，对方可能已经收到；请先核实聊天记录再决定是否补发。",
    );
  }
  if (info.httpStatus === 429 || RATE_LIMIT_RE.test(info.combined)) {
    return buildResult(
      info,
      "TRANSIENT",
      "微信服务触发频率限制，请稍后重试。",
      info.code ?? "429",
    );
  }
  if (isHttp5xx(info.httpStatus) || hasCode(info, "network-error") || GENERIC_NETWORK_ERROR_RE.test(info.combined)) {
    return buildResult(
      info,
      "TRANSIENT",
      "微信服务暂时不可用或网络波动，请稍后重试。",
    );
  }
  if (isHttp4xxPermanent(info.httpStatus)) {
    return buildResult(
      info,
      "PERMANENT",
      "微信服务拒绝了当前请求（HTTP 4xx），请检查登录状态与目标会话。",
    );
  }
  return null;
}

function classifyQq(info: ExtractedErrorInfo): ClassifiedDeliveryError | null {
  if (
    info.httpStatus === 429 ||
    hasCode(info, "429", "50002") ||
    RATE_LIMIT_RE.test(info.combined) ||
    isHttp5xx(info.httpStatus) ||
    GENERIC_NETWORK_ERROR_RE.test(info.combined)
  ) {
    return buildResult(
      info,
      "TRANSIENT",
      "QQ 开放平台限流或临时服务波动，请稍后退避重试。",
    );
  }
  if (
    /msg_id[^。;\n]{0,20}(?:过期|失效|expired)|被动回复超次|被动消息(?:已过期|超限|超次)|关闭主动消息|不允许主动消息/i.test(
      info.combined,
    ) ||
    isHttp4xxPermanent(info.httpStatus)
  ) {
    return buildResult(
      info,
      "PERMANENT",
      "QQ 被动回复 msg_id 已过期/超次，或目标未开启主动消息权限，请由用户在 QQ 中再次触发会话。",
    );
  }
  return null;
}

function classifyFeishu(info: ExtractedErrorInfo): ClassifiedDeliveryError | null {
  if (hasCode(info, "230099") || /\b230099\b/.test(info.combined)) {
    return buildResult(
      info,
      "FORMAT_UNSUPPORTED",
      "飞书消息内容超过长度上限（230099），请分片或精简内容后重试。",
      "230099",
    );
  }
  if (
    /receive_id[^。;\n]{0,24}(?:无效|invalid|not\s*found)|invalid\s+receive_id|无权限|no\s+permission|permission\s+denied/i.test(
      info.combined,
    ) ||
    isHttp4xxPermanent(info.httpStatus)
  ) {
    return buildResult(
      info,
      "PERMANENT",
      "飞书目标 receive_id 无效或机器人缺少群聊/接口权限，请检查目标会话 ID 与飞书应用权限。",
    );
  }
  if (
    info.httpStatus === 429 ||
    hasCode(info, "429") ||
    RATE_LIMIT_RE.test(info.combined) ||
    isHttp5xx(info.httpStatus) ||
    GENERIC_NETWORK_ERROR_RE.test(info.combined)
  ) {
    return buildResult(
      info,
      "TRANSIENT",
      "飞书接口限流或网络临时异常，请稍后重试。",
    );
  }
  return null;
}

/** 将各渠道发送/调用异常分类为统一语义级别，便于短路降级、重试调度与排障提示。 */
export function classifyDeliveryError(channel: BotChannelId | string, error: unknown): ClassifiedDeliveryError {
  const info = extractErrorInfo(error);
  const normalizedChannel = String(channel || "").trim().toLowerCase();

  let matched: ClassifiedDeliveryError | null = null;
  if (normalizedChannel === "yach") {
    matched = classifyYach(info);
  } else if (normalizedChannel === "weixin") {
    matched = classifyWeixin(info);
  } else if (normalizedChannel === "qq") {
    matched = classifyQq(info);
  } else if (normalizedChannel === "feishu") {
    matched = classifyFeishu(info);
  }
  if (matched) return matched;

  // 通用兜底规则
  if (
    /channel_not_ready|尚未启动|尚未连接|daemon[^。;\n]{0,16}(?:断连|断开|未连接|disconnected)/i.test(
      info.combined,
    ) ||
    info.httpStatus === 429 ||
    hasCode(info, "429") ||
    RATE_LIMIT_RE.test(info.combined) ||
    isHttp5xx(info.httpStatus) ||
    GENERIC_NETWORK_ERROR_RE.test(info.combined)
  ) {
    return buildResult(
      info,
      "TRANSIENT",
      "通道暂未就绪或网络临时波动，请待连接恢复后重试。",
    );
  }
  if (TIMEOUT_OR_AMBIGUOUS_RE.test(info.combined)) {
    return buildResult(
      info,
      "AMBIGUOUS",
      "请求超时或投递结果不确定，请先确认对端是否已收到后再决定是否补发。",
    );
  }
  return buildResult(
    info,
    "PERMANENT",
    "消息投递遇到不可恢复错误，请检查渠道配置、目标地址与接口权限。",
  );
}

function firstValidSegment(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed || SYNTHETIC_TARGET_PREFIX_RE.test(trimmed)) return null;
  const segment = trimmed.split(":")[0]?.trim() ?? "";
  if (!segment || BARE_TARGET_PREFIXES.has(segment)) return null;
  return segment;
}

/**
 * 幂等归一化各渠道目标地址（严格保证 `f(f(x)) === f(x)`）。
 *
 * - 空串、内部合成会话前缀（`playground:` / `schedule:` / `heartbeat:` / `webhook:` / `a2a:` / `consolidate:`，忽略大小写）、
 *   残缺裸前缀（`user`/`group`/`c2c`/`dm`/`guild`/`channel` 及带冒号空值）返回 `null`。
 * - `yach`：`group:group:<id>[:...]` / `group:<id>` → `group:<id>`；`dm:user:<id>[:...]` / `user:<id>` / `dm:<id>` → `user:<id>`。
 * - `qq`：`group:guild:<id>` / `guild:<id>` → `guild:<id>`；`group:channel:<id>` / `channel:<id>` → `channel:<id>`；
 *   `group:group:<id>[:...]` / `group:<id>` → `group:<id>`；`dm:c2c:<id>[:...]` / `c2c:<id>` → `c2c:<id>`；`dm:<id>` → `<id>`。
 * - `feishu`：循环剥去外层 `dm:` / `group:` 及 `:omt_<threadId>` / `:` 话题后缀，仅保留纯 `receive_id`。
 * - `weixin`：循环剥去外层 `dm:` / `group:` 前缀。
 */
export function normalizeChannelTarget(
  channel: BotChannelId | string,
  raw: string | null | undefined,
): string | null {
  if (raw === null || raw === undefined) return null;
  const trimmed = raw.trim();
  if (!trimmed || SYNTHETIC_TARGET_PREFIX_RE.test(trimmed) || BARE_TARGET_PREFIXES.has(trimmed)) {
    return null;
  }

  const ch = String(channel || "").trim().toLowerCase();

  if (ch === "yach") {
    if (trimmed.startsWith("group:group:")) {
      const id = firstValidSegment(trimmed.slice("group:group:".length));
      return id ? `group:${id}` : null;
    }
    if (trimmed.startsWith("group:")) {
      const id = firstValidSegment(trimmed.slice("group:".length));
      return id ? `group:${id}` : null;
    }
    if (trimmed.startsWith("dm:user:")) {
      const id = firstValidSegment(trimmed.slice("dm:user:".length));
      return id ? `user:${id}` : null;
    }
    if (trimmed.startsWith("user:")) {
      const id = firstValidSegment(trimmed.slice("user:".length));
      return id ? `user:${id}` : null;
    }
    if (trimmed.startsWith("dm:")) {
      const id = firstValidSegment(trimmed.slice("dm:".length));
      return id ? `user:${id}` : null;
    }
    return trimmed;
  }

  if (ch === "qq") {
    if (trimmed.startsWith("group:guild:")) {
      const id = firstValidSegment(trimmed.slice("group:guild:".length));
      return id ? `guild:${id}` : null;
    }
    if (trimmed.startsWith("group:channel:")) {
      const id = firstValidSegment(trimmed.slice("group:channel:".length));
      return id ? `channel:${id}` : null;
    }
    if (trimmed.startsWith("guild:")) {
      const id = firstValidSegment(trimmed.slice("guild:".length));
      return id ? `guild:${id}` : null;
    }
    if (trimmed.startsWith("channel:")) {
      const id = firstValidSegment(trimmed.slice("channel:".length));
      return id ? `channel:${id}` : null;
    }
    if (trimmed.startsWith("group:group:")) {
      const id = firstValidSegment(trimmed.slice("group:group:".length));
      return id ? `group:${id}` : null;
    }
    if (trimmed.startsWith("group:")) {
      const id = firstValidSegment(trimmed.slice("group:".length));
      return id ? `group:${id}` : null;
    }
    if (trimmed.startsWith("dm:c2c:")) {
      const id = firstValidSegment(trimmed.slice("dm:c2c:".length));
      return id ? `c2c:${id}` : null;
    }
    if (trimmed.startsWith("c2c:")) {
      const id = firstValidSegment(trimmed.slice("c2c:".length));
      return id ? `c2c:${id}` : null;
    }
    if (trimmed.startsWith("dm:")) {
      const id = firstValidSegment(trimmed.slice("dm:".length));
      return id;
    }
    return trimmed;
  }

  if (ch === "feishu") {
    let value = trimmed;
    let strippedPrefix = false;
    while (value.startsWith("dm:") || value.startsWith("group:")) {
      strippedPrefix = true;
      value = value.startsWith("dm:") ? value.slice("dm:".length).trim() : value.slice("group:".length).trim();
    }
    if (!value || SYNTHETIC_TARGET_PREFIX_RE.test(value)) {
      return null;
    }
    if (strippedPrefix) {
      value = value.split(":")[0]?.trim() ?? "";
    } else if (value.includes(":omt_")) {
      value = value.slice(0, value.indexOf(":omt_")).trim();
    }
    if (!value || SYNTHETIC_TARGET_PREFIX_RE.test(value) || BARE_TARGET_PREFIXES.has(value)) {
      return null;
    }
    return value;
  }

  if (ch === "weixin") {
    let value = trimmed;
    while (value.startsWith("dm:") || value.startsWith("group:")) {
      value = value.startsWith("dm:") ? value.slice("dm:".length).trim() : value.slice("group:".length).trim();
    }
    if (!value || SYNTHETIC_TARGET_PREFIX_RE.test(value) || BARE_TARGET_PREFIXES.has(value)) {
      return null;
    }
    return value;
  }

  // 其他 / internal
  if (trimmed.startsWith("group:group:")) {
    const id = firstValidSegment(trimmed.slice("group:group:".length));
    return id ? `group:${id}` : null;
  }
  if (trimmed.startsWith("group:")) {
    const id = firstValidSegment(trimmed.slice("group:".length));
    return id ? `group:${id}` : null;
  }
  if (trimmed.startsWith("dm:user:")) {
    const id = firstValidSegment(trimmed.slice("dm:user:".length));
    return id ? `user:${id}` : null;
  }
  if (trimmed.startsWith("dm:c2c:")) {
    const id = firstValidSegment(trimmed.slice("dm:c2c:".length));
    return id ? `c2c:${id}` : null;
  }
  if (trimmed.startsWith("dm:")) {
    const id = firstValidSegment(trimmed.slice("dm:".length));
    return id;
  }
  return trimmed;
}

/** 判断归一化后的目标 `chatId` 是否为群聊目标。 */
export function isGroupTarget(channel: BotChannelId | string, chatId: string): boolean {
  const trimmed = chatId.trim();
  if (!trimmed) return false;
  const ch = String(channel || "").trim().toLowerCase();
  if (ch === "qq") {
    return trimmed.startsWith("group:") || trimmed.startsWith("guild:") || trimmed.startsWith("channel:");
  }
  if (ch === "yach") {
    return trimmed.startsWith("group:");
  }
  if (ch === "feishu") {
    // 飞书单聊与群聊的 chat_id 均可能以 oc_ 开头，仅识别显式 group: 前缀，其余留给上层会话 kind 判定。
    return trimmed.startsWith("group:");
  }
  if (ch === "weixin") {
    return trimmed.startsWith("group:") || trimmed.endsWith("@chatroom");
  }
  return trimmed.startsWith("group:");
}
