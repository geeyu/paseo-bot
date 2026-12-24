import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  buildFeishuInteractiveCard,
  extractMarkdownImages,
  formatFallbackCardText,
  materializeExtractedImages,
} from "../server/channels/card-renderer.ts";
import { FeishuAdapter } from "../server/channels/feishu/index.ts";
import { QqAdapter } from "../server/channels/qq/index.ts";

describe("Cross-channel card rendering & Markdown image extraction", () => {
  it("builds Feishu Interactive Card 2.0 with themed header, fields, action button, and footer", () => {
    const card = buildFeishuInteractiveCard("排查完成，发现 2 处慢查询。", {
      kind: "alert",
      title: "⚠️ 慢查询告警",
      fields: [
        { label: "库名", value: "demo_platform" },
        { label: "耗时", value: "3.2s" },
      ],
      actionUrl: "https://example.com/report/demo",
      actionLabel: "查看报告",
      footer: "单页临时分享 · 24h 有效",
    }) as {
      schema: string;
      header?: { template?: string; title?: { content?: string } };
      body: { elements: Array<{ tag: string; content?: string; url?: string }> };
    };

    assert.equal(card.schema, "2.0");
    assert.equal(card.header?.template, "orange");
    assert.equal(card.header?.title?.content, "⚠️ 慢查询告警");
    assert.ok(card.body.elements.some((el) => el.tag === "markdown" && el.content?.includes("demo_platform")));
    assert.ok(card.body.elements.some((el) => el.tag === "button" && el.url === "https://example.com/report/demo"));
    assert.ok(card.body.elements.some((el) => el.tag === "markdown" && el.content?.includes("24h 有效")));
  });

  it("formats structured fallback text cards cleanly for WeChat/QQ", () => {
    const text = formatFallbackCardText("执行成功", {
      kind: "notice",
      title: "✨ 已开启新会话",
      fields: [{ label: "版本", value: "v4" }],
      actionUrl: "https://example.com/report",
      actionLabel: "打开报告",
      footer: "Paseo Bot",
    });
    assert.ok(text.includes("【✨ 已开启新会话】"));
    assert.ok(text.includes("• 版本：v4"));
    assert.ok(text.includes("执行成功"));
    assert.ok(text.includes("🔗 打开报告：https://example.com/report"));
    assert.ok(text.includes("— Paseo Bot"));
  });

  it("blocks SSRF private/loopback URLs when materializing remote Markdown images", async () => {
    const dir = mkdtempSync(join(tmpdir(), "paseo-img-ssrf-"));
    let fetched = 0;
    try {
      const { images } = extractMarkdownImages(
        "![local-ssrf](http://127.0.0.1:8080/a.png)\n![meta](http://169.254.169.254/latest/a.png)\n![ok](https://cdn.example.com/ok.png)",
      );
      const items = await materializeExtractedImages(images, dir, {
        fetchImpl: (async () => {
          fetched += 1;
          return new Response(Buffer.from([0x89, 0x50, 0x4e, 0x47]), {
            status: 200,
            headers: { "content-type": "image/png" },
          });
        }) as unknown as typeof fetch,
      });
      assert.equal(fetched, 1, "only public HTTPS URL should be fetched");
      assert.equal(items.length, 1);
      for (const item of items) await item.cleanup();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("sends Feishu Card 2.0 and auto-uploads local Markdown images", async () => {
    const dir = mkdtempSync(join(tmpdir(), "paseo-feishu-card-"));
    const imgPath = join(dir, "chart.png");
    writeFileSync(imgPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));

    const sentInputs: unknown[] = [];
    const adapter = new FeishuAdapter(
      {
        connectionId: "00000000-0000-4000-8000-000000000020",
        config: {
          id: "00000000-0000-4000-8000-000000000020",
          name: "飞书",
          channel: "feishu",
          appId: "cli_test",
          domain: "feishu",
          enabled: true,
          target: null,
          policy: { groupAdmission: "everyone", directMessages: "everyone", groupUsers: "everyone", operators: [], invocation: "mentions" },
          bindings: {},
          revision: 1,
        },
        secrets: { appSecret: "sec" },
        dataDir: dir,
        mediaDir: dir,
        signal: new AbortController().signal,
        settings: async () => ({ deferTimeoutMinutes: 10, imageMaxDownloadMb: 10 }) as never,
        log: () => {},
        onMessage: () => {},
        onGroups: () => {},
        onError: () => {},
      },
      {
        createChannel: async () => ({
          connect: async () => {},
          disconnect: async () => {},
          getBotIdentity: () => ({ openId: "bot1", name: "Bot" }),
          getChatInfo: async () => ({ name: "G" }),
          on: () => () => {},
          send: async (_to, input) => {
            sentInputs.push(input);
            return { messageId: `om_${sentInputs.length}` };
          },
          updateCard: async () => {},
          createCard: async () => ({ cardId: "c1" }),
          updateCardById: async () => {},
          addReaction: async () => "r1",
          downloadResourceToFile: async () => ({ bytesWritten: 0 }),
        }),
      },
    );

    try {
      await adapter.start();
      await adapter.sendText({
        chatId: "oc_1",
        text: `图表如下：\n![chart](${imgPath})`,
        card: { kind: "notice", title: "巡检摘要", fields: [{ label: "状态", value: "正常" }] },
      });
      assert.equal(sentInputs.length, 2);
      assert.ok((sentInputs[0] as { card?: { schema?: string } }).card?.schema === "2.0");
      assert.ok((sentInputs[1] as { image?: { source?: string } }).image?.source === imgPath);
    } finally {
      await adapter.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("renders structured fallback card and auto-uploads local images in QQ adapter", async () => {
    const dir = mkdtempSync(join(tmpdir(), "paseo-qq-card-"));
    const imgPath = join(dir, "plot.png");
    writeFileSync(imgPath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));

    const texts: string[] = [];
    const images: string[] = [];
    const adapter = new QqAdapter(
      {
        connectionId: "00000000-0000-4000-8000-000000000021",
        config: {
          id: "00000000-0000-4000-8000-000000000021",
          name: "QQ",
          channel: "qq",
          appId: "qq_app",
          enabled: true,
          target: null,
          policy: { groupAdmission: "everyone", directMessages: "everyone", groupUsers: "everyone", operators: [], invocation: "mentions" },
          bindings: {},
          revision: 1,
        },
        secrets: { appSecret: "sec" },
        dataDir: dir,
        mediaDir: dir,
        signal: new AbortController().signal,
        settings: async () => ({ deferTimeoutMinutes: 10, imageMaxDownloadMb: 10 }) as never,
        log: () => {},
        onMessage: () => {},
        onGroups: () => {},
        onError: () => {},
      },
      {
        createBot: async () => ({
          api: { getToken: async () => "t" },
          start: async () => {},
          stop: async () => {},
          on: () => () => {},
          sendText: async (_t: unknown, content: string) => {
            texts.push(content);
            return { id: `q_${texts.length}` };
          },
          sendImage: async (_t: unknown, source: { localPath: string }) => {
            images.push(source.localPath);
            return { message: { id: "qi_1" } };
          },
          sendFile: async () => ({ message: { id: "qf_1" } }),
          sendTyping: async () => {},
          openStream: () => ({ update: async () => {}, complete: async () => {} }),
        }) as never,
      },
    );

    try {
      await adapter.start();
      await adapter.sendText({
        chatId: "u1",
        text: `详情见图\n![plot](${imgPath})`,
        card: { kind: "notice", title: "告警通知", fields: [{ label: "服务", value: "api-gateway" }] },
      });
      assert.equal(texts.length, 1);
      assert.ok(texts[0]!.includes("【告警通知】"));
      assert.ok(texts[0]!.includes("• 服务：api-gateway"));
      assert.deepEqual(images, [imgPath]);
    } finally {
      await adapter.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
