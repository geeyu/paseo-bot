/**
 * Configuration Version Snapshots, Rollback & Credential-Free Bot Templates.
 *
 * Automatically captures bounded (latest 30) atomic snapshots of `connections.json`
 * before every config mutation (`0600`), supports one-click rollback, and exports/imports
 * clean secret-free bot templates for repeatable cloning.
 */
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import {
  botConfigSchema,
  policySchema,
  profileSchema,
  registryDocumentSchema,
  type Connection,
  type RegistryDocument,
} from "../shared/config.ts";
import { BOT_CHANNEL_IDS } from "../shared/model.ts";
import { UserFacingError } from "../shared/errors.ts";
import { atomicWrite } from "./files.ts";
import { snapshotsRoot } from "./paths.ts";

const MAX_SNAPSHOTS = 30;
const SNAPSHOT_ID_RE = /^snap_[0-9a-z_-]{6,64}$/i;

const snapshotFileSchema = z
  .object({
    version: z.literal(1),
    id: z.string(),
    reason: z.string().max(200),
    createdAt: z.string(),
    botCount: z.number().int().nonnegative(),
    botNames: z.array(z.string()).default([]),
    document: registryDocumentSchema,
  })
  .strict();

export interface SnapshotSummary {
  id: string;
  reason: string;
  createdAt: string;
  botCount: number;
  botNames: string[];
}

export const botTemplateSchema = z
  .object({
    schemaVersion: z.literal(1).default(1),
    exportedAt: z.string().optional(),
    name: z.string().trim().min(1).max(80),
    channel: z.enum(BOT_CHANNEL_IDS),
    profile: profileSchema.nullable().default(null),
    policy: policySchema.default(() => policySchema.parse({})),
    bot: botConfigSchema.default(() => botConfigSchema.parse({})),
  })
  .strict();

export type BotTemplate = z.output<typeof botTemplateSchema>;

/** Export a portable, credential-free template from an existing bot connection. */
export function exportBotTemplate(connection: Connection): BotTemplate {
  const profile = connection.target && "profile" in connection.target ? connection.target.profile : null;
  const bot = connection.bot
    ? {
        ...connection.bot,
        // Strip machine-specific spacePath so clones choose their own Space directory cleanly.
        spacePath: undefined,
      }
    : undefined;
  return botTemplateSchema.parse({
    schemaVersion: 1,
    exportedAt: new Date().toISOString(),
    name: connection.name,
    channel: connection.channel,
    profile,
    policy: connection.policy,
    bot: bot ? botConfigSchema.parse(bot) : botConfigSchema.parse({}),
  });
}

export class ConfigSnapshotStore {
  private readonly dir: string;

  constructor(dir: string = snapshotsRoot()) {
    this.dir = dir;
  }

  async capture(document: RegistryDocument, reason: string): Promise<SnapshotSummary> {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    const now = new Date();
    const stamp = now.toISOString().replace(/[-:.TZ]/g, "").slice(0, 14);
    const id = `snap_${stamp}_${randomBytes(3).toString("hex")}`;
    const payload = {
      version: 1 as const,
      id,
      reason: reason.slice(0, 200),
      createdAt: now.toISOString(),
      botCount: document.connections.length,
      botNames: document.connections.map((c) => c.name),
      document,
    };
    await atomicWrite(join(this.dir, `${id}.json`), payload);
    await this.prune();
    return {
      id: payload.id,
      reason: payload.reason,
      createdAt: payload.createdAt,
      botCount: payload.botCount,
      botNames: payload.botNames,
    };
  }

  async list(limit = 30): Promise<SnapshotSummary[]> {
    if (!existsSync(this.dir)) return [];
    const files = (await readdir(this.dir))
      .filter((f) => f.startsWith("snap_") && f.endsWith(".json"))
      .sort()
      .reverse()
      .slice(0, Math.max(1, limit));

    const results: SnapshotSummary[] = [];
    for (const file of files) {
      try {
        const raw = JSON.parse(await readFile(join(this.dir, file), "utf8"));
        const parsed = snapshotFileSchema.safeParse(raw);
        if (parsed.success) {
          results.push({
            id: parsed.data.id,
            reason: parsed.data.reason,
            createdAt: parsed.data.createdAt,
            botCount: parsed.data.botCount,
            botNames: parsed.data.botNames,
          });
        }
      } catch {
        // Skip unreadable snapshot file
      }
    }
    return results;
  }

  async load(id: string): Promise<RegistryDocument> {
    if (!SNAPSHOT_ID_RE.test(id)) {
      throw new UserFacingError(`无效的快照 ID：${id}`);
    }
    const target = join(this.dir, `${id}.json`);
    if (!existsSync(target)) {
      throw new UserFacingError(`配置快照不存在：${id}`);
    }
    const raw = JSON.parse(await readFile(target, "utf8"));
    const parsed = snapshotFileSchema.parse(raw);
    return parsed.document;
  }

  private async prune(): Promise<void> {
    const files = (await readdir(this.dir))
      .filter((f) => f.startsWith("snap_") && f.endsWith(".json"))
      .sort()
      .reverse();
    for (const stale of files.slice(MAX_SNAPSHOTS)) {
      await unlink(join(this.dir, stale)).catch(() => {});
    }
  }
}
