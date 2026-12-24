/**
 * Channel Disconnect Alerting & Self-Healing Health Monitor.
 *
 * Monitors enabled IM bot channels, OpenViking connectivity, callback/webhook
 * gateway, and built-in Bot Console:
 *   - Triggers bounded self-healing reconnects with cooldown via `lru-cache`.
 *   - Emits structured health logs/events and optional host notification callbacks.
 */
import { LRUCache } from "lru-cache";

export interface ComponentHealth {
  id: string;
  name: string;
  kind: "channel" | "openviking" | "callback" | "console";
  status: "healthy" | "degraded" | "down";
  detail: string;
  consecutiveFailures: number;
  lastCheckedAt: string;
}

export interface HealthSnapshot {
  overall: "healthy" | "degraded" | "down";
  checkedAt: string;
  components: ComponentHealth[];
}

export interface HealthMonitorDeps {
  listChannelProbes: () => Array<{
    botId: string;
    name: string;
    channel: string;
    enabled: boolean;
    status: string;
    error: string | null;
  }>;
  reconnectChannel: (botId: string) => Promise<void>;
  probeOpenViking: () => Promise<{ configured: boolean; ok: boolean; detail: string }>;
  probeCallback: () => { active: boolean; detail: string };
  probeConsole?: () => Promise<{ enabled: boolean; active: boolean; detail: string }> | { enabled: boolean; active: boolean; detail: string };
  recoverConsole?: () => Promise<void>;
  notify?: (title: string, body: string) => Promise<void>;
  onHealthEvent?: (botId: string, title: string, summary: string, status: "ok" | "error" | "info") => void;
  log?: (level: "info" | "warn" | "error", message: string) => void;
  intervalMs?: number;
  failureThreshold?: number;
  reconnectCooldownMs?: number;
  alertCooldownMs?: number;
}

export class HealthMonitor {
  private readonly deps: HealthMonitorDeps;
  private readonly intervalMs: number;
  private readonly failureThreshold: number;
  private readonly reconnectCooldown: LRUCache<string, number>;
  private readonly alertCooldown: LRUCache<string, number>;
  private readonly failures = new Map<string, number>();
  private readonly alerted = new Set<string>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private stopped = false;
  private checking: Promise<HealthSnapshot> | null = null;
  private lastSnapshot: HealthSnapshot = {
    overall: "healthy",
    checkedAt: new Date().toISOString(),
    components: [],
  };

  constructor(deps: HealthMonitorDeps) {
    this.deps = deps;
    this.intervalMs = deps.intervalMs ?? 60_000;
    this.failureThreshold = deps.failureThreshold ?? 2;
    this.reconnectCooldown = new LRUCache<string, number>({
      max: 200,
      ttl: deps.reconnectCooldownMs ?? 3 * 60_000,
    });
    this.alertCooldown = new LRUCache<string, number>({
      max: 200,
      ttl: deps.alertCooldownMs ?? 15 * 60_000,
    });
  }

  start(): void {
    this.stopped = false;
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.checkOnce().catch(() => {});
    }, this.intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  getSnapshot(): HealthSnapshot {
    return this.lastSnapshot;
  }

  async checkOnce(): Promise<HealthSnapshot> {
    if (this.stopped) return this.lastSnapshot;
    if (this.checking) return this.checking;
    this.checking = this.runCheckOnce().finally(() => {
      this.checking = null;
    });
    return this.checking;
  }

  private async runCheckOnce(): Promise<HealthSnapshot> {
    const nowIso = new Date().toISOString();
    const components: ComponentHealth[] = [];
    const notify =
      this.deps.notify ??
      (async (title: string, body: string) => {
        this.deps.log?.("warn", `[health] ${title}: ${body}`);
      });
    const activeChannelKeys = new Set<string>();

    // 1. Enabled IM channels
    for (const ch of this.deps.listChannelProbes()) {
      if (!ch.enabled || ch.channel === "internal") continue;
      const key = `channel:${ch.botId}`;
      activeChannelKeys.add(key);
      const isOk = ch.status === "connected" || ch.status === "connecting";
      if (isOk) {
        const wasAlerted = this.alerted.has(key);
        this.failures.delete(key);
        if (wasAlerted) {
          this.alerted.delete(key);
          const msg = `机器人「${ch.name}」（${ch.channel}）通道已自动恢复连接。`;
          this.deps.onHealthEvent?.(ch.botId, "渠道恢复在线", msg, "ok");
          await notify(`✅ 渠道恢复 · ${ch.name}`, msg);
        }
        components.push({
          id: key,
          name: `${ch.name} (${ch.channel})`,
          kind: "channel",
          status: ch.status === "connected" ? "healthy" : "degraded",
          detail: ch.status === "connected" ? "在线" : "连接中",
          consecutiveFailures: 0,
          lastCheckedAt: nowIso,
        });
      } else {
        const count = (this.failures.get(key) ?? 0) + 1;
        this.failures.set(key, count);
        const detail = ch.error || `状态异常: ${ch.status}`;
        components.push({
          id: key,
          name: `${ch.name} (${ch.channel})`,
          kind: "channel",
          status: "down",
          detail,
          consecutiveFailures: count,
          lastCheckedAt: nowIso,
        });

        // Self-healing reconnect with cooldown
        if (!this.reconnectCooldown.has(key)) {
          this.reconnectCooldown.set(key, Date.now());
          this.deps.log?.("warn", `[health] 检测到「${ch.name}」异常（${detail}），尝试自动重连自愈`);
          void this.deps.reconnectChannel(ch.botId).catch((err) => {
            this.deps.log?.("warn", `[health] 自动重连失败（${ch.name}）：${(err as Error).message}`);
          });
        }

        if (count >= this.failureThreshold && !this.alertCooldown.has(key)) {
          this.alertCooldown.set(key, Date.now());
          this.alerted.add(key);
          const msg = `机器人「${ch.name}」（${ch.channel}）连续 ${count} 次巡检异常：${detail}，已触发自动重连。`;
          this.deps.onHealthEvent?.(ch.botId, "渠道断线告警", msg, "error");
          await notify(`🚨 机器人断线 · ${ch.name}`, msg);
        }
      }
    }

    // Prune stale channel failure/alert state for removed or disabled bots
    for (const key of [...this.failures.keys()]) {
      if (key.startsWith("channel:") && !activeChannelKeys.has(key)) this.failures.delete(key);
    }
    for (const key of [...this.alerted]) {
      if (key.startsWith("channel:") && !activeChannelKeys.has(key)) this.alerted.delete(key);
    }

    if (this.stopped) return this.lastSnapshot;

    // 2. OpenViking memory server
    const ov = await this.deps.probeOpenViking().catch((err) => ({
      configured: true,
      ok: false,
      detail: err instanceof Error ? err.message : String(err),
    }));
    if (ov.configured) {
      const key = "infra:openviking";
      if (ov.ok) {
        const wasAlerted = this.alerted.has(key);
        this.failures.delete(key);
        if (wasAlerted) {
          this.alerted.delete(key);
          await notify("✅ OpenViking 已恢复", ov.detail);
        }
        components.push({
          id: key,
          name: "OpenViking 记忆库",
          kind: "openviking",
          status: "healthy",
          detail: ov.detail,
          consecutiveFailures: 0,
          lastCheckedAt: nowIso,
        });
      } else {
        const count = (this.failures.get(key) ?? 0) + 1;
        this.failures.set(key, count);
        components.push({
          id: key,
          name: "OpenViking 记忆库",
          kind: "openviking",
          status: "down",
          detail: ov.detail,
          consecutiveFailures: count,
          lastCheckedAt: nowIso,
        });
        if (count >= this.failureThreshold && !this.alertCooldown.has(key)) {
          this.alertCooldown.set(key, Date.now());
          this.alerted.add(key);
          await notify("🚨 OpenViking 记忆服务不可达", `${ov.detail}（已降级至本地 Orama 兜底）`);
        }
      }
    }

    // 3. Callback & Webhook server
    const cb = this.deps.probeCallback();
    components.push({
      id: "infra:callback",
      name: "回调与 Webhook 网关",
      kind: "callback",
      status: cb.active ? "healthy" : "degraded",
      detail: cb.detail,
      consecutiveFailures: 0,
      lastCheckedAt: nowIso,
    });

    // 4. Built-in Bot Console server (plugin-supervised)
    if (this.deps.probeConsole) {
      const cs = await Promise.resolve(this.deps.probeConsole()).catch((err) => ({
        enabled: true,
        active: false,
        detail: err instanceof Error ? err.message : String(err),
      }));
      if (cs.enabled) {
        const key = "infra:console";
        if (cs.active) {
          this.failures.delete(key);
          this.alerted.delete(key);
          components.push({
            id: key,
            name: "内置 Bot Console",
            kind: "console",
            status: "healthy",
            detail: cs.detail,
            consecutiveFailures: 0,
            lastCheckedAt: nowIso,
          });
        } else {
          const count = (this.failures.get(key) ?? 0) + 1;
          this.failures.set(key, count);
          components.push({
            id: key,
            name: "内置 Bot Console",
            kind: "console",
            status: "down",
            detail: cs.detail,
            consecutiveFailures: count,
            lastCheckedAt: nowIso,
          });
          if (this.deps.recoverConsole && !this.stopped && !this.reconnectCooldown.has(key)) {
            this.reconnectCooldown.set(key, Date.now());
            this.deps.log?.("warn", `[health] 内置 Bot Console 异常（${cs.detail}），触发守护拉起`);
            void this.deps.recoverConsole().catch((err) => {
              this.deps.log?.("warn", `[health] 内置 Bot Console 拉起失败：${(err as Error).message}`);
            });
          }
        }
      }
    }

    const hasDown = components.some((c) => c.status === "down");
    const hasDegraded = components.some((c) => c.status === "degraded");
    const overall: HealthSnapshot["overall"] = hasDown ? "down" : hasDegraded ? "degraded" : "healthy";
    this.lastSnapshot = { overall, checkedAt: nowIso, components };
    return this.lastSnapshot;
  }
}
