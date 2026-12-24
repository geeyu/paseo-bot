import assert from "node:assert/strict";
import { test } from "node:test";
import { extractAgentProfiles, mapProjectChoices, mapProviderChoices, mapWorkspaceChoices } from "../server/choices.ts";

test("过滤 unavailable 与无模型 provider", () => {
  const providers = mapProviderChoices([
    { provider: "omp", label: "Oh My Pi", status: "ready", enabled: true, models: [{ id: "opencode-zen/big-pickle", label: "Big Pickle" }] },
    { provider: "muse", label: "Muse Code", status: "unavailable", enabled: false, models: [] },
    { provider: "empty", label: "空模型", status: "ready", models: [] },
    { provider: "no-models-key", label: "无 models 键", status: "ready" },
  ]);
  assert.equal(providers.length, 1);
  assert.equal(providers[0]?.id, "omp");
  assert.deepEqual(providers[0]?.models.map((m) => m.id), ["opencode-zen/big-pickle"]);
});

test("模型元素缺 id 时丢弃该模型", () => {
  const providers = mapProviderChoices([
    { provider: "x", models: [{ id: "m1" }, { label: "无 id" }, { model: "m2" }] },
  ]);
  assert.deepEqual(providers[0]?.models.map((m) => m.id), ["m1", "m2"]);
});

test("modes 落到模型级，provider.modes 作兜底；thinkingOptions 映射 thinking", () => {
  const providers = mapProviderChoices([
    {
      provider: "omp",
      modes: [{ id: "full", label: "Full Access" }],
      models: [
        { id: "m-a", thinkingOptions: [{ id: "auto", label: "Auto" }] },
        { id: "m-b", modes: [{ id: "write", label: "Write" }] },
      ],
    },
  ]);
  const [provider] = providers;
  assert.deepEqual(provider?.models[0]?.modes, [{ id: "full", label: "Full Access" }]); // record.modes 缺省回退 provider.modes
  assert.deepEqual(provider?.models[0]?.thinking, [{ id: "auto", label: "Auto" }]);
  assert.deepEqual(provider?.models[1]?.modes, [{ id: "write", label: "Write" }]);
});

test("label 缺省回退 id/provider", () => {
  const providers = mapProviderChoices([
    { provider: "p1", models: [{ id: "m1" }] },
    { provider: "p2", label: "P2 标签", models: [{ id: "m2", label: "M2 标签" }] },
  ]);
  assert.equal(providers[0]?.label, "p1");
  assert.equal(providers[0]?.models[0]?.label, "m1");
  assert.equal(providers[1]?.label, "P2 标签");
  assert.equal(providers[1]?.models[0]?.label, "M2 标签");
});

test("extractAgentProfiles 读取 daemon.agentProfiles 与顶层回退", () => {
  const fromDaemon = extractAgentProfiles({
    daemon: {
      agentProfiles: [
        { id: "implementation", name: "主力实现", provider: "omp", model: "acme/deepseek-v4.1-flash", modeId: "full", thinkingOptionId: "max", notes: "主力" },
        { id: "broken-no-provider", name: "无效" },
      ],
    },
  });
  assert.equal(fromDaemon.length, 1);
  assert.equal(fromDaemon[0]?.id, "implementation");
  assert.equal(fromDaemon[0]?.name, "主力实现");
  assert.equal(fromDaemon[0]?.model, "acme/deepseek-v4.1-flash");

  const fromTop = extractAgentProfiles({
    agentProfiles: [{ id: "review", provider: "antigravity", model: "gemini-4-neon" }],
  });
  assert.equal(fromTop.length, 1);
  assert.equal(fromTop[0]?.name, "review");
});

test("mapProjectChoices 与 mapWorkspaceChoices 过滤无效/归档项并保留项目上下文", () => {
  const projects = mapProjectChoices([
    { projectId: "prj_1", projectDisplayName: "owner-memory", projectRootPath: "/Users/me/bots/owner-memory", projectKind: "non_git" },
    { projectId: "prj_1", projectDisplayName: "dup", projectRootPath: "/dup" },
    { projectId: "prj_2", projectDisplayName: "missing-path" },
  ]);
  assert.deepEqual(projects, [
    { id: "prj_1", name: "owner-memory", path: "/Users/me/bots/owner-memory", kind: "non_git" },
  ]);

  const workspaces = mapWorkspaceChoices([
    { id: "wks_1", name: "任务A", projectId: "prj_1", projectDisplayName: "app-server", branch: "feat/a", workspaceDirectory: "/tmp/a" },
    { id: "wks_2", name: "已归档", archivingAt: "2026-01-01T00:00:00Z" },
  ]);
  assert.equal(workspaces.length, 1);
  assert.equal(workspaces[0]?.projectName, "app-server");
  assert.equal(workspaces[0]?.branch, "feat/a");

  const existingOnly = mapProjectChoices(
    [
      { projectId: "prj_ghost", projectDisplayName: "ghost", projectRootPath: "/missing/dir", projectKind: "non_git" },
      { projectId: "prj_real", projectDisplayName: "chats", projectRootPath: "/real/chats", projectKind: "non_git" },
    ],
    { filterExisting: true, existsFn: (p) => p === "/real/chats" },
  );
  assert.deepEqual(existingOnly.map((p) => p.id), ["prj_real"]);
});
