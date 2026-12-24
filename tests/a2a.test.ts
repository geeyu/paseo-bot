import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { A2aRouter } from "../server/a2a.ts";
import { connectionSchema, emptyBotConfig, emptyPolicy, type Connection } from "../shared/config.ts";

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "paseo-im-a2a-"));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function makeBot(
  name: string,
  opts?: {
    enabled?: boolean;
    role?: string;
    discoverable?: boolean;
    acceptsDelegation?: boolean;
    allowedCallers?: string[];
    maxHops?: number;
    timeoutSec?: number;
  },
): Connection {
  const bot = emptyBotConfig();
  bot.identity.role = opts?.role ?? "专家助手";
  bot.collaboration.discoverable = opts?.discoverable ?? true;
  bot.collaboration.acceptsDelegation = opts?.acceptsDelegation ?? true;
  bot.collaboration.allowedCallers = opts?.allowedCallers ?? [];
  bot.collaboration.maxHops = opts?.maxHops ?? 3;
  bot.collaboration.timeoutSec = opts?.timeoutSec ?? 30;
  return connectionSchema.parse({
    id: randomUUID(),
    channel: "internal",
    name,
    enabled: opts?.enabled ?? true,
    target: null,
    policy: emptyPolicy(),
    bindings: {},
    bot,
    revision: 0,
  });
}

test("A2A 同伴发现、同步委派与 JSONL 审计日志", async () => {
  await withTempDir(async (dir) => {
    const botA = makeBot("个人助手", { role: "个人管家" });
    const botB = makeBot("代码审查员", { role: "架构审查专家" });
    const botHidden = makeBot("隐藏机器人", { discoverable: false });
    const bots = [botA, botB, botHidden];

    const router = new A2aRouter({
      listConnections: () => bots,
      isReady: () => true,
      resolveSpacePath: async (c) => `/tmp/${c.name}`,
      logPath: join(dir, "a2a-log.jsonl"),
      runOnBot: async (target, ctx) => {
        assert.deepEqual(ctx.trace, [botA.id, botB.id]);
        return `${target.name} 收到「${ctx.prompt}」，审查通过。`;
      },
    });

    const peers = await router.listDiscoverablePeers(botA.id);
    assert.equal(peers.length, 1);
    assert.equal(peers[0]?.name, "代码审查员");
    assert.equal(router.resolvePeerByIdOrName("代码审查员")?.id, botB.id);

    const res = await router.ask({
      fromBotId: botA.id,
      toBotId: botB.id,
      prompt: "请审查本次 PR 的并发安全",
      mode: "sync",
    });
    assert.equal(res.ok, true);
    assert.equal(res.status, "ok");
    assert.ok(res.reply?.includes("审查通过"));

    const logs = await router.readLogs({ botId: botA.id });
    assert.equal(logs.length, 1);
    assert.equal(logs[0]?.status, "ok");
    assert.equal(logs[0]?.fromBotName, "个人助手");
    assert.equal(logs[0]?.toBotName, "代码审查员");
  });
});

test("A2A 安全防护：拦截自委派、循环委派(A->B->A)、跳数上限与白名单拒绝", async () => {
  await withTempDir(async (dir) => {
    const botA = makeBot("机器人A", { maxHops: 2 });
    const botB = makeBot("机器人B", { maxHops: 2 });
    const botC = makeBot("机器人C", { allowedCallers: [botB.id] });
    const botClosed = makeBot("拒接机器人", { acceptsDelegation: false });
    const bots = [botA, botB, botC, botClosed];

    const router = new A2aRouter({
      listConnections: () => bots,
      isReady: () => true,
      resolveSpacePath: async () => null,
      logPath: join(dir, "a2a-log.jsonl"),
      runOnBot: async () => "ok",
    });

    // 1. Self delegation blocked
    const selfRes = await router.ask({ fromBotId: botA.id, toBotId: botA.id, prompt: "hi" });
    assert.equal(selfRes.status, "blocked");

    // 2. Cycle A -> B -> A blocked
    const cycleRes = await router.ask({
      fromBotId: botB.id,
      toBotId: botA.id,
      prompt: "ping back",
      trace: [botA.id, botB.id],
    });
    assert.equal(cycleRes.status, "blocked");
    assert.ok(cycleRes.error?.includes("循环委派"));

    // 3. Hop cap exceeded (maxHops = 2, trace already length 2)
    const hopRes = await router.ask({
      fromBotId: botB.id,
      toBotId: botC.id,
      prompt: "hop 3",
      trace: [botA.id, botB.id],
    });
    assert.equal(hopRes.status, "blocked");
    assert.ok(hopRes.error?.includes("跳数上限"));

    // 4. Caller whitelist enforced
    const whitelistBlocked = await router.ask({ fromBotId: botA.id, toBotId: botC.id, prompt: "no access" });
    assert.equal(whitelistBlocked.status, "blocked");
    assert.ok(whitelistBlocked.error?.includes("白名单"));

    // 5. acceptsDelegation=false enforced
    const closedRes = await router.ask({ fromBotId: botA.id, toBotId: botClosed.id, prompt: "hello" });
    assert.equal(closedRes.status, "blocked");
    assert.ok(closedRes.error?.includes("未开启接受外部委派"));

    const logs = await router.readLogs({});
    assert.equal(logs.length, 5);
    assert.ok(logs.every((entry) => entry.status === "blocked"));
  });
});
