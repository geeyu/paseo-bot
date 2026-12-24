import assert from "node:assert/strict";
import { test } from "node:test";
import { CHANNEL_LIST } from "../shared/channels.ts";
import { connectionSchema, emptyBotConfig, emptyPolicy, resolveBotConfig, type Connection } from "../shared/config.ts";
import { imSettings } from "../shared/settings.ts";
import {
  BotPatchQueue,
  extractExistingChannelFields,
  resolveSystemPromptOnBrainSelect,
} from "../client/bot-config-helpers.ts";
import { missingRequiredFields, orderChannelsByConnection, summarizeConnections } from "../client/channel-list.ts";
import {
  NUMERIC_FIELDS,
  applySettingsDraft,
  dirtySettingsFields,
  isNumericDraftDirty,
  sameSettingsValues,
  validateSettingsDrafts,
  type NumericKey,
} from "../client/settings-diff.ts";
import {
  clearSettingsFormDraft,
  readSettingsFormDraft,
  writeSettingsFormDraft,
  type SettingsFormDraft,
} from "../client/settings-draft-store.ts";

test("settings draft：仅暴露实际生效项，脏字段判断并保留历史透传字段", () => {
  assert.deepEqual(
    NUMERIC_FIELDS.map((field) => field.key),
    ["imageMaxDownloadMb", "deferTimeoutMinutes"],
  );
  assert.equal(isNumericDraftDirty("30", 30, 30), false);
  assert.equal(isNumericDraftDirty(" 30 ", 30, 30), false);
  assert.equal(isNumericDraftDirty("31", 30, 31), true);
  assert.equal(isNumericDraftDirty("", 30, undefined), true);
  assert.equal(isNumericDraftDirty("abc", 30, undefined), true);

  const base = imSettings.schema.parse({ imageMaxSingleMb: 7, busyMode: "steer" });
  const onlyDownload = applySettingsDraft(base, ["imageMaxDownloadMb"], {
    imageMaxDownloadMb: 42,
    deferTimeoutMinutes: 99,
  });
  assert.equal(onlyDownload.imageMaxDownloadMb, 42);
  assert.equal(onlyDownload.deferTimeoutMinutes, base.deferTimeoutMinutes, "non-dirty field keeps loaded base value");
  assert.equal(onlyDownload.imageMaxSingleMb, 7, "unexposed legacy field preserved from base");
  assert.equal(onlyDownload.busyMode, "steer", "unexposed legacy busyMode preserved from base");

  assert.equal(sameSettingsValues(base, { ...base }), true);
  assert.equal(sameSettingsValues(base, onlyDownload), false);
  assert.equal(sameSettingsValues(base, { ...base, deferTimeoutMinutes: base.deferTimeoutMinutes + 5 }), false);
});

test("settings validation：空值/非数字/非整数/范围与边界", () => {
  const base = imSettings.schema.parse({});
  const makeDrafts = () =>
    Object.fromEntries(NUMERIC_FIELDS.map((field) => [field.key, String(base[field.key])])) as Record<NumericKey, string>;
  const clean = validateSettingsDrafts(makeDrafts());
  assert.equal(clean.hasErrors, false);
  assert.deepEqual(clean.errors, {});
  assert.equal(clean.parsed.imageMaxDownloadMb, base.imageMaxDownloadMb);
  assert.equal(clean.parsed.deferTimeoutMinutes, base.deferTimeoutMinutes);

  const drafts = makeDrafts();
  drafts.imageMaxDownloadMb = "";
  drafts.deferTimeoutMinutes = "10.5";
  const result = validateSettingsDrafts(drafts);
  assert.equal(result.hasErrors, true);
  assert.deepEqual(result.errors.imageMaxDownloadMb, { code: "invalidNumber" });
  assert.deepEqual(result.errors.deferTimeoutMinutes, { code: "notInteger" });

  const bounds = validateSettingsDrafts({ imageMaxDownloadMb: "0", deferTimeoutMinutes: "720" });
  assert.equal(bounds.hasErrors, true);
  assert.deepEqual(bounds.errors.imageMaxDownloadMb, { code: "outOfRange", min: 1, max: 200 });
  assert.equal(bounds.parsed.deferTimeoutMinutes, 720);
});

test("settings schema parity：客户端每项边界均与 shared/settings.ts 一致", () => {
  const base = imSettings.schema.parse({});
  for (const field of NUMERIC_FIELDS) {
    assert.equal(imSettings.schema.safeParse({ ...base, [field.key]: field.min }).success, true, `${field.key} min`);
    assert.equal(imSettings.schema.safeParse({ ...base, [field.key]: field.max }).success, true, `${field.key} max`);
    assert.equal(imSettings.schema.safeParse({ ...base, [field.key]: field.min - 1 }).success, false, `${field.key} below min`);
    assert.equal(imSettings.schema.safeParse({ ...base, [field.key]: field.max + 1 }).success, false, `${field.key} above max`);
    const fractional = field.min + 0.5;
    assert.equal(
      imSettings.schema.safeParse({ ...base, [field.key]: fractional }).success,
      !field.integer,
      `${field.key} integer parity`,
    );
  }
});

test("settings dirty：仅标记编辑字段", () => {
  const base = imSettings.schema.parse({});
  const drafts = Object.fromEntries(NUMERIC_FIELDS.map((field) => [field.key, String(base[field.key])])) as Record<NumericKey, string>;
  const validation = validateSettingsDrafts(drafts);
  assert.deepEqual(dirtySettingsFields(base, drafts, validation.parsed), {
    numeric: [],
    dirty: false,
  });
  drafts.imageMaxDownloadMb = "31";
  drafts.deferTimeoutMinutes = "";
  const changed = validateSettingsDrafts(drafts);
  assert.deepEqual(dirtySettingsFields(base, drafts, changed.parsed), {
    numeric: ["imageMaxDownloadMb", "deferTimeoutMinutes"],
    dirty: true,
  });
});

test("channel-list：连接摘要、已接入优先排序、必填校验", () => {
  const entries = [
    { channel: "feishu", connections: [] },
    { channel: "qq", connections: [{}, {}] },
    { channel: "weixin", connections: [{}] },
  ];
  assert.deepEqual(summarizeConnections(entries), { connections: 3, channels: 2 });
  const ordered = orderChannelsByConnection(CHANNEL_LIST, entries).map((spec) => spec.id);
  assert.equal(ordered.length, CHANNEL_LIST.length);
  assert.deepEqual(ordered.slice(0, 2), ["weixin", "qq"]);
  assert.equal(new Set(ordered).size, CHANNEL_LIST.length);

  const feishu = CHANNEL_LIST.find((spec) => spec.id === "feishu")!;
  assert.deepEqual(missingRequiredFields(feishu, {}).map((field) => field.key), ["appId", "appSecret"]);
  assert.deepEqual(missingRequiredFields(feishu, { appId: "cli_1", appSecret: "   " }).map((field) => field.key), ["appSecret"]);
  assert.deepEqual(missingRequiredFields(feishu, { appId: "cli_1", appSecret: "sec_1" }), []);
});

test("settings draft store：写入/读取/清理并按 host 隔离", () => {
  clearSettingsFormDraft();
  assert.equal(readSettingsFormDraft("host-a"), null);
  const base = imSettings.schema.parse({});
  const draft: SettingsFormDraft = {
    base: { values: base, revision: "rev-1" },
    drafts: { imageMaxDownloadMb: "31", deferTimeoutMinutes: "30" },
    conflict: false,
  };
  writeSettingsFormDraft("host-a", draft);
  assert.deepEqual(readSettingsFormDraft("host-a"), draft);
  assert.equal(readSettingsFormDraft("host-b"), null);
  writeSettingsFormDraft("host-b", {
    ...draft,
    drafts: { imageMaxDownloadMb: "32", deferTimeoutMinutes: "30" },
  });
  assert.equal(readSettingsFormDraft("host-a")?.drafts.imageMaxDownloadMb, "31");
  assert.equal(readSettingsFormDraft("host-b")?.drafts.imageMaxDownloadMb, "32");
  clearSettingsFormDraft("host-a");
  assert.equal(readSettingsFormDraft("host-a"), null);
  assert.equal(readSettingsFormDraft("host-b")?.drafts.imageMaxDownloadMb, "32");
  clearSettingsFormDraft();
  assert.equal(readSettingsFormDraft("host-b"), null);
});

test("BotPatchQueue：并发连点串行化推进 revision 且不互相覆盖字段，失败不毒化队列", async () => {
  const queue = new BotPatchQueue();
  const initial: Connection = connectionSchema.parse({
    id: "11111111-1111-4111-8111-111111111111",
    channel: "internal",
    name: "TestBot",
    enabled: true,
    target: null,
    policy: emptyPolicy(),
    bindings: {},
    bot: emptyBotConfig(),
    revision: 3,
  });
  queue.sync([initial]);

  const seenRevisions: number[] = [];
  let serverState = initial;
  const commit = async (input: { id: string; revision: number; name?: string; bot?: ReturnType<typeof emptyBotConfig> }) => {
    seenRevisions.push(input.revision);
    assert.equal(input.revision, serverState.revision, "commit must always receive latest revision");
    await new Promise((r) => setTimeout(r, 10));
    serverState = {
      ...serverState,
      ...(input.name !== undefined ? { name: input.name } : {}),
      ...(input.bot !== undefined ? { bot: input.bot } : {}),
      revision: serverState.revision + 1,
    };
    return { connection: serverState };
  };

  const p1 = queue.enqueue(
    initial.id,
    initial,
    (cur) => {
      const bot = resolveBotConfig(cur.bot);
      return { bot: { ...bot, dlp: { ...bot.dlp, redactSecrets: false } } };
    },
    commit,
  );
  const p2 = queue.enqueue(
    initial.id,
    initial,
    (cur) => {
      const bot = resolveBotConfig(cur.bot);
      return { bot: { ...bot, dlp: { ...bot.dlp, redactPii: false } } };
    },
    commit,
  );
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.deepEqual(seenRevisions, [3, 4]);
  assert.equal(r1.revision, 4);
  assert.equal(r2.revision, 5);
  assert.equal(resolveBotConfig(r2.bot).dlp.redactSecrets, false, "first toggle preserved");
  assert.equal(resolveBotConfig(r2.bot).dlp.redactPii, false, "second toggle applied");

  // Stale refetch with lower revision must not downgrade local cache.
  queue.sync([{ ...initial, revision: 4 }]);
  assert.equal(queue.peek(initial.id)?.revision, 5);

  // Failed save rejects caller without poisoning subsequent patches.
  await assert.rejects(
    queue.enqueue(initial.id, initial, { name: "Bad" }, async () => {
      throw new Error("boom");
    }),
    /boom/,
  );
  const r3 = await queue.enqueue(initial.id, initial, { name: "Renamed" }, commit);
  assert.equal(r3.name, "Renamed");
  assert.equal(r3.revision, 6);
});

test("resolveSystemPromptOnBrainSelect：空预设提示词保留用户自定义提示词", () => {
  assert.equal(resolveSystemPromptOnBrainSelect("", "用户自定义提示词"), "用户自定义提示词");
  assert.equal(resolveSystemPromptOnBrainSelect("   ", "用户自定义提示词"), "用户自定义提示词");
  assert.equal(resolveSystemPromptOnBrainSelect(undefined, "用户自定义提示词"), "用户自定义提示词");
  assert.equal(resolveSystemPromptOnBrainSelect("预设专用提示词", "用户自定义提示词"), "预设专用提示词");
  assert.equal(resolveSystemPromptOnBrainSelect(undefined, undefined), "");
});

test("extractExistingChannelFields：按通道提取可编辑的非密钥字段", () => {
  const yach = connectionSchema.parse({
    id: "22222222-2222-4222-8222-222222222222",
    channel: "yach",
    name: "YachBot",
    enabled: true,
    target: null,
    policy: emptyPolicy(),
    bindings: {},
    revision: 0,
    appKey: "ak-demo",
    baseUrl: "https://example.invalid",
    channelAppId: "yach99999",
    typingExpression: "[思考中]",
  });
  assert.deepEqual(extractExistingChannelFields(yach), {
    appKey: "ak-demo",
    baseUrl: "https://example.invalid",
    channelAppId: "yach99999",
    typingExpression: "[思考中]",
  });

  const feishu = connectionSchema.parse({
    id: "33333333-3333-4333-8333-333333333333",
    channel: "feishu",
    name: "FeishuBot",
    enabled: true,
    target: null,
    policy: emptyPolicy(),
    bindings: {},
    revision: 0,
    appId: "cli_demo",
    domain: "lark",
  });
  assert.deepEqual(extractExistingChannelFields(feishu), {
    appId: "cli_demo",
    domain: "lark",
  });

  const internal = connectionSchema.parse({
    id: "44444444-4444-4444-8444-444444444444",
    channel: "internal",
    name: "LocalBot",
    enabled: true,
    target: null,
    policy: emptyPolicy(),
    bindings: {},
    revision: 0,
  });
  assert.deepEqual(extractExistingChannelFields(internal), {});
});
