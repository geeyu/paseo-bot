---
name: paseo-bot
description: Install, verify, configure, and troubleshoot the self-contained `paseo-bot` Paseo plugin (multi-IM bot studio + built-in supervised Bot Console on 127.0.0.1:18794). Use when a user asks an AI Agent to install `paseo-bot`, connect WeChat / Yach / Feishu / QQ or a local Space bot to Paseo, verify Paseo/Node version compatibility, or manage bot schedules, memory, capabilities, and webhooks.
---

# `paseo-bot` — Agent Installation & Operations Skill

`paseo-bot` turns each Paseo Space into a persistent bot with its own Markdown memory vault, cron/one-shot scheduler, A2A collaboration, DLP/HITL guardrails, pluggable IM channels (**WeChat**, **Yach / 知音楼**, **Feishu / Lark**, **QQ**, or **local Space-only**), and a **self-contained, plugin-supervised Bot Console web UI** (`http://127.0.0.1:18794/`).

It has **zero external gateway or reverse-proxy requirements** out of the box.

---

## 0. Mandatory Pre-Flight Version Check (Run First!)

Before installing or debugging, ALWAYS check the user's **Node.js** and **Paseo** versions. Do not guess.

| Component | Minimum Required | Why |
| --- | --- | --- |
| **Paseo** | `>=0.22.0` (`paseo-plugin.json`) | Required for `addSidebarHeaderItem`, `defineAgentTool`, `agent.open.before` tool injection, and plugin UI APIs |
| **Node.js** | `>=22.18.0` (`package.json`, Node 24 LTS recommended) | Native TypeScript strip-only execution, `node:sqlite`, and `Promise.withResolvers` |

Run:

```bash
node -v
paseo --version
paseo daemon status
```

If you already cloned the repo locally, run the built-in machine-readable doctor:

```bash
node scripts/doctor.mjs --json
```

**Stop and guide the user before installing if:**
- `paseo --version` is missing or `< 0.22.0` → ask the user to install/upgrade Paseo to `>=0.22.0` first.
- `node -v` is `< 22.18.0` → ask the user to upgrade Node.js to `22.18+` or `24 LTS` first.
- Paseo daemon is not running → start it (`paseo daemon start`) or ask the user to open Paseo Desktop.

---

## 1. Install `paseo-bot`

### Option A: Install directly from GitHub (Recommended)

```bash
paseo plugin add https://github.com/geeyu/paseo-bot
```

Paseo automatically clones the repository, executes the manifest build (`npm ci --omit=dev --ignore-scripts`), compiles the TypeScript server/client bundles, and starts the plugin.

### Option B: Install from a local checkout (Development / Offline / Customizing)

Directory sources build in place and **do NOT** auto-run the manifest `build` step. You MUST install production dependencies first:

```bash
git clone https://github.com/geeyu/paseo-bot.git
cd paseo-bot
npm ci --omit=dev --ignore-scripts
paseo plugin add "$(pwd)"
```

### Verify Installation (Required)

Run both commands and confirm `running / enabled` and `ok: true`:

```bash
paseo plugin ls paseo-bot
paseo plugin logs paseo-bot
curl -fsS http://127.0.0.1:18794/healthz
```

If inside a cloned repo, run the strict doctor check:

```bash
npm run doctor -- --strict
```

**First-time UI Authorization**: Remind the user to open Paseo (Desktop app or Web UI) and click **Allow** on the plugin trust prompt for **Bots (`paseo-bot`)**. Once allowed, **Bots (机器人)** appears in the left sidebar.

> Note: The plugin also performs a startup compatibility check automatically. Inspect `paseo plugin logs paseo-bot`, `curl http://127.0.0.1:18794/healthz`, or **Paseo Settings → Plugins → Bots** to view the live `compat` status (`pluginVersion`, `paseoVersion`, `nodeVersion`, and any upgrade warnings).

---

## 2. Channel Setup & Required User Credentials

Ask the user which channel they want to connect BEFORE configuring a bot. **Never commit, log, or echo real secrets.** All secrets are stored by the plugin in `$PASEO_HOME/plugin-data/paseo-bot/secrets/<botId>.json` (`0600`).

| Channel | Credentials the User Must Provide | Extra Platform Setup / Notes |
| --- | --- | --- |
| **Local Space Bot** (`internal`) | **None** | Zero IM credentials needed. Works immediately in Paseo chat + Bot Console (memory, cron schedules, A2A). |
| **WeChat** (`weixin`) | **None upfront** — scan QR code in Paseo UI | Create a WeChat bot in Paseo → **Bots** → scan the iLink QR code with WeChat on phone and confirm. **Direct messages only**; uses an undocumented iLink bot protocol (stability & account risk apply). |
| **Yach / 知音楼** (`yach`) | 1. `App Key` (required)<br>2. `App Secret` (required)<br>3. Optional: `OAPI Base URL` (default `https://yach-oapi.zhiyinlou.com`), `Channel AppID`, `typingExpression` | Create a bot on the Yach Open Platform and grant DM/group message receive & send permissions (plus streaming card / action card permissions if using cards). Uses Channel SDK WebSocket long connection — **no public webhook required** for basic chat. |
| **Feishu / Lark** (`feishu`) | 1. `App ID` (required)<br>2. `App Secret` (required)<br>3. `domain`: `feishu` (China) or `lark` (International) | Create a custom app in Feishu/Lark Open Platform: enable **Bot**, switch Event Subscription to **Long Connection** (`im.message.receive_v1`), grant `im:message` (read/send) and `im:resource` (upload), and publish an app version. |
| **QQ** (`qq`) | 1. `AppID` (required)<br>2. `AppSecret` (required) | Create a QQ Bot on QQ Open Platform. Uses official WebSocket long connection; note QQ's passive reply time windows (60m DM / 5m group). |

### What to Tell the User When Credentials Are Missing

- **WeChat**: *"Open Paseo → Bots → Create Bot → choose WeChat, pick a Space folder and model, then scan the QR code shown inside Paseo with your phone."*
- **Yach (知音楼)**: *"Please provide your Yach Open Platform Bot `App Key` and `App Secret` (and custom OAPI Base URL only if your organization uses a private endpoint), and confirm the bot has DM/group message permissions enabled."*
- **Feishu / Lark**: *"Please provide your Feishu `App ID`, `App Secret`, and domain (`feishu` or `lark`), and make sure Bot + Long Connection event subscription + `im:message` / `im:resource` permissions are published."*
- **QQ**: *"Please provide your QQ Open Platform Bot `AppID` and `AppSecret`."*

---

## 3. Two-Surface Architecture (Where to Configure What)

Guide users cleanly between the two built-in surfaces:

1. **Paseo Plugin UI (Sidebar → Bots / Settings → Plugins → Bots)** — *Base Configuration*
   - Create / enable / delete bots
   - Attach, edit, or switch IM channels (WeChat QR pairing, Yach/Feishu/QQ credentials, DM/group allowlists & group approval)
   - Bind Space folder (`IDENTITY.md` / `SOUL.md` / `MEMORY.md` / `HEARTBEAT.md`) and Paseo Brain preset / model
   - Configure security profile (`standard`, `ops_triage_readonly`, `personal_admin`, `custom`), DLP redaction, HITL approval, and A2A collaboration policy
   - Configure built-in Bot Console listen address/port/optional external URL
   - One-click **Open Console (管理网页)** deep links straight into each bot's detailed tabs

2. **Built-in Supervised Bot Console (`http://127.0.0.1:18794/`)** — *Detailed Operations*
   - Automatically started, monitored, and auto-restarted by `paseo-bot` (no PM2, no separate server, no external CDN)
   - **Schedules (定时任务)**: Create/edit/toggle/delete/run-now cron & one-shot jobs + full run history
   - **Memory Vault (记忆库)**: Search, add, delete, consolidate memories, view shared read-only docs
   - **Capabilities & Space Files (能力与文件)**: Configure per-bot `capabilities.json` (generates `TOOLS.md` automatically) and edit `HEARTBEAT.md`, `SOUL.md`, `IDENTITY.md`, `MEMORY.md`
   - **Webhooks**: Create Bearer-token webhook triggers (Grafana / SLS / GitHub / generic), test payloads, manage cooldowns
   - **Ops & Health (运维与健康)**: Component health radar, live SSE activity stream, and one-click config snapshot rollback

---

## 4. Optional Extensions (100% Optional)

Neither of the following is required for core bot usage:

1. **Public HTTPS Callback & Media Gateway (Optional)**
   - Needed only if you want: clickable interactive approval buttons on Yach cards, public `/report/<id>` HTML report links, hosted `/media/<hex>.<ext>` images & `.zip` archives, `/gallery/<id>` image detail pages, `/studio/<token>` interactive Image Studio, or external HTTP webhooks.
   - How to enable: create `$PASEO_HOME/plugin-data/paseo-bot/callback.json`:
     ```json
     {
       "enabled": true,
       "host": "127.0.0.1",
       "port": 18791,
       "publicBaseUrl": "https://your-domain.example.com/paseo-bot",
       "secret": "<generate-with-openssl-rand-hex-32>"
     }
     ```
   - Point any standard reverse proxy or tunnel (**Nginx**, **Caddy**, **Cloudflare Tunnel**, or **Tailscale Funnel**) at `http://127.0.0.1:18791/`, then run `paseo plugin reload paseo-bot`.

2. **OpenViking Semantic Memory Server (Optional)**
   - By default, every bot uses zero-dependency local Markdown + Orama full-text search.
   - If you run an OpenViking server (e.g. `http://127.0.0.1:1933`), configure its URL & optional API key in **Paseo Settings → Plugins → Bots → OpenViking** to enable semantic L0/L1/L2 recall and read-only knowledge namespaces.

---

## 5. Quick Troubleshooting for Agents

| Symptom | First Diagnostic Command | Fix |
| --- | --- | --- |
| Sidebar **Bots** icon missing or build fails | `paseo plugin ls paseo-bot && paseo plugin logs paseo-bot` | Check `paseo --version` (`>=0.22.0`). For local directory installs, run `npm ci --omit=dev --ignore-scripts` first, then `paseo plugin reload paseo-bot`. |
| `Could not resolve type dependency` on install | `node scripts/doctor.mjs` | Run `npm ci --omit=dev --ignore-scripts` inside local checkout before `paseo plugin add <dir>`. |
| Built-in Bot Console unreachable on `:18794` | `curl -fsS http://127.0.0.1:18794/healthz` | Check `paseo plugin logs paseo-bot` for `EADDRINUSE`; change port in **Settings → Plugins → Bots → Built-in Bot Console** (or set `PASEO_BOT_CONSOLE_PORT`). |
| WeChat QR code fails to load | `paseo plugin logs paseo-bot` | Click **Rescan**; verify outbound HTTPS access from the host. |
| Yach / Feishu bot connected but ignores group messages | Check bot **Policy → Invocation** & **Group admission** | Default group policy requires `@Bot` mention and admin approval in Paseo UI. |
| Reload after config or code changes | `paseo plugin reload paseo-bot` | Wait ~2s and verify `paseo plugin ls paseo-bot` shows `running`. |
