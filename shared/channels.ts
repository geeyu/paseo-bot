/** Per-channel UI field specs and display metadata, shared by client forms and
 * server-side credential splitting/validation. */
import { CHANNEL_IDS, type ChannelId } from "./model.ts";

export interface FieldSpec {
  key: string;
  label: string;
  secure?: boolean;
  required?: boolean;
  placeholder?: string;
  help?: string;
}

export interface ChannelSpec {
  id: ChannelId;
  title: string;
  icon: string;
  hint: string;
  fields: FieldSpec[];
  pairing: boolean;
}

export const SECRET_KEYS: Record<ChannelId, string[]> = {
  feishu: ["appSecret"],
  qq: ["appSecret"],
  weixin: ["token"],
  yach: ["appSecret"],
};

function spec(
  id: ChannelId,
  title: string,
  icon: string,
  hint: string,
  fields: FieldSpec[],
  pairing = false,
): ChannelSpec {
  return { id, title, icon, hint, fields, pairing };
}

export const CHANNEL_SPECS: Record<ChannelId, ChannelSpec> = {
  feishu: spec(
    "feishu",
    "飞书",
    "Bird",
    "填写飞书开放平台应用的 App ID 与 App Secret，需要 im:message、im:message:send_as_bot、im:resource、cardkit:card:write、im:message.reactions:write_only 与 im:chat:readonly 权限。",
    [
      { key: "appId", label: "App ID", required: true },
      {
        key: "appSecret",
        label: "App Secret",
        secure: true,
        required: true,
      },
      {
        key: "domain",
        label: "域名",
        placeholder: "feishu 或 lark，默认 feishu",
      },
    ],
  ),
  weixin: spec(
    "weixin",
    "微信",
    "MessageCircle",
    "使用微信扫码登录机器人并配对；仅支持私聊。协议为未公开接口，存在稳定性风险。",
    [],
    true,
  ),
  qq: spec(
    "qq",
    "QQ",
    "MessageSquare",
    "填写 QQ 开放平台机器人的 AppID 与 AppSecret，使用 WebSocket 长连接。",
    [
      { key: "appId", label: "AppID", required: true },
      { key: "appSecret", label: "AppSecret", secure: true, required: true },
    ],
  ),
  yach: spec(
    "yach",
    "知音楼",
    "Building2",
    "填写知音楼开放平台机器人的 App Key 与 App Secret，通过 Channel SDK 长连接接收消息、OAPI 流式卡片回复。",
    [
      { key: "appKey", label: "App Key", required: true },
      { key: "appSecret", label: "App Secret", secure: true, required: true },
      {
        key: "baseUrl",
        label: "OAPI 基址",
        placeholder: "默认 https://yach-oapi.zhiyinlou.com",
      },
      {
        key: "channelAppId",
        label: "Channel AppID",
        placeholder: "默认 yach20001",
      },
      {
        key: "typingExpression",
        label: "处理中表情",
        placeholder: "默认 [认真工作]，填 off 关闭",
      },
    ],
  ),
};

export const CHANNEL_LIST: ChannelSpec[] = CHANNEL_IDS.map(
  (id) => CHANNEL_SPECS[id],
);
