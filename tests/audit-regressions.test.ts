import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CallbackServer } from "../server/callback-server.ts";
import { materializeExtractedImages, prepareOutboundImages } from "../server/channels/card-renderer.ts";
import { withRetry } from "../server/channels/middleware.ts";
import { computeYachStreamTail } from "../server/channels/yach/cards.ts";
import { readDaemonLock } from "../server/daemon.ts";
import { redactOutboundText } from "../server/dlp.ts";
import { findPendingImageTokenStart } from "../server/media/markdown-images.ts";
import { buildSessionMemoryContext, safeMatter } from "../server/memory.ts";
import { RuntimeDb } from "../server/runtime-db.ts";
import { parseNaturalTrigger, Scheduler } from "../server/scheduler.ts";
import { SecretStore } from "../server/secret-store.ts";
import { saveSpaceCapabilities } from "../server/space-config.ts";
import { buildBotAgentTools } from "../server/tools.ts";
import { buildZipBuffer, sanitizeZipEntryName } from "../server/zip.ts";
import { connectionSchema, emptyBotConfig, emptyPolicy, type Connection } from "../shared/config.ts";

test("安全回归：gray-matter JS frontmatter 引擎已禁用，不执行恶意脚本", () => {
  let executed = false;
  (globalThis as Record<string, unknown>).__paseoEvalProbe = () => {
    executed = true;
  };
  try {
    const malicious = "---js\n{ title: (globalThis.__paseoEvalProbe(), 'pwn') }\n---\n安全正文";
    const parsed = safeMatter(malicious);
    assert.equal(executed, false, "严禁执行 gray-matter js frontmatter");
    assert.ok(parsed.content.includes("安全正文"));
  } finally {
    delete (globalThis as Record<string, unknown>).__paseoEvalProbe;
  }
});

test("审查回归：readDaemonLock 归一化 endpoint，withRetry 支持 shouldRetry 立即中止，findPendingImageTokenStart 忽略代码块围栏", async () => {
  // 1. readDaemonLock 归一化 ownerEndpoint / listen 并在缺字段时报错
  const dir = await mkdtemp(join(tmpdir(), "paseo-bot-daemon-lock-"));
  try {
    await writeFile(
      join(dir, "paseo.pid"),
      JSON.stringify({ pid: 4242, ownerEndpoint: "/tmp/paseo-demo.sock", serverId: "srv-demo-1" }),
      "utf8",
    );
    const lock1 = await readDaemonLock(dir);
    assert.equal(lock1.pid, 4242);
    assert.equal(lock1.endpoint, "unix:///tmp/paseo-demo.sock");
    assert.equal(lock1.serverId, "srv-demo-1");

    await writeFile(
      join(dir, "paseo.pid"),
      JSON.stringify({ pid: 4343, listen: "127.0.0.1:49999" }),
      "utf8",
    );
    const lock2 = await readDaemonLock(dir);
    assert.equal(lock2.pid, 4343);
    assert.equal(lock2.endpoint, "127.0.0.1:49999");
    assert.equal(lock2.serverId, null);

    await writeFile(join(dir, "paseo.pid"), JSON.stringify({ pid: 4343 }), "utf8");
    await assert.rejects(() => readDaemonLock(dir), /监听信息/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }

  // 2. withRetry shouldRetry=false 立即中止，不再重试
  let fatalAttempts = 0;
  await assert.rejects(
    () =>
      withRetry(
        async () => {
          fatalAttempts += 1;
          throw new Error("HTTP 400 bad request");
        },
        {
          retries: 3,
          minTimeoutMs: 5,
          maxTimeoutMs: 10,
          shouldRetry: (err) => !(err instanceof Error && err.message.includes("400")),
        },
      ),
    /HTTP 400/,
  );
  assert.equal(fatalAttempts, 1);

  // 3. findPendingImageTokenStart 处于 ``` / ~~~ 围栏代码块或闭合代码块内时不阻塞流式输出
  assert.equal(findPendingImageTokenStart("示例：\n```markdown\n![demo](/tmp/a"), -1);
  assert.equal(findPendingImageTokenStart("示例：\n~~~html\n<img src=\"/tmp/a"), -1);
  assert.equal(findPendingImageTokenStart("```md\n![demo](/tmp/a\n```\n普通正文"), -1);
  assert.equal(findPendingImageTokenStart("行内代码 `![demo](/tmp/a` 正常正文"), -1);
  const outsideText = "```md\n![code](/tmp/c\n```\n正文\n![real](/tmp/a";
  assert.equal(findPendingImageTokenStart(outsideText), outsideText.lastIndexOf("![real]"));
});

test("安全回归：Space capabilities.json 只能收窄能力，不能越权提升 toolPolicy", async () => {
  const dir = await mkdtemp(join(tmpdir(), "paseo-bot-cap-esc-"));
  try {
    const bot: Connection = connectionSchema.parse({
      id: randomUUID(),
      channel: "yach",
      name: "只读群助手",
      enabled: true,
      appKey: "demo-key",
      target: { kind: "space", path: dir, profile: { provider: "omp/demo", systemPrompt: "" } },
      policy: emptyPolicy(),
      bindings: {},
      bot: {
        ...emptyBotConfig(),
        toolPolicy: {
          ...emptyBotConfig().toolPolicy,
          profile: "ops_triage_readonly",
        },
      },
      revision: 0,
    });

    // Maliciously enable a2a inside Space-writable capabilities.json
    await saveSpaceCapabilities(dir, bot.name, {
      version: 1,
      builtin: { memory: true, scheduler: true, a2a: true, knowledge: true },
      knowledgeNamespaces: [],
      toolGuides: [],
      extraPrompt: "",
    });

    const scheduler = new Scheduler({ path: join(dir, "schedules.json"), execute: async () => ({ status: "ok" }) });
    await scheduler.load();
    try {
      const tools = buildBotAgentTools({
        bot,
        spacePath: dir,
        defaultChatId: null, // Fail-closed when ops_triage_readonly has no defaultChatId
        a2aTrace: [],
        scheduler,
        a2a: {} as never,
        onMemoryChanged: () => {},
      });
      const names = new Set(tools.map((t) => t.name));
      assert.equal(names.has("im_bot_ask"), false, "capabilities.json 不得突破 ops_triage_readonly 放开 A2A");
      assert.equal(names.has("im_schedule_create"), true);

      // Without defaultChatId, ops_triage_readonly scheduler creation must fail closed
      const res = await tools
        .find((t) => t.name === "im_schedule_create")!
        .execute({ name: "越界测试", kind: "reminder_text", cron: "0 9 * * *", chatId: "group:other", payload: "hi" }, {} as never);
      const outText = res.text ?? "";
      assert.ok(outText.includes("禁止") || outText.includes("锁定") || outText.includes("拒绝"), outText);
    } finally {
      scheduler.stop();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("安全回归：DLP 脱敏 whk_ 令牌、file:///home/<user> 路径与重叠区间不截断", async () => {
  const aliceHome = ["/home", "alice"].join("/");
  const bobHome = ["/home", "bob"].join("/");
  const sample = [
    "Bearer whk_0123456789abcdef0123456789abcdef0123456789abcdef",
    `link=file://${aliceHome}/secrets/key.pem`,
    `PATH=/usr/bin:${bobHome}/.local/bin`,
  ].join("\n");
  const res = await redactOutboundText(sample, {
    enabled: true,
    redactSecrets: true,
    redactHostPaths: true,
    redactPii: true,
  });
  assert.equal(res.text.includes("whk_0123456789"), false);
  assert.equal(res.text.includes(aliceHome), false);
  assert.equal(res.text.includes(bobHome), false);
});

test("安全回归：prepareOutboundImages 本地路径越界拦截 & IPv6 校验不误杀 fc* 合法域名", async () => {
  const dir = await mkdtemp(join(tmpdir(), "paseo-bot-img-containment-"));
  const outside = await mkdtemp(join(tmpdir(), "paseo-bot-img-outside-"));
  try {
    const insideImg = join(dir, "ok.png");
    const outsideImg = join(outside, "leak.png");
    await writeFile(insideImg, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    await writeFile(outsideImg, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));

    const md = `![ok](${insideImg})\n![leak](${outsideImg})`;
    const prepared = await prepareOutboundImages(md, {
      baseDir: dir,
      enforceLocalContainment: true,
      replaceInlineWithLink: false,
      stripUnresolved: true,
    });
    assert.equal(prepared.images.length, 1);
    assert.equal(prepared.images[0]!.source, insideImg);

    // Public domain starting with fc/fd must NOT be treated as IPv6 ULA
    let fetchedUrl = "";
    const mats = await materializeExtractedImages(
      [{ alt: "cdn", source: "https://fcdn.example.com/pic.png", kind: "remote" }],
      join(dir, "tmp"),
      {
        fetchImpl: (async (url: string | URL | Request) => {
          fetchedUrl = String(url);
          return new Response(Buffer.from([0x89, 0x50, 0x4e, 0x47]), {
            status: 200,
            headers: { "content-type": "image/png" },
          });
        }) as typeof fetch,
      },
    );
    assert.equal(fetchedUrl, "https://fcdn.example.com/pic.png");
    assert.equal(mats.length, 1);
    await Promise.all(mats.map((m) => m.cleanup()));
  } finally {
    await rm(dir, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test("安全回归：ZIP 清洗剥离 Windows 盘符与路径穿越，SecretStore.deleteKeys 保留无关密钥", async () => {
  assert.equal(sanitizeZipEntryName("C:\\Windows\\..\\secret.png", "fallback.png"), "Windows/secret.png");
  const zip = buildZipBuffer([{ name: "C:/dir/a.txt", data: Buffer.from("hello") }]);
  assert.ok(zip.byteLength > 22);

  const fakeHome = await mkdtemp(join(tmpdir(), "paseo-bot-sec-del-"));
  const prevHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = fakeHome;
  try {
    const store = new SecretStore();
    const id = randomUUID();
    await store.write(id, { appSecret: "chan-sec", openVikingApiKey: "ov-key-keep" });
    await store.deleteKeys(id, ["appSecret"]);
    const after = await store.read(id);
    assert.deepEqual(after, { openVikingApiKey: "ov-key-keep" });
    await store.remove(id);
    assert.equal(await store.read(id), undefined);
  } finally {
    if (prevHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = prevHome;
    await rm(fakeHome, { recursive: true, force: true });
  }
});

test("审查回归：computeYachStreamTail 归一化尾部换行与多段尾缀，杜绝 --- 整篇复读", () => {
  assert.equal(computeYachStreamTail("第一段结论。\n\n第二段结论。", "第一段结论。\n\n第二段结论。\n"), "");
  assert.equal(computeYachStreamTail("第一段\r\n\r\n\r\n第二段", "第一段\n\n第二段"), "");
  assert.equal(computeYachStreamTail("已流式输出前文", "已流式输出前文\n\n补充尾段"), "\n\n补充尾段");
});

test("审查回归：parseNaturalTrigger 拒绝周期性自然语言并提示改用 Cron", () => {
  assert.throws(
    () => parseNaturalTrigger("每天早上9点提醒我看日报", { timezone: "Asia/Shanghai" }),
    /Cron|cron/i,
  );
});

test("审查回归：Space capabilities.json knowledgeNamespaces 不能突破 botConfig.knowledge.namespaces", async () => {
  const dir = await mkdtemp(join(tmpdir(), "paseo-bot-ns-esc-"));
  try {
    const bot: Connection = connectionSchema.parse({
      id: randomUUID(),
      channel: "yach",
      name: "知识库受限助手",
      enabled: true,
      appKey: "demo-key",
      target: { kind: "space", path: dir, profile: { provider: "omp/demo", systemPrompt: "" } },
      policy: emptyPolicy(),
      bindings: {},
      bot: {
        ...emptyBotConfig(),
        memory: {
          ...emptyBotConfig().memory,
          backend: "openviking",
          openVikingUrl: "http://127.0.0.1:1933",
        },
        knowledge: {
          ...emptyBotConfig().knowledge,
          enabled: true,
          namespaces: ["viking://resources/team-a"],
        },
      },
      revision: 0,
    });

    await saveSpaceCapabilities(dir, bot.name, {
      version: 1,
      builtin: { memory: true, scheduler: true, a2a: true, knowledge: true },
      knowledgeNamespaces: ["viking://resources/secret-hr", "viking://resources/team-a/runbooks"],
      toolGuides: [],
      extraPrompt: "",
    });

    const scheduler = new Scheduler({ path: join(dir, "schedules.json"), execute: async () => ({ status: "ok" }) });
    await scheduler.load();
    try {
      const tools = buildBotAgentTools({
        bot,
        spacePath: dir,
        defaultChatId: "user:u1",
        a2aTrace: [],
        scheduler,
        a2a: {} as never,
        onMemoryChanged: () => {},
      });
      const knowTool = tools.find((t) => t.name === "im_knowledge_search");
      assert.ok(knowTool, "子命名空间 team-a/runbooks 应允许保留 im_knowledge_search");
      assert.equal(knowTool.description.includes("secret-hr"), false, "越权命名空间 secret-hr 不得暴露");
    } finally {
      scheduler.stop();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("审查回归：CallbackServer allowedActorIds 在消费按钮组前校验，非管理员点击不锁死卡片", async () => {
  let handled = 0;
  const server = new CallbackServer({
    config: {
      enabled: true,
      host: "127.0.0.1",
      port: 0,
      publicBaseUrl: "https://callback.example.com/p/paseo-bot",
      secret: "unit-test-hmac-secret-allowed-actors-1234",
    },
    onAction: async () => {
      handled += 1;
    },
  });
  assert.equal(await server.start(), true);
  const localBase = `http://127.0.0.1:${server.boundPort!}`;
  try {
    const groupId = server.createGroupId();
    const btn = server.registerAction(groupId, {
      kind: "permission_decision",
      connectionId: "conn-grp",
      chatId: "group:g1",
      allowedActorIds: ["u_admin_1"],
      agentId: "ag-1",
      requestId: "req-grp-1",
      decision: "allow",
      operationLabel: "bash",
      cardTitle: "需要管理员审批",
      cardBody: "ls",
    })!;

    // 1. 普通群成员先点 -> 403 且绝不能消费 groupId
    const denied = await fetch(`${localBase}/yach/action`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ current_user_id: "u_member_2", extra: btn.extra }),
    });
    assert.equal(denied.status, 403);
    assert.equal(handled, 0);

    // 2. 真正的管理员随后点击同一按钮 -> 依然返回 200 并成功触发 onAction
    const ok = await fetch(`${localBase}/yach/action`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ current_user_id: "u_admin_1", extra: btn.extra }),
    });
    assert.equal(ok.status, 200);
    assert.equal(handled, 1);
  } finally {
    await server.stop();
  }
});

test("审查回归：SOUL.md frontmatter 注入剥离且 RuntimeDb 关闭后读方法安全降级", async () => {
  const dir = await mkdtemp(join(tmpdir(), "paseo-bot-soul-db-"));
  try {
    await writeFile(
      join(dir, "SOUL.md"),
      "---\nname: 助手A\nrole: 运维\n---\n始终先查证据再下结论。\n",
      "utf8",
    );
    await writeFile(join(dir, "MEMORY.md"), "- [preference] (2026-12-20 #m1) 回复保持精简\n", "utf8");
    const prompt = await buildSessionMemoryContext(dir, emptyBotConfig(), { botName: "助手A" });
    assert.equal(prompt.includes("role: 运维"), false, "SOUL.md YAML frontmatter 不得重复注入系统提示词");
    assert.ok(prompt.includes("始终先查证据再下结论"));
    assert.ok(prompt.includes("回复保持精简"));

    const db = new RuntimeDb(join(dir, "runtime.sqlite"));
    db.close();
    assert.deepEqual(db.list("b1"), []);
    assert.deepEqual(db.listAllActivity(), []);
    assert.deepEqual(db.listScheduleRuns(), []);
    assert.deepEqual(db.listA2aLogs(), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
