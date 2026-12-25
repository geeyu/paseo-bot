/**
 * 知音楼（Yach）富卡片（sscard / action_card / link）与链接封装工具。
 * Schema strictly aligned with https://yach-open.zhiyinlou.com/api/reference/ent/notification/消息类型与数据格式.html
 * and https://yach-open.zhiyinlou.com/cli/reference/sscard.html (verified live with code=200).
 *
 * Platform-agnostic Markdown image & stream-tail helpers live in `server/media/markdown-images.ts`
 * and are re-exported here for full backward compatibility.
 */
import type { OutboundCard, OutboundCardKind } from "../../../shared/model.ts";
import type { YachActionCardPayload, YachLinkPayload, YachSscardComponent, YachSscardPayload } from "./api.ts";

export {
  computeStreamTail,
  computeStreamTail as computeYachStreamTail,
  decodeDataImageUri,
  extractMarkdownImages,
  findPendingImageTokenStart,
  prepareOutboundImages,
  type ExtractedMarkdownImage,
  type ExtractMarkdownImagesOptions,
  type PrepareOutboundImagesOptions,
} from "../../media/markdown-images.ts";

const MAX_TITLE_CHARS = 100;
const MAX_SINGLE_TITLE_CHARS = 20;
const MAX_MARKDOWN_CHARS = 4_800;
const MAX_LAST_MSG_CHARS = 100;
const MAX_FIELDS = 6;
const MAX_WEBVIEW_URL_CHARS = 1_800;

const CARD_ACCENT_HEX: Record<OutboundCardKind, string> = {
  reminder: "1677ff",
  alert: "d46b08",
  question: "722ed1",
  notice: "1f2227",
  error: "cf1322",
};

const DEFAULT_ACTION_LABELS: Record<OutboundCardKind, string> = {
  reminder: "在 Paseo 中打开",
  alert: "查看详情",
  question: "在 Paseo 中查看",
  notice: "查看详情",
  error: "在 Paseo 中处理",
};

/** Wrap an external/Paseo URL with Yach's official webview jump scheme so desktop
 * and mobile clients can invoke `paseo://` or open HTTPS cleanly.
 * For HTTP(S) URLs, pass `pcSlide: true` to open in Yach's PC right sidebar and
 * `browserUrl: true` to expose the native "Open in Browser" button in the sidebar header. */
export function toYachWebviewUrl(
  targetUrl: string,
  options?: { pcSlide?: boolean; browserUrl?: boolean },
): string {
  const trimmed = targetUrl.trim();
  if (!trimmed) return "";
  if (/^yach:\/\//i.test(trimmed)) {
    if (options?.pcSlide && !/[?&]pc_slide=/i.test(trimmed)) {
      const sep = trimmed.includes("?") ? "&" : "?";
      return `${trimmed}${sep}pc_slide=true`;
    }
    return trimmed;
  }
  const encoded = encodeURIComponent(trimmed);
  const isHttp = /^https?:\/\//i.test(trimmed);
  let url = `yach://yach.zhiyinlou.com/session/webview?url=${encoded}`;
  if (isHttp && options?.pcSlide) url += "&pc_slide=true";
  if (isHttp && options?.browserUrl) {
    const browserParam = `&browser_url=${encoded}`;
    if (url.length + browserParam.length <= MAX_WEBVIEW_URL_CHARS) {
      url += browserParam;
    }
  }
  return url;
}

/** Build a Paseo deep-link URL (`paseo://h/<serverId>/agent/<agentId>`). */
export function buildPaseoAgentUrl(serverId: string | null | undefined, agentId?: string | null): string | undefined {
  const host = serverId?.trim();
  if (!host) return undefined;
  const agent = agentId?.trim();
  return agent ? `paseo://h/${host}/agent/${agent}` : `paseo://h/${host}`;
}

/** 按 Unicode 码点安全截断文本，杜绝劈裂 4 字节 Emoji 代理对导致 OAPI JSON 拒收。 */
export function clampText(value: string, maxChars: number): string {
  if (maxChars <= 0) return "";
  const normalized = value.trim();
  const codePoints = Array.from(normalized);
  if (codePoints.length <= maxChars) return normalized;
  if (maxChars === 1) return "…";
  return `${codePoints.slice(0, maxChars - 1).join("")}…`;
}

function plainPreview(markdown: string, maxChars: number): string {
  const stripped = markdown
    .replace(/```[\s\S]*?```/g, " [代码] ")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/<[^>]+>/g, " ")
    .replace(/^[#>*\-+\s]+/gm, "")
    .replace(/[*_~]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return clampText(stripped || "消息通知", maxChars);
}

function i18n(zh: string, en?: string): { i18n: { zh_cn: string; en_us: string } } {
  const text = zh.trim();
  return { i18n: { zh_cn: text, en_us: (en ?? text).trim() } };
}

/** Build an official Yach `sscard` interactive card payload. */
export function buildYachSscardPayload(text: string, card: OutboundCard): YachSscardPayload {
  const title = clampText(card.title || "通知", MAX_TITLE_CHARS);
  const body = clampText(text.trim() || title, MAX_MARKDOWN_CHARS);
  const accent = CARD_ACCENT_HEX[card.kind] ?? "1f2227";

  const components: YachSscardComponent[] = [
    {
      id: "card_header",
      type: "header",
      title: i18n(title),
      text_color: accent,
    },
  ];

  const coverUrl = card.coverImageUrl?.trim() && /^https?:\/\//i.test(card.coverImageUrl.trim())
    ? card.coverImageUrl.trim()
    : "";
  if (coverUrl) {
    components.push({
      id: "cover_image",
      type: "image",
      url: coverUrl,
      preview: 1,
      width: 200,
      height: 100,
    });
  }

  const fields = (card.fields ?? [])
    .filter((entry) => entry.label.trim() && entry.value.trim())
    .slice(0, MAX_FIELDS);

  fields.forEach((field, index) => {
    components.push({
      id: `meta_${index + 1}`,
      type: "double_text",
      left_width: 3,
      left_content: {
        type: "plain_text",
        ...i18n(clampText(field.label, 30)),
        text_color: "8c8c8c",
        text_align: "left",
      },
      right_content: {
        type: "plain_text",
        ...i18n(clampText(field.value, 120)),
        text_color: "1f2227",
        text_align: "left",
      },
    });
  });

  if (fields.length > 0) {
    components.push({ id: "meta_divider", type: "line", color: "e9e9e9" });
  }

  components.push({
    id: "body_md",
    type: "text",
    content: {
      type: "markdown",
      ...i18n(body),
    },
  });

  const jumpUrl = card.actionUrl?.trim()
    ? toYachWebviewUrl(card.actionUrl, { pcSlide: true, browserUrl: true })
    : "";
  const interactiveActions = (card.actions ?? []).filter((act) => act.label.trim() && act.callbackUrl.trim()).slice(0, 6);
  const footerText = (card.footer ?? card.subtitle ?? "").trim();

  if (jumpUrl && interactiveActions.length === 0) {
    components.push({
      id: "card_link",
      type: "link",
      url: jumpUrl,
    });
  }

  if (interactiveActions.length > 0 || jumpUrl || footerText) {
    components.push({ id: "footer_divider", type: "line", color: "e9e9e9" });
  }

  if (interactiveActions.length > 0) {
    components.push({
      id: "interactive_actions",
      type: "button",
      frame_style: 1,
      ...(card.mutuallyExclusive === false ? {} : { mutually_exclusive: 1 as const }),
      update_msg: false,
      content: interactiveActions.map((act, index) => {
        const colors =
          act.style === "primary"
            ? { text_color: "ffffff", border_color: "1677ff", background_color: "1677ff" }
            : act.style === "danger"
              ? { text_color: "ffffff", border_color: "cf1322", background_color: "cf1322" }
              : { text_color: "286cfb", border_color: "286cfb", background_color: "ffffff" };
        const label = clampText(act.label, MAX_SINGLE_TITLE_CHARS);
        const safeId = act.id.replace(/[^a-zA-Z0-9_]/g, "_").slice(0, 40) || `act_${index + 1}`;
        return {
          id: safeId,
          disable: 0 as const,
          text: i18n(label),
          action_type: "request" as const,
          url: act.callbackUrl,
          extra: act.extra,
          repeat_commit: 0 as const,
          ...colors,
          ...(act.clickedLabel
            ? {
                click_success: {
                  ...i18n(clampText(act.clickedLabel, MAX_SINGLE_TITLE_CHARS)),
                  text_color: "595959",
                  border_color: "d9d9d9",
                  background_color: "f5f5f5",
                },
              }
            : {}),
          ...(act.confirm
            ? {
                confirm: {
                  title: i18n(clampText(act.confirm.title, 40)),
                  content: i18n(clampText(act.confirm.content, 160)),
                },
              }
            : {}),
        };
      }),
    });
  }

  if (jumpUrl) {
    const label = clampText(card.actionLabel?.trim() || DEFAULT_ACTION_LABELS[card.kind], MAX_SINGLE_TITLE_CHARS);
    components.push({
      id: "actions",
      type: "button",
      frame_style: 1,
      content: [
        {
          id: "open_action",
          disable: 0,
          text: i18n(label),
          action_type: "forward",
          url: jumpUrl,
          text_color: "286cfb",
          border_color: "286cfb",
          background_color: "ffffff",
        },
      ],
    });
  }

  if (footerText) {
    components.push({
      id: "footnote",
      type: "note",
      text_color: "8c8c8c",
      text_alignment: 0,
      title: i18n(clampText(footerText, 120)),
    });
  }

  return {
    msgtype: "sscard",
    last_msg: plainPreview(`${title}：${body}`, MAX_LAST_MSG_CHARS),
    sscard: components,
  };
}

/** Build an official Yach `action_card` payload (native cover image + title +
 * Markdown summary + bottom jump bar with PC sidebar & browser-open support). */
export function buildYachActionCardPayload(text: string, card: OutboundCard): YachActionCardPayload {
  const title = clampText(card.title || "通知", MAX_TITLE_CHARS);
  const fields = (card.fields ?? [])
    .filter((entry) => entry.label.trim() && entry.value.trim())
    .slice(0, MAX_FIELDS);

  const sections: string[] = [];
  if (fields.length > 0) {
    sections.push(fields.map((field) => `- **${field.label.trim()}**：${field.value.trim()}`).join("\n"));
  }
  if (text.trim()) {
    sections.push(text.trim());
  }
  const footerText = (card.footer ?? card.subtitle ?? "").trim();
  if (footerText) {
    sections.push(`> ${footerText}`);
  }

  const markdown = clampText(sections.join("\n\n") || title, MAX_MARKDOWN_CHARS);
  const coverUrl = card.coverImageUrl?.trim() && /^https?:\/\//i.test(card.coverImageUrl.trim())
    ? card.coverImageUrl.trim()
    : "";
  const jumpUrl = card.actionUrl?.trim()
    ? toYachWebviewUrl(card.actionUrl, { pcSlide: true, browserUrl: true })
    : "";
  const singleTitle = clampText(
    card.actionLabel?.trim() || DEFAULT_ACTION_LABELS[card.kind],
    MAX_SINGLE_TITLE_CHARS,
  );

  return {
    msgtype: "action_card",
    action_card: {
      title,
      content_title: title,
      markdown,
      ...(coverUrl ? { image: coverUrl } : {}),
      ...(jumpUrl
        ? {
            single_title: singleTitle,
            single_url: jumpUrl,
            btn_type: 1,
          }
        : {}),
    },
  };
}

/** Build an official Yach `link` card payload (compact cover thumbnail + title +
 * short summary + whole-card jump URL). */
export function buildYachLinkPayload(text: string, card: OutboundCard): YachLinkPayload {
  const title = clampText(card.title || "通知", MAX_TITLE_CHARS);
  const fields = (card.fields ?? [])
    .filter((entry) => entry.label.trim() && entry.value.trim())
    .slice(0, MAX_FIELDS);
  const combined = [
    fields.map((field) => `${field.label.trim()}：${field.value.trim()}`).join(" · "),
    text.trim(),
  ]
    .filter(Boolean)
    .join(" — ");
  const summary = plainPreview(combined || title, 500);
  const coverUrl = card.coverImageUrl?.trim() && /^https?:\/\//i.test(card.coverImageUrl.trim())
    ? card.coverImageUrl.trim()
    : "";
  const rawUrl = card.actionUrl?.trim() || "";
  const messageUrl = rawUrl ? toYachWebviewUrl(rawUrl, { pcSlide: true }) : "";

  return {
    msgtype: "link",
    link: {
      title,
      text: summary,
      pic_url: coverUrl,
      message_url: messageUrl,
    },
  };
}
