import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadPackage } from "../server/channels/runtime-loader.ts";

/** Creates a fake installed plugin directory exposing one CommonJS fixture package. */
async function fakePlugin(name: string): Promise<{ home: string; directory: string }> {
  const home = await mkdtemp(join(tmpdir(), "paseo-im-runtime-"));
  const directory = join(home, "plugins", "paseo-bot", "install-id", "checkout");
  const packageDirectory = join(directory, "node_modules", name);
  await mkdir(packageDirectory, { recursive: true });
  await writeFile(join(directory, "package.json"), JSON.stringify({ name: "paseo-bot", private: true }));
  await writeFile(
    join(packageDirectory, "package.json"),
    JSON.stringify({ name, version: "1.0.0", main: "index.js" }),
  );
  await writeFile(join(packageDirectory, "index.js"), "module.exports = { fixture: true };");
  return { home, directory };
}

async function withPaseoHome<T>(home: string, run: () => Promise<T>): Promise<T> {
  const previous = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  try {
    return await run();
  } finally {
    if (previous === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = previous;
    await rm(home, { recursive: true, force: true });
  }
}

test("运行时装载：从 config.json 记录的插件目录解析依赖", async () => {
  const { home, directory } = await fakePlugin("paseo-im-fixture-config");
  await writeFile(
    join(home, "config.json"),
    JSON.stringify({ plugins: { "paseo-bot": { path: directory } } }),
  );
  await withPaseoHome(home, async () => {
    const loaded = await loadPackage<{ default?: { fixture?: boolean } }>("paseo-im-fixture-config");
    assert.equal(loaded.default?.fixture, true);
  });
});

test("运行时装载：config.json 缺失时回退到托管安装目录", async () => {
  const { home } = await fakePlugin("paseo-im-fixture-scan");
  await withPaseoHome(home, async () => {
    const loaded = await loadPackage<{ default?: { fixture?: boolean } }>("paseo-im-fixture-scan");
    assert.equal(loaded.default?.fixture, true);
  });
});

test("运行时装载：支持纯 ESM exports（仅声明 import 条件）的 scoped 包", async () => {
  const home = await mkdtemp(join(tmpdir(), "paseo-im-runtime-esm-"));
  const directory = join(home, "plugins", "paseo-bot", "install-id", "checkout");
  const pkgDir = join(directory, "node_modules", "@fixture-scope", "esm-only");
  await mkdir(join(pkgDir, "dist"), { recursive: true });
  await writeFile(join(directory, "package.json"), JSON.stringify({ name: "paseo-bot", private: true }));
  await writeFile(
    join(pkgDir, "package.json"),
    JSON.stringify({
      name: "@fixture-scope/esm-only",
      version: "1.0.0",
      type: "module",
      exports: { ".": { import: "./dist/index.js" } },
    }),
  );
  await writeFile(join(pkgDir, "dist", "index.js"), "export const esmLoaded = true;");
  await withPaseoHome(home, async () => {
    const loaded = await loadPackage<{ esmLoaded?: boolean }>("@fixture-scope/esm-only");
    assert.equal(loaded.esmLoaded, true);
  });
});

test("运行时装载：可真实装载官方飞书与 QQ SDK（CJS + 纯 ESM）", async () => {
  const lark = await loadPackage<{ createLarkChannel?: unknown }>("@larksuite/channel");
  const qq = await loadPackage<{ QQBot?: unknown }>("@tencent-connect/qqbot-nodejs");
  assert.equal(typeof lark.createLarkChannel, "function");
  assert.equal(typeof qq.QQBot, "function");
});

test("运行时装载：依赖不存在时报出尝试过的目录", async () => {
  const { home } = await fakePlugin("paseo-im-fixture-unused");
  await withPaseoHome(home, async () => {
    await assert.rejects(loadPackage("paseo-im-fixture-missing"), /Cannot resolve paseo-im-fixture-missing/);
  });
});
