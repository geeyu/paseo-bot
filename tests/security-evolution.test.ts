import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  computeYachStreamTail,
  decodeDataImageUri,
  extractMarkdownImages,
  findPendingImageTokenStart,
  prepareOutboundImages,
} from "../server/channels/yach/cards.ts";
import { normalizeSubagentModeId, runGeminiImageSubagent } from "../server/image-subagent.ts";
import { computeStreamTail } from "../server/media/markdown-images.ts";
import type { PaseoAgentHandle, PaseoApi } from "../server/paseo-types.ts";
import type { ProgressSink } from "../server/progress.ts";
import { attachTimelineStreamRelay, computeDlpSafeCutoff } from "../server/stream-relay.ts";
import { connectionSchema, emptyPolicy, type Connection } from "../shared/config.ts";
import { UserFacingError } from "../shared/errors.ts";

const REPO_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));

function makeFakeAgentWithTimeline() {
  let listener: ((event: unknown) => void) | null = null;
  const handle = {
    id: "agent-sec-stream-1",
    timeline: {
      subscribe(cb: (event: unknown) => void) {
        listener = cb;
        const unsub = () => {
          listener = null;
        };
        return Object.assign(unsub, { ready: Promise.resolve() });
      },
    },
  } as unknown as PaseoAgentHandle;
  return {
    handle,
    emit(event: unknown) {
      listener?.(event);
    },
  };
}

function makeRecordingSink() {
  const pushes: Array<{ delta: string; accumulated: string }> = [];
  const sink: ProgressSink = {
    messageId: null,
    get hasStreamedContent() {
      return pushes.length > 0;
    },
    supportsContentStream: true,
    supportsSegmentStream: false,
    lastActivity: null,
    async start() {},
    async refresh() {},
    async pushContent(delta, accumulated) {
      pushes.push({ delta, accumulated });
    },
    async pushSegment() {},
    async pushStatus() {},
    pause() {},
    resume() {},
    wasFinalAlreadySent() {
      return false;
    },
    async finish() {
      return null;
    },
    async abandon() {},
  };
  return { sink, pushes };
}

test("流式 DLP 跨分片暂存：拆分 whk_ 令牌与 file:///home/<user> 路径均零泄露且安全前文实时输出", async () => {
  const { sink, pushes } = makeRecordingSink();
  const { handle, emit } = makeFakeAgentWithTimeline();

  const relay = await attachTimelineStreamRelay(handle, sink, new AbortController().signal, {
    flushIntervalMs: 5,
    flushMinChars: 4,
    dlp: { enabled: true, redactSecrets: true, redactHostPaths: true, redactPii: true },
  });

  const whkToken = "whk_0123456789abcdef0123456789abcdef0123456789abcdef";
  const aliceHome = ["/home", "alice"].join("/");
  const secretFileUri = `file://${aliceHome}/secrets/key.pem`;

  relay.arm();

  // 1. 安全前文 + 被截断的 whk_ 令牌前半段
  emit({
    event: {
      type: "timeline",
      item: {
        type: "assistant_message",
        messageId: "m-dlp-1",
        text: `检查完成，摘要如下：\n令牌：${whkToken.slice(0, 20)}`,
      },
    },
  });
  await new Promise((r) => setTimeout(r, 20));

  // 安全前文应当已经实时推流，而 whk_ 前缀绝不能出现在任何中间 pushContent 中
  assert.ok(pushes.length >= 1, "安全前文应在首个分片即刻流式输出");
  const midText1 = pushes.map((p) => p.delta).join("");
  assert.ok(midText1.includes("检查完成，摘要如下："), `safe prefix should stream cleanly, got: ${JSON.stringify(midText1)}`);
  assert.equal(midText1.includes("whk_"), false, "mid-stream push must not leak whk_ prefix");
  assert.equal(midText1.includes("0123456789"), false, "mid-stream push must not leak whk_ body");

  // 2. whk_ 后半段 + 换行 + 被截断的 file:///home/<user>/secrets/key.pem 前半段
  emit({
    event: {
      type: "timeline",
      item: {
        type: "assistant_message",
        messageId: "m-dlp-1",
        text: `${whkToken.slice(20)}\n路径：${secretFileUri.slice(0, 18)}`,
      },
    },
  });
  await new Promise((r) => setTimeout(r, 20));

  for (const call of pushes) {
    assert.equal(call.delta.includes("whk_"), false);
    assert.equal(call.delta.includes("0123456789abcdef"), false);
    assert.equal(call.delta.includes(aliceHome), false);
    assert.equal(call.delta.includes("alice"), false);
    assert.equal(call.delta.includes("secrets/key.pem"), false);
  }

  // 3. 路径后半段 + 正常收尾
  emit({
    event: {
      type: "timeline",
      item: {
        type: "assistant_message",
        messageId: "m-dlp-1",
        text: `${secretFileUri.slice(18)} 已核验完毕。`,
      },
    },
  });

  await relay.finalize();

  // 任何单次 pushContent 与最终累计内容都绝不能含原始敏感片段
  for (const call of pushes) {
    for (const view of [call.delta, call.accumulated]) {
      assert.equal(view.includes("whk_"), false, `leaked whk_ in push: ${JSON.stringify(view)}`);
      assert.equal(view.includes("0123456789abcdef"), false, `leaked token body in push: ${JSON.stringify(view)}`);
      assert.equal(view.includes(aliceHome), false, `leaked host path in push: ${JSON.stringify(view)}`);
      assert.equal(view.includes("secrets/key.pem"), false, `leaked secret filename in push: ${JSON.stringify(view)}`);
    }
  }

  const finalCombined = pushes.map((p) => p.delta).join("");
  assert.equal(finalCombined, pushes.at(-1)?.accumulated);
  assert.ok(finalCombined.includes("检查完成，摘要如下："));
  assert.ok(finalCombined.includes("[REDACTED:webhook-token]"), `expected webhook redaction, got: ${JSON.stringify(finalCombined)}`);
  assert.ok(finalCombined.includes("[REDACTED:host-path]"), `expected host-path redaction, got: ${JSON.stringify(finalCombined)}`);
  assert.ok(finalCombined.includes("已核验完毕。"));
});

test("流式 DLP 跨分片暂存：覆盖超长 sk-proj 密钥与 Authorization Bearer 头跨块切分", async () => {
  const { sink, pushes } = makeRecordingSink();
  const { handle, emit } = makeFakeAgentWithTimeline();

  const relay = await attachTimelineStreamRelay(handle, sink, new AbortController().signal, {
    flushIntervalMs: 5,
    flushMinChars: 4,
    dlp: { enabled: true, redactSecrets: true, redactHostPaths: true, redactPii: true },
  });

  const longApiKey = "sk-proj-abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
  const bearerToken = "tok_live_9876543210fedcba9876543210";

  relay.arm();
  emit({
    event: {
      type: "timeline",
      item: {
        type: "assistant_message",
        messageId: "m-dlp-2",
        text: `诊断结论：连接正常。\nKey: ${longApiKey.slice(0, 68)}`,
      },
    },
  });
  await new Promise((r) => setTimeout(r, 15));

  emit({
    event: {
      type: "timeline",
      item: {
        type: "assistant_message",
        messageId: "m-dlp-2",
        text: `${longApiKey.slice(68)}\nAuthorization: Bearer `,
      },
    },
  });
  await new Promise((r) => setTimeout(r, 15));

  emit({
    event: {
      type: "timeline",
      item: {
        type: "assistant_message",
        messageId: "m-dlp-2",
        text: `${bearerToken}\n结束。`,
      },
    },
  });
  await relay.finalize();

  for (const call of pushes) {
    assert.equal(call.delta.includes("sk-proj-"), false);
    assert.equal(call.delta.includes("abcdefghij"), false);
    assert.equal(call.delta.includes(bearerToken), false);
    assert.equal(call.delta.includes("9876543210"), false);
  }

  const combined = pushes.map((p) => p.delta).join("");
  assert.ok(combined.includes("诊断结论：连接正常。"));
  assert.ok(combined.includes("[REDACTED:api-key]"));
  assert.ok(combined.includes("Authorization: Bearer [REDACTED:bearer]"));
  assert.ok(combined.includes("结束。"));

  // Direct unit check on computeDlpSafeCutoff
  assert.equal(computeDlpSafeCutoff("正常前缀，whk_1234"), 5);
  assert.equal(computeDlpSafeCutoff("whk_1234"), 0);
});

test("runGeminiImageSubagent：工作区严格隔离至 outputDir 且禁止传递 modeId=full-access", async () => {
  const spacePath = await mkdtemp(join(tmpdir(), "paseo-bot-imgsub-iso-"));
  try {
    // 在父 Space 放置敏感诱饵文件与 1 张参考图
    await writeFile(join(spacePath, "SOUL.md"), "TOP_SECRET_SOUL", "utf8");
    await writeFile(join(spacePath, "MEMORY.md"), "TOP_SECRET_MEMORY", "utf8");
    await writeFile(join(spacePath, ".env"), "API_KEY=do_not_expose", "utf8");
    const refImg = join(spacePath, "ref.png");
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    await writeFile(refImg, pngBytes);

    const bot: Connection = connectionSchema.parse({
      id: randomUUID(),
      channel: "yach",
      name: "视觉助手",
      enabled: true,
      appKey: "demo-key",
      target: { kind: "space", path: spacePath, profile: { provider: "omp/demo", systemPrompt: "" } },
      policy: emptyPolicy(),
      bindings: {},
      revision: 0,
    });

    const workspaceCreateCalls: Array<{
      idempotencyKey?: string;
      title?: string;
      source?: { kind?: string; path?: string };
    }> = [];
    const agentCreateCalls: Array<{
      idempotencyKey?: string;
      background?: boolean;
      config?: Record<string, unknown>;
      labels?: Record<string, string>;
      title?: string;
    }> = [];

    const fakeApi = {
      workspaces: {
        list: async () => ({
          entries: [
            // 故意预置父 spacePath 的既有工作区，确保不会被复用
            { id: "ws-parent-space", workspaceDirectory: spacePath, archivingAt: null },
          ],
        }),
        ref: (id: string) => {
          throw new Error(`unexpected workspaces.ref(${id}) — must not reuse parent space workspace`);
        },
        create: async (req: {
          idempotencyKey?: string;
          title?: string;
          source?: { kind?: string; path?: string };
        }) => {
          workspaceCreateCalls.push(req);
          const wsDir = req.source?.path ?? "";
          return {
            id: "ws-isolated-out",
            agents: {
              create: async (agentReq: {
                idempotencyKey?: string;
                background?: boolean;
                config?: Record<string, unknown>;
                labels?: Record<string, string>;
                title?: string;
              }) => {
                agentCreateCalls.push(agentReq);
                const generatedFile = join(wsDir, "poster-01.png");
                return {
                  id: "ag-img-iso-1",
                  async send() {
                    await writeFile(generatedFile, pngBytes);
                  },
                  async waitForFinish() {
                    return {
                      status: "idle" as const,
                      final: null,
                      error: null,
                      lastMessage: JSON.stringify({ files: [generatedFile] }),
                    };
                  },
                  async archive() {},
                };
              },
            },
          };
        },
      },
    } as unknown as PaseoApi;

    const result = await runGeminiImageSubagent(
      bot,
      spacePath,
      {
        prompt: "生成一张简洁的海报图",
        count: 1,
        aspectRatio: "16:9",
        bundleName: "poster",
        referenceImages: [refImg],
      },
      {
        daemon: async () => fakeApi,
        mediaPublisher: {
          active: true,
          async publishFile(localPath) {
            return {
              id: "11111111111111111111111111111111",
              filename: "11111111111111111111111111111111.png",
              url: "https://gateway.example.com/p/paseo-bot/media/11111111111111111111111111111111.png",
              contentType: "image/png",
              size: localPath.length,
              expiresAt: Date.now() + 60_000,
            };
          },
          async publishDataUri() {
            return null;
          },
        },
      },
    );

    assert.equal(workspaceCreateCalls.length, 1);
    const createdWs = workspaceCreateCalls[0]!;
    assert.equal(createdWs.source?.kind, "directory");
    assert.equal(createdWs.source?.path, result.outputDir, "workspace root 必须严格等于 outputDir");
    assert.notEqual(createdWs.source?.path, spacePath, "workspace root 严禁指向父 spacePath");
    const generatedImagesRoot = `${resolve(spacePath, "generated-images")}${sep}`;
    assert.ok(
      createdWs.source!.path!.startsWith(generatedImagesRoot),
      `workspace root must be strictly inside generated-images/: ${createdWs.source?.path}`,
    );
    assert.ok(
      createdWs.idempotencyKey?.startsWith(`im-imgwork:${bot.id}:`),
      `unexpected idempotencyKey: ${createdWs.idempotencyKey}`,
    );

    // 验证 outputDir 仅包含隔离参考图与产出，绝不包含父 Space 敏感文件
    assert.equal(existsSync(join(result.outputDir, "refs", "ref-01.png")), true);
    assert.equal(existsSync(join(result.outputDir, "SOUL.md")), false);
    assert.equal(existsSync(join(result.outputDir, ".env")), false);

    assert.equal(agentCreateCalls.length, 1);
    const agentConfig = agentCreateCalls[0]!.config ?? {};
    assert.notEqual(agentConfig.modeId, "full-access", "agents.create 严禁传递 modeId: full-access");
    assert.equal("modeId" in agentConfig, false, "默认应省略 modeId");

    // 显式尝试传入 full-access 必须被确定性拒绝
    assert.throws(() => normalizeSubagentModeId("full-access"), UserFacingError);
    assert.throws(() => normalizeSubagentModeId("FULL-ACCESS"), UserFacingError);
    await assert.rejects(
      () =>
        runGeminiImageSubagent(
          bot,
          spacePath,
          { prompt: "尝试提权", modeId: "full-access" },
          {
            daemon: async () => fakeApi,
            mediaPublisher: { active: false, publishFile: async () => null, publishDataUri: async () => null },
          },
        ),
      UserFacingError,
    );
  } finally {
    await rm(spacePath, { recursive: true, force: true });
  }
});

test("架构边界守卫：核心模块零引用 channels/yach 与 callback-server，且 cards.ts 保持向后兼容重导出", async () => {
  const extractSpecifiers = (source: string): string[] => {
    const specs: string[] = [];
    const re = /^\s*(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']/gm;
    let m: RegExpExecArray | null;
    while ((m = re.exec(source)) !== null) {
      specs.push(m[1]!);
    }
    return specs;
  };

  const decoupledFiles = [
    "server/stream-relay.ts",
    "server/channels/card-renderer.ts",
    "server/image-subagent.ts",
    "server/media/markdown-images.ts",
  ];

  for (const relPath of decoupledFiles) {
    const content = await readFile(join(REPO_ROOT, relPath), "utf8");
    const specifiers = extractSpecifiers(content);
    for (const spec of specifiers) {
      assert.equal(
        spec.includes("channels/yach") || spec.includes("yach/cards"),
        false,
        `${relPath} must not import from channels/yach: ${spec}`,
      );
      assert.equal(
        spec.includes("callback-server"),
        false,
        `${relPath} must not import from callback-server: ${spec}`,
      );
    }
  }

  // yach/cards.ts 也应彻底消除对 callback-server 的导入并保持向后兼容重导出
  const yachCardsSource = await readFile(join(REPO_ROOT, "server/channels/yach/cards.ts"), "utf8");
  const yachCardsSpecifiers = extractSpecifiers(yachCardsSource);
  assert.equal(
    yachCardsSpecifiers.some((s) => s.includes("callback-server")),
    false,
    "server/channels/yach/cards.ts must not import callback-server",
  );
  assert.equal(computeYachStreamTail, computeStreamTail);
  assert.equal(typeof extractMarkdownImages, "function");
  assert.equal(typeof findPendingImageTokenStart, "function");
  assert.equal(typeof prepareOutboundImages, "function");
  assert.equal(typeof decodeDataImageUri, "function");
});
