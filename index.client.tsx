import {
  useWorkspace,
  type PluginClientContext,
  type PluginSidebarItemProps,
  type PluginWorkspaceRowBadgeItemProps,
} from "@getpaseo/plugin/client";
import * as PaseoUi from "@getpaseo/plugin/client/ui";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ImI18nProvider } from "./client/i18n-provider.tsx";
import { imMessages, useImI18n } from "./client/i18n.ts";
import { BOT_BADGE_SVG, BOT_SIDEBAR_SVG } from "./client/logo.ts";
import { ImScreen } from "./client/screen.tsx";
import { ImLanguageScreen, ImSettingsScreen } from "./client/settings-screen.tsx";

const botQueryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: 1,
      refetchOnWindowFocus: false,
    },
  },
});

function BotSidebarItem(props: PluginSidebarItemProps) {
  const { t } = useImI18n();
  const SidebarRow = PaseoUi.SidebarRow;
  return (
    <SidebarRow
      icon={{ svg: BOT_SIDEBAR_SVG }}
      label={t("nav.title")}
      active={props.currentScreen?.screenId === "bots"}
      onPress={() => props.openScreen({ screenId: "bots" })}
    />
  );
}

function BotManagedWorkspaceBadge(props: PluginWorkspaceRowBadgeItemProps) {
  const WorkspaceRowBadge = PaseoUi.WorkspaceRowBadge;
  const isManaged = useWorkspace(props.workspaceId, (ws) => {
    const meta = (ws as { metadata?: Record<string, unknown> | null }).metadata;
    return meta?.["paseo.notify.owner"] === "paseo-bot";
  });
  const { t } = useImI18n();
  if (!isManaged || typeof WorkspaceRowBadge !== "function") return null;
  return <WorkspaceRowBadge icon={{ svg: BOT_BADGE_SVG }} label={t("status.botManaged")} tone="info" />;
}

export default function contribute(client: PluginClientContext) {
  const supportsWorkspaceRowBadge =
    typeof client.addWorkspaceRowBadgeItem === "function" && typeof PaseoUi.WorkspaceRowBadge === "function";

  const removers = [
    client.addScreen({
      id: "bots",
      title: imMessages.message("nav.title"),
      Component: (props) => (
        <QueryClientProvider client={botQueryClient}>
          <ImI18nProvider>
            <ImScreen {...props} client={client} />
          </ImI18nProvider>
        </QueryClientProvider>
      ),
    }),
    client.addSidebarHeaderItem({
      id: "bots",
      title: imMessages.message("nav.title"),
      Component: (props) => (
        <ImI18nProvider>
          <BotSidebarItem {...props} />
        </ImI18nProvider>
      ),
    }),
    client.addSettingsScreen({
      id: "bot-settings",
      title: imMessages.message("settings.title"),
      icon: "Settings",
      Component: (props) => (
        <QueryClientProvider client={botQueryClient}>
          <ImI18nProvider>
            <ImSettingsScreen {...props} client={client} />
          </ImI18nProvider>
        </QueryClientProvider>
      ),
    }),
    client.addSettingsScreen({
      id: "bot-language",
      title: imMessages.message("language.title"),
      icon: "Languages",
      Component: (props) => (
        <ImI18nProvider>
          <ImLanguageScreen {...props} />
        </ImI18nProvider>
      ),
    }),
    client.addCommandCenterItem({
      id: "bots",
      title: imMessages.message("nav.commandTitle"),
      icon: { svg: BOT_BADGE_SVG },
      context: "global",
      keywords: [
        "bot",
        "bots",
        "机器人",
        "space",
        "memory",
        "记忆",
        "定时",
        "a2a",
        "协作",
        "im",
        "feishu",
        "飞书",
        "wechat",
        "weixin",
        "微信",
        "qq",
        "yach",
        "知音楼",
        "zhiyinlou",
      ],
      onSelect: (context) => context.openScreen({ screenId: "bots" }),
    }),
    client.addCommandCenterItem({
      id: "bot-settings",
      title: imMessages.message("settings.title"),
      icon: "Settings",
      context: "global",
      keywords: ["bot", "bots", "settings", "配置", "设置", "机器人", "im"],
      onSelect: (context) => context.openSettings("bot-settings"),
    }),
    ...(supportsWorkspaceRowBadge
      ? [
          client.addWorkspaceRowBadgeItem({
            id: "bot-managed",
            title: imMessages.message("status.botManaged"),
            icon: { svg: BOT_BADGE_SVG },
            Component: (props) => (
              <ImI18nProvider>
                <BotManagedWorkspaceBadge {...props} />
              </ImI18nProvider>
            ),
          }),
        ]
      : []),
  ];
  return () => {
    for (const remove of removers) remove();
  };
}
