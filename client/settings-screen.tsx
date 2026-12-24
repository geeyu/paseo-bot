import type { PluginClientContext, PluginSurfaceProps } from "@getpaseo/plugin/client";
import { useSettings } from "@getpaseo/plugin/client";
import {
  copyText,
  SettingsCard,
  SettingsInput,
  SettingsRow,
  SettingsSection,
  SettingsSelect,
  SettingsSwitch,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { ScrollView, Text, View, type ViewStyle } from "react-native";
import {
  consoleConfigSaveRpc,
  consoleInfoRpc,
  openVikingGlobalGetRpc,
  openVikingGlobalSaveRpc,
} from "../shared/contracts.ts";
import { imSettings, type ImSettings } from "../shared/settings.ts";
import { localizedError, rawErrorMessage, translateErrorMessage } from "./error-text.ts";
import { useImI18n, type LocalePreference } from "./i18n.ts";
import { useLocalePreference } from "./locale-preference.ts";
import { openExternalLink } from "./open-url.ts";
import { CompactButton as ActionButton, DisclosureTrigger, StatusPill } from "./primitives.tsx";
import {
  NUMERIC_FIELDS,
  applySettingsDraft,
  dirtySettingsFields,
  sameSettingsValues,
  validateSettingsDrafts,
  type NumericKey,
} from "./settings-diff.ts";
import { clearSettingsFormDraft, readSettingsFormDraft, writeSettingsFormDraft } from "./settings-draft-store.ts";

type SettingsOutcome =
  | { kind: "saved" }
  | { kind: "failed" }
  | { kind: "error"; text: string }
  | null;

function OpenVikingGlobalCard({
  theme,
  layout,
  client,
}: {
  theme: PluginSurfaceProps["theme"];
  layout: PluginSurfaceProps["layout"];
  client?: Pick<PluginClientContext, "rpc">;
}) {
  const { t } = useImI18n();
  const toast = useToast();
  const queryClient = useQueryClient();

  const ovQuery = useQuery({
    queryKey: ["paseo-bot-openviking-global"],
    enabled: Boolean(client),
    queryFn: () => client!.rpc(openVikingGlobalGetRpc, {}),
  });

  const [enabled, setEnabled] = useState(true);
  const [urlDraft, setUrlDraft] = useState("");
  const [keyDraft, setKeyDraft] = useState("");
  const [syncExisting, setSyncExisting] = useState(true);
  const [saving, setSaving] = useState(false);
  const [inputVersion, setInputVersion] = useState(0);
  const hydratedServerRef = useRef<{ enabled: boolean; url: string } | null>(null);

  useEffect(() => {
    if (!ovQuery.data) return;
    const prev = hydratedServerRef.current;
    const isDirty =
      prev !== null &&
      (enabled !== prev.enabled || urlDraft.trim() !== prev.url || keyDraft.trim().length > 0);
    hydratedServerRef.current = { enabled: ovQuery.data.enabled, url: ovQuery.data.url };
    if (isDirty) return;
    setEnabled(ovQuery.data.enabled);
    setUrlDraft(ovQuery.data.url);
    setKeyDraft("");
    setInputVersion((v) => v + 1);
  }, [ovQuery.data]);

  if (!client) return null;

  const state = ovQuery.data;
  const statusTone: "ok" | "danger" | "neutral" = ovQuery.isLoading
    ? "neutral"
    : state?.ok
      ? "ok"
      : state?.enabled
        ? "danger"
        : "neutral";
  const statusLabel = ovQuery.isLoading
    ? "检测中…"
    : state?.ok
      ? `已连通${state.latencyMs !== null ? ` ${state.latencyMs}ms` : ""}`
      : state?.enabled
        ? "未连通"
        : "未启用";

  const ovDirty = Boolean(
    state && (enabled !== state.enabled || urlDraft.trim() !== state.url || keyDraft.trim().length > 0),
  );

  const handleSave = async () => {
    setSaving(true);
    try {
      const res = await client.rpc(openVikingGlobalSaveRpc, {
        enabled,
        url: urlDraft.trim(),
        apiKey: keyDraft.trim() || undefined,
        syncExistingBots: syncExisting,
      });
      hydratedServerRef.current = { enabled: res.enabled, url: res.url };
      setEnabled(res.enabled);
      setUrlDraft(res.url);
      setKeyDraft("");
      setInputVersion((v) => v + 1);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["paseo-bot-openviking-global"] }),
        queryClient.invalidateQueries({ queryKey: ["paseo-bot-list"] }),
      ]);
      const syncNote = res.syncedBots > 0 ? `，已同步更新 ${res.syncedBots} 个机器人` : "";
      toast.show(`${res.detail}${syncNote}`, { variant: res.ok || !res.enabled ? "success" : "error" });
    } catch (cause) {
      toast.error(localizedError(t, cause));
    } finally {
      setSaving(false);
    }
  };

  return (
    <SettingsSection
      title="OpenViking 记忆服务"
      trailing={<StatusPill theme={theme} label={statusLabel} tone={statusTone} dot />}
    >
      <SettingsCard>
        <SettingsSwitch
          label="全局默认启用 OpenViking"
          hint="开启后，所有新建机器人自动继承下方地址与密钥，无需逐个配置"
          value={enabled}
          onValueChange={setEnabled}
        />
        <SettingsInput
          key={`global-ov-url-${inputVersion}`}
          label="服务地址"
          hint="局域网或本机 OpenViking HTTP 服务地址"
          initialValue={urlDraft}
          placeholder="http://127.0.0.1:1933"
          disabled={!enabled || saving}
          onChangeText={setUrlDraft}
        />
        <SettingsInput
          key={`global-ov-key-${inputVersion}`}
          label="共享 API Key"
          hint={state?.hasApiKey ? "已落盘（0600），留空不变，填新值即覆盖" : "若服务端启用了鉴权，在此填写 API Key"}
          initialValue=""
          placeholder={state?.hasApiKey ? "已配置全局密钥（留空保持不变）" : "可选；输入 OpenViking API Key"}
          secureTextEntry
          disabled={!enabled || saving}
          onChangeText={setKeyDraft}
        />
        <SettingsSwitch
          label="同步更新现有机器人地址"
          hint="变更服务地址时，自动同步所有沿用默认地址的 OpenViking 机器人"
          value={syncExisting}
          onValueChange={setSyncExisting}
        />
        <SettingsRow
          label="服务连通状态"
          hint={state?.detail || "保存配置后会自动探测 OpenViking 服务与命名空间鉴权"}
        >
          <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <ActionButton
              theme={theme}
              label="重新检测"
              icon="RefreshCw"
              compact={layout.compact}
              disabled={saving || ovQuery.isFetching}
              onPress={() => void ovQuery.refetch()}
            />
            <ActionButton
              theme={theme}
              label={ovDirty ? "保存并检测连通" : "保存服务配置"}
              icon="Plug"
              variant={ovDirty ? "primary" : "secondary"}
              compact={layout.compact}
              loading={saving}
              onPress={() => void handleSave()}
            />
          </View>
        </SettingsRow>
      </SettingsCard>
    </SettingsSection>
  );
}

function BuiltInConsoleCard({
  theme,
  layout,
  client,
}: {
  theme: PluginSurfaceProps["theme"];
  layout: PluginSurfaceProps["layout"];
  client?: Pick<PluginClientContext, "rpc">;
}) {
  const { t } = useImI18n();
  const toast = useToast();
  const queryClient = useQueryClient();

  const consoleQuery = useQuery({
    queryKey: ["paseo-bot-console-info"],
    enabled: Boolean(client),
    queryFn: () => client!.rpc(consoleInfoRpc, {}),
  });

  const [showConfig, setShowConfig] = useState(false);
  const [enabled, setEnabled] = useState(true);
  const [hostDraft, setHostDraft] = useState("127.0.0.1");
  const [portDraft, setPortDraft] = useState("18794");
  const [publicUrlDraft, setPublicUrlDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [inputVersion, setInputVersion] = useState(0);
  const hydratedRef = useRef<{ enabled: boolean; host: string; port: string; publicUrl: string } | null>(null);

  useEffect(() => {
    const info = consoleQuery.data;
    if (!info) return;
    const prev = hydratedRef.current;
    const isDirty =
      prev !== null &&
      (enabled !== prev.enabled ||
        hostDraft.trim() !== prev.host ||
        portDraft.trim() !== prev.port ||
        publicUrlDraft.trim() !== prev.publicUrl);
    const nextSnap = {
      enabled: info.enabled,
      host: info.host,
      port: String(info.port),
      publicUrl: info.publicUrl ?? "",
    };
    hydratedRef.current = nextSnap;
    if (isDirty) return;
    setEnabled(nextSnap.enabled);
    setHostDraft(nextSnap.host);
    setPortDraft(nextSnap.port);
    setPublicUrlDraft(nextSnap.publicUrl);
    setInputVersion((v) => v + 1);
  }, [consoleQuery.data]);

  const info = consoleQuery.data;
  const openUrl = info?.openUrl || "http://127.0.0.1:18794/";
  const tone: "ok" | "danger" | "neutral" = !info
    ? "neutral"
    : !info.enabled
      ? "neutral"
      : info.active
        ? "ok"
        : "danger";
  const badgeText = !info
    ? "检测中…"
    : !info.enabled
      ? "已停用"
      : info.active
        ? `运行中 :${info.boundPort ?? info.port}`
        : "拉起中";

  const handleCopy = async () => {
    try {
      await copyText(openUrl);
      toast.show("已复制控制台地址", { variant: "success" });
    } catch {
      toast.error(`复制失败，请手动访问：${openUrl}`);
    }
  };

  const handleSave = async () => {
    if (!client) return;
    const parsedPort = Number(portDraft.trim());
    if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
      toast.error("端口需为 1–65535 之间的整数");
      return;
    }
    setSaving(true);
    try {
      const saved = await client.rpc(consoleConfigSaveRpc, {
        enabled,
        host: hostDraft.trim() || "127.0.0.1",
        port: parsedPort,
        publicUrl: publicUrlDraft.trim(),
      });
      hydratedRef.current = {
        enabled: saved.enabled,
        host: saved.host,
        port: String(saved.port),
        publicUrl: saved.publicUrl ?? "",
      };
      setEnabled(saved.enabled);
      setHostDraft(saved.host);
      setPortDraft(String(saved.port));
      setPublicUrlDraft(saved.publicUrl ?? "");
      setInputVersion((v) => v + 1);
      await queryClient.invalidateQueries({ queryKey: ["paseo-bot-console-info"] });
      toast.show(
        saved.enabled
          ? saved.active
            ? `内置控制台已就绪（${saved.openUrl}）`
            : `已保存，守护正在拉起（${saved.lastError || "请检查端口占用"}）`
          : "已停用内置 Bot Console",
        { variant: !saved.enabled || saved.active ? "success" : "error" },
      );
    } catch (cause) {
      toast.error(localizedError(t, cause));
    } finally {
      setSaving(false);
    }
  };

  return (
    <SettingsSection
      title="内置 Bot Console（详细运营网页）"
      trailing={<StatusPill theme={theme} label={badgeText} tone={tone} dot />}
    >
      <SettingsCard>
        <SettingsRow
          label="独立运营管理网页（随插件自动启停守护）"
          hint={`地址：${openUrl}。内置定时任务、执行历史、记忆库维护、心跳与能力指引（TOOLS.md）、Webhook 与配置快照，无需任何外部网关依赖`}
        >
          <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <ActionButton
              theme={theme}
              label="复制地址"
              icon="Copy"
              compact={layout.compact}
              onPress={() => void handleCopy()}
            />
            <ActionButton
              theme={theme}
              label="打开管理网页"
              icon="ExternalLink"
              variant="primary"
              compact={layout.compact}
              disabled={info ? !info.enabled : false}
              onPress={() => void openExternalLink(openUrl)}
            />
          </View>
        </SettingsRow>
        {info?.compat ? (
          <SettingsRow
            label="运行时版本与兼容性"
            hint={
              info.compat.ok
                ? `paseo-bot v${info.compat.pluginVersion} · Paseo ${info.compat.paseoVersion ?? "已连接"}（要求 ${info.compat.requiredPaseo}）· Node ${info.compat.nodeVersion}（要求 ${info.compat.requiredNode}）`
                : info.compat.warnings.join("；")
            }
          >
            <StatusPill
              theme={theme}
              label={info.compat.ok ? `兼容 v${info.compat.pluginVersion}` : "版本不兼容"}
              tone={info.compat.ok ? "ok" : "danger"}
              dot
            />
          </SettingsRow>
        ) : null}
        {client ? (
          <View style={{ borderTopWidth: 1, borderTopColor: theme.colors.border }}>
            <DisclosureTrigger
              theme={theme}
              open={showConfig}
              label="高级：监听地址、端口与可选反向代理链接"
              onToggle={() => setShowConfig((prev) => !prev)}
            />
            {showConfig ? (
              <View style={{ paddingBottom: 8 }}>
                <SettingsSwitch
                  label="随插件启动内置 Bot Console"
                  hint="关闭后将停止本机控制台 HTTP 端口"
                  value={enabled}
                  disabled={saving}
                  onValueChange={setEnabled}
                />
                <SettingsInput
                  key={`console-host-${inputVersion}`}
                  label="监听地址"
                  hint="默认 127.0.0.1（仅本机）；如需局域网访问可改为 0.0.0.0"
                  initialValue={hostDraft}
                  placeholder="127.0.0.1"
                  disabled={!enabled || saving}
                  onChangeText={setHostDraft}
                />
                <SettingsInput
                  key={`console-port-${inputVersion}`}
                  label="监听端口"
                  hint="默认 18794，修改后立即热重启生效"
                  initialValue={portDraft}
                  placeholder="18794"
                  disabled={!enabled || saving}
                  onChangeText={setPortDraft}
                />
                <SettingsInput
                  key={`console-public-${inputVersion}`}
                  label="外部访问地址（可选）"
                  hint="留空默认直接打开本机地址；若自行挂接 Nginx / Cloudflare Tunnel / Tailscale 等反代，可填公网 URL"
                  initialValue={publicUrlDraft}
                  placeholder="留空即直连 http://127.0.0.1:18794/"
                  disabled={!enabled || saving}
                  onChangeText={setPublicUrlDraft}
                />
                <SettingsRow label="应用控制台服务配置" hint="保存至 console.json 并立即生效">
                  <ActionButton
                    theme={theme}
                    label="保存并生效"
                    variant="primary"
                    loading={saving}
                    compact={layout.compact}
                    onPress={() => void handleSave()}
                  />
                </SettingsRow>
              </View>
            ) : null}
          </View>
        ) : null}
      </SettingsCard>
    </SettingsSection>
  );
}

function GlobalSettingsForm({
  theme,
  layout,
  hostId,
  client,
  values,
  revision,
  saving,
  saveError,
  save,
}: {
  theme: PluginSurfaceProps["theme"];
  layout: PluginSurfaceProps["layout"];
  hostId: string;
  client?: Pick<PluginClientContext, "rpc">;
  values: ImSettings;
  revision: string;
  saving: boolean;
  saveError: string | null;
  save: (values: ImSettings, revision: string) => Promise<boolean>;
}) {
  const { t } = useImI18n();
  const draftsFrom = (source: ImSettings) =>
    Object.fromEntries(NUMERIC_FIELDS.map((field) => [field.key, String(source[field.key])])) as Record<NumericKey, string>;
  const storedDraft = readSettingsFormDraft(hostId);
  const [base, setBase] = useState<{ values: ImSettings; revision: string }>(
    () => storedDraft?.base ?? { values, revision },
  );
  const [drafts, setDrafts] = useState<Record<NumericKey, string>>(
    () => storedDraft?.drafts ?? draftsFrom(values),
  );
  const [outcome, setOutcome] = useState<SettingsOutcome>(null);
  const [submitting, setSubmitting] = useState(false);
  const [resetKey, setResetKey] = useState(0);
  const [conflict, setConflict] = useState(storedDraft?.conflict ?? false);
  const selfSaveRef = useRef<{ revision: string; values: ImSettings } | null>(null);

  const validation = validateSettingsDrafts(drafts);
  const parsed = validation.parsed;
  const errors: Partial<Record<NumericKey, string>> = {};
  for (const field of NUMERIC_FIELDS) {
    const error = validation.errors[field.key];
    if (!error) continue;
    errors[field.key] =
      error.code === "invalidNumber"
        ? t("settings.invalidNumber")
        : error.code === "notInteger"
          ? t("settings.notInteger")
          : t("settings.outOfRange", { min: error.min, max: error.max });
  }
  const hasErrors = validation.hasErrors;
  const dirtyState = dirtySettingsFields(base.values, drafts, parsed);
  const dirtyNumericKeys = dirtyState.numeric;
  const dirty = dirtyState.dirty;
  const disabled = saving || submitting || conflict;

  useEffect(() => {
    if (revision === base.revision) return;
    const selfSave = selfSaveRef.current;
    if (
      selfSave &&
      selfSave.revision === base.revision &&
      sameSettingsValues(selfSave.values, base.values) &&
      sameSettingsValues(values, selfSave.values)
    ) {
      selfSaveRef.current = null;
      setBase((current) => ({ ...current, revision }));
      setConflict(false);
      if (!dirty) {
        setDrafts(draftsFrom(values));
      }
      return;
    }
    if (selfSave) selfSaveRef.current = null;
    if (dirty) {
      setConflict(true);
      return;
    }
    setBase({ values, revision });
    setDrafts(draftsFrom(values));
    setResetKey((key) => key + 1);
    setConflict(false);
    setOutcome(null);
  }, [revision, values, base.revision, base.values, drafts, dirty]);

  useEffect(() => {
    if (dirty || conflict) {
      writeSettingsFormDraft(hostId, { base, drafts, conflict });
    } else {
      clearSettingsFormDraft(hostId);
    }
  }, [hostId, base, drafts, conflict, dirty]);

  const reloadLatest = () => {
    setBase({ values, revision });
    setDrafts(draftsFrom(values));
    setResetKey((key) => key + 1);
    setConflict(false);
    setOutcome(null);
    clearSettingsFormDraft(hostId);
  };

  const feedbackTone: "ok" | "error" | null =
    outcome?.kind === "saved" ? "ok" : outcome?.kind === "failed" || outcome?.kind === "error" ? "error" : null;
  const failedDetail =
    outcome?.kind === "failed"
      ? saveError
        ? translateErrorMessage(t, saveError)
        : t("common.unknownReason")
      : null;
  const feedbackText = conflict
    ? t("settings.conflict")
    : outcome?.kind === "saved"
      ? t("settings.saved")
      : outcome?.kind === "failed"
        ? t("settings.saveFailed", { error: failedDetail ?? t("common.unknownReason") })
        : outcome?.kind === "error"
          ? t("settings.saveFailed", { error: outcome.text })
          : dirty
            ? t("settings.unsaved")
            : "";
  const feedbackColor =
    conflict || feedbackTone === "error"
      ? theme.colors.statusDanger
      : feedbackTone === "ok"
        ? theme.colors.statusSuccess
        : theme.colors.foregroundMuted;

  const commit = async () => {
    if (hasErrors || !dirty || conflict) return;
    setSubmitting(true);
    setOutcome(null);
    const targetRevision = base.revision;
    const payload = applySettingsDraft(base.values, dirtyNumericKeys, parsed);
    try {
      const ok = await save(payload, targetRevision);
      if (ok) {
        selfSaveRef.current = { revision: targetRevision, values: payload };
        setBase({ values: payload, revision: targetRevision });
        setDrafts(draftsFrom(payload));
        setOutcome({ kind: "saved" });
        clearSettingsFormDraft(hostId);
      } else {
        selfSaveRef.current = null;
        setOutcome({ kind: "failed" });
      }
    } catch (cause) {
      selfSaveRef.current = null;
      setOutcome({ kind: "error", text: rawErrorMessage(cause) });
    } finally {
      setSubmitting(false);
    }
  };

  const discard = () => {
    setDrafts(draftsFrom(base.values));
    setResetKey((key) => key + 1);
    setOutcome(null);
    clearSettingsFormDraft(hostId);
  };

  const showStickyFormBar = dirty || conflict || outcome !== null;

  return (
    <View style={{ flex: 1, backgroundColor: theme.colors.surface0 }}>
      {showStickyFormBar ? (
        <View
          style={{
            zIndex: 20,
            borderBottomWidth: 1,
            borderBottomColor: theme.colors.border,
            backgroundColor: theme.colors.surface0,
            // RN ViewStyle omits web sticky positioning; the host scroll container needs it.
            ...({ position: "sticky", top: 0 } as unknown as ViewStyle),
          }}
        >
          <View
            style={{
              width: "100%",
              maxWidth: 960,
              alignSelf: "center",
              paddingHorizontal: layout.compact ? 12 : 20,
              paddingVertical: 10,
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 12,
              flexWrap: "wrap",
            }}
          >
            <Text accessibilityLiveRegion="polite" style={{ color: feedbackColor, fontSize: 13, flexGrow: 1, minWidth: 160 }}>
              {feedbackText}
            </Text>
            <View style={{ flexDirection: "row", gap: 8, flexWrap: "wrap", flexShrink: 0, ...(layout.compact ? { width: "100%" } : {}) }}>
              {conflict ? (
                <ActionButton
                  theme={theme}
                  label={t("settings.reloadLatest")}
                  variant="primary"
                  onPress={reloadLatest}
                  minWidth={140}
                  compact={layout.compact}
                />
              ) : (
                <>
                  <View style={layout.compact ? { flex: 1 } : undefined}>
                    <ActionButton
                      theme={theme}
                      label={disabled ? t("common.saving") : t("common.save")}
                      variant="primary"
                      onPress={() => void commit()}
                      disabled={!dirty || hasErrors || disabled}
                      minWidth={112}
                      compact={layout.compact}
                    />
                  </View>
                  <View style={layout.compact ? { flex: 1 } : undefined}>
                    <ActionButton
                      theme={theme}
                      label={t("settings.discard")}
                      onPress={discard}
                      disabled={!dirty || disabled}
                      minWidth={112}
                      compact={layout.compact}
                    />
                  </View>
                </>
              )}
            </View>
          </View>
        </View>
      ) : null}
      <ScrollView
        style={{ flex: 1 }}
        contentContainerStyle={{
          padding: layout.compact ? 12 : 20,
          paddingBottom: layout.compact ? 20 : 24,
          gap: 12,
          width: "100%",
          maxWidth: 960,
          alignSelf: "center",
        }}
      >
        <OpenVikingGlobalCard theme={theme} layout={layout} client={client} />
        <SettingsSection
          title={t("settings.flowTitle")}
          trailing={<Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>更改后需在顶部保存</Text>}
        >
          <SettingsCard>
            {NUMERIC_FIELDS.map((field) => (
              <SettingsInput
                key={`${field.key}-${resetKey}`}
                label={t(field.labelKey)}
                hint={t(field.hintKey)}
                error={errors[field.key] ?? null}
                initialValue={drafts[field.key]}
                disabled={disabled}
                onChangeText={(text) => {
                  setDrafts((current) => ({ ...current, [field.key]: text }));
                  if (outcome) setOutcome(null);
                }}
              />
            ))}
          </SettingsCard>
        </SettingsSection>
        <BuiltInConsoleCard theme={theme} layout={layout} client={client} />
      </ScrollView>
    </View>
  );
}

function GlobalSettingsSection({
  theme,
  layout,
  hostId,
  client,
}: {
  theme: PluginSurfaceProps["theme"];
  layout: PluginSurfaceProps["layout"];
  hostId: string;
  client?: Pick<PluginClientContext, "rpc">;
}) {
  const { t } = useImI18n();
  const settings = useSettings(imSettings);
  if (settings.status !== "ready") {
    const message =
      settings.status === "loading"
        ? t("settings.loading")
        : `${t("settings.unavailable")}${settings.error ? `: ${translateErrorMessage(t, settings.error)}` : ""}`;
    return (
      <ScrollView
        style={{ flex: 1, backgroundColor: theme.colors.surface0 }}
        contentContainerStyle={{
          padding: layout.compact ? 12 : 20,
          gap: 12,
          width: "100%",
          maxWidth: 960,
          alignSelf: "center",
        }}
      >
        <OpenVikingGlobalCard theme={theme} layout={layout} client={client} />
        <SettingsSection title={t("settings.title")}>
          <SettingsCard>
            <Text style={{ color: theme.colors.foregroundMuted, padding: 16 }}>{message}</Text>
          </SettingsCard>
        </SettingsSection>
        <BuiltInConsoleCard theme={theme} layout={layout} client={client} />
      </ScrollView>
    );
  }
  return (
    <GlobalSettingsForm
      key={hostId}
      theme={theme}
      layout={layout}
      hostId={hostId}
      client={client}
      values={settings.values}
      revision={settings.revision}
      saving={settings.saving}
      saveError={settings.saveError}
      save={settings.save}
    />
  );
}

function LanguageSection({ theme }: { theme: PluginSurfaceProps["theme"] }) {
  const { t } = useImI18n();
  const [preference, setPreference] = useLocalePreference();
  return (
    <SettingsSection title={t("language.title")}>
      <SettingsCard>
        <SettingsSelect
          label={t("language.label")}
          hint={t("language.hint")}
          value={preference}
          options={[
            { value: "auto", label: t("language.auto") },
            { value: "en", label: t("language.en") },
            { value: "zh-CN", label: t("language.zh") },
          ]}
          onValueChange={(value) => setPreference(value as LocalePreference)}
        />
      </SettingsCard>
    </SettingsSection>
  );
}

export function ImSettingsScreen({
  theme,
  layout,
  host,
  client,
}: PluginSurfaceProps & { client?: Pick<PluginClientContext, "rpc"> }) {
  return <GlobalSettingsSection theme={theme} layout={layout} hostId={host.id} client={client} />;
}

export function ImLanguageScreen({ theme, layout }: PluginSurfaceProps) {
  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: theme.colors.surface0 }}
      contentContainerStyle={{
        padding: layout.compact ? 12 : 20,
        gap: 12,
        width: "100%",
        maxWidth: 960,
        alignSelf: "center",
      }}
    >
      <LanguageSection theme={theme} />
    </ScrollView>
  );
}
