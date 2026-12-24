/** Channel-neutral message and capability model shared by client and server. */

export const CHANNEL_IDS = [
  "feishu",
  "weixin",
  "qq",
  "yach",
] as const;

export type ChannelId = (typeof CHANNEL_IDS)[number];

/** All bot transport kinds: external IM channels plus standalone internal Space bots. */
export const BOT_CHANNEL_IDS = [
  "internal",
  ...CHANNEL_IDS,
] as const;

export type BotChannelId = (typeof BOT_CHANNEL_IDS)[number];

export type ProgressMode = "edit" | "stream" | "typing" | "none";

export interface NormalizedMedia {
  kind: "image" | "file";
  path: string;
  mime?: string;
  name?: string;
}

export interface NormalizedMessage {
  channel: ChannelId;
  connectionId: string;
  kind: "dm" | "group";
  chatId: string;
  threadId?: string;
  senderId: string;
  senderName?: string;
  messageId: string;
  timestamp: number;
  text?: string;
  media?: NormalizedMedia[];
  replyTo?: { id?: string; text?: string; sender?: string };
  trigger: { mention: boolean; replyToBot: boolean; command: boolean };
}

export interface GroupMembershipEvent {
  chatId: string;
  title?: string;
  added: boolean;
}

export interface ChannelCapabilities {
  progress: ProgressMode;
  markdown: "native" | "html" | "custom" | "plain";
  uploadImage: boolean;
  uploadFile: boolean;
  reactions: boolean;
  typing: boolean;
  maxChunkChars: number;
  threads: boolean;
  /** True when `streamFinish` can deliver arbitrarily long answers inside one
   * streaming card (e.g. Yach `/openapi/v2/msg_content/push` multi-chunk push)
   * without splitting trailing chunks into extra `sendText` messages. */
  streamFullMessage?: boolean;
  /** True when the channel renders interactive action buttons on `OutboundCard`
   * and can update cards in place (e.g. Yach `sscard` + `/normal/message/sscard/update`). */
  interactiveCards?: boolean;
}

export type OutboundCardKind = "reminder" | "alert" | "question" | "notice" | "error";

export interface OutboundCardField {
  label: string;
  value: string;
}

export interface OutboundCardAction {
  id: string;
  label: string;
  style?: "primary" | "secondary" | "danger";
  callbackUrl: string;
  extra: string;
  confirm?: { title: string; content: string };
  clickedLabel?: string;
}

export type OutboundCardStyle = "action_card" | "link" | "interactive";

/** Optional structured card hint for channels that support rich interactive cards
 * (e.g. Yach `action_card` / `link` / `sscard`). Channels without card support simply
 * deliver `OutboundText.text`. */
export interface OutboundCard {
  kind: OutboundCardKind;
  /** Preferred native card layout:
   * - `action_card`: cover image + title + Markdown summary + bottom jump button (ideal for reports & notices)
   * - `link`: compact link-preview card (title + short summary + cover thumbnail + whole-card jump)
   * - `interactive`: interactive callback card (Yach `sscard`, required when `actions` callbacks are present) */
  style?: OutboundCardStyle;
  title: string;
  subtitle?: string;
  /** Optional public HTTPS cover image URL rendered inside rich cards (e.g. Yach `action_card.image` / `link.pic_url` / `sscard` image). */
  coverImageUrl?: string;
  /** Optional local cover image path; channel adapters may upload it to native CDN (e.g. Yach COS) before rendering. */
  coverImagePath?: string;
  fields?: OutboundCardField[];
  actions?: OutboundCardAction[];
  mutuallyExclusive?: boolean;
  actionUrl?: string;
  actionLabel?: string;
  footer?: string;
}

export interface OutboundText {
  chatId: string;
  threadId?: string;
  text: string;
  replyToId?: string;
  card?: OutboundCard;
}

export interface OutboundMedia {
  chatId: string;
  threadId?: string;
  kind: "image" | "file";
  path: string;
  /** Optional publicly reachable HTTPS fallback URL (e.g., built-in gateway
   * `/media/<hex>.<ext>`), used when native media upload lacks permission (such
   * as Yach COS `code=170012`) or the local file is no longer present. */
  url?: string;
  mime?: string;
  name?: string;
  caption?: string;
  replyToId?: string;
}

export type SendResult = { messageId?: string; uncertain?: boolean };

export function conversationKey(
  message: Pick<NormalizedMessage, "kind" | "chatId" | "threadId">,
): string {
  return `${message.kind}:${message.chatId}${message.threadId ? `:${message.threadId}` : ""}`;
}
