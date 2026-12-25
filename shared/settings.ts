/** Global plugin settings document, persisted by the Paseo host. */
import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

export const imSettings = defineSettings({
  id: "global",
  scope: "host",
  version: 1,
  schema: z
    .object({
      imageMaxDownloadMb: z.number().min(1).max(200).default(30),
      imageMaxSingleMb: z.number().min(1).max(20).default(5),
      imageMaxTotalMb: z.number().min(1).max(100).default(20),
      imageMaxCount: z.number().int().min(1).max(20).default(20),
      busyMode: z.enum(["queue", "steer"]).default("queue"),
      attachmentTtlHours: z.number().min(-1).max(8760).default(168),
      deferTimeoutMinutes: z.number().int().min(5).max(720).default(30),
      /** 主人告警首选机器人 ID，留空时自动优先选用健康的知音楼主人私聊机器人。 */
      ownerAlertBotId: z.string().max(128).default(""),
      /** 主人告警目标私聊会话，留空时自动解析。 */
      ownerAlertChatId: z.string().max(256).default(""),
      /** 是否启用告警免打扰时段（严重告警仍可穿透）。 */
      alertQuietHoursEnabled: z.boolean().default(false),
      /** 免打扰开始时间（HH:MM）。 */
      alertQuietHoursStart: z.string().regex(/^\d{2}:\d{2}$/).default("23:00"),
      /** 免打扰结束时间（HH:MM）。 */
      alertQuietHoursEnd: z.string().regex(/^\d{2}:\d{2}$/).default("08:00"),
    })
    .strict(),
});

export type ImSettings = z.output<(typeof imSettings)["schema"]>;
