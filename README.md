# paseo-bot

<img src="assets/icon.png" width="96" height="96" alt="paseo-bot logo">

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](./LICENSE)
[![CI](https://github.com/geeyu/paseo-bot/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/geeyu/paseo-bot/actions/workflows/ci.yml)
![Channels](https://img.shields.io/badge/IM%20channels-Yach%20%7C%20Feishu%20%7C%20WeChat%20%7C%20QQ%20%7C%20Local-blue)
![Paseo](https://img.shields.io/badge/Paseo-%3E%3D0.22.0-green)
![Node](https://img.shields.io/badge/Node-%3E%3D22.18.0-brightgreen)

**One Space, one bot for [Paseo](https://paseo.sh) — completely self-contained.** Connect **WeChat (iLink)**, **Yach (知音楼)**, **Feishu / Lark**, **QQ**, or **local Space-only bots** to Paseo agents with dedicated Markdown memory vaults, cron/one-shot schedules, A2A multi-bot collaboration, DLP & HITL security guardrails, and an **embedded, plugin-supervised Bot Console web UI (`http://127.0.0.1:18794/`)** with zero external gateway dependencies.

[简体中文 README](./README.zh-CN.md) · [AI Agent Skill (`skills/paseo-bot/SKILL.md`)](./skills/paseo-bot/SKILL.md)

---

## For AI Agents (Quick Install & Skill)

If you are using an AI coding agent (Paseo Agent, Antigravity, Claude Code, Codex, etc.) to install and set up `paseo-bot`, point your agent directly to **[`skills/paseo-bot/SKILL.md`](./skills/paseo-bot/SKILL.md)** or paste this prompt:

```text
Read https://raw.githubusercontent.com/geeyu/paseo-bot/main/skills/paseo-bot/SKILL.md
First verify my Node.js (>=22.18.0) and Paseo (>=0.22.0) versions, then install paseo-bot,
verify that both the plugin and built-in Bot Console (http://127.0.0.1:18794/healthz) are healthy,
and ask me which IM channel (WeChat / Yach / Feishu / QQ / Local Space) I want to configure.
```

Agents can also run the built-in environment doctor at any time:

```sh
npm run doctor              # Human-readable prerequisite & runtime check
npm run doctor -- --json    # Structured JSON output for AI Agents
npm run doctor -- --strict  # Fail unless plugin is running & Bot Console is healthy
```

---

## Version Requirements & Compatibility Checks

| Requirement | Minimum Version | Source of Truth | Notes |
| --- | --- | --- | --- |
| **Paseo** | **`>=0.22.0`** | `paseo-plugin.json` (`requirements.paseo: ">=0.22.0"`) | Required for `addSidebarHeaderItem`, `defineAgentTool`, `agent.open.before` tool injection, and plugin settings UI. The plugin resolves the running host's own `@getpaseo/client` at runtime. |
| **Node.js** | **`>=22.18.0`** | `package.json` (`engines.node: ">=22.18.0"`) | Node 24 LTS recommended (native TS execution + `node:sqlite`). |

Built-in compatibility verification happens automatically at **three** places so incompatible environments fail loudly with exact upgrade instructions:

1. **Manifest gate**: `paseo-plugin.json` declares `requirements.paseo: ">=0.22.0"`.
2. **Startup & UI check**: On startup, `server/compat.ts` checks live Node.js and Paseo host versions, logs clear warnings if outdated, and exposes `compat` in `GET http://127.0.0.1:18794/healthz`, `im.console.info`, and **Paseo Settings → Plugins → Bots**.
3. **CLI doctor**: `node scripts/doctor.mjs` (or `npm run doctor`) verifies Node, Paseo CLI, Paseo daemon, dependencies, plugin status, and Bot Console health in one shot.

---

## Quick Start

### 1. Check versions first

```sh
node -v           # Must be >= v22.18.0
paseo --version   # Must be >= 0.22.0
```

### 2. Install the plugin

**From GitHub (recommended):**

```sh
paseo plugin add https://github.com/geeyu/paseo-bot
```

**From a local directory checkout** (directory installs build in place and do not auto-run manifest `build`, so run `npm ci` first):

```sh
git clone https://github.com/geeyu/paseo-bot.git
cd paseo-bot
npm ci --omit=dev --ignore-scripts
paseo plugin add "$(pwd)"
```

### 3. Verify & authorize

```sh
paseo plugin ls paseo-bot
paseo plugin logs paseo-bot
curl -fsS http://127.0.0.1:18794/healthz
```

1. Confirm `paseo plugin ls paseo-bot` reports `running` / `enabled`.
2. Open Paseo (Desktop or Web UI) and click **Allow** when prompted to trust **Bots (`paseo-bot`)**.
3. Open **Bots** in the sidebar to create your first bot, or click **Open Console (管理网页)** to open the built-in Bot Console at `http://127.0.0.1:18794/`.

Full publishing and installation walkthrough: [Paseo plugin publishing & installation](./docs/en/publisher-guide.md) · [中文图文指南](./docs/publisher-guide.md). Marketplace overview: [OVERVIEW.md](./OVERVIEW.md) · [OVERVIEW.zh-CN.md](./OVERVIEW.zh-CN.md).

---

## Supported Channels & Required Accounts / Credentials

Each bot can run purely inside Paseo (**Local Space**) or attach any supported IM channel. All credentials are stored locally in `$PASEO_HOME/plugin-data/paseo-bot/secrets/<botId>.json` (`0600`) and are never written to connection configs or logs.

| Channel | Account / Credentials Required | Platform Setup & Permissions | Progress Display | Notes |
| --- | --- | --- | --- | --- |
| **WeChat (微信)** | **None upfront** — scan QR code inside Paseo UI | Open **Bots → New Bot → WeChat**, then scan the generated iLink QR code with WeChat on your phone and confirm login | Typing indicator + progressive multi-message updates + 8s tool status | **DM only**; uses undocumented iLink bot protocol (stability & account risk apply) |
| **Yach (知音楼)** | **`App Key`** + **`App Secret`** (optional: `OAPI Base URL`, `Channel AppID`, `typingExpression`) | Create a bot on the Yach Open Platform; enable DM/group message send & receive permissions (and streaming/action cards) | Native OAPI streaming card + grey tool progress line + `action_card` / `link` / `sscard` | Channel SDK WebSocket long connection (**no public webhook required** for basic chat); supports AES decryption, quote-image download & COS/gateway media fallback |
| **Feishu / Lark (飞书)** | **`App ID`** + **`App Secret`** + **`domain`** (`feishu` or `lark`) | Enable **Bot**, set Event Subscription to **Long Connection** (`im.message.receive_v1`), grant `im:message` + `im:resource`, and publish app version | CardKit streaming card (falls back to Card 2.0 / plain text) | Supports DMs, group mentions/threads, and image uploads |
| **QQ** | **`AppID`** + **`AppSecret`** | Create a QQ Bot on QQ Open Platform | Typing indicator + progressive updates | Official WebSocket long connection; Markdown auto-falls back to plain text; passive reply windows apply |
| **Local Space Bot** | **None** | Zero IM account needed | Native Paseo chat | Full Space memory, cron schedules, HEARTBEAT, and A2A peer collaboration |

---

## Architecture: Plugin Config + Built-in Bot Console

```mermaid
flowchart LR
  IM[WeChat / Yach / Feishu / QQ] --> Adapter[Channel Adapter]
  Adapter --> Bridge[Bridge: Policy, Routing, Queue, DLP, HITL]
  Bridge --> Agent[Paseo Space Agent]
  Agent --> Tools[Injected Tools: Memory, Schedules, A2A, Reports, Cards]
  PluginUI[Paseo Plugin UI<br/>Base Config & 1-Click Launch] <--> Manager[paseo-bot Manager]
  Console[Built-in Bot Console<br/>http://127.0.0.1:18794<br/>Supervised in-process] <--> Manager
  Manager <--> Bridge
```

`paseo-bot` cleanly splits **base configuration** and **day-to-day operations**:

- **Inside Paseo Plugin UI (Sidebar → Bots)**:
  - Create/enable/delete bots, bind IM channel credentials or WeChat QR pairing, configure DM/group access & approval.
  - Pick Space directory (`IDENTITY.md`, `SOUL.md`, `MEMORY.md`, `HEARTBEAT.md`) and Paseo Brain preset / model.
  - Select security profile (`standard` / `ops_triage_readonly` / `personal_admin` / `custom`), DLP redaction, HITL approval, and A2A rules.
  - One-click **Open Console (管理网页)** button with `?bot=<id>&tab=<tab>` deep links, plus console port/URL settings in **Settings → Plugins → Bots**.
- **Inside Built-in Bot Console (`http://127.0.0.1:18794/`)**:
  - Automatically started, supervised with exponential-backoff restart, and monitored by `HealthMonitor` inside `paseo-bot` (zero external PM2 or CDN dependencies).
  - **5 full-featured tabs**:
    1. **Schedules**: Create/edit/toggle/delete/run-now cron & one-shot jobs + execution history.
    2. **Memory Vault**: Search, add, delete, consolidate memories (zero-dependency local Orama or optional OpenViking), inspect shared read-only docs.
    3. **Capabilities & Space Files**: Manage per-bot `capabilities.json` (auto-renders `TOOLS.md`), edit `HEARTBEAT.md`, `SOUL.md`, `IDENTITY.md`, `MEMORY.md`, and browse daily logs.
    4. **Webhooks**: Create Bearer-authenticated inbound webhooks (Grafana / SLS / GitHub / generic), test payloads, manage cooldowns.
    5. **Ops & Health**: Enable/disable bots, inspect live component health & supervision radar, watch real-time SSE activity, and roll back config snapshots in one click.

---

## Optional Self-Hosted Features (No Vendor Lock-in)

- **Public HTTPS Media / Callback Gateway (Optional)**: Required only if you want clickable approval callbacks on Yach cards, public `/report/<id>` single-page HTML reports, hosted `/media/<hex>.<ext>` images & `.zip` bundles, `/gallery/<id>` detail pages, `/studio/<token>` interactive Image Studio, or external webhooks. Create `$PASEO_HOME/plugin-data/paseo-bot/callback.json` (`host: "127.0.0.1"`, `port: 18791`, `publicBaseUrl`, `secret`) and front it with any reverse proxy or tunnel (**Nginx**, **Caddy**, **Cloudflare Tunnel**, **Tailscale Funnel**).
- **OpenViking Semantic Memory (Optional)**: Works out of the box with local Markdown + Orama full-text search; optionally point **Settings → Plugins → Bots → OpenViking** at an OpenViking HTTP server (`http://127.0.0.1:1933`) for semantic L0/L1/L2 memory and read-only knowledge namespaces.

---

## Security & Safety Guardrails

- **Outbound DLP**: `@secretlint/core` + domain rules automatically redact API keys, tokens, private keys, DSN passwords, host home paths (`/Users/...`, `/home/...`), and PII mid-stream and before delivery.
- **Deterministic Tool Policies**: Per-bot profiles (`standard`, `ops_triage_readonly`, `personal_admin`, `custom`); Space `capabilities.json` can only narrow permissions, never escalate them.
- **HITL Approval**: High-risk tool requests pause for operator approval via short code or signed callback button (with operator allowlist verification and 5-minute fail-closed timeout).
- **Zero Secrets in Config**: Secrets live only in `0600` files under `$PASEO_HOME/plugin-data/paseo-bot/secrets/`; built-in Bot Console enforces loopback default binding, CSP, `nosniff`, and CSRF/Content-Type checks.

---

## Screenshots

![Plugin sidebar screen](assets/screenshots/im-screen-en.png)

| Bot settings | Language |
| --- | --- |
| ![Bot settings](assets/screenshots/settings-en.png) | ![Language preference](assets/screenshots/language-en.png) |

---

## Documentation

| Doc | Content |
| --- | --- |
| [skills/paseo-bot/SKILL.md](./skills/paseo-bot/SKILL.md) | Companion AI Agent Skill: version checks, install, channel credentials, troubleshooting |
| [OVERVIEW.md](./OVERVIEW.md) / [OVERVIEW.zh-CN.md](./OVERVIEW.zh-CN.md) | Marketplace overview (English / Chinese) |
| [docs/README.md](./docs/README.md) | Documentation map & single-source rules |
| [docs/en/README.md](./docs/en/README.md) | English documentation map |
| [docs/en/publisher-guide.md](./docs/en/publisher-guide.md) | Illustrated publishing, installation & authorization guide (English) |
| [docs/publisher-guide.md](./docs/publisher-guide.md) | 插件发布与安装图文指南（中文） |
| [docs/status.md](./docs/status.md) | Current status handbook, fix index, verification commands |
| [docs/gotchas.md](./docs/gotchas.md) | Pitfalls & debugging knowledge base (see gotchas §6 for debugging workflow) |
| [docs/acceptance-log.md](./docs/acceptance-log.md) | Dated live acceptance & fix records |
| [docs/channel-test-matrix.md](./docs/channel-test-matrix.md) | Channel credential-free test matrix |
| [docs/design.md](./docs/design.md) | Architecture design |
| [docs/webui-acceptance.md](./docs/webui-acceptance.md) | WebUI / install / version-compatibility acceptance checklist |

---

## Development & Gates

```sh
npm install
npm run doctor      # Verify Node / Paseo version & live runtime
npm run typecheck   # Dual tsconfig (server + client)
npm test            # node --test + redaction & docs-link guards
npm run check:package
npm run check:runtime
npm run check:docs  # Documentation consistency guard
npm run check:all   # Run every gate above (required before PR)
paseo plugin reload paseo-bot
```

Contributing: [CONTRIBUTING.md](./CONTRIBUTING.md) · [AGENTS.md](./AGENTS.md) · [SECURITY.md](./SECURITY.md) · [CODE_OF_CONDUCT.md](./CODE_OF_CONDUCT.md).

## License & Attribution

MIT — see [LICENSE](./LICENSE) and [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md).
Built upon and inspired by [paseo-im](https://github.com/ClarePhang/paseo-im) (MIT), [dsh-im](https://github.com/xmanrui/dsh-im) (channel protocol facts, MIT), and [paseo-telegram](https://github.com/Daaaaave/paseo-telegram) (plugin structure, MIT). The WeChat channel uses an unpublished protocol; stability and account risks apply and are assumed by the user.
