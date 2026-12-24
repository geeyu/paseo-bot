# paseo-bot

<img src="assets/icon.png" width="96" height="96" alt="paseo-bot logo">

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](./LICENSE)
[![CI](https://github.com/geeyu/paseo-bot/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/geeyu/paseo-bot/actions/workflows/ci.yml)
![Channels](https://img.shields.io/badge/IM%20渠道-知音楼%20%7C%20飞书%20%7C%20微信%20%7C%20QQ%20%7C%20本地Space-blue)
![Paseo](https://img.shields.io/badge/Paseo-%3E%3D0.22.0-green)
![Node](https://img.shields.io/badge/Node-%3E%3D22.18.0-brightgreen)

**一个 Space 即一个机器人（彻底自包含的 [Paseo](https://paseo.sh) 插件）。** 将 **微信（iLink）**、**知音楼（Yach）**、**飞书 / Lark**、**QQ** 或 **本地 Space 机器人** 接入 Paseo Agent，内置独立 Markdown 记忆库、Cron/一次性定时任务、多机器人 A2A 协作、DLP 出站脱敏与 HITL 审批护栏，以及 **随插件自动启停守护的内置 Bot Console 管理网页（`http://127.0.0.1:18794/`）**，无需任何外部网关或第三方反代即可开箱即用。

[English README](./README.md) · [配套 AI Agent Skill（`skills/paseo-bot/SKILL.md`）](./skills/paseo-bot/SKILL.md)

---

## 给 AI Agent 的快速安装指引（配套 Skill）

如果你希望直接让 AI Agent（Paseo Agent、Antigravity、Claude Code、Codex 等）帮你完成环境核对、安装与通道接入，直接把配套 Skill **[`skills/paseo-bot/SKILL.md`](./skills/paseo-bot/SKILL.md)** 交给 Agent，或直接发送下面这段提示词：

```text
请先阅读 https://raw.githubusercontent.com/geeyu/paseo-bot/main/skills/paseo-bot/SKILL.md 。
先核对我的 Node.js（>=22.18.0）和 Paseo（>=0.22.0）版本是否达标，再帮我安装 paseo-bot，
确认插件和内置 Bot Console（http://127.0.0.1:18794/healthz）都正常运行后，
再询问我要接入哪个渠道（微信 / 知音楼 / 飞书 / QQ / 本地 Space）并指导我提供对应凭据。
```

仓库内置一键环境体检脚本，人和 Agent 均可直接运行：

```sh
npm run doctor              # 人类可读的环境版本与运行态体检
npm run doctor -- --json    # AI Agent 可解析的 JSON 结构化诊断
npm run doctor -- --strict  # 严格模式：要求插件 running 且内置控制台健康
```

---

## 版本要求与自动兼容性校验

| 组件 | 最低版本要求 | 单一事实源 | 说明 |
| --- | --- | --- | --- |
| **Paseo** | **`>=0.22.0`** | `paseo-plugin.json`（`requirements.paseo: ">=0.22.0"`） | 依赖 `addSidebarHeaderItem`、`defineAgentTool`、`agent.open.before` 工具注入等 0.22+ 插件 API；运行时自动解析宿主自带的 `@getpaseo/client`，不打包固定副本 |
| **Node.js** | **`>=22.18.0`** | `package.json`（`engines.node: ">=22.18.0"`） | 推荐 Node 24 LTS（原生直跑 TS + 内置 `node:sqlite`） |

插件在 **三个位置** 提供明确的版本校验，避免因宿主或 Node 版本过旧导致装上却无法使用：

1. **安装清单门禁**：`paseo-plugin.json` 明确声明 `requirements.paseo: ">=0.22.0"`。
2. **启动自检与设置页提示**：插件启动时自动运行 `server/compat.ts` 校验当前 Node 与 Paseo 版本；不达标会在日志中输出明确升级指引，并在 `GET http://127.0.0.1:18794/healthz`、`im.console.info` 及 **Paseo 设置 → 插件 → 机器人** 中展示「运行时版本与兼容性」状态胶囊。
3. **一键 CLI 体检**：运行 `npm run doctor`（或 `node scripts/doctor.mjs --json`）即可一次性核对 Node 版本、Paseo 版本、Daemon 状态、依赖完整性、插件运行态与控制台健康。

---

## 快速安装

### 1. 先检查版本

```sh
node -v           # 必须 >= v22.18.0
paseo --version   # 必须 >= 0.22.0
```

### 2. 安装插件

**方式一：直接从 GitHub 安装（推荐）**

```sh
paseo plugin add https://github.com/geeyu/paseo-bot
```

**方式二：从本地克隆目录安装**（目录源原地构建，不会自动跑清单里的 `build`，必须先装生产依赖）：

```sh
git clone https://github.com/geeyu/paseo-bot.git
cd paseo-bot
npm ci --omit=dev --ignore-scripts
paseo plugin add "$(pwd)"
```

### 3. 验收与授权

```sh
paseo plugin ls paseo-bot
paseo plugin logs paseo-bot
curl -fsS http://127.0.0.1:18794/healthz
```

1. 确认 `paseo plugin ls paseo-bot` 显示 `running` / `enabled`。
2. 打开 Paseo（桌面端或 WebUI），在首次信任弹窗中允许 **机器人（`paseo-bot`）**。
3. 在侧栏打开 **机器人** 创建你的第一个机器人，或直接点击界面上的 **管理网页** 一键打开内置 Bot Console（`http://127.0.0.1:18794/`）。

完整图文发布与安装流程见 [Paseo 插件发布与安装（图文）](./docs/publisher-guide.md) · [English](./docs/en/publisher-guide.md)。市场展示页见 [OVERVIEW.zh-CN.md](./OVERVIEW.zh-CN.md) · [OVERVIEW.md](./OVERVIEW.md)。

---

## 支持的渠道与所需账号 / 凭据说明

每个机器人既可以作为纯本地 **Space 机器人** 运行，也可以随时挂载或切换以下 IM 渠道。所有密钥均保存在本机 `$PASEO_HOME/plugin-data/paseo-bot/secrets/<botId>.json`（`0600` 权限），不会写入连接配置或日志。

| 渠道 | 安装后需要提供的账号/凭据 | 平台侧配置与权限要求 | 进度与交互形态 | 备注 |
| --- | --- | --- | --- | --- |
| **微信（iLink）** | **无需提前准备密钥**——直接在 Paseo 界面内扫码配对 | 在 Paseo **机器人 → 新建 → 微信** 创建后，用手机微信扫描生成的 iLink 二维码并确认登录 | typing 指示 + 分段渐进多条回复 + 8s 工具状态提示 | **仅支持私聊**；使用未公开 iLink 协议，存在稳定性与账号风险 |
| **知音楼（Yach）** | **`App Key`** + **`App Secret`**（可选：`OAPI 基址`、`Channel AppID`、`处理中表情`） | 在知音楼开放平台创建机器人应用，开通私聊/群聊消息收发权限（如需流式卡/封面卡需开通对应消息卡片权限） | 原生 OAPI 流式卡片 + 工具进度灰字 + `action_card` / `link` / `sscard` | Channel SDK 长连接（基础聊天**无需公网回调**）；支持 AES 解密、引用图片下载与 COS/内置图床降级 |
| **飞书 / Lark** | **`App ID`** + **`App Secret`** + **`domain`**（`feishu` 国内版 / `lark` 国际版） | 飞书开放平台开启**机器人**能力、事件订阅选择**长连接**（`im.message.receive_v1`）、开通 `im:message` 与 `im:resource` 权限并发布版本 | CardKit 流式卡片（无权限自动降级 Card 2.0 / 纯文本） | 支持私聊、群 @/话题与图片上传 |
| **QQ** | **`AppID`** + **`AppSecret`** | 在 QQ 开放平台创建机器人应用 | typing 指示 + 分段渐进回复 | 官方 WebSocket 长连接；Markdown 被拒自动回退纯文本；受被动回复时间窗限制 |
| **本地 Space 机器人** | **无需任何外部账号** | 零配置开箱即用 | Paseo 原生聊天 | 完整支持 Space 记忆、定时任务、HEARTBEAT 巡检与 A2A 协作 |

---

## 架构分工：Paseo 插件端（基础配置）+ 内置 Bot Console（详细运营）

```mermaid
flowchart LR
  IM[微信 / 知音楼 / 飞书 / QQ] --> Adapter[渠道适配器]
  Adapter --> Bridge[桥接层：策略、路由、队列、DLP、HITL]
  Bridge --> Agent[Paseo Space Agent]
  Agent --> Tools[注入工具：记忆、定时、A2A、报告、卡片]
  PluginUI[Paseo 插件端<br/>基础配置 + 一键跳转] <--> Manager[paseo-bot Manager]
  Console[内置 Bot Console<br/>http://127.0.0.1:18794<br/>随插件进程守护] <--> Manager
  Manager <--> Bridge
```

- **Paseo 插件端（侧栏 → 机器人）—— 专注基础配置**：
  - 新建/启停/删除机器人，配置或切换 IM 通道凭据与微信扫码配对，管理私聊名单与入群审批。
  - 绑定专属 Space 目录（`IDENTITY.md` / `SOUL.md` / `MEMORY.md` / `HEARTBEAT.md`）与 Paseo 大脑预设/模型。
  - 选择安全档位（`standard` / `ops_triage_readonly` / `personal_admin` / `custom`）、DLP 脱敏、HITL 审批与 A2A 协作策略。
  - 顶栏/导轨/分区均提供 **一键打开管理网页**（支持 `?bot=<id>&tab=<tab>` 精准直达），在 **设置 → 插件 → 机器人** 中可查看版本兼容性并热改控制台端口或可选外网反代 URL。
- **内置 Bot Console（`http://127.0.0.1:18794/`）—— 专注详细运营**：
  - 随插件自动启动、监听异常并按指数退避自动重拉，同时接入 `HealthMonitor` 巡检自愈，**零外置进程、零外部 CDN**。
  - **5 大完整管理分区**：
    1. **定时任务**：新建/编辑/启停/试跑/删除 Cron 与一次性提醒，查看完整执行历史与送达核实。
    2. **记忆库**：检索、写入、删除、立即整理记忆（默认零依赖本地 Orama，也支持可选 OpenViking），弹窗查阅共享只读文档。
    3. **能力与文件**：可视化维护每机器人 `capabilities.json`（自动生成 `TOOLS.md` 注入会话），在线编辑 `HEARTBEAT.md` / `SOUL.md` / `IDENTITY.md` / `MEMORY.md` 并浏览每日日志。
    4. **Webhook**：新建带一次性 Bearer Token 的告警/事件入口（支持 Grafana / SLS / GitHub / 通用 JSON）、在线演练与冷却去重。
    5. **运维与健康**：机器人启停、组件健康与守护雷达、实时 SSE 活动流、配置快照一键回滚。

---

## 可选扩展（均非必选，无任何私有网关绑定）

- **公网 HTTPS 回调与媒体网关（可选）**：仅当你希望使用知音楼交互审批按钮回调、公网 `/report/<id>` 单页 HTML 报告分享、`/media/<hex>.<ext>` 图片与 `.zip` 压缩包托管、`/gallery/<id>` 配图详情页、`/studio/<token>` 交互式生图工作台或外部 Webhook 时才需要配置。新建 `$PASEO_HOME/plugin-data/paseo-bot/callback.json`（`host: "127.0.0.1"`, `port: 18791`, `publicBaseUrl`, `secret`），并用任意标准反代或隧道（**Nginx**、**Caddy**、**Cloudflare Tunnel**、**Tailscale Funnel**）将公网 HTTPS 转发至 `127.0.0.1:18791` 即可。
- **OpenViking 语义记忆（可选）**：默认使用本地 Markdown + Orama 零依赖全文检索；如果你自建了 OpenViking 服务（如 `http://127.0.0.1:1933`），可在 **设置 → 插件 → 机器人 → OpenViking** 中一键接入语义记忆与只读知识库命名空间。

---

## 安全与可靠性护栏

- **出站 DLP 脱敏**：结合 `@secretlint/core` 与企业 IM 规则，在流式输出与终态投递前自动脱敏 API Key、Token、私钥、数据库密码、宿主机家目录路径与手机号/校验和通过的身份证号。
- **确定性工具策略**：代码级白名单与档位控制；Space `capabilities.json` 与插件策略严格取交集，只允许收窄、物理禁止提权。
- **HITL 高危审批**：高危工具调用暂停等待管理员通过短码或签名卡片确认（群聊校验操作者名单，5 分钟超时自动 fail-closed 拒绝）。
- **零明文密钥落盘**：所有通道密钥存于 `0600` 权限文件；内置控制台默认仅监听 `127.0.0.1`，启用 CSP、`nosniff` 与跨站 CSRF/Content-Type 拦截。

---

## 界面预览

![插件主屏预览](./assets/screenshots/im-screen-zh.png)

| 机器人设置 | 语言偏好 |
| --- | --- |
| ![机器人设置](./assets/screenshots/settings-zh.png) | ![语言偏好](./assets/screenshots/language-zh.png) |

---

## 文档导航

| 文档 | 内容 |
| --- | --- |
| [skills/paseo-bot/SKILL.md](./skills/paseo-bot/SKILL.md) | 配套 AI Agent Skill：版本核对、安装、各渠道账号凭据清单与排障 |
| [OVERVIEW.zh-CN.md](./OVERVIEW.zh-CN.md) / [OVERVIEW.md](./OVERVIEW.md) | 插件市场展示页（中文 / English） |
| [docs/README.md](./docs/README.md) | 文档导航与单一事实源约定 |
| [docs/en/README.md](./docs/en/README.md) | 英文文档地图 |
| [docs/publisher-guide.md](./docs/publisher-guide.md) | 插件发布与安装图文指南（中文） |
| [docs/en/publisher-guide.md](./docs/en/publisher-guide.md) | 插件发布与安装图文指南（English） |
| [docs/status.md](./docs/status.md) | 当前状态手册、缺陷修复索引与无人工验收命令 |
| [docs/gotchas.md](./docs/gotchas.md) | 踩坑与排障知识库（排查工作法见 gotchas §6） |
| [docs/acceptance-log.md](./docs/acceptance-log.md) | 实机验收与修复流水记录 |
| [docs/channel-test-matrix.md](./docs/channel-test-matrix.md) | 渠道无凭证单测矩阵 |
| [docs/design.md](./docs/design.md) | 架构设计 |
| [docs/webui-acceptance.md](./docs/webui-acceptance.md) | WebUI / 安装 / 版本兼容验收清单 |

---

## 开发与质量门禁

```sh
npm install
npm run doctor      # 核对 Node / Paseo 版本与运行态
npm run typecheck   # server + client 双侧类型检查
npm test            # node --test + 脱敏/文档链接守卫
npm run check:package
npm run check:runtime
npm run check:docs  # 文档一致性守卫
npm run check:all   # 一键跑完上述全部门禁（提交/PR 必跑）
paseo plugin reload paseo-bot
```

参与共建：[CONTRIBUTING.md](./CONTRIBUTING.md) · [AGENTS.md](./AGENTS.md) · [SECURITY.md](./SECURITY.md) · [CODE_OF_CONDUCT.md](./CODE_OF_CONDUCT.md)。

## 许可与致谢

MIT，详见 [LICENSE](./LICENSE) 与 [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md)。
本项目基于 [paseo-im](https://github.com/ClarePhang/paseo-im)（MIT）演进，并参考 [dsh-im](https://github.com/xmanrui/dsh-im)（渠道协议事实，MIT）与 [paseo-telegram](https://github.com/Daaaaave/paseo-telegram)（插件组织形式，MIT）。微信通道使用未公开协议，存在稳定性与账号风险，使用即代表知晓并自行承担。
