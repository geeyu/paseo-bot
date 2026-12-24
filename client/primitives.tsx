/**
 * Minimal Paseo 0.22 native glue helpers.
 * All core settings controls (SettingsSection, SettingsCard, SettingsRow, SettingsSwitch,
 * SettingsSelect, SettingsInput, SettingsAction, Modal, Loading, Icon, ProviderIcon, useToast)
 * are imported directly from `@getpaseo/plugin/client/ui` — zero hand-rolled UI kit.
 */
import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { Icon, TextInput } from "@getpaseo/plugin/client/ui";
import { colord } from "colord";
import { useMemo, useState, type ReactNode } from "react";
import { ActivityIndicator, Pressable, ScrollView, Text, View, type TextStyle } from "react-native";
import type { Choices } from "../shared/contracts.ts";
import type { Target } from "../shared/config.ts";
import { createOptionSearch, type SearchableOption } from "./fuzzy-search.ts";

export type Theme = PluginSurfaceProps["theme"];

export const SHELL_MAX_WIDTH = 1320;
export const RAIL_WIDTH = 208;
export const DESKTOP_RAIL_MIN_WIDTH = 860;

export function tint(hex: string, alpha: number): string {
  return colord(hex).alpha(alpha).toRgbString();
}

/** Shared input styling for multiline editors & compact inline search bars (single-line settings rows use Paseo native SettingsInput). */
export function fieldInputStyle(
  theme: Theme,
  compact: boolean,
  options?: { surface?: "surface0" | "surface1"; multiline?: boolean; minHeight?: number },
): TextStyle {
  const { colors } = theme;
  return {
    color: colors.foreground,
    backgroundColor: options?.surface === "surface1" ? colors.surface1 : colors.surface0,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: 8,
    paddingHorizontal: options?.multiline ? 12 : 10,
    paddingVertical: options?.multiline ? 10 : compact ? 10 : 7,
    fontSize: compact ? 16 : 13,
    ...(options?.multiline
      ? {
          minHeight: options.minHeight ?? 88,
          lineHeight: 20,
          textAlignVertical: "top" as const,
        }
      : {}),
  };
}

export function CompactButton({
  theme,
  label,
  icon,
  variant = "secondary",
  disabled,
  loading,
  minWidth,
  compact,
  onPress,
}: {
  theme: Theme;
  label: string;
  icon?: string;
  variant?: "primary" | "secondary" | "quiet" | "danger";
  disabled?: boolean;
  loading?: boolean;
  minWidth?: number;
  compact?: boolean;
  onPress: () => void;
}) {
  const { colors } = theme;
  const bg =
    variant === "primary"
      ? colors.accent
      : variant === "danger"
        ? tint(colors.statusDanger, 0.14)
        : variant === "quiet"
          ? "transparent"
          : colors.surface1;
  const borderColor =
    variant === "primary"
      ? colors.accent
      : variant === "danger"
        ? tint(colors.statusDanger, 0.42)
        : variant === "quiet"
          ? "transparent"
          : colors.border;
  const fg =
    variant === "primary"
      ? colors.accentForeground
      : variant === "danger"
        ? colors.statusDanger
        : colors.foreground;

  return (
    <Pressable
      disabled={disabled || loading}
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={label}
      style={({ pressed }) => ({
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "center",
        gap: 6,
        minHeight: compact ? 44 : 36,
        minWidth,
        paddingHorizontal: variant === "quiet" ? 10 : 13,
        borderRadius: 8,
        borderWidth: 1,
        borderColor,
        backgroundColor: pressed && !disabled ? tint(colors.foreground, 0.06) : bg,
        opacity: disabled || loading ? 0.55 : 1,
      })}
    >
      {loading ? (
        <ActivityIndicator size="small" color={fg} />
      ) : icon ? (
        <Icon name={icon} size={15} color={fg} />
      ) : null}
      <Text style={{ color: fg, fontSize: 13, fontWeight: variant === "primary" ? "600" : "500" }} numberOfLines={1}>
        {label}
      </Text>
    </Pressable>
  );
}

export function StatusPill({
  theme,
  label,
  tone = "neutral",
  dot,
}: {
  theme: Theme;
  label: string;
  tone?: "ok" | "warn" | "danger" | "neutral";
  dot?: boolean;
}) {
  const { colors } = theme;
  const base =
    tone === "ok"
      ? colors.statusSuccess
      : tone === "warn"
        ? colors.statusWarning
        : tone === "danger"
          ? colors.statusDanger
          : colors.foregroundMuted;
  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 5,
        height: 24,
        maxWidth: "100%",
        paddingHorizontal: 8,
        borderRadius: 6,
        borderWidth: 1,
        borderColor: tone === "neutral" ? colors.border : tint(base, 0.35),
        backgroundColor: tone === "neutral" ? colors.surface2 : tint(base, 0.14),
      }}
    >
      {dot ? <View style={{ width: 6, height: 6, borderRadius: 999, backgroundColor: base, flexShrink: 0 }} /> : null}
      <Text style={{ color: tone === "neutral" ? colors.foregroundMuted : base, fontSize: 12, fontWeight: "500", flexShrink: 1 }} numberOfLines={1}>
        {label}
      </Text>
    </View>
  );
}

export function ChipRow<T extends string>({
  theme,
  options,
  value,
  compact,
  onChange,
}: {
  theme: Theme;
  options: readonly { value: T; label: string }[];
  value: T;
  compact?: boolean;
  onChange: (next: T) => void;
}) {
  const { colors } = theme;
  return (
    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
      {options.map((opt) => {
        const active = opt.value === value;
        return (
          <Pressable
            key={opt.value}
            onPress={() => onChange(opt.value)}
            accessibilityRole="button"
            accessibilityState={{ selected: active }}
            style={{
              minHeight: compact ? 44 : 34,
              paddingHorizontal: 12,
              borderRadius: 8,
              borderWidth: 1,
              borderColor: active ? colors.accent : colors.border,
              backgroundColor: active ? tint(colors.accent, 0.14) : colors.surface1,
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <Text style={{ color: colors.foreground, fontSize: 13, fontWeight: active ? "600" : "500" }}>
              {opt.label}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}

export function DisclosureTrigger({
  theme,
  open,
  label,
  onToggle,
}: {
  theme: Theme;
  open: boolean;
  label: string;
  onToggle: () => void;
}) {
  return (
    <Pressable
      onPress={onToggle}
      accessibilityRole="button"
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 6,
        paddingVertical: 10,
        paddingHorizontal: 16,
      }}
    >
      <Icon name={open ? "ChevronDown" : "ChevronRight"} size={14} color={theme.colors.foregroundMuted} />
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13, fontWeight: "500" }}>{label}</Text>
    </Pressable>
  );
}

/**
 * Inline searchable dropdown powered by `fuse.js` (zero nested modals).
 * Renders a generous trigger aligned to the wide settings stage and expands
 * an inline searchable option list directly beneath it.
 */
export function InlineCombobox<T extends SearchableOption>({
  theme,
  options,
  value,
  placeholder,
  searchPlaceholder = "搜索名称或路径…",
  emptyText = "未找到匹配项",
  compact,
  fullWidth,
  renderLeading,
  onSelect,
}: {
  theme: Theme;
  options: readonly T[];
  value: string | null;
  placeholder: string;
  searchPlaceholder?: string;
  emptyText?: string;
  compact?: boolean;
  fullWidth?: boolean;
  renderLeading?: (option: T) => ReactNode;
  onSelect: (option: T) => void;
}) {
  const { colors } = theme;
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const search = useMemo(() => createOptionSearch(options), [options]);
  const filtered = useMemo(() => search(query), [search, query]);
  const selected = useMemo(() => options.find((opt) => opt.value === value) ?? null, [options, value]);

  // Group filtered options while preserving order
  const groups = useMemo(() => {
    const map = new Map<string, T[]>();
    for (const item of filtered) {
      const key = item.group ?? "";
      const bucket = map.get(key);
      if (bucket) bucket.push(item);
      else map.set(key, [item]);
    }
    return [...map.entries()];
  }, [filtered]);

  return (
    <View style={{ width: fullWidth || compact ? "100%" : 420, maxWidth: "100%", gap: 6 }}>
      <Pressable
        onPress={() => {
          setOpen((prev) => !prev);
          if (open) setQuery("");
        }}
        accessibilityRole="button"
        style={{
          minHeight: compact ? 46 : 44,
          paddingHorizontal: 12,
          paddingVertical: 6,
          borderRadius: 8,
          borderWidth: 1,
          borderColor: open ? colors.accent : colors.border,
          backgroundColor: colors.surface1,
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 10,
        }}
      >
        <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            {selected && renderLeading ? renderLeading(selected) : null}
            <Text
              numberOfLines={1}
              style={{
                color: selected ? colors.foreground : colors.foregroundMuted,
                fontSize: 14,
                fontWeight: selected ? "500" : "400",
                flexShrink: 1,
              }}
            >
              {selected ? selected.label : placeholder}
            </Text>
            {selected?.badge ? <StatusPill theme={theme} label={selected.badge} /> : null}
          </View>
          {selected?.description ? (
            <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: 12 }}>
              {selected.description}
            </Text>
          ) : null}
        </View>
        <Icon name={open ? "ChevronUp" : "ChevronsUpDown"} size={15} color={colors.foregroundMuted} />
      </Pressable>

      {open ? (
        <View
          style={{
            borderRadius: 10,
            borderWidth: 1,
            borderColor: colors.border,
            backgroundColor: colors.surface1,
            overflow: "hidden",
          }}
        >
          <View style={{ padding: 8, borderBottomWidth: 1, borderBottomColor: colors.border }}>
            <TextInput
              value={query}
              onChangeText={setQuery}
              placeholder={searchPlaceholder}
              placeholderTextColor={colors.foregroundMuted}
              autoFocus
              style={[fieldInputStyle(theme, Boolean(compact)), { borderRadius: 6 }]}
            />
          </View>
          <ScrollView style={{ maxHeight: 280 }} contentContainerStyle={{ padding: 6, gap: 2 }} nestedScrollEnabled>
            {filtered.length === 0 ? (
              <Text style={{ color: colors.foregroundMuted, fontSize: 13, padding: 12, textAlign: "center" }}>
                {emptyText}
              </Text>
            ) : (
              groups.map(([groupName, items]) => (
                <View key={groupName || "__default"} style={{ gap: 2 }}>
                  {groupName ? (
                    <Text
                      style={{
                        color: colors.foregroundMuted,
                        fontSize: 12,
                        fontWeight: "600",
                        paddingHorizontal: 8,
                        paddingTop: 6,
                        paddingBottom: 2,
                      }}
                    >
                      {groupName}
                    </Text>
                  ) : null}
                  {items.map((item) => {
                    const isSelected = item.value === value;
                    return (
                      <Pressable
                        key={item.value}
                        onPress={() => {
                          onSelect(item);
                          setOpen(false);
                          setQuery("");
                        }}
                        style={({ pressed }) => ({
                          flexDirection: "row",
                          alignItems: "center",
                          justifyContent: "space-between",
                          gap: 8,
                          paddingHorizontal: 10,
                          paddingVertical: compact ? 10 : 8,
                          borderRadius: 6,
                          backgroundColor: isSelected
                            ? tint(colors.accent, 0.14)
                            : pressed
                              ? tint(colors.foreground, 0.05)
                              : "transparent",
                        })}
                      >
                        <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                            {renderLeading ? renderLeading(item) : null}
                            <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: 13, fontWeight: isSelected ? "600" : "500", flexShrink: 1 }}>
                              {item.label}
                            </Text>
                            {item.badge ? <StatusPill theme={theme} label={item.badge} /> : null}
                          </View>
                          {item.description ? (
                            <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: 12 }}>
                              {item.description}
                            </Text>
                          ) : null}
                        </View>
                        {isSelected ? <Icon name="Check" size={15} color={colors.accent} /> : null}
                      </Pressable>
                    );
                  })}
                </View>
              ))
            )}
          </ScrollView>
        </View>
      ) : null}
    </View>
  );
}

/** Shared helpers to map Paseo workspaces/projects/agent profiles into InlineCombobox options. */
export interface SpaceOption extends SearchableOption {
  kind: "workspace" | "project";
  id: string;
  directory?: string;
}

export function buildSpaceOptions(choices: Choices | null): SpaceOption[] {
  if (!choices) return [];
  const options: SpaceOption[] = [];
  for (const ws of choices.workspaces) {
    options.push({
      value: `workspace:${ws.id}`,
      kind: "workspace",
      id: ws.id,
      label: ws.name,
      badge: "工作区",
      group: "Paseo 工作区",
      description: ws.directory || ws.projectName || ws.branch || ws.id,
      directory: ws.directory ?? undefined,
      keywords: [ws.name, ws.projectName, ws.branch, ws.directory].filter(Boolean).join(" "),
    });
  }
  for (const proj of choices.projects) {
    options.push({
      value: `project:${proj.id}`,
      kind: "project",
      id: proj.id,
      label: proj.name,
      badge: proj.kind === "git" ? "Git 项目" : "项目",
      group: "Paseo 项目",
      description: proj.path,
      directory: proj.path,
      keywords: [proj.name, proj.path, proj.kind].filter(Boolean).join(" "),
    });
  }
  return options;
}

export function selectedSpaceOptionValue(target: Target | null, choices: Choices | null): string | null {
  if (!target) return null;
  if (target.kind === "workspace") return `workspace:${target.workspaceId}`;
  if (target.kind === "project") return `project:${target.projectId}`;
  if (target.kind === "space" && choices) {
    const matchWs = choices.workspaces.find((ws) => ws.directory && ws.directory === target.path);
    if (matchWs) return `workspace:${matchWs.id}`;
    const matchProj = choices.projects.find((p) => p.path === target.path);
    if (matchProj) return `project:${matchProj.id}`;
  }
  return null;
}

export interface BrainOption extends SearchableOption {
  providerId: string;
  providerSpec: string;
  agentProfileId?: string;
  modeId?: string;
  thinkingOptionId?: string;
  systemPrompt?: string;
}

export function buildBrainOptions(choices: Choices | null): BrainOption[] {
  if (!choices) return [];
  const options: BrainOption[] = [];
  for (const prof of choices.agentProfiles) {
    const providerEntry = choices.providers.find((p) => p.id === prof.provider);
    const resolvedModel = prof.model || providerEntry?.models[0]?.id || "default";
    const providerSpec = `${prof.provider}/${resolvedModel}`;
    options.push({
      value: `profile:${prof.id}`,
      label: prof.name,
      badge: "大脑预设",
      group: "Paseo 大脑预设",
      description: [prof.model ? providerSpec : `${prof.provider}（默认模型）`, prof.modeId, prof.thinkingOptionId]
        .filter(Boolean)
        .join(" / "),
      providerId: prof.provider,
      providerSpec,
      agentProfileId: prof.id,
      modeId: prof.modeId ?? undefined,
      thinkingOptionId: prof.thinkingOptionId ?? undefined,
      systemPrompt: prof.systemPrompt ?? undefined,
      keywords: [prof.name, prof.provider, prof.model, prof.notes].filter(Boolean).join(" "),
    });
  }
  for (const prov of choices.providers) {
    for (const model of prov.models) {
      const spec = `${prov.id}/${model.id}`;
      options.push({
        value: `model:${spec}`,
        label: `${prov.label} · ${model.label}`,
        badge: "模型",
        group: prov.label,
        description: spec,
        providerId: prov.id,
        providerSpec: spec,
        keywords: `${prov.label} ${prov.id} ${model.label} ${model.id}`,
      });
    }
  }
  return options;
}

export function selectedBrainOptionValue(target: Target | null): string | null {
  if (!target || target.kind === "agent") return null;
  if (target.profile.agentProfileId) return `profile:${target.profile.agentProfileId}`;
  return target.profile.provider ? `model:${target.profile.provider}` : null;
}

export const ROLE_TEMPLATES = [
  {
    id: "general",
    label: "个人全能管家",
    role: "个人全能管家",
    description: "统筹日程提醒、跨渠道消息沟通与长期记忆整理。",
    skills: ["记忆管理", "日程提醒", "信息检索"],
  },
  {
    id: "engineer",
    label: "代码研发专家",
    role: "代码研发专家",
    description: "围绕当前 Space 代码库进行架构审查、Bug 定位与自动化验证。",
    skills: ["代码审查", "问题排查", "架构重构"],
  },
  {
    id: "ops",
    label: "运营巡检助手",
    role: "运营巡检助手",
    description: "负责定时巡检、异常追踪汇总与多机器人协作汇报。",
    skills: ["定时巡检", "异常汇总", "跨机器人协作"],
  },
] as const;
