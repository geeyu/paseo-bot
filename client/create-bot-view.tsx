/**
 * Bot Studio 3.1 — Linear Full-Width "New Bot" Subpage (Zero Nested Modals).
 * Shares the exact same max-width 1320px edge-aligned layout as the main settings screen:
 *   - Desktop: 208px sticky left step rail + wide fluid Paseo 0.22 SettingsCard stage
 *   - Mobile / Compact: horizontal step bar + 100% single column
 * Strict flow: 1. 接入通道 -> 2. 关联 Space -> 3. 模型/大脑 -> 4. 名称与角色模板
 */
import type { PluginClientContext } from "@getpaseo/plugin/client";
import {
  Icon,
  ProviderIcon,
  ScrollView,
  SettingsCard,
  SettingsInput,
  SettingsRow,
  SettingsSection,
  TextInput,
  useToast,
  type SettingsInputHandle,
} from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo, useRef, useState } from "react";
import { Image, Pressable, Text, View, type LayoutChangeEvent } from "react-native";
import { CHANNEL_SPECS } from "../shared/channels.ts";
import { emptyBotConfig, emptyPolicy, type Target } from "../shared/config.ts";
import {
  connectRpc,
  pairingPollRpc,
  pairingStartRpc,
  type Choices,
} from "../shared/contracts.ts";
import type { BotChannelId } from "../shared/model.ts";
import { localizedError } from "./error-text.ts";
import { useImI18n } from "./i18n.ts";
import {
  buildBrainOptions,
  buildSpaceOptions,
  ChipRow,
  CompactButton,
  DESKTOP_RAIL_MIN_WIDTH,
  DisclosureTrigger,
  fieldInputStyle,
  InlineCombobox,
  RAIL_WIDTH,
  ROLE_TEMPLATES,
  SHELL_MAX_WIDTH,
  tint,
  type BrainOption,
  type SpaceOption,
  type Theme,
} from "./primitives.tsx";

const CHANNEL_CHOICES: readonly { value: BotChannelId; label: string }[] = [
  { value: "yach", label: "知音楼" },
  { value: "feishu", label: "飞书" },
  { value: "weixin", label: "微信" },
  { value: "qq", label: "QQ" },
  { value: "internal", label: "仅站内使用" },
];

const STEPS = [
  { id: "channel", label: "1. 选择接入通道" },
  { id: "space", label: "2. 选择关联 Space" },
  { id: "brain", label: "3. 选择模型 / 大脑" },
  { id: "identity", label: "4. 名称与角色模板" },
] as const;

export function CreateBotView({
  theme,
  client,
  choices,
  width,
  compact,
  onCancel,
  onCreated,
}: {
  theme: Theme;
  client: Pick<PluginClientContext, "rpc">;
  choices: Choices | null;
  width: number;
  compact: boolean;
  onCancel: () => void;
  onCreated: (botId: string) => void;
}) {
  const { t } = useImI18n();
  const toast = useToast();
  const { colors } = theme;
  const showRail = !compact && width >= DESKTOP_RAIL_MIN_WIDTH;

  const spaceOptions = useMemo(() => buildSpaceOptions(choices), [choices]);
  const brainOptions = useMemo(() => buildBrainOptions(choices), [choices]);

  const [channel, setChannel] = useState<BotChannelId>("yach");
  const [fields, setFields] = useState<Record<string, string>>({});
  const [showAdvancedChannel, setShowAdvancedChannel] = useState(false);

  const [selectedSpace, setSelectedSpace] = useState<SpaceOption | null>(() => spaceOptions[0] ?? null);
  const [customSpacePath, setCustomSpacePath] = useState("");
  const [showCustomPath, setShowCustomPath] = useState(false);

  const [selectedBrain, setSelectedBrain] = useState<BrainOption | null>(() => brainOptions[0] ?? null);
  const [name, setName] = useState(() => spaceOptions[0]?.label ?? "");
  const [nameTouched, setNameTouched] = useState(false);
  const [roleTemplateId, setRoleTemplateId] = useState<(typeof ROLE_TEMPLATES)[number]["id"]>("general");
  const [securityPreset, setSecurityPreset] = useState<"standard" | "ops_triage_readonly" | "personal_admin">("standard");
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [activeStep, setActiveStep] = useState<(typeof STEPS)[number]["id"]>("channel");

  // WeChat inline QR pairing state (after creating bot shell)
  const [pairingBotId, setPairingBotId] = useState<string | null>(null);
  const [pairingAttemptId, setPairingAttemptId] = useState<string | null>(null);
  const [qrDataUrl, setQrDataUrl] = useState<string | null>(null);
  const [pairingNote, setPairingNote] = useState<string | null>(null);

  const scrollRef = useRef<{ scrollTo?: (opts: { y?: number; animated?: boolean }) => void } | null>(null);
  const nameInputRef = useRef<SettingsInputHandle | null>(null);
  const sectionY = useRef<Record<string, number>>({});
  const onCreatedRef = useRef(onCreated);
  onCreatedRef.current = onCreated;

  useEffect(() => {
    if (!selectedSpace && spaceOptions.length > 0) {
      setSelectedSpace(spaceOptions[0]!);
      if (!nameTouched && !name.trim()) {
        setName(spaceOptions[0]!.label);
        nameInputRef.current?.replaceText(spaceOptions[0]!.label);
      }
    }
  }, [spaceOptions, selectedSpace, nameTouched, name]);

  useEffect(() => {
    if (!selectedBrain && brainOptions.length > 0) {
      setSelectedBrain(brainOptions[0]!);
    }
  }, [brainOptions, selectedBrain]);

  useEffect(() => {
    if (!pairingAttemptId || !pairingBotId) return;
    let alive = true;
    let consecutiveErrors = 0;
    const pollOnce = () => {
      void client
        .rpc(pairingPollRpc, { attemptId: pairingAttemptId })
        .then((res) => {
          if (!alive) return;
          consecutiveErrors = 0;
          if (res.qrDataUrl) {
            setQrDataUrl(res.qrDataUrl);
            if (res.status === "pending") {
              setPairingNote(res.detail || "请打开手机微信扫描二维码并确认登录");
            }
          }
          if (res.status === "scanned") setPairingNote("已扫码，请在微信手机端确认登录…");
          else if (res.status === "ok") {
            toast.show("微信扫码配对成功", { variant: "success" });
            setPairingAttemptId(null);
            onCreatedRef.current(pairingBotId);
          } else if (res.status === "expired" || res.status === "failed" || res.status === "none") {
            setPairingNote(res.detail || "二维码已过期或配对失败，请点击重新获取。");
            setPairingAttemptId(null);
          }
        })
        .catch(() => {
          if (!alive) return;
          consecutiveErrors += 1;
          if (consecutiveErrors >= 5) {
            setPairingNote("获取扫码状态连续失败，请检查网络连接后点击重新获取。");
            setPairingAttemptId(null);
          }
        });
    };
    pollOnce();
    const timer = setInterval(pollOnce, 1_500);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [pairingAttemptId, pairingBotId, client, toast]);

  const channelSpec = channel === "internal" ? null : CHANNEL_SPECS[channel];
  const primaryFields = useMemo(
    () => (channelSpec ? channelSpec.fields.filter((f) => f.required) : []),
    [channelSpec],
  );
  const optionalFields = useMemo(
    () => (channelSpec ? channelSpec.fields.filter((f) => !f.required) : []),
    [channelSpec],
  );

  const scrollToStep = (id: (typeof STEPS)[number]["id"]) => {
    setActiveStep(id);
    const y = sectionY.current[id];
    if (typeof y === "number") {
      scrollRef.current?.scrollTo?.({ y: Math.max(0, y - 12), animated: true });
    }
  };

  const recordY = (id: string) => (e: LayoutChangeEvent) => {
    sectionY.current[id] = e.nativeEvent.layout.y;
  };

  const buildTarget = (): Target | null => {
    const providerSpec = selectedBrain?.providerSpec || choices?.providers[0]?.models[0]
      ? selectedBrain?.providerSpec ?? `${choices!.providers[0]!.id}/${choices!.providers[0]!.models[0]!.id}`
      : null;
    if (!providerSpec) return null;
    const profile = {
      ...(selectedBrain?.agentProfileId ? { agentProfileId: selectedBrain.agentProfileId } : {}),
      provider: providerSpec,
      ...(selectedBrain?.modeId ? { modeId: selectedBrain.modeId } : {}),
      ...(selectedBrain?.thinkingOptionId ? { thinkingOptionId: selectedBrain.thinkingOptionId } : {}),
      systemPrompt: selectedBrain?.systemPrompt ?? "",
    };

    if (showCustomPath && customSpacePath.trim()) {
      return { kind: "space", path: customSpacePath.trim(), profile };
    }
    if (selectedSpace?.kind === "workspace") {
      return { kind: "workspace", workspaceId: selectedSpace.id, profile };
    }
    if (selectedSpace?.kind === "project") {
      return { kind: "project", projectId: selectedSpace.id, workspaceMode: "directory", profile };
    }
    return null;
  };

  const handleSubmit = async () => {
    setFormError(null);
    const trimmedName = name.trim();
    if (!trimmedName) {
      setFormError("请填写机器人名称。");
      scrollToStep("identity");
      return;
    }
    if (channelSpec && !channelSpec.pairing) {
      const missing = primaryFields.find((f) => !fields[f.key]?.trim());
      if (missing) {
        setFormError(`请填写必填项：${missing.label}`);
        scrollToStep("channel");
        return;
      }
    }
    const target = buildTarget();
    if (!target) {
      setFormError("请先选择关联的 Space（工作区或项目）与模型。");
      scrollToStep("space");
      return;
    }

    const template = ROLE_TEMPLATES.find((r) => r.id === roleTemplateId) ?? ROLE_TEMPLATES[0];
    const bot = emptyBotConfig();
    bot.identity.role = template.role;
    bot.identity.description = template.description;
    bot.identity.skills = [...template.skills];
    bot.toolPolicy.profile = securityPreset;
    if (securityPreset === "ops_triage_readonly") {
      bot.memory.inheritShared = false;
      bot.collaboration.discoverable = false;
      bot.collaboration.acceptsDelegation = false;
      bot.dlp = { enabled: true, redactSecrets: true, redactHostPaths: true, redactPii: true };
      bot.toolPolicy = {
        ...bot.toolPolicy,
        profile: "ops_triage_readonly",
        allowScheduler: true,
        allowA2a: false,
        allowKnowledge: true,
        allowReportPublish: true,
        allowImageGen: true,
        allowPaseoAdmin: false,
        hitlApproval: true,
      };
    } else if (securityPreset === "personal_admin") {
      bot.unifiedOwnerSession = true;
      bot.dlp = { enabled: true, redactSecrets: true, redactHostPaths: false, redactPii: true };
      bot.toolPolicy = { ...bot.toolPolicy, profile: "personal_admin", allowPaseoAdmin: true };
    }
    if (selectedSpace?.directory && target.kind !== "space") {
      bot.spacePath = selectedSpace.directory;
    }

    setSubmitting(true);
    try {
      if (channel === "weixin" && pairingBotId) {
        setQrDataUrl(null);
        setPairingNote("正在重新获取微信 iLink 登录二维码…");
        const started = await client.rpc(pairingStartRpc, { channel: "weixin", connectionId: pairingBotId, mode: "qr" });
        setPairingAttemptId(started.attemptId);
        return;
      }

      const initialPolicy =
        securityPreset === "personal_admin"
          ? { ...emptyPolicy(), directMessages: "operators" as const }
          : emptyPolicy();

      const res = await client.rpc(connectRpc, {
        channel,
        name: trimmedName,
        fields: channel === "internal" || channel === "weixin" ? {} : fields,
        target,
        policy: initialPolicy,
        bot,
      });

      if (channel === "weixin") {
        setPairingBotId(res.id);
        setQrDataUrl(null);
        setPairingNote("正在获取微信 iLink 登录二维码…");
        const started = await client.rpc(pairingStartRpc, { channel: "weixin", connectionId: res.id, mode: "qr" });
        setPairingAttemptId(started.attemptId);
        toast.show("已创建微信机器人，请扫码完成配对", { variant: "info" });
        return;
      }

      toast.show(`已创建机器人「${trimmedName}」`, { variant: "success" });
      onCreated(res.id);
    } catch (cause) {
      setFormError(localizedError(t, cause));
    } finally {
      setSubmitting(false);
    }
  };

  if (pairingBotId) {
    return (
      <View style={{ flex: 1, minHeight: 0, backgroundColor: colors.surface0 }}>
        <View style={{ backgroundColor: colors.surface1, borderBottomWidth: 1, borderBottomColor: colors.border }}>
          <View
            style={{
              width: "100%",
              maxWidth: SHELL_MAX_WIDTH,
              alignSelf: "center",
              minHeight: 56,
              paddingHorizontal: compact ? 12 : 28,
              paddingVertical: 8,
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 12,
            }}
          >
            <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
              <CompactButton
                theme={theme}
                label="先进入机器人设置"
                icon="ChevronLeft"
                variant="quiet"
                compact={compact}
                onPress={() => onCreated(pairingBotId)}
              />
              <Text style={{ color: colors.foreground, fontSize: 16, fontWeight: "700" }}>
                微信扫码配对 · {name.trim() || "微信机器人"}
              </Text>
            </View>
          </View>
        </View>
        <ScrollView
          style={{ flex: 1 }}
          contentContainerStyle={{
            maxWidth: 560,
            width: "100%",
            alignSelf: "center",
            paddingHorizontal: compact ? 16 : 28,
            paddingVertical: 32,
            gap: 16,
          }}
        >
          <SettingsCard>
            <View style={{ padding: 24, alignItems: "center", gap: 16 }}>
              <Text style={{ color: colors.foreground, fontSize: 16, fontWeight: "600", textAlign: "center" }}>
                请打开手机微信扫描下方二维码
              </Text>
              <View
                style={{
                  width: 244,
                  height: 244,
                  borderRadius: 12,
                  backgroundColor: "#ffffff",
                  padding: 12,
                  alignItems: "center",
                  justifyContent: "center",
                  borderWidth: 1,
                  borderColor: colors.border,
                }}
              >
                {qrDataUrl ? (
                  <Image source={{ uri: qrDataUrl }} style={{ width: 220, height: 220 }} />
                ) : (
                  <Text style={{ color: "#666666", fontSize: 13 }}>正在生成二维码…</Text>
                )}
              </View>
              <Text style={{ color: colors.foregroundMuted, fontSize: 13, textAlign: "center", lineHeight: 20 }}>
                {pairingNote || "扫码后请在微信手机端点击确认登录；完成后将自动进入机器人配置页。"}
              </Text>
              <View style={{ flexDirection: "row", gap: 10, flexWrap: "wrap", justifyContent: "center" }}>
                <CompactButton
                  theme={theme}
                  label="刷新二维码"
                  icon="RefreshCw"
                  variant="secondary"
                  loading={submitting}
                  compact={compact}
                  onPress={() => void handleSubmit()}
                />
                <CompactButton
                  theme={theme}
                  label="稍后再扫，先进入设置"
                  variant="quiet"
                  compact={compact}
                  onPress={() => onCreated(pairingBotId)}
                />
              </View>
            </View>
          </SettingsCard>
        </ScrollView>
      </View>
    );
  }

  return (
    <View style={{ flex: 1, minHeight: 0, backgroundColor: colors.surface0 }}>
      {/* Unified Edge-Aligned Sticky Topbar (maxWidth: 1320) */}
      <View style={{ backgroundColor: colors.surface1, borderBottomWidth: 1, borderBottomColor: colors.border }}>
        <View
          style={{
            width: "100%",
            maxWidth: SHELL_MAX_WIDTH,
            alignSelf: "center",
            minHeight: 56,
            paddingHorizontal: compact ? 12 : 28,
            paddingVertical: 8,
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 12,
          }}
        >
          <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
            <CompactButton theme={theme} label="返回" icon="ChevronLeft" variant="quiet" compact={compact} onPress={onCancel} />
            <Text style={{ color: colors.foreground, fontSize: 16, fontWeight: "700" }}>新建机器人</Text>
          </View>
          {!compact ? (
            <Text style={{ color: colors.foregroundMuted, fontSize: 13 }}>依次完成通道、Space、模型与角色配置</Text>
          ) : null}
        </View>
      </View>

      {/* Main Content: 208px Sticky Rail + Wide Fluid Paseo 0.22 Settings Stage */}
      <View style={{ flex: 1, minHeight: 0 }}>
        <View
          style={{
            flex: 1,
            width: "100%",
            maxWidth: SHELL_MAX_WIDTH,
            alignSelf: "center",
            flexDirection: showRail ? "row" : "column",
            paddingHorizontal: compact ? 12 : 28,
            gap: showRail ? 32 : 12,
          }}
        >
          {/* Step Rail */}
          {showRail ? (
            <View style={{ width: RAIL_WIDTH, paddingTop: 24, gap: 4 }}>
              {STEPS.map((step) => {
                const active = activeStep === step.id;
                return (
                  <Pressable
                    key={step.id}
                    onPress={() => scrollToStep(step.id)}
                    style={{
                      minHeight: 36,
                      paddingHorizontal: 12,
                      borderRadius: 8,
                      justifyContent: "center",
                      backgroundColor: active ? tint(colors.accent, 0.14) : "transparent",
                    }}
                  >
                    <Text
                      style={{
                        color: active ? colors.foreground : colors.foregroundMuted,
                        fontSize: 14,
                        fontWeight: active ? "600" : "500",
                      }}
                    >
                      {step.label}
                    </Text>
                  </Pressable>
                );
              })}
              <View style={{ marginTop: 14, paddingTop: 12, paddingHorizontal: 12, borderTopWidth: 1, borderTopColor: colors.border, gap: 4 }}>
                <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>创建后可随时微调各项配置</Text>
              </View>
            </View>
          ) : (
            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              style={{ flexGrow: 0, borderBottomWidth: 1, borderBottomColor: colors.border }}
              contentContainerStyle={{ paddingVertical: 8, gap: 6 }}
            >
              {STEPS.map((step) => {
                const active = activeStep === step.id;
                return (
                  <Pressable
                    key={step.id}
                    onPress={() => scrollToStep(step.id)}
                    style={{
                      minHeight: 38,
                      paddingHorizontal: 12,
                      borderRadius: 8,
                      justifyContent: "center",
                      backgroundColor: active ? tint(colors.accent, 0.14) : "transparent",
                    }}
                  >
                    <Text style={{ color: active ? colors.foreground : colors.foregroundMuted, fontSize: 13, fontWeight: active ? "600" : "500" }}>
                      {step.label}
                    </Text>
                  </Pressable>
                );
              })}
            </ScrollView>
          )}

          {/* Wide Fluid Form Stage */}
          <ScrollView
            ref={scrollRef as never}
            style={{ flex: 1, minWidth: 0 }}
            contentContainerStyle={{ paddingTop: compact ? 12 : 24, paddingBottom: 72, gap: 22 }}
          >
            {formError ? (
              <View
                style={{
                  padding: 12,
                  borderRadius: 8,
                  borderWidth: 1,
                  borderColor: tint(colors.statusDanger, 0.45),
                  backgroundColor: tint(colors.statusDanger, 0.12),
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 8,
                }}
              >
                <Icon name="AlertCircle" size={16} color={colors.statusDanger} />
                <Text style={{ color: colors.statusDanger, fontSize: 13, flex: 1 }}>{formError}</Text>
              </View>
            ) : null}

            {/* Step 1: Channel */}
            <View onLayout={recordY("channel")}>
              <SettingsSection
                title="1. 选择接入通道"
                trailing={<Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>先定入口，后续可随时更换</Text>}
              >
                <SettingsCard>
                  <View style={{ padding: 16, gap: 14 }}>
                    <ChipRow
                      theme={theme}
                      options={CHANNEL_CHOICES}
                      value={channel}
                      compact={compact}
                      onChange={(next) => {
                        setChannel(next);
                        setFields({});
                        setFormError(null);
                      }}
                    />

                    <View style={{ padding: 14, borderRadius: 8, backgroundColor: colors.surface2, gap: 12 }}>
                      <Text style={{ color: colors.foregroundMuted, fontSize: 13, lineHeight: 19 }}>
                        {channel === "internal"
                          ? "仅在 Paseo 站内使用：依然拥有完整的 Space 记忆库（OpenViking / Orama）、定时巡检与多机器人 A2A 协作，随时可一键挂载外部通道。"
                          : channelSpec?.hint}
                      </Text>

                      {primaryFields.length > 0 ? (
                        <View style={{ flexDirection: compact ? "column" : "row", flexWrap: "wrap", gap: 12 }}>
                          {primaryFields.map((field) => (
                            <View key={field.key} style={{ flex: 1, minWidth: compact ? "100%" : 240, gap: 6 }}>
                              <Text style={{ color: colors.foreground, fontSize: 13, fontWeight: "500" }}>
                                {field.label} *
                              </Text>
                              <TextInput
                                value={fields[field.key] ?? ""}
                                onChangeText={(val) => setFields((prev) => ({ ...prev, [field.key]: val }))}
                                secureTextEntry={Boolean(field.secure)}
                                placeholder={field.placeholder || `输入${field.label}`}
                                placeholderTextColor={colors.foregroundMuted}
                                style={fieldInputStyle(theme, compact, { surface: "surface1" })}
                              />
                            </View>
                          ))}
                        </View>
                      ) : null}

                      {optionalFields.length > 0 ? (
                        <View style={{ gap: 8 }}>
                          <DisclosureTrigger
                            theme={theme}
                            open={showAdvancedChannel}
                            label="展开高级通道参数"
                            onToggle={() => setShowAdvancedChannel((prev) => !prev)}
                          />
                          {showAdvancedChannel ? (
                            <View style={{ flexDirection: compact ? "column" : "row", flexWrap: "wrap", gap: 12 }}>
                              {optionalFields.map((field) => (
                                <View key={field.key} style={{ flex: 1, minWidth: compact ? "100%" : 220, gap: 6 }}>
                                  <Text style={{ color: colors.foregroundMuted, fontSize: 12, fontWeight: "500" }}>
                                    {field.label}
                                  </Text>
                                  <TextInput
                                    value={fields[field.key] ?? ""}
                                    onChangeText={(val) => setFields((prev) => ({ ...prev, [field.key]: val }))}
                                    placeholder={field.placeholder || field.label}
                                    placeholderTextColor={colors.foregroundMuted}
                                    style={fieldInputStyle(theme, compact, { surface: "surface1" })}
                                  />
                                </View>
                              ))}
                            </View>
                          ) : null}
                        </View>
                      ) : null}
                    </View>
                  </View>
                </SettingsCard>
              </SettingsSection>
            </View>

            {/* Step 2: Space */}
            <View onLayout={recordY("space")}>
              <SettingsSection
                title="2. 选择关联 Space"
                trailing={<Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>直接选 Paseo 工作区或项目，免手填路径</Text>}
              >
                <SettingsCard>
                  <SettingsRow
                    label="目标 Space"
                    hint="一个 Space 即一个机器人，自动初始化 SOUL.md 与 MEMORY.md"
                  >
                    <InlineCombobox
                      theme={theme}
                      options={spaceOptions}
                      value={selectedSpace?.value ?? null}
                      placeholder="选择 Paseo 工作区或项目…"
                      searchPlaceholder="搜索工作区或项目名称…"
                      compact={compact}
                      onSelect={(opt) => {
                        setSelectedSpace(opt);
                        setShowCustomPath(false);
                        if (!nameTouched) {
                          setName(opt.label);
                          nameInputRef.current?.replaceText(opt.label);
                        }
                      }}
                    />
                  </SettingsRow>
                  <View style={{ borderTopWidth: 1, borderTopColor: colors.border }}>
                    <DisclosureTrigger
                      theme={theme}
                      open={showCustomPath}
                      label="或者手动指定本地目录作为全新 Space（低频高级项）"
                      onToggle={() => setShowCustomPath((prev) => !prev)}
                    />
                    {showCustomPath ? (
                      <View style={{ paddingHorizontal: 16, paddingBottom: 14 }}>
                        <TextInput
                          value={customSpacePath}
                          onChangeText={setCustomSpacePath}
                          placeholder="/Users/.../my-bot-space"
                          placeholderTextColor={colors.foregroundMuted}
                          style={fieldInputStyle(theme, compact)}
                        />
                      </View>
                    ) : null}
                  </View>
                </SettingsCard>
              </SettingsSection>
            </View>

            {/* Step 3: Model / Brain */}
            <View onLayout={recordY("brain")}>
              <SettingsSection
                title="3. 选择模型 / 大脑"
                trailing={<Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>优先复用 Paseo 已配置的大脑预设</Text>}
              >
                <SettingsCard>
                  <SettingsRow
                    label="大脑预设或模型"
                    hint="自动继承对应提供方、权限模式与思考等级"
                  >
                    <InlineCombobox
                      theme={theme}
                      options={brainOptions}
                      value={selectedBrain?.value ?? null}
                      placeholder="选择大脑预设或模型…"
                      searchPlaceholder="搜索预设或模型名称…"
                      compact={compact}
                      renderLeading={(opt) => <ProviderIcon provider={opt.providerId} size={15} />}
                      onSelect={(opt) => setSelectedBrain(opt)}
                    />
                  </SettingsRow>
                </SettingsCard>
              </SettingsSection>
            </View>

            {/* Step 4: Name & Role Template */}
            <View onLayout={recordY("identity")}>
              <SettingsSection
                title="4. 名称与角色模板"
                trailing={<Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>创建后可在配置页随时修改</Text>}
              >
                <SettingsCard>
                  <SettingsInput
                    ref={nameInputRef}
                    label="机器人名称"
                    hint="默认带入所选 Space 名称，可自由修改"
                    initialValue={name}
                    placeholder="例如：研发助手 / 代码审查员"
                    onChangeText={(val) => {
                      setNameTouched(true);
                      setName(val);
                    }}
                  />
                  <SettingsRow label="初始角色模板" hint="自动生成 SOUL.md 与协作 AgentCard">
                    <ChipRow
                      theme={theme}
                      options={ROLE_TEMPLATES.map((tpl) => ({ value: tpl.id, label: tpl.label }))}
                      value={roleTemplateId}
                      compact={compact}
                      onChange={setRoleTemplateId}
                    />
                  </SettingsRow>
                  <SettingsRow
                    label="安全与能力预设"
                    hint="群聊只读排查自动开启强 DLP、HITL 审批、脱敏报告发布与本群定时推送（锁定当前会话）并隔离个人共享记忆；主人全权管理自动开通 Paseo 项目与插件管理工具"
                  >
                    <ChipRow
                      theme={theme}
                      options={[
                        { value: "standard", label: "标准模式" },
                        { value: "ops_triage_readonly", label: "群聊只读排查" },
                        { value: "personal_admin", label: "主人全权管理" },
                      ]}
                      value={securityPreset}
                      compact={compact}
                      onChange={setSecurityPreset}
                    />
                  </SettingsRow>
                </SettingsCard>
              </SettingsSection>
            </View>

            {/* Submit Bar */}
            <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 10, paddingTop: 4 }}>
              <CompactButton theme={theme} label="取消" variant="secondary" compact={compact} onPress={onCancel} />
              <CompactButton
                theme={theme}
                label={channel === "weixin" ? "创建并获取微信二维码" : "创建机器人"}
                icon="Check"
                variant="primary"
                loading={submitting}
                compact={compact}
                onPress={() => void handleSubmit()}
              />
            </View>
          </ScrollView>
        </View>
      </View>
    </View>
  );
}
