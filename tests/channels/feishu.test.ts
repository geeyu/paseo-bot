import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type {
  BotAddedEvent,
  BotIdentity,
  NormalizedMessage as LarkMessage,
  ResourceType,
  SendInput,
  SendOptions,
} from "@larksuite/channel";
import {
  createAdapter,
  definition,
  FeishuAdapter,
  type FeishuConnection,
  type LarkChannelLike,
} from "../../server/channels/feishu/index.ts";
import type { AdapterContext } from "../../server/channels/types.ts";
import type { GroupMembershipEvent, NormalizedMessage } from "../../shared/model.ts";
import { CHANNEL_SPECS } from "../../shared/channels.ts";
import { emptyPolicy } from "../../shared/config.ts";
import { imSettings } from "../../shared/settings.ts";

class FakeLarkChannel implements LarkChannelLike {
  botIdentity?: BotIdentity = { openId: "ou_bot_1", name: "测试飞书机器人" };
  connected = false;
  disconnected = false;
  failConnectWith?: Error;

  readonly sent: Array<{ to: string; input: SendInput; opts?: SendOptions }> = [];
  readonly createdCards: object[] = [];
  readonly updatedCardsById: Array<{ cardId: string; cardJson: object; sequence: number }> = [];
  readonly updatedCards: Array<{ messageId: string; card: object }> = [];
  readonly reactions: Array<{ messageId: string; emojiType: string }> = [];
  readonly downloads: Array<{ messageId: string; fileKey: string; type: ResourceType; destPath: string }> = [];
  readonly chatNames = new Map<string, string>();

  private seq = 0;
  private readonly messageHandlers = new Set<(msg: LarkMessage) => void>();
  private readonly botAddedHandlers = new Set<(evt: BotAddedEvent) => void>();
  private readonly errorHandlers = new Set<(err: unknown) => void>();

  async connect(): Promise<void> {
    if (this.failConnectWith) throw this.failConnectWith;
    this.connected = true;
  }

  async disconnect(): Promise<void> {
    this.disconnected = true;
    this.connected = false;
  }

  getBotIdentity(): BotIdentity {
    return this.botIdentity ?? { openId: "ou_bot_1", name: "测试飞书机器人" };
  }

  async getChatInfo(chatId: string): Promise<{ name?: string } | undefined> {
    const name = this.chatNames.get(chatId);
    return name ? { name } : undefined;
  }

  on(name: "message", handler: (msg: LarkMessage) => void): () => void;
  on(name: "botAdded", handler: (evt: BotAddedEvent) => void): () => void;
  on(name: "error", handler: (err: unknown) => void): () => void;
  on(
    name: "message" | "botAdded" | "error",
    handler: ((msg: LarkMessage) => void) | ((evt: BotAddedEvent) => void) | ((err: unknown) => void),
  ): () => void {
    if (name === "message") {
      const fn = handler as (msg: LarkMessage) => void;
      this.messageHandlers.add(fn);
      return () => this.messageHandlers.delete(fn);
    }
    if (name === "botAdded") {
      const fn = handler as (evt: BotAddedEvent) => void;
      this.botAddedHandlers.add(fn);
      return () => this.botAddedHandlers.delete(fn);
    }
    const fn = handler as (err: unknown) => void;
    this.errorHandlers.add(fn);
    return () => this.errorHandlers.delete(fn);
  }

  emitMessage(msg: LarkMessage): void {
    for (const fn of this.messageHandlers) fn(msg);
  }

  emitBotAdded(evt: BotAddedEvent): void {
    for (const fn of this.botAddedHandlers) fn(evt);
  }

  emitError(err: unknown): void {
    for (const fn of this.errorHandlers) fn(err);
  }

  async send(to: string, input: SendInput, opts?: SendOptions): Promise<{ messageId: string }> {
    this.sent.push({ to, input, opts });
    return { messageId: `om_out_${++this.seq}` };
  }

  async updateCard(messageId: string, card: object): Promise<void> {
    this.updatedCards.push({ messageId, card });
  }

  async createCard(cardJson: object): Promise<{ cardId: string }> {
    this.createdCards.push(cardJson);
    return { cardId: `card_${++this.seq}` };
  }

  async updateCardById(cardId: string, cardJson: object, sequence: number): Promise<void> {
    this.updatedCardsById.push({ cardId, cardJson, sequence });
  }

  async addReaction(messageId: string, emojiType: string): Promise<string> {
    this.reactions.push({ messageId, emojiType });
    return `react_${this.reactions.length}`;
  }

  async downloadResourceToFile(
    messageId: string,
    fileKey: string,
    type: ResourceType,
    destPath: string,
  ): Promise<{ contentType?: string; bytesWritten: number }> {
    this.downloads.push({ messageId, fileKey, type, destPath });
    const data = Buffer.from(`fixture:${fileKey}`);
    await writeFile(destPath, data);
    return {
      contentType: type === "image" ? "image/png" : "application/pdf",
      bytesWritten: data.byteLength,
    };
  }
}

function makeLarkMessage(overrides: Partial<LarkMessage> = {}): LarkMessage {
  return {
    messageId: "om_in_1",
    chatId: "oc_chat_1",
    chatType: "p2p",
    senderId: "ou_user_1",
    senderName: "张三",
    senderIsBot: false,
    content: "你好世界",
    rawContentType: "text",
    resources: [],
    mentions: [],
    mentionAll: false,
    mentionedBot: false,
    createTime: 1_700_000_000_000,
    ...overrides,
  };
}

async function createHarness(
  options: {
    domain?: "feishu" | "lark";
    appSecret?: string;
    channel?: FakeLarkChannel;
    dataDir?: string;
  } = {},
) {
  const root = options.dataDir ?? (await mkdtemp(join(tmpdir(), "paseo-feishu-test-")));
  const fake = options.channel ?? new FakeLarkChannel();
  const inbound: NormalizedMessage[] = [];
  const groups: GroupMembershipEvent[] = [];
  const errors: Error[] = [];
  const logs: string[] = [];
  const ac = new AbortController();
  let capturedOpts: { appId: string; appSecret: string; domain: "feishu" | "lark" } | undefined;

  const config: FeishuConnection = {
    id: "00000000-0000-4000-8000-000000000001",
    name: "飞书助手",
    channel: "feishu",
    enabled: true,
    appId: "cli_test_app",
    domain: options.domain ?? "feishu",
    target: null,
    policy: emptyPolicy(),
    bindings: {},
    revision: 1,
  };

  const ctx: AdapterContext<FeishuConnection> = {
    connectionId: config.id,
    config,
    secrets: options.appSecret === undefined ? { appSecret: "sec_123" } : options.appSecret ? { appSecret: options.appSecret } : {},
    dataDir: root,
    mediaDir: join(root, "media"),
    signal: ac.signal,
    settings: async () => imSettings.schema.parse({}),
    onMessage: (m) => inbound.push(m),
    onGroups: (g) => groups.push(...g),
    onError: (e) => errors.push(e),
    log: (level, message) => logs.push(`${level}:${message}`),
  };

  const adapter = createAdapter(ctx, {
    createChannel: async (opts) => {
      capturedOpts = opts;
      return fake;
    },
  }) as FeishuAdapter;

  return {
    root,
    fake,
    inbound,
    groups,
    errors,
    logs,
    ac,
    adapter,
    getCapturedOpts: () => capturedOpts,
    cleanup: () => (options.dataDir ? Promise.resolve() : rm(root, { recursive: true, force: true })),
  };
}

const flush = () => new Promise<void>((r) => setTimeout(r, 20));

test("feishu definition: 校验必填字段与域名选项", () => {
  assert.throws(() => definition.configure({ appId: "", appSecret: "s" }), /App ID/);
  assert.throws(() => definition.configure({ appId: "cli_1", appSecret: "s", domain: "invalid" }), /feishu 或 lark/);

  const okDefault = definition.configure({ appId: "cli_1", appSecret: "sec_1" });
  assert.equal(okDefault.config.appId, "cli_1");
  assert.equal(okDefault.config.domain, "feishu");
  assert.equal(okDefault.secrets.appSecret, "sec_1");

  const okLark = definition.configure({ appId: "cli_2", appSecret: "sec_2", domain: "LARK" });
  assert.equal(okLark.config.domain, "lark");
});

test("feishu adapter: 缺少 AppSecret 时立即失败，不尝试建连", async () => {
  const h = await createHarness({ appSecret: "" });
  try {
    await assert.rejects(() => h.adapter.start(), /缺少飞书 App Secret/);
    assert.equal(h.fake.connected, false);
  } finally {
    await h.cleanup();
  }
});

test("feishu adapter: 转发 domain 配置、规范化私聊/群聊/@提及/回复机器人/指令并去重", async () => {
  const h = await createHarness({ domain: "lark" });
  try {
    await h.adapter.start();
    assert.equal(h.fake.connected, true);
    assert.deepEqual(h.getCapturedOpts(), { appId: "cli_test_app", appSecret: "sec_123", domain: "lark" });

    // 1. DM text
    h.fake.emitMessage(makeLarkMessage({ messageId: "om_1", content: "/help 查看帮助" }));
    // 2. Duplicate messageId ignored
    h.fake.emitMessage(makeLarkMessage({ messageId: "om_1", content: "duplicate" }));
    // 3. Bot echo ignored
    h.fake.emitMessage(makeLarkMessage({ messageId: "om_bot", senderIsBot: true, content: "echo" }));
    // 4. Group message mentioning bot & replying to bot's own message
    const sent = await h.adapter.sendText({ chatId: "oc_g1", text: "之前的回复" });
    assert.ok(sent.messageId);
    assert.equal(h.adapter.isOwnMessage(sent.messageId), true);

    h.fake.emitMessage(
      makeLarkMessage({
        messageId: "om_2",
        chatId: "oc_g1",
        chatType: "group",
        threadId: "omt_1",
        content: "继续展开",
        mentionedBot: true,
        replyToMessageId: sent.messageId,
      }),
    );

    await flush();
    assert.equal(h.inbound.length, 2);
    assert.equal(h.inbound[0]?.kind, "dm");
    assert.equal(h.inbound[0]?.trigger.command, true);
    assert.equal(h.inbound[1]?.kind, "group");
    assert.equal(h.inbound[1]?.threadId, "omt_1");
    assert.equal(h.inbound[1]?.trigger.mention, true);
    assert.equal(h.inbound[1]?.trigger.replyToBot, true);
  } finally {
    await h.adapter.stop();
    await h.cleanup();
  }
});

test("feishu adapter: seen 与 own 状态持久化到磁盘并在重启后继续去重", async () => {
  const dir = await mkdtemp(join(tmpdir(), "paseo-feishu-persist-"));
  try {
    const first = await createHarness({ dataDir: dir });
    await first.adapter.start();
    first.fake.emitMessage(makeLarkMessage({ messageId: "om_persist_1", content: "第一轮" }));
    const sent = await first.adapter.sendText({ chatId: "oc_1", text: "机器人回复" });
    await flush();
    await first.adapter.stop();

    const second = await createHarness({ dataDir: dir });
    await second.adapter.start();
    assert.equal(second.adapter.isOwnMessage(sent.messageId!), true);
    second.fake.emitMessage(makeLarkMessage({ messageId: "om_persist_1", content: "重启后重复" }));
    second.fake.emitMessage(makeLarkMessage({ messageId: "om_persist_2", content: "重启后新消息", replyToMessageId: sent.messageId }));
    await flush();
    assert.equal(second.inbound.length, 1);
    assert.equal(second.inbound[0]?.messageId, "om_persist_2");
    assert.equal(second.inbound[0]?.trigger.replyToBot, true);
    await second.adapter.stop();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("feishu adapter: 入站附件下载与群聊加入事件同步", async () => {
  const h = await createHarness();
  h.fake.chatNames.set("oc_team", "研发群");
  try {
    await h.adapter.start();
    h.fake.emitMessage(
      makeLarkMessage({
        messageId: "om_media_1",
        content: "",
        resources: [
          { type: "image", fileKey: "img_v3_01", fileName: "shot.png" },
          { type: "file", fileKey: "file_v3_02", fileName: "spec.pdf" },
        ],
      }),
    );
    h.fake.emitBotAdded({ chatId: "oc_team" } as BotAddedEvent);
    await flush();

    assert.equal(h.inbound.length, 1);
    assert.equal(h.inbound[0]?.media?.length, 2);
    assert.equal(h.inbound[0]?.media?.[0]?.kind, "image");
    assert.equal(h.inbound[0]?.media?.[1]?.kind, "file");
    const saved = await readFile(h.inbound[0]!.media![0]!.path, "utf8");
    assert.equal(saved, "fixture:img_v3_01");

    assert.deepEqual(h.groups, [{ chatId: "oc_team", title: "研发群", added: true }]);
  } finally {
    await h.adapter.stop();
    await h.cleanup();
  }
});

test("feishu adapter: 长文 AST 分块、媒体附文、CardKit 2.0 流式卡片与表情反应", async () => {
  const h = await createHarness();
  try {
    await h.adapter.start();
    assert.equal(h.adapter.capabilities.progress, "stream");
    assert.equal(h.adapter.capabilities.markdown, "native");

    // Chunking beyond 4000 chars
    const longText = `${"段落一内容。".repeat(450)}\n\n${"段落二内容。".repeat(450)}`;
    await h.adapter.sendText({ chatId: "oc_1", text: longText, replyToId: "om_ref", threadId: "omt_1" });
    assert.ok(h.fake.sent.length >= 2);
    assert.equal(h.fake.sent[0]?.opts?.replyTo, "om_ref");
    assert.equal(h.fake.sent[0]?.opts?.replyInThread, true);

    // Media + caption
    const before = h.fake.sent.length;
    await h.adapter.sendMedia({
      chatId: "oc_1",
      kind: "image",
      path: "/tmp/demo.png",
      caption: "效果图如下",
    });
    assert.equal(h.fake.sent.length, before + 2);
    assert.deepEqual(h.fake.sent[before]?.input, { image: { source: "/tmp/demo.png" } });
    assert.deepEqual(h.fake.sent[before + 1]?.input, { markdown: "效果图如下" });

    // CardKit 2.0 streaming lifecycle
    const { streamId } = await h.adapter.streamStart("oc_1", "omt_1");
    await h.adapter.streamAppend(streamId, "部分回复");
    const finished = await h.adapter.streamFinish(streamId, "最终回复");
    assert.ok(finished.messageId);
    assert.equal(h.fake.createdCards.length, 1);
    assert.equal(h.fake.updatedCardsById.length, 2);
    assert.equal(h.fake.updatedCardsById[0]?.sequence, 2);
    assert.equal(h.fake.updatedCardsById[1]?.sequence, 3);

    // Reaction
    await h.adapter.addReaction("om_ref", "oc_1", "THUMBSUP");
    assert.deepEqual(h.fake.reactions, [{ messageId: "om_ref", emojiType: "THUMBSUP" }]);
  } finally {
    await h.adapter.stop();
    await h.cleanup();
  }
});

test("feishu adapter: testConnection 分别覆盖在线快捷路径与离线探测路径及 abort 清理", async () => {
  const probe = new FakeLarkChannel();
  const h = await createHarness({ channel: probe });
  try {
    // Offline probe connects and disconnects cleanly
    const offline = await h.adapter.testConnection();
    assert.equal(offline.ok, true);
    assert.match(offline.detail ?? "", /测试飞书机器人/);
    assert.equal(probe.disconnected, true);

    // Live connection reuses botIdentity
    probe.disconnected = false;
    await h.adapter.start();
    const online = await h.adapter.testConnection();
    assert.equal(online.ok, true);
    assert.match(online.detail ?? "", /已连接飞书机器人/);

    // Abort signal triggers clean disconnect
    h.ac.abort();
    await flush();
    assert.equal(probe.disconnected, true);
  } finally {
    await h.cleanup();
  }
});

test("feishu adapter: threads=false 时 streamStart 不传无效 replyInThread、权限提示完整且状态读写错误记 warn", async () => {
  const hint = CHANNEL_SPECS.feishu.hint;
  assert.ok(hint.includes("cardkit:card:write"));
  assert.ok(hint.includes("im:message:send_as_bot"));
  assert.ok(hint.includes("im:message.reactions:write_only"));
  assert.ok(hint.includes("im:chat:readonly"));

  const dir = await mkdtemp(join(tmpdir(), "paseo-feishu-warn-"));
  try {
    // 写入损坏的 feishu-state.json 触发 loadState warn 日志
    await writeFile(join(dir, "feishu-state.json"), "{ invalid json", "utf8");
    const h = await createHarness({ dataDir: dir });
    await h.adapter.start();
    assert.ok(
      h.logs.some((line) => line.startsWith("warn:") && line.includes("读取状态文件失败")),
      "损坏的 feishu-state.json 应记录 warn 日志",
    );

    assert.equal(h.adapter.capabilities.threads, false);
    const { streamId } = await h.adapter.streamStart("oc_chat_demo", "omt_ignored");
    assert.equal(h.fake.sent.length, 1);
    assert.equal(h.fake.sent[0]?.opts?.replyInThread, undefined);
    await h.adapter.streamFinish(streamId, "完成");

    // 无 replyToId 时 sendText 也不应透传无效 replyInThread
    await h.adapter.sendText({ chatId: "oc_chat_demo", threadId: "omt_ignored", text: "无引用消息" });
    assert.equal(h.fake.sent[1]?.opts?.replyInThread, undefined);

    await h.adapter.stop();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
