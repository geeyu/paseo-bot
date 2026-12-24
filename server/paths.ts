import { join } from "node:path";
import { homedir } from "node:os";

export function resolvePaseoHome(): string {
  return process.env.PASEO_HOME || join(homedir(), ".paseo");
}

export function resolveDataRoot(): string {
  return join(resolvePaseoHome(), "plugin-data", "paseo-bot");
}

export const paseoHome: string = resolvePaseoHome();

export const dataRoot: string = resolveDataRoot();

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function connectionRoot(id: string): string {
  if (!UUID_PATTERN.test(id)) throw new Error(`Invalid connection id: ${id}`);
  return join(resolveDataRoot(), "connections", id);
}

export function secretsRoot(): string {
  return join(resolveDataRoot(), "secrets");
}

export function secretPath(id: string): string {
  if (!UUID_PATTERN.test(id)) throw new Error(`Invalid connection id: ${id}`);
  return join(secretsRoot(), `${id}.json`);
}

export function pairingRoot(): string {
  return join(resolveDataRoot(), "pairing");
}

export function pairingPath(attemptId: string): string {
  if (!/^[a-z0-9-]{8,64}$/.test(attemptId)) throw new Error(`Invalid pairing attempt id: ${attemptId}`);
  return join(pairingRoot(), `${attemptId}.json`);
}

export function mediaInboxRoot(): string {
  return join(resolveDataRoot(), "media-inbox");
}

export function sharedMediaRoot(): string {
  return join(resolveDataRoot(), "shared-media");
}

export function registryPath(): string {
  return join(resolveDataRoot(), "connections.json");
}

export function schedulesPath(): string {
  return join(resolveDataRoot(), "schedules.json");
}

export function webhooksPath(): string {
  return join(resolveDataRoot(), "webhooks.json");
}

export function snapshotsRoot(): string {
  return join(resolveDataRoot(), "snapshots");
}

export function a2aLogPath(): string {
  return join(resolveDataRoot(), "a2a-log.jsonl");
}

export function runtimeDbPath(): string {
  return join(resolveDataRoot(), "runtime.sqlite");
}

export function callbackConfigPath(): string {
  return join(resolveDataRoot(), "callback.json");
}

export function consoleConfigPath(home?: string): string {
  const root = home?.trim() ? join(home, "plugin-data", "paseo-bot") : resolveDataRoot();
  return join(root, "console.json");
}

export function openVikingConfigPath(home?: string): string {
  const root = home?.trim() ? join(home, "plugin-data", "paseo-bot") : resolveDataRoot();
  return join(root, "openviking.json");
}

/** Optional read-only shared memory root (never written automatically by IM bots). */
export function sharedMemoryRoot(): string {
  return process.env.PASEO_IM_SHARED_MEMORY_ROOT || join(homedir(), ".agents", "memory");
}
