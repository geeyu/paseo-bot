import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

test("微信扫码通道：Manager.connect 与 bindChannel 允许空凭据先建待配对壳子（enabled=false）", async () => {
  const fakeHome = await mkdtemp(join(tmpdir(), "paseo-bot-wx-flow-"));
  const prevHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = fakeHome;
  try {
    // 动态导入确保 paths.ts 读取临时 PASEO_HOME，不触碰真实插件目录
    const { Manager } = await import(`../server/manager.ts?wxtest=${Date.now()}`);
    const manager = new Manager(fakeHome);
    await manager.registry.load();
    await manager.scheduler.load();

    // 1. 直接新建微信机器人（空 fields）不应抛出“缺少微信登录凭据”
    const created = await manager.connect({
      channel: "weixin",
      name: "微信助手测试",
      fields: {},
      target: null,
    });
    assert.ok(created.id);
    const saved = manager.registry.get(created.id);
    assert.ok(saved && saved.channel === "weixin");
    assert.equal(saved.enabled, false, "扫码完成前应处于未启用待配对状态");
    assert.equal(saved.accountId, "");

    // 2. 先建站内机器人再通过 bindChannel 切到微信（空 fields）也应正常进入待配对态
    const internal = await manager.connect({
      channel: "internal",
      name: "站内切微信测试",
      target: null,
    });
    const rebound = await manager.bindChannel({
      id: internal.id,
      channel: "weixin",
      fields: {},
    });
    assert.equal(rebound.connection.channel, "weixin");
    assert.equal(rebound.connection.enabled, false);

    await manager.stop();
  } finally {
    if (prevHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = prevHome;
    await rm(fakeHome, { recursive: true, force: true });
  }
});

test("全局 openviking.json 存在时，新建机器人自动默认启用 OpenViking 并继承全局地址与密钥", async () => {
  const { mkdir, writeFile } = await import("node:fs/promises");
  const fakeHome = await mkdtemp(join(tmpdir(), "paseo-bot-ov-default-"));
  const prevHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = fakeHome;
  try {
    const pluginDataDir = join(fakeHome, "plugin-data", "paseo-bot");
    await mkdir(pluginDataDir, { recursive: true });
    await writeFile(
      join(pluginDataDir, "openviking.json"),
      JSON.stringify({ enabled: true, url: "http://10.0.0.5:1933", apiKey: "shared-ov-test-key" }),
      "utf8",
    );

    const { Manager } = await import(`../server/manager.ts?ovdefault=${Date.now()}`);
    const manager = new Manager(fakeHome);
    await manager.registry.load();
    await manager.scheduler.load();

    const created = await manager.connect({
      channel: "internal",
      name: "自动继承OpenViking测试",
      target: null,
    });
    const saved = manager.registry.get(created.id);
    assert.ok(saved?.bot?.memory);
    assert.equal(saved.bot.memory.backend, "openviking");
    assert.equal(saved.bot.memory.openVikingUrl, "http://10.0.0.5:1933");

    // 切回 local 再切回 openviking（未手填地址）应自动补齐全局 OpenViking 地址
    const downgraded = await manager.save({
      id: created.id,
      revision: saved.revision,
      bot: {
        ...saved.bot,
        memory: { ...saved.bot.memory, backend: "local", openVikingUrl: "http://127.0.0.1:1933" },
      },
    });
    assert.equal(downgraded.connection.bot?.memory.backend, "local");
    const upgraded = await manager.save({
      id: created.id,
      revision: downgraded.connection.revision,
      bot: {
        ...downgraded.connection.bot!,
        memory: { ...downgraded.connection.bot!.memory, backend: "openviking", openVikingUrl: "http://127.0.0.1:1933" },
      },
    });
    assert.equal(upgraded.connection.bot?.memory.backend, "openviking");
    assert.equal(upgraded.connection.bot?.memory.openVikingUrl, "http://10.0.0.5:1933");

    await manager.stop();
  } finally {
    if (prevHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = prevHome;
    await rm(fakeHome, { recursive: true, force: true });
  }
});
