/** Plugin RPC and subscription contracts. */
import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";
import {
  a2aLogEntrySchema,
  botConfigSchema,
  connectionSchema,
  policySchema,
  scheduleEntrySchema,
  scheduleKindSchema,
  scheduleTriggerSchema,
  spaceCapabilitiesSchema,
  targetSchema,
  webhookEntrySchema,
  webhookSourceSchema,
} from "./config.ts";
import { BOT_CHANNEL_IDS, CHANNEL_IDS } from "./model.ts";

const empty = z.object({}).strict();
const connectionId = z.object({ id: z.uuid() }).strict();

export const conversationViewSchema = z
  .object({
    key: z.string(),
    title: z.string().nullable(),
    agentId: z.string().nullable(),
    workspaceId: z.string().nullable(),
    current: z.boolean(),
    active: z.boolean(),
  })
  .strict();

export const activityEventSchema = z
  .object({
    id: z.string(),
    botId: z.string(),
    kind: z.enum(["im_in", "im_out", "chat", "schedule", "a2a", "memory", "channel", "security", "webhook", "health"]),
    title: z.string(),
    summary: z.string(),
    status: z.enum(["ok", "error", "info"]),
    agentId: z.string().nullable(),
    durationMs: z.number().int().nullable(),
    createdAt: z.string(),
  })
  .strict();
export type ActivityEventView = z.output<typeof activityEventSchema>;

export const connectionViewSchema = z
  .object({
    config: connectionSchema,
    running: z.boolean(),
    lastError: z.string().nullable(),
    ready: z.boolean(),
    queued: z.number().int(),
    ownerPaired: z.boolean(),
    spacePath: z.string().nullable().optional(),
    memoryCount: z.number().int().nonnegative().optional(),
    scheduleCount: z.number().int().nonnegative().optional(),
    latestActivity: activityEventSchema.nullable().optional(),
    conversations: z.array(conversationViewSchema).default([]),
    groups: z.array(z.object({ id: z.string(), title: z.string().nullable() })).default([]),
    pendingGroups: z.array(z.object({ id: z.string(), title: z.string().nullable() })).default([]),
  })
  .strict();
export type ConnectionView = z.output<typeof connectionViewSchema>;

export const listRpc = defineRpc({
  name: "im.list",
  input: empty,
  output: z
    .object({
      channels: z.array(
        z.object({
          channel: z.enum(CHANNEL_IDS),
          connections: z.array(connectionViewSchema),
        }),
      ),
      internalBots: z.array(connectionViewSchema).default([]),
    })
    .strict(),
});

export const imEventSchema = z
  .object({
    version: z.number().int().nonnegative(),
    reason: z.string(),
    connectionId: z.string().nullable().optional(),
    at: z.string(),
  })
  .strict();
export type ImEvent = z.output<typeof imEventSchema>;

export const eventsSubscription = defineSubscription({
  name: "im.events",
  input: empty,
  event: imEventSchema,
});

export const projectChoiceSchema = z.object({
  id: z.string(),
  name: z.string(),
  path: z.string(),
  kind: z.string(),
});

export const agentProfileChoiceSchema = z.object({
  id: z.string(),
  name: z.string(),
  provider: z.string(),
  model: z.string().nullable(),
  modeId: z.string().nullable(),
  thinkingOptionId: z.string().nullable(),
  systemPrompt: z.string().nullable(),
  notes: z.string().nullable(),
});

export const choicesSchema = z
  .object({
    projects: z.array(projectChoiceSchema).default([]),
    agentProfiles: z.array(agentProfileChoiceSchema).default([]),
    agents: z.array(
      z.object({
        id: z.string(),
        title: z.string(),
        workspaceId: z.string().nullable().optional(),
        status: z.string().nullable().optional(),
      }),
    ),
    workspaces: z.array(
      z.object({
        id: z.string(),
        name: z.string(),
        projectId: z.string().nullable().optional(),
        projectName: z.string().nullable().optional(),
        branch: z.string().nullable().optional(),
        directory: z.string().nullable().optional(),
      }),
    ),
    providers: z.array(
      z.object({
        id: z.string(),
        label: z.string(),
        models: z.array(
          z.object({
            id: z.string(),
            label: z.string(),
            modes: z.array(z.object({ id: z.string(), label: z.string() })),
            thinking: z.array(z.object({ id: z.string(), label: z.string() })),
          }),
        ),
      }),
    ),
  })
  .strict();
export type Choices = z.output<typeof choicesSchema>;

export const choicesRpc = defineRpc({
  name: "im.choices",
  input: z.object({ refresh: z.boolean().optional() }).strict().default({}),
  output: choicesSchema,
});

export const connectRpc = defineRpc({
  name: "im.connect",
  input: z
    .object({
      channel: z.enum(BOT_CHANNEL_IDS),
      name: z.string().trim().min(1).max(80),
      fields: z.record(z.string(), z.string().max(20_000)).default({}),
      target: targetSchema.nullable().optional(),
      policy: policySchema.optional(),
      bot: botConfigSchema.optional(),
    })
    .strict(),
  output: z.object({ id: z.uuid(), detail: z.string().nullable() }).strict(),
});

export const saveRpc = defineRpc({
  name: "im.save",
  input: z
    .object({
      id: z.uuid(),
      revision: z.number().int().nonnegative(),
      name: z.string().trim().min(1).max(80).optional(),
      enabled: z.boolean().optional(),
      target: targetSchema.nullable().optional(),
      bindings: z.record(z.string().min(1).max(400), targetSchema).optional(),
      policy: policySchema.optional(),
      bot: botConfigSchema.optional(),
    })
    .strict(),
  output: z.object({ connection: connectionSchema }).strict(),
});

export const disconnectRpc = defineRpc({
  name: "im.disconnect",
  input: connectionId,
  output: z.object({ removed: z.boolean() }).strict(),
});

export const revokeRpc = defineRpc({
  name: "im.revoke",
  input: connectionId.extend({ chatId: z.string().min(1).max(256) }),
  output: z.object({ revoked: z.boolean() }).strict(),
});

export const reviewRpc = defineRpc({
  name: "im.review",
  input: connectionId.extend({ chatId: z.string().min(1).max(256), approve: z.boolean() }),
  output: z.object({ approved: z.boolean() }).strict(),
});

export const pairingStartRpc = defineRpc({
  name: "im.pairing.start",
  input: z
    .object({
      channel: z.enum(CHANNEL_IDS),
      connectionId: z.uuid().optional(),
      /** owner=发 64hex 配对码（用户在渠道 dm 发「配对 <code>」完成绑定）；缺省=扫码渠道走扫码，否则 owner。 */
      mode: z.enum(["qr", "owner"]).optional(),
    })
    .strict(),
  output: z
    .object({ attemptId: z.string().min(1).max(64), code: z.string().length(64).optional() })
    .strict(),
});

export const pairingPollRpc = defineRpc({
  name: "im.pairing.poll",
  input: z.object({ attemptId: z.string().min(1).max(64) }).strict(),
  output: z
    .object({
      status: z.enum(["pending", "scanned", "ok", "expired", "failed", "none"]),
      qrDataUrl: z.string().max(100_000).optional(),
      detail: z.string().nullable().optional(),
      connectionId: z.uuid().optional(),
      ownerId: z.string().max(256).optional(),
    })
    .strict(),
});

export const testRpc = defineRpc({
  name: "im.test",
  input: connectionId,
  output: z.object({ ok: z.boolean(), detail: z.string().nullable() }).strict(),
});

export const bindChannelRpc = defineRpc({
  name: "im.channel.bind",
  input: connectionId.extend({
    channel: z.enum(CHANNEL_IDS),
    fields: z.record(z.string(), z.string().max(20_000)).default({}),
  }),
  output: z.object({ connection: connectionSchema }).strict(),
});

export const unbindChannelRpc = defineRpc({
  name: "im.channel.unbind",
  input: connectionId,
  output: z.object({ connection: connectionSchema }).strict(),
});

// ---------------------------------------------------------------------------
// Space Files & Memory Vault RPCs
// ---------------------------------------------------------------------------

export const spaceFileNameSchema = z.enum(["IDENTITY.md", "SOUL.md", "MEMORY.md", "HEARTBEAT.md", "TOOLS.md"]);
export type SpaceFileName = z.output<typeof spaceFileNameSchema>;

export const memoryCategorySchema = z.enum(["preference", "decision", "fact", "lesson", "project", "contact"]);
export type MemoryCategory = z.output<typeof memoryCategorySchema>;

export const memoryEntrySchema = z
  .object({
    id: z.string(),
    category: z.string(),
    date: z.string(),
    text: z.string(),
  })
  .strict();
export type MemoryEntry = z.output<typeof memoryEntrySchema>;

export const memoryHitSchema = z
  .object({
    source: z.enum(["private", "shared", "openviking"]),
    file: z.string(),
    title: z.string(),
    snippet: z.string(),
    score: z.number(),
    tier: z.enum(["L0", "L1", "L2"]).optional(),
    uri: z.string().optional(),
  })
  .strict();
export type MemoryHit = z.output<typeof memoryHitSchema>;

export const spaceFilesGetRpc = defineRpc({
  name: "im.space.files.get",
  input: connectionId,
  output: z
    .object({
      spacePath: z.string().nullable(),
      exists: z.boolean(),
      files: z.object({
        identity: z.string(),
        soul: z.string(),
        memory: z.string(),
        heartbeat: z.string(),
        tools: z.string().default(""),
      }),
      soulBody: z.string().optional(),
      memoryEntries: z.array(memoryEntrySchema),
      dailyLogs: z.array(
        z.object({
          date: z.string(),
          filename: z.string(),
          preview: z.string(),
          size: z.number().int().nonnegative(),
        }),
      ),
      sharedMemoryAvailable: z.boolean(),
    })
    .strict(),
});
export type SpaceFilesSnapshot = z.output<typeof spaceFilesGetRpc.output>;

export const spaceFilesSaveRpc = defineRpc({
  name: "im.space.files.save",
  input: connectionId.extend({
    file: spaceFileNameSchema,
    content: z.string().max(120_000),
    bodyOnly: z.boolean().optional(),
  }),
  output: z.object({ ok: z.boolean(), spacePath: z.string() }).strict(),
});

export const memorySearchRpc = defineRpc({
  name: "im.memory.search",
  input: connectionId.extend({
    query: z.string().max(500),
    includeShared: z.boolean().optional(),
    scope: z.enum(["all", "private", "shared"]).optional(),
    limit: z.number().int().min(1).max(30).optional(),
  }),
  output: z.object({ hits: z.array(memoryHitSchema) }).strict(),
});

export const memorySaveRpc = defineRpc({
  name: "im.memory.save",
  input: connectionId.extend({
    text: z.string().trim().min(1).max(2_000),
    category: memoryCategorySchema.default("fact"),
    supersedes: z.string().max(64).optional(),
    dailyOnly: z.boolean().optional(),
  }),
  output: z.object({ entry: memoryEntrySchema }).strict(),
});

export const memoryForgetRpc = defineRpc({
  name: "im.memory.forget",
  input: connectionId.extend({
    entryId: z.string().min(1).max(64),
  }),
  output: z.object({ removed: z.boolean() }).strict(),
});

export const memoryConsolidateRpc = defineRpc({
  name: "im.memory.consolidate",
  input: connectionId,
  output: z.object({ ok: z.boolean(), summary: z.string() }).strict(),
});

export const memoryTestRpc = defineRpc({
  name: "im.memory.test",
  input: connectionId.extend({
    url: z.string().trim().max(300).optional(),
    apiKey: z.string().max(512).optional(),
    saveKey: z.boolean().optional(),
  }),
  output: z
    .object({
      ok: z.boolean(),
      backend: z.enum(["local", "openviking"]),
      detail: z.string(),
    })
    .strict(),
});

export const memoryOverviewEntrySchema = memoryEntrySchema
  .extend({
    uri: z.string().optional(),
    source: z.enum(["openviking", "local"]).default("local"),
  })
  .strict();
export type MemoryOverviewEntry = z.output<typeof memoryOverviewEntrySchema>;

export const sharedMemoryGroupSchema = z.enum(["preferences", "entities", "experiences", "events", "other"]);
export type SharedMemoryGroup = z.output<typeof sharedMemoryGroupSchema>;

export const sharedMemoryNodeSchema = z
  .object({
    uri: z.string(),
    name: z.string(),
    label: z.string(),
    group: sharedMemoryGroupSchema,
    size: z.number().int().nonnegative(),
    modTime: z.string().nullable(),
    readonly: z.boolean(),
  })
  .strict();
export type SharedMemoryNode = z.output<typeof sharedMemoryNodeSchema>;

export const memoryOverviewRpc = defineRpc({
  name: "im.memory.overview",
  input: connectionId,
  output: z
    .object({
      engine: z.enum(["openviking", "local"]),
      connected: z.boolean(),
      endpoint: z.string(),
      namespace: z.string(),
      error: z.string().nullable(),
      inheritShared: z.boolean(),
      privateEntries: z.array(memoryOverviewEntrySchema),
      sharedNodes: z.array(sharedMemoryNodeSchema),
      layeredSummary: z.string().nullable(),
    })
    .strict(),
});
export type MemoryOverviewSnapshot = z.output<typeof memoryOverviewRpc.output>;

export const memoryReadRpc = defineRpc({
  name: "im.memory.read",
  input: connectionId.extend({
    uri: z.string().trim().min(1).max(600),
  }),
  output: z
    .object({
      uri: z.string(),
      title: z.string(),
      readonly: z.boolean(),
      overview: z.string().nullable(),
      content: z.string(),
    })
    .strict(),
});
export type MemoryDocumentView = z.output<typeof memoryReadRpc.output>;

export const openVikingGlobalStateSchema = z
  .object({
    enabled: z.boolean(),
    url: z.string(),
    hasApiKey: z.boolean(),
    ok: z.boolean(),
    detail: z.string(),
    latencyMs: z.number().int().nonnegative().nullable(),
  })
  .strict();
export type OpenVikingGlobalState = z.output<typeof openVikingGlobalStateSchema>;

export const openVikingGlobalGetRpc = defineRpc({
  name: "im.openviking.get",
  input: empty,
  output: openVikingGlobalStateSchema,
});

export const openVikingGlobalSaveRpc = defineRpc({
  name: "im.openviking.save",
  input: z
    .object({
      enabled: z.boolean(),
      url: z.string().trim().max(300),
      apiKey: z.string().max(512).optional(),
      syncExistingBots: z.boolean().optional(),
    })
    .strict(),
  output: openVikingGlobalStateSchema.extend({
    syncedBots: z.number().int().nonnegative(),
  }),
});

export const spaceCapabilitiesGetRpc = defineRpc({
  name: "im.space.capabilities.get",
  input: connectionId,
  output: z
    .object({
      spacePath: z.string().nullable(),
      exists: z.boolean(),
      capabilities: spaceCapabilitiesSchema,
      toolsMarkdown: z.string(),
    })
    .strict(),
});

export const spaceCapabilitiesSaveRpc = defineRpc({
  name: "im.space.capabilities.save",
  input: connectionId.extend({
    capabilities: spaceCapabilitiesSchema,
  }),
  output: z
    .object({
      ok: z.boolean(),
      spacePath: z.string(),
      capabilities: spaceCapabilitiesSchema,
      toolsMarkdown: z.string(),
    })
    .strict(),
});

// ---------------------------------------------------------------------------
// Croner Scheduler RPCs
// ---------------------------------------------------------------------------

export const schedulesListRpc = defineRpc({
  name: "im.schedules.list",
  input: z.object({ connectionId: z.uuid().optional() }).strict().default({}),
  output: z.object({ schedules: z.array(scheduleEntrySchema) }).strict(),
});

export const schedulesUpsertRpc = defineRpc({
  name: "im.schedules.upsert",
  input: z
    .object({
      id: z.string().min(1).max(128).optional(),
      connectionId: z.uuid(),
      chatId: z.string().max(256).nullable().optional(),
      name: z.string().trim().min(1).max(120),
      kind: scheduleKindSchema,
      trigger: scheduleTriggerSchema,
      payload: z.string().max(8_000).optional(),
      enabled: z.boolean().optional(),
    })
    .strict(),
  output: z.object({ schedule: scheduleEntrySchema }).strict(),
});

export const schedulesDeleteRpc = defineRpc({
  name: "im.schedules.delete",
  input: z.object({ id: z.string().min(1).max(128) }).strict(),
  output: z.object({ removed: z.boolean() }).strict(),
});

export const scheduleRunSchema = z
  .object({
    id: z.string(),
    scheduleId: z.string(),
    botId: z.string(),
    scheduleName: z.string(),
    kind: scheduleKindSchema,
    triggerSource: z.enum(["auto", "manual", "catchup"]),
    status: z.enum(["ok", "error", "skipped"]),
    delivered: z.boolean(),
    detail: z.string(),
    outputPreview: z.string(),
    durationMs: z.number().int().nonnegative(),
    startedAt: z.string(),
  })
  .strict();
export type ScheduleRunView = z.output<typeof scheduleRunSchema>;

export const schedulesRunsRpc = defineRpc({
  name: "im.schedules.runs",
  input: z
    .object({
      scheduleId: z.string().min(1).max(128).optional(),
      botId: z.uuid().optional(),
      limit: z.number().int().min(1).max(100).optional(),
    })
    .strict()
    .default({}),
  output: z.object({ runs: z.array(scheduleRunSchema) }).strict(),
});

export const schedulesRunNowRpc = defineRpc({
  name: "im.schedules.run",
  input: z.object({ id: z.string().min(1).max(128) }).strict(),
  output: z
    .object({
      ok: z.boolean(),
      status: z.enum(["ok", "error", "skipped"]),
      delivered: z.boolean().optional(),
      detail: z.string().nullable(),
    })
    .strict(),
});

// ---------------------------------------------------------------------------
// Bot-to-Bot Collaboration (A2A) RPCs
// ---------------------------------------------------------------------------

export const peerBotCardSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    channel: z.enum(BOT_CHANNEL_IDS),
    role: z.string(),
    description: z.string(),
    skills: z.array(z.string()),
    spacePath: z.string().nullable(),
    enabled: z.boolean(),
    ready: z.boolean(),
    discoverable: z.boolean(),
    acceptsDelegation: z.boolean(),
  })
  .strict();
export type PeerBotCard = z.output<typeof peerBotCardSchema>;

export const a2aLogsRpc = defineRpc({
  name: "im.a2a.logs",
  input: z
    .object({
      botId: z.uuid().optional(),
      limit: z.number().int().min(1).max(100).optional(),
    })
    .strict()
    .default({}),
  output: z
    .object({
      peers: z.array(peerBotCardSchema),
      logs: z.array(a2aLogEntrySchema),
    })
    .strict(),
});

export const a2aAskRpc = defineRpc({
  name: "im.a2a.ask",
  input: z
    .object({
      fromBotId: z.uuid(),
      toBotId: z.uuid(),
      prompt: z.string().trim().min(1).max(8_000),
      mode: z.enum(["sync", "notify"]).default("sync"),
    })
    .strict(),
  output: z
    .object({
      ok: z.boolean(),
      traceId: z.string(),
      status: z.enum(["ok", "error", "blocked"]),
      reply: z.string().nullable(),
      error: z.string().nullable(),
      durationMs: z.number().int().nonnegative(),
    })
    .strict(),
});

// ---------------------------------------------------------------------------
// Live Playground Chat, Direct Paseo Open & Unified Activity Stream RPCs
// ---------------------------------------------------------------------------

export const botChatRpc = defineRpc({
  name: "im.bot.chat",
  input: z
    .object({
      id: z.uuid(),
      message: z.string().trim().min(1).max(8_000),
      reset: z.boolean().optional(),
    })
    .strict(),
  output: z
    .object({
      reply: z.string(),
      agentId: z.string(),
      durationMs: z.number().int().nonnegative(),
    })
    .strict(),
});

export const botOpenChatRpc = defineRpc({
  name: "im.bot.open_chat",
  input: connectionId,
  output: z
    .object({
      agentId: z.string(),
    })
    .strict(),
});

export const botSendCardRpc = defineRpc({
  name: "im.bot.send_card",
  input: z
    .object({
      id: z.uuid(),
      chatId: z.string().trim().max(256).optional(),
      kind: z.enum(["reminder", "alert", "question", "notice", "error"]).default("notice"),
      style: z.enum(["action_card", "link", "interactive"]).optional(),
      title: z.string().trim().min(1).max(100),
      subtitle: z.string().trim().max(160).optional(),
      summary: z.string().trim().min(1).max(4_000),
      coverImage: z.string().trim().max(1_024).optional(),
      fields: z
        .array(
          z
            .object({
              label: z.string().trim().min(1).max(30),
              value: z.string().trim().min(1).max(120),
            })
            .strict(),
        )
        .max(6)
        .optional(),
      actionUrl: z.string().trim().max(2_000).optional(),
      actionLabel: z.string().trim().max(40).optional(),
      footer: z.string().trim().max(160).optional(),
    })
    .strict(),
  output: z
    .object({
      delivered: z.boolean(),
      chatId: z.string().nullable(),
      messageId: z.string().nullable(),
      coverImageUrl: z.string().nullable(),
    })
    .strict(),
});

export const botGenerateImageRpc = defineRpc({
  name: "im.bot.generate_image",
  input: z
    .object({
      id: z.uuid(),
      prompt: z.string().trim().min(1).max(2_000),
      count: z.number().int().min(1).max(4).default(1),
      aspectRatio: z.enum(["1:1", "16:9", "9:16", "4:3", "3:4", "2:1"]).default("16:9"),
      bundleName: z.string().trim().max(64).optional(),
      provider: z.string().trim().max(120).optional(),
      referenceImages: z.array(z.string().trim().min(1).max(1_024)).max(4).optional(),
      visibleInPaseo: z.boolean().optional(),
    })
    .strict(),
  output: z
    .object({
      provider: z.string(),
      subagentId: z.string(),
      relativeOutputDir: z.string(),
      galleryUrl: z.string().nullable().optional(),
      images: z.array(
        z
          .object({
            filename: z.string(),
            relativePath: z.string(),
            url: z.string().nullable(),
            size: z.number().int().nonnegative(),
          })
          .strict(),
      ),
      archive: z
        .object({
          filename: z.string(),
          downloadName: z.string(),
          url: z.string(),
          size: z.number().int().nonnegative(),
          fileCount: z.number().int().positive(),
        })
        .strict()
        .nullable(),
    })
    .strict(),
});

export const botOpenImageStudioRpc = defineRpc({
  name: "im.bot.open_image_studio",
  input: z
    .object({
      id: z.uuid(),
      chatId: z.string().trim().max(256).optional(),
      initialPrompt: z.string().trim().max(2_000).optional(),
      title: z.string().trim().max(100).optional(),
    })
    .strict(),
  output: z
    .object({
      delivered: z.boolean(),
      chatId: z.string().nullable(),
      messageId: z.string().nullable(),
      studioUrl: z.string().nullable(),
    })
    .strict(),
});

export const botActivityRpc = defineRpc({
  name: "im.bot.activity",
  input: z
    .object({
      id: z.uuid(),
      limit: z.number().int().min(1).max(100).optional(),
    })
    .strict(),
  output: z
    .object({
      events: z.array(activityEventSchema),
    })
    .strict(),
});

export const recentActivityRpc = defineRpc({
  name: "im.activity.recent",
  input: z
    .object({
      botId: z.uuid().optional(),
      limit: z.number().int().min(1).max(100).optional(),
    })
    .strict()
    .default({}),
  output: z
    .object({
      events: z.array(activityEventSchema),
    })
    .strict(),
});

// ---------------------------------------------------------------------------
// Webhooks, Health Monitor, Config Snapshots/Templates & Paseo Admin RPCs
// ---------------------------------------------------------------------------

export const webhooksListRpc = defineRpc({
  name: "im.webhooks.list",
  input: z.object({ connectionId: z.uuid().optional() }).strict(),
  output: z
    .object({
      publicBaseUrl: z.string().nullable(),
      webhooks: z.array(webhookEntrySchema),
    })
    .strict(),
});

export const webhooksUpsertRpc = defineRpc({
  name: "im.webhooks.upsert",
  input: z
    .object({
      id: z.string().max(128).optional(),
      name: z.string().trim().min(1).max(120),
      connectionId: z.uuid(),
      chatId: z.string().trim().min(1).max(256),
      source: webhookSourceSchema.default("generic"),
      enabled: z.boolean().default(true),
      promptTemplate: z.string().max(4_000).default(""),
      cooldownSec: z.number().int().min(0).max(86_400).default(120),
      rotateSecret: z.boolean().optional(),
    })
    .strict(),
  output: z
    .object({
      webhook: webhookEntrySchema,
      url: z.string().nullable(),
      rawToken: z.string().optional(),
    })
    .strict(),
});

export const webhooksDeleteRpc = defineRpc({
  name: "im.webhooks.delete",
  input: z.object({ id: z.string().min(1).max(128) }).strict(),
  output: z.object({ deleted: z.boolean() }).strict(),
});

export const webhooksTestRpc = defineRpc({
  name: "im.webhooks.test",
  input: z
    .object({
      id: z.string().min(1).max(128),
      payload: z.record(z.string(), z.unknown()).optional(),
    })
    .strict(),
  output: z
    .object({
      status: z.number().int(),
      body: z.record(z.string(), z.unknown()),
    })
    .strict(),
});

export const componentHealthSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    kind: z.enum(["channel", "openviking", "callback", "console", "daemon"]),
    status: z.enum(["healthy", "degraded", "down"]),
    detail: z.string(),
    consecutiveFailures: z.number().int().nonnegative(),
    lastCheckedAt: z.string(),
  })
  .strict();

export const healthStatusRpc = defineRpc({
  name: "im.health.status",
  input: z.object({ refresh: z.boolean().optional() }).strict(),
  output: z
    .object({
      overall: z.enum(["healthy", "degraded", "down"]),
      checkedAt: z.string(),
      components: z.array(componentHealthSchema),
    })
    .strict(),
});

export const snapshotSummarySchema = z
  .object({
    id: z.string(),
    reason: z.string(),
    createdAt: z.string(),
    botCount: z.number().int().nonnegative(),
    botNames: z.array(z.string()),
  })
  .strict();

export const snapshotsListRpc = defineRpc({
  name: "im.snapshots.list",
  input: z.object({ limit: z.number().int().min(1).max(50).optional() }).strict(),
  output: z.object({ snapshots: z.array(snapshotSummarySchema) }).strict(),
});

export const snapshotsRollbackRpc = defineRpc({
  name: "im.snapshots.rollback",
  input: z.object({ id: z.string().min(1).max(128) }).strict(),
  output: z.object({ rolledBack: z.boolean(), botCount: z.number().int().nonnegative() }).strict(),
});

export const templateExportRpc = defineRpc({
  name: "im.template.export",
  input: connectionId,
  output: z.object({ template: z.record(z.string(), z.unknown()) }).strict(),
});

export const templateImportRpc = defineRpc({
  name: "im.template.import",
  input: z
    .object({
      template: z.record(z.string(), z.unknown()),
      name: z.string().trim().min(1).max(80).optional(),
      spacePath: z.string().trim().min(1).max(1024).optional(),
    })
    .strict(),
  output: z.object({ connection: connectionSchema }).strict(),
});

export const paseoOverviewRpc = defineRpc({
  name: "im.paseo.overview",
  input: z.object({}).strict(),
  output: z
    .object({
      projects: z.array(z.record(z.string(), z.unknown())),
      plugins: z.array(z.record(z.string(), z.unknown())),
      agents: z.array(z.record(z.string(), z.unknown())),
      fetchedAt: z.string(),
    })
    .strict(),
});

export const runtimeCompatSchema = z
  .object({
    ok: z.boolean(),
    pluginVersion: z.string(),
    nodeVersion: z.string(),
    requiredNode: z.string(),
    nodeOk: z.boolean(),
    paseoVersion: z.string().nullable(),
    requiredPaseo: z.string(),
    paseoOk: z.boolean().nullable(),
    warnings: z.array(z.string()),
  })
  .strict();
export type RuntimeCompat = z.output<typeof runtimeCompatSchema>;

export const consoleInfoSchema = z
  .object({
    enabled: z.boolean(),
    active: z.boolean(),
    host: z.string(),
    port: z.number().int().min(0).max(65535),
    boundPort: z.number().int().nullable(),
    localUrl: z.string(),
    publicUrl: z.string().nullable(),
    openUrl: z.string(),
    restarts: z.number().int().nonnegative(),
    lastError: z.string().nullable(),
    compat: runtimeCompatSchema.optional(),
  })
  .strict();
export type ConsoleInfo = z.output<typeof consoleInfoSchema>;

export const consoleInfoRpc = defineRpc({
  name: "im.console.info",
  input: empty,
  output: consoleInfoSchema,
});

export const consoleConfigSaveRpc = defineRpc({
  name: "im.console.config.save",
  input: z
    .object({
      enabled: z.boolean(),
      host: z.string().trim().min(1).max(120).default("127.0.0.1"),
      port: z.number().int().min(1).max(65535).default(18794),
      publicUrl: z.string().trim().max(500).default(""),
    })
    .strict(),
  output: consoleInfoSchema,
});

export const paseoPluginControlRpc = defineRpc({
  name: "im.paseo.plugin.control",
  input: z
    .object({
      action: z.enum(["list", "logs", "init", "reload", "enable", "disable", "install"]),
      pluginId: z.string().trim().max(128).optional(),
      directory: z.string().trim().max(512).optional(),
      source: z.string().trim().max(512).optional(),
    })
    .strict(),
  output: z
    .object({
      ok: z.boolean(),
      output: z.string(),
    })
    .strict(),
});

// ---------------------------------------------------------------------------
// Outbox Dead-Letter & Owner Alert Incident Read-Only Views
// ---------------------------------------------------------------------------

/** 统一出站队列与死信只读视图（供控制台、前端与服务端共享）。 */
export interface OutboundQueueItemView {
  readonly id: string;
  readonly dedupeKey: string;
  readonly source: "schedule" | "webhook" | "card" | "deferred" | "studio" | "turn_relay" | "trigger";
  readonly sourceId: string | null;
  readonly sourceName: string;
  readonly botId: string;
  readonly channel: string;
  readonly chatId: string;
  readonly status:
    | "pending"
    | "sending"
    | "retry"
    | "delivered"
    | "uncertain"
    | "dead_letter"
    | "replayed"
    | "forwarded"
    | "discarded";
  readonly errorClass: string | null;
  readonly errorCode: string | null;
  readonly lastError: string | null;
  readonly attempts: number;
  readonly maxAttempts: number;
  readonly nextAttemptAt: number;
  readonly expiresAt: number;
  readonly providerMsgId: string | null;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly payload?: {
    readonly text: string;
    readonly threadId?: string;
    readonly replyToId?: string;
  };
  readonly replayAudit?: readonly {
    readonly action: "replay" | "forward" | "discard";
    readonly at: number;
    readonly targetChatId?: string;
    readonly targetBotId?: string;
    readonly providerMsgId?: string | null;
    readonly detail?: string;
  }[];
}

/** 主人告警事件只读视图（供控制台、前端与服务端共享）。 */
export interface AlertIncidentView {
  readonly id: string;
  readonly dedupeKey: string;
  readonly severity: "critical" | "warning" | "info";
  readonly category: string;
  readonly botId: string | null;
  readonly chatId: string | null;
  readonly title: string;
  readonly detail: string;
  readonly playbookHint: string;
  readonly deadLetterId: string | null;
  readonly state: "open" | "acked" | "resolved";
  readonly occurrences: number;
  readonly lastNotifiedAt: number | null;
  readonly pendingNotify: boolean;
  readonly notifiedVia: string;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly resolvedAt: number | null;
}
