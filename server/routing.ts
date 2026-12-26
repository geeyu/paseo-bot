import { createHash } from "node:crypto";
import { basename, resolve } from "node:path";
import type { PaseoApi } from "./paseo-types.ts";
import type { Connection, Target } from "../shared/config.ts";
import { resolveBotConfig } from "../shared/config.ts";
import { UserFacingError } from "../shared/errors.ts";
import { refreshLinkedAgent } from "./agents.ts";
import { buildSessionMemoryContext, ensureSpaceScaffold } from "./memory.ts";
import type { StateStore } from "./state-store.ts";

export const CONNECTION_LABEL = "im/connection";
export const CONVERSATION_LABEL = "im/conversation";
export const TARGET_CHAT_LABEL = "im/target-chat";
export const SPACE_LABEL = "im/space";
export const A2A_TRACE_LABEL = "im/a2a-trace";
export const POLICY_PROFILE_LABEL = "im/policy-profile";
export const PASEO_ROLE_LABEL = "paseo.role";
export const BOT_WORKSPACE_KIND_META_KEY = "paseo-bot.kind";
export const OWNER_MAIN_CONVERSATION_KEY = "owner:main";

/** Compute a stable fingerprint strictly over Agent-affecting config fields
 * (provider/model/mode/thinking/systemPrompt/toolPolicy/spacePath/target identity).
 * Changes to channel credentials, callbacks, policy, or name leave this fingerprint
 * untouched so shared owner sessions are never needlessly destroyed and recreated. */
export function computeAgentConfigFingerprint(
  config: Connection,
  target: Target,
  effectiveSpacePath: string | null,
): string {
  const botCfg = resolveBotConfig(config.bot);
  const targetDescriptor =
    target.kind === "agent"
      ? { kind: "agent", agentId: target.agentId }
      : target.kind === "space"
        ? { kind: "space", path: resolve(target.path), profile: target.profile }
        : target.kind === "project"
          ? {
              kind: "project",
              projectId: target.projectId,
              workspaceMode: target.workspaceMode,
              profile: target.profile,
            }
          : { kind: "workspace", workspaceId: target.workspaceId, profile: target.profile };

  return createHash("sha256")
    .update(
      JSON.stringify({
        target: targetDescriptor,
        spacePath: effectiveSpacePath ? resolve(effectiveSpacePath) : null,
        toolPolicy: botCfg.toolPolicy,
        identity: botCfg.identity,
        memory: {
          enabled: botCfg.memory.enabled,
          backend: botCfg.memory.backend,
          inheritShared: botCfg.memory.inheritShared,
        },
        knowledge: botCfg.knowledge,
      }),
    )
    .digest("hex")
    .slice(0, 16);
}

/** Resolve canonical conversation key: when `unifiedOwnerSession` is enabled,
 * Paseo UI chat (`playground:main`) and authorized owner DMs map to `"owner:main"`,
 * sharing one persistent butler agent while keeping every group chat and every
 * unrecognized DM sender strictly isolated (Fail-Closed). */
export function resolveCanonicalConversationKey(
  config: Connection,
  input: {
    kind: "ui" | "dm" | "group";
    rawConversationKey: string;
    senderId?: string | null;
    ownerId?: string | null;
  },
): string {
  if (input.kind === "group") return input.rawConversationKey;
  const botCfg = resolveBotConfig(config.bot);
  if (!botCfg.unifiedOwnerSession) return input.rawConversationKey;
  if (input.kind === "ui") return OWNER_MAIN_CONVERSATION_KEY;

  // DM: Fail-Closed security boundary — unify ONLY when the sender explicitly matches
  // a configured operator OR the paired ownerId. Never fall back to owner:main for strangers.
  const sender = input.senderId?.trim() || "";
  if (!sender) return input.rawConversationKey;
  const operators = config.policy.operators.map((op) => op.trim()).filter(Boolean);
  if (operators.includes(sender)) {
    return OWNER_MAIN_CONVERSATION_KEY;
  }
  const pairedOwner = input.ownerId?.trim();
  if (pairedOwner && pairedOwner === sender) {
    return OWNER_MAIN_CONVERSATION_KEY;
  }
  return input.rawConversationKey;
}

export interface PrepareResult {
  agentId: string;
  context: string;
}

export interface PrepareOptions {
  background?: boolean;
  extraLabels?: Record<string, string>;
  persistConversation?: boolean;
  openVikingApiKey?: string;
  hasMediaPublisher?: boolean;
}

export interface RouterOptions {
  log?: (level: "info" | "warn" | "error", message: string) => void;
  hasMediaPublisher?: boolean | (() => boolean);
}

/** Resolve effective routing target: explicit conversation binding > bot default Space target. */
export function resolveTarget(
  config: Connection,
  conversationKey: string,
): Target | null {
  const binding = (config.bindings as Record<string, Target | null>)[conversationKey];
  if (binding) return binding;
  return config.target;
}

/** Resolve the message destination and make sure a live agent exists for it. */
export class Router {
  private readonly daemon: () => Promise<PaseoApi>;
  private readonly log: (level: "info" | "warn" | "error", message: string) => void;
  private readonly hasMediaPublisherOption?: boolean | (() => boolean);
  private readonly prepareInFlight = new Map<string, Promise<PrepareResult>>();

  constructor(
    daemon: () => Promise<PaseoApi>,
    logOrOptions?: ((level: "info" | "warn" | "error", message: string) => void) | RouterOptions,
    options?: RouterOptions,
  ) {
    this.daemon = daemon;
    if (typeof logOrOptions === "function") {
      this.log = logOrOptions;
      this.hasMediaPublisherOption = options?.hasMediaPublisher;
    } else {
      this.log = logOrOptions?.log ?? options?.log ?? (() => {});
      this.hasMediaPublisherOption = logOrOptions?.hasMediaPublisher ?? options?.hasMediaPublisher;
    }
  }

  private api(): Promise<PaseoApi> {
    return this.daemon();
  }

  targetFor(config: Connection, conversationKey: string): Target | null {
    return resolveTarget(config, conversationKey);
  }

  /** Resolve or lazily create a dedicated Paseo workspace bound to a local Bot Space directory. */
  private async resolveSpaceWorkspace(
    api: PaseoApi,
    config: Connection,
    target: Extract<Target, { kind: "space" }>,
  ): Promise<{ workspace: ReturnType<PaseoApi["workspaces"]["ref"]>; spacePath: string }> {
    const resolvedPath = resolve(target.path);
    const bot = resolveBotConfig(config.bot);
    await ensureSpaceScaffold(
      resolvedPath,
      {
        name: config.name,
        role: bot.identity.role,
        description: bot.identity.description,
        skills: bot.identity.skills,
        greeting: bot.identity.greeting,
      },
      bot,
    );

    const normalized = resolvedPath.replace(/\/+$/, "");
    // Reuse an existing non-archived Paseo workspace pointing to the same directory instead of spawning duplicates.
    try {
      const listed = await api.workspaces.list();
      const existing = (listed?.entries ?? []).find((entry) => {
        const ws = entry as { id?: string; workspaceDirectory?: string | null; archivingAt?: string | null };
        return (
          Boolean(ws.id) &&
          !ws.archivingAt &&
          typeof ws.workspaceDirectory === "string" &&
          resolve(ws.workspaceDirectory).replace(/\/+$/, "") === normalized
        );
      }) as { id?: string } | undefined;
      if (existing?.id) {
        const existingRef = api.workspaces.ref(existing.id);
        const existingMeta = (existing as { metadata?: Record<string, unknown> | null }).metadata;
        if (
          existingMeta?.[BOT_WORKSPACE_KIND_META_KEY] !== "bot-space" &&
          typeof existingRef.setMetadata === "function"
        ) {
          await existingRef.setMetadata({ [BOT_WORKSPACE_KIND_META_KEY]: "bot-space" }).catch(() => {});
        }
        return { workspace: existingRef, spacePath: resolvedPath };
      }
    } catch {
      // Fall through to idempotent workspace creation if listing fails.
    }

    const slug = createHash("sha256")
      .update(`${config.id}:space:${resolvedPath}`)
      .digest("hex")
      .slice(0, 10);
    const title = `${config.name} · ${basename(resolvedPath) || "space"}`;
    const workspaceMetadata = { [BOT_WORKSPACE_KIND_META_KEY]: "bot-space" } as const;

    let workspace = await api.workspaces.create({
      idempotencyKey: `im-space-wks:${config.id}:${slug}`,
      title,
      metadata: workspaceMetadata,
      source: { kind: "directory", path: resolvedPath },
    });
    let snap = await workspace.refresh().catch(() => null);
    if (!snap || snap.archivingAt) {
      const retrySlug = `${slug}-${Date.now().toString(36).slice(-4)}`;
      workspace = await api.workspaces.create({
        idempotencyKey: `im-space-wks:${config.id}:${retrySlug}`,
        title,
        metadata: workspaceMetadata,
        source: { kind: "directory", path: resolvedPath },
      });
      snap = await workspace.refresh().catch(() => null);
      if (!snap || snap.archivingAt) {
        throw new UserFacingError(`无法在 Space 目录（${resolvedPath}）创建或恢复工作区，请检查目录权限后重试。`);
      }
    }
    return { workspace, spacePath: resolvedPath };
  }

  /** Resolve or lazily create a dedicated Paseo workspace under a registered Project. */
  private async resolveProjectWorkspace(
    api: PaseoApi,
    config: Connection,
    target: Extract<Target, { kind: "project" }>,
  ): Promise<{ workspace: ReturnType<PaseoApi["workspaces"]["ref"]>; spacePath: string }> {
    const listed = await api.projects.list();
    const project = (listed.projects ?? []).find((entry) => entry.projectId === target.projectId);
    if (!project || !project.projectRootPath) {
      throw new UserFacingError("所选项目不存在或已移出 Paseo，请重新选择目标项目。");
    }
    const slug = createHash("sha256")
      .update(`${config.id}:${project.projectId}:${target.workspaceMode}`)
      .digest("hex")
      .slice(0, 10);
    const title = `${config.name} · ${project.projectDisplayName ?? project.projectId}`;
    const makeSource = (attemptSlug: string) =>
      project.projectKind === "git" && target.workspaceMode === "worktree"
        ? ({
            kind: "worktree" as const,
            projectId: project.projectId,
            cwd: project.projectRootPath,
            action: "branch-off" as const,
            branchName: `im/${attemptSlug}`,
            worktreeSlug: `im-${attemptSlug}`,
          })
        : ({
            kind: "directory" as const,
            projectId: project.projectId,
            path: project.projectRootPath,
          });

    let workspace = await api.workspaces.create({
      idempotencyKey: `im-project-wks:${config.id}:${project.projectId}:${target.workspaceMode}`,
      title,
      source: makeSource(slug),
    });
    let snap = await workspace.refresh().catch(() => null);
    if (!snap || snap.archivingAt) {
      const retrySlug = `${slug}-${Date.now().toString(36).slice(-4)}`;
      workspace = await api.workspaces.create({
        idempotencyKey: `im-project-wks:${config.id}:${project.projectId}:${retrySlug}`,
        title,
        source: makeSource(retrySlug),
      });
      snap = await workspace.refresh().catch(() => null);
      if (!snap || snap.archivingAt) {
        throw new UserFacingError("无法在该项目下创建或恢复 IM 工作区，请检查项目目录后重试。");
      }
    }
    return { workspace, spacePath: resolve(project.projectRootPath) };
  }

  async prepare(
    config: Connection,
    state: StateStore,
    conversationKey: string,
    title: string,
    options?: PrepareOptions,
  ): Promise<PrepareResult> {
    const flightKey = `${config.id}\0${conversationKey}`;
    const inFlight = this.prepareInFlight.get(flightKey);
    if (inFlight) return inFlight;

    const pending = this.prepareOnce(config, state, conversationKey, title, options).finally(() => {
      if (this.prepareInFlight.get(flightKey) === pending) {
        this.prepareInFlight.delete(flightKey);
      }
    });
    this.prepareInFlight.set(flightKey, pending);
    return pending;
  }

  private async prepareOnce(
    config: Connection,
    state: StateStore,
    conversationKey: string,
    title: string,
    options?: PrepareOptions,
  ): Promise<PrepareResult> {
    const api = await this.api();
    const target = this.targetFor(config, conversationKey);
    if (!target) {
      throw new UserFacingError("尚未配置消息去向：请在 Paseo → IM 中为该机器人选择 Space 目录、项目、工作区或聊天。");
    }

    const persistConversation = options?.persistConversation !== false;
    const knownConv = persistConversation ? (state.get().conversations[conversationKey] ?? null) : null;
    const known = knownConv?.agentId ?? null;
    const sessionNonce = state.get().conversationResets?.[conversationKey] ?? 0;
    const explicitSpacePre = config.bot?.spacePath?.trim();
    const preSpacePath = explicitSpacePre
      ? resolve(explicitSpacePre)
      : target.kind === "space"
        ? resolve(target.path)
        : null;
    const preFingerprint = computeAgentConfigFingerprint(config, target, preSpacePath);
    let recreateSuffix = sessionNonce > 0 ? `-n${sessionNonce}` : "";
    if (known) {
      const targetSwitchedAgent = target.kind === "agent" && known !== target.agentId;
      // Split versioning: when `agentConfigFingerprint` is present, only rotate when
      // agent-affecting config actually changed (ignore channel/credential/policy revision bumps).
      // Legacy state entries without `agentConfigFingerprint` fall back to `configRevision`.
      const hasStoredFingerprint = Boolean(knownConv?.agentConfigFingerprint);
      const staleAgentConfig =
        target.kind !== "agent" &&
        (hasStoredFingerprint
          ? knownConv!.agentConfigFingerprint !== preFingerprint
          : knownConv?.configRevision !== null && knownConv?.configRevision !== undefined
            ? knownConv.configRevision !== config.revision
            : config.revision > 0);
      if (targetSwitchedAgent || staleAgentConfig) {
        if (staleAgentConfig) {
          this.log(
            "info",
            `检测到 Agent 核心配置变更（${knownConv?.agentConfigFingerprint ?? `rev:${knownConv?.configRevision ?? "legacy"}`} → ${preFingerprint}），重建会话以加载最新模型/人设/安全策略（conv=${conversationKey.slice(0, 40)}）`,
          );
          recreateSuffix = `${recreateSuffix}-rev${config.revision}`;
        }
        await state.mutate((draft) => {
          delete draft.conversations[conversationKey];
        });
      } else {
        const snapshot = await refreshLinkedAgent(api.agents.ref(known));
        if (snapshot && !snapshot.agent.archivedAt && snapshot.agent.status !== "closed") {
          if (persistConversation && knownConv && knownConv.configRevision !== config.revision) {
            await state.mutate((draft) => {
              const entry = draft.conversations[conversationKey];
              if (entry) entry.configRevision = config.revision;
            });
          }
          return { agentId: known, context: "" };
        }
        // 已归档/关闭：按归档时间轮换幂等键，否则幂等创建会退回同一个死 agent
        const archivedAt = snapshot?.agent.archivedAt;
        recreateSuffix = `${recreateSuffix}${archivedAt ? `-r${new Date(archivedAt).getTime()}` : "-r1"}`;
        await state.mutate((draft) => {
          delete draft.conversations[conversationKey];
        });
      }
    }

    if (target.kind === "agent") {
      if (!target.sharedHistory && persistConversation) {
        const reused = Object.entries(state.get().conversations).find(
          ([key, entry]) => entry.agentId === target.agentId && key !== conversationKey,
        );
        if (reused) {
          throw new UserFacingError(
            "该 Paseo 聊天已绑定其他 IM 会话。如需共享历史请在路由设置中显式开启，或另选聊天。",
          );
        }
      }
      const snapshot = await refreshLinkedAgent(api.agents.ref(target.agentId));
      if (!snapshot || snapshot.agent.archivedAt || snapshot.agent.status === "closed") {
        throw new UserFacingError("所选的 Paseo 聊天当前不可用（可能已归档）。");
      }
      if (persistConversation) {
        await state.mutate((draft) => {
          draft.conversations[conversationKey] = {
            title: title || null,
            agentId: target.agentId,
            workspaceId: snapshot.agent.workspaceId ?? null,
            configRevision: config.revision,
            agentConfigFingerprint: preFingerprint,
            sessionNonce,
            updatedAt: Date.now(),
          };
        });
      }
      return { agentId: target.agentId, context: "" };
    }

    let workspace: ReturnType<PaseoApi["workspaces"]["ref"]>;
    let inferredSpacePath: string | null = null;
    if (target.kind === "space") {
      const resolved = await this.resolveSpaceWorkspace(api, config, target);
      workspace = resolved.workspace;
      inferredSpacePath = resolved.spacePath;
    } else if (target.kind === "project") {
      const resolved = await this.resolveProjectWorkspace(api, config, target);
      workspace = resolved.workspace;
      inferredSpacePath = resolved.spacePath;
    } else {
      workspace = api.workspaces.ref(target.workspaceId);
      const source = await workspace.refresh();
      if (!source || source.archivingAt) {
        throw new UserFacingError("所选工作区不可用（可能已归档）。");
      }
      inferredSpacePath = (source as { workspaceDirectory?: string | null }).workspaceDirectory ?? null;
    }

    const explicitSpace = config.bot?.spacePath?.trim();
    const effectiveSpacePath = explicitSpace ? resolve(explicitSpace) : inferredSpacePath;
    const botCfg = resolveBotConfig(config.bot);
    if (effectiveSpacePath) {
      await ensureSpaceScaffold(
        effectiveSpacePath,
        {
          name: config.name,
          role: botCfg.identity.role,
          description: botCfg.identity.description,
          skills: botCfg.identity.skills,
          greeting: botCfg.identity.greeting,
        },
        botCfg,
      ).catch(() => {});
    }

    const profile = target.profile;
    const hasMediaPublisher =
      options?.hasMediaPublisher !== undefined
        ? options.hasMediaPublisher
        : typeof this.hasMediaPublisherOption === "function"
          ? Boolean(this.hasMediaPublisherOption())
          : Boolean(this.hasMediaPublisherOption ?? false);
    const composedSystemPrompt = await buildSessionMemoryContext(effectiveSpacePath, config.bot, {
      botId: config.id,
      botName: config.name,
      channel: config.channel,
      baseSystemPrompt: profile.systemPrompt,
      hasMediaPublisher,
      ...(options?.openVikingApiKey ? { openVikingApiKey: options.openVikingApiKey } : {}),
    }).catch(() => profile.systemPrompt);

    const effectiveProfile = botCfg.toolPolicy.profile;
    const sanitizedExtraLabels = { ...(options?.extraLabels ?? {}) };
    delete sanitizedExtraLabels[POLICY_PROFILE_LABEL];
    if (effectiveProfile !== "personal_admin") {
      delete sanitizedExtraLabels[PASEO_ROLE_LABEL];
    }
    const labels: Record<string, string> = {
      ...sanitizedExtraLabels,
      [CONNECTION_LABEL]: config.id,
      [CONVERSATION_LABEL]: conversationKey,
      [POLICY_PROFILE_LABEL]: effectiveProfile,
      ...(effectiveProfile === "personal_admin" ? { [PASEO_ROLE_LABEL]: "orchestrator" } : {}),
      ...(effectiveSpacePath ? { [SPACE_LABEL]: effectiveSpacePath } : {}),
    };

    const mirroredMetadata: Record<string, string> = {
      [CONNECTION_LABEL]: config.id,
      [POLICY_PROFILE_LABEL]: effectiveProfile,
      ...(effectiveProfile === "personal_admin" ? { [PASEO_ROLE_LABEL]: "orchestrator" } : {}),
    };

    const buildPayload = (idempotencyKey: string, includeMetadata = true) => ({
      idempotencyKey,
      ...(options?.background ? { background: true } : {}),
      config: {
        provider: profile.provider,
        ...(profile.modeId ? { modeId: profile.modeId } : {}),
        ...(profile.thinkingOptionId ? { thinkingOptionId: profile.thinkingOptionId } : {}),
        systemPrompt: composedSystemPrompt,
      },
      labels,
      ...(includeMetadata ? { metadata: mirroredMetadata } : {}),
      title: `${config.name} · ${title || conversationKey}`,
    });

    const isAlive = (
      snap: { agent: { archivedAt?: string | null; status?: string | null } } | null | undefined,
    ) => Boolean(snap && !snap.agent.archivedAt && snap.agent.status !== "closed");

    // Scope idempotencyKey to stable agent-affecting config fields only (excluding dynamic daily logs
    // and unrelated channel/policy revisions) so daily log rotation or credential edits never spawn orphan agents.
    const storedAgentFingerprint = computeAgentConfigFingerprint(config, target, preSpacePath);
    const configFingerprint = createHash("sha256")
      .update(
        JSON.stringify({
          workspaceId: workspace.id,
          agentConfigFingerprint: storedAgentFingerprint,
          background: Boolean(options?.background),
        }),
      )
      .digest("hex")
      .slice(0, 10);

    const isKeyConflict = (err: unknown): boolean => {
      if (
        err &&
        typeof err === "object" &&
        "code" in err &&
        (err as { code?: unknown }).code === "agent_request_key_conflict"
      ) {
        return true;
      }
      const msg = err instanceof Error ? err.message : String(err);
      return msg.includes("agent_request_key_conflict");
    };

    const isLegacyMetadataRejection = (err: unknown): boolean => {
      const msg = err instanceof Error ? err.message : String(err);
      return /unrecognized|unknown.*key|additional.*propert|invalid.*metadata/i.test(msg);
    };

    const createWithMetadataFallback = async (key: string) => {
      try {
        return await workspace.agents.create(buildPayload(key, true));
      } catch (err) {
        if (!isLegacyMetadataRejection(err)) throw err;
        return await workspace.agents.create(buildPayload(key, false));
      }
    };

    const createWithConflictFallback = async (baseKey: string) => {
      try {
        return await createWithMetadataFallback(baseKey);
      } catch (err) {
        if (!isKeyConflict(err)) throw err;
        const rotatedKey = `${baseKey}-c${Date.now().toString(36)}`;
        this.log("warn", `创建会话遇到幂等键冲突（agent_request_key_conflict），自动轮换键重试：${rotatedKey}`);
        return await createWithMetadataFallback(rotatedKey);
      }
    };

    // 首选幂等键创建；若 daemon 幂等返回了已归档/关闭实例，换随机键重建一次
    let agent = await createWithConflictFallback(
      `im-agent-${config.id}-${conversationKey}-${configFingerprint}${recreateSuffix}`,
    );
    let created = await agent.refresh().catch(() => null);
    if (!isAlive(created)) {
      this.log("warn", `幂等创建返回了不可用实例（${agent.id.slice(0, 8)}，status=${created?.agent?.status ?? "null"}），换随机键重建`);
      const retry = await createWithConflictFallback(
        `im-agent-${config.id}-${conversationKey}-${configFingerprint}-g${Date.now().toString(36)}`,
      );
      created = await retry.refresh().catch(() => null);
      if (!isAlive(created)) {
        throw new UserFacingError("无法在该工作区创建新的 IM 会话聊天（重复返回已归档实例），请检查工作区后重试。");
      }
      agent = retry;
    }
    const aliveId = agent.id;
    // Mirror identity keys to agent.metadata (best-effort) so PluginHookAgent.metadata carries them natively across plugin reloads.
    const setAgentMeta = (agent as unknown as { setMetadata?: (patch: Record<string, string>) => Promise<void> }).setMetadata;
    if (typeof setAgentMeta === "function") {
      await setAgentMeta.call(agent, mirroredMetadata).catch(() => {});
    }
    this.log("info", `会话 agent 就绪：${aliveId.slice(0, 8)} (conv=${conversationKey.slice(0, 40)})`);
    if (persistConversation) {
      await state.mutate((draft) => {
        draft.conversations[conversationKey] = {
          title: title || null,
          agentId: aliveId,
          workspaceId: created?.agent.workspaceId ?? workspace.id ?? null,
          configRevision: config.revision,
          agentConfigFingerprint: storedAgentFingerprint,
          sessionNonce,
          updatedAt: Date.now(),
        };
      });
    }
    return { agentId: aliveId, context: "" };
  }
}

/** 改连接去向时迁移「跟随旧 agent」的会话绑定：agent→agent 整体改绑新 agent，
 * agent→workspace/project/space 解除绑定（会话回归默认去向重新派发）。不迁移手动绑到其他
 * agent 的会话——那些是用户显式的细粒度路由。 */
export function migrateConversationTargets(
  conversations: Record<string, { agentId: string | null }>,
  fromAgentId: string,
  next: Target | null,
): void {
  const nextAgentId = next?.kind === "agent" ? next.agentId : null;
  for (const conversation of Object.values(conversations)) {
    if (conversation.agentId !== fromAgentId) continue;
    conversation.agentId = nextAgentId;
  }
}

export function migrateBindingTargets(
  bindings: Record<string, Target>,
  fromAgentId: string,
  next: Target | null,
): Record<string, Target> {
  const nextAgentId = next?.kind === "agent" ? next.agentId : null;
  const migrated: Record<string, Target> = {};
  for (const [key, binding] of Object.entries(bindings)) {
    if (binding?.kind === "agent" && binding.agentId === fromAgentId) {
      // 改到 workspace/project/space 时解除旧 agent 绑定，让该会话回归默认去向。
      if (nextAgentId === null) continue;
      migrated[key] = { ...binding, agentId: nextAgentId };
      continue;
    }
    migrated[key] = binding;
  }
  return migrated;
}
