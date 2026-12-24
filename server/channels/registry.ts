import type { ChannelDefinition } from "./types.ts";
import { definition as feishu } from "./feishu/index.ts";
import { definition as qq } from "./qq/index.ts";
import { definition as weixin } from "./weixin/index.ts";
import { definition as yach } from "./yach/index.ts";
import type { ChannelId } from "../../shared/model.ts";

export const CHANNEL_DEFINITIONS: Record<ChannelId, ChannelDefinition> = {
  feishu,
  qq,
  weixin,
  yach,
};
