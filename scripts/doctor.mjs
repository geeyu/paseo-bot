#!/usr/bin/env node
/**
 * Environment & Installation Doctor for `paseo-bot`.
 *
 * Designed for both humans and AI Agents to verify prerequisites BEFORE install
 * and validate runtime health AFTER install. Never reads or prints any secrets.
 *
 * Usage:
 *   node scripts/doctor.mjs            # Human-readable check (exits 0 if prerequisites pass)
 *   node scripts/doctor.mjs --json     # Structured JSON output for AI Agents
 *   node scripts/doctor.mjs --strict   # Also requires plugin running + Bot Console healthy
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const asJson = process.argv.includes("--json");
const strict = process.argv.includes("--strict");

const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const manifest = JSON.parse(readFileSync(join(root, "paseo-plugin.json"), "utf8"));
const requiredNode = pkg.engines?.node ?? ">=22.18.0";
const requiredPaseo = manifest.requirements?.paseo ?? ">=0.22.0";
const pluginId = manifest.id ?? "paseo-bot";
const paseoHome = process.env.PASEO_HOME?.trim() || join(homedir(), ".paseo");

function parseSemver(raw) {
  const m = /(\d+)\.(\d+)\.(\d+)/.exec(String(raw ?? "").trim());
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

function satisfiesMin(current, required) {
  const a = parseSemver(current);
  const b = parseSemver(required);
  if (!a || !b) return null;
  for (let i = 0; i < 3; i += 1) {
    if (a[i] < b[i]) return false;
    if (a[i] > b[i]) return true;
  }
  return true;
}

function runCmd(cmd, args) {
  try {
    const stdout = execFileSync(cmd, args, { encoding: "utf8", timeout: 8_000, stdio: ["ignore", "pipe", "pipe"] });
    return { ok: true, stdout: stdout.trim(), stderr: "" };
  } catch (err) {
    return {
      ok: false,
      stdout: String(err?.stdout ?? "").trim(),
      stderr: String(err?.stderr ?? err?.message ?? "").trim(),
    };
  }
}

const checks = [];
const addCheck = (id, status, summary, fix = null) => {
  checks.push({ id, status, summary, ...(fix ? { fix } : {}) });
};

// 1. Node.js version
const nodeOk = satisfiesMin(process.version, requiredNode) === true;
addCheck(
  "node-version",
  nodeOk ? "pass" : "fail",
  `Node.js ${process.version} (requires ${requiredNode})`,
  nodeOk ? null : `Upgrade Node.js to ${requiredNode} (e.g. Node 22.18+ or Node 24 LTS).`,
);

// 2. Paseo CLI & version
const paseoVerRes = runCmd("paseo", ["--version"]);
const paseoVerParsed = paseoVerRes.ok ? parseSemver(paseoVerRes.stdout) : null;
const paseoVersion = paseoVerParsed ? paseoVerParsed.join(".") : null;
const paseoOk = paseoVersion ? satisfiesMin(paseoVersion, requiredPaseo) === true : false;
if (!paseoVerRes.ok) {
  addCheck(
    "paseo-version",
    "fail",
    `Paseo CLI not found on PATH (requires ${requiredPaseo})`,
    "Install Paseo first (https://paseo.sh) and ensure `paseo` is on PATH.",
  );
} else if (!paseoOk) {
  addCheck(
    "paseo-version",
    "fail",
    `Paseo ${paseoVersion ?? paseoVerRes.stdout} is below minimum ${requiredPaseo}`,
    `Upgrade Paseo to ${requiredPaseo} before installing ${pluginId}.`,
  );
} else {
  addCheck("paseo-version", "pass", `Paseo ${paseoVersion} (requires ${requiredPaseo})`);
}

// 3. Paseo daemon running
const pidFile = join(paseoHome, "paseo.pid");
const displayHome = process.env.PASEO_HOME?.trim() ? "$PASEO_HOME" : "~/.paseo";
const daemonRunning = existsSync(pidFile);
addCheck(
  "paseo-daemon",
  daemonRunning ? "pass" : "warn",
  daemonRunning ? `Paseo daemon PID file detected (${displayHome})` : `Paseo daemon does not appear to be running (${displayHome})`,
  daemonRunning ? null : "Start Paseo daemon: `paseo daemon start`",
);

// 4. Local dependencies readiness (for directory installs)
const hasNodeModules = existsSync(join(root, "node_modules"));
addCheck(
  "dependencies",
  hasNodeModules ? "pass" : "warn",
  hasNodeModules ? "Local node_modules/ present" : "Local node_modules/ not installed yet",
  hasNodeModules ? null : "If installing from a local checkout, run `npm ci --omit=dev --ignore-scripts` first.",
);

// 5. Plugin registration & live status
let pluginStatus = "not_installed";
if (paseoVerRes.ok) {
  const lsRes = runCmd("paseo", ["plugin", "ls", "--json"]);
  if (lsRes.ok && lsRes.stdout) {
    try {
      const list = JSON.parse(lsRes.stdout);
      const entry = Array.isArray(list) ? list.find((item) => item?.id === pluginId) : null;
      if (!entry) {
        addCheck(
          "plugin-installed",
          strict ? "fail" : "warn",
          `Plugin "${pluginId}" is not installed in Paseo yet`,
          `Install with: paseo plugin add https://github.com/geeyu/paseo-bot (or local path after npm ci --omit=dev --ignore-scripts)`,
        );
      } else {
        pluginStatus = entry.status ?? "unknown";
        const healthy = entry.enabled === true && entry.status === "running";
        addCheck(
          "plugin-installed",
          healthy ? "pass" : "fail",
          `Plugin "${pluginId}" status=${entry.status ?? "unknown"} enabled=${Boolean(entry.enabled)}${entry.error ? ` error=${entry.error}` : ""}`,
          healthy ? null : `Check logs: paseo plugin logs ${pluginId} && paseo plugin reload ${pluginId}`,
        );
      }
    } catch {
      addCheck("plugin-installed", "warn", "Could not parse `paseo plugin ls --json` output");
    }
  } else {
    addCheck(
      "plugin-installed",
      strict ? "fail" : "warn",
      "Could not query `paseo plugin ls --json` (daemon may be stopped)",
      "Start Paseo daemon and run `paseo plugin ls`.",
    );
  }
}

// 6. Built-in Bot Console health probe
const consolePort = Number(process.env.PASEO_BOT_CONSOLE_PORT || process.env.BOT_CONSOLE_PORT || 18794);
const consoleHost = process.env.PASEO_BOT_CONSOLE_HOST || process.env.BOT_CONSOLE_HOST || "127.0.0.1";
const consoleUrl = `http://${consoleHost}:${consolePort}/healthz`;
let consoleHealthy = false;
let consoleInfo = null;
try {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 2_500);
  const res = await fetch(consoleUrl, { signal: ctrl.signal });
  clearTimeout(timer);
  if (res.ok) {
    consoleInfo = await res.json();
    consoleHealthy = Boolean(consoleInfo?.ok);
  }
} catch {
  // Not running or customized port
}
addCheck(
  "bot-console",
  consoleHealthy ? "pass" : strict ? "fail" : "warn",
  consoleHealthy
    ? `Built-in Bot Console healthy at http://${consoleHost}:${consolePort}/ (v${consoleInfo?.version ?? pkg.version})`
    : `Built-in Bot Console not reachable at ${consoleUrl}`,
  consoleHealthy ? null : `Ensure ${pluginId} is running in Paseo, then check \`paseo plugin logs ${pluginId}\`.`,
);

// 7. Optional extensions presence (existence check only — never reads contents)
const dataDir = join(paseoHome, "plugin-data", pluginId);
const hasCallback = existsSync(join(dataDir, "callback.json"));
const hasOpenViking = existsSync(join(dataDir, "openviking.json"));
addCheck(
  "optional-extensions",
  "pass",
  `Optional configs: callback.json=${hasCallback ? "present" : "not configured (local-only)"}, openviking.json=${hasOpenViking ? "present" : "not configured (local Orama memory)"}`,
);

const prereqsOk = nodeOk && paseoOk;
const strictOk = checks.every((c) => c.status !== "fail");
const report = {
  ok: strict ? strictOk : prereqsOk,
  strict,
  plugin: {
    id: pluginId,
    version: pkg.version,
    requirements: {
      node: requiredNode,
      paseo: requiredPaseo,
    },
  },
  runtime: {
    node: process.version,
    paseo: paseoVersion,
    pluginStatus,
    consoleUrl: `http://${consoleHost}:${consolePort}/`,
    consoleHealthy,
  },
  checks,
};

if (asJson) {
  console.log(JSON.stringify(report, null, 2));
} else {
  console.log(`paseo-bot v${pkg.version} doctor (requires Node ${requiredNode}, Paseo ${requiredPaseo})\n`);
  for (const c of checks) {
    const icon = c.status === "pass" ? "✔" : c.status === "warn" ? "⚠" : "✖";
    console.log(`  ${icon} [${c.id}] ${c.summary}`);
    if (c.fix) console.log(`      → ${c.fix}`);
  }
  console.log(`\nResult: ${report.ok ? "PASS" : "FAIL"}`);
}

process.exit(report.ok ? 0 : 1);
