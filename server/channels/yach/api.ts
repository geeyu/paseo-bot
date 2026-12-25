/**
 * 知音楼 OAPI HTTP 客户端与 COS 媒体上传封装。
 * Protocol facts ported from @xes/yach 2.0.0 (src/oapi.ts, src/outbound.ts).
 */
import { extname } from "node:path";
import { UserFacingError } from "../../../shared/errors.ts";
import { classifyDeliveryError } from "../errors.ts";
import { loadPackage } from "../runtime-loader.ts";
import { timeoutSignal } from "../middleware.ts";

export const DEFAULT_YACH_BASE_URL = "https://yach-oapi.zhiyinlou.com";
const DEFAULT_TIMEOUT_MS = 15_000;
const TOKEN_REFRESH_LEAD_MS = 3 * 60_000;

export type YachConversationType = "1" | "2"; // 1=单聊, 2=群聊

export interface YachI18nText {
  i18n: { zh_cn: string; en_us: string };
}

export interface YachSscardTextElement {
  type: "plain_text" | "markdown";
  i18n: { zh_cn: string; en_us: string };
  text_color?: string;
  text_align?: "left" | "center" | "right";
  view_max_line?: number;
}

export type YachSscardComponent =
  | {
      id: string;
      type: "header";
      title: YachI18nText;
      text_color?: string;
      icon_url?: string;
      background_color?: string;
      show_bottom_padding?: boolean;
    }
  | {
      id: string;
      type: "text";
      content: YachSscardTextElement;
      background_color?: string;
      show_bottom_padding?: boolean;
    }
  | {
      id: string;
      type: "double_text";
      left_width?: number;
      left_content: YachSscardTextElement;
      right_content: YachSscardTextElement;
      background_color?: string;
      show_bottom_padding?: boolean;
    }
  | { id: string; type: "line"; color?: string }
  | {
      id: string;
      type: "note";
      title: YachI18nText;
      text_color?: string;
      text_alignment?: 0 | 1 | 2;
    }
  | {
      id: string;
      type: "button";
      frame_style?: 0 | 1 | 2;
      mutually_exclusive?: 1 | 2;
      update_msg?: boolean;
      content: Array<{
        id: string;
        disable?: 0 | 1;
        text: YachI18nText;
        action_type: "forward" | "request";
        url: string;
        extra?: string;
        repeat_commit?: 0 | 1;
        text_color?: string;
        border_color?: string;
        background_color?: string;
        click_success?: {
          i18n: { zh_cn: string; en_us: string };
          text_color?: string;
          border_color?: string;
          background_color?: string;
        };
        confirm?: {
          title: YachI18nText;
          content: YachI18nText;
        };
      }>;
    }
  | { id: string; type: "image"; url: string; preview?: 0 | 1; width?: number; height?: number }
  | { id: string; type: "link"; url?: string; pc_url?: string; ios_url?: string; android_url?: string };

export interface YachSscardPayload {
  msgtype: "sscard";
  last_msg?: string;
  sscard: YachSscardComponent[];
}

export interface YachActionCardPayload {
  msgtype: "action_card";
  action_card: {
    title: string;
    content_title?: string;
    markdown: string;
    image?: string;
    single_title?: string;
    single_url?: string;
    single_pc_url?: string;
    single_mobile_url?: string;
    icon_url?: string;
    btn_type?: 1 | 2 | 3;
    btn_orientation?: "0" | "1";
    btn_json_list?: Array<{
      title: string;
      action_url: string;
      action_pc_url?: string;
      action_mobile_url?: string;
      btn_type?: 1 | 2;
      icon_url?: string;
    }>;
  };
}

export interface YachLinkPayload {
  msgtype: "link";
  link: {
    title: string;
    text: string;
    pic_url: string;
    message_url: string;
  };
}

export type YachMessagePayload =
  | { msgtype: "text"; text: { content: string } }
  | { msgtype: "markdown"; markdown: { title: string; text: string; image?: string } }
  | YachActionCardPayload
  | YachLinkPayload
  | YachSscardPayload
  | { msgtype: "image"; image: { url: string; file_name?: string; file_size?: string } }
  | { msgtype: "file"; file: { name: string; url: string; size?: string } }
  | { msgtype: "video"; video: { name: string; url: string; size?: string } };

export interface CosCredentials {
  credentials: { tmpSecretId: string; tmpSecretKey: string; stsToken: string };
  bucket: string;
  region: string;
  key: string;
  domain: string;
  startTime: number;
  expiredTime: number;
}

export interface CosUploadParams {
  credentials: CosCredentials;
  key: string;
  data: Buffer;
  contentType: string;
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;
export type CosUploadLike = (params: CosUploadParams) => Promise<void>;

export interface YachApiOptions {
  baseUrl?: string;
  appKey: string;
  appSecret: string;
  fetchImpl?: FetchLike;
  cosUploadImpl?: CosUploadLike;
  now?: () => number;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export class YachApiError extends Error {
  readonly code: number | null;
  readonly httpStatus: number | null;
  readonly endpoint: string;
  readonly retryAfterMs: number | null;

  constructor(
    message: string,
    details: { endpoint: string; code?: number | null; httpStatus?: number | null; retryAfterMs?: number | null },
  ) {
    super(message);
    this.name = "YachApiError";
    this.endpoint = details.endpoint;
    this.code = details.code ?? null;
    this.httpStatus = details.httpStatus ?? null;
    this.retryAfterMs = details.retryAfterMs ?? null;
  }
}

/**
 * 解析 chatId 到知音楼 toId + conversationType：
 *  - "group:<id>" → 群聊 ("2")
 *  - "user:<id>"  → 私聊 ("1")
 *  - 裸 ID        → 私聊 ("1")
 */
export function resolveYachTarget(chatId: string): { toId: string; conversationType: YachConversationType } {
  if (chatId.startsWith("group:")) {
    return { toId: chatId.slice("group:".length), conversationType: "2" };
  }
  if (chatId.startsWith("user:")) {
    return { toId: chatId.slice("user:".length), conversationType: "1" };
  }
  return { toId: chatId, conversationType: "1" };
}

export function detectYachMediaKind(filePath: string): "image" | "video" | "file" {
  const ext = extname(filePath).toLowerCase().slice(1);
  if (["jpg", "jpeg", "png", "gif", "webp", "bmp"].includes(ext)) return "image";
  if (["mp4", "mov", "avi", "mkv", "webm", "m4v"].includes(ext)) return "video";
  return "file";
}

export function detectYachContentType(filePath: string): string {
  const ext = extname(filePath).toLowerCase();
  const map: Record<string, string> = {
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".png": "image/png",
    ".gif": "image/gif",
    ".webp": "image/webp",
    ".bmp": "image/bmp",
    ".mp4": "video/mp4",
    ".mov": "video/quicktime",
    ".avi": "video/x-msvideo",
    ".mkv": "video/x-matroska",
    ".webm": "video/webm",
    ".m4v": "video/x-m4v",
    ".pdf": "application/pdf",
    ".zip": "application/zip",
    ".txt": "text/plain",
    ".md": "text/markdown",
    ".json": "application/json",
  };
  return map[ext] ?? "application/octet-stream";
}

interface CosSdkConstructor {
  new (options: { SecretId: string; SecretKey: string; SecurityToken: string }): {
    putObject(params: {
      Bucket: string;
      Region: string;
      Key: string;
      Body: Buffer;
      ContentType: string;
    }): Promise<unknown>;
  };
}

let cachedCosCtor: CosSdkConstructor | null = null;

async function defaultCosUpload(params: CosUploadParams): Promise<void> {
  if (!cachedCosCtor) {
    const loaded = await loadPackage<{ default?: CosSdkConstructor } & CosSdkConstructor>("cos-nodejs-sdk-v5");
    cachedCosCtor = (loaded.default ?? loaded) as CosSdkConstructor;
  }
  const { credentials, bucket, region } = params.credentials;
  const cos = new cachedCosCtor({
    SecretId: credentials.tmpSecretId,
    SecretKey: credentials.tmpSecretKey,
    SecurityToken: credentials.stsToken,
  });
  await cos.putObject({
    Bucket: bucket,
    Region: region,
    Key: params.key,
    Body: params.data,
    ContentType: params.contentType,
  });
}

function combineSignals(parent?: AbortSignal, timeoutMs = DEFAULT_TIMEOUT_MS): {
  signal: AbortSignal;
  cleanup: () => void;
} {
  return {
    signal: timeoutSignal(timeoutMs, parent),
    cleanup: () => {},
  };
}

export class YachApiClient {
  readonly #baseUrl: string;
  readonly #appKey: string;
  readonly #appSecret: string;
  readonly #fetch: FetchLike;
  readonly #cosUpload: CosUploadLike;
  readonly #now: () => number;
  readonly #signal?: AbortSignal;
  readonly #timeoutMs: number;
  #token: string | null = null;
  #tokenExpiresAt = 0;
  #tokenInFlight: Promise<string> | null = null;

  constructor(options: YachApiOptions) {
    this.#baseUrl = (options.baseUrl || DEFAULT_YACH_BASE_URL).replace(/\/+$/, "");
    this.#appKey = options.appKey;
    this.#appSecret = options.appSecret;
    this.#fetch = options.fetchImpl ?? ((input, init) => fetch(input, init));
    this.#cosUpload = options.cosUploadImpl ?? defaultCosUpload;
    this.#now = options.now ?? (() => Date.now());
    this.#signal = options.signal;
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  async getAccessToken(forceRefresh = false): Promise<string> {
    if (!forceRefresh && this.#token && this.#tokenExpiresAt > this.#now()) {
      return this.#token;
    }
    if (!forceRefresh && this.#tokenInFlight) return this.#tokenInFlight;
    const task = this.#fetchAccessToken().finally(() => {
      if (this.#tokenInFlight === task) this.#tokenInFlight = null;
    });
    this.#tokenInFlight = task;
    return task;
  }

  async #fetchAccessToken(): Promise<string> {
    const endpoint = "/gettoken";
    const url = `${this.#baseUrl}${endpoint}?appkey=${encodeURIComponent(this.#appKey)}&appsecret=${encodeURIComponent(this.#appSecret)}`;
    const response = await this.#request(endpoint, url, { method: "GET" });
    const data = await this.#parseJson<{
      code?: number;
      msg?: string;
      obj?: { access_token?: string; expired_time?: number };
    }>(endpoint, response);

    if (data.code !== 200 || !data.obj?.access_token) {
      const detail = data.msg ? `（${data.msg}，code=${data.code ?? "unknown"}）` : `（code=${data.code ?? "unknown"}）`;
      throw new UserFacingError(`知音楼凭据校验失败，请检查 App Key 与 App Secret${detail}`);
    }
    const token = data.obj.access_token;
    const expiredSec = Number(data.obj.expired_time ?? 0);
    this.#token = token;
    if (Number.isFinite(expiredSec) && expiredSec > 0) {
      this.#tokenExpiresAt =
        expiredSec < 1_000_000_000
          ? this.#now() + expiredSec * 1000 - TOKEN_REFRESH_LEAD_MS
          : expiredSec * 1000 - TOKEN_REFRESH_LEAD_MS;
    } else {
      this.#tokenExpiresAt = this.#now() + 30 * 60_000;
    }
    return token;
  }

  /** 当服务端提前使 access_token 失效（如被其他客户端顶掉）时，强刷令牌并原地重试一次。 */
  async #withTokenRetry<T>(fn: (token: string) => Promise<T>): Promise<T> {
    const token = await this.getAccessToken();
    try {
      return await fn(token);
    } catch (error) {
      if (classifyDeliveryError("yach", error).errorClass !== "AUTH_REFRESHABLE") {
        throw error;
      }
      this.#token = null;
      this.#tokenExpiresAt = 0;
      const refreshedToken = await this.getAccessToken(true);
      return fn(refreshedToken);
    }
  }

  async sendMessage(params: {
    toId: string;
    conversationType: YachConversationType;
    payload: YachMessagePayload;
  }): Promise<string | undefined> {
    return this.#withTokenRetry(async (token) => {
      const isGroup = params.conversationType === "2";
      const endpoint = isGroup ? "/group/robot/message/send" : "/v1/single/message/send";
      const url = `${this.#baseUrl}${endpoint}?access_token=${encodeURIComponent(token)}`;
      const body = new URLSearchParams(
        isGroup
          ? { group_id: params.toId, message: JSON.stringify(params.payload) }
          : { to_user_id: params.toId, message: JSON.stringify(params.payload) },
      );
      const response = await this.#request(endpoint, url, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: body.toString(),
      });
      const rawText = await response.text();
      let result: { code?: number; msg?: string; obj?: { yachMid?: string | number; msgId?: string | number } };
      try {
        result = JSON.parse(rawText) as typeof result;
      } catch {
        throw new YachApiError(`知音楼接口 ${endpoint} 返回非 JSON 响应`, {
          endpoint,
          httpStatus: response.status,
        });
      }
      if (result.code !== 200) {
        throw new YachApiError(`知音楼发送消息失败（code=${result.code ?? "unknown"}${result.msg ? `: ${result.msg}` : ""}）`, {
          endpoint,
          code: result.code ?? null,
          httpStatus: response.status,
        });
      }
      // Preserve full 64-bit integer precision for pure-numeric `yachMid` and `msgId` snowflakes before JS number rounding,
      // while using strict JSON value boundaries so non-numeric strings like "12345abc" fall back to JSON.parse verbatim.
      const yachMidMatch = /"yachMid"\s*:\s*(?:"(\d+)"|(\d+)(?=\s*[,}]))/.exec(rawText);
      const exactYachMid = yachMidMatch?.[1] ?? yachMidMatch?.[2];
      if (exactYachMid) return exactYachMid;
      if (result.obj?.yachMid !== undefined && result.obj?.yachMid !== null) {
        return String(result.obj.yachMid);
      }
      const msgIdMatch = /"msgId"\s*:\s*(?:"(\d+)"|(\d+)(?=\s*[,}]))/.exec(rawText);
      const exactMsgId = msgIdMatch?.[1] ?? msgIdMatch?.[2];
      if (exactMsgId) return exactMsgId;
      return result.obj?.msgId !== undefined && result.obj?.msgId !== null ? String(result.obj.msgId) : undefined;
    });
  }

  /** 原地更新已发送的 `sscard` 互动卡片（当前知音楼接口支持私聊 `conversation_type=1`）。 */
  async updateSscard(params: {
    msgId: string;
    toId: string;
    conversationType: YachConversationType;
    payload: YachSscardPayload;
  }): Promise<void> {
    return this.#withTokenRetry(async (token) => {
      const endpoint = "/normal/message/sscard/update";
      const url = `${this.#baseUrl}${endpoint}?access_token=${encodeURIComponent(token)}`;
      const body = new URLSearchParams({
        access_token: token,
        msg_id: params.msgId,
        to_id: params.toId,
        conversation_type: params.conversationType,
        message: JSON.stringify(params.payload),
      });
      const response = await this.#request(endpoint, url, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: body.toString(),
      });
      const result = await this.#parseJson<{ code?: number; msg?: string }>(endpoint, response);
      if (result.code !== 200) {
        throw new YachApiError(`知音楼更新互动卡片失败（code=${result.code ?? "unknown"}${result.msg ? `: ${result.msg}` : ""}）`, {
          endpoint,
          code: result.code ?? null,
          httpStatus: response.status,
        });
      }
    });
  }

  async createStreamCard(params: { toId: string; sessionType: YachConversationType }): Promise<string> {
    return this.#withTokenRetry(async (token) => {
      const endpoint = "/openapi/v2/msg_card/create";
      const url = `${this.#baseUrl}${endpoint}`;
      const response = await this.#request(endpoint, url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          access_token: token,
          to_id: params.toId,
          session_type: Number.parseInt(params.sessionType, 10),
        }),
      });
      const rawText = await response.text();
      let result: { code?: number; msg?: string; obj?: { msg_id?: string | number } };
      try {
        result = JSON.parse(rawText) as typeof result;
      } catch {
        throw new YachApiError(`知音楼接口 ${endpoint} 返回非 JSON 响应`, {
          endpoint,
          httpStatus: response.status,
        });
      }
      const msgIdMatch = /"msg_id"\s*:\s*(?:"(\d+)"|(\d+)(?=\s*[,}]))/.exec(rawText);
      const exactMsgId = msgIdMatch?.[1] ?? msgIdMatch?.[2];
      const msgId = exactMsgId || (result.obj?.msg_id !== undefined && result.obj?.msg_id !== null ? String(result.obj.msg_id) : "");
      if (result.code !== 200 || !msgId) {
        throw new YachApiError(`知音楼创建流式卡片失败（code=${result.code ?? "unknown"}${result.msg ? `: ${result.msg}` : ""}）`, {
          endpoint,
          code: result.code ?? null,
          httpStatus: response.status,
        });
      }
      return msgId;
    });
  }

  async pushStreamContent(params: { msgId: string; content: string }): Promise<void> {
    return this.#withTokenRetry(async (token) => {
      const endpoint = "/openapi/v2/msg_content/push";
      const url = `${this.#baseUrl}${endpoint}`;
      const response = await this.#request(endpoint, url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          access_token: token,
          msg_id: params.msgId,
          msg_content: params.content,
        }),
      });
      const result = await this.#parseJson<{ code?: number; msg?: string }>(endpoint, response);
      if (result.code !== 200) {
        throw new YachApiError(`知音楼推送流式内容失败（code=${result.code ?? "unknown"}${result.msg ? `: ${result.msg}` : ""}）`, {
          endpoint,
          code: result.code ?? null,
          httpStatus: response.status,
        });
      }
    });
  }

  async closeStreamCard(msgId: string): Promise<void> {
    return this.#withTokenRetry(async (token) => {
      const endpoint = "/openapi/v2/msg_card/close";
      const url = `${this.#baseUrl}${endpoint}`;
      const response = await this.#request(endpoint, url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          access_token: token,
          msg_id: msgId,
        }),
      });
      const result = await this.#parseJson<{ code?: number; msg?: string }>(endpoint, response);
      if (result.code !== 200) {
        throw new YachApiError(`知音楼关闭流式卡片失败（code=${result.code ?? "unknown"}${result.msg ? `: ${result.msg}` : ""}）`, {
          endpoint,
          code: result.code ?? null,
          httpStatus: response.status,
        });
      }
    });
  }

  async toggleExpression(params: {
    sessionId: string;
    sessionType: YachConversationType;
    msgId: string;
    expression: string;
    fromUserId: string;
  }): Promise<void> {
    return this.#withTokenRetry(async (token) => {
      const endpoint = "/message/expression/add";
      const expressionSessionType = params.sessionType === "2" ? "1" : "0";
      const body = new URLSearchParams({
        access_token: token,
        session_type: expressionSessionType,
        msg_id: params.msgId,
        expression: params.expression,
        from_userid: params.fromUserId,
      });
      if (expressionSessionType === "1") {
        body.set("session_id", params.sessionId);
      }
      const response = await this.#request(endpoint, `${this.#baseUrl}${endpoint}`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: body.toString(),
      });
      const result = await this.#parseJson<{ code?: number; msg?: string }>(endpoint, response);
      if (result.code !== 200) {
        throw new YachApiError(`知音楼表情操作失败（code=${result.code ?? "unknown"}${result.msg ? `: ${result.msg}` : ""}）`, {
          endpoint,
          code: result.code ?? null,
          httpStatus: response.status,
        });
      }
    });
  }

  async getCosCredentials(type: "image" | "security" | "file"): Promise<CosCredentials> {
    return this.#withTokenRetry(async (token) => {
      const endpoint = "/open/sts/get";
      const url = `${this.#baseUrl}${endpoint}?access_token=${encodeURIComponent(token)}`;
      const body = new URLSearchParams({ type });
      const response = await this.#request(endpoint, url, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: body.toString(),
      });
      const result = await this.#parseJson<{ code?: number; msg?: string; obj?: CosCredentials }>(endpoint, response);
      if (result.code !== 200 || !result.obj) {
        throw new YachApiError(`知音楼获取上传凭证失败（code=${result.code ?? "unknown"}${result.msg ? `: ${result.msg}` : ""}）`, {
          endpoint,
          code: result.code ?? null,
          httpStatus: response.status,
        });
      }
      return result.obj;
    });
  }

  async uploadMedia(params: {
    filename: string;
    data: Buffer;
    contentType: string;
    cosType: "image" | "security" | "file";
  }): Promise<string> {
    const credentials = await this.getCosCredentials(params.cosType);
    const key = `${credentials.key}${params.filename}`;
    await this.#cosUpload({
      credentials,
      key,
      data: params.data,
      contentType: params.contentType,
    });
    return `https://${credentials.domain}${key}`;
  }

  async downloadMedia(url: string, maxBytes: number, signal?: AbortSignal): Promise<{ data: Buffer; contentType: string | null }> {
    const combined = combineSignals(signal ?? this.#signal, 30_000);
    try {
      const response = await this.#fetch(url, { method: "GET", signal: combined.signal });
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }
      const declared = Number(response.headers.get("content-length") ?? 0);
      if (declared > maxBytes) {
        throw new Error(`文件大小超过上限（${declared} > ${maxBytes} 字节）`);
      }
      const chunks: Buffer[] = [];
      let total = 0;
      if (response.body) {
        const reader = response.body.getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          total += value.byteLength;
          if (total > maxBytes) {
            await reader.cancel().catch(() => {});
            throw new Error(`文件大小超过上限（>${maxBytes} 字节）`);
          }
          chunks.push(Buffer.from(value));
        }
      } else {
        const buf = Buffer.from(await response.arrayBuffer());
        if (buf.byteLength > maxBytes) throw new Error(`文件大小超过上限（>${maxBytes} 字节）`);
        chunks.push(buf);
      }
      return {
        data: Buffer.concat(chunks),
        contentType: response.headers.get("content-type"),
      };
    } finally {
      combined.cleanup();
    }
  }

  async #request(endpoint: string, url: string, init: RequestInit): Promise<Response> {
    const combined = combineSignals(this.#signal, this.#timeoutMs);
    try {
      const response = await this.#fetch(url, { ...init, signal: combined.signal });
      if (!response.ok) {
        const retryAfterRaw = response.headers.get("retry-after")?.trim() ?? "";
        let retryAfterMs: number | null = null;
        if (retryAfterRaw) {
          const secs = Number(retryAfterRaw);
          if (Number.isFinite(secs) && secs > 0) {
            retryAfterMs = Math.round(secs * 1000);
          } else {
            const targetTs = Date.parse(retryAfterRaw);
            if (Number.isFinite(targetTs) && targetTs > this.#now()) {
              retryAfterMs = Math.round(targetTs - this.#now());
            }
          }
        }
        let bodyCode: number | null = null;
        let bodyMsg = "";
        try {
          const text = await response.text();
          if (text) {
            const parsed = JSON.parse(text) as { code?: unknown; msg?: unknown };
            if (typeof parsed.code === "number" && Number.isFinite(parsed.code)) {
              bodyCode = parsed.code;
            }
            if (typeof parsed.msg === "string" && parsed.msg.trim()) {
              bodyMsg = parsed.msg.trim();
            }
          }
        } catch {
          // ignore non-JSON error body
        }
        const suffix =
          bodyCode !== null || bodyMsg
            ? `（${[bodyCode !== null ? `code=${bodyCode}` : "", bodyMsg].filter(Boolean).join(": ")}）`
            : "";
        throw new YachApiError(`知音楼接口 ${endpoint} 返回 HTTP ${response.status}${suffix}`, {
          endpoint,
          code: bodyCode,
          httpStatus: response.status,
          retryAfterMs,
        });
      }
      return response;
    } catch (error) {
      if (error instanceof YachApiError || error instanceof UserFacingError) throw error;
      const reason = error instanceof Error ? error.message : String(error);
      throw new UserFacingError(`无法连接知音楼 OAPI（${endpoint}）：${reason}`);
    } finally {
      combined.cleanup();
    }
  }

  async #parseJson<T>(endpoint: string, response: Response): Promise<T> {
    try {
      return (await response.json()) as T;
    } catch {
      throw new YachApiError(`知音楼接口 ${endpoint} 返回非 JSON 响应`, {
        endpoint,
        httpStatus: response.status,
      });
    }
  }
}
