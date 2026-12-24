/**
 * Runtime Version & Environment Compatibility Checks.
 *
 * Verifies Node.js (`>=22.18.0`) and host Paseo (`>=0.22.0`) versions at startup
 * and exposes structured diagnostics to RPC callers, Bot Console `/healthz`,
 * and Paseo Settings UI so incompatible hosts surface clear, actionable errors
 * instead of obscure missing-API crashes.
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { RuntimeCompat } from "../shared/contracts.ts";
import { installAnchors, resolveHostClient } from "./daemon.ts";

const execFileAsync = promisify(execFile);

export const PLUGIN_VERSION = "0.2.0";
export const MIN_NODE_VERSION = "22.18.0";
export const MIN_PASEO_VERSION = "0.22.0";

export type RuntimeCompatibilityReport = RuntimeCompat;

/** Parse a SemVer string (ignoring leading `v`, `>=`, or prerelease suffixes) into `[major, minor, patch]`. */
export function parseSemver(raw: string | null | undefined): [number, number, number] | null {
  if (!raw) return null;
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(raw.trim());
  if (!match) return null;
  const major = Number.parseInt(match[1]!, 10);
  const minor = Number.parseInt(match[2]!, 10);
  const patch = Number.parseInt(match[3]!, 10);
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) {
    return null;
  }
  return [major, minor, patch];
}

/** Compare two `[major, minor, patch]` tuples: returns -1, 0, or 1. */
export function compareSemver(a: readonly [number, number, number], b: readonly [number, number, number]): -1 | 0 | 1 {
  for (let i = 0; i < 3; i += 1) {
    if (a[i]! < b[i]!) return -1;
    if (a[i]! > b[i]!) return 1;
  }
  return 0;
}

/** Return true if `current >= minVersion`, false if lower, or null if either cannot be parsed. */
export function satisfiesMinVersion(
  current: string | null | undefined,
  minVersion: string,
): boolean | null {
  const cur = parseSemver(current);
  const req = parseSemver(minVersion);
  if (!cur || !req) return null;
  return compareSemver(cur, req) >= 0;
}

/** Evaluate Node.js and Paseo host compatibility and produce actionable warnings. */
export function evaluateRuntimeCompatibility(input: {
  pluginVersion?: string;
  nodeVersion: string;
  paseoVersion: string | null;
  requiredNode?: string;
  requiredPaseo?: string;
}): RuntimeCompatibilityReport {
  const pluginVersion = input.pluginVersion ?? PLUGIN_VERSION;
  const requiredNode = input.requiredNode ?? `>=${MIN_NODE_VERSION}`;
  const requiredPaseo = input.requiredPaseo ?? `>=${MIN_PASEO_VERSION}`;

  const nodeParsedOk = satisfiesMinVersion(input.nodeVersion, requiredNode) ?? false;
  const paseoParsedOk = satisfiesMinVersion(input.paseoVersion, requiredPaseo);
  const warnings: string[] = [];

  if (!nodeParsedOk) {
    warnings.push(
      `当前 Node.js 版本为 ${input.nodeVersion}，低于最低要求 ${requiredNode}。请升级至 Node.js 22.18+ 或 24 LTS 后重启 Paseo。`,
    );
  }
  if (paseoParsedOk === false) {
    warnings.push(
      `当前 Paseo 版本为 ${input.paseoVersion}，低于最低要求 ${requiredPaseo}（缺少 addSidebarHeaderItem / defineAgentTool 等插件 API）。请先升级 Paseo 后重载插件。`,
    );
  } else if (paseoParsedOk === null) {
    warnings.push(
      `未能识别当前 Paseo 宿主版本（最低要求 ${requiredPaseo}）；如遇侧栏或工具异常，请运行 paseo --version 核对版本。`,
    );
  }

  return {
    ok: nodeParsedOk && paseoParsedOk !== false,
    pluginVersion,
    nodeVersion: input.nodeVersion,
    requiredNode,
    nodeOk: nodeParsedOk,
    paseoVersion: input.paseoVersion,
    requiredPaseo,
    paseoOk: paseoParsedOk,
    warnings,
  };
}

/** Detect the running Paseo host version (first via host `@getpaseo/client`, then via `paseo --version`). */
export async function detectInstalledPaseoVersion(): Promise<string | null> {
  try {
    const resolved = await resolveHostClient(await installAnchors());
    if (resolved.version && parseSemver(resolved.version)) {
      return resolved.version;
    }
  } catch {
    // Fall through to CLI check
  }
  try {
    const { stdout } = await execFileAsync("paseo", ["--version"], { timeout: 5_000 });
    const parsed = parseSemver(stdout);
    if (parsed) return parsed.join(".");
  } catch {
    // CLI may not be on PATH inside restricted sandboxes
  }
  return null;
}

/** Detect current Node & Paseo versions and evaluate full runtime compatibility. */
export async function detectRuntimeCompatibility(): Promise<RuntimeCompatibilityReport> {
  const paseoVersion = await detectInstalledPaseoVersion();
  return evaluateRuntimeCompatibility({
    pluginVersion: PLUGIN_VERSION,
    nodeVersion: process.version,
    paseoVersion,
  });
}
