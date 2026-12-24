/**
 * Section 2: Space 与模型
 * Inline searchable Space & Model comboboxes, manual local Space path support,
 * Git project workspaceMode selector, and collapsible fine-tuning.
 */
import {
  ProviderIcon,
  SettingsCard,
  SettingsRow,
  SettingsSection,
  SettingsSelect,
  TextInput,
} from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo, useState } from "react";
import { Text, View, type LayoutChangeEvent } from "react-native";
import { resolveBotConfig, type BotConfig, type Target } from "../shared/config.ts";
import type { Choices, ConnectionView } from "../shared/contracts.ts";
import {
  resolveSystemPromptOnBrainSelect,
  type BotPatchUpdater,
} from "./bot-config-helpers.ts";
import {
  buildBrainOptions,
  buildSpaceOptions,
  CompactButton,
  DisclosureTrigger,
  fieldInputStyle,
  InlineCombobox,
  selectedBrainOptionValue,
  selectedSpaceOptionValue,
  type Theme,
} from "./primitives.tsx";

export function SectionSpaceModel({
  theme,
  view,
  choices,
  compact,
  onPatch,
  onLayout,
}: {
  theme: Theme;
  view: ConnectionView;
  choices: Choices | null;
  compact: boolean;
  onPatch: (patch: BotPatchUpdater, targetBotId?: string) => Promise<void>;
  onLayout: (e: LayoutChangeEvent) => void;
}) {
  const { colors } = theme;
  const config = view.config;
  const botCfg = useMemo(() => resolveBotConfig(config.bot), [config.bot]);

  const currentProfile = config.target && config.target.kind !== "agent" ? config.target.profile : null;
  const savedSysPrompt = currentProfile?.systemPrompt ?? "";
  const isManualSpaceTarget = config.target?.kind === "space";
  const currentManualPath =
    config.target?.kind === "space" ? config.target.path : view.spacePath || botCfg.spacePath || "";

  const [showCustomSpace, setShowCustomSpace] = useState(isManualSpaceTarget);
  const [customPathDraft, setCustomPathDraft] = useState(currentManualPath);
  const [savingPath, setSavingPath] = useState(false);

  const [showAdvancedModel, setShowAdvancedModel] = useState(false);
  const [sysPromptDraft, setSysPromptDraft] = useState(savedSysPrompt);
  const [savingPrompt, setSavingPrompt] = useState(false);

  const targetKind = config.target?.kind ?? null;
  const targetSpacePath = config.target?.kind === "space" ? config.target.path : null;

  useEffect(() => {
    setShowCustomSpace(targetKind === "space");
    setCustomPathDraft(targetSpacePath ?? (view.spacePath || botCfg.spacePath || ""));
  }, [config.id, targetKind, targetSpacePath, view.spacePath, botCfg.spacePath]);

  useEffect(() => {
    setSysPromptDraft(savedSysPrompt);
  }, [config.id, savedSysPrompt]);

  const spaceOptions = useMemo(() => buildSpaceOptions(choices), [choices]);
  const brainOptions = useMemo(() => buildBrainOptions(choices), [choices]);
  const selectedSpaceVal = useMemo(() => selectedSpaceOptionValue(config.target, choices), [config.target, choices]);
  const selectedBrainVal = useMemo(() => selectedBrainOptionValue(config.target), [config.target]);

  const boundProject = useMemo(() => {
    if (config.target?.kind !== "project" || !choices) return null;
    const projectId = config.target.projectId;
    return choices.projects.find((p) => p.id === projectId) ?? null;
  }, [config.target, choices]);

  const providerObj = useMemo(() => {
    if (!currentProfile || !choices) return null;
    const provId = currentProfile.provider.split("/")[0];
    return choices.providers.find((p) => p.id === provId) ?? null;
  }, [currentProfile, choices]);

  const modelObj = useMemo(() => {
    if (!currentProfile || !providerObj) return null;
    const modelId = currentProfile.provider.slice(providerObj.id.length + 1);
    return providerObj.models.find((m) => m.id === modelId) ?? null;
  }, [currentProfile, providerObj]);

  const fallbackProfile = () =>
    currentProfile ?? {
      provider: choices?.providers[0]?.models[0]
        ? `${choices.providers[0].id}/${choices.providers[0].models[0].id}`
        : "oh-my-pi/default",
      systemPrompt: "",
    };

  const pathDirty =
    customPathDraft.trim().length > 0 &&
    (config.target?.kind !== "space" || customPathDraft.trim() !== config.target.path);
  const promptDirty = sysPromptDraft !== savedSysPrompt;

  return (
    <View onLayout={onLayout}>
      <SettingsSection
        title="2. Space 与模型"
        trailing={<Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>绑定工作区、目录与大脑模型</Text>}
      >
        <SettingsCard>
          <SettingsRow
            label="关联 Space"
            hint={
              isManualSpaceTarget && config.target?.kind === "space"
                ? `当前已绑定本地目录：${config.target.path}`
                : "选择 Paseo 工作区或项目，自动绑定人设与记忆库"
            }
          >
            <InlineCombobox
              theme={theme}
              options={spaceOptions}
              value={selectedSpaceVal}
              placeholder={currentManualPath || "选择 Paseo 工作区或项目…"}
              searchPlaceholder="搜索工作区或项目名称…"
              compact={compact}
              onSelect={(opt) => {
                void onPatch((cur) => {
                  const curProfile =
                    cur.target && cur.target.kind !== "agent" ? cur.target.profile : fallbackProfile();
                  const nextTarget: Target =
                    opt.kind === "workspace"
                      ? { kind: "workspace", workspaceId: opt.id, profile: curProfile }
                      : { kind: "project", projectId: opt.id, workspaceMode: "directory", profile: curProfile };
                  const curBot = resolveBotConfig(cur.bot);
                  const nextBot: BotConfig = { ...curBot, spacePath: opt.directory || curBot.spacePath };
                  return { target: nextTarget, bot: nextBot };
                }, config.id);
                setShowCustomSpace(false);
              }}
            />
          </SettingsRow>

          {config.target?.kind === "project" && boundProject?.kind === "git" ? (
            <SettingsSelect
              label="Git 工作区模式"
              hint="选择在项目主目录直接运行，或使用隔离 Git Worktree"
              value={config.target.workspaceMode}
              options={[
                { value: "directory", label: "直接使用项目目录" },
                { value: "worktree", label: "隔离 Git Worktree" },
              ]}
              onValueChange={(workspaceMode) => {
                void onPatch((cur) => {
                  if (cur.target?.kind !== "project") return {};
                  return {
                    target: {
                      ...cur.target,
                      workspaceMode: workspaceMode as "directory" | "worktree",
                    },
                  };
                }, config.id);
              }}
            />
          ) : null}

          <View style={{ borderTopWidth: 1, borderTopColor: colors.border }}>
            <DisclosureTrigger
              theme={theme}
              open={showCustomSpace}
              label={
                isManualSpaceTarget
                  ? `已指定本地目录（${currentManualPath}）`
                  : "手动指定本地目录作为专属 Space（可选）"
              }
              onToggle={() => setShowCustomSpace((prev) => !prev)}
            />
            {showCustomSpace ? (
              <View style={{ paddingHorizontal: 16, paddingBottom: 14, gap: 8 }}>
                <Text style={{ color: colors.foregroundMuted, fontSize: 12, lineHeight: 18 }}>
                  直接绑定宿主机本地绝对路径，若目录不存在会自动初始化人设与记忆脚手架。
                </Text>
                <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                  <TextInput
                    value={customPathDraft}
                    onChangeText={setCustomPathDraft}
                    placeholder="/Users/.../my-bot-space"
                    placeholderTextColor={colors.foregroundMuted}
                    style={[fieldInputStyle(theme, compact), { flex: 1, minWidth: 0 }]}
                  />
                  <CompactButton
                    theme={theme}
                    label="保存路径"
                    variant={pathDirty ? "primary" : "secondary"}
                    disabled={!pathDirty}
                    loading={savingPath}
                    compact={compact}
                    onPress={async () => {
                      const trimmed = customPathDraft.trim();
                      if (!trimmed) return;
                      setSavingPath(true);
                      try {
                        await onPatch((cur) => {
                          const curProfile =
                            cur.target && cur.target.kind !== "agent" ? cur.target.profile : fallbackProfile();
                          const curBot = resolveBotConfig(cur.bot);
                          return {
                            target: { kind: "space", path: trimmed, profile: curProfile },
                            bot: { ...curBot, spacePath: trimmed },
                          };
                        }, config.id);
                      } finally {
                        setSavingPath(false);
                      }
                    }}
                  />
                </View>
              </View>
            ) : null}
          </View>

          <SettingsRow label="模型 / 大脑" hint="优先复用 Paseo 已配置的大脑预设">
            <InlineCombobox
              theme={theme}
              options={brainOptions}
              value={selectedBrainVal}
              placeholder={currentProfile?.provider || "选择大脑预设或模型…"}
              searchPlaceholder="搜索预设或模型…"
              compact={compact}
              renderLeading={(opt) => <ProviderIcon provider={opt.providerId} size={15} />}
              onSelect={(opt) => {
                void onPatch((cur) => {
                  const curProfile = cur.target && cur.target.kind !== "agent" ? cur.target.profile : null;
                  const nextProfile = {
                    ...(opt.agentProfileId ? { agentProfileId: opt.agentProfileId } : {}),
                    provider: opt.providerSpec,
                    ...(opt.modeId ? { modeId: opt.modeId } : {}),
                    ...(opt.thinkingOptionId ? { thinkingOptionId: opt.thinkingOptionId } : {}),
                    systemPrompt: resolveSystemPromptOnBrainSelect(opt.systemPrompt, curProfile?.systemPrompt),
                  };
                  const fallbackPath = view.spacePath || botCfg.spacePath || spaceOptions[0]?.directory || "";
                  if (!(cur.target && cur.target.kind !== "agent") && !fallbackPath) {
                    setShowCustomSpace(true);
                    return {};
                  }
                  const nextTarget: Target =
                    cur.target && cur.target.kind !== "agent"
                      ? { ...cur.target, profile: nextProfile }
                      : { kind: "space", path: fallbackPath, profile: nextProfile };
                  return { target: nextTarget };
                }, config.id);
              }}
            />
          </SettingsRow>

          <View style={{ borderTopWidth: 1, borderTopColor: colors.border }}>
            <DisclosureTrigger
              theme={theme}
              open={showAdvancedModel}
              label={`微调权限模式、思考等级与附加提示词${promptDirty ? " · 未保存" : ""}`}
              onToggle={() => setShowAdvancedModel((prev) => !prev)}
            />
            {showAdvancedModel && config.target && config.target.kind !== "agent" ? (
              <View style={{ paddingHorizontal: 16, paddingBottom: 16, gap: 12 }}>
                {modelObj && modelObj.modes.length > 0 ? (
                  <SettingsSelect
                    label="权限模式"
                    value={currentProfile?.modeId ?? ""}
                    options={[
                      { value: "", label: "跟随默认" },
                      ...modelObj.modes.map((m) => ({ value: m.id, label: m.label })),
                    ]}
                    onValueChange={(modeId) => {
                      void onPatch((cur) => {
                        if (!cur.target || cur.target.kind === "agent") return {};
                        return {
                          target: {
                            ...cur.target,
                            profile: { ...cur.target.profile, modeId: modeId || undefined },
                          },
                        };
                      }, config.id);
                    }}
                  />
                ) : null}
                {modelObj && modelObj.thinking.length > 0 ? (
                  <SettingsSelect
                    label="思考等级"
                    value={currentProfile?.thinkingOptionId ?? ""}
                    options={[
                      { value: "", label: "跟随默认" },
                      ...modelObj.thinking.map((th) => ({ value: th.id, label: th.label })),
                    ]}
                    onValueChange={(thinkingOptionId) => {
                      void onPatch((cur) => {
                        if (!cur.target || cur.target.kind === "agent") return {};
                        return {
                          target: {
                            ...cur.target,
                            profile: { ...cur.target.profile, thinkingOptionId: thinkingOptionId || undefined },
                          },
                        };
                      }, config.id);
                    }}
                  />
                ) : null}
                <View style={{ gap: 6 }}>
                  <Text style={{ color: colors.foreground, fontSize: 13, fontWeight: "500" }}>附加系统提示词</Text>
                  <TextInput
                    value={sysPromptDraft}
                    onChangeText={setSysPromptDraft}
                    multiline
                    placeholder="可选；附加在 Space 人设与长期记忆之前"
                    placeholderTextColor={colors.foregroundMuted}
                    style={fieldInputStyle(theme, compact, { multiline: true, minHeight: 72 })}
                  />
                  <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                    <Text style={{ color: promptDirty ? colors.statusWarning : colors.foregroundMuted, fontSize: 12 }}>
                      {promptDirty ? "提示词有未保存更改" : "已保存"}
                    </Text>
                    <CompactButton
                      theme={theme}
                      label="保存提示词"
                      variant={promptDirty ? "primary" : "secondary"}
                      disabled={!promptDirty}
                      loading={savingPrompt}
                      compact={compact}
                      onPress={async () => {
                        setSavingPrompt(true);
                        try {
                          await onPatch((cur) => {
                            if (!cur.target || cur.target.kind === "agent") return {};
                            return {
                              target: {
                                ...cur.target,
                                profile: { ...cur.target.profile, systemPrompt: sysPromptDraft },
                              },
                            };
                          }, config.id);
                        } finally {
                          setSavingPrompt(false);
                        }
                      }}
                    />
                  </View>
                </View>
              </View>
            ) : null}
          </View>
        </SettingsCard>
      </SettingsSection>
    </View>
  );
}
