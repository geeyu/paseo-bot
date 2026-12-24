import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { QQBotInboundMessage, ReplyTarget, StreamSession } from "@tencent-connect/qqbot-nodejs";
import {
  createAdapter,
  definition,
  QqAdapter,
  type QqBotLike,
  type QqConnection,
} from "../../server/channels/qq/index.ts";
import type { AdapterContext } from "../../server/channels/types.ts";
import type { NormalizedMessage } from "../../shared/model.ts";
import { emptyPolicy } from "../../shared/config.ts";
import { imSettings } from "../../shared/settings.ts";

class FakeStreamSession {
  readonly updates: string[] = [];
  completed = false;

  async update(fullText: string): Promise<void> {
    this.updates.push(fullText);
  }

  async complete(): Promise<undefined> {
    this.completed = true;
    return undefined;
  }

  cancel(): void {}
}

class FakeQqBot implements QqBotLike {
  started = false;
  stopped = false;
  failTokenWith?: Error;

  readonly sentTexts: Array<{ target: ReplyTarget; content: string }> = [];
  readonly sentImages: Array<{ target: ReplyTarget; localPath: string; content?: string }> = [];
  readonly sentFiles: Array<{ target: ReplyTarget; localPath: string; fileName?: string; content?: string }> = [];
  readonly typings: ReplyTarget[] = [];
  readonly streams: Array<{ target: ReplyTarget; session: FakeStreamSession }> = [];

  private seq = 0;
  private readonly messageHandlers = new Set<(ctx: unknown, msg: QQBotInboundMessage) => void | Promise<void>>();
  private readonly errorHandlers = new Set<(err: unknown) => void>();

  readonly api = {
    getToken: async (): Promise<string> => {
      if (this.failTokenWith) throw this.failTokenWith;
      return "qq_access_token_demo";
    },
  };

  on(event: "message", handler: (ctx: unknown, msg: QQBotInboundMessage) => void | Promise<void>): this;
  on(event: "error", handler: (err: unknown) => void): this;
  on(
    event: "message" | "error",
    handler: ((ctx: unknown, msg: QQBotInboundMessage) => void | Promise<void>) | ((err: unknown) => void),
  ): this {
    if (event === "message") {
      this.messageHandlers.add(handler as (ctx: unknown, msg: QQBotInboundMessage) => void | Promise<void>);
    } else {
      this.errorHandlers.add(handler as (err: unknown) => void);
    }
    return this;
  }

  async emitMessage(msg: QQBotInboundMessage): Promise<void> {
    for (const fn of this.messageHandlers) await fn({}, msg);
  }

  emitError(err: unknown): void {
    for (const fn of this.errorHandlers) fn(err);
  }

  async start(_signal?: AbortSignal): Promise<void> {
    this.started = true;
  }

  stop(): void {
    this.stopped = true;
  }

  async sendText(target: ReplyTarget, content: string): Promise<{ id?: string }> {
    this.sentTexts.push({ target, content });
    return { id: `qq_out_${++this.seq}` };
  }

  async sendImage(
    target: ReplyTarget,
    source: { localPath: string },
    opts?: { content?: string },
  ): Promise<{ message?: { id?: string } }> {
    this.sentImages.push({ target, localPath: source.localPath, content: opts?.content });
    return { message: { id: `qq_img_${++this.seq}` } };
  }

  async sendFile(
    target: ReplyTarget,
    source: { localPath: string },
    opts?: { fileName?: string; content?: string },
  ): Promise<{ message?: { id?: string } }> {
    this.sentFiles.push({
      target,
      localPath: source.localPath,
      fileName: opts?.fileName,
      content: opts?.content,
    });
    return { message: { id: `qq_file_${++this.seq}` } };
  }

  async sendTyping(target: ReplyTarget): Promise<unknown> {
    this.typings.push(target);
    return undefined;
  }

  openStream(opts: { target: ReplyTarget }): StreamSession {
    const session = new FakeStreamSession();
    this.streams.push({ target: opts.target, session });
    return session as unknown as StreamSession;
  }
}

function makeQqMessage(overrides: Partial<QQBotInboundMessage> = {}): QQBotInboundMessage {
  const base: QQBotInboundMessage = {
    rawEventType: "C2C_MESSAGE_CREATE",
    kind: "c2c",
    senderId: "u_openid_1",
    senderName: "李四",
    author: { id: "u_openid_1", name: "李四", isBot: false },
    content: "你好 QQ",
    messageId: "qq_in_1",
    timestamp: "2026-12-22T12:00:00.000Z",
    replyTarget: { scope: "c2c", targetId: "u_openid_1", msgId: "qq_in_1" },
    raw: {} as QQBotInboundMessage["raw"],
  };
  return { ...base, ...overrides };
}

async function createHarness(options: { appSecret?: string; bot?: FakeQqBot; fetchImpl?: typeof fetch } = {}) {
  const root = await mkdtemp(join(tmpdir(), "paseo-qq-test-"));
  const bot = options.bot ?? new FakeQqBot();
  const inbound: NormalizedMessage[] = [];
  const errors: Error[] = [];
  const ac = new AbortController();

  const config: QqConnection = {
    id: "00000000-0000-4000-8000-000000000002",
    name: "QQ 助手",
    channel: "qq",
    enabled: true,
    appId: "102000111",
    target: null,
    policy: emptyPolicy(),
    bindings: {},
    revision: 1,
  };

  const ctx: AdapterContext<QqConnection> = {
    connectionId: config.id,
    config,
    secrets: options.appSecret === undefined ? { appSecret: "qq_sec_123" } : options.appSecret ? { appSecret: options.appSecret } : {},
    dataDir: root,
    mediaDir: join(root, "media"),
    signal: ac.signal,
    settings: async () => imSettings.schema.parse({}),
    onMessage: (m) => inbound.push(m),
    onGroups: () => {},
    onError: (e) => errors.push(e),
    log: () => {},
  };

  const adapter = createAdapter(ctx, {
    createBot: async () => bot,
    fetchImpl: options.fetchImpl,
  }) as QqAdapter;

  return {
    root,
    bot,
    inbound,
    errors,
    ac,
    adapter,
    cleanup: () => rm(root, { recursive: true, force: true }),
  };
}

const flush = () => new Promise<void>((r) => setTimeout(r, 20));

test("qq definition: 校验 AppID 与 AppSecret 必填", () => {
  assert.throws(() => definition.configure({ appId: "", appSecret: "sec" }), /AppID/);
  assert.throws(() => definition.configure({ appId: "102001", appSecret: "" }), /AppSecret/);
  const ok = definition.configure({ appId: "102001", appSecret: "sec_qq" });
  assert.equal(ok.config.appId, "102001");
  assert.equal(ok.secrets.appSecret, "sec_qq");
});

test("qq adapter: 缺少 AppSecret 时立即失败", async () => {
  const h = await createHarness({ appSecret: "" });
  try {
    await assert.rejects(() => h.adapter.start(), /缺少 QQ AppSecret/);
    assert.equal(h.bot.started, false);
  } finally {
    await h.cleanup();
  }
});

test("qq adapter: 入站 C2C 私聊、群 @ 清洗、机器人回声过滤、去重与附件下载", async () => {
  const fakeFetch: typeof fetch = async () =>
    new Response(Buffer.from("png-bytes"), { status: 200, headers: { "content-type": "image/png" } });
  const h = await createHarness({ fetchImpl: fakeFetch });
  try {
    await h.adapter.start();
    assert.equal(h.bot.started, true);

    // 1. C2C DM with attachment
    await h.bot.emitMessage(
      makeQqMessage({
        messageId: "m_dm_1",
        content: "/status",
        attachments: [{ content_type: "image/png", url: "https://cdn.qq.test/a.png", filename: "a.png" }],
      }),
    );
    // 2. Duplicate ignored
    await h.bot.emitMessage(makeQqMessage({ messageId: "m_dm_1", content: "duplicate" }));
    // 3. Bot echo ignored
    await h.bot.emitMessage(makeQqMessage({ messageId: "m_bot_1", author: { id: "b1", isBot: true }, content: "echo" }));
    // 4. Group @mention stripped cleanly
    await h.bot.emitMessage(
      makeQqMessage({
        rawEventType: "GROUP_AT_MESSAGE_CREATE",
        kind: "group",
        groupOpenid: "grp_open_9",
        content: "<@!102000111>   总结一下今天的进展",
        messageId: "m_grp_1",
        replyTarget: { scope: "group", targetId: "grp_open_9", msgId: "m_grp_1" },
      }),
    );

    assert.equal(h.inbound.length, 2);
    assert.equal(h.inbound[0]?.kind, "dm");
    assert.equal(h.inbound[0]?.trigger.command, true);
    assert.equal(h.inbound[0]?.media?.length, 1);
    assert.equal(await readFile(h.inbound[0]!.media![0]!.path, "utf8"), "png-bytes");

    assert.equal(h.inbound[1]?.kind, "group");
    assert.equal(h.inbound[1]?.chatId, "grp_open_9");
    assert.equal(h.inbound[1]?.text, "总结一下今天的进展");
    assert.equal(h.inbound[1]?.trigger.mention, true);
  } finally {
    await h.adapter.stop();
    await h.cleanup();
  }
});

test("qq adapter: 出站分块、图片/文件上传、仅 C2C 输入中状态与流式回复", async () => {
  const h = await createHarness();
  try {
    await h.adapter.start();
    assert.equal(h.adapter.capabilities.uploadImage, true);
    assert.equal(h.adapter.capabilities.uploadFile, true);
    assert.equal(h.adapter.capabilities.typing, true);

    // Seed peers via inbound messages so resolveTarget remembers exact ReplyTarget
    await h.bot.emitMessage(makeQqMessage({ messageId: "m_seed_c2c" }));
    await h.bot.emitMessage(
      makeQqMessage({
        kind: "group",
        groupOpenid: "grp_99",
        messageId: "m_seed_grp",
        replyTarget: { scope: "group", targetId: "grp_99", msgId: "m_seed_grp" },
      }),
    );

    // Chunked text beyond 3800 chars
    const longReply = `${"第一段详情。".repeat(420)}\n\n${"第二段详情。".repeat(420)}`;
    const sent = await h.adapter.sendText({ chatId: "u_openid_1", text: longReply, replyToId: "m_seed_c2c" });
    assert.ok(sent.messageId);
    assert.equal(h.adapter.isOwnMessage(sent.messageId), true);
    assert.ok(h.bot.sentTexts.length >= 2);
    assert.equal(h.bot.sentTexts[0]?.target.scope, "c2c");

    // Image & file upload
    await h.adapter.sendMedia({ chatId: "u_openid_1", kind: "image", path: "/tmp/pic.png", caption: "附图" });
    await h.adapter.sendMedia({ chatId: "grp_99", kind: "file", path: "/tmp/report.pdf", name: "report.pdf" });
    assert.equal(h.bot.sentImages.length, 1);
    assert.equal(h.bot.sentFiles.length, 1);
    assert.equal(h.bot.sentFiles[0]?.target.scope, "group");

    // Typing only fires for C2C, skipped for groups
    await h.adapter.sendTyping("u_openid_1");
    await h.adapter.sendTyping("grp_99");
    assert.equal(h.bot.typings.length, 1);
    assert.equal(h.bot.typings[0]?.scope, "c2c");

    // C2C stream lifecycle
    const { streamId } = await h.adapter.streamStart("u_openid_1");
    await h.adapter.streamAppend(streamId, "正在生成...");
    await h.adapter.streamFinish(streamId, "生成完成");
    assert.equal(h.bot.streams.length, 1);
    assert.deepEqual(h.bot.streams[0]?.session.updates, ["正在生成...", "生成完成"]);
    assert.equal(h.bot.streams[0]?.session.completed, true);
  } finally {
    await h.adapter.stop();
    await h.cleanup();
  }
});

test("qq adapter: testConnection 校验 token 成功/失败与 abort 清理", async () => {
  const bot = new FakeQqBot();
  const h = await createHarness({ bot });
  try {
    const ok = await h.adapter.testConnection();
    assert.equal(ok.ok, true);
    assert.match(ok.detail ?? "", /102000111/);

    bot.failTokenWith = new Error("invalid appSecret");
    const bad = await h.adapter.testConnection();
    assert.equal(bad.ok, false);
    assert.match(bad.detail ?? "", /invalid appSecret/);

    bot.failTokenWith = undefined;
    await h.adapter.start();
    h.ac.abort();
    await flush();
    assert.equal(bot.stopped, true);
  } finally {
    await h.cleanup();
  }
});
