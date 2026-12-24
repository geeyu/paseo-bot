import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { PaseoApi } from "./paseo-types.ts";

/** choices RPC 的纯映射：projects、agentProfiles、workspaces、providers → 选择器模型。
 * 不可用/无模型的 provider 不进选择器（验收期发现 Muse 空模型项导致"随机选到不可用模型"）。 */

export interface ProjectChoice {
  id: string;
  name: string;
  path: string;
  kind: string;
}

export interface AgentProfileChoice {
  id: string;
  name: string;
  provider: string;
  model: string | null;
  modeId: string | null;
  thinkingOptionId: string | null;
  systemPrompt: string | null;
  notes: string | null;
}

export interface WorkspaceChoice {
  id: string;
  name: string;
  projectId: string | null;
  projectName: string | null;
  branch: string | null;
  directory: string | null;
}

export interface ProviderChoice {
  id: string;
  label: string;
  models: { id: string; label: string; modes: { id: string; label: string }[]; thinking: { id: string; label: string }[] }[];
}

interface ProviderEntryLike {
  provider?: string;
  label?: string;
  enabled?: boolean;
  status?: string;
  models?: unknown[];
  modes?: { id?: string; label?: string }[] | null;
}

interface RawAgentProfile {
  id?: string;
  name?: string;
  provider?: string;
  model?: string | null;
  modeId?: string | null;
  thinkingOptionId?: string | null;
  systemPrompt?: string | null;
  notes?: string | null;
  description?: string | null;
}

export function extractAgentProfiles(raw: unknown): AgentProfileChoice[] {
  const container = raw as { daemon?: { agentProfiles?: unknown }; agentProfiles?: unknown } | null;
  const list = container?.daemon?.agentProfiles ?? container?.agentProfiles;
  if (!Array.isArray(list)) return [];
  return list.flatMap((entry) => {
    const profile = entry as RawAgentProfile | null;
    if (!profile || typeof profile.id !== "string" || !profile.id.trim()) return [];
    if (typeof profile.provider !== "string" || !profile.provider.trim()) return [];
    const notes =
      typeof profile.notes === "string" && profile.notes.trim()
        ? profile.notes.trim()
        : typeof profile.description === "string" && profile.description.trim()
          ? profile.description.trim()
          : null;
    return [
      {
        id: profile.id.trim(),
        name: typeof profile.name === "string" && profile.name.trim() ? profile.name.trim() : profile.id.trim(),
        provider: profile.provider.trim(),
        model: typeof profile.model === "string" && profile.model.trim() ? profile.model.trim() : null,
        modeId: typeof profile.modeId === "string" && profile.modeId.trim() ? profile.modeId.trim() : null,
        thinkingOptionId:
          typeof profile.thinkingOptionId === "string" && profile.thinkingOptionId.trim()
            ? profile.thinkingOptionId.trim()
            : null,
        systemPrompt:
          typeof profile.systemPrompt === "string" && profile.systemPrompt.trim() ? profile.systemPrompt.trim() : null,
        notes,
      },
    ];
  });
}

/** Read Paseo daemon's configured `agentProfiles` (config RPC first, on-disk config.json fallback). */
export async function readAgentProfiles(api: Pick<PaseoApi, "config">, home?: string): Promise<AgentProfileChoice[]> {
  let profiles: AgentProfileChoice[] = [];
  try {
    const res = await api.config?.get?.();
    profiles = extractAgentProfiles(res?.config);
  } catch {
    // Older daemons or transient config RPC errors fall back to config.json below.
  }
  if (!profiles.length && home) {
    try {
      const disk = JSON.parse(await readFile(join(home, "config.json"), "utf8")) as unknown;
      profiles = extractAgentProfiles(disk);
    } catch {
      // No disk config available.
    }
  }
  return profiles;
}

export function mapProjectChoices(
  projectEntries: unknown[],
  options?: { filterExisting?: boolean; existsFn?: (path: string) => boolean },
): ProjectChoice[] {
  const checkExists = options?.filterExisting ? (options.existsFn ?? existsSync) : null;
  const seen = new Set<string>();
  const out: ProjectChoice[] = [];
  for (const entry of projectEntries) {
    const record = entry as {
      projectId?: string;
      projectDisplayName?: string | null;
      projectCustomName?: string | null;
      projectRootPath?: string | null;
      projectKind?: string | null;
    };
    const id = record.projectId?.trim();
    const path = record.projectRootPath?.trim();
    if (!id || !path || seen.has(id)) continue;
    if (checkExists && !checkExists(path)) continue;
    seen.add(id);
    const name = record.projectCustomName?.trim() || record.projectDisplayName?.trim() || id;
    out.push({
      id,
      name,
      path,
      kind: record.projectKind?.trim() || "directory",
    });
  }
  return out;
}

export function mapWorkspaceChoices(workspaceEntries: unknown[]): WorkspaceChoice[] {
  return workspaceEntries.flatMap((entry) => {
    const workspace = entry as {
      id?: string;
      name?: string | null;
      title?: string | null;
      projectId?: string | null;
      projectDisplayName?: string | null;
      branch?: string | null;
      workspaceDirectory?: string | null;
      archivingAt?: string | null;
    };
    if (!workspace.id || workspace.archivingAt) return [];
    return [
      {
        id: workspace.id,
        name: workspace.name?.trim() || workspace.title?.trim() || workspace.id,
        projectId: workspace.projectId ?? null,
        projectName: workspace.projectDisplayName ?? null,
        branch: workspace.branch ?? null,
        directory: workspace.workspaceDirectory ?? null,
      },
    ];
  });
}

export function mapProviderChoices(providerEntries: unknown[]): ProviderChoice[] {
  return providerEntries.flatMap((entry) => {
    const provider = entry as ProviderEntryLike;
    if (!provider.provider) return [];
    const models = (provider.models ?? []).flatMap((model) => {
      const record = model as {
        model?: string;
        id?: string;
        label?: string;
        isSelectable?: boolean;
        modes?: { id?: string; label?: string }[] | null;
        thinkingOptions?: { id?: string; label?: string }[] | null;
      };
      if (record.isSelectable === false) return [];
      const id = record.model ?? record.id;
      if (!id) return [];
      const modes = (record.modes ?? provider.modes ?? []).flatMap((mode) =>
        mode.id ? [{ id: mode.id, label: mode.label ?? mode.id }] : [],
      );
      const thinking = (record.thinkingOptions ?? []).flatMap((option) =>
        option.id ? [{ id: option.id, label: option.label ?? option.id }] : [],
      );
      return [{ id, label: record.label ?? id, modes, thinking }];
    });
    // 不可用/无模型的 provider（如未配置的插件 provider）不进选择器
    if (!models.length) return [];
    return [
      {
        id: provider.provider,
        label: provider.label ?? provider.provider,
        models,
      },
    ];
  });
}
