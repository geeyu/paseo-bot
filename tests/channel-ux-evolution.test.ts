/** Stage 2 Channel UX & Lifecycle unit tests:
 *  - Markdown -> crisp plain-text formatting (`formatPlainTextMarkdown`)
 *  - WeChat outbound Markdown cleanup + `onReady` start/recovery lifecycle
 *  - Feishu `streamContent` latest-wins coalescing throttle + timer cancellation + `onReady`
 */
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { BotIdentity } from "@larksuite/channel";
import { FeishuAdapter, type FeishuConnection, type LarkChannelLike } from "../server/channels/feishu/index.ts";
import type { AdapterContext } from "../server/channels/types.ts";
import {
  WeixinApiError,
  type RawRecord,
  type WeixinHttp,
  type WeixinHttpOptions,
} from "../server/channels/weixin/api.ts";
import {
  createAdapter as createWeixinAdapter,
  type WeixinConnection,
  type WeixinDeps,
} from "../server/channels/weixin/index.ts";
import { formatPlainTextMarkdown } from "../server/format/plain-markdown.ts";
import { emptyPolicy } from "../shared/config.ts";
import { imSettings } from "../shared/settings.ts";

const delay = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

async function waitFor(condition: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("waitFor: condition not met in time");
    await delay(5);
  }
}

describe("formatPlainTextMarkdown", () => {
  it("formats headings without raw hashes and avoids double brackets", () => {
    const input = "# 周报摘要\n## 核心进展\n### 【已加括号】";
    assert.equal(formatPlainTextMarkdown(input), "【周报摘要】\n【核心进展】\n【已加括号】");
  });

  it("strips bold/italic/strikethrough while preserving snake_case and math", () => {
    const input = [
      "完成了 **登录模块** 与 __支付回调__，修复 *偶发超时* 和 _缓存穿透_，移除 ~~旧接口~~，强化 ***核心链路***。",
      "变量 foo_bar_baz、max_retry_count、foo__bar__baz 与 _private_var 必须保持原样。",
      "数学公式：2 * 3 * 4 = 24，以及 2*3*4 和 a * b + c * d。",
    ].join("\n");

    const output = formatPlainTextMarkdown(input);
    assert.equal(
      output,
      [
        "完成了 登录模块 与 支付回调，修复 偶发超时 和 缓存穿透，移除 旧接口，强化 核心链路。",
        "变量 foo_bar_baz、max_retry_count、foo__bar__baz 与 _private_var 必须保持原样。",
        "数学公式：2 * 3 * 4 = 24，以及 2*3*4 和 a * b + c * d。",
      ].join("\n"),
    );
  });

  it("strips inline code backticks without transforming markdown inside code spans", () => {
    const input = "调用 `foo_bar` 传入 `**not_bold**` 和 ``use `tick` here`` 以及 `# keep`";
    assert.equal(
      formatPlainTextMarkdown(input),
      "调用 foo_bar 传入 **not_bold** 和 use `tick` here 以及 # keep",
    );
  });

  it("preserves fenced code block body untouched and strips fences by default", () => {
    const input = [
      "示例代码：",
      "",
      "```ts",
      "// # not a heading",
      "const foo_bar = \"**still bold**\";",
      "  const calc = 2 * 3 * 4;",
      "- not a bullet",
      "```",
    ].join("\n");

    const stripped = formatPlainTextMarkdown(input);
    assert.equal(
      stripped,
      [
        "示例代码：",
        "",
        "// # not a heading",
        "const foo_bar = \"**still bold**\";",
        "  const calc = 2 * 3 * 4;",
        "- not a bullet",
      ].join("\n"),
    );

    const preserved = formatPlainTextMarkdown(input, { preserveCodeFences: true });
    assert.equal(preserved, input);
  });

  it("formats markdown links cleanly without duplicating URLs or mangling URL underscores", () => {
    const input = [
      "查看 [Paseo 文档](https://docs.example.com/guide_v1_final)",
      "同文：[https://example.com/a_b](https://example.com/a_b)",
      "空标题：[](https://example.com/empty)",
      "已含链接：[请访问 https://example.com/x_y](https://example.com/x_y)",
      "含括号：[Wiki](https://en.wikipedia.org/wiki/TypeScript_(language))",
      "裸链接：**https://example.com/foo_bar_baz**",
    ].join("\n");

    assert.equal(
      formatPlainTextMarkdown(input),
      [
        "查看 Paseo 文档 (https://docs.example.com/guide_v1_final)",
        "同文：https://example.com/a_b",
        "空标题：https://example.com/empty",
        "已含链接：请访问 https://example.com/x_y",
        "含括号：Wiki (https://en.wikipedia.org/wiki/TypeScript_(language))",
        "裸链接：https://example.com/foo_bar_baz",
      ].join("\n"),
    );
  });

  it("converts markdown tables, blockquotes, horizontal rules, and nested bullet lists", () => {
    const input = [
      "> **重要提示**：请检查以下状态",
      "> > 子引用条目",
      "",
      "---",
      "",
      "| 服务 | 状态 | 备注 |",
      "| :--- | :---: | ---: |",
      "| **gateway** | 正常 | `ok_200` |",
      "| worker | 告警 | [日志](https://example.com/logs) |",
      "",
      "- 一级项目",
      "  - 二级项目 **加粗**",
      "    * 三级项目",
      "* 另一项",
    ].join("\n");

    assert.equal(
      formatPlainTextMarkdown(input),
      [
        "│ 重要提示：请检查以下状态",
        "│ │ 子引用条目",
        "",
        "────────",
        "",
        "服务 · 状态 · 备注",
        "gateway · 正常 · ok_200",
        "worker · 告警 · 日志 (https://example.com/logs)",
        "",
        "• 一级项目",
        "  • 二级项目 加粗",
        "    • 三级项目",
        "• 另一项",
      ].join("\n"),
    );
  });

  it("collapses 3+ consecutive blank lines, trims edges, and is a no-op on plain text", () => {
    assert.equal(formatPlainTextMarkdown("\n\n  第一段\n\n\n\n\n第二段  \n\n"), "第一段\n\n第二段");

    const plain = "你好，明天上午 10:00 开会。\n状态：正常 | 耗时：12ms\n变量 foo_bar_baz = 2 * 3 * 4";
    assert.equal(formatPlainTextMarkdown(plain), plain);
    assert.equal(formatPlainTextMarkdown(formatPlainTextMarkdown(plain)), plain);
  });
});

describe("WeChat UX & onReady lifecycle", () => {
  function hang(init?: WeixinHttpOptions): Promise<RawRecord> {
    return new Promise((_, reject) => {
      init?.signal?.addEventListener(
        "abort",
        () => reject(new DOMException("Aborted", "AbortError")),
        { once: true },
      );
    });
  }

  async function makeWeixinEnv(onReady: () => void) {
    const dir = await mkdtemp(join(tmpdir(), "paseo-ux-weixin-"));
    const dataDir = join(dir, "data");
    const mediaDir = join(dir, "media");
    await mkdir(dataDir, { recursive: true });
    await mkdir(mediaDir, { recursive: true });

    const config: WeixinConnection = {
      id: "1b8f4c3e-0000-4000-8000-000000000099",
      name: "微信 UX 测试",
      enabled: true,
      target: null,
      policy: emptyPolicy(),
      bindings: {},
      revision: 0,
      channel: "weixin",
      accountId: "acct-ux-1",
      ownerUserId: "user-1@im.wechat",
    };

    const errors: Error[] = [];
    const ctx: AdapterContext<WeixinConnection> = {
      connectionId: config.id,
      config,
      secrets: { token: "token-abc" },
      dataDir,
      mediaDir,
      signal: new AbortController().signal,
      settings: async () => imSettings.schema.parse({}),
      log: () => {},
      onMessage: () => {},
      onGroups: () => {},
      onError: (err) => errors.push(err),
      onReady,
    };

    return { dir, dataDir, mediaDir, ctx, errors };
  }

  it("cleans Markdown in outbound sendText while extracting local images", async (t) => {
    let readyCount = 0;
    const env = await makeWeixinEnv(() => {
      readyCount += 1;
    });
    t.after(() => rm(env.dir, { recursive: true, force: true }));

    const imgPath = join(env.dir, "chart.png");
    await writeFile(imgPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));

    const sentTexts: string[] = [];
    let sentImageCount = 0;
    const http: WeixinHttp = async (path, body, init) => {
      if (path === "ilink/bot/getupdates") return hang(init);
      if (path === "ilink/bot/getuploadurl") {
        return { upload_full_url: "https://novac2c.cdn.weixin.qq.com/c2c/upload?encrypted_query_param=UP" };
      }
      if (path === "ilink/bot/sendmessage") {
        const msg = (body as RawRecord).msg as RawRecord;
        const items = msg.item_list as RawRecord[];
        const first = items[0]!;
        if (first.type === 1) {
          sentTexts.push((first.text_item as RawRecord).text as string);
        } else if (first.type === 2) {
          sentImageCount += 1;
        }
      }
      return {};
    };

    const deps: Partial<WeixinDeps> = {
      http,
      sleep: async () => {},
      upload: async () => new Response(null, { status: 200, headers: { "x-encrypted-param": "DL-1" } }),
    };

    const adapter = createWeixinAdapter(env.ctx, deps);
    await adapter.start();
    t.after(() => adapter.stop().catch(() => {}));

    assert.equal(readyCount, 1, "onReady should fire right after start()");

    await adapter.sendText({
      chatId: "user-1@im.wechat",
      text: [
        "## 巡检结果",
        "**服务正常**，变量 `foo_bar_baz` 指标见 [仪表盘](https://example.com/dash_v1)。",
        "- 延迟：12ms",
        `![chart](${imgPath})`,
      ].join("\n"),
    });

    assert.equal(sentTexts.length, 1);
    assert.equal(
      sentTexts[0],
      [
        "【巡检结果】",
        "服务正常，变量 foo_bar_baz 指标见 仪表盘 (https://example.com/dash_v1)。",
        "• 延迟：12ms",
      ].join("\n"),
    );
    assert.equal(sentImageCount, 1, "markdown image should still be extracted and uploaded");
    await adapter.stop();
  });

  it("fires onReady on start and again when recovering after a transient getUpdates error", async (t) => {
    let readyCount = 0;
    const env = await makeWeixinEnv(() => {
      readyCount += 1;
    });
    t.after(() => rm(env.dir, { recursive: true, force: true }));

    let pollCount = 0;
    const http: WeixinHttp = async (path, _body, init) => {
      if (path !== "ilink/bot/getupdates") return {};
      pollCount += 1;
      if (pollCount === 1) {
        // Initial healthy poll (failures === 0): should NOT fire extra onReady.
        return { ret: 0, msgs: [], get_updates_buf: "BUF-1" };
      }
      if (pollCount === 2) {
        // Transient network failure.
        throw new WeixinApiError("network-error", "暂时无法访问微信服务。");
      }
      if (pollCount === 3) {
        // Recovery poll after failures > 0: MUST fire onReady!
        return { ret: 0, msgs: [], get_updates_buf: "BUF-2" };
      }
      return hang(init);
    };

    const adapter = createWeixinAdapter(env.ctx, { http, sleep: async () => {} });
    await adapter.start();
    t.after(() => adapter.stop().catch(() => {}));

    await waitFor(() => pollCount >= 4);
    assert.equal(env.errors.length, 1, "transient network failure reported via onError");
    assert.equal(readyCount, 2, "onReady should fire once on start and once on recovery");
    await adapter.stop();
  });
});

describe("Feishu streamContent coalescing & onReady lifecycle", () => {
  interface CardUpdateCall {
    cardId: string;
    cardJson: { body?: { elements?: Array<{ tag?: string; content?: string }> } };
    sequence: number;
  }

  class StreamingFakeLark implements LarkChannelLike {
    botIdentity: BotIdentity = { openId: "ou_bot_1", name: "测试飞书" };
    failConnect = false;
    updateDelayMs = 0;
    readonly updates: CardUpdateCall[] = [];
    private seq = 0;

    async connect(): Promise<void> {
      if (this.failConnect) throw new Error("connect failed");
    }

    async disconnect(): Promise<void> {}
    getBotIdentity(): BotIdentity {
      return this.botIdentity;
    }
    async getChatInfo(): Promise<{ name?: string } | undefined> {
      return undefined;
    }
    on(): () => void {
      return () => {};
    }
    async send(): Promise<{ messageId: string }> {
      return { messageId: `om_${++this.seq}` };
    }
    async updateCard(): Promise<void> {}
    async createCard(): Promise<{ cardId: string }> {
      return { cardId: `card_${++this.seq}` };
    }
    async updateCardById(cardId: string, cardJson: object, sequence: number): Promise<void> {
      if (this.updateDelayMs > 0) await delay(this.updateDelayMs);
      this.updates.push({
        cardId,
        cardJson: cardJson as CardUpdateCall["cardJson"],
        sequence,
      });
    }
    async addReaction(): Promise<string> {
      return "react_1";
    }
    async downloadResourceToFile(): Promise<{ contentType?: string; bytesWritten: number }> {
      return { bytesWritten: 0 };
    }
  }

  function extractCardContent(call: CardUpdateCall): string {
    return call.cardJson.body?.elements?.find((el) => el.tag === "markdown")?.content ?? "";
  }

  async function makeFeishuHarness(opts: { streamMinIntervalMs?: number; fake?: StreamingFakeLark } = {}) {
    const dir = await mkdtemp(join(tmpdir(), "paseo-ux-feishu-"));
    const fake = opts.fake ?? new StreamingFakeLark();
    let readyCount = 0;
    const config: FeishuConnection = {
      id: "00000000-0000-4000-8000-000000000088",
      name: "飞书流式测试",
      channel: "feishu",
      enabled: true,
      appId: "cli_test_app",
      domain: "feishu",
      target: null,
      policy: emptyPolicy(),
      bindings: {},
      revision: 1,
    };
    const ctx: AdapterContext<FeishuConnection> = {
      connectionId: config.id,
      config,
      secrets: { appSecret: "sec_123" },
      dataDir: dir,
      mediaDir: join(dir, "media"),
      signal: new AbortController().signal,
      settings: async () => imSettings.schema.parse({}),
      log: () => {},
      onMessage: () => {},
      onGroups: () => {},
      onError: () => {},
      onReady: () => {
        readyCount += 1;
      },
    };
    const adapter = new FeishuAdapter(ctx, {
      createChannel: async () => fake,
      streamMinIntervalMs: opts.streamMinIntervalMs,
    });
    return {
      dir,
      fake,
      adapter,
      getReadyCount: () => readyCount,
      cleanup: () => rm(dir, { recursive: true, force: true }),
    };
  }

  it("fires onReady only after connect succeeds", async (t) => {
    const failFake = new StreamingFakeLark();
    failFake.failConnect = true;
    const hFail = await makeFeishuHarness({ fake: failFake });
    t.after(() => hFail.cleanup());
    await assert.rejects(() => hFail.adapter.start(), /connect failed/);
    assert.equal(hFail.getReadyCount(), 0);

    const hOk = await makeFeishuHarness();
    t.after(async () => {
      await hOk.adapter.stop();
      await hOk.cleanup();
    });
    await hOk.adapter.start();
    assert.equal(hOk.getReadyCount(), 1);
  });

  it("coalesces 10 rapid streamContent bursts into <= 3 updates and delivers latest text", async (t) => {
    const h = await makeFeishuHarness({ streamMinIntervalMs: 45 });
    t.after(async () => {
      await h.adapter.stop();
      await h.cleanup();
    });

    await h.adapter.start();
    const { streamId } = await h.adapter.streamStart("oc_chat_1");

    // Burst 10 updates within ~15ms: first pushes immediately (zero TTFT), 2..10 coalesce into 1 push.
    let accumulated = "";
    for (let i = 1; i <= 10; i += 1) {
      const delta = i === 1 ? "chunk-1" : ` chunk-${i}`;
      accumulated += delta;
      await h.adapter.streamContent(streamId, delta, accumulated);
      if (i < 10) await delay(1);
    }

    // Immediately after burst: only the first push should have hit CardKit.
    assert.equal(h.fake.updates.length, 1, "first delta pushes immediately; burst is throttled");
    assert.equal(extractCardContent(h.fake.updates[0]!), "chunk-1");

    // Wait for coalesced timer to flush the latest (10th) accumulated text.
    await waitFor(() => h.fake.updates.length >= 2);
    assert.equal(h.fake.updates.length, 2, "burst 2..10 collapses into a single coalesced update");
    assert.equal(extractCardContent(h.fake.updates[1]!), accumulated);

    // Finish renders final answer cleanly.
    const finalAnswer = `${accumulated} FINAL`;
    await h.adapter.streamFinish(streamId, finalAnswer);
    assert.ok(h.fake.updates.length <= 3, `expected <= 3 updates total, got ${h.fake.updates.length}`);
    assert.equal(extractCardContent(h.fake.updates[h.fake.updates.length - 1]!), finalAnswer);
    assert.deepEqual(
      h.fake.updates.map((u) => u.sequence),
      [2, 3, 4],
    );
  });

  it("handles concurrent Promise.all streamContent burst and in-flight finish without stale overwrites", async (t) => {
    const fake = new StreamingFakeLark();
    fake.updateDelayMs = 25;
    const h = await makeFeishuHarness({ streamMinIntervalMs: 40, fake });
    t.after(async () => {
      await h.adapter.stop();
      await h.cleanup();
    });

    await h.adapter.start();
    const { streamId } = await h.adapter.streamStart("oc_chat_1");

    // Fire 10 concurrent updates without awaiting between them.
    const burst = Array.from({ length: 10 }, (_, idx) => {
      const n = idx + 1;
      const text = `step-${n}`;
      return h.adapter.streamContent(streamId, text, text);
    });
    await Promise.all(burst);

    // Finish while timer is still pending.
    await h.adapter.streamFinish(streamId, "FINAL_LOCKED");
    await delay(80);

    assert.equal(h.fake.updates.length, 2, "only initial immediate push + final push should execute");
    assert.equal(extractCardContent(h.fake.updates[0]!), "step-1");
    assert.equal(extractCardContent(h.fake.updates[1]!), "FINAL_LOCKED");
  });

  it("cancels pending coalesced timer on streamFinish so stale text never overwrites final answer", async (t) => {
    const h = await makeFeishuHarness({ streamMinIntervalMs: 50 });
    t.after(async () => {
      await h.adapter.stop();
      await h.cleanup();
    });

    await h.adapter.start();
    const { streamId } = await h.adapter.streamStart("oc_chat_1");

    await h.adapter.streamContent(streamId, "A", "A");
    await h.adapter.streamContent(streamId, "B", "AB");
    await h.adapter.streamContent(streamId, "C", "ABC");
    assert.equal(h.fake.updates.length, 1);

    // Finish BEFORE the 50ms coalescing timer fires.
    await h.adapter.streamFinish(streamId, "FINAL_ANSWER");
    assert.equal(h.fake.updates.length, 2);
    assert.equal(extractCardContent(h.fake.updates[1]!), "FINAL_ANSWER");

    // Wait well past the coalescing window to verify no stale timer fired.
    await delay(90);
    assert.equal(h.fake.updates.length, 2, "cancelled timer must never fire after streamFinish");
    assert.equal(extractCardContent(h.fake.updates[1]!), "FINAL_ANSWER");
  });

  it("cancels pending coalesced timers on streamAbort and stop", async (t) => {
    const h = await makeFeishuHarness({ streamMinIntervalMs: 40 });
    t.after(async () => {
      await h.adapter.stop();
      await h.cleanup();
    });

    await h.adapter.start();
    const s1 = await h.adapter.streamStart("oc_chat_1");
    await h.adapter.streamContent(s1.streamId, "1", "1");
    await h.adapter.streamContent(s1.streamId, "2", "12");
    await h.adapter.streamAbort(s1.streamId);
    const countAfterAbort = h.fake.updates.length;
    assert.equal(countAfterAbort, 2);
    assert.match(extractCardContent(h.fake.updates[1]!), /任务未完成/);

    const s2 = await h.adapter.streamStart("oc_chat_1");
    await h.adapter.streamContent(s2.streamId, "x", "x");
    await h.adapter.streamContent(s2.streamId, "y", "xy");
    const countBeforeStop = h.fake.updates.length;
    await h.adapter.stop();

    await delay(80);
    assert.equal(h.fake.updates.length, countBeforeStop, "stop() must clear pending stream timers");
  });
});
