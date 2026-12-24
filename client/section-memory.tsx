/**
 * Section 3: 人设与记忆配置（纯配置版）
 *
 * 边界分工：
 * - 本页只关注角色定位、SOUL.md 正文与记忆策略配置（开关、共享接入、夜间整理周期、引擎与注入预算）；
 * - 私域记忆浏览/检索/增删、共享知识库文档阅读与立即整理统一在 Bot Console 中操作。
 */
import type { PluginClientContext } from "@getpaseo/plugin/client";
import {
  SettingsCard,
  SettingsInput,
  SettingsRow,
  SettingsSection,
  SettingsSelect,
  SettingsSwitch,
  TextInput,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useQueryClient } from "@tanstack/react-query";
import cronstrue from "cronstrue/i18n";
import { useEffect, useMemo, useState } from "react";
import { Text, View, type LayoutChangeEvent } from "react-native";
import { resolveBotConfig, type MemoryBackend } from "../shared/config.ts";
import {
  memoryTestRpc,
  spaceFilesSaveRpc,
  type ConnectionView,
  type SpaceFilesSnapshot,
} from "../shared/contracts.ts";
import type { BotPatchUpdater } from "./bot-config-helpers.ts";
import { localizedError } from "./error-text.ts";
import { useImI18n } from "./i18n.ts";
import {
  ChipRow,
  CompactButton,
  DisclosureTrigger,
  fieldInputStyle,
  ROLE_TEMPLATES,
  StatusPill,
  type Theme,
} from "./primitives.tsx";

const TIMEZONE_OPTIONS = [
  { value: "Asia/Shanghai", label: "Asia/Shanghai（北京时间 UTC+8）" },
  { value: "Asia/Tokyo", label: "Asia/Tokyo（东京时间 UTC+9）" },
  { value: "UTC", label: "UTC（协调世界时）" },
  { value: "America/Los_Angeles", label: "America/Los_Angeles（太平洋时间）" },
  { value: "America/New_York", label: "America/New_York（美东时间）" },
  { value: "Europe/London", label: "Europe/London（伦敦时间）" },
] as const;

function stripFrontmatterFallback(raw: string): string {
  const trimmed = raw.trimStart();
  if (!trimmed.startsWith("---")) return raw.trim();
  const end = trimmed.indexOf("\n---", 3);
  if (end < 0) return raw.trim();
  return trimmed.slice(end + 4).trim();
}

function previewConsolidationCron(expr: string): string {
  const trimmed = expr.trim();
  if (!trimmed) return "留空表示关闭自动夜间记忆整理";
  try {
    return `周期预览：${cronstrue.toString(trimmed, { locale: "zh_CN", use24HourTimeFormat: true })}`;
  } catch {
    return "Cron 格式预览失败，请填写标准 5 段表达式（例如 0 23 * * *）";
  }
}

export function SectionMemory({
  theme,
  client,
  view,
  spaceData,
  compact,
  onPatch,
  onRefresh,
  onOpenGlobalSettings,
  onOpenConsole,
  onLayout,
}: {
  theme: Theme;
  client: Pick<PluginClientContext, "rpc">;
  view: ConnectionView;
  spaceData: SpaceFilesSnapshot | undefined;
  compact: boolean;
  onPatch: (patch: BotPatchUpdater, targetBotId?: string) => Promise<void>;
  onRefresh: () => void;
  onOpenGlobalSettings: () => void;
  onOpenConsole?: () => void;
  onLayout: (e: LayoutChangeEvent) => void;
}) {
  const { t } = useImI18n();
  const toast = useToast();
  const queryClient = useQueryClient();
  const { colors } = theme;
  const config = view.config;
  const botCfg = useMemo(() => resolveBotConfig(config.bot), [config.bot]);

  // Persona (collapsed pure-body SOUL.md editor)
  const [showSoulEditor, setShowSoulEditor] = useState(false);
  const [savedSoulBody, setSavedSoulBody] = useState("");
  const [soulBodyDraft, setSoulBodyDraft] = useState("");
  const [savingSoul, setSavingSoul] = useState(false);

  // Consolidation schedule policy
  const [cronDraft, setCronDraft] = useState(botCfg.memory.consolidationCron);
  const [savingCron, setSavingCron] = useState(false);

  // Collapsed advanced engine / namespace / budget overrides
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [nsDraft, setNsDraft] = useState(botCfg.memory.openVikingNamespace);
  const [ovUrlDraft, setOvUrlDraft] = useState(botCfg.memory.openVikingUrl);
  const [ovKeyDraft, setOvKeyDraft] = useState("");
  const [autoLoadDaysDraft, setAutoLoadDaysDraft] = useState(String(botCfg.memory.autoLoadDays));
  const [maxInjectCharsDraft, setMaxInjectCharsDraft] = useState(String(botCfg.memory.maxInjectChars));
  const [savingBudget, setSavingBudget] = useState(false);
  const [testingOv, setTestingOv] = useState(false);
  const [ovProbe, setOvProbe] = useState<{ ok: boolean; detail: string } | null>(null);

  useEffect(() => {
    setShowSoulEditor(false);
    setShowAdvanced(false);
    setSavedSoulBody("");
    setSoulBodyDraft("");
    setOvKeyDraft("");
    setOvProbe(null);
  }, [config.id]);

  useEffect(() => {
    setCronDraft(botCfg.memory.consolidationCron);
    setNsDraft(botCfg.memory.openVikingNamespace);
    setOvUrlDraft(botCfg.memory.openVikingUrl);
    setAutoLoadDaysDraft(String(botCfg.memory.autoLoadDays));
    setMaxInjectCharsDraft(String(botCfg.memory.maxInjectChars));
  }, [
    config.id,
    botCfg.memory.consolidationCron,
    botCfg.memory.openVikingNamespace,
    botCfg.memory.openVikingUrl,
    botCfg.memory.autoLoadDays,
    botCfg.memory.maxInjectChars,
  ]);

  useEffect(() => {
    if (!spaceData) return;
    const body = spaceData.soulBody ?? stripFrontmatterFallback(spaceData.files.soul);
    setSavedSoulBody((prevSaved) => {
      setSoulBodyDraft((prevDraft) => (prevDraft === prevSaved ? body : prevDraft));
      return body;
    });
  }, [spaceData]);

  const soulDirty = soulBodyDraft !== savedSoulBody;
  const cronDirty = cronDraft.trim() !== botCfg.memory.consolidationCron.trim();
  const budgetDirty =
    autoLoadDaysDraft.trim() !== String(botCfg.memory.autoLoadDays) ||
    maxInjectCharsDraft.trim() !== String(botCfg.memory.maxInjectChars);
  const ovOverrideDirty =
    nsDraft.trim() !== botCfg.memory.openVikingNamespace.trim() ||
    ovUrlDraft.trim() !== botCfg.memory.openVikingUrl.trim() ||
    ovKeyDraft.trim().length > 0;

  const soulLineCount = useMemo(
    () =>
      soulBodyDraft
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean).length,
    [soulBodyDraft],
  );

  const isOpenViking = botCfg.memory.backend === "openviking";
  const timezoneOptions = useMemo(() => {
    const currentTz = botCfg.memory.timezone || "Asia/Shanghai";
    const exists = TIMEZONE_OPTIONS.some((opt) => opt.value === currentTz);
    return exists
      ? [...TIMEZONE_OPTIONS]
      : [{ value: currentTz, label: currentTz }, ...TIMEZONE_OPTIONS];
  }, [botCfg.memory.timezone]);

  const headerTone: "ok" | "warn" | "neutral" = !botCfg.memory.enabled
    ? "neutral"
    : isOpenViking
      ? "ok"
      : "warn";
  const headerLabel = !botCfg.memory.enabled
    ? "记忆已关闭"
    : isOpenViking
      ? "OpenViking 引擎"
      : "本地降级 Orama";

  const handleSaveConsolidationCron = async () => {
    setSavingCron(true);
    try {
      const nextCron = cronDraft.trim();
      await onPatch((cur) => {
        const curBot = resolveBotConfig(cur.bot);
        return {
          bot: {
            ...curBot,
            memory: { ...curBot.memory, consolidationCron: nextCron },
          },
        };
      }, config.id);
    } finally {
      setSavingCron(false);
    }
  };

  const handleSaveBudget = async () => {
    const days = Number(autoLoadDaysDraft.trim());
    const chars = Number(maxInjectCharsDraft.trim());
    if (!Number.isInteger(days) || days < 0 || days > 14) {
      toast.error("近期日志自动载入天数需为 0–14 的整数");
      return;
    }
    if (!Number.isInteger(chars) || chars < 500 || chars > 20_000) {
      toast.error("上下文注入字符上限需为 500–20000 的整数");
      return;
    }
    setSavingBudget(true);
    try {
      await onPatch((cur) => {
        const curBot = resolveBotConfig(cur.bot);
        return {
          bot: {
            ...curBot,
            memory: {
              ...curBot.memory,
              autoLoadDays: days,
              maxInjectChars: chars,
            },
          },
        };
      }, config.id);
    } finally {
      setSavingBudget(false);
    }
  };

  const handleSaveAdvancedOverride = async () => {
    setTestingOv(true);
    setOvProbe(null);
    try {
      const url = ovUrlDraft.trim() || botCfg.memory.openVikingUrl || "http://127.0.0.1:1933";
      const nextNs = nsDraft.trim();
      await onPatch((cur) => {
        const curBot = resolveBotConfig(cur.bot);
        return {
          bot: {
            ...curBot,
            memory: {
              ...curBot.memory,
              backend: "openviking",
              openVikingUrl: url,
              openVikingNamespace: nextNs,
            },
          },
        };
      }, config.id);
      const res = await client.rpc(memoryTestRpc, {
        id: config.id,
        url,
        apiKey: ovKeyDraft.trim() || undefined,
        saveKey: Boolean(ovKeyDraft.trim()),
      });
      setOvKeyDraft("");
      setOvProbe({ ok: res.ok, detail: res.detail });
      toast.show(res.detail, { variant: res.ok ? "success" : "error" });
      onRefresh();
    } catch (cause) {
      const msg = localizedError(t, cause);
      setOvProbe({ ok: false, detail: msg });
      toast.error(msg);
    } finally {
      setTestingOv(false);
    }
  };

  const applyRoleTemplate = (id: (typeof ROLE_TEMPLATES)[number]["id"]) => {
    const tpl = ROLE_TEMPLATES.find((r) => r.id === id);
    if (!tpl) return;
    void onPatch((cur) => {
      const curBot = resolveBotConfig(cur.bot);
      return {
        bot: {
          ...curBot,
          identity: {
            ...curBot.identity,
            role: tpl.role,
            description: tpl.description,
            skills: [...tpl.skills],
          },
        },
      };
    }, config.id);
  };

  const currentTemplateId =
    ROLE_TEMPLATES.find((tpl) => tpl.role === botCfg.identity.role)?.id ?? "general";

  return (
    <View onLayout={onLayout}>
      <SettingsSection
        title="3. 人设与记忆"
        trailing={<StatusPill theme={theme} label={headerLabel} tone={headerTone} dot />}
      >
        <SettingsCard>
          {/* A. Persona template & collapsed pure-body SOUL.md */}
          {compact ? (
            <View style={{ padding: 16, gap: 10 }}>
              <View style={{ gap: 2 }}>
                <Text style={{ color: colors.foreground, fontSize: 14, fontWeight: "500" }}>角色定位模板</Text>
                <Text style={{ color: colors.foregroundMuted, fontSize: 12, lineHeight: 18 }}>
                  一键套用常用角色，自动同步至 SOUL.md 与同伴协作名片
                </Text>
              </View>
              <ChipRow
                theme={theme}
                options={ROLE_TEMPLATES.map((tpl) => ({ value: tpl.id, label: tpl.label }))}
                value={currentTemplateId}
                compact={compact}
                onChange={applyRoleTemplate}
              />
            </View>
          ) : (
            <SettingsRow label="角色定位模板" hint="一键套用常用角色，自动同步至 SOUL.md 与同伴协作名片">
              <ChipRow
                theme={theme}
                options={ROLE_TEMPLATES.map((tpl) => ({ value: tpl.id, label: tpl.label }))}
                value={currentTemplateId}
                compact={compact}
                onChange={applyRoleTemplate}
              />
            </SettingsRow>
          )}

          <View style={{ borderTopWidth: 1, borderTopColor: colors.border }}>
            <DisclosureTrigger
              theme={theme}
              open={showSoulEditor}
              label={`编辑人设与行为准则（SOUL.md，当前 ${soulLineCount} 行${soulDirty ? " · 未保存" : ""}）`}
              onToggle={() => setShowSoulEditor((prev) => !prev)}
            />
            {showSoulEditor ? (
              <View style={{ paddingHorizontal: 16, paddingBottom: 16, gap: 10 }}>
                <Text style={{ color: colors.foregroundMuted, fontSize: 12, lineHeight: 18 }}>
                  仅编辑行为准则正文；名称、角色、职责与技能列表由上方模板自动写入头部元数据。
                </Text>
                <TextInput
                  value={soulBodyDraft}
                  onChangeText={setSoulBodyDraft}
                  multiline
                  placeholder="# 灵魂与行为准则..."
                  placeholderTextColor={colors.foregroundMuted}
                  style={fieldInputStyle(theme, compact, { multiline: true, minHeight: 120 })}
                />
                <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                  <Text style={{ color: soulDirty ? colors.statusWarning : colors.foregroundMuted, fontSize: 12 }}>
                    {soulDirty ? "有未保存更改，请点击右侧保存" : "已与 Space 文件同步"}
                  </Text>
                  <View style={{ flexDirection: "row", gap: 8 }}>
                    <CompactButton
                      theme={theme}
                      label="收起"
                      variant="quiet"
                      compact={compact}
                      onPress={() => setShowSoulEditor(false)}
                    />
                    <CompactButton
                      theme={theme}
                      label="保存人设正文"
                      variant={soulDirty ? "primary" : "secondary"}
                      disabled={!soulDirty}
                      loading={savingSoul}
                      compact={compact}
                      onPress={async () => {
                        setSavingSoul(true);
                        try {
                          await client.rpc(spaceFilesSaveRpc, {
                            id: config.id,
                            file: "SOUL.md",
                            content: soulBodyDraft,
                            bodyOnly: true,
                          });
                          setSavedSoulBody(soulBodyDraft);
                          toast.show("已保存人设行为准则", { variant: "success" });
                          await queryClient.invalidateQueries({ queryKey: ["bot-space-files", config.id] });
                        } catch (e) {
                          toast.error(localizedError(t, e));
                        } finally {
                          setSavingSoul(false);
                        }
                      }}
                    />
                  </View>
                </View>
              </View>
            ) : null}
          </View>

          {/* B. Core Memory Policy Switches */}
          <SettingsSwitch
            label="启用长期记忆"
            hint="新会话启动时按预算注入记忆上下文，并向模型开放记忆读写与检索能力"
            value={botCfg.memory.enabled}
            onValueChange={(enabled) =>
              void onPatch((cur) => {
                const curBot = resolveBotConfig(cur.bot);
                return { bot: { ...curBot, memory: { ...curBot.memory, enabled } } };
              }, config.id)
            }
          />

          <SettingsSwitch
            label="接入全局共享知识库"
            hint="只读召回 OpenViking 全局共享分类（偏好、实体、经验、里程碑），绝不自动改写"
            value={botCfg.memory.inheritShared}
            disabled={!botCfg.memory.enabled}
            onValueChange={(inheritShared) =>
              void onPatch((cur) => {
                const curBot = resolveBotConfig(cur.bot);
                return { bot: { ...curBot, memory: { ...curBot.memory, inheritShared } } };
              }, config.id)
            }
          />

          {/* C. Nightly consolidation cron & timezone policy */}
          {botCfg.memory.enabled ? (
            <>
              <View
                style={{
                  padding: 16,
                  borderTopWidth: 1,
                  borderTopColor: colors.border,
                  gap: 8,
                }}
              >
                <View style={{ gap: 2 }}>
                  <Text style={{ color: colors.foreground, fontSize: 14, fontWeight: "500" }}>
                    夜间自动记忆整理周期（Cron）
                  </Text>
                  <Text style={{ color: colors.foregroundMuted, fontSize: 12, lineHeight: 18 }}>
                    {previewConsolidationCron(cronDraft)}
                  </Text>
                </View>
                <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                  <TextInput
                    value={cronDraft}
                    onChangeText={setCronDraft}
                    placeholder="0 23 * * *（留空则关闭自动整理）"
                    placeholderTextColor={colors.foregroundMuted}
                    style={[fieldInputStyle(theme, compact), { flex: 1, minWidth: 0 }]}
                  />
                  <CompactButton
                    theme={theme}
                    label="保存周期"
                    variant={cronDirty ? "primary" : "secondary"}
                    disabled={!cronDirty}
                    loading={savingCron}
                    compact={compact}
                    onPress={() => void handleSaveConsolidationCron()}
                  />
                </View>
              </View>

              <SettingsSelect
                label="默认时区"
                hint="用于记忆日志归档日期与默认调度时区"
                value={botCfg.memory.timezone || "Asia/Shanghai"}
                options={timezoneOptions}
                onValueChange={(timezone) =>
                  void onPatch((cur) => {
                    const curBot = resolveBotConfig(cur.bot);
                    return { bot: { ...curBot, memory: { ...curBot.memory, timezone } } };
                  }, config.id)
                }
              />
            </>
          ) : null}

          {/* D. Collapsed Low-Frequency Advanced Section */}
          <View style={{ borderTopWidth: 1, borderTopColor: colors.border }}>
            <DisclosureTrigger
              theme={theme}
              open={showAdvanced}
              label="高级：存储引擎、命名空间与注入预算"
              onToggle={() => setShowAdvanced((prev) => !prev)}
            />
            {showAdvanced ? (
              <View style={{ paddingBottom: 8 }}>
                <SettingsRow
                  label="全局 OpenViking 服务"
                  hint={`当前地址：${botCfg.memory.openVikingUrl}（默认继承全局配置）`}
                >
                  <CompactButton
                    theme={theme}
                    label="前往全局设置"
                    icon="Settings"
                    compact={compact}
                    onPress={onOpenGlobalSettings}
                  />
                </SettingsRow>

                <SettingsSelect
                  label="检索引擎模式"
                  hint="默认保持 OpenViking 统一引擎；仅在断网或服务维护时临时切本地 Orama 降级"
                  value={botCfg.memory.backend}
                  options={[
                    { value: "openviking", label: "OpenViking（推荐 · 统一引擎）" },
                    { value: "local", label: "本地 Markdown + Orama（离线降级）" },
                  ]}
                  onValueChange={(backend) =>
                    void onPatch((cur) => {
                      const curBot = resolveBotConfig(cur.bot);
                      return {
                        bot: {
                          ...curBot,
                          memory: { ...curBot.memory, backend: backend as MemoryBackend },
                        },
                      };
                    }, config.id)
                  }
                />

                {isOpenViking ? (
                  <>
                    <SettingsInput
                      key={`ov-ns-${config.id}-${botCfg.memory.openVikingNamespace}`}
                      label="自定义私域命名空间"
                      hint={`留空使用默认：viking://~/memories/paseo-bots/${config.id}`}
                      initialValue={botCfg.memory.openVikingNamespace}
                      placeholder={`viking://~/memories/paseo-bots/${config.id}`}
                      onChangeText={setNsDraft}
                    />
                    <SettingsInput
                      key={`ov-url-${config.id}-${botCfg.memory.openVikingUrl}`}
                      label="单机器人覆盖地址（可选）"
                      hint="绝大多数情况沿用全局地址即可"
                      initialValue={botCfg.memory.openVikingUrl}
                      placeholder="http://127.0.0.1:1933"
                      onChangeText={setOvUrlDraft}
                    />
                    <SettingsInput
                      key={`ov-key-${config.id}`}
                      label="单机器人独立 API Key（可选）"
                      hint="留空自动继承全局 OpenViking 密钥"
                      initialValue=""
                      placeholder="已继承全局密钥（留空沿用）"
                      secureTextEntry
                      onChangeText={setOvKeyDraft}
                    />
                    <SettingsRow label="保存引擎覆写并探测" hint="保存当前机器人独立参数并检测连通性">
                      <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                        {ovProbe ? (
                          <StatusPill theme={theme} label={ovProbe.detail} tone={ovProbe.ok ? "ok" : "danger"} dot />
                        ) : null}
                        <CompactButton
                          theme={theme}
                          label={ovOverrideDirty ? "保存并检测" : "检测连通"}
                          icon="Plug"
                          variant={ovOverrideDirty ? "primary" : "secondary"}
                          loading={testingOv}
                          compact={compact}
                          onPress={() => void handleSaveAdvancedOverride()}
                        />
                      </View>
                    </SettingsRow>
                  </>
                ) : null}

                <SettingsInput
                  key={`mem-days-${config.id}-${botCfg.memory.autoLoadDays}`}
                  label="近期日志自动载入天数"
                  hint="新会话自动载入最近 N 天日记（0–14 天，0 表示仅载入长期记忆）"
                  initialValue={String(botCfg.memory.autoLoadDays)}
                  placeholder="2"
                  onChangeText={setAutoLoadDaysDraft}
                />
                <SettingsInput
                  key={`mem-chars-${config.id}-${botCfg.memory.maxInjectChars}`}
                  label="上下文注入字符上限"
                  hint="人设与记忆注入系统提示词的最大字符预算（500–20000）"
                  initialValue={String(botCfg.memory.maxInjectChars)}
                  placeholder="4000"
                  onChangeText={setMaxInjectCharsDraft}
                />
                <SettingsRow label="保存预算参数" hint="修改上方载入天数或字符上限后点击保存">
                  <CompactButton
                    theme={theme}
                    label="保存预算"
                    variant={budgetDirty ? "primary" : "secondary"}
                    disabled={!budgetDirty}
                    loading={savingBudget}
                    compact={compact}
                    onPress={() => void handleSaveBudget()}
                  />
                </SettingsRow>
              </View>
            ) : null}
          </View>

          {/* E. Explicit Console Ownership Entry */}
          <SettingsRow
            label="记忆浏览、检索与手工维护"
            hint="私域记忆条目增删、语义检索、共享知识库阅读与立即整理均在内置 Bot Console 网页中操作"
          >
            <CompactButton
              theme={theme}
              label="打开记忆管理"
              icon="ExternalLink"
              compact={compact}
              onPress={() => onOpenConsole?.()}
            />
          </SettingsRow>
        </SettingsCard>
      </SettingsSection>
    </View>
  );
}
