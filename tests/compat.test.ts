import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  compareSemver,
  evaluateRuntimeCompatibility,
  MIN_NODE_VERSION,
  MIN_PASEO_VERSION,
  parseSemver,
  PLUGIN_VERSION,
  satisfiesMinVersion,
} from "../server/compat.ts";

const root = dirname(dirname(fileURLToPath(import.meta.url)));

describe("Runtime version compatibility & manifest parity", () => {
  it("keeps PLUGIN_VERSION, MIN_NODE_VERSION, and MIN_PASEO_VERSION in sync with package.json & paseo-plugin.json", () => {
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
      version: string;
      engines?: { node?: string };
    };
    const manifest = JSON.parse(readFileSync(join(root, "paseo-plugin.json"), "utf8")) as {
      requirements?: { paseo?: string };
    };
    assert.equal(PLUGIN_VERSION, pkg.version);
    assert.equal(`>=${MIN_NODE_VERSION}`, pkg.engines?.node);
    assert.equal(`>=${MIN_PASEO_VERSION}`, manifest.requirements?.paseo);
  });

  it("parses and compares SemVer versions accurately", () => {
    assert.deepEqual(parseSemver("v24.10.1"), [24, 10, 1]);
    assert.deepEqual(parseSemver(">=0.22.0"), [0, 22, 0]);
    assert.deepEqual(parseSemver("0.22.4-beta.1"), [0, 22, 4]);
    assert.equal(parseSemver("invalid"), null);

    assert.equal(compareSemver([0, 22, 0], [0, 22, 0]), 0);
    assert.equal(compareSemver([0, 21, 9], [0, 22, 0]), -1);
    assert.equal(compareSemver([0, 22, 4], [0, 22, 0]), 1);
    assert.equal(compareSemver([1, 0, 0], [0, 99, 99]), 1);

    assert.equal(satisfiesMinVersion("v22.18.0", ">=22.18.0"), true);
    assert.equal(satisfiesMinVersion("v22.17.9", ">=22.18.0"), false);
    assert.equal(satisfiesMinVersion("0.22.4", ">=0.22.0"), true);
    assert.equal(satisfiesMinVersion("0.21.6", ">=0.22.0"), false);
    assert.equal(satisfiesMinVersion(null, ">=0.22.0"), null);
  });

  it("reports actionable warnings when Node or Paseo is below minimum requirements", () => {
    const okReport = evaluateRuntimeCompatibility({
      nodeVersion: "v24.10.0",
      paseoVersion: "0.22.4",
    });
    assert.equal(okReport.ok, true);
    assert.equal(okReport.nodeOk, true);
    assert.equal(okReport.paseoOk, true);
    assert.deepEqual(okReport.warnings, []);

    const badPaseo = evaluateRuntimeCompatibility({
      nodeVersion: "v24.10.0",
      paseoVersion: "0.21.5",
    });
    assert.equal(badPaseo.ok, false);
    assert.equal(badPaseo.nodeOk, true);
    assert.equal(badPaseo.paseoOk, false);
    assert.ok(badPaseo.warnings.some((w) => w.includes("0.21.5") && w.includes(">=0.22.0")));

    const badNode = evaluateRuntimeCompatibility({
      nodeVersion: "v20.11.0",
      paseoVersion: "0.22.4",
    });
    assert.equal(badNode.ok, false);
    assert.equal(badNode.nodeOk, false);
    assert.ok(badNode.warnings.some((w) => w.includes("v20.11.0") && w.includes(">=22.18.0")));

    const unknownPaseo = evaluateRuntimeCompatibility({
      nodeVersion: "v24.10.0",
      paseoVersion: null,
    });
    assert.equal(unknownPaseo.ok, true);
    assert.equal(unknownPaseo.paseoOk, null);
    assert.equal(unknownPaseo.warnings.length, 1);
  });

  it("runs scripts/doctor.mjs --json and outputs structured version diagnostics", () => {
    const stdout = execFileSync(process.execPath, [join(root, "scripts/doctor.mjs"), "--json"], {
      encoding: "utf8",
      timeout: 15_000,
    });
    const parsed = JSON.parse(stdout) as {
      plugin: { id: string; version: string; requirements: { node: string; paseo: string } };
      checks: Array<{ id: string; status: string }>;
    };
    assert.equal(parsed.plugin.id, "paseo-bot");
    assert.equal(parsed.plugin.version, PLUGIN_VERSION);
    assert.equal(parsed.plugin.requirements.paseo, `>=${MIN_PASEO_VERSION}`);
    assert.ok(parsed.checks.some((c) => c.id === "node-version"));
    assert.ok(parsed.checks.some((c) => c.id === "paseo-version"));
    assert.ok(parsed.checks.some((c) => c.id === "bot-console"));
  });
});
