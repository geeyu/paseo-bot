/**
 * Section 4: 安全与协作策略（纯配置版）+ 独立底部危险区
 *
 * 第一性原理分工：
 * - Paseo 插件端只维护通道级安全护栏（安全档位、出站 DLP 脱敏、高危 HITL 审批）
 *   与多机器人协作策略（发现/委派/跳数与超时限流），以及独立的删除机器人危险区；
 * - 定时任务与执行历史、心跳巡检清单（HEARTBEAT.md）、记忆管理、A2A 调用日志/调试、
 *   外部工具/Skill 指引（capabilities.json → TOOLS.md）与告警 Webhook 统一在 Bot Console 中管理。
 */
import type { PluginClientContext } from "@getpaseo/plugin/client";
import {
  SettingsCard,
  SettingsInput,
  SettingsRow,
  SettingsSection,
  SettingsSwitch,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo, useState } from "react";
import { Text, View, type LayoutChangeEvent } from "react-native";
import { resolveBotConfig, type BotConfig, type BotToolPolicyConfig } from "../shared/config.ts";
import { disconnectRpc, type ConnectionView } from "../shared/contracts.ts";
import type { BotPatchUpdater } from "./bot-config-helpers.ts";
import { localizedError } from "./error-text.ts";
import { useImI18n } from "./i18n.ts";
import type { ConsoleTabId } from "./open-url.ts";
import { ChipRow, CompactButton, DisclosureTrigger, StatusPill, type Theme } from "./primitives.tsx";

type SecurityProfile = BotToolPolicyConfig["profile"];

const PROFILE_OPTIONS: readonly { value: SecurityProfile; label: string }[] = [
  { value: "standard", label: "标准模式" },
  { value: "ops_triage_readonly", label: "群聊只读排查" },
  { value: "personal_admin", label: "主人全权管理" },
  { value: "custom", label: "自定义" },
];

const PROFILE_HINTS: Record<SecurityProfile, string> = {
  standard: "通用默认档位：开启标准内置能力，不开通运维只读锁定与宿主机管理权限。",
  ops_triage_readonly:
    "适合多人排查群：强 DLP（含宿主机路径隐藏）+ HITL 审批 + 脱敏报告发布 + 本群定时推送（锁定当前会话，禁止跨群），自动禁用 A2A 并隔离全局共享记忆；业务数据源可在 Bot Console 的能力与文件中按需挂载。",
  personal_admin:
    "适合本人私聊管家：在标准能力基础上开通 Paseo 项目、工作区与插件管理工具，默认不隐藏宿主机路径。",
  custom: "保留当前各项细粒度工具策略与开关组合。",
};

function applySecurityProfile(curBot: BotConfig, nextProfile: SecurityProfile): BotConfig {
  if (nextProfile === "ops_triage_readonly") {
    return {
      ...curBot,
      memory: { ...curBot.memory, inheritShared: false },
      collaboration: { ...curBot.collaboration, discoverable: false, acceptsDelegation: false },
      dlp: { enabled: true, redactSecrets: true, redactHostPaths: true, redactPii: true },
      toolPolicy: {
        ...curBot.toolPolicy,
        profile: "ops_triage_readonly",
        allowScheduler: true,
        allowA2a: false,
        allowKnowledge: true,
        allowReportPublish: true,
        allowImageGen: true,
        allowPaseoAdmin: false,
        hitlApproval: true,
      },
    };
  }
  if (nextProfile === "personal_admin") {
    return {
      ...curBot,
      unifiedOwnerSession: true,
      memory: { ...curBot.memory, inheritShared: true },
      collaboration: { ...curBot.collaboration, discoverable: true, acceptsDelegation: true },
      dlp: { enabled: true, redactSecrets: true, redactHostPaths: false, redactPii: true },
      toolPolicy: {
        ...curBot.toolPolicy,
        profile: "personal_admin",
        allowMemory: true,
        allowScheduler: true,
        allowA2a: true,
        allowKnowledge: true,
        allowReportPublish: false,
        allowImageGen: false,
        allowPaseoAdmin: true,
      },
    };
  }
  if (nextProfile === "standard") {
    return {
      ...curBot,
      memory: { ...curBot.memory, inheritShared: true },
      collaboration: { ...curBot.collaboration, discoverable: true, acceptsDelegation: true },
      dlp: { enabled: true, redactSecrets: true, redactHostPaths: true, redactPii: true },
      toolPolicy: {
        ...curBot.toolPolicy,
        profile: "standard",
        allowMemory: true,
        allowScheduler: true,
        allowA2a: true,
        allowKnowledge: true,
        allowReportPublish: false,
        allowImageGen: false,
        allowPaseoAdmin: false,
      },
    };
  }
  return {
    ...curBot,
    toolPolicy: { ...curBot.toolPolicy, profile: "custom" },
  };
}

export function SectionSecurityOps({
  theme,
  client,
  view,
  compact,
  onPatch,
  onOpenConsole,
  onDeleted,
  onLayout,
}: {
  theme: Theme;
  client: Pick<PluginClientContext, "rpc">;
  view: ConnectionView;
  compact: boolean;
  onPatch: (patch: BotPatchUpdater, targetBotId?: string) => Promise<void>;
  onOpenConsole?: (tab?: ConsoleTabId) => void;
  onDeleted: () => void;
  onLayout: (e: LayoutChangeEvent) => void;
}) {
  const { t } = useImI18n();
  const toast = useToast();
  const { colors } = theme;
  const config = view.config;
  const botCfg = useMemo(() => resolveBotConfig(config.bot), [config.bot]);

  const [showCollabLimits, setShowCollabLimits] = useState(false);
  const [maxHopsDraft, setMaxHopsDraft] = useState(String(botCfg.collaboration.maxHops));
  const [timeoutSecDraft, setTimeoutSecDraft] = useState(String(botCfg.collaboration.timeoutSec));
  const [savingLimits, setSavingLimits] = useState(false);

  const [showDanger, setShowDanger] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);

  useEffect(() => {
    setShowCollabLimits(false);
    setShowDanger(false);
    setConfirmDelete(false);
  }, [config.id]);

  useEffect(() => {
    setMaxHopsDraft(String(botCfg.collaboration.maxHops));
    setTimeoutSecDraft(String(botCfg.collaboration.timeoutSec));
  }, [config.id, botCfg.collaboration.maxHops, botCfg.collaboration.timeoutSec]);

  const limitsDirty =
    maxHopsDraft.trim() !== String(botCfg.collaboration.maxHops) ||
    timeoutSecDraft.trim() !== String(botCfg.collaboration.timeoutSec);

  const dlpTone = botCfg.dlp.enabled ? "ok" : "warn";
  const profileLabel =
    PROFILE_OPTIONS.find((opt) => opt.value === botCfg.toolPolicy.profile)?.label ?? "标准模式";

  const handleSaveCollabLimits = async () => {
    const maxHops = Number(maxHopsDraft.trim());
    const timeoutSec = Number(timeoutSecDraft.trim());
    if (!Number.isInteger(maxHops) || maxHops < 1 || maxHops > 6) {
      toast.error("最大委派跳数需为 1–6 的整数");
      return;
    }
    if (!Number.isInteger(timeoutSec) || timeoutSec < 10 || timeoutSec > 600) {
      toast.error("同步委派超时需为 10–600 秒的整数");
      return;
    }
    setSavingLimits(true);
    try {
      await onPatch((cur) => {
        const curBot = resolveBotConfig(cur.bot);
        return {
          bot: {
            ...curBot,
            collaboration: { ...curBot.collaboration, maxHops, timeoutSec },
          },
        };
      }, config.id);
    } finally {
      setSavingLimits(false);
    }
  };

  const handleDeleteBot = async () => {
    setDeleting(true);
    try {
      await client.rpc(disconnectRpc, { id: config.id });
      toast.show(`已删除机器人「${config.name}」`, { variant: "info" });
      onDeleted();
    } catch (cause) {
      toast.error(localizedError(t, cause));
    } finally {
      setDeleting(false);
    }
  };

  return (
    <View onLayout={onLayout} style={{ gap: 24 }}>
      <SettingsSection
        title="4. 安全与协作"
        trailing={
          <StatusPill
            theme={theme}
            label={`${profileLabel} · DLP ${botCfg.dlp.enabled ? "已开启" : "已关闭"}`}
            tone={dlpTone}
          />
        }
      >
        <SettingsCard>
          {/* Security & Capability Profile */}
          <View style={{ padding: 16, gap: 10 }}>
            <View style={{ gap: 2 }}>
              <Text style={{ color: colors.foreground, fontSize: 14, fontWeight: "500" }}>
                安全与能力档位
              </Text>
              <Text style={{ color: colors.foregroundMuted, fontSize: 12, lineHeight: 18 }}>
                {PROFILE_HINTS[botCfg.toolPolicy.profile]}
              </Text>
            </View>
            <ChipRow
              theme={theme}
              options={PROFILE_OPTIONS}
              value={botCfg.toolPolicy.profile}
              compact={compact}
              onChange={(nextProfile) =>
                void onPatch((cur) => ({ bot: applySecurityProfile(resolveBotConfig(cur.bot), nextProfile) }), config.id)
              }
            />
          </View>

          <SettingsSwitch
            label="出站 DLP 自动脱敏网关"
            hint="在流式推送与最终回复出口自动拦截密钥、Token、宿主机路径与敏感 PII"
            value={botCfg.dlp.enabled}
            onValueChange={(enabled) =>
              void onPatch((cur) => {
                const curBot = resolveBotConfig(cur.bot);
                return { bot: { ...curBot, dlp: { ...curBot.dlp, enabled } } };
              }, config.id)
            }
          />
          {botCfg.dlp.enabled ? (
            <View style={{ paddingLeft: 12, borderTopWidth: 1, borderTopColor: colors.border }}>
              <SettingsSwitch
                label="密钥、Token 与连接串脱敏"
                hint="自动拦截 AK/SK、kw_、sk-、Bearer、Cookie 与数据库密码等高敏凭证"
                value={botCfg.dlp.redactSecrets}
                onValueChange={(redactSecrets) =>
                  void onPatch((cur) => {
                    const curBot = resolveBotConfig(cur.bot);
                    return { bot: { ...curBot, dlp: { ...curBot.dlp, redactSecrets } } };
                  }, config.id)
                }
              />
              <SettingsSwitch
                label="宿主机目录路径隐藏"
                hint="自动隐藏宿主机个人路径（群聊机器人建议开启，个人机器人可关闭）"
                value={botCfg.dlp.redactHostPaths}
                onValueChange={(redactHostPaths) =>
                  void onPatch((cur) => {
                    const curBot = resolveBotConfig(cur.bot);
                    return { bot: { ...curBot, dlp: { ...curBot.dlp, redactHostPaths } } };
                  }, config.id)
                }
              />
              <SettingsSwitch
                label="个人隐私 PII 打码"
                hint="自动打码大陆手机号中间四位及经校验的 18 位身份证号"
                value={botCfg.dlp.redactPii}
                onValueChange={(redactPii) =>
                  void onPatch((cur) => {
                    const curBot = resolveBotConfig(cur.bot);
                    return { bot: { ...curBot, dlp: { ...curBot.dlp, redactPii } } };
                  }, config.id)
                }
              />
            </View>
          ) : null}

          <SettingsSwitch
            label="跨渠道高危操作审批（HITL）"
            hint="触发高危工具权限请求时在 IM 推送确认卡片或短码确认，群聊仅限管理员放行"
            value={botCfg.toolPolicy.hitlApproval}
            onValueChange={(hitlApproval) =>
              void onPatch((cur) => {
                const curBot = resolveBotConfig(cur.bot);
                return { bot: { ...curBot, toolPolicy: { ...curBot.toolPolicy, hitlApproval } } };
              }, config.id)
            }
          />

          {/* A2A Collaboration Policy (Config Only) */}
          <SettingsSwitch
            label="允许同伴机器人发现"
            hint="开启后其他 Space 机器人可读取本机器人的角色与擅长能力名片"
            value={botCfg.collaboration.discoverable}
            onValueChange={(discoverable) =>
              void onPatch((cur) => {
                const curBot = resolveBotConfig(cur.bot);
                return { bot: { ...curBot, collaboration: { ...curBot.collaboration, discoverable } } };
              }, config.id)
            }
          />
          <SettingsSwitch
            label="接受同伴任务委派"
            hint="允许其他机器人向本 Space 委派任务，内置循环检测（A→B→A）与跳数上限保护"
            value={botCfg.collaboration.acceptsDelegation}
            onValueChange={(acceptsDelegation) =>
              void onPatch((cur) => {
                const curBot = resolveBotConfig(cur.bot);
                return { bot: { ...curBot, collaboration: { ...curBot.collaboration, acceptsDelegation } } };
              }, config.id)
            }
          />

          <View style={{ borderTopWidth: 1, borderTopColor: colors.border }}>
            <DisclosureTrigger
              theme={theme}
              open={showCollabLimits}
              label="高级：协作跳数上限与同步超时"
              onToggle={() => setShowCollabLimits((prev) => !prev)}
            />
            {showCollabLimits ? (
              <View style={{ paddingBottom: 8 }}>
                <SettingsInput
                  key={`a2a-hops-${config.id}-${botCfg.collaboration.maxHops}`}
                  label="最大委派跳数"
                  hint="防止多机器人链式递归调用（1–6 跳）"
                  initialValue={String(botCfg.collaboration.maxHops)}
                  placeholder="3"
                  onChangeText={setMaxHopsDraft}
                />
                <SettingsInput
                  key={`a2a-timeout-${config.id}-${botCfg.collaboration.timeoutSec}`}
                  label="同步委派超时（秒）"
                  hint="等待同伴机器人返回结果的最长秒数（10–600 秒）"
                  initialValue={String(botCfg.collaboration.timeoutSec)}
                  placeholder="120"
                  onChangeText={setTimeoutSecDraft}
                />
                <SettingsRow label="保存协作限流参数" hint="修改上方跳数或超时后点击保存">
                  <CompactButton
                    theme={theme}
                    label="保存限流"
                    variant={limitsDirty ? "primary" : "secondary"}
                    disabled={!limitsDirty}
                    loading={savingLimits}
                    compact={compact}
                    onPress={() => void handleSaveCollabLimits()}
                  />
                </SettingsRow>
              </View>
            ) : null}
          </View>

          <SettingsRow
            label="定时任务、巡检清单、工具指引与日常运营"
            hint="定时任务与执行历史、心跳巡检清单（HEARTBEAT.md）、记忆浏览检索、工具指引（capabilities.json → TOOLS.md）与告警 Webhook 均在内置 Bot Console 网页中管理"
          >
            <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
              <CompactButton
                theme={theme}
                label="定时任务"
                icon="ExternalLink"
                compact={compact}
                onPress={() => onOpenConsole?.("schedules")}
              />
              <CompactButton
                theme={theme}
                label="能力与文件"
                icon="ExternalLink"
                compact={compact}
                onPress={() => onOpenConsole?.("space")}
              />
            </View>
          </SettingsRow>
        </SettingsCard>
      </SettingsSection>

      {/* Standalone Danger Zone (decoupled from Security / Collaboration) */}
      <SettingsSection title="危险操作">
        <SettingsCard>
          <DisclosureTrigger
            theme={theme}
            open={showDanger}
            label={`删除机器人「${config.name}」`}
            onToggle={() => {
              setShowDanger((prev) => !prev);
              setConfirmDelete(false);
            }}
          />
          {showDanger ? (
            <View style={{ paddingHorizontal: 16, paddingBottom: 16, gap: 10 }}>
              <Text style={{ color: colors.foregroundMuted, fontSize: 13, lineHeight: 20 }}>
                删除仅移除机器人配置、定时任务与通道凭据，绝不会删除本地 Space 目录中的代码与 Markdown 文件。
              </Text>
              <View style={{ flexDirection: "row", gap: 8, flexWrap: "wrap" }}>
                {!confirmDelete ? (
                  <CompactButton
                    theme={theme}
                    label={`删除机器人「${config.name}」`}
                    variant="danger"
                    compact={compact}
                    onPress={() => setConfirmDelete(true)}
                  />
                ) : (
                  <>
                    <CompactButton
                      theme={theme}
                      label={`确认永久删除「${config.name}」`}
                      variant="danger"
                      loading={deleting}
                      compact={compact}
                      onPress={() => void handleDeleteBot()}
                    />
                    <CompactButton
                      theme={theme}
                      label="取消"
                      variant="quiet"
                      compact={compact}
                      onPress={() => setConfirmDelete(false)}
                    />
                  </>
                )}
              </View>
            </View>
          ) : null}
        </SettingsCard>
      </SettingsSection>
    </View>
  );
}
