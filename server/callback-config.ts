/**
 * Configuration schema, loading, and legacy inline-secret migration helpers
 * for the built-in CallbackServer HTTP gateway (`callback.json`).
 */
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { z } from "zod";
import { atomicWrite } from "./files.ts";
import { callbackConfigPath } from "./paths.ts";

export const callbackConfigSchema = z
  .object({
    enabled: z.boolean().default(false),
    host: z.string().trim().default("127.0.0.1"),
    port: z.number().int().min(0).max(65535).default(18791),
    publicBaseUrl: z.string().trim().default(""),
    secret: z.string().trim().default(""),
  })
  .strict();

export type CallbackConfig = z.output<typeof callbackConfigSchema>;

function readRawCallbackConfig(filePath: string): Record<string, unknown> | null {
  if (!existsSync(filePath)) return null;
  try {
    const parsed: unknown = JSON.parse(readFileSync(filePath, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

/**
 * Load and validate callback gateway configuration.
 *
 * Secret precedence:
 *  1) `PASEO_BOT_CALLBACK_SECRET` environment variable
 *  2) `secretOverride` (e.g. loaded from `SecretStore` by `Manager`)
 *  3) Legacy inline `secret` field in `callback.json`
 *  4) Ephemeral 32-byte random hex secret (fallback when unset)
 */
export function loadCallbackConfig(
  filePath = callbackConfigPath(),
  secretOverride?: string,
): CallbackConfig | null {
  const envUrl = process.env.PASEO_BOT_CALLBACK_URL?.trim();
  const envSecret = process.env.PASEO_BOT_CALLBACK_SECRET?.trim();
  const envPort = process.env.PASEO_BOT_CALLBACK_PORT?.trim();
  const overrideSecret = secretOverride?.trim() || "";

  let raw: Record<string, unknown> = {};
  if (existsSync(filePath)) {
    const loaded = readRawCallbackConfig(filePath);
    if (!loaded) return null;
    raw = loaded;
  } else if (!envUrl) {
    return null;
  }

  const legacySecret = typeof raw.secret === "string" ? raw.secret : "";
  const parsed = callbackConfigSchema.safeParse({
    enabled: raw.enabled ?? Boolean(envUrl),
    host: raw.host ?? "127.0.0.1",
    port: envPort ? Number.parseInt(envPort, 10) : (raw.port ?? 18791),
    publicBaseUrl: envUrl || (typeof raw.publicBaseUrl === "string" ? raw.publicBaseUrl : ""),
    secret: envSecret || overrideSecret || legacySecret,
  });
  if (!parsed.success) return null;

  const cfg = parsed.data;
  if (!cfg.enabled || !cfg.publicBaseUrl || !/^https?:\/\//i.test(cfg.publicBaseUrl)) {
    return null;
  }
  return {
    ...cfg,
    publicBaseUrl: cfg.publicBaseUrl.replace(/\/+$/, ""),
    secret: cfg.secret || randomBytes(32).toString("hex"),
  };
}

/**
 * Inspect `callback.json` for a non-empty legacy plaintext `secret` field so
 * `Manager` can migrate it into `SecretStore`.
 */
export function hasLegacyInlineCallbackSecret(filePath = callbackConfigPath()): string | null {
  const raw = readRawCallbackConfig(filePath);
  if (!raw || typeof raw.secret !== "string") return null;
  const trimmed = raw.secret.trim();
  return trimmed || null;
}

/**
 * Remove the legacy inline `secret` field from `callback.json` atomically while
 * preserving all other configuration fields.
 */
export async function stripInlineCallbackSecret(filePath = callbackConfigPath()): Promise<void> {
  const raw = readRawCallbackConfig(filePath);
  if (!raw || !("secret" in raw)) return;
  const next: Record<string, unknown> = { ...raw };
  delete next.secret;
  await atomicWrite(filePath, next);
}
