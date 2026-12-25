/**
 * Channel Disconnect Alerting & Self-Healing Health Monitor.
 *
 * Monitors enabled IM bot channels, Paseo Daemon, OpenViking connectivity,
 * callback/webhook gateway, and built-in Bot Console:
 *   - Triggers bounded self-healing reconnects with cooldown via `lru-cache`,
 *     while avoiding destructive resets on self-healing SDK channels or
 *     permanent auth-expired tokens (`stale-token` / `-14` / auth failures).
 *   - Detects stuck `connecting` channels beyond `connectingTimeoutMs`.
 *   - Emits structured alert/recovery callbacks (`onAlert` / `onResolved`)
 *     while staying backward compatible with `notify`.
 */
import { LRUCache } from "lru-cache";

export interface ComponentHealth {
  id: string;
  name: string;
  kind: "channel" | "openviking" | "callback" | "console" | "daemon";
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

export interface HealthAlertEvent {
  dedupeKey: string;
  severity: "critical" | "warning";
  category: string;
  botId?: string | null;
  title: string;
  detail: string;
  playbookHint?: string;
}

export interface ChannelProbeItem {
  botId: string;
  name: string;
  channel: string;
  enabled: boolean;
  status: string;
  error: string | null;
  /** True when the channel SDK maintains its own backoff reconnect (e.g. Yach TalMsgClient). */
  selfHealingReconnect?: boolean;
}

export interface HealthMonitorDeps {
  listChannelProbes: () => ChannelProbeItem[];
  reconnectChannel: (botId: string) => Promise<void>;
  probeOpenViking: () => Promise<{ configured: boolean; ok: boolean; detail: string }>;
  probeCallback: () => { enabled?: boolean; active: boolean; detail: string };
  probeConsole?: () => Promise<{ enabled: boolean; active: boolean; detail: string }> | { enabled: boolean; active: boolean; detail: string };
  probeDaemon?: () => Promise<{ ok: boolean; detail: string }> | { ok: boolean; detail: string };
  recoverConsole?: () => Promise<void>;
  notify?: (title: string, body: string) => Promise<void>;
  onAlert?: (event: HealthAlertEvent) => Promise<void> | void;
  onResolved?: (dedupeKey: string, summary: string) => Promise<void> | void;
  onHealthEvent?: (botId: string, title: string, summary: string, status: "ok" | "error" | "info") => void;
  log?: (level: "info" | "warn" | "error", message: string) => void;
  intervalMs?: number;
  failureThreshold?: number;
  reconnectCooldownMs?: number;
  alertCooldownMs?: number;
  connectingTimeoutMs?: number;
  now?: () => number;
}

const DEFAULT_CONNECTING_TIMEOUT_MS = 3 * 60_000;
const PERMANENT_AUTH_ERROR_RE =
  /\bstale-token\b|\b-14\b|重新扫码|凭据已失效|鉴权失败|缺少[^。;\n]{0,20}(?:Secret|Key|凭据|Token)|invalid\s+(?:app_?secret|credential|token)/i;

function isPermanentChannelAuthError(detail: string): boolean {
  return PERMANENT_AUTH_ERROR_RE.test(detail);
}

function authPlaybookHint(channel: string): string {
  if (channel === "weixin") {
    return "微信登录凭据已失效（-14 / stale-token），请在机器人设置或控制台重新扫码配对。";
  }
  return "渠道鉴权或密钥已失效，请检查并更新 App Key / App Secret 后重新启用机器人。";
}

export class HealthMonitor {
  private readonly deps: HealthMonitorDeps;
  private readonly intervalMs: number;
  private readonly failureThreshold: number;
  private readonly connectingTimeoutMs: number;
  private readonly now: () => number;
  private readonly reconnectCooldown: LRUCache<string, number>;
  private readonly alertCooldown: LRUCache<string, number>;
  private readonly failures = new Map<string, number>();
  private readonly alerted = new Set<string>();
  private readonly connectingSince = new Map<string, number>();
  private readonly permanentAuthBlocked = new Set<string>();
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
    this.connectingTimeoutMs = Math.max(1_000, deps.connectingTimeoutMs ?? DEFAULT_CONNECTING_TIMEOUT_MS);
    this.now = deps.now ?? Date.now;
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

  private async emitAlert(event: HealthAlertEvent, legacyTitle: string, legacyBody: string): Promise<void> {
    let dispatched = false;
    if (this.deps.onAlert) {
      dispatched = true;
      try {
        await this.deps.onAlert(event);
      } catch (err) {
        this.deps.log?.("warn", `[health] onAlert 回调异常：${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (this.deps.notify) {
      dispatched = true;
      try {
        await this.deps.notify(legacyTitle, legacyBody);
      } catch (err) {
        this.deps.log?.("warn", `[health] notify 回调异常：${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (!dispatched) {
      this.deps.log?.("warn", `[health] ${legacyTitle}: ${legacyBody}`);
    }
  }

  private async emitResolved(
    dedupeKey: string,
    summary: string,
    legacyTitle: string,
    legacyBody: string,
  ): Promise<void> {
    let dispatched = false;
    if (this.deps.onResolved) {
      dispatched = true;
      try {
        await this.deps.onResolved(dedupeKey, summary);
      } catch (err) {
        this.deps.log?.("warn", `[health] onResolved 回调异常：${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (this.deps.notify) {
      dispatched = true;
      try {
        await this.deps.notify(legacyTitle, legacyBody);
      } catch (err) {
        this.deps.log?.("warn", `[health] notify 恢复回调异常：${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (!dispatched) {
      this.deps.log?.("info", `[health] ${legacyTitle}: ${legacyBody}`);
    }
  }

  private async runCheckOnce(): Promise<HealthSnapshot> {
    const nowMs = this.now();
    const nowIso = new Date(nowMs).toISOString();
    const components: ComponentHealth[] = [];
    const activeChannelKeys = new Set<string>();

    // 1. Enabled IM channels
    for (const ch of this.deps.listChannelProbes()) {
      if (!ch.enabled || ch.channel === "internal") continue;
      const key = `channel:${ch.botId}`;
      activeChannelKeys.add(key);

      if (ch.status === "connected") {
        this.connectingSince.delete(key);
        this.permanentAuthBlocked.delete(key);
        const wasAlerted = this.alerted.has(key);
        this.failures.delete(key);
        if (wasAlerted) {
          this.alerted.delete(key);
          const msg = `机器人「${ch.name}」（${ch.channel}）通道已自动恢复连接。`;
          this.deps.onHealthEvent?.(ch.botId, "渠道恢复在线", msg, "ok");
          await this.emitResolved(key, msg, `✅ 渠道恢复 · ${ch.name}`, msg);
        }
        components.push({
          id: key,
          name: `${ch.name} (${ch.channel})`,
          kind: "channel",
          status: "healthy",
          detail: "在线",
          consecutiveFailures: 0,
          lastCheckedAt: nowIso,
        });
        continue;
      }

      let isConnectingTimedOut = false;
      if (ch.status === "connecting") {
        const firstSeen = this.connectingSince.get(key) ?? nowMs;
        this.connectingSince.set(key, firstSeen);
        const elapsed = nowMs - firstSeen;
        if (elapsed < this.connectingTimeoutMs) {
          this.failures.delete(key);
          components.push({
            id: key,
            name: `${ch.name} (${ch.channel})`,
            kind: "channel",
            status: "degraded",
            detail: "连接中",
            consecutiveFailures: 0,
            lastCheckedAt: nowIso,
          });
          continue;
        }
        isConnectingTimedOut = true;
      } else {
        this.connectingSince.delete(key);
      }

      const count = (this.failures.get(key) ?? 0) + 1;
      this.failures.set(key, count);
      const detail = isConnectingTimedOut
        ? ch.error ||
          `通道持续处于连接中状态已超过 ${Math.round((nowMs - (this.connectingSince.get(key) ?? nowMs)) / 1000)} 秒（疑似假死）`
        : ch.error || `状态异常: ${ch.status}`;
      components.push({
        id: key,
        name: `${ch.name} (${ch.channel})`,
        kind: "channel",
        status: "down",
        detail,
        consecutiveFailures: count,
        lastCheckedAt: nowIso,
      });

      const isPermanentAuth = isPermanentChannelAuthError(detail);
      if (isPermanentAuth) {
        this.permanentAuthBlocked.add(key);
      }

      // Self-healing reconnect: skip if permanent auth error tripped breaker, or if SDK self-heals (unless severely hung)
      const shouldReconnect =
        !this.permanentAuthBlocked.has(key) &&
        (!ch.selfHealingReconnect || (isConnectingTimedOut && count >= this.failureThreshold));

      if (shouldReconnect && !this.reconnectCooldown.has(key)) {
        this.reconnectCooldown.set(key, nowMs);
        this.deps.log?.("warn", `[health] 检测到「${ch.name}」异常（${detail}），尝试自动重连自愈`);
        void this.deps.reconnectChannel(ch.botId).catch(async (err) => {
          const errMsg = err instanceof Error ? err.message : String(err);
          this.deps.log?.("warn", `[health] 自动重连失败（${ch.name}）：${errMsg}`);
          if (isPermanentChannelAuthError(errMsg)) {
            this.permanentAuthBlocked.add(key);
            if (!this.alertCooldown.has(key)) {
              this.alertCooldown.set(key, this.now());
              this.alerted.add(key);
              const alertDetail = `自动重连遇到永久鉴权错误（已停止重复重连）：${errMsg}`;
              this.deps.onHealthEvent?.(ch.botId, "渠道鉴权失效", alertDetail, "error");
              await this.emitAlert(
                {
                  dedupeKey: key,
                  severity: "critical",
                  category: "auth_expired",
                  botId: ch.botId,
                  title: `机器人鉴权失效 · ${ch.name}`,
                  detail: alertDetail,
                  playbookHint: authPlaybookHint(ch.channel),
                },
                `🚨 机器人鉴权失效 · ${ch.name}`,
                alertDetail,
              );
            }
          }
        });
      }

      // Permanent auth failures alert immediately as critical; transient/connecting failures alert at failureThreshold
      const shouldAlertNow = isPermanentAuth ? !this.alertCooldown.has(key) : count >= this.failureThreshold && !this.alertCooldown.has(key);
      if (shouldAlertNow) {
        this.alertCooldown.set(key, nowMs);
        this.alerted.add(key);
        if (isPermanentAuth) {
          const msg = `机器人「${ch.name}」（${ch.channel}）凭据或鉴权已失效：${detail}（已熔断自动重连，请主人重新扫码或更换密钥）。`;
          this.deps.onHealthEvent?.(ch.botId, "渠道鉴权失效", msg, "error");
          await this.emitAlert(
            {
              dedupeKey: key,
              severity: "critical",
              category: "auth_expired",
              botId: ch.botId,
              title: `机器人鉴权失效 · ${ch.name}`,
              detail,
              playbookHint: authPlaybookHint(ch.channel),
            },
            `🚨 机器人鉴权失效 · ${ch.name}`,
            msg,
          );
        } else {
          const reconnectNote = ch.selfHealingReconnect && !isConnectingTimedOut
            ? "渠道内置重连守护正在恢复中"
            : "已触发自动重连";
          const msg = `机器人「${ch.name}」（${ch.channel}）连续 ${count} 次巡检异常：${detail}，${reconnectNote}。`;
          this.deps.onHealthEvent?.(ch.botId, "渠道断线告警", msg, "error");
          await this.emitAlert(
            {
              dedupeKey: key,
              severity: "critical",
              category: "channel_down",
              botId: ch.botId,
              title: `机器人断线 · ${ch.name}`,
              detail,
              playbookHint: isConnectingTimedOut
                ? "长连接长时间停留在连接中状态，请检查网络连通性、代理配置或重启机器人通道。"
                : "请检查渠道网络状态与凭据有效性，或在控制台查看机器人运行日志。",
            },
            `🚨 机器人断线 · ${ch.name}`,
            msg,
          );
        }
      }
    }

    // Prune stale channel failure/alert/connecting state for removed or disabled bots
    for (const key of [...this.failures.keys()]) {
      if (key.startsWith("channel:") && !activeChannelKeys.has(key)) this.failures.delete(key);
    }
    for (const key of [...this.alerted]) {
      if (key.startsWith("channel:") && !activeChannelKeys.has(key)) this.alerted.delete(key);
    }
    for (const key of [...this.connectingSince.keys()]) {
      if (!activeChannelKeys.has(key)) this.connectingSince.delete(key);
    }
    for (const key of [...this.permanentAuthBlocked]) {
      if (!activeChannelKeys.has(key)) this.permanentAuthBlocked.delete(key);
    }

    if (this.stopped) return this.lastSnapshot;

    // 2. Paseo Daemon probe
    if (this.deps.probeDaemon) {
      const dm = await Promise.resolve(this.deps.probeDaemon()).catch((err) => ({
        ok: false,
        detail: err instanceof Error ? err.message : String(err),
      }));
      if (this.stopped) return this.lastSnapshot;
      const key = "infra:daemon";
      if (dm.ok) {
        const wasAlerted = this.alerted.has(key);
        this.failures.delete(key);
        if (wasAlerted) {
          this.alerted.delete(key);
          await this.emitResolved(key, dm.detail || "Paseo Daemon 已恢复", "✅ Paseo Daemon 已恢复", dm.detail);
        }
        components.push({
          id: key,
          name: "Paseo Daemon",
          kind: "daemon",
          status: "healthy",
          detail: dm.detail,
          consecutiveFailures: 0,
          lastCheckedAt: nowIso,
        });
      } else {
        const count = (this.failures.get(key) ?? 0) + 1;
        this.failures.set(key, count);
        components.push({
          id: key,
          name: "Paseo Daemon",
          kind: "daemon",
          status: "down",
          detail: dm.detail,
          consecutiveFailures: count,
          lastCheckedAt: nowIso,
        });
        if (count >= this.failureThreshold && !this.alertCooldown.has(key)) {
          this.alertCooldown.set(key, nowMs);
          this.alerted.add(key);
          await this.emitAlert(
            {
              dedupeKey: key,
              severity: "critical",
              category: "daemon_down",
              botId: null,
              title: "Paseo Daemon 连接不可用",
              detail: dm.detail,
              playbookHint: "请检查 Paseo Daemon 进程状态（systemctl --user status paseo）或重新加载插件。",
            },
            "🚨 Paseo Daemon 连接不可用",
            dm.detail,
          );
        }
      }
    }

    if (this.stopped) return this.lastSnapshot;

    // 3. OpenViking memory server
    const ov = await this.deps.probeOpenViking().catch((err) => ({
      configured: true,
      ok: false,
      detail: err instanceof Error ? err.message : String(err),
    }));
    if (this.stopped) return this.lastSnapshot;
    if (ov.configured) {
      const key = "infra:openviking";
      if (ov.ok) {
        const wasAlerted = this.alerted.has(key);
        this.failures.delete(key);
        if (wasAlerted) {
          this.alerted.delete(key);
          await this.emitResolved(key, ov.detail, "✅ OpenViking 已恢复", ov.detail);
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
          this.alertCooldown.set(key, nowMs);
          this.alerted.add(key);
          const body = `${ov.detail}（已降级至本地 Orama 兜底）`;
          await this.emitAlert(
            {
              dedupeKey: key,
              severity: "warning",
              category: "infra_down",
              botId: null,
              title: "OpenViking 记忆服务不可达",
              detail: body,
              playbookHint: "当前已自动降级至本地 Orama 检索；请检查 OpenViking 服务进程与端口连通性。",
            },
            "🚨 OpenViking 记忆服务不可达",
            body,
          );
        }
      }
    }

    // 4. Callback & Webhook server
    const cb = this.deps.probeCallback();
    const cbKey = "infra:callback";
    const cbDisabled = cb.enabled === false || (cb.enabled === undefined && !cb.active && cb.detail.includes("未启用"));
    if (cb.active) {
      const wasAlerted = this.alerted.has(cbKey);
      this.failures.delete(cbKey);
      if (wasAlerted) {
        this.alerted.delete(cbKey);
        await this.emitResolved(cbKey, cb.detail, "✅ 回调与 Webhook 网关已恢复", cb.detail);
      }
      components.push({
        id: cbKey,
        name: "回调与 Webhook 网关",
        kind: "callback",
        status: "healthy",
        detail: cb.detail,
        consecutiveFailures: 0,
        lastCheckedAt: nowIso,
      });
    } else if (cbDisabled) {
      this.failures.delete(cbKey);
      this.alerted.delete(cbKey);
      components.push({
        id: cbKey,
        name: "回调与 Webhook 网关",
        kind: "callback",
        status: "degraded",
        detail: cb.detail,
        consecutiveFailures: 0,
        lastCheckedAt: nowIso,
      });
    } else {
      const count = (this.failures.get(cbKey) ?? 0) + 1;
      this.failures.set(cbKey, count);
      components.push({
        id: cbKey,
        name: "回调与 Webhook 网关",
        kind: "callback",
        status: "down",
        detail: cb.detail,
        consecutiveFailures: count,
        lastCheckedAt: nowIso,
      });
      if (count >= this.failureThreshold && !this.alertCooldown.has(cbKey)) {
        this.alertCooldown.set(cbKey, nowMs);
        this.alerted.add(cbKey);
        await this.emitAlert(
          {
            dedupeKey: cbKey,
            severity: "warning",
            category: "infra_down",
            botId: null,
            title: "回调与 Webhook 网关不可用",
            detail: cb.detail,
            playbookHint: "请检查回调监听端口与 callback.json 配置，确认反代链路畅通。",
          },
          "🚨 回调与 Webhook 网关不可用",
          cb.detail,
        );
      }
    }

    // 5. Built-in Bot Console server (plugin-supervised)
    if (this.deps.probeConsole) {
      const cs = await Promise.resolve(this.deps.probeConsole()).catch((err) => ({
        enabled: true,
        active: false,
        detail: err instanceof Error ? err.message : String(err),
      }));
      if (this.stopped) return this.lastSnapshot;
      if (cs.enabled) {
        const key = "infra:console";
        if (cs.active) {
          const wasAlerted = this.alerted.has(key);
          this.failures.delete(key);
          if (wasAlerted) {
            this.alerted.delete(key);
            await this.emitResolved(key, cs.detail, "✅ 内置 Bot Console 已恢复", cs.detail);
          }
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
            this.reconnectCooldown.set(key, nowMs);
            this.deps.log?.("warn", `[health] 内置 Bot Console 异常（${cs.detail}），触发守护拉起`);
            void this.deps.recoverConsole().catch((err) => {
              this.deps.log?.("warn", `[health] 内置 Bot Console 拉起失败：${(err as Error).message}`);
            });
          }
          if (count >= this.failureThreshold && !this.alertCooldown.has(key)) {
            this.alertCooldown.set(key, nowMs);
            this.alerted.add(key);
            await this.emitAlert(
              {
                dedupeKey: key,
                severity: "warning",
                category: "infra_down",
                botId: null,
                title: "内置 Bot Console 异常不可达",
                detail: cs.detail,
                playbookHint: "插件已自动触发守护拉起；若持续失败请排查监听端口占用并查看插件日志。",
              },
              "🚨 内置 Bot Console 异常不可达",
              cs.detail,
            );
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
