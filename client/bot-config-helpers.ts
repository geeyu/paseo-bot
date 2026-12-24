/**
 * Pure client-side helpers for serialized bot config patching, channel field
 * extraction, and brain preset prompt preservation (zero React/Node deps).
 */
import type { BotConfig, Connection, Policy, Target } from "../shared/config.ts";

export interface BotPatchPayload {
  name?: string;
  enabled?: boolean;
  target?: Target | null;
  policy?: Policy;
  bot?: BotConfig;
}

export type BotPatchUpdater = BotPatchPayload | ((current: Connection) => BotPatchPayload);

export interface SavePatchInput extends BotPatchPayload {
  id: string;
  revision: number;
}

/**
 * Per-bot serialized write queue that tracks the latest committed revision and
 * Connection snapshot so rapid consecutive edits (e.g. toggling multiple switches
 * or flushing a debounced rename alongside a toggle) never collide on stale
 * optimistic-lock revisions or clobber each other's fields.
 */
export class BotPatchQueue {
  private readonly latest = new Map<string, Connection>();
  private readonly chains = new Map<string, Promise<void>>();

  /** Sync externally fetched connections without downgrading a newer local revision. */
  sync(connections: readonly Connection[]): void {
    const present = new Set<string>();
    for (const conn of connections) {
      present.add(conn.id);
      const existing = this.latest.get(conn.id);
      if (!existing || conn.revision >= existing.revision) {
        this.latest.set(conn.id, conn);
      }
    }
    for (const id of [...this.latest.keys()]) {
      if (!present.has(id) && !this.chains.has(id)) {
        this.latest.delete(id);
      }
    }
  }

  /** Return the latest known snapshot for a bot if cached. */
  peek(botId: string): Connection | undefined {
    return this.latest.get(botId);
  }

  /** Enqueue a patch for a specific bot, executing strictly in order with fresh revision. */
  enqueue(
    botId: string,
    fallback: Connection,
    patch: BotPatchUpdater,
    commit: (input: SavePatchInput) => Promise<{ connection: Connection }>,
  ): Promise<Connection> {
    const prev = this.chains.get(botId) ?? Promise.resolve();
    const run = prev.then(async () => {
      const current = this.latest.get(botId) ?? fallback;
      const payload = typeof patch === "function" ? patch(current) : patch;
      const res = await commit({
        id: botId,
        revision: current.revision,
        ...payload,
      });
      this.latest.set(botId, res.connection);
      return res.connection;
    });

    const settled = run.then(
      () => undefined,
      () => undefined,
    );
    this.chains.set(botId, settled);
    void settled.finally(() => {
      if (this.chains.get(botId) === settled) {
        this.chains.delete(botId);
      }
    });

    return run;
  }
}

/**
 * Preserve user's existing custom system prompt unless the newly selected brain
 * preset explicitly carries a non-empty prompt.
 */
export function resolveSystemPromptOnBrainSelect(
  presetPrompt: string | null | undefined,
  currentPrompt: string | null | undefined,
): string {
  if (typeof presetPrompt === "string" && presetPrompt.trim().length > 0) {
    return presetPrompt;
  }
  return currentPrompt ?? "";
}

/**
 * Extract existing non-secret channel fields from a saved Connection so users
 * can inspect and edit optional parameters (e.g. Feishu domain, Yach baseUrl /
 * channelAppId / typingExpression) after initial bot creation.
 */
export function extractExistingChannelFields(config: Connection): Record<string, string> {
  if (config.channel === "yach") {
    return {
      appKey: config.appKey,
      baseUrl: config.baseUrl,
      channelAppId: config.channelAppId,
      typingExpression: config.typingExpression,
    };
  }
  if (config.channel === "feishu") {
    return {
      appId: config.appId,
      domain: config.domain,
    };
  }
  if (config.channel === "qq") {
    return {
      appId: config.appId,
    };
  }
  return {};
}
