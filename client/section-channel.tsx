/**
 * Section 1: 接入通道与状态（纯配置版）
 *
 * 覆盖：基础名称与启停、通道状态与凭据/高级参数编辑、扫码配对、准入策略、待审批与已入群管理。
 */
import type { PluginClientContext } from "@getpaseo/plugin/client";
import {
  Icon,
  SettingsCard,
  SettingsInput,
  SettingsRow,
  SettingsSection,
  SettingsSelect,
  SettingsSwitch,
  TextInput,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo, useRef, useState } from "react";
import { Image, Text, View, type LayoutChangeEvent } from "react-native";
import { CHANNEL_SPECS } from "../shared/channels.ts";
import type { Policy } from "../shared/config.ts";
import {
  bindChannelRpc,
  pairingPollRpc,
  pairingStartRpc,
  reviewRpc,
  revokeRpc,
  testRpc,
  unbindChannelRpc,
  type ConnectionView,
} from "../shared/contracts.ts";
import type { ChannelId } from "../shared/model.ts";
import {
  extractExistingChannelFields,
  type BotPatchPayload,
  type BotPatchUpdater,
} from "./bot-config-helpers.ts";
import { channelIcon, channelIconTint } from "./channel-icons.ts";
import { localizedError } from "./error-text.ts";
import { useImI18n } from "./i18n.ts";
import {
  ChipRow,
  CompactButton,
  DisclosureTrigger,
  fieldInputStyle,
  StatusPill,
  tint,
  type Theme,
} from "./primitives.tsx";
import { statusText, type ConnectionStatus } from "./status.ts";

export type { BotPatchPayload };

const STATUS_LABELS_ZH: Record<ConnectionStatus, string> = {
  paused: "已停用",
  attention: "需关注",
  pendingGroups: "有群待审批",
  noDestination: "待绑定 Space",
  connecting: "连接中",
  ready: "运行中",
};

function channelSummaryDetail(config: ConnectionView["config"]): string {
  if (config.channel === "yach") {
    return `App Key: ${config.appKey} · ${config.baseUrl} · 表情 ${config.typingExpression}`;
  }
  if (config.channel === "feishu") {
    return `App ID: ${config.appId} · ${config.domain === "lark" ? "Lark 国际版" : "飞书国内版"}`;
  }
  if (config.channel === "qq") return `AppID: ${config.appId} · WebSocket 长连接`;
  if (config.channel === "weixin") {
    return config.accountId ? `微信账号 ${config.accountId} · iLink 长轮询` : "微信 iLink 扫码连接";
  }
  return "仅在 Paseo 站内使用，随时可挂载知音楼 / 飞书 / 微信 / QQ";
}

function channelDisplayName(channel: ConnectionView["config"]["channel"]): string {
  return channel === "internal" ? "仅站内使用" : CHANNEL_SPECS[channel].title;
}

export function SectionChannel({
  theme,
  client,
  view,
  compact,
  onPatch,
  onRefresh,
  onLayout,
}: {
  theme: Theme;
  client: Pick<PluginClientContext, "rpc">;
  view: ConnectionView;
  compact: boolean;
  onPatch: (patch: BotPatchUpdater, targetBotId?: string) => Promise<void>;
  onRefresh: () => void;
  onLayout: (e: LayoutChangeEvent) => void;
}) {
  const { t } = useImI18n();
  const toast = useToast();
  const { colors } = theme;
  const config = view.config;
  const status = statusText(view);
  const statusTone = status.tone === "ok" ? "ok" : status.tone === "warn" ? "warn" : "neutral";
  const statusLabel = STATUS_LABELS_ZH[status.code];

  const [testingConn, setTestingConn] = useState(false);
  const [showPolicy, setShowPolicy] = useState(false);
  const [operatorsDraft, setOperatorsDraft] = useState(config.policy.operators.join(", "));
  const [savingOperators, setSavingOperators] = useState(false);

  const [showChannelSwitch, setShowChannelSwitch] = useState(false);
  const [showAdvancedChannelFields, setShowAdvancedChannelFields] = useState(false);
  const [switchTarget, setSwitchTarget] = useState<ChannelId>(config.channel === "internal" ? "yach" : config.channel);
  const [switchFields, setSwitchFields] = useState<Record<string, string>>({});
  const [bindingChannel, setBindingChannel] = useState(false);

  const [qrDataUrl, setQrDataUrl] = useState<string | null>(null);
  const [pairingAttemptId, setPairingAttemptId] = useState<string | null>(null);
  const [pairingNote, setPairingNote] = useState<string | null>(null);

  const [confirmRevokeId, setConfirmRevokeId] = useState<string | null>(null);
  const [revokingId, setRevokingId] = useState<string | null>(null);

  const nameTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingRenameRef = useRef<{ botId: string; originalName: string; nextName: string } | null>(null);
  const onPatchRef = useRef(onPatch);
  onPatchRef.current = onPatch;
  const onRefreshRef = useRef(onRefresh);
  onRefreshRef.current = onRefresh;

  const flushPendingRename = () => {
    if (nameTimerRef.current) {
      clearTimeout(nameTimerRef.current);
      nameTimerRef.current = null;
    }
    const pending = pendingRenameRef.current;
    pendingRenameRef.current = null;
    if (!pending) return;
    const trimmed = pending.nextName.trim();
    if (trimmed && trimmed !== pending.originalName) {
      void onPatchRef.current({ name: trimmed }, pending.botId);
    }
  };

  useEffect(() => {
    setOperatorsDraft(config.policy.operators.join(", "));
  }, [config.id, config.policy.operators.join(",")]);

  useEffect(() => {
    const initialTarget: ChannelId = config.channel === "internal" ? "yach" : config.channel;
    setShowChannelSwitch(false);
    setShowAdvancedChannelFields(false);
    setShowPolicy(false);
    setSwitchTarget(initialTarget);
    setSwitchFields(extractExistingChannelFields(config));
    setQrDataUrl(null);
    setPairingAttemptId(null);
    setPairingNote(null);
    setConfirmRevokeId(null);
    return () => {
      flushPendingRename();
    };
  }, [config.id]);

  // Poll WeChat QR pairing if active
  useEffect(() => {
    if (!pairingAttemptId) return;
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
              setPairingNote(res.detail || "请用微信扫描下方二维码并确认登录");
            }
          }
          if (res.status === "scanned") {
            setPairingNote("已扫码，请在微信手机端确认登录…");
          } else if (res.status === "ok") {
            toast.show("微信扫码绑定成功", { variant: "success" });
            setPairingAttemptId(null);
            setQrDataUrl(null);
            setPairingNote(null);
            setShowChannelSwitch(false);
            onRefreshRef.current();
          } else if (res.status === "expired" || res.status === "failed" || res.status === "none") {
            const detail = res.detail || "二维码已过期，请点击重新获取";
            setPairingNote(detail);
            toast.error(detail);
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
  }, [pairingAttemptId, client, toast]);

  const handleNameChange = (next: string) => {
    pendingRenameRef.current = { botId: config.id, originalName: config.name, nextName: next };
    if (nameTimerRef.current) clearTimeout(nameTimerRef.current);
    nameTimerRef.current = setTimeout(() => {
      flushPendingRename();
    }, 650);
  };

  const handleToggleChannelSwitch = () => {
    setShowChannelSwitch((prev) => {
      const nextOpen = !prev;
      if (nextOpen) {
        const defaultTarget: ChannelId = config.channel === "internal" ? "yach" : config.channel;
        setSwitchTarget(defaultTarget);
        setSwitchFields(extractExistingChannelFields(config));
        setShowAdvancedChannelFields(false);
      }
      return nextOpen;
    });
  };

  const handleSelectSwitchTarget = (next: ChannelId) => {
    setSwitchTarget(next);
    setShowAdvancedChannelFields(false);
    setSwitchFields(next === config.channel ? extractExistingChannelFields(config) : {});
  };

  const handleTestConnection = async () => {
    setTestingConn(true);
    try {
      const res = await client.rpc(testRpc, { id: config.id });
      toast.show(res.detail || (res.ok ? "连通检测通过" : "连通检测失败"), {
        variant: res.ok ? "success" : "error",
      });
    } catch (cause) {
      toast.error(localizedError(t, cause));
    } finally {
      setTestingConn(false);
    }
  };

  const handleStartWeixinPairing = async () => {
    setBindingChannel(true);
    setQrDataUrl(null);
    setPairingNote("正在获取微信登录二维码…");
    try {
      if (config.channel !== "weixin") {
        await client.rpc(bindChannelRpc, { id: config.id, channel: "weixin", fields: {} });
      }
      const started = await client.rpc(pairingStartRpc, { channel: "weixin", connectionId: config.id, mode: "qr" });
      setPairingAttemptId(started.attemptId);
      setShowChannelSwitch(true);
      setSwitchTarget("weixin");
      toast.show("请用微信扫描下方二维码完成绑定", { variant: "info" });
    } catch (cause) {
      setPairingNote(null);
      toast.error(localizedError(t, cause));
    } finally {
      setBindingChannel(false);
    }
  };

  const handleBindChannel = async () => {
    if (switchTarget === "weixin") {
      await handleStartWeixinPairing();
      return;
    }
    setBindingChannel(true);
    try {
      await client.rpc(bindChannelRpc, { id: config.id, channel: switchTarget, fields: switchFields });
      toast.show(`已保存并连接「${CHANNEL_SPECS[switchTarget].title}」`, { variant: "success" });
      setShowChannelSwitch(false);
      setSwitchFields({});
      onRefresh();
    } catch (cause) {
      toast.error(localizedError(t, cause));
    } finally {
      setBindingChannel(false);
    }
  };

  const handleUnbindToInternal = async () => {
    setBindingChannel(true);
    try {
      await client.rpc(unbindChannelRpc, { id: config.id });
      toast.show("已切换为仅站内使用", { variant: "info" });
      setShowChannelSwitch(false);
      onRefresh();
    } catch (cause) {
      toast.error(localizedError(t, cause));
    } finally {
      setBindingChannel(false);
    }
  };

  const handleRevokeGroup = async (chatId: string) => {
    setRevokingId(chatId);
    try {
      await client.rpc(revokeRpc, { id: config.id, chatId });
      setConfirmRevokeId(null);
      toast.show("已移出该群聊", { variant: "info" });
      onRefresh();
    } catch (cause) {
      toast.error(localizedError(t, cause));
    } finally {
      setRevokingId(null);
    }
  };

  const switchSpec = CHANNEL_SPECS[switchTarget];
  const requiredFields = useMemo(() => switchSpec.fields.filter((f) => f.required), [switchSpec]);
  const optionalFields = useMemo(() => switchSpec.fields.filter((f) => !f.required), [switchSpec]);
  const editingSameChannel = switchTarget === config.channel;

  const operatorsDirty = useMemo(() => {
    const parsed = [
      ...new Set(
        operatorsDraft
          .split(/[\s,，;；]+/)
          .map((s) => s.trim())
          .filter(Boolean),
      ),
    ];
    return parsed.join(",") !== config.policy.operators.join(",");
  }, [operatorsDraft, config.policy.operators]);

  return (
    <View onLayout={onLayout} style={{ gap: 12 }}>
      {view.lastError ? (
        <View
          style={{
            padding: 12,
            borderRadius: 10,
            borderWidth: 1,
            borderColor: tint(colors.statusDanger, 0.45),
            backgroundColor: tint(colors.statusDanger, 0.12),
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 12,
            flexWrap: "wrap",
          }}
        >
          <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flex: 1, minWidth: 200 }}>
            <Icon name="AlertTriangle" size={16} color={colors.statusDanger} />
            <Text style={{ color: colors.statusDanger, fontSize: 13, flex: 1 }}>{view.lastError}</Text>
          </View>
          <CompactButton
            theme={theme}
            label="重新检测"
            variant="danger"
            loading={testingConn}
            onPress={() => void handleTestConnection()}
          />
        </View>
      ) : null}

      <SettingsSection
        title="1. 接入通道与状态"
        trailing={
          <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>
            {channelDisplayName(config.channel)} · {statusLabel}
          </Text>
        }
      >
        <SettingsCard>
          <SettingsInput
            key={`bot-name-${config.id}`}
            label="机器人名称"
            hint="用于顶部切换、定时通知与同伴协作名录（停止输入或切换时自动保存）"
            initialValue={config.name}
            placeholder="输入机器人名称"
            onChangeText={handleNameChange}
          />

          <SettingsSwitch
            label="启用机器人"
            hint="关闭后暂停外部消息接收与定时唤醒，不删除本地 Space 文件"
            value={config.enabled}
            onValueChange={(enabled) => void onPatch({ enabled }, config.id)}
          />

          <SettingsRow label={channelDisplayName(config.channel)} hint={channelSummaryDetail(config)}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
              {config.channel !== "internal" ? (
                <Icon
                  icon={channelIcon(config.channel)}
                  size={16}
                  color={channelIconTint(config.channel) ?? colors.foregroundMuted}
                />
              ) : null}
              <StatusPill theme={theme} label={statusLabel} tone={statusTone} dot />
              {config.channel === "weixin" ? (
                <CompactButton
                  theme={theme}
                  label={config.accountId && view.ready ? "重新扫码" : "扫码配对"}
                  variant={config.accountId && view.ready ? "secondary" : "primary"}
                  loading={bindingChannel}
                  compact={compact}
                  onPress={() => void handleStartWeixinPairing()}
                />
              ) : null}
              <CompactButton
                theme={theme}
                label="连通检测"
                loading={testingConn}
                compact={compact}
                onPress={() => void handleTestConnection()}
              />
              {config.channel !== "internal" ? (
                <CompactButton
                  theme={theme}
                  label="访问策略"
                  variant={showPolicy ? "primary" : "secondary"}
                  compact={compact}
                  onPress={() => setShowPolicy((prev) => !prev)}
                />
              ) : null}
              <CompactButton
                theme={theme}
                label={showChannelSwitch ? "收起" : config.channel === "internal" ? "挂载通道" : "修改/切换通道"}
                variant="quiet"
                compact={compact}
                onPress={handleToggleChannelSwitch}
              />
            </View>
          </SettingsRow>

          {showPolicy && config.channel !== "internal" ? (
            <View style={{ padding: 16, borderTopWidth: 1, borderTopColor: colors.border, backgroundColor: colors.surface2, gap: 12 }}>
              {config.policy.groupUsers === "operators" && config.policy.operators.length === 0 ? (
                <View style={{ padding: 10, borderRadius: 8, backgroundColor: tint(colors.statusWarning, 0.14) }}>
                  <Text style={{ color: colors.foreground, fontSize: 13, lineHeight: 19 }}>
                    当前「群聊谁可触发」为仅管理员名单，但名单为空，群里 @机器人 会被全部拦截。请在下方填入你的用户 ID，或切换为所有群成员。
                  </Text>
                </View>
              ) : null}
              <SettingsSelect
                label="私聊准入"
                value={config.policy.directMessages}
                options={[
                  { value: "everyone", label: "所有人可私聊" },
                  { value: "operators", label: "仅管理员名单" },
                ]}
                onValueChange={(directMessages) =>
                  void onPatch(
                    (cur) => ({ policy: { ...cur.policy, directMessages: directMessages as Policy["directMessages"] } }),
                    config.id,
                  )
                }
              />
              <SettingsSelect
                label="群聊谁可触发"
                value={config.policy.groupUsers}
                options={[
                  { value: "operators", label: "仅管理员名单（推荐，防他人操纵本机）" },
                  { value: "admins", label: "群管理员与名单内成员" },
                  { value: "everyone", label: "所有群成员（仍受触发方式约束）" },
                ]}
                onValueChange={(groupUsers) =>
                  void onPatch(
                    (cur) => ({ policy: { ...cur.policy, groupUsers: groupUsers as Policy["groupUsers"] } }),
                    config.id,
                  )
                }
              />
              <SettingsSelect
                label="群聊入群策略"
                value={config.policy.groupAdmission}
                options={[
                  { value: "approval", label: "需审批后入群" },
                  { value: "everyone", label: "自动允许所有群" },
                  { value: "operators", label: "仅管理员拉入的群" },
                ]}
                onValueChange={(groupAdmission) =>
                  void onPatch(
                    (cur) => ({ policy: { ...cur.policy, groupAdmission: groupAdmission as Policy["groupAdmission"] } }),
                    config.id,
                  )
                }
              />
              <SettingsSelect
                label="群聊触发方式"
                value={config.policy.invocation}
                options={[
                  { value: "mentions", label: "仅 @机器人或回复机器人" },
                  { value: "all", label: "响应群内所有消息" },
                ]}
                onValueChange={(invocation) =>
                  void onPatch(
                    (cur) => ({ policy: { ...cur.policy, invocation: invocation as Policy["invocation"] } }),
                    config.id,
                  )
                }
              />
              <View style={{ gap: 6 }}>
                <Text style={{ color: colors.foreground, fontSize: 13, fontWeight: "500" }}>
                  管理员名单（用户 ID，逗号或换行分隔）
                </Text>
                <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                  <TextInput
                    value={operatorsDraft}
                    onChangeText={setOperatorsDraft}
                    placeholder="填入平台用户 ID（如知音楼 userId），多个用逗号分隔"
                    placeholderTextColor={colors.foregroundMuted}
                    style={[fieldInputStyle(theme, compact, { surface: "surface1" }), { flex: 1, minWidth: 0 }]}
                  />
                  <CompactButton
                    theme={theme}
                    label="保存名单"
                    variant={operatorsDirty ? "primary" : "secondary"}
                    disabled={!operatorsDirty}
                    loading={savingOperators}
                    compact={compact}
                    onPress={async () => {
                      const parsed = [
                        ...new Set(
                          operatorsDraft
                            .split(/[\s,，;；]+/)
                            .map((s) => s.trim())
                            .filter(Boolean),
                        ),
                      ];
                      setSavingOperators(true);
                      try {
                        await onPatch((cur) => ({ policy: { ...cur.policy, operators: parsed } }), config.id);
                      } finally {
                        setSavingOperators(false);
                      }
                    }}
                  />
                </View>
              </View>
            </View>
          ) : null}

          {showChannelSwitch ? (
            <View style={{ padding: 16, borderTopWidth: 1, borderTopColor: colors.border, backgroundColor: colors.surface2, gap: 12 }}>
              <ChipRow
                theme={theme}
                options={[
                  { value: "yach" as const, label: "知音楼" },
                  { value: "feishu" as const, label: "飞书" },
                  { value: "weixin" as const, label: "微信" },
                  { value: "qq" as const, label: "QQ" },
                ]}
                value={switchTarget}
                compact={compact}
                onChange={handleSelectSwitchTarget}
              />
              <Text style={{ color: colors.foregroundMuted, fontSize: 12, lineHeight: 18 }}>
                {switchSpec.hint}
                {editingSameChannel && requiredFields.some((f) => f.secure)
                  ? "（已自动回填当前非密钥参数；重新保存通道参数时需再次输入密钥以校验生效。）"
                  : ""}
              </Text>
              {requiredFields.length > 0 ? (
                <View style={{ flexDirection: compact ? "column" : "row", gap: 10, flexWrap: "wrap" }}>
                  {requiredFields.map((field) => (
                    <View key={field.key} style={{ flex: 1, minWidth: compact ? "100%" : 220, gap: 4 }}>
                      <Text style={{ color: colors.foreground, fontSize: 12, fontWeight: "500" }}>
                        {field.label} *
                      </Text>
                      <TextInput
                        value={switchFields[field.key] ?? ""}
                        onChangeText={(val) => setSwitchFields((prev) => ({ ...prev, [field.key]: val }))}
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
                    open={showAdvancedChannelFields}
                    label="展开高级通道参数（可选）"
                    onToggle={() => setShowAdvancedChannelFields((prev) => !prev)}
                  />
                  {showAdvancedChannelFields ? (
                    <View style={{ flexDirection: compact ? "column" : "row", gap: 10, flexWrap: "wrap" }}>
                      {optionalFields.map((field) => (
                        <View key={field.key} style={{ flex: 1, minWidth: compact ? "100%" : 220, gap: 4 }}>
                          <Text style={{ color: colors.foregroundMuted, fontSize: 12, fontWeight: "500" }}>
                            {field.label}
                          </Text>
                          <TextInput
                            value={switchFields[field.key] ?? ""}
                            onChangeText={(val) => setSwitchFields((prev) => ({ ...prev, [field.key]: val }))}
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
              {qrDataUrl || pairingNote ? (
                <View style={{ alignItems: "center", gap: 8, paddingVertical: 8 }}>
                  {qrDataUrl ? (
                    <View
                      style={{
                        backgroundColor: "#ffffff",
                        padding: 10,
                        borderRadius: 10,
                        borderWidth: 1,
                        borderColor: colors.border,
                      }}
                    >
                      <Image source={{ uri: qrDataUrl }} style={{ width: 196, height: 196 }} />
                    </View>
                  ) : null}
                  <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>
                    {pairingNote || "请用微信扫码确认"}
                  </Text>
                </View>
              ) : null}
              <View style={{ flexDirection: "row", gap: 8, flexWrap: "wrap" }}>
                <CompactButton
                  theme={theme}
                  label={switchTarget === "weixin" ? "获取微信二维码" : "保存并连接"}
                  variant="primary"
                  loading={bindingChannel}
                  compact={compact}
                  onPress={() => void handleBindChannel()}
                />
                {config.channel !== "internal" ? (
                  <CompactButton
                    theme={theme}
                    label="解绑为仅站内使用"
                    variant="secondary"
                    loading={bindingChannel}
                    compact={compact}
                    onPress={() => void handleUnbindToInternal()}
                  />
                ) : null}
              </View>
            </View>
          ) : null}

          {view.pendingGroups.map((group) => (
            <SettingsRow key={`pending-${group.id}`} label={`待审批群：${group.title || group.id}`} hint="批准后机器人将响应此群消息">
              <View style={{ flexDirection: "row", gap: 8 }}>
                <CompactButton
                  theme={theme}
                  label="批准"
                  variant="primary"
                  onPress={() =>
                    void client
                      .rpc(reviewRpc, { id: config.id, chatId: group.id, approve: true })
                      .then(() => {
                        toast.show("已批准群聊", { variant: "success" });
                        onRefresh();
                      })
                      .catch((e) => toast.error(localizedError(t, e)))
                  }
                />
                <CompactButton
                  theme={theme}
                  label="拒绝"
                  variant="danger"
                  onPress={() =>
                    void client
                      .rpc(reviewRpc, { id: config.id, chatId: group.id, approve: false })
                      .then(() => {
                        toast.show("已拒绝群聊", { variant: "info" });
                        onRefresh();
                      })
                      .catch((e) => toast.error(localizedError(t, e)))
                  }
                />
              </View>
            </SettingsRow>
          ))}

          {view.groups.map((group) => (
            <SettingsRow key={`group-${group.id}`} label={`已接入群：${group.title || group.id}`} hint={group.id}>
              {confirmRevokeId === group.id ? (
                <View style={{ flexDirection: "row", gap: 6 }}>
                  <CompactButton
                    theme={theme}
                    label="确认移出"
                    variant="danger"
                    loading={revokingId === group.id}
                    compact={compact}
                    onPress={() => void handleRevokeGroup(group.id)}
                  />
                  <CompactButton
                    theme={theme}
                    label="取消"
                    variant="quiet"
                    compact={compact}
                    onPress={() => setConfirmRevokeId(null)}
                  />
                </View>
              ) : (
                <CompactButton
                  theme={theme}
                  label="移出群聊"
                  variant="quiet"
                  compact={compact}
                  onPress={() => setConfirmRevokeId(group.id)}
                />
              )}
            </SettingsRow>
          ))}
        </SettingsCard>
      </SettingsSection>
    </View>
  );
}
