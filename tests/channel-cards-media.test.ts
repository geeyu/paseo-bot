import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { inflateRawSync } from "node:zlib";
import {
  buildFeishuInteractiveCard,
  extractMarkdownImages,
  formatFallbackCardText,
  materializeExtractedImages,
} from "../server/channels/card-renderer.ts";
import { FeishuAdapter } from "../server/channels/feishu/index.ts";
import { QqAdapter } from "../server/channels/qq/index.ts";
import { buildZipBuffer, createZipBufferAsync } from "../server/zip.ts";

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

  it("blocks DNS rebinding / domains resolving to private or loopback IPv4/IPv6 addresses", async () => {
    const dir = mkdtempSync(join(tmpdir(), "paseo-img-dns-ssrf-"));
    const fetchedUrls: string[] = [];
    const dnsMap: Record<string, Array<{ address: string; family: number }>> = {
      "loopback.attacker.test": [{ address: "127.0.0.1", family: 4 }],
      "intranet.attacker.test": [{ address: "10.0.0.1", family: 4 }],
      "v6loop.attacker.test": [{ address: "::1", family: 6 }],
      "v4mapped.attacker.test": [{ address: "::ffff:127.0.0.1", family: 6 }],
      "dual-evil.attacker.test": [
        { address: "93.184.216.34", family: 4 },
        { address: "169.254.169.254", family: 4 },
      ],
      "public.safe.test": [{ address: "93.184.216.34", family: 4 }],
    };

    try {
      const { images } = extractMarkdownImages([
        "![a](https://loopback.attacker.test/a.png)",
        "![b](https://intranet.attacker.test/b.png)",
        "![c](https://v6loop.attacker.test/c.png)",
        "![d](https://v4mapped.attacker.test/d.png)",
        "![e](https://dual-evil.attacker.test/e.png)",
      ].join("\n"));

      const blockedItems = await materializeExtractedImages(images, dir, {
        dnsLookup: async (host) => dnsMap[host] ?? [],
        fetchImpl: (async (url: string | URL | Request) => {
          fetchedUrls.push(String(url));
          return new Response(Buffer.from([0x89, 0x50, 0x4e, 0x47]), {
            status: 200,
            headers: { "content-type": "image/png" },
          });
        }) as unknown as typeof fetch,
      });

      assert.equal(fetchedUrls.length, 0, "all private/loopback DNS targets must be blocked before fetch");
      assert.equal(blockedItems.length, 0, "blocked SSRF URLs must not leak into fallback items");

      const { images: safeImages } = extractMarkdownImages("![ok](https://public.safe.test/ok.png)");
      const okItems = await materializeExtractedImages(safeImages, dir, {
        dnsLookup: async (host) => dnsMap[host] ?? [],
        fetchImpl: (async (url: string | URL | Request) => {
          fetchedUrls.push(String(url));
          return new Response(Buffer.from([0x89, 0x50, 0x4e, 0x47]), {
            status: 200,
            headers: { "content-type": "image/png" },
          });
        }) as unknown as typeof fetch,
      });
      assert.deepEqual(fetchedUrls, ["https://public.safe.test/ok.png"]);
      assert.equal(okItems.length, 1);
      for (const item of okItems) await item.cleanup();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("renders Feishu Card 2.0 coverImageUrl and degrades non-HTTP deep links like paseo:// instead of dropping them", () => {
    const card = buildFeishuInteractiveCard("请查看会话详情。", {
      kind: "notice",
      title: "会话就绪",
      coverImageUrl: "https://cdn.example.com/cover.png",
      actionUrl: "paseo://workspace/demo/agent/42",
      actionLabel: "打开会话",
    }) as {
      body: { elements: Array<{ tag: string; content?: string; url?: string }> };
    };

    assert.ok(
      card.body.elements.some(
        (el) => el.tag === "markdown" && el.content?.includes("https://cdn.example.com/cover.png"),
      ),
      "coverImageUrl should be rendered in Feishu Card 2.0",
    );
    assert.equal(
      card.body.elements.some((el) => el.tag === "button"),
      false,
      "non-HTTP deep link must not produce an invalid Feishu HTTP button",
    );
    assert.ok(
      card.body.elements.some(
        (el) =>
          el.tag === "markdown"
          && el.content?.includes("打开会话")
          && el.content?.includes("paseo://workspace/demo/agent/42"),
      ),
      "paseo:// deep link should be degraded to readable text prompt instead of being dropped",
    );
  });

  it("builds ZIP archives asynchronously via createZipBufferAsync matching sync output", async () => {
    const mtime = new Date("2026-12-25T10:00:00.000Z");
    const payload = Buffer.from("paseo-bot-log-line\n".repeat(500), "utf8");
    const entries = [
      { name: "report/summary.txt", data: payload, mtime },
      { name: "images/shot.png", data: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), mtime },
    ];
    const syncBuf = buildZipBuffer(entries);
    const asyncBuf = await createZipBufferAsync(entries);

    assert.equal(asyncBuf.readUInt32LE(0), 0x04034b50);
    assert.equal(Buffer.compare(asyncBuf, syncBuf), 0, "async ZIP bytes should match sync ZIP bytes identically");

    // Verify first entry uses DEFLATE and inflates back to exact payload
    const method = asyncBuf.readUInt16LE(8);
    const compSize = asyncBuf.readUInt32LE(18);
    const nameLen = asyncBuf.readUInt16LE(26);
    assert.equal(method, 8);
    const inflated = inflateRawSync(asyncBuf.subarray(30 + nameLen, 30 + nameLen + compSize));
    assert.equal(Buffer.compare(inflated, payload), 0);
  });
});
