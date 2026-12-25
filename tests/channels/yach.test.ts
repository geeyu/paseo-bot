import assert from "node:assert/strict";
import { createCipheriv } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { connectionSchema, emptyPolicy } from "../../shared/config.ts";
import { UserFacingError } from "../../shared/errors.ts";
import type { NormalizedMessage } from "../../shared/model.ts";
import { imSettings } from "../../shared/settings.ts";
import type { AdapterContext } from "../../server/channels/types.ts";
import { loadPackage } from "../../server/channels/runtime-loader.ts";
import { aesDecrypt } from "../../server/channels/yach/aes.ts";
import {
  classifyDeliveryError,
  isGroupTarget,
  normalizeChannelTarget,
} from "../../server/channels/errors.ts";
import {
  DEFAULT_YACH_BASE_URL,
  resolveYachTarget,
  YachApiClient,
  YachApiError,
  type CosUploadParams,
  type FetchLike,
} from "../../server/channels/yach/api.ts";
import { deliverCollectedImages } from "../../server/channels/card-renderer.ts";
import {
  buildPaseoAgentUrl,
  buildYachActionCardPayload,
  buildYachLinkPayload,
  buildYachSscardPayload,
  clampText,
  computeYachStreamTail,
  extractMarkdownImages,
  findPendingImageTokenStart,
  prepareOutboundImages,
  toYachWebviewUrl,
} from "../../server/channels/yach/cards.ts";
import {
  createAdapter,
  DEFAULT_YACH_CHANNEL_APP_ID,
  DEFAULT_YACH_TYPING_EXPRESSION,
  definition,
  isYachMessageExpired,
  loadVendoredSdkSandboxed,
  stripYachBotMention,
  type TalMsgChannelLike,
  type TalMsgClientConstructorLike,
  type YachAdapterDeps,
  type YachConnection,
  type YachReceiveMessage,
} from "../../server/channels/yach/index.ts";

const APP_KEY = "yach_test_appkey";
const APP_SECRET = "yach_super_secret_do_not_leak";

function aesEncrypt(plain: string, appKey: string): string {
  const keyBuf = Buffer.alloc(16, 0);
  Buffer.from(appKey, "utf-8").copy(keyBuf, 0, 0, 16);
  const cipher = createCipheriv("aes-128-ecb", keyBuf, null);
  cipher.setAutoPadding(true);
  return Buffer.concat([cipher.update(plain, "utf-8"), cipher.final()]).toString("base64");
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

class FakeChannel implements TalMsgChannelLike {
  readonly listeners = new Map<string, Set<(...args: unknown[]) => void>>();
  readonly inits: Array<{ bizId: string; userId: string; authParams: Record<string, string> }> = [];
  unInitCount = 0;

  init(bizId: string, options: { userId: string; auth?: { params: Map<string, string> } }): number {
    this.inits.push({
      bizId,
      userId: options.userId,
      authParams: Object.fromEntries(options.auth?.params ?? []),
    });
    return 0;
  }

  unInit(): void {
    this.unInitCount += 1;
  }

  on(event: string, handler: (...args: unknown[]) => void): void {
    let set = this.listeners.get(event);
    if (!set) {
      set = new Set();
      this.listeners.set(event, set);
    }
    set.add(handler);
  }

  off(event: string, handler: (...args: unknown[]) => void): void {
    this.listeners.get(event)?.delete(handler);
  }

  emit(event: string, payload: unknown): void {
    for (const handler of [...(this.listeners.get(event) ?? [])]) {
      handler(payload);
    }
  }
}

function makeFakeSdk(channel: FakeChannel): {
  loadSdk: () => Promise<TalMsgClientConstructorLike>;
  created: Array<{ appId: string; config: unknown }>;
} {
  const created: Array<{ appId: string; config: unknown }> = [];
  class FakeClient {
    static readonly CHANNEL = 3;
    static getVersion(): string {
      return "3.4.1-test";
    }
    readonly #record: { appId: string; config: unknown };
    constructor(appId: string) {
      this.#record = { appId, config: null };
      created.push(this.#record);
    }
    setSdkConfig(config: unknown): void {
      this.#record.config = config;
    }
    getInstance(_type: number): TalMsgChannelLike {
      return channel;
    }
  }
  return { loadSdk: async () => FakeClient, created };
}

function makeConnection(overrides: Partial<YachConnection> = {}): YachConnection {
  return connectionSchema.parse({
    id: "00000000-0000-4000-8000-000000000099",
    channel: "yach",
    name: "知音楼测试",
    enabled: true,
    target: null,
    policy: emptyPolicy(),
    bindings: {},
    revision: 0,
    appKey: APP_KEY,
    baseUrl: DEFAULT_YACH_BASE_URL,
    channelAppId: DEFAULT_YACH_CHANNEL_APP_ID,
    typingExpression: DEFAULT_YACH_TYPING_EXPRESSION,
    ...overrides,
  }) as YachConnection;
}

async function withAdapter(
  options: {
    config?: Partial<YachConnection>;
    secrets?: Record<string, string>;
    fetchImpl?: FetchLike;
    cosUploadImpl?: (params: CosUploadParams) => Promise<void>;
    now?: () => number;
    reconnectBaseMs?: number;
  },
  run: (env: {
    adapter: ReturnType<typeof createAdapter>;
    channel: FakeChannel;
    messages: NormalizedMessage[];
    errors: Error[];
    logs: string[];
    root: string;
    sdkCreated: Array<{ appId: string; config: unknown }>;
  }) => Promise<void>,
): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "paseo-im-yach-"));
  const channel = new FakeChannel();
  const { loadSdk, created } = makeFakeSdk(channel);
  const messages: NormalizedMessage[] = [];
  const errors: Error[] = [];
  const logs: string[] = [];
  const controller = new AbortController();

  const ctx: AdapterContext<YachConnection> = {
    connectionId: "00000000-0000-4000-8000-000000000099",
    config: makeConnection(options.config),
    secrets: options.secrets ?? { appSecret: APP_SECRET },
    dataDir: root,
    mediaDir: join(root, "media"),
    signal: controller.signal,
    settings: async () => imSettings.schema.parse({}),
    log: (level, message) => logs.push(`${level}: ${message}`),
    onMessage: (message) => messages.push(message),
    onGroups: () => {},
    onError: (error) => errors.push(error),
  };

  const deps: YachAdapterDeps = {
    loadSdk,
    fetchImpl: options.fetchImpl,
    cosUploadImpl: options.cosUploadImpl,
    now: options.now,
    reconnectBaseMs: options.reconnectBaseMs ?? 20,
  };
  const adapter = createAdapter(ctx, deps);
  try {
    await run({ adapter, channel, messages, errors, logs, root, sdkCreated: created });
  } finally {
    controller.abort();
    await adapter.stop().catch(() => {});
    await rm(root, { recursive: true, force: true });
  }
}

function makeDefaultFetch(calls: Array<{ url: string; method: string; body: string | null }>, overrides?: {
  onCall?: (url: string, init?: RequestInit) => Response | Promise<Response> | null;
}): FetchLike {
  let msgSeq = 0;
  let cardSeq = 0;
  return async (url, init) => {
    const body = typeof init?.body === "string" ? init.body : null;
    calls.push({ url, method: init?.method ?? "GET", body });
    const custom = overrides?.onCall ? await overrides.onCall(url, init) : null;
    if (custom) return custom;
    if (url.includes("/gettoken")) {
      return jsonResponse({ code: 200, obj: { access_token: "tok-1", expired_time: Math.floor(Date.now() / 1000) + 7200 } });
    }
    if (url.includes("/openapi/v2/msg_card/create")) {
      cardSeq += 1;
      return jsonResponse({ code: 200, obj: { msg_id: `card-${cardSeq}` } });
    }
    if (url.includes("/openapi/v2/msg_content/push") || url.includes("/openapi/v2/msg_card/close")) {
      return jsonResponse({ code: 200, msg: "ok" });
    }
    if (url.includes("/message/expression/add")) {
      return jsonResponse({ code: 200, msg: "ok" });
    }
    if (url.includes("/v1/single/message/send") || url.includes("/group/robot/message/send")) {
      msgSeq += 1;
      return jsonResponse({ code: 200, obj: { msgId: `sent-${msgSeq}` } });
    }
    if (url.includes("/open/sts/get")) {
      return jsonResponse({
        code: 200,
        obj: {
          credentials: { tmpSecretId: "sid", tmpSecretKey: "skey", stsToken: "stoken" },
          bucket: "yach-bucket",
          region: "ap-beijing",
          key: "/online/openApi/test/",
          domain: "cdn.zhiyinlou.com",
          startTime: 1,
          expiredTime: 9999999999,
        },
      });
    }
    return jsonResponse({ code: 404, msg: "not found" }, 404);
  };
}

// ------------------------------------------------------------------ AES & 工具

test("aesDecrypt：短密钥零填充、16 字节与超长密钥截断、中文往返与非法密文报错", () => {
  for (const key of ["short", "0123456789abcdef", "very-long-app-key-exceeding-16-bytes"]) {
    const plain = "知音楼用户_10086";
    assert.equal(aesDecrypt(aesEncrypt(plain, key), key), plain);
  }
  assert.throws(() => aesDecrypt("not-a-valid-block", APP_KEY), /长度无效/);
});

test("resolveYachTarget / stripYachBotMention / isYachMessageExpired", () => {
  assert.deepEqual(resolveYachTarget("group:g-123"), { toId: "g-123", conversationType: "2" });
  assert.deepEqual(resolveYachTarget("user:u-456"), { toId: "u-456", conversationType: "1" });
  assert.deepEqual(resolveYachTarget("u-789"), { toId: "u-789", conversationType: "1" });

  assert.equal(stripYachBotMention("@AI助手(bot) 你好", "AI助手(bot)"), "你好");
  assert.equal(stripYachBotMention("@AI助手 你好", "AI助手(研发部)"), "你好");
  assert.equal(stripYachBotMention("@机器人  帮我查下日志"), "帮我查下日志");

  const now = 1_700_000_000_000;
  assert.equal(isYachMessageExpired(String(now - 5 * 60_000), now), false);
  assert.equal(isYachMessageExpired(String(now - 31 * 60_000), now), true);
  assert.equal(isYachMessageExpired(undefined, now), false);
});

// ------------------------------------------------------------------ configure

test("configure：必填校验、机密拆分、默认值与 baseUrl 合法性", () => {
  assert.throws(() => definition.configure({ appKey: APP_KEY }), UserFacingError);
  assert.throws(() => definition.configure({ appSecret: APP_SECRET }), UserFacingError);
  assert.throws(
    () => definition.configure({ appKey: APP_KEY, appSecret: APP_SECRET, baseUrl: "ftp://bad.example" }),
    UserFacingError,
  );

  const defaults = definition.configure({ appKey: ` ${APP_KEY} `, appSecret: ` ${APP_SECRET} ` });
  assert.equal(defaults.config.appKey, APP_KEY);
  assert.equal(defaults.config.baseUrl, DEFAULT_YACH_BASE_URL);
  assert.equal(defaults.config.channelAppId, DEFAULT_YACH_CHANNEL_APP_ID);
  assert.equal(defaults.config.typingExpression, DEFAULT_YACH_TYPING_EXPRESSION);
  assert.deepEqual(defaults.secrets, { appSecret: APP_SECRET });

  const custom = definition.configure({
    appKey: APP_KEY,
    appSecret: APP_SECRET,
    baseUrl: "https://custom.zhiyinlou.com///",
    channelAppId: "yach99999",
    typingExpression: "off",
  });
  assert.equal(custom.config.baseUrl, "https://custom.zhiyinlou.com");
  assert.equal(custom.config.channelAppId, "yach99999");
  assert.equal(custom.config.typingExpression, "off");
});

// ------------------------------------------------------------------ OAPI 安全与缓存

test("YachApiClient：token 缓存复用且校验失败绝不泄露 appSecret", async () => {
  let tokenFetches = 0;
  const api = new YachApiClient({
    appKey: APP_KEY,
    appSecret: APP_SECRET,
    fetchImpl: async () => {
      tokenFetches += 1;
      return jsonResponse({ code: 200, obj: { access_token: "tok-cached", expired_time: Math.floor(Date.now() / 1000) + 3600 } });
    },
  });
  assert.equal(await api.getAccessToken(), "tok-cached");
  assert.equal(await api.getAccessToken(), "tok-cached");
  assert.equal(tokenFetches, 1);

  const badApi = new YachApiClient({
    appKey: APP_KEY,
    appSecret: APP_SECRET,
    fetchImpl: async () => jsonResponse({ code: 401, msg: "invalid secret" }),
  });
  await assert.rejects(
    () => badApi.getAccessToken(),
    (error) =>
      error instanceof UserFacingError &&
      !error.message.includes(APP_SECRET) &&
      error.message.includes("invalid secret"),
  );
});

// ------------------------------------------------------------------ 入站归一化与去重

test("start/recvMsg：私聊与群聊解密、@剥离、去重、过期丢弃与媒体下载", async () => {
  const now = 1_700_000_000_000;
  const calls: Array<{ url: string; method: string; body: string | null }> = [];
  const fetchImpl = makeDefaultFetch(calls, {
    onCall: (url) => {
      if (url === "https://cdn.zhiyinlou.com/files/report.pdf") {
        return new Response(Buffer.from("%PDF-1.7 test"), {
          status: 200,
          headers: { "content-type": "application/pdf" },
        });
      }
      if (url === "https://cdn.zhiyinlou.com/img/a.png") {
        return new Response(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), {
          status: 200,
          headers: { "content-type": "image/png" },
        });
      }
      return null;
    },
  });

  await withAdapter({ fetchImpl, now: () => now }, async ({ adapter, channel, messages, sdkCreated }) => {
    await adapter.start();
    assert.equal(sdkCreated.length, 1);
    assert.equal(sdkCreated[0]!.appId, DEFAULT_YACH_CHANNEL_APP_ID);
    assert.equal(channel.inits.length, 1);
    assert.equal(channel.inits[0]!.bizId, "97");
    assert.equal(channel.inits[0]!.userId, APP_KEY);
    assert.equal(channel.inits[0]!.authParams.app_key, APP_KEY);
    assert.equal(channel.inits[0]!.authParams.app_secret, APP_SECRET);

    const push = (msg: YachReceiveMessage) => {
      channel.emit("recvMsg", { data: JSON.stringify(msg) });
    };

    // 1. 私聊文本
    push({
      msgtype: "text",
      content: "你好知音楼",
      senderId: aesEncrypt("u1001", APP_KEY),
      conversationId: aesEncrypt("c1001", APP_KEY),
      msgId: aesEncrypt("m-dm-1", APP_KEY),
      msgIdClient: "client-m-dm-1",
      conversationType: "1",
      senderNick: "张三",
      userJson: JSON.stringify({ name: "张三（研发）" }),
      createAt: String(now - 1000),
    });

    // 2. 同 msgId 重复消息应去重
    push({
      msgtype: "text",
      content: "重复文本",
      senderId: aesEncrypt("u1001", APP_KEY),
      conversationId: aesEncrypt("c1001", APP_KEY),
      msgId: aesEncrypt("m-dm-1", APP_KEY),
      conversationType: "1",
      createAt: String(now - 500),
    });

    // 3. 超过 30 分钟过期消息应丢弃
    push({
      msgtype: "text",
      content: "过期的旧消息",
      senderId: aesEncrypt("u1001", APP_KEY),
      conversationId: aesEncrypt("c1001", APP_KEY),
      msgId: aesEncrypt("m-old", APP_KEY),
      conversationType: "1",
      createAt: String(now - 40 * 60_000),
    });

    // 4. 群聊 @机器人 + 引用回复
    push({
      msgtype: "reply",
      content: "@AI助手(bot) 请总结一下",
      senderId: aesEncrypt("u2002", APP_KEY),
      conversationId: aesEncrypt("g9001", APP_KEY),
      msgId: aesEncrypt("m-grp-1", APP_KEY),
      conversationType: "2",
      chatbotUserName: "AI助手(bot)",
      replyMsgId: "prev-1",
      replyContent: "上下文内容",
      createAt: String(now - 1000),
    });

    // 5. 文件消息（content 为 AES 加密 URL）
    push({
      msgtype: "file",
      content: aesEncrypt("https://cdn.zhiyinlou.com/files/report.pdf", APP_KEY),
      originName: "季度报告.pdf",
      senderId: aesEncrypt("u1001", APP_KEY),
      conversationId: aesEncrypt("c1001", APP_KEY),
      msgId: aesEncrypt("m-file-1", APP_KEY),
      conversationType: "1",
      createAt: String(now - 500),
    });

    // 6. 图片 + OCR 识别文本
    push({
      msgtype: "image",
      content: "https://cdn.zhiyinlou.com/img/a.png",
      image_recognize_code: 200,
      image_text: JSON.stringify([{ texts: "错误码 500" }]),
      senderId: aesEncrypt("u1001", APP_KEY),
      conversationId: aesEncrypt("c1001", APP_KEY),
      msgId: aesEncrypt("m-img-1", APP_KEY),
      conversationType: "1",
      createAt: String(now - 200),
    });

    // 7. start_new_session → /new 命令
    push({
      msgtype: "start_new_session",
      content: "",
      senderId: aesEncrypt("u1001", APP_KEY),
      conversationId: aesEncrypt("c1001", APP_KEY),
      msgId: aesEncrypt("m-new-1", APP_KEY),
      conversationType: "1",
      createAt: String(now - 100),
    });

    // 等待异步下载与写入完成
    for (let i = 0; i < 40 && messages.length < 5; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 15));
    }

    assert.equal(messages.length, 5);
    const byId = (id: string) => {
      const found = messages.find((m) => m.messageId === id);
      assert.ok(found, `missing message ${id}`);
      return found;
    };

    const dm = byId("m-dm-1");
    assert.equal(dm.kind, "dm");
    assert.equal(dm.chatId, "user:u1001");
    assert.equal(dm.senderName, "张三（研发）");
    assert.equal(dm.text, "你好知音楼");

    const grp = byId("m-grp-1");
    assert.equal(grp.kind, "group");
    assert.equal(grp.chatId, "group:g9001");
    assert.equal(grp.text, "请总结一下");
    assert.equal(grp.trigger.mention, true);
    assert.deepEqual(grp.replyTo, { id: "prev-1", text: "上下文内容" });

    const fileMsg = byId("m-file-1");
    assert.equal(fileMsg.media?.length, 1);
    assert.equal(fileMsg.media![0]!.kind, "file");
    assert.equal((await readFile(fileMsg.media![0]!.path, "utf8")), "%PDF-1.7 test");

    const imgMsg = byId("m-img-1");
    assert.equal(imgMsg.text, "错误码 500");
    assert.equal(imgMsg.media?.[0]?.kind, "image");

    const newMsg = byId("m-new-1");
    assert.equal(newMsg.text, "/new");
    assert.equal(newMsg.trigger.command, true);
  });
});

// ------------------------------------------------------------------ 流式卡片、表情、降级与中止

test("streamStart/Append/Finish/Abort：表情贴撤、9 分钟轮换、流式发送与失败降级", async () => {
  let now = 1_700_000_000_000;
  const calls: Array<{ url: string; method: string; body: string | null }> = [];
  let failCreateCard = false;
  const fetchImpl = makeDefaultFetch(calls, {
    onCall: (url) => {
      if (failCreateCard && url.includes("/openapi/v2/msg_card/create")) {
        return jsonResponse({ code: 500, msg: "card permission denied" });
      }
      return null;
    },
  });

  await withAdapter({ fetchImpl, now: () => now }, async ({ adapter, channel, messages }) => {
    await adapter.start();

    // 先触发一条入站消息，登记最新 expressionMsgId
    channel.emit("recvMsg", {
      data: JSON.stringify({
        msgtype: "text",
        content: "开始任务",
        senderId: aesEncrypt("u1001", APP_KEY),
        conversationId: aesEncrypt("c1001", APP_KEY),
        msgId: aesEncrypt("m-stream-1", APP_KEY),
        msgIdClient: "client-m-stream-1",
        conversationType: "1",
        createAt: String(now),
      } satisfies YachReceiveMessage),
    });
    for (let i = 0; i < 20 && messages.length < 1; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    // 1. 正常流式卡片 + 轮换 + 表情贴撤
    const { streamId } = await adapter.streamStart!("user:u1001");
    // 8 秒刷新不应往卡片追加 "⏳ 8s"
    now += 8_000;
    await adapter.streamAppend!(streamId, "⏳ 8s");
    assert.equal(calls.filter((c) => c.url.includes("/openapi/v2/msg_content/push")).length, 0);

    // 超过 9 分钟应关闭旧卡片并轮换新卡片
    now += 9 * 60_000 + 1_000;
    await adapter.streamAppend!(streamId, "⏳ 549s");
    assert.equal(calls.filter((c) => c.url.includes("/openapi/v2/msg_card/create")).length, 2);
    assert.equal(calls.filter((c) => c.url.includes("/openapi/v2/msg_card/close")).length, 1);

    const finished = await adapter.streamFinish!(streamId, "最终回答内容");
    assert.equal(finished.messageId, "card-2");
    assert.equal(adapter.isOwnMessage?.("card-2"), true);
    const pushes = calls.filter((c) => c.url.includes("/openapi/v2/msg_content/push"));
    assert.equal(pushes.length, 1);
    assert.equal(JSON.parse(pushes[0]!.body!).msg_content, "最终回答内容");
    // 贴一次 + 撤一次表情
    const exprCalls = calls.filter((c) => c.url.includes("/message/expression/add"));
    assert.equal(exprCalls.length, 2);
    assert.ok(exprCalls[0]!.body!.includes("msg_id=client-m-stream-1"));
    assert.ok(exprCalls[0]!.body!.includes("session_type=0"));

    // 2. streamAbort 应关闭卡片并撤销表情
    const abortStream = await adapter.streamStart!("user:u1001");
    await adapter.streamAbort!(abortStream.streamId);
    assert.equal(calls.filter((c) => c.url.includes("/openapi/v2/msg_card/close")).length, 3);
    assert.equal(calls.filter((c) => c.url.includes("/message/expression/add")).length, 4);

    // 3. 卡片创建失败时 streamFinish 降级走 sendText
    failCreateCard = true;
    const degraded = await adapter.streamStart!("group:g9001");
    const fallbackResult = await adapter.streamFinish!(degraded.streamId, "降级回复");
    assert.equal(fallbackResult.messageId, "sent-1");
    const groupSend = calls.find((c) => c.url.includes("/group/robot/message/send"));
    assert.ok(groupSend);
    assert.ok(groupSend.body!.includes("group_id=g9001"));
  });
});

// ------------------------------------------------------------------ sendText 降级与 sendMedia COS 上传

test("sendText markdown 失败回退纯文本 + sendMedia 经 COS 上传发送", async () => {
  const calls: Array<{ url: string; method: string; body: string | null }> = [];
  const cosUploads: CosUploadParams[] = [];
  let rejectMarkdown = true;

  const fetchImpl = makeDefaultFetch(calls, {
    onCall: (url, init) => {
      if (rejectMarkdown && url.includes("/v1/single/message/send") && typeof init?.body === "string" && init.body.includes("markdown")) {
        rejectMarkdown = false;
        return jsonResponse({ code: 500, msg: "markdown unsupported" });
      }
      return null;
    },
  });

  await withAdapter(
    {
      fetchImpl,
      cosUploadImpl: async (params) => {
        cosUploads.push(params);
      },
    },
    async ({ adapter, root }) => {
      await adapter.start();

      const res = await adapter.sendText({ chatId: "user:u1", text: "**hello**" });
      assert.equal(res.messageId, "sent-1");
      const singleSends = calls.filter((c) => c.url.includes("/v1/single/message/send"));
      assert.equal(singleSends.length, 2);
      assert.ok(singleSends[1]!.body!.includes("%22msgtype%22%3A%22text%22"));

      const imgPath = join(root, "demo.png");
      await writeFile(imgPath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
      const mediaRes = await adapter.sendMedia!({
        chatId: "group:g1",
        kind: "image",
        path: imgPath,
        name: "demo.png",
        caption: "附图",
      });
      assert.equal(mediaRes.messageId, "sent-3");
      assert.equal(cosUploads.length, 1);
      assert.equal(cosUploads[0]!.key, "/online/openApi/test/demo.png");

      await assert.rejects(
        () => adapter.sendMedia!({ chatId: "user:u1", kind: "file", path: join(root, "missing.txt") }),
        UserFacingError,
      );
    },
  );
});

// ------------------------------------------------------------------ 断线重连与真实 SDK 装载验证

test("netStatusChange/authResponse/kickout 触发重连退避，Connected/ReConnected 重置", async () => {
  const calls: Array<{ url: string; method: string; body: string | null }> = [];
  const fetchImpl = makeDefaultFetch(calls);

  await withAdapter({ fetchImpl, reconnectBaseMs: 15 }, async ({ adapter, channel, errors }) => {
    await adapter.start();
    assert.equal(channel.inits.length, 1);

    // 断线 (NetStatus$2.DisConnected = 1) 触发重连
    channel.emit("netStatusChange", { netStatus: 1 });
    await new Promise((resolve) => setTimeout(resolve, 45));
    assert.equal(channel.inits.length, 2);
    assert.equal(channel.unInitCount, 1);

    // 重连成功 (NetStatus$2.ReConnected = 4) 重置计数
    channel.emit("netStatusChange", { netStatus: 4 });

    // authResponse 失败记录 onError 并重连
    channel.emit("authResponse", { code: 1, msg: "token invalid" });
    assert.ok(errors.some((e) => e.message.includes("鉴权失败")));
    await new Promise((resolve) => setTimeout(resolve, 45));
    assert.equal(channel.inits.length, 3);
  });
});

test("runtime-loader 可直接加载内嵌 tal-msg-sdk", async () => {
  const loaded = await loadPackage<{ default?: TalMsgClientConstructorLike } & TalMsgClientConstructorLike>(
    "./server/channels/yach/vendor/tal-msg-sdk/index.cjs",
  );
  const TalMsgClient = (loaded.default ?? loaded) as TalMsgClientConstructorLike;
  assert.equal(typeof TalMsgClient, "function");
  assert.equal(typeof TalMsgClient.CHANNEL, "number");
  assert.equal(typeof TalMsgClient.getVersion?.(), "string");
});

// ------------------------------------------------------------------ 富卡片 / 图片拆离 / 实时流式 delta / 64 位 yachMid

test("Yach cards 工具：sscard / action_card 构建、yach:// 链接封装与流式尾段对齐", () => {
  const paseoUrl = buildPaseoAgentUrl("srv_abc", "ag_123");
  assert.equal(paseoUrl, "paseo://h/srv_abc/agent/ag_123");
  assert.equal(
    toYachWebviewUrl(paseoUrl!),
    "yach://yach.zhiyinlou.com/session/webview?url=paseo%3A%2F%2Fh%2Fsrv_abc%2Fagent%2Fag_123",
  );
  assert.equal(
    toYachWebviewUrl("https://report.example.com/report/demo", { pcSlide: true, browserUrl: true }),
    "yach://yach.zhiyinlou.com/session/webview?url=https%3A%2F%2Freport.example.com%2Freport%2Fdemo&pc_slide=true&browser_url=https%3A%2F%2Freport.example.com%2Freport%2Fdemo",
  );
  assert.equal(
    toYachWebviewUrl(paseoUrl!, { pcSlide: true, browserUrl: true }),
    "yach://yach.zhiyinlou.com/session/webview?url=paseo%3A%2F%2Fh%2Fsrv_abc%2Fagent%2Fag_123",
  );
  assert.equal(toYachWebviewUrl("yach://already/wrapped"), "yach://already/wrapped");

  const card = {
    kind: "reminder" as const,
    title: "⏰ 定时提醒 · 站会",
    fields: [
      { label: "机器人", value: "个人助手" },
      { label: "触发时间", value: "2026-12-23 14:00" },
    ],
    actionUrl: paseoUrl,
    actionLabel: "在 Paseo 中打开",
    footer: "Paseo Bot 定时调度",
  };

  const sscard = buildYachSscardPayload("**14:00 开站会**，同步接口进展。", {
    ...card,
    coverImageUrl: "https://cdn.example.com/cover.png",
  });
  assert.equal(sscard.msgtype, "sscard");
  assert.ok(sscard.last_msg?.includes("站会"));
  assert.equal(sscard.sscard[0]?.type, "header");
  const coverComp = sscard.sscard.find((c) => c.id === "cover_image");
  assert.ok(coverComp && coverComp.type === "image");
  assert.equal(coverComp.url, "https://cdn.example.com/cover.png");
  assert.equal(coverComp.preview, 1);
  assert.equal(sscard.sscard.filter((c) => c.type === "double_text").length, 2);
  assert.ok(sscard.sscard.some((c) => c.type === "text" && c.content.type === "markdown"));
  const btn = sscard.sscard.find((c) => c.type === "button");
  assert.ok(btn && btn.type === "button");
  assert.equal(btn.content[0]?.action_type, "forward");
  assert.ok(btn.content[0]?.url.startsWith("yach://yach.zhiyinlou.com/session/webview?url="));
  assert.ok(sscard.sscard.some((c) => c.type === "note"));

  const actionCard = buildYachActionCardPayload("正文内容", {
    ...card,
    coverImageUrl: "https://cdn.example.com/cover.png",
    actionUrl: "https://report.example.com/report/demo",
    actionLabel: "查看完整图表报告",
  });
  assert.equal(actionCard.msgtype, "action_card");
  assert.equal(actionCard.action_card.image, "https://cdn.example.com/cover.png");
  assert.equal(actionCard.action_card.single_title, "查看完整图表报告");
  assert.equal(actionCard.action_card.btn_type, 1);
  assert.ok(actionCard.action_card.single_url?.includes("pc_slide=true"));
  assert.ok(actionCard.action_card.single_url?.includes("browser_url=https%3A%2F%2Freport.example.com%2Freport%2Fdemo"));
  assert.ok(actionCard.action_card.markdown.includes("**机器人**：个人助手"));

  const linkCard = buildYachLinkPayload("点击查看完整图表日报", {
    kind: "notice",
    style: "link",
    title: "每日数据汇总",
    fields: [{ label: "UV", value: "488" }],
    coverImageUrl: "https://cdn.example.com/cover.png",
    actionUrl: "https://report.example.com/report/demo",
  });
  assert.equal(linkCard.msgtype, "link");
  assert.equal(linkCard.link.title, "每日数据汇总");
  assert.equal(linkCard.link.pic_url, "https://cdn.example.com/cover.png");
  assert.equal(
    linkCard.link.message_url,
    toYachWebviewUrl("https://report.example.com/report/demo", { pcSlide: true }),
  );
  assert.ok(linkCard.link.text.includes("UV：488"));

  // computeYachStreamTail：单段 / 多工具段 / 已完整推送 / 分叉兜底
  assert.equal(computeYachStreamTail("", "完整回答"), "完整回答");
  assert.equal(computeYachStreamTail("前半段", "前半段后半段"), "后半段");
  assert.equal(computeYachStreamTail("完整回答", "完整回答"), "");
  assert.equal(computeYachStreamTail("让我查一下…\n\n最终结论前半", "最终结论前半，还有补充"), "，还有补充");
  assert.equal(computeYachStreamTail("旧草稿", "完全重写的新回答"), "\n\n---\n\n完全重写的新回答");
});

test("extractMarkdownImages：准确拆离公网与本地图片，保护代码块与内联代码", () => {
  const md = [
    "结论如下：",
    "",
    "![架构图](https://cdn.example.com/arch.png)",
    "本地实拍：![截图](/tmp/demo-shot.png)",
    "带链接徽章：[![badge](https://cdn.example.com/b.png)](https://example.com)",
    "内联代码不应拆离：`![inline](https://cdn.example.com/ignore1.png)`",
    "```markdown",
    "![fenced](https://cdn.example.com/ignore2.png)",
    "```",
  ].join("\n");

  const { cleanedText, images } = extractMarkdownImages(md);
  assert.equal(images.length, 2);
  assert.deepEqual(images[0], { alt: "架构图", source: "https://cdn.example.com/arch.png", kind: "remote" });
  assert.deepEqual(images[1], { alt: "截图", source: "/tmp/demo-shot.png", kind: "local" });
  assert.ok(!cleanedText.includes("https://cdn.example.com/arch.png"));
  assert.ok(!cleanedText.includes("/tmp/demo-shot.png"));
  assert.ok(cleanedText.includes("https://cdn.example.com/ignore1.png"));
  assert.ok(cleanedText.includes("https://cdn.example.com/ignore2.png"));
  assert.ok(cleanedText.includes("[![badge](https://cdn.example.com/b.png)](https://example.com)"));
});

test("YachApiClient.sendMessage 保留 64 位 yachMid 字符串精度", async () => {
  const api = new YachApiClient({
    appKey: APP_KEY,
    appSecret: APP_SECRET,
    fetchImpl: async (url) => {
      if (url.includes("/gettoken")) {
        return jsonResponse({ code: 200, obj: { access_token: "tok", expired_time: 9_999_999_999 } });
      }
      // 18 位整数超出 JS Number.MAX_SAFE_INTEGER，直接 JSON.parse 会被四舍五入
      return new Response('{"code":200,"msg":"","obj":{"yachMid":100000000000000017}}', {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    },
  });
  const msgId = await api.sendMessage({
    toId: "user_demo_1001",
    conversationType: "1",
    payload: { msgtype: "text", text: { content: "hi" } },
  });
  assert.equal(msgId, "100000000000000017");
});

test("YachAdapter.sendText 富卡片四级降级链（sscard → action_card → markdown → text）与独立图片拆发", async () => {
  const calls: Array<{ url: string; method: string; body: string | null }> = [];
  const cosUploads: CosUploadParams[] = [];
  let failSscard = false;
  let failActionCard = false;

  const fetchImpl = makeDefaultFetch(calls, {
    onCall: (url, init) => {
      if (!url.includes("/v1/single/message/send") || typeof init?.body !== "string") return null;
      const params = new URLSearchParams(init.body);
      const payload = JSON.parse(params.get("message") || "{}") as { msgtype?: string };
      if (failSscard && payload.msgtype === "sscard") {
        return jsonResponse({ code: 403, msg: "sscard denied" });
      }
      if (failActionCard && payload.msgtype === "action_card") {
        return jsonResponse({ code: 403, msg: "action_card denied" });
      }
      return null;
    },
  });

  await withAdapter(
    {
      fetchImpl,
      cosUploadImpl: async (params) => {
        cosUploads.push(params);
      },
    },
    async ({ adapter, root }) => {
      await adapter.start();

      // 1. 优先发 sscard
      await adapter.sendText({
        chatId: "user:u1",
        text: "请准时参会",
        card: { kind: "reminder", title: "站会提醒", actionUrl: "paseo://h/srv1" },
      });
      const firstPayload = JSON.parse(
        new URLSearchParams(calls.filter((c) => c.url.includes("/v1/single/message/send")).at(-1)!.body!).get("message")!,
      ) as { msgtype: string };
      assert.equal(firstPayload.msgtype, "sscard");

      // 2. sscard 失败降级 action_card（带 actionUrl 满足知音楼 action_card 必须含跳转的约束）
      failSscard = true;
      await adapter.sendText({
        chatId: "user:u1",
        text: "告警正文",
        card: { kind: "alert", title: "心跳异常", actionUrl: "paseo://h/srv1" },
      });
      const sentPayloadsAfterFail1 = calls
        .filter((c) => c.url.includes("/v1/single/message/send"))
        .slice(-2)
        .map((c) => (JSON.parse(new URLSearchParams(c.body!).get("message")!) as { msgtype: string }).msgtype);
      assert.deepEqual(sentPayloadsAfterFail1, ["sscard", "action_card"]);

      // 3. sscard + action_card 均失败降级 markdown
      failActionCard = true;
      await adapter.sendText({
        chatId: "user:u1",
        text: "普通回退正文",
        card: { kind: "notice", title: "通知", actionUrl: "paseo://h/srv1" },
      });
      const sentPayloadsAfterFail2 = calls
        .filter((c) => c.url.includes("/v1/single/message/send"))
        .slice(-3)
        .map((c) => (JSON.parse(new URLSearchParams(c.body!).get("message")!) as { msgtype: string }).msgtype);
      assert.deepEqual(sentPayloadsAfterFail2, ["sscard", "action_card", "markdown"]);

      // 3b. 无 actionUrl 时跳过非法 action_card（防止知音楼 code=10003），直接从 sscard 降级 markdown
      failActionCard = false;
      await adapter.sendText({
        chatId: "user:u1",
        text: "无跳转链接通知",
        card: { kind: "notice", title: "纯文本卡片" },
      });
      const sentPayloadsNoJump = calls
        .filter((c) => c.url.includes("/v1/single/message/send"))
        .slice(-2)
        .map((c) => (JSON.parse(new URLSearchParams(c.body!).get("message")!) as { msgtype: string }).msgtype);
      assert.deepEqual(sentPayloadsNoJump, ["sscard", "markdown"]);

      // 4. 普通回复中夹带远程与本地 Markdown 图片：自动拆离为独立 image 消息
      const localImg = join(root, "chart.png");
      await writeFile(localImg, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
      const beforeCount = calls.filter((c) => c.url.includes("/v1/single/message/send")).length;
      await adapter.sendText({
        chatId: "user:u1",
        text: `图表如下：\n\n![远端图](https://cdn.example.com/a.png)\n![本地图](${localImg})`,
      });
      const newSends = calls
        .filter((c) => c.url.includes("/v1/single/message/send"))
        .slice(beforeCount)
        .map((c) => JSON.parse(new URLSearchParams(c.body!).get("message")!) as { msgtype: string; markdown?: { text: string }; image?: { url: string } });
      assert.equal(newSends.length, 3);
      assert.equal(newSends[0]!.msgtype, "markdown");
      assert.equal(newSends[0]!.markdown?.text, "图表如下：");
      assert.equal(newSends[1]!.msgtype, "image");
      assert.equal(newSends[1]!.image?.url, "https://cdn.example.com/a.png");
      assert.equal(newSends[2]!.msgtype, "image");
      assert.ok(newSends[2]!.image?.url.endsWith("chart.png"));
      assert.equal(cosUploads.length, 1);
    },
  );
});

test("YachAdapter.streamContent 实时增量推流 + streamFinish 仅补尾段并拆发图片", async () => {
  const calls: Array<{ url: string; method: string; body: string | null }> = [];
  const fetchImpl = makeDefaultFetch(calls);

  await withAdapter({ fetchImpl }, async ({ adapter }) => {
    await adapter.start();
    assert.equal(adapter.capabilities.streamFullMessage, true);

    const { streamId } = await adapter.streamStart!("user:u2001");
    await adapter.streamContent!(streamId, "第一段内容", "第一段内容");
    await adapter.streamContent!(streamId, "，第二段内容", "第一段内容，第二段内容");

    const finalText = "第一段内容，第二段内容，收尾总结。\n\n![示意图](https://cdn.example.com/flow.png)";
    const res = await adapter.streamFinish!(streamId, finalText);
    assert.equal(res.messageId, "card-1");

    const pushes = calls
      .filter((c) => c.url.includes("/openapi/v2/msg_content/push"))
      .map((c) => (JSON.parse(c.body!) as { msg_content: string }).msg_content);
    assert.deepEqual(pushes, [
      "第一段内容",
      "，第二段内容",
      "，收尾总结。",
    ]);
    assert.equal(pushes.join("").includes("!["), false, "流式卡片中不得残留未拆离的原始 Markdown 图片语法");

    // 流式结束后应自动把引用到的图片再以原生 image 补发一条
    const imageSends = calls
      .filter((c) => c.url.includes("/v1/single/message/send"))
      .map((c) => JSON.parse(new URLSearchParams(c.body!).get("message")!) as { msgtype: string; image?: { url: string } });
    assert.equal(imageSends.length, 1);
    assert.equal(imageSends[0]!.msgtype, "image");
    assert.equal(imageSends[0]!.image?.url, "https://cdn.example.com/flow.png");
  });
});

test("prepareOutboundImages 与 findPendingImageTokenStart：托管本地图片、清理裂图与流式分片缓冲", async () => {
  assert.equal(findPendingImageTokenStart("正文如下\n![截图](/tmp/a"), 5);
  assert.equal(findPendingImageTokenStart("正文如下\n![截图](/tmp/a.png)"), -1);
  assert.equal(findPendingImageTokenStart("正文 <img src=\"/tmp/a"), 3);
  assert.equal(findPendingImageTokenStart("正文 <img src=\"/tmp/a.png\">"), -1);

  const demoDesktopPath = ["/home", "alice", "space", "desktop.png"].join("/");
  const raw = [
    "实拍验收：",
    `![桌面 1440px](${demoDesktopPath})`,
    "![Image]([REDACTED:host-path])",
    '<img src="data:image/png;base64,iVBORw0KGgo=" alt="内嵌图" />',
  ].join("\n");

  const hostedCalls: string[] = [];
  const res = await prepareOutboundImages(raw, {
    mediaPublisher: {
      active: true,
      async publishFile(localPath) {
        hostedCalls.push(localPath);
        return {
          id: "abc123",
          filename: "abc123.png",
          url: "https://gateway.example.com/p/paseo-bot/media/abc123.png",
          contentType: "image/png",
          size: 128,
          expiresAt: Date.now() + 60_000,
        };
      },
      async publishDataUri() {
        return {
          id: "def456",
          filename: "def456.png",
          url: "https://gateway.example.com/p/paseo-bot/media/def456.png",
          contentType: "image/png",
          size: 64,
          expiresAt: Date.now() + 60_000,
        };
      },
    },
    replaceInlineWithLink: true,
    stripUnresolved: true,
  });

  assert.deepEqual(hostedCalls, [demoDesktopPath]);
  assert.equal(res.images.length, 2);
  assert.equal(res.images[0]!.hostedUrl, "https://gateway.example.com/p/paseo-bot/media/abc123.png");
  assert.equal(res.images[1]!.kind, "data");
  assert.ok(res.text.includes("🖼️ [桌面 1440px](https://gateway.example.com/p/paseo-bot/media/abc123.png)"));
  assert.ok(res.text.includes("🖼️ [内嵌图](https://gateway.example.com/p/paseo-bot/media/def456.png)"));
  assert.equal(res.text.includes("REDACTED:host-path"), false);
  assert.equal(res.text.includes("!["), false);
  assert.equal(res.text.includes("<img"), false);
});

test("YachAdapter.updateCard 私聊调用 /normal/message/sscard/update，群聊发送简洁文本状态回执", async () => {
  const calls: Array<{ url: string; method: string; body: string | null }> = [];
  const fetchImpl = makeDefaultFetch(calls, {
    onCall: (url) => {
      if (url.includes("/normal/message/sscard/update")) {
        return jsonResponse({ code: 200, msg: "", obj: {} });
      }
      return null;
    },
  });

  await withAdapter({ fetchImpl }, async ({ adapter }) => {
    await adapter.start();
    await adapter.updateCard!("100000000000000017", "user:user_demo_1", "已批准执行", {
      kind: "notice",
      title: "✅ 已批准执行",
    });
    // 群聊不支持原地更新 sscard，但必须发送简洁文本状态回执确保操作有反馈
    await adapter.updateCard!("100000000000000018", "group:group_demo_1", "审批已通过", {
      kind: "notice",
      title: "已确认审批",
    });
    const updates = calls.filter((c) => c.url.includes("/normal/message/sscard/update"));
    assert.equal(updates.length, 1);
    const params = new URLSearchParams(updates[0]!.body!);
    assert.equal(params.get("msg_id"), "100000000000000017");
    assert.equal(params.get("to_id"), "user_demo_1");
    assert.equal(params.get("conversation_type"), "1");
    const msg = JSON.parse(params.get("message")!) as { msgtype: string };
    assert.equal(msg.msgtype, "sscard");

    const groupSends = calls.filter((c) => c.url.includes("/group/robot/message/send"));
    assert.equal(groupSends.length, 1);
    const groupParams = new URLSearchParams(groupSends[0]!.body!);
    assert.equal(groupParams.get("group_id"), "group_demo_1");
    const groupMsg = JSON.parse(groupParams.get("message")!) as { msgtype: string; text?: { content: string } };
    assert.equal(groupMsg.msgtype, "text");
    assert.equal(groupMsg.text?.content, "✅ 已确认审批");
  });
});

test("YachAdapter.updateCard 遇 170013 未授权自动回退发送精简确认卡且不抛出异常", async () => {
  const calls: Array<{ url: string; method: string; body: string | null }> = [];
  const fetchImpl = makeDefaultFetch(calls, {
    onCall: (url) => {
      if (url.includes("/normal/message/sscard/update")) {
        return jsonResponse({ code: 170013, msg: "应用未授权" });
      }
      return null;
    },
  });

  await withAdapter({ fetchImpl }, async ({ adapter }) => {
    await adapter.start();
    await adapter.updateCard!("100000000000000017", "user:u1", "已批准本次工具执行", {
      kind: "notice",
      title: "✅ 已批准执行",
    });
    const updates = calls.filter((c) => c.url.includes("/normal/message/sscard/update"));
    const sends = calls.filter((c) => c.url.includes("/v1/single/message/send"));
    assert.equal(updates.length, 1);
    assert.equal(sends.length, 1);
    const sent = JSON.parse(new URLSearchParams(sends[0]!.body!).get("message")!) as { msgtype: string };
    assert.equal(sent.msgtype, "sscard");
  });
});

test("YachAdapter 卡片路由按形态优先使用原生 action_card / link，互动回调卡走 sscard", async () => {
  const calls: Array<{ url: string; method: string; body: string | null }> = [];
  const fetchImpl = makeDefaultFetch(calls);

  await withAdapter({ fetchImpl }, async ({ adapter }) => {
    await adapter.start();

    // 1. 带封面图的统计报告卡（或显式 style=action_card）优先走原生 action_card
    await adapter.sendText({
      chatId: "group:g1",
      text: "UV 488，PV 11,044",
      card: {
        kind: "notice",
        style: "action_card",
        title: "数据日报",
        coverImageUrl: "https://gateway.example.com/p/paseo-bot/media/a1.png",
        actionUrl: "https://gateway.example.com/report/demo",
        actionLabel: "查看完整报告",
      },
    });
    const send1 = JSON.parse(
      new URLSearchParams(calls.filter((c) => c.url.includes("/group/robot/message/send")).at(-1)!.body!).get("message")!,
    ) as { msgtype: string; action_card?: { image?: string; single_url?: string } };
    assert.equal(send1.msgtype, "action_card");
    assert.equal(send1.action_card?.image, "https://gateway.example.com/p/paseo-bot/media/a1.png");
    assert.ok(send1.action_card?.single_url?.includes("pc_slide=true"));

    // 2. 显式 style=link 且有封面与跳转地址时，走原生 link 卡片
    await adapter.sendText({
      chatId: "group:g1",
      text: "精简报告摘要",
      card: {
        kind: "notice",
        style: "link",
        title: "日报链接卡",
        coverImageUrl: "https://gateway.example.com/p/paseo-bot/media/a1.png",
        actionUrl: "https://gateway.example.com/report/demo",
      },
    });
    const send2 = JSON.parse(
      new URLSearchParams(calls.filter((c) => c.url.includes("/group/robot/message/send")).at(-1)!.body!).get("message")!,
    ) as { msgtype: string; link?: { pic_url: string; message_url: string } };
    assert.equal(send2.msgtype, "link");
    assert.equal(send2.link?.pic_url, "https://gateway.example.com/p/paseo-bot/media/a1.png");
    assert.equal(
      send2.link?.message_url,
      toYachWebviewUrl("https://gateway.example.com/report/demo", { pcSlide: true }),
    );

    // 3. 带交互回调按钮（HITL）的卡片必须走 sscard
    await adapter.sendText({
      chatId: "user:u1",
      text: "需要确认操作",
      card: {
        kind: "question",
        style: "action_card",
        title: "操作审批",
        coverImageUrl: "https://gateway.example.com/p/paseo-bot/media/a1.png",
        actions: [
          {
            id: "approve",
            label: "允许",
            callbackUrl: "https://gateway.example.com/p/paseo-bot/yach/action",
            extra: "tok-1",
          },
        ],
      },
    });
    const send3 = JSON.parse(
      new URLSearchParams(calls.filter((c) => c.url.includes("/v1/single/message/send")).at(-1)!.body!).get("message")!,
    ) as { msgtype: string };
    assert.equal(send3.msgtype, "sscard");
  });
});

test("YachAdapter.sendMedia 与 deliverCollectedImages 遇 COS 170012 自动回退公网图片地址并缓存拒绝状态", async () => {
  const calls: Array<{ url: string; method: string; body: string | null }> = [];
  let cosAuthCalls = 0;
  const fetchImpl = makeDefaultFetch(calls, {
    onCall: (url) => {
      if (url.includes("/open/sts/get")) {
        cosAuthCalls += 1;
        return jsonResponse({ code: 170012, msg: "应用无权限访问当前接口" });
      }
      return null;
    },
  });

  await withAdapter({ fetchImpl }, async ({ adapter, root }) => {
    await adapter.start();
    const img1 = join(root, "chart-1.png");
    const img2 = join(root, "chart-2.png");
    await writeFile(img1, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    await writeFile(img2, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));

    const sentCount = await deliverCollectedImages(
      adapter,
      { chatId: "group:g1" },
      [
        {
          alt: "图1",
          source: img1,
          kind: "local",
          hostedUrl: "https://gateway.example.com/p/paseo-bot/media/11111111111111111111111111111111.png",
        },
        {
          alt: "图2",
          source: img2,
          kind: "local",
          hostedUrl: "https://gateway.example.com/p/paseo-bot/media/22222222222222222222222222222222.png",
        },
      ],
    );

    assert.equal(sentCount, 2);
    // 第一次尝试 COS 命中 170012 后缓存状态，第二张图直接走公网链接，不再重复报错
    assert.equal(cosAuthCalls, 1);
    const groupSends = calls
      .filter((c) => c.url.includes("/group/robot/message/send"))
      .map((c) => JSON.parse(new URLSearchParams(c.body!).get("message")!) as { msgtype: string; image?: { url: string } });
    assert.equal(groupSends.length, 2);
    assert.equal(groupSends[0]?.msgtype, "image");
    assert.equal(groupSends[0]?.image?.url, "https://gateway.example.com/p/paseo-bot/media/11111111111111111111111111111111.png");
    assert.equal(groupSends[1]?.image?.url, "https://gateway.example.com/p/paseo-bot/media/22222222222222222222222222222222.png");
  });
});

test("YachAdapter.sendMedia 遇 20007 外链图拒收时降级带 single_url 的合法 action_card 并缓存状态", async () => {
  const calls: Array<{ url: string; method: string; body: string | null }> = [];
  const fetchImpl = makeDefaultFetch(calls, {
    onCall: (url, init) => {
      if (url.includes("/open/sts/get")) {
        return jsonResponse({ code: 170012, msg: "应用无权限访问当前接口" });
      }
      if (url.includes("/group/robot/message/send") && typeof init?.body === "string") {
        const msg = JSON.parse(new URLSearchParams(init.body).get("message") || "{}") as { msgtype?: string };
        if (msg.msgtype === "image") {
          return jsonResponse({ code: 20007, msg: "拉取用户信息失败" });
        }
      }
      return null;
    },
  });

  await withAdapter({ fetchImpl }, async ({ adapter, root }) => {
    await adapter.start();
    const img1 = join(root, "a.png");
    const img2 = join(root, "b.png");
    await writeFile(img1, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    await writeFile(img2, Buffer.from([0x89, 0x50, 0x4e, 0x47]));

    await adapter.sendMedia!({
      chatId: "group:g1",
      kind: "image",
      path: img1,
      url: "https://gateway.example.com/p/paseo-bot/media/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.png",
    });
    await adapter.sendMedia!({
      chatId: "group:g1",
      kind: "image",
      path: img2,
      url: "https://gateway.example.com/p/paseo-bot/media/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.png",
    });

    const sends = calls
      .filter((c) => c.url.includes("/group/robot/message/send"))
      .map(
        (c) =>
          JSON.parse(new URLSearchParams(c.body!).get("message")!) as {
            msgtype: string;
            action_card?: { image?: string; single_url?: string; single_title?: string };
          },
      );
    // 第 1 张尝试 image 被 20007 拒绝后立即发带 single_url 的合法 action_card；第 2 张命中缓存直接发 action_card
    assert.deepEqual(
      sends.map((s) => s.msgtype),
      ["image", "action_card", "action_card"],
    );
    assert.equal(sends[1]?.action_card?.image, "https://gateway.example.com/p/paseo-bot/media/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.png");
    assert.ok(sends[1]?.action_card?.single_url?.includes("pc_slide=true"));
    assert.equal(sends[2]?.action_card?.image, "https://gateway.example.com/p/paseo-bot/media/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.png");
  });
});

test("YachAdapter 入站引用图片消息（replyMsgType=image）自动下载参考图并填入 media 附件", async () => {
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const calls: Array<{ url: string; method: string; body: string | null }> = [];
  const fetchImpl = makeDefaultFetch(calls, {
    onCall: (url) => {
      if (url === "https://cdn.example.com/beaver-ref.png") {
        return new Response(pngBytes, { status: 200, headers: { "Content-Type": "image/png" } });
      }
      return null;
    },
  });

  await withAdapter({ fetchImpl }, async ({ adapter, channel, messages }) => {
    await adapter.start();
    channel.emit("recvMsg", {
      data: {
        msgtype: "reply",
        content: "@示例助手 参考这个风格再来 4 张",
        chatbotUserName: "示例助手",
        conversationType: "2",
        conversationId: aesEncrypt("group_demo_2001", APP_KEY),
        senderId: aesEncrypt("u_tester", APP_KEY),
        senderNick: "测试同学",
        msgId: aesEncrypt("100000000000000099", APP_KEY),
        createAt: String(Date.now()),
        replyMsgType: "image",
        replyMsgId: aesEncrypt("100000000000000088", APP_KEY),
        replyContent: "https://cdn.example.com/beaver-ref.png",
      },
    });
    await new Promise((r) => setTimeout(r, 80));

    assert.equal(messages.length, 1);
    const msg = messages[0]!;
    assert.equal(msg.text, "参考这个风格再来 4 张");
    assert.equal(msg.replyTo?.text, "[引用图片]");
    assert.equal(msg.replyTo?.id, "100000000000000088");
    assert.equal(msg.media?.length, 1);
    assert.equal(msg.media?.[0]?.kind, "image");
    assert.deepEqual(await readFile(msg.media![0]!.path), pngBytes);
  });
});

// ------------------------------------------------------------------ 统一错误分类器与幂等目标地址归一化

test("normalizeChannelTarget 与 isGroupTarget：四渠道全量规则与严格幂等性", () => {
  const cases: Array<[string, string | null | undefined, string | null]> = [
    // 空值、playground、残缺裸前缀
    ["yach", "", null],
    ["yach", "   ", null],
    ["yach", null, null],
    ["yach", undefined, null],
    ["yach", "playground:main", null],
    ["yach", "user", null],
    ["yach", "group", null],
    ["yach", "c2c", null],
    ["yach", "dm", null],
    ["yach", "user:", null],
    ["yach", "group:", null],
    ["yach", "c2c:", null],
    ["yach", "dm:", null],
    ["yach", "group:group:", null],
    ["yach", "dm:user:", null],

    // yach：group:group:<id> → group:<id> 且绝不二次剥离 group:
    ["yach", "group:group:group_demo_1", "group:group_demo_1"],
    ["yach", "group:group:group_demo_1:thread_9", "group:group_demo_1"],
    ["yach", "group:group_demo_1", "group:group_demo_1"],
    ["yach", "group:group_demo_1:extra", "group:group_demo_1"],
    ["yach", "dm:user:user_demo_1", "user:user_demo_1"],
    ["yach", "dm:user:user_demo_1:thread_2", "user:user_demo_1"],
    ["yach", "user:user_demo_1", "user:user_demo_1"],
    ["yach", "dm:user_demo_1", "user:user_demo_1"],
    ["yach", "user_demo_plain", "user_demo_plain"],

    // qq
    ["qq", "group:group:qq_grp_1", "group:qq_grp_1"],
    ["qq", "group:group:qq_grp_1:sub", "group:qq_grp_1"],
    ["qq", "group:qq_grp_1", "group:qq_grp_1"],
    ["qq", "dm:c2c:qq_user_1", "c2c:qq_user_1"],
    ["qq", "dm:c2c:qq_user_1:sub", "c2c:qq_user_1"],
    ["qq", "c2c:qq_user_1", "c2c:qq_user_1"],
    ["qq", "dm:qq_openid_1", "qq_openid_1"],
    ["qq", "qq_openid_1", "qq_openid_1"],

    // feishu（剥外层 dm:/group: 与 :omt_ 话题后缀）
    ["feishu", "group:oc_demo_1:omt_123", "oc_demo_1"],
    ["feishu", "dm:ou_demo_1:omt_456", "ou_demo_1"],
    ["feishu", "oc_demo_1:omt_123", "oc_demo_1"],
    ["feishu", "group:oc_demo_1", "oc_demo_1"],
    ["feishu", "dm:ou_demo_1", "ou_demo_1"],
    ["feishu", "oc_demo_1", "oc_demo_1"],

    // weixin
    ["weixin", "dm:wx_user_demo_1@im.wechat", "wx_user_demo_1@im.wechat"],
    ["weixin", "group:wx_grp_demo_1@chatroom", "wx_grp_demo_1@chatroom"],
    ["weixin", "wx_user_demo_1@im.wechat", "wx_user_demo_1@im.wechat"],

    // internal / 其他
    ["internal", "group:group:space_grp_1", "group:space_grp_1"],
    ["internal", "dm:user:space_u_1", "user:space_u_1"],
    ["internal", "dm:c2c:space_c_1", "c2c:space_c_1"],
    ["internal", "dm:space_plain_1", "space_plain_1"],
    ["internal", "group:space_grp_1", "group:space_grp_1"],
  ];

  for (const [channel, input, expected] of cases) {
    const first = normalizeChannelTarget(channel, input);
    assert.equal(first, expected, `normalizeChannelTarget(${channel}, ${String(input)})`);
    // 严格幂等性断言：f(f(x)) === f(x)
    const second = normalizeChannelTarget(channel, first);
    assert.equal(second, first, `idempotency failed for (${channel}, ${String(input)} -> ${String(first)})`);
  }

  assert.equal(isGroupTarget("yach", "group:group_demo_1"), true);
  assert.equal(isGroupTarget("yach", "user:user_demo_1"), false);
  assert.equal(isGroupTarget("qq", "group:qq_grp_1"), true);
  assert.equal(isGroupTarget("qq", "c2c:qq_user_1"), false);
  assert.equal(isGroupTarget("feishu", "group:oc_demo_1"), true);
  assert.equal(isGroupTarget("feishu", "oc_demo_1"), false);
});

test("classifyDeliveryError：覆盖 Yach/Weixin/QQ/Feishu/通用错误分类", () => {
  // Yach
  const y50001 = classifyDeliveryError(
    "yach",
    new YachApiError("知音楼发送消息失败（code=50001: user not found）", {
      endpoint: "/v1/single/message/send",
      code: 50001,
      httpStatus: 200,
    }),
  );
  assert.equal(y50001.errorClass, "PERMANENT");
  assert.equal(y50001.code, "50001");
  assert.ok(y50001.playbookHint.includes("群"));

  assert.equal(
    classifyDeliveryError(
      "yach",
      new YachApiError("知音楼发送消息失败（code=50002: group not found）", {
        endpoint: "/group/robot/message/send",
        code: 50002,
      }),
    ).errorClass,
    "PERMANENT",
  );
  assert.equal(
    classifyDeliveryError(
      "yach",
      new YachApiError("知音楼发送消息失败（code=10003: invalid card）", {
        endpoint: "/v1/single/message/send",
        code: 10003,
      }),
    ).errorClass,
    "FORMAT_UNSUPPORTED",
  );
  assert.equal(
    classifyDeliveryError(
      "yach",
      new YachApiError("知音楼发送消息失败（code=20007: 拉取用户信息失败）", {
        endpoint: "/group/robot/message/send",
        code: 20007,
      }),
    ).errorClass,
    "FORMAT_UNSUPPORTED",
  );
  assert.equal(
    classifyDeliveryError(
      "yach",
      new YachApiError("知音楼获取上传凭证失败（code=170012: 应用无权限）", {
        endpoint: "/open/sts/get",
        code: 170012,
      }),
    ).errorClass,
    "PERMANENT",
  );
  assert.equal(
    classifyDeliveryError(
      "yach",
      new YachApiError("知音楼发送消息失败（code=40001: invalid access_token）", {
        endpoint: "/v1/single/message/send",
        code: 40001,
      }),
    ).errorClass,
    "AUTH_REFRESHABLE",
  );
  assert.equal(
    classifyDeliveryError("yach", new Error("access_token 已过期，请重新获取")).errorClass,
    "AUTH_REFRESHABLE",
  );

  const y429 = classifyDeliveryError(
    "yach",
    new YachApiError("知音楼接口 /v1/single/message/send 返回 HTTP 429", {
      endpoint: "/v1/single/message/send",
      httpStatus: 429,
      retryAfterMs: 2500,
    }),
  );
  assert.equal(y429.errorClass, "TRANSIENT");
  assert.equal(y429.retryAfterMs, 2500);

  assert.equal(
    classifyDeliveryError(
      "yach",
      new YachApiError("知音楼接口 /v1/single/message/send 返回 HTTP 503", {
        endpoint: "/v1/single/message/send",
        httpStatus: 503,
      }),
    ).errorClass,
    "TRANSIENT",
  );
  assert.equal(
    classifyDeliveryError("yach", new UserFacingError("无法连接知音楼 OAPI（/v1/single/message/send）：fetch failed")).errorClass,
    "TRANSIENT",
  );
  assert.equal(
    classifyDeliveryError(
      "yach",
      new YachApiError("知音楼接口 /v1/single/message/send 返回 HTTP 403", {
        endpoint: "/v1/single/message/send",
        httpStatus: 403,
      }),
    ).errorClass,
    "PERMANENT",
  );

  // Weixin
  const wxStale = classifyDeliveryError("weixin", Object.assign(new Error("微信凭据已失效，请重新扫码配对"), { code: "stale-token", providerCode: "-14" }));
  assert.equal(wxStale.errorClass, "PERMANENT");
  assert.ok(wxStale.playbookHint.includes("重新扫码"));

  const wxWin = classifyDeliveryError("weixin", Object.assign(new Error("微信服务拒绝了回复消息。"), { code: "send-rejected" }));
  assert.equal(wxWin.errorClass, "PERMANENT");
  assert.ok(wxWin.playbookHint.includes("24 小时"));

  assert.equal(
    classifyDeliveryError("weixin", Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:443"), { code: "ECONNREFUSED" })).errorClass,
    "TRANSIENT",
  );
  assert.equal(
    classifyDeliveryError("weixin", Object.assign(new Error("微信服务请求超时。"), { code: "timeout" })).errorClass,
    "AMBIGUOUS",
  );

  // QQ
  assert.equal(classifyDeliveryError("qq", new Error("msg_id 过期，被动回复超次")).errorClass, "PERMANENT");
  assert.equal(classifyDeliveryError("qq", new Error("code=50002 rate limit")).errorClass, "TRANSIENT");

  // Feishu
  assert.equal(classifyDeliveryError("feishu", new Error("code=230099 message too long")).errorClass, "FORMAT_UNSUPPORTED");
  assert.equal(classifyDeliveryError("feishu", new Error("invalid receive_id")).errorClass, "PERMANENT");
  assert.equal(classifyDeliveryError("feishu", new Error("HTTP 502 bad gateway")).errorClass, "TRANSIENT");

  // 通用
  assert.equal(classifyDeliveryError("internal", new Error("channel_not_ready: 尚未启动")).errorClass, "TRANSIENT");
});

// ------------------------------------------------------------------ Yach 协议加固测试

test("YachAdapter 50001 零降级短路：富卡片/markdown/图片/updateCard/streamStart 仅发 1 次即抛出", async () => {
  const calls: Array<{ url: string; method: string; body: string | null }> = [];
  const fetchImpl = makeDefaultFetch(calls, {
    onCall: (url) => {
      if (url.includes("/v1/single/message/send")) {
        return jsonResponse({ code: 50001, msg: "user not exist" });
      }
      if (url.includes("/normal/message/sscard/update")) {
        return jsonResponse({ code: 50001, msg: "user not exist" });
      }
      if (url.includes("/openapi/v2/msg_card/create")) {
        return jsonResponse({ code: 50001, msg: "user not exist" });
      }
      return null;
    },
  });

  await withAdapter({ fetchImpl }, async ({ adapter }) => {
    await adapter.start();

    // 1. 富卡片发送遇 50001 严禁降级 4 次，必须只调用 1 次发送接口！
    const beforeCard = calls.filter((c) => c.url.includes("/v1/single/message/send")).length;
    await assert.rejects(
      () =>
        adapter.sendText({
          chatId: "user:user_demo_missing",
          text: "定时任务提醒",
          card: { kind: "reminder", title: "站会提醒", actionUrl: "https://example.com/demo" },
        }),
      (err) => err instanceof YachApiError && err.code === 50001,
    );
    assert.equal(calls.filter((c) => c.url.includes("/v1/single/message/send")).length - beforeCard, 1);

    // 2. markdown 发送遇 50001 严禁回退 text
    const beforeMd = calls.filter((c) => c.url.includes("/v1/single/message/send")).length;
    await assert.rejects(
      () => adapter.sendText({ chatId: "user:user_demo_missing", text: "**hello**" }),
      (err) => err instanceof YachApiError && err.code === 50001,
    );
    assert.equal(calls.filter((c) => c.url.includes("/v1/single/message/send")).length - beforeMd, 1);

    // 3. sendMedia 外链图遇 50001 严禁降级封面卡
    const beforeMedia = calls.filter((c) => c.url.includes("/v1/single/message/send")).length;
    await assert.rejects(
      () =>
        adapter.sendMedia!({
          chatId: "user:user_demo_missing",
          kind: "image",
          path: "",
          url: "https://gateway.example.com/p/paseo-bot/media/demo.png",
        }),
      (err) => err instanceof YachApiError && err.code === 50001,
    );
    assert.equal(calls.filter((c) => c.url.includes("/v1/single/message/send")).length - beforeMedia, 1);

    // 4. updateCard 遇 50001 严禁补发回执卡
    const beforeUpdateSend = calls.filter((c) => c.url.includes("/v1/single/message/send")).length;
    await assert.rejects(
      () =>
        adapter.updateCard!("100000000000000017", "user:user_demo_missing", "已处理", {
          kind: "notice",
          title: "✅ 已处理",
        }),
      (err) => err instanceof YachApiError && err.code === 50001,
    );
    assert.equal(calls.filter((c) => c.url.includes("/v1/single/message/send")).length, beforeUpdateSend);

    // 5. streamStart 遇 PERMANENT（50001）直接抛出，不再静默标 broken 空转
    await assert.rejects(
      () => adapter.streamStart!("user:user_demo_missing"),
      (err) => err instanceof YachApiError && err.code === 50001,
    );
  });
});

test("YachApiClient：Token 提前失效自动强刷重试 1 次、相对过期时间兼容与 64 位 msgId 保真", async () => {
  let now = 1_700_000_000_000;
  let tokenSeq = 0;
  const sendTokens: string[] = [];

  const api = new YachApiClient({
    appKey: APP_KEY,
    appSecret: APP_SECRET,
    now: () => now,
    fetchImpl: async (url) => {
      if (url.includes("/gettoken")) {
        tokenSeq += 1;
        // 返回相对秒数 7200（< 1_000_000_000）
        return jsonResponse({ code: 200, obj: { access_token: `tok-${tokenSeq}`, expired_time: 7200 } });
      }
      if (url.includes("/v1/single/message/send")) {
        const parsed = new URL(url);
        const tok = parsed.searchParams.get("access_token") ?? "";
        sendTokens.push(tok);
        if (tok === "tok-1") {
          return jsonResponse({ code: 40001, msg: "invalid access_token" });
        }
        // 返回超出 Number.MAX_SAFE_INTEGER 的 64 位整数 msgId
        return new Response('{"code":200,"msg":"","obj":{"msgId":100000000000000019}}', {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return jsonResponse({ code: 404, msg: "not found" }, 404);
    },
  });

  // 相对过期时间 7200s 应正确缓存（60 分钟内无需重复拉取）
  assert.equal(await api.getAccessToken(), "tok-1");
  now += 60 * 60_000;
  assert.equal(await api.getAccessToken(), "tok-1");
  assert.equal(tokenSeq, 1);

  // 服务端提前使 tok-1 失效（40001）→ 清缓存强刷 tok-2 并原地重试 1 次成功
  const msgId = await api.sendMessage({
    toId: "user_demo_1",
    conversationType: "1",
    payload: { msgtype: "text", text: { content: "hi" } },
  });
  assert.equal(tokenSeq, 2);
  assert.deepEqual(sendTokens, ["tok-1", "tok-2"]);
  assert.equal(msgId, "100000000000000019");
});

test("clampText 与 toYachWebviewUrl：Emoji 码点安全截断、yach:// 补齐 pc_slide 与超长 URL 省略 browser_url", () => {
  const loneSurrogateRe = /(?:^|[^\uD800-\uDBFF])[\uDC00-\uDFFF]|[\uD800-\uDBFF](?:$|[^\uDC00-\uDFFF])/;
  const samples = [
    "🗓️⏰🚨🎨日报通知测试超长标题内容",
    "aaaaaaa🎨🚨🗓️⏰测试截断边界",
    "🎨".repeat(25),
    "前缀🗓️后缀",
  ];
  for (const sample of samples) {
    for (const maxChars of [1, 2, 5, 8, 9, 10, 12]) {
      const clamped = clampText(sample, maxChars);
      assert.equal(clamped.isWellFormed(), true, `isWellFormed failed for sample=${sample} max=${maxChars}`);
      assert.equal(loneSurrogateRe.test(clamped), false, `lone surrogate detected for sample=${sample} max=${maxChars}`);
      assert.ok(Array.from(clamped).length <= maxChars);
      assert.equal(JSON.parse(JSON.stringify({ t: clamped })).t, clamped);
    }
  }

  // yach:// 显式要求 pcSlide 时补齐 pc_slide=true，已有则不重复追加
  assert.equal(
    toYachWebviewUrl("yach://yach.zhiyinlou.com/session/webview?url=https%3A%2F%2Fexample.com", { pcSlide: true }),
    "yach://yach.zhiyinlou.com/session/webview?url=https%3A%2F%2Fexample.com&pc_slide=true",
  );
  assert.equal(
    toYachWebviewUrl("yach://already/wrapped", { pcSlide: true }),
    "yach://already/wrapped?pc_slide=true",
  );
  assert.equal(
    toYachWebviewUrl("yach://yach.zhiyinlou.com/session/webview?url=x&pc_slide=false", { pcSlide: true }),
    "yach://yach.zhiyinlou.com/session/webview?url=x&pc_slide=false",
  );

  // 超长 URL 附加 browser_url 会超过 1800 字符时，省略重复 browser_url
  const longUrl = `https://report.example.com/view?token=${"a".repeat(950)}`;
  const wrappedLong = toYachWebviewUrl(longUrl, { pcSlide: true, browserUrl: true });
  assert.ok(wrappedLong.includes("pc_slide=true"));
  assert.equal(wrappedLong.includes("browser_url="), false);
  assert.ok(wrappedLong.length <= 1800);
});

test("NET_STATUS_DISCONNECTED 立即触发 onError、断流仅补尾段不复读、COS 拒绝 30 分钟 TTL 与 replyToId 精确匹配", async () => {
  let now = 1_700_000_000_000;
  const calls: Array<{ url: string; method: string; body: string | null }> = [];
  let pushCallCount = 0;
  let cosCalls = 0;
  let cosDeny = true;

  const fetchImpl = makeDefaultFetch(calls, {
    onCall: (url) => {
      if (url.includes("/openapi/v2/msg_content/push")) {
        pushCallCount += 1;
        if (pushCallCount === 2) {
          return jsonResponse({ code: 500, msg: "stream push failed mid-way" });
        }
      }
      if (url.includes("/open/sts/get")) {
        cosCalls += 1;
        if (cosDeny) {
          return jsonResponse({ code: 170012, msg: "应用无权限访问当前接口" });
        }
      }
      return null;
    },
  });

  const cosUploads: CosUploadParams[] = [];
  await withAdapter(
    {
      fetchImpl,
      cosUploadImpl: async (params) => {
        cosUploads.push(params);
      },
      now: () => now,
      reconnectBaseMs: 20,
    },
    async ({ adapter, channel, errors, messages, root }) => {
    await adapter.start();

    // 1. NET_STATUS_DISCONNECTED 必须立刻触发 ctx.onError 消除假在线
    channel.emit("netStatusChange", { netStatus: 1 });
    assert.ok(errors.some((e) => e.message.includes("长连接已断开")));

    // 2. 流式中途断流后，streamFinish 仅补发未推尾段，避免全文复读
    const { streamId } = await adapter.streamStart!("user:user_demo_1");
    await adapter.streamContent!(streamId, "前半段内容", "前半段内容");
    // 第 2 次推送失败触发 broken
    await adapter.streamContent!(streamId, "，中间失败段", "前半段内容，中间失败段");
    await adapter.streamFinish!(streamId, "前半段内容，后半段补齐。");

    const fallbackSends = calls
      .filter((c) => c.url.includes("/v1/single/message/send"))
      .map((c) => JSON.parse(new URLSearchParams(c.body!).get("message")!) as { msgtype: string; markdown?: { text: string } });
    assert.equal(fallbackSends.length, 1);
    assert.equal(fallbackSends[0]?.markdown?.text, "，后半段补齐。");

    // 3. COS 170012 缓存 30 分钟 TTL 到期后自动恢复探测
    const imgPath = join(root, "ttl-test.png");
    await writeFile(imgPath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    await adapter.sendMedia!({
      chatId: "group:group_demo_1",
      kind: "image",
      path: imgPath,
      url: "https://gateway.example.com/p/paseo-bot/media/ttl1.png",
    });
    assert.equal(cosCalls, 1);
    // 10 分钟内命中缓存，不重复探测 COS
    now += 10 * 60_000;
    await adapter.sendMedia!({
      chatId: "group:group_demo_1",
      kind: "image",
      path: imgPath,
      url: "https://gateway.example.com/p/paseo-bot/media/ttl2.png",
    });
    assert.equal(cosCalls, 1);
    // 超过 30 分钟 TTL 后自动恢复探测 COS 并成功上传
    cosDeny = false;
    now += 25 * 60_000;
    await adapter.sendMedia!({
      chatId: "group:group_demo_1",
      kind: "image",
      path: imgPath,
      url: "https://gateway.example.com/p/paseo-bot/media/ttl3.png",
    });
    assert.equal(cosCalls, 2);

    // 4. 入站元信息按 replyToId/messageId 精确匹配（多用户群聊不互相覆盖）
    channel.emit("recvMsg", {
      data: JSON.stringify({
        msgtype: "text",
        content: "@助手 消息A",
        senderId: aesEncrypt("user_demo_a", APP_KEY),
        conversationId: aesEncrypt("group_demo_1", APP_KEY),
        msgId: aesEncrypt("msg-a", APP_KEY),
        msgIdClient: "client-msg-a",
        conversationType: "2",
        createAt: String(now),
      } satisfies YachReceiveMessage),
    });
    channel.emit("recvMsg", {
      data: JSON.stringify({
        msgtype: "text",
        content: "@助手 消息B",
        senderId: aesEncrypt("user_demo_b", APP_KEY),
        conversationId: aesEncrypt("group_demo_1", APP_KEY),
        msgId: aesEncrypt("msg-b", APP_KEY),
        msgIdClient: "client-msg-b",
        conversationType: "2",
        createAt: String(now),
      } satisfies YachReceiveMessage),
    });
    for (let i = 0; i < 30 && messages.length < 2; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    await adapter.addReaction!("msg-a", "group:group_demo_1", "[赞]");
    const exprCall = calls.filter((c) => c.url.includes("/message/expression/add")).at(-1);
    assert.ok(exprCall?.body);
    const exprParams = new URLSearchParams(exprCall.body);
    assert.equal(exprParams.get("from_userid"), "user_demo_a");
    assert.equal(exprParams.get("msg_id"), "client-msg-a");
  });
});

test("YachApiClient：非纯数字 yachMid / msgId / msg_id 完整保留不截断，纯 64 位整数依然保真", async () => {
  const responses = [
    '{"code":200,"msg":"","obj":{"yachMid":"12345abc"}}',
    '{"code":200,"msg":"","obj":{"msgId":"2026-abc"}}',
    '{"code":200,"msg":"","obj":{"yachMid":100000000000000027}}',
  ];
  let sendIdx = 0;
  let createIdx = 0;
  const createResponses = [
    '{"code":200,"msg":"","obj":{"msg_id":"2026-stream-abc"}}',
    '{"code":200,"msg":"","obj":{"msg_id":100000000000000031}}',
  ];

  const api = new YachApiClient({
    appKey: APP_KEY,
    appSecret: APP_SECRET,
    fetchImpl: async (url) => {
      if (url.includes("/gettoken")) {
        return jsonResponse({ code: 200, obj: { access_token: "tok-id-test", expired_time: 7200 } });
      }
      if (url.includes("/v1/single/message/send")) {
        const raw = responses[sendIdx++]!;
        return new Response(raw, { status: 200, headers: { "Content-Type": "application/json" } });
      }
      if (url.includes("/openapi/v2/msg_card/create")) {
        const raw = createResponses[createIdx++]!;
        return new Response(raw, { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return jsonResponse({ code: 404, msg: "not found" }, 404);
    },
  });

  const id1 = await api.sendMessage({
    toId: "user_1",
    conversationType: "1",
    payload: { msgtype: "text", text: { content: "1" } },
  });
  const id2 = await api.sendMessage({
    toId: "user_1",
    conversationType: "1",
    payload: { msgtype: "text", text: { content: "2" } },
  });
  const id3 = await api.sendMessage({
    toId: "user_1",
    conversationType: "1",
    payload: { msgtype: "text", text: { content: "3" } },
  });
  assert.equal(id1, "12345abc");
  assert.equal(id2, "2026-abc");
  assert.equal(id3, "100000000000000027");

  const cardId1 = await api.createStreamCard({ toId: "user_1", sessionType: "1" });
  const cardId2 = await api.createStreamCard({ toId: "user_1", sessionType: "1" });
  assert.equal(cardId1, "2026-stream-abc");
  assert.equal(cardId2, "100000000000000031");
});

test("YachAdapter.streamContent：单次超长内容多分片推送中途失败时，streamFinish 仅补发未推分片不复读已推分片", async () => {
  const calls: Array<{ url: string; method: string; body: string | null }> = [];
  const pushedChunks: string[] = [];
  let pushCallCount = 0;

  const fetchImpl = makeDefaultFetch(calls, {
    onCall: (url, init) => {
      if (url.includes("/openapi/v2/msg_content/push")) {
        pushCallCount += 1;
        const parsed = JSON.parse(String(init?.body ?? "{}")) as { msg_content?: string };
        if (pushCallCount === 2) {
          return jsonResponse({ code: 500, msg: "second chunk failed" });
        }
        if (parsed.msg_content) pushedChunks.push(parsed.msg_content);
        return jsonResponse({ code: 200, msg: "" });
      }
      return null;
    },
  });

  await withAdapter({ fetchImpl }, async ({ adapter }) => {
    await adapter.start();

    // 构造超过 STREAM_PUSH_CHUNK_CHARS (2000) 的单次 delta，强制触发多分片循环
    const part1 = `${"A".repeat(1500)}\n\n`;
    const part2 = `${"B".repeat(1500)}\n\n`;
    const part3 = "收尾结论段。";
    const fullText = `${part1}${part2}${part3}`;

    const { streamId } = await adapter.streamStart!("user:user_demo_1");
    // 单次 streamContent 内会拆成多片：第 1 片成功，第 2 片失败触发 broken
    await adapter.streamContent!(streamId, `${part1}${part2}`, `${part1}${part2}`);
    assert.equal(pushedChunks.length, 1, "应成功推送第 1 片并在第 2 片中止");

    await adapter.streamFinish!(streamId, fullText);

    const fallbackSends = calls
      .filter((c) => c.url.includes("/v1/single/message/send"))
      .map((c) => JSON.parse(new URLSearchParams(c.body!).get("message")!) as { msgtype: string; markdown?: { text: string }; text?: { content: string } });
    assert.equal(fallbackSends.length, 1, "仅应降级补发 1 条未推尾段消息");
    const fallbackBody = fallbackSends[0]?.markdown?.text ?? fallbackSends[0]?.text?.content ?? "";
    assert.equal(
      fallbackBody.includes("A".repeat(1500)),
      false,
      "streamFinish 绝不得复读已在第 1 片推送成功的内容",
    );
    assert.ok(fallbackBody.includes("B".repeat(1500)), "streamFinish 应包含失败的第 2 片内容");
    assert.ok(fallbackBody.includes(part3), "streamFinish 应包含最终尾段");
  });
});

test("loadVendoredSdkSandboxed：真实沙箱加载 tal-msg-sdk（Proxy ws 无只读 CONNECTING 冲突且可正常实例化）", () => {
  const prevDir = process.env.PASEO_PLUGIN_DIR;
  process.env.PASEO_PLUGIN_DIR = process.cwd();
  try {
    const SdkCtor = loadVendoredSdkSandboxed();
    assert.ok(SdkCtor, "应成功从当前仓库加载 vendored tal-msg-sdk");
    assert.equal(typeof SdkCtor, "function");
    assert.equal(typeof SdkCtor.CHANNEL, "number");
    assert.equal(typeof SdkCtor.getVersion?.(), "string");
  } finally {
    if (prevDir === undefined) delete process.env.PASEO_PLUGIN_DIR;
    else process.env.PASEO_PLUGIN_DIR = prevDir;
  }
});
