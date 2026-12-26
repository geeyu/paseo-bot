import dns from "node:dns";
import net from "node:net";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { imSettings } from "./shared/settings.ts";
import {
  a2aAskRpc,
  a2aLogsRpc,
  bindChannelRpc,
  botActivityRpc,
  botChatRpc,
  botGenerateImageRpc,
  botOpenChatRpc,
  botOpenImageStudioRpc,
  botSendCardRpc,
  choicesRpc,
  connectRpc,
  consoleConfigSaveRpc,
  consoleInfoRpc,
  disconnectRpc,
  eventsSubscription,
  healthStatusRpc,
  listRpc,
  memoryConsolidateRpc,
  memoryForgetRpc,
  memoryOverviewRpc,
  memoryReadRpc,
  memorySaveRpc,
  memorySearchRpc,
  memoryTestRpc,
  openVikingGlobalGetRpc,
  openVikingGlobalSaveRpc,
  pairingPollRpc,
  pairingStartRpc,
  paseoOverviewRpc,
  paseoPluginControlRpc,
  recentActivityRpc,
  reviewRpc,
  revokeRpc,
  saveRpc,
  schedulesDeleteRpc,
  schedulesListRpc,
  schedulesRunNowRpc,
  schedulesRunsRpc,
  schedulesUpsertRpc,
  snapshotsListRpc,
  snapshotsRollbackRpc,
  spaceCapabilitiesGetRpc,
  spaceCapabilitiesSaveRpc,
  spaceFilesGetRpc,
  spaceFilesSaveRpc,
  templateExportRpc,
  templateImportRpc,
  testRpc,
  unbindChannelRpc,
  webhooksDeleteRpc,
  webhooksListRpc,
  webhooksTestRpc,
  webhooksUpsertRpc,
} from "./shared/contracts.ts";
import { Manager } from "./server/manager.ts";
import { dataRoot, paseoHome } from "./server/paths.ts";
import { applyWorktreeInclude } from "./server/worktree-include.ts";

// 双栈域名在部分宿主机 IPv6 路由黑洞时（AAAA 可解析但 SYN 无响应，
// node 连接竞速 ~400ms 内以 ETIMEDOUT 失败且不回退 v4）会导致渠道出站超时。
// 优先 IPv4 并关闭 autoSelectFamily 竞速；仅有 AAAA 的域名仍正常走 IPv6。
dns.setDefaultResultOrder("ipv4first");
net.setDefaultAutoSelectFamily(false);

export default function contribute(server: PluginServerContext) {
  const manager = new Manager(paseoHome, dataRoot);
  const settings = server.registerSettings(imSettings);
  manager.setSettingsReader(async () => {
    const state = await settings.read();
    return state.status === "ready" ? state.values : imSettings.schema.parse({});
  });

  if (typeof server.notifications?.send === "function") {
    manager.setHostNotifier(async ({ title, body, key }) => {
      await server.notifications.send({ title, body, key });
    });
  }

  const withHost = <I, O>(fn: (input: I) => O | Promise<O>) => async (input: I, ctx?: { paseo?: unknown }) => {
    manager.provideHostApi(ctx?.paseo as never);
    await manager.readyPromise;
    return fn(input);
  };

  const notifyFatalProcessError = (kind: "unhandledRejection" | "uncaughtException", err: unknown): void => {
    const detail = err instanceof Error ? err.stack || err.message : String(err);
    console.error(`[paseo-bot ${kind}] ${detail}`);
    if (typeof server.notifications?.send === "function") {
      const shortBody = (err instanceof Error ? err.message : String(err)).slice(0, 300);
      void server.notifications
        .send({
          title: `🚨 paseo-bot 进程异常 (${kind})`,
          body: shortBody,
          key: `paseo-bot:process:${kind}`,
        })
        .catch(() => {});
    }
  };
  const onUncaughtExceptionMonitor = (err: Error): void => {
    notifyFatalProcessError("uncaughtException", err);
  };
  // Use uncaughtExceptionMonitor (never unhandledRejection) so Node/host exit & rejection semantics are NEVER altered while still logging & notifying.
  process.on("uncaughtExceptionMonitor", onUncaughtExceptionMonitor);

  // Core bot / channel lifecycle RPCs
  server.handle(listRpc, withHost(() => manager.list()));
  server.handle(choicesRpc, withHost((input) => manager.choices(input)));
  server.handle(connectRpc, withHost((input) => manager.connect(input)));
  server.handle(saveRpc, withHost((input) => manager.save(input)));
  server.handle(disconnectRpc, withHost(({ id }) => manager.disconnect(id)));
  server.handle(revokeRpc, withHost(({ id, chatId }) => manager.revoke(id, chatId)));
  server.handle(reviewRpc, withHost(({ id, chatId, approve }) => manager.review(id, chatId, approve)));
  server.handle(pairingStartRpc, withHost(({ channel, connectionId, mode }) => manager.pairingStart(channel, connectionId, mode)));
  server.handle(pairingPollRpc, withHost(({ attemptId }) => manager.pairingPoll(attemptId)));
  server.handle(testRpc, withHost(({ id }) => manager.test(id)));
  server.handle(bindChannelRpc, withHost((input) => manager.bindChannel(input)));
  server.handle(unbindChannelRpc, withHost(({ id }) => manager.unbindChannel(id)));

  // Space files, Space Capabilities/Prompts & OpenViking Memory RPCs
  server.handle(spaceFilesGetRpc, withHost(({ id }) => manager.getSpaceFiles(id)));
  server.handle(spaceFilesSaveRpc, withHost(({ id, file, content, bodyOnly }) => manager.saveSpaceMarkdown(id, file, content, { bodyOnly })));
  server.handle(spaceCapabilitiesGetRpc, withHost(({ id }) => manager.getSpaceCapabilities(id)));
  server.handle(spaceCapabilitiesSaveRpc, withHost(({ id, capabilities }) => manager.saveSpaceCapabilitiesConfig(id, capabilities)));
  server.handle(memorySearchRpc, withHost(({ id, query, includeShared, scope, limit }) => manager.searchMemory(id, query, { includeShared, scope, limit })));
  server.handle(memorySaveRpc, withHost(({ id, text, category, supersedes, dailyOnly }) => manager.saveMemory(id, { text, category, supersedes, dailyOnly })));
  server.handle(memoryForgetRpc, withHost(({ id, entryId }) => manager.forgetMemory(id, entryId)));
  server.handle(memoryConsolidateRpc, withHost(({ id }) => manager.consolidateMemory(id)));
  server.handle(memoryTestRpc, withHost((input) => manager.testMemoryBackend(input)));
  server.handle(memoryOverviewRpc, withHost(({ id }) => manager.getMemoryOverview(id)));
  server.handle(memoryReadRpc, withHost(({ id, uri }) => manager.readMemoryDocument(id, uri)));
  server.handle(openVikingGlobalGetRpc, withHost(() => manager.getGlobalOpenViking()));
  server.handle(openVikingGlobalSaveRpc, withHost((input) => manager.saveGlobalOpenViking(input)));

  // Croner Scheduler RPCs
  server.handle(schedulesListRpc, withHost(({ connectionId }) => manager.listSchedules(connectionId)));
  server.handle(schedulesUpsertRpc, withHost((input) => manager.upsertSchedule(input)));
  server.handle(schedulesDeleteRpc, withHost(({ id }) => manager.deleteSchedule(id)));
  server.handle(schedulesRunNowRpc, withHost(({ id }) => manager.runScheduleNow(id)));
  server.handle(schedulesRunsRpc, withHost((input) => manager.listScheduleRuns(input)));

  // Bot-to-Bot Collaboration (A2A) RPCs
  server.handle(a2aLogsRpc, withHost((input) => manager.getA2aSnapshot(input)));
  server.handle(a2aAskRpc, withHost((input) => manager.askPeerBot(input)));

  // Live Playground Chat, Direct Paseo Open & Activity Feed RPCs
  server.handle(botChatRpc, withHost((input) => manager.chatWithBot(input)));
  server.handle(botOpenChatRpc, withHost(({ id }) => manager.openBotChat(id)));
  server.handle(botSendCardRpc, withHost((input) => manager.sendBotCard(input)));
  server.handle(
    botGenerateImageRpc,
    withHost(async (input) => {
      const result = await manager.generateBotImages(input);
      // Project strictly to the public RPC contract (never expose host absolute paths).
      return {
        provider: result.provider,
        subagentId: result.subagentId,
        relativeOutputDir: result.relativeOutputDir,
        galleryUrl: result.galleryUrl ?? null,
        images: result.images.map((img) => ({
          filename: img.filename,
          relativePath: img.relativePath,
          url: img.url,
          size: img.size,
        })),
        archive: result.archive,
      };
    }),
  );
  server.handle(botOpenImageStudioRpc, withHost((input) => manager.openBotImageStudio(input)));
  server.handle(botActivityRpc, withHost(({ id, limit }) => manager.listBotActivity(id, limit)));
  server.handle(recentActivityRpc, withHost((input) => manager.listRecentActivity(input)));

  // Event-Driven Webhooks, Health Monitor, Config Snapshots/Templates & Paseo Admin RPCs
  server.handle(webhooksListRpc, withHost(({ connectionId }) => manager.listWebhooks(connectionId)));
  server.handle(webhooksUpsertRpc, withHost((input) => manager.upsertWebhook(input)));
  server.handle(webhooksDeleteRpc, withHost(({ id }) => manager.deleteWebhook(id)));
  server.handle(webhooksTestRpc, withHost(({ id, payload }) => manager.testWebhook(id, payload)));
  server.handle(healthStatusRpc, withHost(({ refresh }) => manager.getHealthStatus(refresh)));
  server.handle(snapshotsListRpc, withHost(({ limit }) => manager.listConfigSnapshots(limit)));
  server.handle(snapshotsRollbackRpc, withHost(({ id }) => manager.rollbackConfigSnapshot(id)));
  server.handle(templateExportRpc, withHost(({ id }) => manager.exportBotTemplateById(id)));
  server.handle(templateImportRpc, withHost((input) => manager.importBotTemplateConfig(input)));
  server.handle(paseoOverviewRpc, withHost(() => manager.getPaseoOverview()));
  server.handle(paseoPluginControlRpc, withHost((input) => manager.controlPaseoPlugin(input)));
  server.handle(consoleInfoRpc, withHost(() => manager.getConsoleInfo()));
  server.handle(consoleConfigSaveRpc, withHost((input) => manager.saveConsoleConfig(input)));

  // Real-time event push subscription (replaces client polling).
  server.handle(eventsSubscription, (_input, ctx) => {
    manager.provideHostApi(ctx.paseo);
    if (ctx.signal.aborted) return;
    void ctx.push(manager.eventSnapshot("connected")).catch(() => {});
    const unsubscribe = manager.subscribeEvents((event) => {
      if (ctx.signal.aborted) return;
      void ctx.push(event).catch(() => {});
    });
    ctx.signal.addEventListener("abort", unsubscribe, { once: true });
    return unsubscribe;
  });

  // Inject native Paseo agent tools (memory / scheduler / A2A) into every Bot Space session.
  const removeOpenHook = server.addHook("agent.open.before", async ({ request }, ctx) => {
    manager.provideHostApi(ctx?.paseo as never);
    await manager.readyPromise;
    if (request.purpose !== "interactive") return;
    const injected = manager.buildToolsForSessionOpen(request);
    if (!injected?.length) return;
    return {
      ...request,
      tools: [...request.tools, ...injected],
    };
  });

  const removePermissionBeforeHook = server.addHook("agent.permission.before", async ({ agent, request }, ctx) => {
    manager.provideHostApi(ctx?.paseo as never);
    manager.onPermissionRequested(
      agent.id,
      agent.cwd,
      {
        id: request.id,
        kind: request.kind,
        name: request.name,
        title: request.title,
      },
      {
        id: agent.id,
        workspaceId: agent.workspaceId,
        cwd: agent.cwd,
        title: agent.title,
        metadata: agent.metadata,
      },
      ctx?.paseo as never,
    );
  });

  const removePermissionHook = server.addHook("agent.permission.after", async ({ agent, requestId }, ctx) => {
    manager.provideHostApi(ctx?.paseo as never);
    await manager.onPermissionResolved(agent.id, requestId).catch(() => {});
  });

  const removeTurnAfterHook = server.addHook("agent.turn.after", async ({ agent, turnId, outcome }, ctx) => {
    manager.provideHostApi(ctx?.paseo as never);
    await manager.readyPromise;
    await manager
      .onAgentTurnAfter(
        {
          agent: {
            id: agent.id,
            workspaceId: agent.workspaceId,
            cwd: agent.cwd,
            title: agent.title,
            metadata: agent.metadata,
          },
          turnId,
          outcome,
        },
        ctx?.paseo as never,
      )
      .catch(() => {});
  });

  const removeCloseAfterHook = server.addHook("agent.close.after", async ({ agent }, ctx) => {
    manager.provideHostApi(ctx?.paseo as never);
    manager.onAgentCloseAfter({
      agent: {
        id: agent.id,
        workspaceId: agent.workspaceId,
        cwd: agent.cwd,
        title: agent.title,
        metadata: agent.metadata,
      },
    });
  });

  const removeArchiveAfterHook = server.addHook("agent.archive.after", async ({ agent }, ctx) => {
    manager.provideHostApi(ctx?.paseo as never);
    manager.onAgentArchiveAfter({
      agent: {
        id: agent.id,
        workspaceId: agent.workspaceId,
        cwd: agent.cwd,
        title: agent.title,
        metadata: agent.metadata,
      },
    });
  });

  const removeWorktreeAfterHook = server.addHook("worktree.create.after", async ({ worktree }) => {
    await applyWorktreeInclude(worktree, {
      log: (level, message) => console[level === "info" ? "log" : level](`[paseo-bot] ${message}`),
    }).catch((err) => {
      console.warn(`[paseo-bot worktreeinclude] 复制异常：${err instanceof Error ? err.message : String(err)}`);
    });
  });

  manager.start();
  return () => {
    process.off("uncaughtExceptionMonitor", onUncaughtExceptionMonitor);
    removeOpenHook();
    removePermissionBeforeHook();
    removePermissionHook();
    removeTurnAfterHook();
    removeCloseAfterHook();
    removeArchiveAfterHook();
    removeWorktreeAfterHook();
    return manager.stop();
  };
}
