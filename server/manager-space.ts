/**
 * Space files (`SOUL.md` / `MEMORY.md` / `HEARTBEAT.md` / `TOOLS.md`) &
 * Space capability configuration (`capabilities.json` → `TOOLS.md`) service
 * extracted from `Manager` to keep the core coordinator lean.
 */
import type { Connection, SpaceCapabilitiesConfig } from "../shared/config.ts";
import { resolveBotConfig } from "../shared/config.ts";
import type { SpaceFileName, SpaceFilesSnapshot } from "../shared/contracts.ts";
import { UserFacingError } from "../shared/errors.ts";
import { ensureSpaceScaffold, readSpaceSnapshot, saveSpaceFile } from "./memory.ts";
import type { Registry } from "./registry.ts";
import { readSpaceCapabilities, saveSpaceCapabilities } from "./space-config.ts";

export interface ManagerSpaceDeps {
  registry: Registry;
  resolveSpacePath: (connection: Connection) => Promise<string | null>;
  refreshMemoryCount: (connectionId: string, spacePath: string | null) => Promise<number>;
  setMemoryCount: (connectionId: string, count: number) => void;
  emitChange: (reason: string, connectionId?: string | null) => void;
}

export class ManagerSpaceService {
  private readonly deps: ManagerSpaceDeps;

  constructor(deps: ManagerSpaceDeps) {
    this.deps = deps;
  }

  async requireSpacePath(id: string): Promise<{ connection: Connection; spacePath: string }> {
    const connection = this.deps.registry.get(id);
    if (!connection) throw new UserFacingError("机器人不存在。");
    const spacePath = await this.deps.resolveSpacePath(connection);
    if (!spacePath) {
      throw new UserFacingError("该机器人尚未绑定 Space 目录或项目，请先在「路由与大脑」中配置 Space 目录。");
    }
    return { connection, spacePath };
  }

  async getSpaceFiles(id: string): Promise<SpaceFilesSnapshot> {
    const connection = this.deps.registry.get(id);
    if (!connection) throw new UserFacingError("机器人不存在。");
    const spacePath = await this.deps.resolveSpacePath(connection);
    if (spacePath) {
      const botCfg = resolveBotConfig(connection.bot);
      await ensureSpaceScaffold(spacePath, {
        name: connection.name,
        role: botCfg.identity.role,
        description: botCfg.identity.description,
        skills: botCfg.identity.skills,
        greeting: botCfg.identity.greeting,
        botConfig: botCfg,
      }).catch(() => {});
    }
    const snapshot = await readSpaceSnapshot(spacePath);
    this.deps.setMemoryCount(connection.id, snapshot.memoryEntries.length);
    return snapshot;
  }

  async saveSpaceMarkdown(
    id: string,
    file: SpaceFileName,
    content: string,
    options?: { bodyOnly?: boolean },
  ): Promise<{ ok: boolean; spacePath: string }> {
    const { connection, spacePath } = await this.requireSpacePath(id);
    const savedRoot = await saveSpaceFile(spacePath, file, content, options);
    if (file === "MEMORY.md") {
      await this.deps.refreshMemoryCount(connection.id, savedRoot);
    }
    if (file === "SOUL.md" || file === "IDENTITY.md" || file === "TOOLS.md") {
      await this.deps.registry.mutate(connection.id, (cur) => ({ ...cur, revision: cur.revision + 1 }));
    }
    this.deps.emitChange("space_saved", connection.id);
    return { ok: true, spacePath: savedRoot };
  }

  async getSpaceCapabilities(id: string): Promise<{
    spacePath: string | null;
    exists: boolean;
    capabilities: SpaceCapabilitiesConfig;
    toolsMarkdown: string;
  }> {
    const connection = this.deps.registry.get(id);
    if (!connection) throw new UserFacingError("机器人不存在。");
    const spacePath = await this.deps.resolveSpacePath(connection);
    const botCfg = resolveBotConfig(connection.bot);
    return readSpaceCapabilities(spacePath, connection.name, botCfg);
  }

  async saveSpaceCapabilitiesConfig(
    id: string,
    capabilities: SpaceCapabilitiesConfig,
  ): Promise<{
    ok: boolean;
    spacePath: string;
    capabilities: SpaceCapabilitiesConfig;
    toolsMarkdown: string;
  }> {
    const { connection, spacePath } = await this.requireSpacePath(id);
    const saved = await saveSpaceCapabilities(spacePath, connection.name, capabilities, resolveBotConfig(connection.bot));
    await this.deps.registry.mutate(connection.id, (cur) => ({ ...cur, revision: cur.revision + 1 }));
    this.deps.emitChange("space_saved", connection.id);
    return { ok: true, ...saved };
  }
}
