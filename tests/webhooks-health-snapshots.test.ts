import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { CallbackServer } from "../server/callback-server.ts";
import { ConfigSnapshotStore, exportBotTemplate } from "../server/config-snapshots.ts";
import { HealthMonitor } from "../server/health-monitor.ts";
import { normalizeWebhookPayload, WebhookManager } from "../server/webhooks.ts";
import type { Connection, RegistryDocument } from "../shared/config.ts";

describe("Event-driven Webhooks (rate-limit, dedup, auth, multi-source)", () => {
  it("normalizes Grafana, SLS, GitHub, and generic alert payloads", () => {
    const gf = normalizeWebhookPayload("grafana", {
      status: "firing",
      alerts: [
        {
          status: "firing",
          fingerprint: "fp123",
          labels: { alertname: "ServiceHighErrorRate", severity: "critical", service: "api-server" },
          annotations: { summary: "5xx rate > 5%" },
        },
      ],
    });
    assert.equal(gf.severity, "critical");
    assert.ok(gf.title.includes("ServiceHighErrorRate"));
    assert.ok(gf.prompt.includes("5xx rate > 5%"));

    const sls = normalizeWebhookPayload("sls", {
      alertName: "SLS-STT-Failure",
      severity: 10,
      results: [{ cnt: 42 }],
    });
    assert.equal(sls.severity, "critical");
    assert.ok(sls.title.includes("SLS-STT-Failure"));

    const gh = normalizeWebhookPayload("github", {
      repository: { full_name: "org/paseo-bot" },
      workflow_run: { name: "CI", conclusion: "failure", html_url: "https://github.com/org/paseo-bot/actions/1" },
    });
    assert.equal(gh.severity, "critical");
    assert.ok(gh.title.includes("CI"));
  });

  it("enforces hashed bearer auth, cooldown deduplication, rate limiting, and CallbackServer /webhook/:id route", async () => {
    const dir = mkdtempSync(join(tmpdir(), "paseo-wh-"));
    const whPath = join(dir, "webhooks.json");
    const dispatched: string[] = [];

    const mgr = new WebhookManager({
      path: whPath,
      maxRequestsPerMinute: 3,
      dispatch: async (_entry, ev) => {
        dispatched.push(ev.title);
        return { ok: true, summary: ev.title };
      },
    });
    await mgr.load();

    const created = await mgr.upsert({
      name: "日志服务告警",
      connectionId: "00000000-0000-4000-8000-000000000050",
      chatId: "group:group_demo_2001",
      source: "sls",
      cooldownSec: 60,
    });
    assert.ok(created.rawToken?.startsWith("whk_"));
    // Raw token must never be stored in plaintext on disk
    const persisted = readFileSync(whPath, "utf8");
    assert.equal(persisted.includes(created.rawToken!), false);

    // Mount on real CallbackServer bound to ephemeral port 0
    const cb = new CallbackServer({
      config: {
        enabled: true,
        host: "127.0.0.1",
        port: 0,
        publicBaseUrl: "https://example.invalid/p/paseo-bot",
        secret: "cb_secret_123",
      },
      onAction: async () => {},
      onWebhook: (id, body, headers) => mgr.handleIncoming(id, body, headers),
    });

    try {
      await cb.start();
      const port = cb.boundPort!;
      const url = `http://127.0.0.1:${port}/p/paseo-bot/webhook/${created.webhook.id}`;

      // 1. Missing/bad token -> 401
      const bad = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer wrong" },
        body: JSON.stringify({ alertName: "Test1" }),
      });
      assert.equal(bad.status, 401);

      // 2. Valid token -> 202 accepted
      const ok = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${created.rawToken}` },
        body: JSON.stringify({ alertName: "Test1", alertId: "a1" }),
      });
      assert.equal(ok.status, 202);
      const okBody = (await ok.json()) as { status: string };
      assert.equal(okBody.status, "accepted");

      // 3. Same fingerprint within cooldown -> 202 deduped
      const dup = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${created.rawToken}` },
        body: JSON.stringify({ alertName: "Test1", alertId: "a1" }),
      });
      assert.equal(dup.status, 202);
      const dupBody = (await dup.json()) as { status: string };
      assert.equal(dupBody.status, "deduped");

      // 4. Third & fourth request trigger rate-limiter-flexible 429
      await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${created.rawToken}` },
        body: JSON.stringify({ alertName: "Test2", alertId: "a2" }),
      });
      const limited = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${created.rawToken}` },
        body: JSON.stringify({ alertName: "Test3", alertId: "a3" }),
      });
      assert.equal(limited.status, 429);
      assert.equal(dispatched.length, 2);
    } finally {
      await cb.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("HealthMonitor self-healing & disconnect/recovery alerts", () => {
  it("triggers self-healing reconnect, alerts after threshold, and notifies on recovery", async () => {
    let channelState: "connected" | "error" = "error";
    const reconnects: string[] = [];
    const notifications: Array<{ title: string; body: string }> = [];

    const monitor = new HealthMonitor({
      failureThreshold: 2,
      reconnectCooldownMs: 60_000,
      alertCooldownMs: 60_000,
      listChannelProbes: () => [
        {
          botId: "bot-1",
          name: "微信助手",
          channel: "weixin",
          enabled: true,
          status: channelState,
          error: channelState === "error" ? "iLink session expired" : null,
        },
      ],
      reconnectChannel: async (id) => {
        reconnects.push(id);
      },
      probeOpenViking: async () => ({ configured: true, ok: true, detail: "HTTP 200" }),
      probeCallback: () => ({ active: true, detail: "ready" }),
      notify: async (title, body) => {
        notifications.push({ title, body });
      },
    });

    const s1 = await monitor.checkOnce();
    assert.equal(s1.overall, "down");
    assert.deepEqual(reconnects, ["bot-1"]);
    assert.equal(notifications.length, 0, "1st failure below threshold=2 should not page yet");

    const s2 = await monitor.checkOnce();
    assert.equal(s2.overall, "down");
    assert.equal(reconnects.length, 1, "reconnect cooldown suppresses duplicate storms");
    assert.equal(notifications.length, 1);
    assert.ok(notifications[0]!.title.includes("断线"));

    channelState = "connected";
    const s3 = await monitor.checkOnce();
    assert.equal(s3.overall, "healthy");
    assert.equal(notifications.length, 2);
    assert.ok(notifications[1]!.title.includes("恢复"));
  });

  it("marks stuck connecting channel as down after connectingTimeoutMs, skips destructive reconnect on selfHealingReconnect, and trips circuit on permanent auth errors", async () => {
    let now = 1_700_000_000_000;
    let yachStatus: "connecting" | "error" | "connected" = "connecting";
    let wxStatus: "error" | "connected" = "error";
    let wxError: string | null = "微信凭据已失效（-14 / stale-token），请重新扫码";
    const reconnects: string[] = [];
    const alerts: Array<{ dedupeKey: string; severity: string; category: string; title: string }> = [];
    const resolved: Array<{ dedupeKey: string; summary: string }> = [];

    const monitor = new HealthMonitor({
      now: () => now,
      failureThreshold: 2,
      connectingTimeoutMs: 180_000,
      reconnectCooldownMs: 60_000,
      alertCooldownMs: 60_000,
      listChannelProbes: () => [
        {
          botId: "bot-yach",
          name: "知音楼总管",
          channel: "yach",
          enabled: true,
          status: yachStatus,
          error: yachStatus === "error" ? "长连接短暂断开" : null,
          selfHealingReconnect: true,
        },
        {
          botId: "bot-wx",
          name: "微信机器人",
          channel: "weixin",
          enabled: true,
          status: wxStatus,
          error: wxError,
        },
      ],
      reconnectChannel: async (id) => {
        reconnects.push(id);
      },
      probeOpenViking: async () => ({ configured: false, ok: true, detail: "off" }),
      probeCallback: () => ({ active: true, detail: "ready" }),
      onAlert: (ev) => {
        alerts.push({ dedupeKey: ev.dedupeKey, severity: ev.severity, category: ev.category, title: ev.title });
      },
      onResolved: (dedupeKey, summary) => {
        resolved.push({ dedupeKey, summary });
      },
    });

    // t=0: yach is connecting (<180s -> degraded); wx has permanent auth error (-14) -> immediate critical alert & NO reconnect
    const snap1 = await monitor.checkOnce();
    const yach1 = snap1.components.find((c) => c.id === "channel:bot-yach");
    assert.equal(yach1?.status, "degraded");
    assert.equal(reconnects.includes("bot-wx"), false, "永久鉴权失败不得徒劳重连");
    assert.equal(alerts.length, 1);
    assert.equal(alerts[0]?.dedupeKey, "channel:bot-wx");
    assert.equal(alerts[0]?.severity, "critical");
    assert.equal(alerts[0]?.category, "auth_expired");

    // Resolve wx to isolate yach tests
    wxStatus = "connected";
    wxError = null;

    // t=190s: yach still connecting -> exceeds 180s connectingTimeoutMs -> down (1st failure)
    now += 190_000;
    const snap2 = await monitor.checkOnce();
    const yach2 = snap2.components.find((c) => c.id === "channel:bot-yach");
    assert.equal(yach2?.status, "down");
    assert.equal(yach2?.consecutiveFailures, 1);
    assert.ok(yach2?.detail.includes("假死"));
    assert.equal(resolved.some((r) => r.dedupeKey === "channel:bot-wx"), true);

    // t=200s: yach still connecting -> 2nd failure hits threshold -> critical channel_down alert + severe-hang reconnect
    now += 10_000;
    const snap3 = await monitor.checkOnce();
    assert.equal(snap3.components.find((c) => c.id === "channel:bot-yach")?.consecutiveFailures, 2);
    assert.equal(
      alerts.some((a) => a.dedupeKey === "channel:bot-yach" && a.category === "channel_down"),
      true,
    );
    assert.deepEqual(reconnects, ["bot-yach"]);

    // Recover yach -> resolves alert; later normal disconnect on selfHealingReconnect must NOT trigger reconnectChannel
    yachStatus = "connected";
    await monitor.checkOnce();
    assert.equal(resolved.some((r) => r.dedupeKey === "channel:bot-yach"), true);

    now += 120_000;
    yachStatus = "error";
    await monitor.checkOnce();
    assert.equal(reconnects.length, 1, "自愈渠道普通断线不得调用 reconnectChannel 拆建 Bridge");
  });

  it("probes Paseo Daemon and Bot Console, emitting onAlert at threshold and onResolved upon recovery", async () => {
    let daemonOk = false;
    let consoleActive = false;
    let consoleRecoverCalls = 0;
    const alerts: Array<{ dedupeKey: string; severity: string; category: string }> = [];
    const resolved: string[] = [];

    const monitor = new HealthMonitor({
      failureThreshold: 2,
      reconnectCooldownMs: 60_000,
      alertCooldownMs: 60_000,
      listChannelProbes: () => [],
      reconnectChannel: async () => {},
      probeDaemon: async () => ({
        ok: daemonOk,
        detail: daemonOk ? "本地 Daemon 在线" : "paseo.pid 不存在",
      }),
      probeOpenViking: async () => ({ configured: false, ok: true, detail: "off" }),
      probeCallback: () => ({ enabled: true, active: true, detail: "ready" }),
      probeConsole: () => ({
        enabled: true,
        active: consoleActive,
        detail: consoleActive ? "127.0.0.1:18794 在线" : "控制台监听断开",
      }),
      recoverConsole: async () => {
        consoleRecoverCalls += 1;
      },
      onAlert: (ev) => {
        alerts.push({ dedupeKey: ev.dedupeKey, severity: ev.severity, category: ev.category });
      },
      onResolved: (dedupeKey) => {
        resolved.push(dedupeKey);
      },
    });

    // 1st failure: below threshold=2, no alerts yet, but console recover triggered
    const s1 = await monitor.checkOnce();
    assert.equal(s1.overall, "down");
    assert.equal(s1.components.find((c) => c.kind === "daemon")?.status, "down");
    assert.equal(s1.components.find((c) => c.kind === "console")?.status, "down");
    assert.equal(consoleRecoverCalls, 1);
    assert.equal(alerts.length, 0);

    // 2nd failure: hits threshold -> both infra:daemon (critical) and infra:console (warning) emit onAlert
    await monitor.checkOnce();
    assert.equal(
      alerts.some((a) => a.dedupeKey === "infra:daemon" && a.severity === "critical" && a.category === "daemon_down"),
      true,
    );
    assert.equal(
      alerts.some((a) => a.dedupeKey === "infra:console" && a.severity === "warning" && a.category === "infra_down"),
      true,
    );

    // Recovery -> both resolve via onResolved
    daemonOk = true;
    consoleActive = true;
    const s3 = await monitor.checkOnce();
    assert.equal(s3.overall, "healthy");
    assert.ok(resolved.includes("infra:daemon"));
    assert.ok(resolved.includes("infra:console"));
  });
});

describe("Config snapshots, rollback & secret-free bot templates", () => {
  it("captures bounded snapshots, restores exact registry document, and exports clean template", async () => {
    const dir = mkdtempSync(join(tmpdir(), "paseo-snap-"));
    try {
      const store = new ConfigSnapshotStore(dir);
      const bot: Connection = {
        id: "00000000-0000-4000-8000-000000000060",
        name: "线上排查助手",
        channel: "yach",
        appKey: "app_key_demo",
        baseUrl: "https://yach-oapi.zhiyinlou.com",
        channelAppId: "yach20001",
        typingExpression: "[认真工作]",
        enabled: true,
        target: {
          kind: "space",
          path: "/tmp/ops-space",
          profile: { provider: "omp/deepseek", systemPrompt: "strict prompt" },
        },
        policy: {
          groupAdmission: "everyone",
          directMessages: "operators",
          groupUsers: "everyone",
          operators: ["op1"],
          invocation: "mentions",
        },
        bindings: {},
        revision: 3,
      };
      const doc: RegistryDocument = { version: 1, connections: [bot] };
      const snap = await store.capture(doc, "save:线上排查助手");
      const listed = await store.list();
      assert.equal(listed.length, 1);
      assert.equal(listed[0]!.id, snap.id);

      const restored = await store.load(snap.id);
      assert.equal(restored.connections.length, 1);
      assert.equal(restored.connections[0]!.revision, 3);

      const tpl = exportBotTemplate(bot);
      assert.equal(tpl.name, "线上排查助手");
      assert.equal(tpl.bot.spacePath, undefined, "template must strip machine-specific spacePath");
      assert.equal("appKey" in (tpl as unknown as Record<string, unknown>), false, "template must strip channel credentials");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
