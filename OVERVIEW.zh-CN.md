# Paseo 机器人插件（`paseo-bot`）

一个 Space 即一个机器人，彻底自包含的 Paseo 插件。支持将 **微信（iLink）**、**知音楼（Yach）**、**飞书（Lark）**、**QQ** 或 **本地 Space 机器人** 接入 Paseo Agent，内置专属 Markdown 记忆库、Cron/一次性定时任务、多机器人 A2A 协作、出站 DLP 脱敏与 HITL 审批护栏，以及 **随插件自动启停守护的内置 Bot Console 管理网页（`http://127.0.0.1:18794/`）**。

![机器人管理主屏](https://raw.githubusercontent.com/geeyu/paseo-bot/main/assets/screenshots/im-screen-zh.png)

## 工作原理

每个机器人对应一个独立 Space 目录（`IDENTITY.md`、`SOUL.md`、`MEMORY.md`、`HEARTBEAT.md`、`capabilities.json`），并可按需挂载或切换 IM 渠道适配器。桥接层统一处理访问策略、路由、按会话串行、原生进度展示、澄清提问、高危 HITL 审批、出站 DLP 脱敏与超时补发。

插件进程内自动拉起并守护内置 Bot Console（默认监听 `127.0.0.1:18794`，零外部 CDN、零外部网关依赖），提供定时任务与历史、记忆库维护、能力与 Space 文件编辑、Webhook 告警入口与运维健康/快照回滚 5 大完整分区。

## 设置

需要 Paseo **0.22.0 或更新**（`requirements.paseo: ">=0.22.0"`）以及 Node.js **22.18.0 或更新**。

安装插件后，在侧栏打开 **机器人** 创建新机器人，选择 Space 目录与大脑预设/模型，并按需接入渠道：

- **微信（iLink）**：直接在界面内扫码完成配对登录（仅私聊）。
- **知音楼（Yach）**：填写开放平台机器人的 `App Key` 与 `App Secret`（Channel SDK 长连接，基础聊天无需公网回调）。
- **飞书（Lark）**：填写 `App ID`、`App Secret` 与域（`feishu` / `lark`），并在开放平台开启长连接事件订阅与消息/资源权限。
- **QQ**：填写 QQ 开放平台机器人的 `AppID` 与 `AppSecret`。
- **本地 Space 机器人**：无需任何外部账号，零配置可用。

在插件界面或 **设置 → 插件 → 机器人** 中点击 **打开管理网页** 即可直达内置 Bot Console。

## 能力

- **渠道原生进度与富卡片**：知音楼与飞书支持流式卡片与富媒体卡片，微信与 QQ 支持分段渐进回复与 typing 指示。
- **持久化记忆与定时调度**：内置本地 Markdown + Orama 全文检索（也支持可选 OpenViking），提供 Cron/一次性任务、执行历史与 HEARTBEAT 巡检。
- **安全护栏**：内置出站 DLP 脱敏、确定性工具策略与高危操作 HITL 审批。
- **版本自检**：启动与设置页自动核对 Paseo 与 Node.js 版本兼容性，不达标时给出明确升级提示。

![机器人设置 tab](https://raw.githubusercontent.com/geeyu/paseo-bot/main/assets/screenshots/settings-zh.png)

## 数据与网络

插件读取本地 daemon 凭据连接同一 Paseo 宿主，只与你明确配置的 IM 平台 API 通信（以及你手动开启的可选 OpenViking / 反向代理回调地址）。所有通道密钥以 `0600` 权限保存在插件数据目录，内置控制台默认仅监听本机回环 `127.0.0.1`。

## 限制

- 微信使用未公开的 iLink 机器人 API，可能随时失效并存在账号风险。
- 语音消息保存为文件，不做转写。
- 交互审批回调、公网 HTML 报告与托管媒体需要自行通过任意 HTTPS 反向代理或隧道指向内置回调端口（`127.0.0.1:18791`）。
