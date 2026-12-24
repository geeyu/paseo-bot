import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { isUriInsideNamespaces } from "../server/memory-openviking.ts";
import { buildPaseoAdminTools, fetchPaseoOverview, runPaseoPluginControl } from "../server/paseo-admin.ts";
import { buildBotAgentTools } from "../server/tools.ts";
import type { Connection } from "../shared/config.ts";
import { emptyBotConfig } from "../shared/config.ts";

describe("Static business knowledge corpus isolation", () => {
  it("enforces strict namespace containment and rejects personal memories or traversal", () => {
    const roots = ["viking://resources/knowledge/team-docs"];
    assert.equal(isUriInsideNamespaces("viking://resources/knowledge/team-docs/datasource-and-sop.md", roots), true);
    assert.equal(isUriInsideNamespaces("viking://resources/knowledge/team-docs", roots), true);
    assert.equal(isUriInsideNamespaces("viking://~/memories/preferences/owner.md", roots), false);
    assert.equal(isUriInsideNamespaces("viking://resources/knowledge/team-docs-other/x.md", roots), false);
    assert.equal(isUriInsideNamespaces("viking://resources/knowledge/team-docs/../secret.md", roots), false);
  });

  it("exposes im_knowledge_search and im_knowledge_read only when knowledge namespaces are mounted", () => {
    const botCfg = emptyBotConfig();
    botCfg.memory.backend = "openviking";
    botCfg.toolPolicy.profile = "ops_triage_readonly";
    botCfg.knowledge.enabled = true;
    botCfg.knowledge.namespaces = ["viking://resources/knowledge/team-docs/"];

    const bot: Connection = {
      id: "00000000-0000-4000-8000-000000000030",
      name: "线上排查助手",
      channel: "yach",
      appKey: "demo",
      baseUrl: "https://example.invalid",
      channelAppId: "yach20001",
      typingExpression: "[认真工作]",
      enabled: true,
      target: null,
      policy: { groupAdmission: "everyone", directMessages: "operators", groupUsers: "everyone", operators: [], invocation: "mentions" },
      bindings: {},
      bot: botCfg,
      revision: 1,
    };

    const tools = buildBotAgentTools({
      bot,
      spacePath: "/tmp/ops",
      defaultChatId: null,
      a2aTrace: [],
      scheduler: { list: () => [] } as never,
      a2a: {} as never,
      onMemoryChanged: () => {},
    });
    const names = tools.map((t) => t.name);
    assert.ok(names.includes("im_knowledge_search"));
    assert.ok(names.includes("im_knowledge_read"));
    assert.equal(names.includes("im_paseo_overview"), false, "ops_triage_readonly must never get paseoAdmin tools");
  });
});

describe("Paseo project & plugin management tools", () => {
  it("fetches overview and runs plugin controls using official paseo CLI args without shell interpolation", async () => {
    const calls: string[][] = [];
    const runner = async (args: readonly string[]) => {
      calls.push([...args]);
      if (args[0] === "project" && args[1] === "ls") {
        return { stdout: JSON.stringify([{ projectId: "prj_1", name: "app-server", path: "/repo/app-server" }]), stderr: "" };
      }
      if (args[0] === "plugin" && args[1] === "ls") {
        return { stdout: JSON.stringify([{ id: "paseo-bot", name: "机器人", enabled: true, status: "running" }]), stderr: "" };
      }
      if (args[0] === "ls") {
        return { stdout: JSON.stringify([{ id: "ag_1", shortId: "ag_1", name: "Build plugin", status: "running" }]), stderr: "" };
      }
      return { stdout: "reloaded paseo-bot", stderr: "" };
    };

    const overview = await fetchPaseoOverview(runner);
    assert.equal(overview.projects.length, 1);
    assert.equal(overview.plugins.length, 1);
    assert.equal(overview.agents.length, 1);

    const ctrl = await runPaseoPluginControl({ action: "reload", pluginId: "paseo-bot" }, runner);
    assert.equal(ctrl.ok, true);
    assert.ok(calls.some((c) => c.join(" ") === "plugin reload paseo-bot"));

    const tools = buildPaseoAdminTools({
      dlp: { enabled: true, redactSecrets: true, redactHostPaths: false, redactPii: true },
      runner,
    });
    assert.deepEqual(
      tools.map((t) => t.name),
      ["im_paseo_overview", "im_paseo_project", "im_paseo_workspace", "im_paseo_plugin", "im_paseo_agent"],
    );
  });

  it("injects im_paseo_* tools only for personal_admin bots", () => {
    const botCfg = emptyBotConfig();
    botCfg.toolPolicy.profile = "personal_admin";
    const bot: Connection = {
      id: "00000000-0000-4000-8000-000000000031",
      name: "个人助手",
      channel: "yach",
      appKey: "demo",
      baseUrl: "https://example.invalid",
      channelAppId: "yach20001",
      typingExpression: "[认真工作]",
      enabled: true,
      target: null,
      policy: { groupAdmission: "approval", directMessages: "everyone", groupUsers: "operators", operators: ["owner"], invocation: "mentions" },
      bindings: {},
      bot: botCfg,
      revision: 1,
    };

    const tools = buildBotAgentTools({
      bot,
      spacePath: "/tmp/assistant-demo",
      defaultChatId: null,
      a2aTrace: [],
      scheduler: { list: () => [] } as never,
      a2a: {} as never,
      onMemoryChanged: () => {},
    });
    const names = tools.map((t) => t.name);
    assert.ok(names.includes("im_paseo_overview"));
    assert.ok(names.includes("im_paseo_plugin"));
    assert.ok(names.includes("im_paseo_agent"));
  });
});
