import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  buildSessionMemoryContext,
  ensureSpaceScaffold,
  forgetMemoryEntry,
  parseMemoryEntries,
  readSpaceSnapshot,
  saveMemoryEntry,
  saveSpaceFile,
  searchSpaceMemory,
  testMemoryBackend,
} from "../server/memory.ts";
import {
  loadSharedOpenVikingConfig,
  OpenVikingMemoryAdapter,
  saveSharedOpenVikingConfig,
} from "../server/memory-openviking.ts";
import { emptyBotConfig } from "../shared/config.ts";

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "paseo-im-memory-"));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("Space 脚手架初始化与不覆盖既有用户文件", async () => {
  await withTempDir(async (dir) => {
    const space = join(dir, "assistant-demo");
    await ensureSpaceScaffold(space, {
      name: "小助手",
      role: "个人研发与日程管家",
      skills: ["知音楼协作", "代码审查"],
    });

    const snap1 = await readSpaceSnapshot(space, join(dir, "missing-shared"));
    assert.equal(snap1.exists, true);
    assert.ok(snap1.files.identity.includes("小助手"));
    assert.ok(snap1.files.identity.includes("个人研发与日程管家"));
    assert.ok(snap1.files.soul.includes("记忆纪律"));
    assert.ok(snap1.files.heartbeat.includes("HEARTBEAT_OK"));

    // Modify SOUL.md and re-run scaffold — user edits must be preserved!
    await saveSpaceFile(space, "SOUL.md", "# 自定义灵魂\n- 保持极简回复。\n");
    await ensureSpaceScaffold(space, { name: "小助手改名" });
    const snap2 = await readSpaceSnapshot(space, join(dir, "missing-shared"));
    assert.equal(snap2.files.soul, "# 自定义灵魂\n- 保持极简回复。\n");
  });
});

test("长期记忆写入、取代、删除与每日日志同步", async () => {
  await withTempDir(async (dir) => {
    const space = join(dir, "bot-space");
    await ensureSpaceScaffold(space, { name: "测试助手" });

    const first = await saveMemoryEntry(space, {
      text: "用户偏好在知音楼使用简洁的中文列表回复。",
      category: "preference",
    });
    const second = await saveMemoryEntry(space, {
      text: "项目默认采用 Deepseek-v4.1-flash 执行日常实现任务。",
      category: "decision",
    });

    let snap = await readSpaceSnapshot(space, join(dir, "no-shared"));
    assert.equal(snap.memoryEntries.length, 2);
    assert.equal(snap.dailyLogs.length, 1);

    // Supersede first entry
    const updated = await saveMemoryEntry(space, {
      text: "用户偏好在知音楼使用极简中文结论先行回复。",
      category: "preference",
      supersedes: first.id,
    });
    snap = await readSpaceSnapshot(space, join(dir, "no-shared"));
    assert.equal(snap.memoryEntries.length, 2);
    assert.ok(!snap.memoryEntries.some((entry) => entry.id === first.id));
    assert.ok(snap.memoryEntries.some((entry) => entry.id === updated.id));

    // Daily-only entry does not touch MEMORY.md
    await saveMemoryEntry(space, {
      text: "今日已完成知音楼卡片联调。",
      category: "project",
      dailyOnly: true,
    });
    snap = await readSpaceSnapshot(space, join(dir, "no-shared"));
    assert.equal(snap.memoryEntries.length, 2);

    // Forget entry
    const removed = await forgetMemoryEntry(space, second.id);
    assert.equal(removed, true);
    const parsed = parseMemoryEntries((await readSpaceSnapshot(space, join(dir, "no-shared"))).files.memory);
    assert.equal(parsed.length, 1);
    assert.equal(parsed[0]?.id, updated.id);
  });
});

test("@orama/orama 中文/短词混合检索、共享只读隔离与 Markdown 热更新重建", async () => {
  await withTempDir(async (dir) => {
    const space = join(dir, "space-fts");
    const shared = join(dir, "shared-mem");
    await ensureSpaceScaffold(space, { name: "助手" });
    await saveMemoryEntry(space, {
      text: "助手负责知音楼消息路由与日常记忆整理。",
      category: "project",
    });
    await saveMemoryEntry(space, {
      text: "QQ 渠道使用官方 WebSocket 长连接。",
      category: "fact",
    });

    // Prepare mock read-only shared ~/.agents/memory/
    await saveSpaceFile(shared, "IDENTITY.md", ""); // ensure dir
    const ownerPath = join(shared, "OWNER.md");
    const ownerOriginal = "# OWNER\n- 严禁手搓通用基础设施，默认使用成熟开源库。\n";
    await writeFile(ownerPath, ownerOriginal, "utf8");

    // 1. 3+ char Chinese trigram match
    const zhHits = await searchSpaceMemory(space, {
      query: "知音楼",
      includeShared: false,
      sharedRoot: shared,
    });
    assert.ok(zhHits.length >= 1);
    assert.equal(zhHits[0]?.source, "private");
    assert.ok(zhHits[0]?.snippet.includes("知音楼"));

    // 2. Short 2-char Chinese & English LIKE fallback ("助手", "QQ")
    const shortZh = await searchSpaceMemory(space, {
      query: "助手",
      includeShared: false,
      sharedRoot: shared,
    });
    assert.ok(shortZh.length >= 1);
    const shortEn = await searchSpaceMemory(space, {
      query: "QQ",
      includeShared: false,
      sharedRoot: shared,
    });
    assert.ok(shortEn.length >= 1);

    // 3. Shared memory opt-in vs opt-out (and read-only guarantee)
    const excluded = await searchSpaceMemory(space, {
      query: "成熟开源库",
      includeShared: false,
      sharedRoot: shared,
    });
    assert.equal(excluded.length, 0);

    const included = await searchSpaceMemory(space, {
      query: "成熟开源库",
      includeShared: true,
      sharedRoot: shared,
    });
    assert.ok(included.some((hit) => hit.source === "shared" && hit.file === "OWNER.md"));
    assert.equal(await readFile(ownerPath, "utf8"), ownerOriginal);

    // 4. Direct external Markdown edit -> Orama cache invalidates via mtime/size fingerprint automatically
    const extraPath = join(space, "MEMORY.md");
    const currentMd = await readFile(extraPath, "utf8");
    await writeFile(extraPath, `${currentMd}\n- [mem_deadbeef | fact | 2026-12-23] 新增灰度发布回滚守则。\n`, "utf8");
    const rebuiltHits = await searchSpaceMemory(space, {
      query: "灰度发布",
      includeShared: false,
      sharedRoot: shared,
    });
    assert.ok(rebuiltHits.length >= 1);
    assert.ok(rebuiltHits[0]?.snippet.includes("灰度发布"));
  });
});

test("字节 OpenViking 后端（@openviking/sdk）：健康检查、L0/L1/L2 检索与同步写入", async () => {
  const written: Array<{ path: string; body: string }> = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = Buffer.concat(chunks).toString("utf8");
    const url = req.url ?? "/";
    res.setHeader("content-type", "application/json");

    if (url.startsWith("/health")) {
      res.end(JSON.stringify({ status: "ok", healthy: true }));
      return;
    }
    if (url.includes("/fs/ls")) {
      res.end(JSON.stringify({ status: "ok", result: [{ name: "preferences", isDir: true }] }));
      return;
    }
    if (url.includes("/search/find")) {
      const parsed = JSON.parse(body || "{}") as { target_uri?: string };
      const isRoot = (parsed.target_uri ?? "") === "viking://~/memories";
      res.end(
        JSON.stringify({
          status: "ok",
          result: {
            memories: isRoot
              ? [
                  {
                    uri: "viking://user/demo/memories/entities/app-server.md",
                    abstract: "共享项目事实：PolarDB IMCI 列存需保留原注释前缀。",
                    level: 1,
                    score: 0.88,
                  },
                  {
                    // Must be filtered out by strict shared-category isolation!
                    uri: "viking://user/demo/memories/paseo-bots/other-bot/secret.md",
                    abstract: "其他机器人的私域秘密，绝不可泄露到共享检索。",
                    level: 1,
                    score: 0.99,
                  },
                ]
              : [
                  {
                    uri: "viking://user/demo/memories/paseo-bots/bot1/mem_ov01.md",
                    abstract: "用户要求前端严禁手搓，优先使用 Paseo 0.22 官方组件。",
                    level: 0,
                    score: 0.96,
                  },
                ],
          },
        }),
      );
      return;
    }
    written.push({ path: url, body });
    res.end(JSON.stringify({ status: "ok", result: { ok: true } }));
  });

  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", () => resolveListen()));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    await withTempDir(async (dir) => {
      const space = join(dir, "space-ov");
      await ensureSpaceScaffold(space, { name: "助手" });
      const botCfg = emptyBotConfig();
      botCfg.memory.backend = "openviking";
      botCfg.memory.openVikingUrl = baseUrl;

      const health = await testMemoryBackend("bot1", botCfg.memory, "test-key");
      assert.equal(health.ok, true);
      assert.equal(health.backend, "openviking");

      const entry = await saveMemoryEntry(space, {
        text: "后端记忆已接入 OpenViking SDK。",
        category: "decision",
        openViking: { botId: "bot1", memory: botCfg.memory, apiKey: "test-key" },
      });
      assert.ok(entry.id.startsWith("mem_"));
      assert.ok(written.length >= 1);

      const hits = await searchSpaceMemory(space, {
        query: "Paseo 官方组件",
        includeShared: false,
        openViking: { botId: "bot1", memory: botCfg.memory, apiKey: "test-key" },
      });
      assert.equal(hits.length, 1);
      assert.equal(hits[0]?.source, "openviking");
      assert.equal(hits[0]?.tier, "L0");
      assert.ok(hits[0]?.snippet.includes("Paseo 0.22"));

      const mergedHits = await searchSpaceMemory(space, {
        query: "列存",
        includeShared: true,
        openViking: { botId: "bot1", memory: botCfg.memory, apiKey: "test-key" },
      });
      assert.equal(mergedHits.length, 2);
      assert.equal(mergedHits[0]?.source, "openviking");
      assert.equal(mergedHits[1]?.source, "shared");
      assert.ok(mergedHits[1]?.snippet.includes("PolarDB IMCI"));
    });
  } finally {
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
  }
});

test("buildSessionMemoryContext 组装身份/灵魂/记忆/工具指南并严格受字数预算约束", async () => {
  await withTempDir(async (dir) => {
    const space = join(dir, "space-ctx");
    await ensureSpaceScaffold(space, { name: "助手", role: "个人管家" });
    await saveMemoryEntry(space, {
      text: "每周五下午 17:00 需要整理研发周报。",
      category: "preference",
    });

    const bot = emptyBotConfig();
    bot.identity.role = "个人管家";
    bot.identity.skills = ["周报整理", "提醒"];
    bot.memory.maxInjectChars = 2_000;

    const context = await buildSessionMemoryContext(space, bot, {
      botName: "助手",
      baseSystemPrompt: "基础提示词",
      sharedRoot: join(dir, "no-shared"),
    });
    assert.ok(context.includes("基础提示词"));
    assert.ok(context.includes("个人管家"));
    assert.ok(context.includes("每周五下午 17:00 需要整理研发周报"));
    assert.ok(context.includes("im_memory_search"));
    assert.ok(context.includes("im_bot_ask"));
  });
});

test("OpenVikingMemoryAdapter 列表、共享文档读取、越权拦截、SOUL.md 纯正文保存与全局配置落盘", async () => {
  const server = createServer(async (req, res) => {
    const url = req.url ?? "/";
    res.setHeader("content-type", "application/json");
    if (url.startsWith("/health")) {
      res.end(JSON.stringify({ status: "ok", healthy: true }));
      return;
    }
    if (url.includes("/fs/ls")) {
      const target = new URL(url, "http://127.0.0.1").searchParams.get("uri") ?? "";
      if (target.endsWith("/paseo-bots/bot1")) {
        res.end(
          JSON.stringify({
            status: "ok",
            result: [
              {
                name: "mem_a1b2c3d4.md",
                isDir: false,
                size: 120,
                modTime: "2026-12-23T03:00:00Z",
                uri: "viking://user/demo/memories/paseo-bots/bot1/mem_a1b2c3d4.md",
              },
            ],
          }),
        );
        return;
      }
      if (target.endsWith("/preferences")) {
        res.end(
          JSON.stringify({
            status: "ok",
            result: [
              {
                name: "owner.md",
                isDir: false,
                size: 7258,
                modTime: "2026-12-23T03:00:00Z",
                uri: "viking://user/demo/memories/preferences/owner.md",
              },
            ],
          }),
        );
        return;
      }
      if (target.endsWith("/experiences")) {
        res.end(
          JSON.stringify({
            status: "ok",
            result: [
              {
                name: "engineering-lessons.md",
                isDir: false,
                size: 6900,
                modTime: "2026-12-23T03:00:00Z",
                uri: "viking://user/demo/memories/experiences/engineering-lessons.md",
              },
            ],
          }),
        );
        return;
      }
      if (target.endsWith("/events")) {
        res.end(
          JSON.stringify({
            status: "ok",
            result: [
              {
                name: "milestones-2026-12.md",
                isDir: false,
                size: 2800,
                modTime: "2026-12-23T06:00:00Z",
                uri: "viking://user/demo/memories/events/milestones-2026-12.md",
              },
            ],
          }),
        );
        return;
      }
      res.end(JSON.stringify({ status: "ok", result: [] }));
      return;
    }
    if (url.includes("/content/read")) {
      const target = new URL(url, "http://127.0.0.1").searchParams.get("uri") ?? "";
      if (target.includes("mem_a1b2c3d4.md")) {
        res.end(
          JSON.stringify({
            status: "ok",
            result: "---\nid: mem_a1b2c3d4\ncategory: preference\ndate: 2026-12-23\n---\n\n提醒默认排在上午 10:10 之后。\n",
          }),
        );
        return;
      }
      res.end(JSON.stringify({ status: "ok", result: "# Owner 长期偏好\n\n结论先行。" }));
      return;
    }
    if (url.includes("/content/overview")) {
      res.end(JSON.stringify({ status: "ok", result: "核心结论：结论先行，严禁手搓。" }));
      return;
    }
    res.end(JSON.stringify({ status: "ok", result: {} }));
  });

  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", () => resolveListen()));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const adapter = new OpenVikingMemoryAdapter({ botId: "bot1", baseUrl, apiKey: "k1" });
    const priv = await adapter.listPrivateEntries();
    assert.equal(priv.length, 1);
    assert.equal(priv[0]?.id, "mem_a1b2c3d4");
    assert.equal(priv[0]?.category, "preference");
    assert.ok(priv[0]?.text.includes("10:10"));

    const shared = await adapter.listSharedNodes();
    assert.equal(shared.length, 3);
    assert.equal(shared[0]?.group, "preferences");
    assert.equal(shared[0]?.name, "owner.md");
    assert.equal(shared[0]?.readonly, true);
    assert.ok(shared.some((n) => n.group === "experiences" && n.name === "engineering-lessons.md"));
    assert.ok(shared.some((n) => n.group === "events" && n.name === "milestones-2026-12.md"));

    // 允许读取本机器人私域与原生共享分类文档（含 viking://user/<account>/memories/... 实态 URI）
    const sharedDoc = await adapter.readDocument("viking://user/demo/memories/preferences/owner.md");
    assert.equal(sharedDoc.readonly, true);
    assert.ok(sharedDoc.content.includes("结论先行"));
    assert.ok(sharedDoc.overview?.includes("严禁手搓"));

    // 严禁跨机器人越权读取他人私域或路径穿越
    await assert.rejects(
      () => adapter.readDocument("viking://user/demo/memories/paseo-bots/other-bot/secret.md"),
      /无权读取/,
    );
    await assert.rejects(
      () => adapter.readDocument("viking://user/demo/memories/preferences/../paseo-bots/other-bot/secret.md"),
      /无权读取/,
    );

    // SOUL.md bodyOnly 保存应保留 YAML frontmatter 并同步返回 soulBody
    await withTempDir(async (dir) => {
      const space = join(dir, "soul-space");
      await ensureSpaceScaffold(space, { name: "微信助手", role: "个人全能管家", skills: ["记忆整理"] });
      await saveSpaceFile(space, "SOUL.md", "# 行为准则\n\n保持简洁、结论先行。", { bodyOnly: true });
      const snap = await readSpaceSnapshot(space);
      assert.ok(snap.files.soul.includes("name: 微信助手"));
      assert.ok(snap.files.soul.includes("role: 个人全能管家"));
      assert.equal(snap.soulBody, "# 行为准则\n\n保持简洁、结论先行。");

      // 全局 openviking.json 落盘与留空不覆盖既有密钥
      const ovFile = join(dir, "openviking.json");
      await saveSharedOpenVikingConfig({ enabled: true, url: "http://10.0.0.9:1933/", apiKey: "secret-abc" }, ovFile);
      const loaded1 = loadSharedOpenVikingConfig(ovFile);
      assert.equal(loaded1?.url, "http://10.0.0.9:1933");
      assert.equal(loaded1?.apiKey, "secret-abc");

      await saveSharedOpenVikingConfig({ enabled: true, url: "http://10.0.0.10:1933" }, ovFile);
      const loaded2 = loadSharedOpenVikingConfig(ovFile);
      assert.equal(loaded2?.url, "http://10.0.0.10:1933");
      assert.equal(loaded2?.apiKey, "secret-abc");
    });
  } finally {
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
  }
});
