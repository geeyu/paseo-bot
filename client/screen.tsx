/**
 * Bot Studio — Pure Configuration Single-Page inside Paseo.
 *
 * Architectural boundary:
 *   - Paseo plugin UI focuses strictly on bot & channel configuration:
 *     1. 接入通道  2. Space 与模型  3. 人设与记忆  4. 安全与协作 (+ 独立危险区)
 *   - Operational consoles (schedules & run history, HEARTBEAT.md, memory browser/search,
 *     A2A tester/logs, capabilities/TOOLS.md, webhooks, health radar) live in Bot Console.
 */
import type { PluginClientContext, PluginScreenProps } from "@getpaseo/plugin/client";
import { useSubscription } from "@getpaseo/plugin/client";
import { Icon, Loading, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, Text, View, type LayoutChangeEvent } from "react-native";
import { CHANNEL_SPECS } from "../shared/channels.ts";
import type { Connection } from "../shared/config.ts";
import {
  botOpenChatRpc,
  choicesRpc,
  consoleInfoRpc,
  eventsSubscription,
  listRpc,
  saveRpc,
  spaceFilesGetRpc,
  type ConnectionView,
  type ImEvent,
} from "../shared/contracts.ts";
import { BotPatchQueue, type BotPatchUpdater } from "./bot-config-helpers.ts";
import { CreateBotView } from "./create-bot-view.tsx";
import { localizedError } from "./error-text.ts";
import { useImI18n } from "./i18n.ts";
import { buildConsoleDeepLink, openExternalLink, type ConsoleTabId } from "./open-url.ts";
import {
  CompactButton,
  DESKTOP_RAIL_MIN_WIDTH,
  RAIL_WIDTH,
  SHELL_MAX_WIDTH,
  StatusPill,
  tint,
} from "./primitives.tsx";
import { SectionChannel } from "./section-channel.tsx";
import { SectionMemory } from "./section-memory.tsx";
import { SectionSecurityOps } from "./section-security-ops.tsx";
import { SectionSpaceModel } from "./section-space-model.tsx";
import { statusText } from "./status.ts";

type SectionId = "channel" | "space" | "memory" | "security";

const RAIL_SECTIONS: readonly { id: SectionId; label: string; shortLabel: string }[] = [
  { id: "channel", label: "1. 接入通道", shortLabel: "1. 通道" },
  { id: "space", label: "2. Space 与模型", shortLabel: "2. 模型" },
  { id: "memory", label: "3. 人设与记忆", shortLabel: "3. 记忆" },
  { id: "security", label: "4. 安全与协作", shortLabel: "4. 安全" },
];

const SPACE_REFRESH_REASONS = new Set([
  "saved",
  "connected",
  "space_saved",
  "space_file_saved",
  "space_capabilities_saved",
  "config_rollback",
  "channel_bound",
  "channel_unbound",
]);

function replaceConnectionInListCache(
  prev: { channels: { channel: string; connections: ConnectionView[] }[]; internalBots: ConnectionView[] } | undefined,
  saved: Connection,
) {
  if (!prev) return prev;
  const patchList = (list: ConnectionView[]) =>
    list.map((item) => (item.config.id === saved.id ? { ...item, config: saved } : item));
  return {
    ...prev,
    channels: prev.channels.map((group) => ({ ...group, connections: patchList(group.connections) })),
    internalBots: patchList(prev.internalBots ?? []),
  };
}

export function ImScreen({
  theme,
  layout,
  navigation,
  client,
}: PluginScreenProps & { client: PluginClientContext }) {
  const { t } = useImI18n();
  const toast = useToast();
  const queryClient = useQueryClient();
  const { colors } = theme;

  const [containerWidth, setContainerWidth] = useState(layout.compact ? 390 : 1280);
  const compact = layout.compact || containerWidth < DESKTOP_RAIL_MIN_WIDTH;
  const showRail = !compact;

  const [selectedBotId, setSelectedBotId] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [activeSection, setActiveSection] = useState<SectionId>("channel");
  const [inFlightSaves, setInFlightSaves] = useState(0);
  const [openingChat, setOpeningChat] = useState(false);

  const scrollRef = useRef<{ scrollTo?: (opts: { y?: number; animated?: boolean }) => void } | null>(null);
  const sectionY = useRef<Partial<Record<SectionId, number>>>({});
  const patchQueueRef = useRef(new BotPatchQueue());

  const listQuery = useQuery({
    queryKey: ["paseo-bot-list"],
    queryFn: () => client.rpc(listRpc, {}),
  });

  const choicesQuery = useQuery({
    queryKey: ["paseo-bot-choices"],
    queryFn: () => client.rpc(choicesRpc, {}),
  });

  const consoleInfoQuery = useQuery({
    queryKey: ["paseo-bot-console-info"],
    queryFn: () => client.rpc(consoleInfoRpc, {}),
  });

  // Live event push from server: refresh bot config/status list without hammering memory overviews.
  const onLiveEvent = useCallback(
    (event?: ImEvent) => {
      void queryClient.invalidateQueries({ queryKey: ["paseo-bot-list"] });
      if (event?.reason && SPACE_REFRESH_REASONS.has(event.reason)) {
        void queryClient.invalidateQueries({ queryKey: ["bot-space-files"] });
      }
    },
    [queryClient],
  );
  useSubscription(eventsSubscription, {}, onLiveEvent);

  const allBots = useMemo<ConnectionView[]>(() => {
    const data = listQuery.data;
    if (!data) return [];
    const external = data.channels.flatMap((group) => group.connections);
    return [...external, ...(data.internalBots ?? [])].sort((a, b) =>
      a.config.name.localeCompare(b.config.name, "zh-CN"),
    );
  }, [listQuery.data]);

  const botsById = useMemo(() => new Map(allBots.map((b) => [b.config.id, b])), [allBots]);

  useEffect(() => {
    patchQueueRef.current.sync(allBots.map((b) => b.config));
  }, [allBots]);

  const activeBot = useMemo<ConnectionView | null>(() => {
    if (!allBots.length) return null;
    if (selectedBotId) {
      const found = botsById.get(selectedBotId);
      if (found) return found;
    }
    return allBots[0] ?? null;
  }, [allBots, botsById, selectedBotId]);

  useEffect(() => {
    if (activeBot && activeBot.config.id !== selectedBotId) {
      setSelectedBotId(activeBot.config.id);
    }
  }, [activeBot, selectedBotId]);

  const spaceQuery = useQuery({
    queryKey: ["bot-space-files", activeBot?.config.id, activeBot?.config.revision],
    enabled: Boolean(activeBot),
    queryFn: () => client.rpc(spaceFilesGetRpc, { id: activeBot!.config.id }),
  });

  const refreshAll = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: ["paseo-bot-list"] });
    void queryClient.invalidateQueries({ queryKey: ["paseo-bot-choices"] });
    void queryClient.invalidateQueries({ queryKey: ["bot-space-files"] });
  }, [queryClient]);

  const handlePatch = useCallback(
    async (patch: BotPatchUpdater, targetBotId?: string) => {
      const targetView = targetBotId ? botsById.get(targetBotId) : activeBot;
      if (!targetView) return;
      const botId = targetView.config.id;
      setInFlightSaves((n) => n + 1);
      try {
        const saved = await patchQueueRef.current.enqueue(
          botId,
          targetView.config,
          patch,
          (input) => client.rpc(saveRpc, input),
        );
        queryClient.setQueryData(["paseo-bot-list"], (prev: unknown) =>
          replaceConnectionInListCache(
            prev as { channels: { channel: string; connections: ConnectionView[] }[]; internalBots: ConnectionView[] } | undefined,
            saved,
          ),
        );
        toast.show("已保存", { variant: "success", durationMs: 1600 });
        void queryClient.invalidateQueries({ queryKey: ["paseo-bot-list"] });
        void queryClient.invalidateQueries({ queryKey: ["bot-space-files", botId] });
      } catch (cause) {
        toast.error(localizedError(t, cause));
        void queryClient.invalidateQueries({ queryKey: ["paseo-bot-list"] });
      } finally {
        setInFlightSaves((n) => Math.max(0, n - 1));
      }
    },
    [activeBot, botsById, client, queryClient, t, toast],
  );

  const handleOpenConsole = useCallback(
    async (tab?: ConsoleTabId) => {
      try {
        const info = consoleInfoQuery.data ?? (await client.rpc(consoleInfoRpc, {}));
        if (!info.enabled) {
          toast.error("内置 Bot Console 已在全局设置中关闭，请先启用后再打开。");
          return;
        }
        const url = buildConsoleDeepLink(info.openUrl, {
          botId: activeBot?.config.id ?? null,
          tab,
        });
        await openExternalLink(url);
      } catch (cause) {
        toast.error(localizedError(t, cause));
      }
    },
    [activeBot?.config.id, client, consoleInfoQuery.data, t, toast],
  );

  const handleOpenPaseoChat = async () => {
    if (!activeBot) return;
    if (!navigation?.openAgent) {
      toast.error("当前宿主不支持直接跳转对话");
      return;
    }
    setOpeningChat(true);
    try {
      const res = await client.rpc(botOpenChatRpc, { id: activeBot.config.id });
      navigation.openAgent({ agentId: res.agentId });
    } catch (cause) {
      toast.error(localizedError(t, cause));
    } finally {
      setOpeningChat(false);
    }
  };

  const scrollToSection = (id: SectionId) => {
    setActiveSection(id);
    const y = sectionY.current[id];
    if (typeof y === "number") {
      scrollRef.current?.scrollTo?.({ y: Math.max(0, y - 12), animated: true });
    }
  };

  const onRootLayout = (e: LayoutChangeEvent) => {
    const w = Math.round(e.nativeEvent.layout.width);
    if (w > 0 && Math.abs(w - containerWidth) > 8) {
      setContainerWidth(w);
    }
  };

  if (creating) {
    return (
      <View style={{ flex: 1, minHeight: 0 }} onLayout={onRootLayout}>
        <CreateBotView
          theme={theme}
          client={client}
          choices={choicesQuery.data ?? null}
          width={containerWidth}
          compact={compact}
          onCancel={() => setCreating(false)}
          onCreated={(botId) => {
            setCreating(false);
            setSelectedBotId(botId);
            refreshAll();
          }}
        />
      </View>
    );
  }

  return (
    <View style={{ flex: 1, minHeight: 0, backgroundColor: colors.surface0 }} onLayout={onRootLayout}>
      {/* =================================================================== */}
      {/* Unified Edge-Aligned Sticky Topbar (maxWidth: 1320)                 */}
      {/* =================================================================== */}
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
          {/* Left: Horizontally Scrollable Bot Switcher */}
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            style={{ flex: 1, minWidth: 0 }}
            contentContainerStyle={{ alignItems: "center", gap: 6, paddingVertical: 2 }}
          >
            {allBots.map((bot) => {
              const selected = activeBot?.config.id === bot.config.id;
              const st = statusText(bot);
              const dotColor =
                st.tone === "ok"
                  ? colors.statusSuccess
                  : st.tone === "warn"
                    ? colors.statusWarning
                    : colors.foregroundMuted;
              const chanTag =
                bot.config.channel === "internal" ? "仅站内" : CHANNEL_SPECS[bot.config.channel].title;
              return (
                <Pressable
                  key={bot.config.id}
                  onPress={() => setSelectedBotId(bot.config.id)}
                  accessibilityRole="tab"
                  accessibilityState={{ selected }}
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 7,
                    minHeight: compact ? 40 : 36,
                    paddingHorizontal: 12,
                    borderRadius: 8,
                    borderWidth: 1,
                    borderColor: selected ? tint(colors.accent, 0.45) : "transparent",
                    backgroundColor: selected ? tint(colors.accent, 0.14) : "transparent",
                  }}
                >
                  <View style={{ width: 7, height: 7, borderRadius: 999, backgroundColor: dotColor }} />
                  <Text
                    numberOfLines={1}
                    style={{
                      color: selected ? colors.foreground : colors.foregroundMuted,
                      fontSize: 14,
                      fontWeight: selected ? "600" : "500",
                    }}
                  >
                    {bot.config.name}
                  </Text>
                  {!compact ? <StatusPill theme={theme} label={chanTag} /> : null}
                </Pressable>
              );
            })}
            {!compact ? (
              <CompactButton
                theme={theme}
                label="新建机器人"
                icon="Plus"
                variant="quiet"
                compact={compact}
                onPress={() => setCreating(true)}
              />
            ) : null}
          </ScrollView>

          {/* Right: Compact Add + Settings Gear + Single Primary CTA */}
          <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexShrink: 0 }}>
            {compact ? (
              <Pressable
                onPress={() => setCreating(true)}
                accessibilityRole="button"
                accessibilityLabel="新建机器人"
                style={{
                  width: 40,
                  height: 40,
                  borderRadius: 8,
                  borderWidth: 1,
                  borderColor: colors.border,
                  backgroundColor: colors.surface1,
                  alignItems: "center",
                  justifyContent: "center",
                }}
              >
                <Icon name="Plus" size={16} color={colors.foreground} />
              </Pressable>
            ) : null}
            <Pressable
              onPress={() => void handleOpenConsole()}
              accessibilityRole="button"
              accessibilityLabel="打开 Bot Console 管理网页"
              style={{
                height: compact ? 40 : 36,
                paddingHorizontal: compact ? 10 : 12,
                borderRadius: 8,
                borderWidth: 1,
                borderColor: colors.border,
                backgroundColor: colors.surface1,
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "center",
                gap: 6,
              }}
            >
              <Icon name="ExternalLink" size={15} color={colors.foreground} />
              {!compact ? (
                <Text style={{ color: colors.foreground, fontSize: 13, fontWeight: "500" }}>管理网页</Text>
              ) : null}
            </Pressable>
            <Pressable
              onPress={() => client.openSettings("bot-settings")}
              accessibilityRole="button"
              accessibilityLabel="打开全局设置"
              style={{
                width: compact ? 40 : 36,
                height: compact ? 40 : 36,
                borderRadius: 8,
                borderWidth: 1,
                borderColor: colors.border,
                backgroundColor: colors.surface1,
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              <Icon name="Settings" size={16} color={colors.foregroundMuted} />
            </Pressable>
            {activeBot ? (
              <CompactButton
                theme={theme}
                label={compact ? "对话" : "在 Paseo 中对话"}
                icon="MessageSquare"
                variant="primary"
                loading={openingChat}
                compact={compact}
                onPress={() => void handleOpenPaseoChat()}
              />
            ) : null}
          </View>
        </View>
      </View>

      {/* =================================================================== */}
      {/* Main Body: Loading / Empty State / 1320px Edge-Aligned Rail + Stage */}
      {/* =================================================================== */}
      {listQuery.isLoading ? (
        <Loading />
      ) : listQuery.isError ? (
        <View style={{ flex: 1, alignItems: "center", justifyContent: "center", padding: 24, gap: 12 }}>
          <Text style={{ color: colors.statusDanger, fontSize: 14 }}>
            {localizedError(t, listQuery.error)}
          </Text>
          <CompactButton theme={theme} label="重试" onPress={refreshAll} />
        </View>
      ) : !activeBot ? (
        /* First-Time Empty State */
        <View style={{ flex: 1, alignItems: "center", justifyContent: "center", padding: 24 }}>
          <View
            style={{
              width: "100%",
              maxWidth: 520,
              padding: 28,
              borderRadius: 12,
              borderWidth: 1,
              borderColor: colors.border,
              backgroundColor: colors.surface1,
              alignItems: "center",
              gap: 12,
            }}
          >
            <Icon name="Bot" size={28} color={colors.accent} />
            <Text style={{ color: colors.foreground, fontSize: 18, fontWeight: "700" }}>
              创建你的第一个机器人
            </Text>
            <Text style={{ color: colors.foregroundMuted, fontSize: 14, textAlign: "center", lineHeight: 21 }}>
              一个 Space 即一个机器人：关联 Paseo 工作区与大脑预设，配置专属人设、长期记忆、安全护栏与外部 IM 通道。
            </Text>
            <View style={{ paddingTop: 6 }}>
              <CompactButton
                theme={theme}
                label="新建第一个机器人"
                icon="Plus"
                variant="primary"
                compact={compact}
                onPress={() => setCreating(true)}
              />
            </View>
          </View>
        </View>
      ) : (
        <View
          style={{
            flex: 1,
            minHeight: 0,
            width: "100%",
            maxWidth: SHELL_MAX_WIDTH,
            alignSelf: "center",
            flexDirection: showRail ? "row" : "column",
            paddingHorizontal: compact ? 12 : 28,
            gap: showRail ? 32 : 8,
          }}
        >
          {/* Left Sticky 208px Rail (Desktop) or Horizontal Anchor Strip (Mobile) */}
          {showRail ? (
            <View style={{ width: RAIL_WIDTH, paddingTop: 24, gap: 4 }}>
              {RAIL_SECTIONS.map((sec) => {
                const active = activeSection === sec.id;
                return (
                  <Pressable
                    key={sec.id}
                    onPress={() => scrollToSection(sec.id)}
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
                      {sec.label}
                    </Text>
                  </Pressable>
                );
              })}
              <View style={{ marginTop: 14, paddingTop: 12, paddingHorizontal: 12, borderTopWidth: 1, borderTopColor: colors.border, gap: 8 }}>
                <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>
                  {inFlightSaves > 0 ? "正在保存配置…" : "开关即时保存"}
                </Text>
                <CompactButton
                  theme={theme}
                  label="打开管理网页"
                  icon="ExternalLink"
                  variant="secondary"
                  compact={false}
                  onPress={() => void handleOpenConsole()}
                />
              </View>
            </View>
          ) : (
            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              style={{ flexGrow: 0, borderBottomWidth: 1, borderBottomColor: colors.border }}
              contentContainerStyle={{ paddingVertical: 8, gap: 6 }}
            >
              {RAIL_SECTIONS.map((sec) => {
                const active = activeSection === sec.id;
                return (
                  <Pressable
                    key={sec.id}
                    onPress={() => scrollToSection(sec.id)}
                    style={{
                      minHeight: 40,
                      paddingHorizontal: 12,
                      borderRadius: 8,
                      justifyContent: "center",
                      backgroundColor: active ? tint(colors.accent, 0.14) : "transparent",
                    }}
                  >
                    <Text style={{ color: active ? colors.foreground : colors.foregroundMuted, fontSize: 13, fontWeight: active ? "600" : "500" }}>
                      {sec.shortLabel}
                    </Text>
                  </Pressable>
                );
              })}
            </ScrollView>
          )}

          {/* Wide Fluid Configuration Stage */}
          <ScrollView
            ref={scrollRef as never}
            style={{ flex: 1, minWidth: 0 }}
            contentContainerStyle={{ paddingTop: compact ? 12 : 24, paddingBottom: 80 }}
            scrollEventThrottle={80}
            onScroll={(e: { nativeEvent?: { contentOffset?: { y?: number } } }) => {
              const y = e?.nativeEvent?.contentOffset?.y;
              if (typeof y !== "number") return;
              const cursor = y + 88;
              const ordered: SectionId[] = ["security", "memory", "space", "channel"];
              for (const secId of ordered) {
                const top = sectionY.current[secId];
                if (typeof top === "number" && cursor >= top) {
                  setActiveSection((prev) => (prev === secId ? prev : secId));
                  break;
                }
              }
            }}
          >
            <View style={{ gap: 24 }}>
              <SectionChannel
                theme={theme}
                client={client}
                view={activeBot}
                compact={compact}
                onPatch={handlePatch}
                onRefresh={refreshAll}
                onLayout={(e) => {
                  sectionY.current.channel = e.nativeEvent.layout.y;
                }}
              />
              <SectionSpaceModel
                theme={theme}
                view={activeBot}
                choices={choicesQuery.data ?? null}
                compact={compact}
                onPatch={handlePatch}
                onLayout={(e) => {
                  sectionY.current.space = e.nativeEvent.layout.y;
                }}
              />
              <SectionMemory
                theme={theme}
                client={client}
                view={activeBot}
                spaceData={spaceQuery.data}
                compact={compact}
                onPatch={handlePatch}
                onRefresh={refreshAll}
                onOpenGlobalSettings={() => client.openSettings("bot-settings")}
                onOpenConsole={() => void handleOpenConsole("memory")}
                onLayout={(e) => {
                  sectionY.current.memory = e.nativeEvent.layout.y;
                }}
              />
              <SectionSecurityOps
                theme={theme}
                client={client}
                view={activeBot}
                compact={compact}
                onPatch={handlePatch}
                onOpenConsole={(tab) => void handleOpenConsole(tab)}
                onDeleted={() => {
                  setSelectedBotId(null);
                  refreshAll();
                }}
                onLayout={(e) => {
                  sectionY.current.security = e.nativeEvent.layout.y;
                }}
              />
            </View>
          </ScrollView>
        </View>
      )}
    </View>
  );
}
