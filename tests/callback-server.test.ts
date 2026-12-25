import assert from "node:assert/strict";
import { mkdtemp, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { PaseoApi } from "@getpaseo/client";
import { Bridge, type BridgeDeps } from "../server/bridge.ts";
import { BUILT_IN_REPORT_URL_RE } from "../server/callback-media.ts";
import { CallbackServer, type CallbackContext, type CardActionSpec } from "../server/callback-server.ts";
import type { ChannelAdapter } from "../server/channels/types.ts";
import { buildYachSscardPayload } from "../server/channels/yach/cards.ts";
import { DeferredRegistry } from "../server/deferred.ts";
import { ManagerOpsService } from "../server/manager-ops.ts";
import { ManagerStudioService } from "../server/manager-studio.ts";
import { buildSessionMemoryContext, ensureSpaceScaffold, resolveSessionToolAvailability } from "../server/memory.ts";
import { AgentQueue } from "../server/queue.ts";
import { Router } from "../server/routing.ts";
import { RuntimeDb } from "../server/runtime-db.ts";
import { saveSpaceCapabilities } from "../server/space-config.ts";
import { StateStore } from "../server/state-store.ts";
import { buildBotAgentTools } from "../server/tools.ts";
import { WebhookManager } from "../server/webhooks.ts";
import { connectionSchema, emptyBotConfig, emptyPolicy, type Connection } from "../shared/config.ts";
import type { NormalizedMessage, OutboundCard, OutboundText, SendResult } from "../shared/model.ts";
import { imSettings } from "../shared/settings.ts";

test("CallbackServer：/healthz、HMAC 验签、越权拦截、同组互斥防重放与 64 位 msg_id 保留", async () => {
  const handled: Array<{ spec: CardActionSpec; ctx: CallbackContext }> = [];
  const server = new CallbackServer({
    config: {
      enabled: true,
      host: "127.0.0.1",
      port: 0,
      publicBaseUrl: "https://callback.example.com/p/paseo-bot",
      secret: "unit-test-hmac-secret-0123456789abcdef",
    },
    onAction: async (spec, ctx) => {
      handled.push({ spec, ctx });
    },
  });

  assert.equal(await server.start(), true);
  const port = server.boundPort!;
  assert.ok(port > 0);
  const localBase = `http://127.0.0.1:${port}`;

  try {
    // 1. /healthz 与带前缀 /p/paseo-bot/healthz 均返回 200
    const h1 = await fetch(`${localBase}/healthz`);
    assert.equal(h1.status, 200);
    const h1Json = (await h1.json()) as { ok: boolean };
    assert.equal(h1Json.ok, true);

    const h2 = await fetch(`${localBase}/p/paseo-bot/healthz`);
    assert.equal(h2.status, 200);

    // 2. 注册同组互斥按钮（allow + deny）
    const groupId = server.createGroupId();
    const allowBtn = server.registerAction(groupId, {
      kind: "permission_decision",
      connectionId: "conn-1",
      chatId: "user:u_owner",
      expectedUserId: "u_owner",
      agentId: "ag-1",
      requestId: "req-1",
      decision: "allow",
      operationLabel: "bash",
      cardTitle: "需要授权",
      cardBody: "ls -la",
    })!;
    const denyBtn = server.registerAction(groupId, {
      kind: "permission_decision",
      connectionId: "conn-1",
      chatId: "user:u_owner",
      expectedUserId: "u_owner",
      agentId: "ag-1",
      requestId: "req-1",
      decision: "deny",
      operationLabel: "bash",
      cardTitle: "需要授权",
      cardBody: "ls -la",
    })!;
    assert.equal(allowBtn.callbackUrl, "https://callback.example.com/p/paseo-bot/yach/action");

    // 3. 伪造签名必须被 403 拒绝
    const forged = await fetch(`${localBase}/yach/action`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ current_user_id: "u_owner", extra: '{"v":1,"id":"deadbeefdeadbeef","s":"forged"}' }),
    });
    assert.equal(forged.status, 403);
    assert.equal(handled.length, 0);

    // 4. 越权用户点击（非 expectedUserId）必须被 403 拒绝且不消费按钮
    const wrongActor = await fetch(`${localBase}/yach/action`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ current_user_id: "u_stranger", extra: allowBtn.extra }),
    });
    assert.equal(wrongActor.status, 403);
    assert.equal(handled.length, 0);

    // 5. 合法用户点击成功，且保留 64 位整数 msg_id 精度
    const okResp = await fetch(`${localBase}/yach/action`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: `{"current_user_id":"u_owner","current_user_name":"demo_owner","msg_id":100000000000000001,"session_id":"u_owner","session_type":1,"extra":${JSON.stringify(allowBtn.extra)}}`,
    });
    assert.equal(okResp.status, 200);
    assert.equal(handled.length, 1);
    assert.equal(handled[0]!.ctx.messageId, "100000000000000001");
    assert.equal(handled[0]!.spec.kind, "permission_decision");

    // 6. 重放同一按钮或同组互斥兄弟按钮（deny）均不再二次触发
    const replay1 = await fetch(`${localBase}/yach/action`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ current_user_id: "u_owner", extra: allowBtn.extra }),
    });
    assert.equal(replay1.status, 200);
    const replay2 = await fetch(`${localBase}/yach/action`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ current_user_id: "u_owner", extra: denyBtn.extra }),
    });
    assert.equal(replay2.status, 200);
    assert.equal(handled.length, 1, "同组互斥按钮被消费后不得二次执行");
  } finally {
    await server.stop();
  }
});

test("buildYachSscardPayload 正确渲染交互 request 按钮、互斥标记与二次确认弹窗", () => {
  const payload = buildYachSscardPayload("申请执行 `git status`", {
    kind: "alert",
    title: "🔐 需要操作授权",
    actions: [
      {
        id: "approve_perm",
        label: "✅ 允许执行",
        style: "primary",
        callbackUrl: "https://callback.example.com/p/paseo-bot/yach/action",
        extra: '{"v":1,"id":"abc","s":"sig"}',
        clickedLabel: "已允许",
      },
      {
        id: "deny_perm",
        label: "❌ 拒绝",
        style: "danger",
        callbackUrl: "https://callback.example.com/p/paseo-bot/yach/action",
        extra: '{"v":1,"id":"def","s":"sig"}',
        confirm: { title: "确认拒绝", content: "确定拒绝执行？" },
      },
    ],
    actionUrl: "paseo://h/srv1/agent/ag1",
    actionLabel: "在 Paseo 中查看",
  });

  const interactiveBtn = payload.sscard.find((c) => c.id === "interactive_actions");
  assert.ok(interactiveBtn && interactiveBtn.type === "button");
  assert.equal(interactiveBtn.mutually_exclusive, 1);
  assert.equal(interactiveBtn.update_msg, false);
  assert.equal(interactiveBtn.content.length, 2);
  assert.equal(interactiveBtn.content[0]!.action_type, "request");
  assert.equal(interactiveBtn.content[0]!.background_color, "1677ff");
  assert.equal(interactiveBtn.content[1]!.background_color, "cf1322");
  assert.equal(interactiveBtn.content[1]!.confirm?.title.i18n.zh_cn, "确认拒绝");

  const forwardBtn = payload.sscard.find((c) => c.id === "actions");
  assert.ok(forwardBtn && forwardBtn.type === "button");
  assert.equal(forwardBtn.content[0]!.action_type, "forward");
});

test("Bridge 阻塞权限审批闭环：发送交互审批卡片 → 点允许按钮回调 → 原地刷新卡片并继续完成回答", async () => {
  const root = await mkdtemp(join(tmpdir(), "paseo-bot-perm-card-"));
  const connectionId = "00000000-0000-4000-8000-000000000088";
  const state = new StateStore(connectionId, root);
  await state.load();
  const queue = new AgentQueue();
  const deferred = new DeferredRegistry({ sweep: async () => false, intervalMs: 60_000 });

  const sentCards: OutboundText[] = [];
  const updatedCards: Array<{ messageId: string; chatId: string; text: string; card: OutboundCard }> = [];
  const respondedPerms: unknown[] = [];

  let approved = false;
  const permissionReq = {
    id: "perm-bash-1",
    kind: "tool",
    name: "bash",
    title: "执行终端命令",
    input: { command: "npm test" },
  };

  let bridgeRef: Bridge | null = null;
  const callbackServer = new CallbackServer({
    config: {
      enabled: true,
      host: "127.0.0.1",
      port: 0,
      publicBaseUrl: "https://callback.example.com/p/paseo-bot",
      secret: "bridge-perm-test-secret",
    },
    onAction: async (spec, ctx) => {
      if (spec.kind === "permission_decision") {
        await bridgeRef?.handleCardPermissionDecision(spec, ctx);
      }
    },
  });
  await callbackServer.start();

  const adapter: ChannelAdapter = {
    channel: "yach",
    capabilities: {
      progress: "none",
      markdown: "native",
      uploadImage: true,
      uploadFile: true,
      reactions: true,
      typing: false,
      maxChunkChars: 4000,
      threads: false,
      interactiveCards: true,
    },
    async start() {},
    async stop() {},
    async sendText(outbound): Promise<SendResult> {
      sentCards.push(outbound);
      const msgId = `10000000000000010${sentCards.length}`;
      // 当审批卡片发出后，模拟用户在知音楼点击「✅ 允许执行」按钮
      if (outbound.card?.actions?.length) {
        const allowAction = outbound.card.actions.find((a) => a.id === "approve_perm");
        if (allowAction) {
          setTimeout(() => {
            void fetch(`http://127.0.0.1:${callbackServer.boundPort}/yach/action`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                current_user_id: "u_boss",
                current_user_name: "老板",
                msg_id: msgId,
                session_id: "u_boss",
                session_type: 1,
                extra: allowAction.extra,
              }),
            });
          }, 30);
        }
      }
      return { messageId: msgId };
    },
    async updateCard(messageId, chatId, text, card) {
      updatedCards.push({ messageId, chatId, text, card });
    },
  };

  const agentHandle = {
    id: "ag-perm-1",
    async refresh() {
      return {
        agent: {
          id: "ag-perm-1",
          status: "idle",
          archivedAt: null,
          activeTurn: false,
          workspaceId: "ws-1",
          cwd: "/tmp",
          pendingPermissions: null,
        },
      };
    },
    async send() {},
    async respondToPermission(args: unknown) {
      respondedPerms.push(args);
      approved = true;
    },
    async waitForFinish() {
      if (!approved) {
        return {
          status: "permission",
          final: { pendingPermissions: [permissionReq], status: "running" },
          error: null,
          lastMessage: null,
        };
      }
      return { status: "idle", final: null, error: null, lastMessage: "测试全部通过！" };
    },
    timeline: { refetch: async () => ({ epoch: "e1", entries: [], error: null }) },
  };

  const api = { agents: { ref: () => agentHandle } } as unknown as PaseoApi;
  const config = connectionSchema.parse({
    id: connectionId,
    channel: "yach",
    name: "个人助手",
    enabled: true,
    target: { kind: "agent", agentId: "ag-perm-1", sharedHistory: false },
    policy: emptyPolicy(),
    bindings: {},
    revision: 0,
    appKey: "k1",
  }) as Connection;

  const deps: BridgeDeps = {
    connectionId,
    config: () => config,
    adapter: () => adapter,
    state,
    queue,
    daemon: () => Promise.resolve(api),
    settings: async () => imSettings.schema.parse({}),
    deferred: { track: (id) => deferred.track(id), resolve: (id) => deferred.resolve(id) },
    signal: new AbortController().signal,
    log: () => {},
    paseoUrlForAgent: (id) => (id ? `paseo://h/srv1/agent/${id}` : undefined),
    cardActions: callbackServer,
  };

  const bridge = new Bridge(deps, new Router(deps.daemon));
  bridgeRef = bridge;

  try {
    const msg: NormalizedMessage = {
      channel: "yach",
      connectionId,
      kind: "dm",
      chatId: "user:u_boss",
      senderId: "u_boss",
      messageId: "m-perm-1",
      timestamp: Date.now(),
      text: "帮我跑一下测试",
      trigger: { mention: false, replyToBot: false, command: false },
    };
    await bridge.handle(msg);
    await queue.idle();

    assert.equal(respondedPerms.length, 1);
    assert.deepEqual(respondedPerms[0], {
      requestId: "perm-bash-1",
      response: { behavior: "allow" },
    });
    assert.equal(updatedCards.length, 1);
    assert.equal(updatedCards[0]!.card.title, "✅ 已批准执行");
    assert.ok(sentCards.some((m) => m.text === "测试全部通过！"), "审批放行后应继续完成并回复最终答案");
  } finally {
    deferred.stop();
    await callbackServer.stop();
  }
});

test("CallbackServer 集中式图片托管：publishFile / publishDataUri、GET/HEAD /media、拒绝 SVG 与 TTL 过期", async () => {
  const root = await mkdtemp(join(tmpdir(), "paseo-bot-media-host-"));
  let currentNow = Date.now();
  const server = new CallbackServer({
    config: {
      enabled: true,
      host: "127.0.0.1",
      port: 0,
      publicBaseUrl: "https://callback.example.com/p/paseo-bot",
      secret: "media-host-test-secret",
    },
    mediaDir: join(root, "shared-media"),
    mediaTtlMs: 60_000,
    now: () => currentNow,
    onAction: async () => {},
  });

  assert.equal(await server.start(), true);
  const localBase = `http://127.0.0.1:${server.boundPort!}`;
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);
  const localPng = join(root, "chart.png");
  const localSvg = join(root, "evil.svg");
  await writeFile(localPng, pngBytes);
  await writeFile(localSvg, "<svg><script>alert(1)</script></svg>", "utf8");

  try {
    // 1. 拒绝 SVG（防止同源 XSS）
    assert.equal(await server.publishFile(localSvg), null);

    // 2. 托管本地 PNG 并返回脱敏随机 URL
    const pub = await server.publishFile(localPng);
    assert.ok(pub);
    assert.match(pub.url, /^https:\/\/callback\.example\.com\/p\/paseo-bot\/media\/[a-f0-9]{32}\.png$/);

    // 3. GET 与 HEAD（含带前缀 /p/paseo-bot/media/）均正常返回图片与安全头
    const getResp = await fetch(`${localBase}/media/${pub.filename}`);
    assert.equal(getResp.status, 200);
    assert.equal(getResp.headers.get("content-type"), "image/png");
    assert.equal(getResp.headers.get("x-content-type-options"), "nosniff");
    assert.deepEqual(Buffer.from(await getResp.arrayBuffer()), pngBytes);

    const headResp = await fetch(`${localBase}/p/paseo-bot/media/${pub.filename}`, { method: "HEAD" });
    assert.equal(headResp.status, 200);
    assert.equal(headResp.headers.get("content-type"), "image/png");

    // 4. Data URI 图片同样支持托管
    const dataUri = `data:image/png;base64,${pngBytes.toString("base64")}`;
    const pubData = await server.publishDataUri(dataUri);
    assert.ok(pubData);
    const dataResp = await fetch(`${localBase}/media/${pubData.filename}`);
    assert.equal(dataResp.status, 200);
    assert.deepEqual(Buffer.from(await dataResp.arrayBuffer()), pngBytes);

    // 5. 路径穿越与非法文件名被拒绝
    const traversal = await fetch(`${localBase}/media/../../etc/passwd`);
    assert.equal(traversal.status, 404);

    // 6. 超过 TTL 后自动返回 404 并清理
    currentNow += 120_000;
    const expired = await fetch(`${localBase}/media/${pub.filename}`);
    assert.equal(expired.status, 404);
  } finally {
    await server.stop();
    await rm(root, { recursive: true, force: true });
  }
});

test("CallbackServer .zip 压缩包公网下载托管：publishArchive、Content-Disposition、UTF-8 命名与 TTL 清理", async () => {
  const root = await mkdtemp(join(tmpdir(), "paseo-bot-zip-host-"));
  let currentNow = Date.now();
  const server = new CallbackServer({
    config: {
      enabled: true,
      host: "127.0.0.1",
      port: 0,
      publicBaseUrl: "https://callback.example.com/p/paseo-bot",
      secret: "zip-host-test-secret",
    },
    mediaDir: join(root, "shared-media"),
    mediaTtlMs: 60_000,
    now: () => currentNow,
    onAction: async () => {},
  });

  assert.equal(await server.start(), true);
  const localBase = `http://127.0.0.1:${server.boundPort!}`;
  const pngA = join(root, "poster-01.png");
  const txtNote = join(root, "readme.txt");
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
  const noteBytes = Buffer.from("示例配图打包说明\n".repeat(40), "utf8");
  await writeFile(pngA, pngBytes);
  await writeFile(txtNote, noteBytes);

  try {
    const archive = await server.publishArchive(
      [
        { localPath: pngA, entryName: "../../poster-01.png" },
        { localPath: txtNote, entryName: "说明.txt" },
      ],
      { name: "示例海报合集" },
    );
    assert.ok(archive);
    assert.equal(archive.fileCount, 2);
    assert.equal(archive.downloadName, "示例海报合集.zip");
    assert.match(archive.url, /^https:\/\/callback\.example\.com\/p\/paseo-bot\/media\/[a-f0-9]{32}\.zip$/);

    const headResp = await fetch(`${localBase}/p/paseo-bot/media/${archive.filename}`, { method: "HEAD" });
    assert.equal(headResp.status, 200);
    assert.equal(headResp.headers.get("content-type"), "application/zip");
    assert.equal(headResp.headers.get("x-content-type-options"), "nosniff");
    const disposition = headResp.headers.get("content-disposition") || "";
    assert.ok(disposition.startsWith("attachment;"));
    assert.ok(disposition.includes(encodeURIComponent("示例海报合集.zip")));

    const getResp = await fetch(`${localBase}/media/${archive.filename}`);
    assert.equal(getResp.status, 200);
    const zipBuf = Buffer.from(await getResp.arrayBuffer());
    // PKZIP local file header signature (PK\x03\x04) & EOCD (PK\x05\x06)
    assert.equal(zipBuf.readUInt32LE(0), 0x04034b50);
    assert.ok(zipBuf.includes(Buffer.from("poster-01.png", "utf8")));
    assert.equal(zipBuf.includes(Buffer.from("../", "utf8")), false, "Zip Slip traversal segments must be stripped");
    assert.ok(zipBuf.includes(Buffer.from("说明.txt", "utf8")));

    currentNow += 120_000;
    const expired = await fetch(`${localBase}/media/${archive.filename}`);
    assert.equal(expired.status, 404);
  } finally {
    await server.stop();
    await rm(root, { recursive: true, force: true });
  }
});

test("CallbackServer 侧边栏生图工作台（/studio/<token>）：渲染页面、校验参考图上传与状态轮询", async () => {
  const root = await mkdtemp(join(tmpdir(), "paseo-bot-studio-test-"));
  let currentNow = Date.now();
  const submitted: Array<{ token: string; prompt: string; refCount: number; visibleInPaseo?: boolean }> = [];
  const server = new CallbackServer({
    config: {
      enabled: true,
      host: "127.0.0.1",
      port: 0,
      publicBaseUrl: "https://callback.example.com/p/paseo-bot",
      secret: "studio-test-secret",
    },
    mediaDir: join(root, "shared-media"),
    now: () => currentNow,
    onAction: async () => {},
    onStudioGenerate: async (session, payload) => {
      submitted.push({
        token: session.token,
        prompt: payload.prompt,
        refCount: payload.references.length,
        visibleInPaseo: payload.visibleInPaseo,
      });
      return { jobId: "st_demo123456", status: "running" };
    },
    onStudioJobStatus: (session, jobId) =>
      jobId === "st_demo123456"
        ? {
            jobId,
            token: session.token,
            botId: session.botId,
            chatId: session.chatId,
            status: "done",
            phase: "done",
            phaseMessage: "生成完成，已同步配图卡片到群聊",
            subagentId: "5044486-demo-subagent",
            provider: "antigravity/gemini-helium",
            paseoUrl: "paseo://h/srv_demo/agent/5044486-demo-subagent",
            startedAt: currentNow - 3000,
            finishedAt: currentNow,
            elapsedMs: 3000,
            cardDelivered: true,
            messageId: "msg-demo-1",
            result: {
              provider: "antigravity/gemini-helium",
              relativeOutputDir: "generated-images/2026-12-24/demo-1234",
              images: [],
              archive: null,
            },
          }
        : null,
  });

  assert.equal(await server.start(), true);
  const localBase = `http://127.0.0.1:${server.boundPort!}`;
  const pngDataUri = `data:image/png;base64,${Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString("base64")}`;

  try {
    const sess = server.registerStudioSession(
      {
        botId: "bot-1",
        botName: "示例助手",
        chatId: "group:g1",
        initialPrompt: "参考小海狸风格再来 4 张",
      },
      60_000,
    );
    assert.ok(sess);
    assert.match(sess.url, /^https:\/\/callback\.example\.com\/p\/paseo-bot\/studio\/[a-f0-9]{32}$/);

    // 1. GET /studio/<token> 返回含预填 Prompt 的侧边栏工作台 HTML
    const pageResp = await fetch(`${localBase}/p/paseo-bot/studio/${sess.token}`);
    assert.equal(pageResp.status, 200);
    assert.ok(pageResp.headers.get("content-type")?.includes("text/html"));
    const html = await pageResp.text();
    assert.ok(html.includes("示例助手"));
    assert.ok(html.includes("参考小海狸风格再来 4 张"));
    assert.ok(html.includes("visibleCheck"));
    assert.ok(html.includes("syncCountFromPrompt"));
    assert.ok(html.includes("Paseo 子 Agent"));

    // 2. 拒绝非法 SVG dataUri 参考图
    const badRefResp = await fetch(`${localBase}/studio/${sess.token}/generate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        prompt: "测试",
        count: 1,
        aspectRatio: "16:9",
        references: [{ name: "x.svg", dataUri: "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=" }],
      }),
    });
    assert.equal(badRefResp.status, 400);

    // 3. 提交合法 PNG 参考图返回 202 + jobId，并支持状态轮询
    const genResp = await fetch(`${localBase}/p/paseo-bot/studio/${sess.token}/generate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        prompt: "参考海狸角色风格",
        count: 2,
        aspectRatio: "1:1",
        references: [{ name: "beaver.png", dataUri: pngDataUri }],
      }),
    });
    assert.equal(genResp.status, 202);
    const genJson = (await genResp.json()) as { jobId: string; status: string };
    assert.equal(genJson.jobId, "st_demo123456");
    assert.equal(submitted.length, 1);
    assert.equal(submitted[0]?.refCount, 1);
    assert.equal(submitted[0]?.visibleInPaseo, true);

    const pollResp = await fetch(`${localBase}/studio/${sess.token}/jobs/st_demo123456`);
    assert.equal(pollResp.status, 200);
    const pollJson = (await pollResp.json()) as {
      status: string;
      cardDelivered: boolean;
      subagentId?: string;
      paseoUrl?: string;
      messageId?: string;
    };
    assert.equal(pollJson.status, "done");
    assert.equal(pollJson.cardDelivered, true);
    assert.equal(pollJson.subagentId, "5044486-demo-subagent");
    assert.equal(pollJson.paseoUrl, "paseo://h/srv_demo/agent/5044486-demo-subagent");
    assert.equal(pollJson.messageId, "msg-demo-1");

    // 4. 过期会话返回 404
    currentNow += 120_000;
    const expiredPage = await fetch(`${localBase}/studio/${sess.token}`);
    assert.equal(expiredPage.status, 404);
  } finally {
    await server.stop();
    await rm(root, { recursive: true, force: true });
  }
});

test("CallbackServer 配图详情页（/gallery/<id>）与按需单图下载（?download=1）", async () => {
  const root = await mkdtemp(join(tmpdir(), "paseo-bot-gallery-"));
  const mediaDir = join(root, "shared-media");
  let currentNow = Date.now();
  const makeServer = () =>
    new CallbackServer({
      config: {
        enabled: true,
        host: "127.0.0.1",
        port: 0,
        publicBaseUrl: "https://callback.example.com/p/paseo-bot",
        secret: "gallery-test-secret",
      },
      mediaDir,
      mediaTtlMs: 60_000,
      now: () => currentNow,
      onAction: async () => {},
    });

  const server = makeServer();
  assert.equal(await server.start(), true);
  const localBase = `http://127.0.0.1:${server.boundPort!}`;
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02]);
  const img1Path = join(root, "beaver-01.png");
  const img2Path = join(root, "beaver-02.png");
  await writeFile(img1Path, pngBytes);
  await writeFile(img2Path, pngBytes);

  try {
    const p1 = await server.publishFile(img1Path);
    const p2 = await server.publishFile(img2Path);
    const arch = await server.publishArchive([img1Path, img2Path], { name: "beaver-set" });
    assert.ok(p1 && p2 && arch);

    const gallery = server.registerGalleryBundle({
      title: "小海狸配图（2 张）",
      botName: "示例助手",
      prompt: "参考小海狸风格生成 2 张配图",
      aspectRatio: "16:9",
      referenceCount: 1,
      images: [
        { filename: "beaver-01.png", url: p1.url, size: p1.size },
        { filename: "beaver-02.png", url: p2.url, size: p2.size },
      ],
      archive: {
        downloadName: arch.downloadName,
        url: arch.url,
        size: arch.size,
        fileCount: arch.fileCount,
      },
    });
    assert.ok(gallery);
    assert.match(gallery.url, /^https:\/\/callback\.example\.com\/p\/paseo-bot\/gallery\/[a-f0-9]{24}$/);

    // 1. 打开详情页返回 HTML（不直接弹下载框），包含每张图、灯箱与下载按钮
    const galResp = await fetch(`${localBase}/p/paseo-bot/gallery/${gallery.id}`);
    assert.equal(galResp.status, 200);
    assert.ok(galResp.headers.get("content-type")?.includes("text/html"));
    assert.equal(galResp.headers.get("content-disposition"), null);
    const galHtml = await galResp.text();
    assert.ok(galHtml.includes("小海狸配图（2 张）"));
    assert.ok(galHtml.includes(p1.url));
    assert.ok(galHtml.includes(p2.url));
    assert.ok(galHtml.includes("下载全部配图"));
    assert.ok(galHtml.includes("下载配图"));
    assert.ok(galHtml.includes("查看大图"));

    // 2. ?download=1 为单图请求附加 Content-Disposition: attachment
    const dlResp = await fetch(`${localBase}/media/${p1.filename}?download=1&name=${encodeURIComponent("小海狸-01.png")}`);
    assert.equal(dlResp.status, 200);
    assert.equal(dlResp.headers.get("content-type"), "image/png");
    const cd = dlResp.headers.get("content-disposition") ?? "";
    assert.ok(cd.includes("attachment;"));
    assert.ok(cd.includes(encodeURIComponent("小海狸-01.png")));

    // 3. 插件重启后从 gallery-bundles.json 恢复仍可访问
    await server.stop();
    const restarted = makeServer();
    assert.equal(await restarted.start(), true);
    try {
      const afterRestart = await fetch(`http://127.0.0.1:${restarted.boundPort!}/gallery/${gallery.id}`);
      assert.equal(afterRestart.status, 200);

      // 4. 过期后返回 404
      currentNow += 120_000;
      const expired = await fetch(`http://127.0.0.1:${restarted.boundPort!}/gallery/${gallery.id}`);
      assert.equal(expired.status, 404);
    } finally {
      await restarted.stop();
    }
  } finally {
    await server.stop();
    await rm(root, { recursive: true, force: true });
  }
});

test("CallbackServer 自包含单页 HTML 报告托管（/report/<id>）：零外部网关依赖、重启持久化与过期清理", async () => {
  const root = await mkdtemp(join(tmpdir(), "paseo-bot-report-test-"));
  let currentNow = Date.now();
  const makeServer = () =>
    new CallbackServer({
      config: {
        enabled: true,
        host: "127.0.0.1",
        port: 0,
        publicBaseUrl: "https://callback.example.com/p/paseo-bot",
        secret: "report-secret",
      },
      mediaDir: join(root, "shared-media"),
      mediaTtlMs: 60_000,
      now: () => currentNow,
      onAction: async () => {},
    });

  const server = makeServer();
  try {
    assert.equal(await server.start(), true);
    const localBase = `http://127.0.0.1:${server.boundPort!}`;
    const published = await server.publishReport("<!doctype html><html><body><h1>运营日报</h1></body></html>", {
      title: "运营日报",
      slug: "daily-ops",
      ttlMs: 30_000,
    });
    assert.ok(published);
    assert.match(published.url, /^https:\/\/callback\.example\.com\/p\/paseo-bot\/report\/[a-f0-9]{24}$/);

    const getRes = await fetch(`${localBase}/report/${published.id}`);
    assert.equal(getRes.status, 200);
    assert.ok(getRes.headers.get("content-type")?.includes("text/html"));
    assert.equal(getRes.headers.get("x-content-type-options"), "nosniff");
    assert.ok((await getRes.text()).includes("运营日报"));

    const headRes = await fetch(`${localBase}/report/${published.id}`, { method: "HEAD" });
    assert.equal(headRes.status, 200);

    // Reload persistence
    await server.stop();
    const restarted = makeServer();
    assert.equal(await restarted.start(), true);
    try {
      const persisted = await fetch(`http://127.0.0.1:${restarted.boundPort!}/report/${published.id}`);
      assert.equal(persisted.status, 200);

      currentNow += 60_000;
      const expired = await fetch(`http://127.0.0.1:${restarted.boundPort!}/report/${published.id}`);
      assert.equal(expired.status, 404);
    } finally {
      await restarted.stop();
    }
  } finally {
    await server.stop();
    await rm(root, { recursive: true, force: true });
  }
});

test("CallbackServer + RuntimeDb：重启后历史卡片按钮与生图会话 100% 存活、保留 msg_id 且互斥原子防重放", async () => {
  const root = await mkdtemp(join(tmpdir(), "paseo-bot-cb-sqlite-"));
  const db = new RuntimeDb(join(root, "runtime.sqlite"));
  const mediaDir = join(root, "shared-media");
  const secret = "sqlite-persist-hmac-secret-0123456789abcdef";
  let currentNow = Date.now();
  const handled: Array<{ spec: CardActionSpec; ctx: CallbackContext }> = [];
  const studioRuns: Array<{ token: string; runCount: number }> = [];

  const createServerInstance = () =>
    new CallbackServer({
      config: {
        enabled: true,
        host: "127.0.0.1",
        port: 0,
        publicBaseUrl: "https://callback.example.com/p/paseo-bot",
        secret,
      },
      db,
      mediaDir,
      now: () => currentNow,
      onAction: async (spec, ctx) => {
        handled.push({ spec, ctx });
      },
      onStudioGenerate: async (session) => {
        studioRuns.push({ token: session.token, runCount: session.runCount });
        return { jobId: `st_run_${session.runCount}`, status: "running" };
      },
    });

  const server1 = createServerInstance();
  try {
    assert.equal(await server1.start(), true);

    // 1. 注册互斥按钮组并绑定 platform msg_id
    const groupId = server1.createGroupId();
    const allowBtn = server1.registerAction(groupId, {
      kind: "permission_decision",
      connectionId: "conn-sqlite-1",
      chatId: "group:g_ops_1",
      isGroup: true,
      allowedActorIds: ["u_admin"],
      agentId: "ag-sqlite-1",
      requestId: "req-sqlite-1",
      decision: "allow",
      operationLabel: "bash: npm test",
      cardTitle: "需要审批",
      cardBody: "npm test",
    })!;
    const denyBtn = server1.registerAction(groupId, {
      kind: "permission_decision",
      connectionId: "conn-sqlite-1",
      chatId: "group:g_ops_1",
      isGroup: true,
      allowedActorIds: ["u_admin"],
      agentId: "ag-sqlite-1",
      requestId: "req-sqlite-1",
      decision: "deny",
      operationLabel: "bash: npm test",
      cardTitle: "需要审批",
      cardBody: "npm test",
    })!;
    server1.attachMessageId(groupId, "900000000000000099");

    // 2. 注册生图工作台会话并执行 1 次生成
    const studioSess = server1.registerStudioSession(
      {
        botId: "conn-sqlite-1",
        botName: "运维助手",
        chatId: "group:g_ops_1",
        initialPrompt: "画一张架构图",
      },
      120_000,
    )!;
    const run1Resp = await fetch(`http://127.0.0.1:${server1.boundPort!}/studio/${studioSess.token}/generate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: "架构图 v1", count: 1, aspectRatio: "16:9", references: [] }),
    });
    assert.equal(run1Resp.status, 202);
    assert.equal(studioRuns[0]?.runCount, 1);

    // 3. 模拟 plugin reload：完全关闭 server1，用全新内存启动 server2
    await server1.stop();
    const server2 = createServerInstance();
    try {
      assert.equal(await server2.start(), true);
      const base2 = `http://127.0.0.1:${server2.boundPort!}`;

      // 3a. 生图会话存活且 runCount 从 SQLite 正确恢复并继续累加
      const restoredSess = server2.getStudioSession(studioSess.token);
      assert.ok(restoredSess);
      assert.equal(restoredSess.runCount, 1);
      const pageResp = await fetch(`${base2}/studio/${studioSess.token}`);
      assert.equal(pageResp.status, 200);
      const run2Resp = await fetch(`${base2}/studio/${studioSess.token}/generate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: "架构图 v2", count: 1, aspectRatio: "16:9", references: [] }),
      });
      assert.equal(run2Resp.status, 202);
      assert.equal(studioRuns[1]?.runCount, 2);

      // 3b. 非管理员点击重载前的历史按钮 -> 403 且绝不消费按钮组
      const unauth = await fetch(`${base2}/yach/action`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ current_user_id: "u_member", extra: allowBtn.extra }),
      });
      assert.equal(unauth.status, 403);
      assert.equal(handled.length, 0);

      // 3c. 管理员点击重载前的历史按钮 -> 200 成功执行并保留持久化 msg_id
      const ok = await fetch(`${base2}/yach/action`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ current_user_id: "u_admin", current_user_name: "管理员", extra: allowBtn.extra }),
      });
      assert.equal(ok.status, 200);
      assert.equal(handled.length, 1);
      assert.equal(handled[0]!.ctx.messageId, "900000000000000099");

      // 3d. 同组兄弟按钮（deny）与重复点击均被 SQLite 互斥事务拦截
      const replayAllow = await fetch(`${base2}/yach/action`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ current_user_id: "u_admin", extra: allowBtn.extra }),
      });
      assert.equal(replayAllow.status, 200);
      const replayDeny = await fetch(`${base2}/yach/action`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ current_user_id: "u_admin", extra: denyBtn.extra }),
      });
      assert.equal(replayDeny.status, 200);
      assert.equal(handled.length, 1);

      // 4. 再次重载 server3，历史已消费按钮组依然不会重放
      await server2.stop();
      const server3 = createServerInstance();
      try {
        assert.equal(await server3.start(), true);
        const afterThird = await fetch(`http://127.0.0.1:${server3.boundPort!}/yach/action`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ current_user_id: "u_admin", extra: denyBtn.extra }),
        });
        assert.equal(afterThird.status, 200);
        assert.equal(handled.length, 1);
      } finally {
        await server3.stop();
      }
    } finally {
      await server2.stop();
    }
  } finally {
    await server1.stop();
    db.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("CallbackServer 异步流式媒体/归档/报告下载、缺失文件容错与 BUILT_IN_REPORT_URL_RE 校验", async () => {
  const root = await mkdtemp(join(tmpdir(), "paseo-bot-stream-media-"));
  const mediaDir = join(root, "shared-media");
  const server = new CallbackServer({
    config: {
      enabled: true,
      host: "127.0.0.1",
      port: 0,
      publicBaseUrl: "https://callback.example.com/p/paseo-bot",
      secret: "stream-media-secret-1234",
    },
    mediaDir,
    onAction: async () => {},
  });

  // 256 KiB 二进制内容与可压缩日志，验证流式管道完整性与异步 ZIP 打包
  const pngHeader = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const largePngBytes = Buffer.concat([pngHeader, Buffer.alloc(256 * 1024, 0xab)]);
  const largePngPath = join(root, "large.png");
  const logPath = join(root, "trace.log");
  await writeFile(largePngPath, largePngBytes);
  await writeFile(logPath, "2026-12-25 INFO stream-ok\n".repeat(4_000), "utf8");

  try {
    assert.equal(await server.start(), true);
    const localBase = `http://127.0.0.1:${server.boundPort!}`;

    const media = await server.publishFile(largePngPath);
    assert.ok(media);
    const mediaHead = await fetch(`${localBase}/media/${media.filename}`, { method: "HEAD" });
    assert.equal(mediaHead.status, 200);
    assert.equal(Number(mediaHead.headers.get("content-length")), largePngBytes.byteLength);

    const mediaGet = await fetch(`${localBase}/media/${media.filename}`);
    assert.equal(mediaGet.status, 200);
    assert.deepEqual(Buffer.from(await mediaGet.arrayBuffer()), largePngBytes);

    const archive = await server.publishArchive([largePngPath, logPath], { name: "async-stream-pack" });
    assert.ok(archive);
    assert.equal(archive.fileCount, 2);
    const zipGet = await fetch(`${localBase}/media/${archive.filename}`);
    assert.equal(zipGet.status, 200);
    const zipBuf = Buffer.from(await zipGet.arrayBuffer());
    assert.equal(zipBuf.byteLength, archive.size);
    assert.equal(zipBuf.readUInt32LE(0), 0x04034b50);

    const html = `<!doctype html><html><body><pre>${"报告数据行\n".repeat(2_000)}</pre></body></html>`;
    const report = await server.publishReport(html, { title: "流式大报告" });
    assert.ok(report);
    assert.match(report.url, BUILT_IN_REPORT_URL_RE);
    assert.match("https://gw.example.com/s/short_123", BUILT_IN_REPORT_URL_RE);

    const repGet = await fetch(`${localBase}/report/${report.id}`);
    assert.equal(repGet.status, 200);
    assert.equal(await repGet.text(), html);

    // 删除底层报告文件后流式处理返回 404 不崩溃
    await unlink(join(mediaDir, "reports", `${report.id}.html`));
    const missingRep = await fetch(`${localBase}/report/${report.id}`);
    assert.equal(missingRep.status, 404);
  } finally {
    await server.stop();
    await rm(root, { recursive: true, force: true });
  }
});

test("Batch 2B 闭环：Webhook 行级 SQLite + ManagerOps 脱敏与失败告警 + Studio 目标归一化 + 单一工具事实源", async () => {
  const root = await mkdtemp(join(tmpdir(), "paseo-bot-2b-closure-"));
  const db = new RuntimeDb(join(root, "runtime.sqlite"));
  const spaceDir = join(root, "space");
  try {
    // 1. WebhookManager 行级 SQLite 持久化（不写 webhooks.json）
    const whPath = join(root, "webhooks.json");
    const whMgr = new WebhookManager({
      path: whPath,
      db,
      dispatch: async () => ({ ok: true }),
    });
    await whMgr.load();
    const { webhook: wh1 } = await whMgr.upsert({
      name: "Grafana 告警",
      connectionId: "00000000-0000-4000-8000-000000000201",
      chatId: "group:g1",
      source: "grafana",
    });
    const { webhook: wh2 } = await whMgr.upsert({
      name: "SLS 告警",
      connectionId: "00000000-0000-4000-8000-000000000202",
      chatId: "group:g2",
      source: "sls",
    });
    assert.equal(db.listWebhooksRaw().length, 2);
    assert.equal(await whMgr.remove(wh1.id), true);
    assert.equal(db.listWebhooksRaw().length, 1);
    await whMgr.removeForConnection(wh2.connectionId);
    assert.equal(db.listWebhooksRaw().length, 0);

    // 2. ManagerOpsService.dispatchWebhook 脱敏标题/字段并严格拦截投递失败（发告警 + 返回 ok:false）
    const bot = connectionSchema.parse({
      id: "00000000-0000-4000-8000-000000000201",
      channel: "yach",
      name: "线上排障助手",
      enabled: true,
      appKey: "k1",
      target: null,
      policy: emptyPolicy(),
      bindings: {},
      bot: {
        ...emptyBotConfig(),
        toolPolicy: {
          ...emptyBotConfig().toolPolicy,
          profile: "ops_triage_readonly",
          deniedTools: ["im_schedule_delete"],
        },
      },
      revision: 0,
    }) as Connection;

    const deliveredArgs: Array<{ text: string; title?: string; options?: unknown }> = [];
    const alerts: Array<{ title: string; detail: string; category: string }> = [];
    const ops = new ManagerOpsService({
      registry: { get: (id: string) => (id === bot.id ? bot : undefined) } as never,
      runtimeDb: db,
      scheduler: {} as never,
      webhooks: whMgr,
      snapshots: {} as never,
      healthMonitor: {} as never,
      callbackServer: { publicBaseUrl: null, webhookUrl: () => null },
      listActiveIds: () => [],
      activate: async () => {},
      deactivate: async () => {},
      clearCachesOnRollback: () => {},
      resolveSpacePath: async () => spaceDir,
      connectInternal: async () => ({ id: bot.id }),
      runBotPrompt: async () => "检测完成，泄露测试密钥 sk-proj-0123456789abcdefghijklmnopqrstuvwxyz",
      deliverOutboundText: async (_conn, _chatId, text, card, options) => {
        deliveredArgs.push({ text, title: card?.title, options });
        return { delivered: false, chatId: null, error: "未配置有效投递目标" };
      },
      emitAlert: async (alert) => {
        alerts.push({ title: alert.title, detail: alert.detail, category: alert.category });
      },
      emitChange: () => {},
    });

    const dispatchRes = await ops.dispatchWebhook(wh1, {
      title: "告警 token=whk_0123456789abcdef0123456789abcdef0123456789abcdef",
      severity: "critical",
      fingerprint: "fp-1",
      summary: "boom",
      prompt: "diagnose",
    });
    assert.equal(dispatchRes.ok, false, "投递未送达时严禁返回假成功");
    assert.equal(dispatchRes.summary, "未配置有效投递目标");
    assert.equal(deliveredArgs[0]?.title?.includes("whk_0123456789"), false, "卡片标题必须经 DLP 脱敏");
    assert.equal(deliveredArgs[0]?.text.includes("sk-proj-0123456789"), false, "正文必须传已脱敏 safeReply");
    assert.equal(alerts.length, 1);
    assert.equal(alerts[0]?.category, "webhook_delivery_failed");
    const events = db.list(bot.id, 10);
    assert.equal(events[0]?.status, "error");

    // 3. ManagerStudioService 目标地址幂等归一化 + onCardSent 回调
    const studioDelivered: Array<{ chatId: string | null; text: string; options?: unknown }> = [];
    const registeredSessions: Array<{ chatId: string }> = [];
    const studioSvc = new ManagerStudioService({
      registry: { get: (id: string) => (id === bot.id ? bot : undefined) } as never,
      runtimeDb: db,
      callbackServer: {
        active: true,
        publicBaseUrl: "https://cb.example.com",
        publishFile: async () => null,
        publishDataUri: async () => null,
        registerStudioSession: (spec) => {
          registeredSessions.push({ chatId: spec.chatId });
          return { token: "tok_demo", url: "https://cb.example.com/studio/tok_demo", expiresAt: Date.now() + 60_000 };
        },
      },
      signal: new AbortController().signal,
      daemon: async () => ({}) as never,
      requireSpacePath: async () => ({ connection: bot, spacePath: spaceDir }),
      resolveSpacePath: async () => spaceDir,
      resolveTargetChatIdForSchedule: (_conn, explicit) => explicit,
      deliverOutboundText: async (_conn, chatId, text, _card, options) => {
        studioDelivered.push({ chatId, text, options });
        return { delivered: true, chatId, messageId: "m-st-1" };
      },
      paseoUrlForAgent: () => undefined,
      makeLogger: () => () => {},
      emitChange: () => {},
    });

    await studioSvc.sendBotCard({
      id: bot.id,
      chatId: "group:group:g_ops_1",
      kind: "notice",
      title: "日报",
      summary: "包含密钥 whk_0123456789abcdef0123456789abcdef0123456789abcdef",
    });
    assert.equal(studioDelivered[0]?.chatId, "group:g_ops_1");
    assert.equal(studioDelivered[0]?.text.includes("whk_0123456789"), false);

    await studioSvc.openBotImageStudio({ id: bot.id, chatId: "group:group:g_ops_1" });
    assert.equal(registeredSessions[0]?.chatId, "group:g_ops_1");
    assert.deepEqual(studioDelivered[1]?.options, {
      source: "studio",
      sourceId: "tok_demo",
      sourceName: `🎨 ${bot.name} · 生图工作台`,
    });

    // 4. 单一有效工具事实源：SOUL.md / TOOLS.md / buildSessionMemoryContext / buildBotAgentTools 完全对齐
    await ensureSpaceScaffold(spaceDir, { name: bot.name, botConfig: bot.bot });
    const savedCaps = await saveSpaceCapabilities(
      spaceDir,
      bot.name,
      {
        version: 1,
        builtin: { memory: true, scheduler: true, a2a: true, knowledge: true },
        knowledgeNamespaces: ["viking://resources/demo"],
        toolGuides: [],
        extraPrompt: "",
      },
      bot.bot,
    );
    assert.equal(savedCaps.toolsMarkdown.includes("im_bot_ask"), false, "TOOLS.md 不得出现被 ops_triage_readonly 禁用的 A2A 工具");
    assert.equal(savedCaps.toolsMarkdown.includes("im_schedule_delete"), false, "TOOLS.md 不得出现 deniedTools 工具");
    assert.equal(savedCaps.toolsMarkdown.includes("im_knowledge_search"), false, "local 后端下 TOOLS.md 不得出现知识库工具");

    const promptCtx = await buildSessionMemoryContext(spaceDir, bot.bot, {
      botName: bot.name,
      hasMediaPublisher: false,
      hasSendCard: true,
    });
    assert.equal(promptCtx.includes("im_bot_ask"), false, "SOUL.md 与系统提示词不得出现禁用的 A2A 工具");
    assert.equal(promptCtx.includes("im_schedule_delete"), false, "系统提示词不得出现 deniedTools 工具");
    assert.equal(promptCtx.includes("im_archive_publish"), false, "无媒体服务时系统提示词不得出现 im_archive_publish");
    assert.ok(promptCtx.includes("im_card_send"));

    const cardSentEvents: Array<{ messageId: string | null }> = [];
    const tools = buildBotAgentTools({
      bot,
      spacePath: spaceDir,
      defaultChatId: "group:g_ops_1",
      a2aTrace: [],
      scheduler: {} as never,
      a2a: {} as never,
      sendCard: async () => ({ delivered: true, chatId: "group:g_ops_1", messageId: "mid-99", coverImageUrl: null }),
      onCardSent: (res) => cardSentEvents.push({ messageId: res.messageId }),
      onMemoryChanged: () => {},
    });
    const cardTool = tools.find((t) => t.name === "im_card_send")!;
    await cardTool.execute({ title: "测试卡", summary: "ok" }, {} as never);
    assert.deepEqual(cardSentEvents, [{ messageId: "mid-99" }]);

    // 5. queued 卡片语义：sendBotCard 透传 queued 且 im_card_send 视为成功并回调 onCardSent（防 LLM 重复发卡）
    const queuedStudioSvc = new ManagerStudioService({
      registry: { get: (id: string) => (id === bot.id ? bot : undefined) } as never,
      runtimeDb: db,
      callbackServer: {
        active: false,
        publicBaseUrl: null,
        publishFile: async () => null,
        publishDataUri: async () => null,
        registerStudioSession: () => null,
      },
      signal: new AbortController().signal,
      daemon: async () => ({}) as never,
      requireSpacePath: async () => ({ connection: bot, spacePath: spaceDir }),
      resolveSpacePath: async () => spaceDir,
      resolveTargetChatIdForSchedule: (_conn, explicit) => explicit,
      deliverOutboundText: async (_conn, chatId) => ({
        delivered: false,
        queued: true,
        chatId,
        error: "通道离线已入队",
      }),
      paseoUrlForAgent: () => undefined,
      makeLogger: () => () => {},
      emitChange: () => {},
    });
    const queuedCardRes = await queuedStudioSvc.sendBotCard({
      id: bot.id,
      chatId: "group:g_ops_1",
      kind: "notice",
      title: "离线排队卡",
      summary: "排队正文",
    });
    assert.equal(queuedCardRes.delivered, true);
    assert.equal(queuedCardRes.queued, true);

    const queuedFacts: Array<{ queued?: boolean; delivered: boolean }> = [];
    const queuedTools = buildBotAgentTools({
      bot,
      spacePath: spaceDir,
      defaultChatId: "group:g_ops_1",
      a2aTrace: [],
      scheduler: {} as never,
      a2a: {} as never,
      sendCard: async () => ({
        delivered: false,
        queued: true,
        chatId: "group:g_ops_1",
        messageId: null,
        coverImageUrl: null,
      }),
      onCardSent: (res) => queuedFacts.push({ queued: res.queued, delivered: res.delivered }),
      onMemoryChanged: () => {},
    });
    const queuedCardTool = queuedTools.find((t) => t.name === "im_card_send")!;
    const queuedToolExec = await queuedCardTool.execute({ title: "排队通知", summary: "ok" }, {} as never);
    assert.equal(queuedToolExec.isError, undefined, "queued=true 卡片必须视为成功而非 isError");
    assert.ok(queuedToolExec.text?.includes("已入队等待发送"));
    assert.deepEqual(queuedFacts, [{ queued: true, delivered: false }]);

    // 6. resolveSessionToolAvailability 统一计算 internal / 无 Space / 无媒体网关可用性
    assert.deepEqual(
      resolveSessionToolAvailability(bot.bot, { channel: "internal", hasSpace: true, hasMediaPublisher: true }),
      {
        hasSpacePath: true,
        hasMediaPublisher: true,
        hasSendCard: false,
        hasGenerateImages: true,
        hasOpenImageStudio: false,
        hasPaseoAdmin: true,
        hasKnowledgeDeps: true,
      },
    );
    assert.deepEqual(
      resolveSessionToolAvailability(bot.bot, { channel: "yach", hasSpace: false, hasMediaPublisher: true }),
      {
        hasSpacePath: false,
        hasMediaPublisher: true,
        hasSendCard: true,
        hasGenerateImages: false,
        hasOpenImageStudio: false,
        hasPaseoAdmin: true,
        hasKnowledgeDeps: true,
      },
    );
    assert.deepEqual(
      resolveSessionToolAvailability(bot.bot, { channel: "yach", hasSpace: true, hasMediaPublisher: false }),
      {
        hasSpacePath: true,
        hasMediaPublisher: false,
        hasSendCard: true,
        hasGenerateImages: true,
        hasOpenImageStudio: false,
        hasPaseoAdmin: true,
        hasKnowledgeDeps: true,
      },
    );
  } finally {
    db.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("CallbackServer 回归：64 位 msg_id 严格边界匹配（拒绝误截断非纯数字串）与并发启动期 stop 防端口泄漏", async () => {
  const handled: Array<{ messageId: string | null }> = [];
  const server = new CallbackServer({
    config: {
      enabled: true,
      host: "127.0.0.1",
      port: 0,
      publicBaseUrl: "https://callback.example.com/p/paseo-bot",
      secret: "strict-msgid-secret-0123456789abcdef",
    },
    onAction: async (_spec, ctx) => {
      handled.push({ messageId: ctx.messageId });
    },
  });

  try {
    assert.equal(await server.start(), true);
    const base = `http://127.0.0.1:${server.boundPort!}`;

    // 1. 字符串非纯数字 msg_id ("123abc") 严禁被旧正则误截断成 "123"
    const g1 = server.createGroupId();
    const b1 = server.registerAction(g1, {
      kind: "reminder_ack",
      connectionId: "c1",
      chatId: "user:u1",
      scheduleName: "s1",
      cardTitle: "t1",
      cardBody: "b1",
    })!;
    const r1 = await fetch(`${base}/yach/action`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ current_user_id: "u1", msg_id: "123abc", extra: b1.extra }),
    });
    assert.equal(r1.status, 200);
    assert.equal(handled[0]?.messageId, "123abc");

    // 2. 字符串纯 64 位数字 msg_id ("100000000000000009") 完整保留
    const g2 = server.createGroupId();
    const b2 = server.registerAction(g2, {
      kind: "reminder_ack",
      connectionId: "c1",
      chatId: "user:u1",
      scheduleName: "s2",
      cardTitle: "t2",
      cardBody: "b2",
    })!;
    const r2 = await fetch(`${base}/yach/action`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ current_user_id: "u1", msg_id: "100000000000000009", extra: b2.extra }),
    });
    assert.equal(r2.status, 200);
    assert.equal(handled[1]?.messageId, "100000000000000009");
  } finally {
    await server.stop();
  }

  // 3. 启动期间并发 stop() 不得泄漏监听端口
  const raceServer = new CallbackServer({
    config: {
      enabled: true,
      host: "127.0.0.1",
      port: 0,
      publicBaseUrl: "https://callback.example.com/p/paseo-bot",
      secret: "stop-race-secret-0123456789abcdef",
    },
    onAction: async () => {},
  });
  const startPromise = raceServer.start();
  await raceServer.stop();
  const started = await startPromise;
  assert.equal(started, false);
  assert.equal(raceServer.active, false);
  assert.equal(raceServer.boundPort, null);
});
