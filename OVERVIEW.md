# Bots for Paseo (`paseo-bot`)

One Space, one bot for Paseo — completely self-contained. Connect **WeChat (iLink)**, **Yach (知音楼)**, **Feishu (Lark)**, **QQ**, or **local Space-only bots** to Paseo agents with dedicated Markdown memory vaults, cron/one-shot schedules, A2A collaboration, outbound DLP & HITL security guardrails, and an **embedded, plugin-supervised Bot Console web UI (`http://127.0.0.1:18794/`)**.

![Bot management screen](https://raw.githubusercontent.com/geeyu/paseo-bot/main/assets/screenshots/im-screen-en.png)

## How it works

Each bot binds to a dedicated Space directory (`IDENTITY.md`, `SOUL.md`, `MEMORY.md`, `HEARTBEAT.md`, `capabilities.json`) and optionally attaches a pluggable IM channel adapter running inside the Paseo plugin daemon. A channel-agnostic bridge handles access policy, routing, per-conversation serialization, native progress streaming, clarification replies, HITL approval, outbound DLP redaction, and timeout recovery.

An embedded Hono server runs inside the plugin process (`127.0.0.1:18794` by default) to provide a zero-CDN, five-tab Bot Console for schedules, memory management, capabilities/Space files, webhooks, health monitoring, and config snapshot rollback — automatically supervised and restarted by the plugin with zero external gateway dependencies.

## Setup

Requires Paseo **0.22.0 or newer** (`requirements.paseo: ">=0.22.0"`) and Node.js **22.18.0 or newer**.

After installing the plugin, open **Bots** in the sidebar to create a bot, pick a Space folder and Paseo model/brain, and optionally connect an IM channel:

- **WeChat (iLink)**: scan the QR code directly inside the Paseo screen (private chats only).
- **Yach (知音楼)**: enter your Open Platform Bot `App Key` and `App Secret` (Channel SDK WebSocket long connection).
- **Feishu (Lark)**: enter `App ID`, `App Secret`, and domain (`feishu` / `lark`) with long-connection event subscription enabled.
- **QQ**: enter your QQ Open Platform Bot `AppID` and `AppSecret`.
- **Local Space**: zero external credentials needed.

Click **Open Console** from the plugin screen or **Settings → Plugins → Bots** to open the built-in Bot Console for detailed operations.

## Capabilities

- **Native progress & rich cards**: streaming cards on Yach and Feishu, progressive multi-message updates + typing indicators on WeChat and QQ.
- **Persistent memory & schedules**: local Markdown + Orama full-text search (or optional OpenViking server), cron & one-shot schedules with run history, and HEARTBEAT checklists.
- **Security guardrails**: outbound DLP redaction (`@secretlint/core` + host path/PII masking), deterministic per-bot tool policies, and HITL approval for high-risk actions.
- **Runtime version diagnostics**: automatic Node.js and Paseo version verification at startup, surfaced in Settings and `/healthz`.

![Bot settings tab](https://raw.githubusercontent.com/geeyu/paseo-bot/main/assets/screenshots/settings-en.png)

## Data and network

The plugin connects to the local Paseo daemon using local daemon credentials and communicates only with the IM platform APIs you configure (plus optional self-hosted OpenViking or reverse-proxied callback endpoints if you explicitly enable them). Channel credentials are stored in `0600` files under the plugin data directory; the built-in Bot Console binds to loopback `127.0.0.1` by default.

## Limits

- WeChat runs on an undocumented iLink bot API and may break without notice; account risk applies.
- Voice messages are stored as files, not transcribed.
- Interactive callback cards and hosted public HTML reports/media require an optional HTTPS reverse proxy pointing to the built-in callback port (`127.0.0.1:18791`).
