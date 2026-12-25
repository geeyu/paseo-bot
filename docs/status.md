# paseo-im 当前状态手册（Status Handbook）

> EN summary: all three flagship channels (QQ / Telegram / WeChat) are live-verified and bridged to one agent session. This file is the living handbook — channel states, defect fix index with commit map, no-human acceptance commands, backlog. Pitfall details live in `docs/gotchas.md`.

> 三通道实机在线的活文档：通道状态、缺陷修复索引（commit 对照）、自测/验收命令、待办清单。
> 变更后更新本文件；踩坑细节一律沉淀到 `docs/gotchas.md`，本文只放「是什么/怎么验/还欠什么」。

## 1. 通道状态（本机在线状态，更新至 2026-12-25）

| 渠道 | 连接 | 状态 | 绑定去向 | 备注 |
| --- | --- | --- | --- | --- |
| QQ | PaseoImQqBot | ✅ 在线 | 共同对话 agent | 官方 WS 长连接，断线 RESUME；已隔离被动回复窗口（55m/次数上限）与主动推送 |
| Telegram | PaseoImTgBot | ✅ 在线 | 共同对话 agent（共享历史） | IPv6 黑洞修复后长轮询稳定；偶发 fetch failed 为瞬时抖动自动重试 |
| 微信 | PaseoWeChatBot | ✅ 在线 | 共同对话 agent（共享历史） | iLink 扫码配对实机闭环；二维码本地 PNG 生成；含 24h `context_token` 窗口前置校验与拒收真实日志；仅私聊 |
| 其余 9 渠道 | — | 适配器/单测齐备 | — | 实机联调待凭据，按 `docs/channel-test-matrix.md` K 清单逐渠道验收 |

说明：本表只记录本机持续在线的连接。飞书（进度卡片）、Discord（线程收信）等已有社区实机验证记录，见 [acceptance-log.md](./acceptance-log.md)；其余渠道凭据到位后按矩阵 K 清单验收。所有主动出站消息现统一经 SQLite `UnifiedOutbox`（退避重试/死信队列）投递，异常事件经 `OwnerAlertRouter`（跨重启冷却/防自循环）告警 Owner。

会话绑定现状（`connections/<id>/state.json` 的 conversations）：QQ/TG/微信 DM 均指向共同对话 agent（target-agent）。修改去向请走 App「连接详情 → 消息去向」保存——save 时自动把跟随旧 agent 的会话绑定迁移/矫正（gotchas §5.8），无需手动清理。

## 2. 缺陷修复索引（实机调试全记录，按主题）

| 主题 | 现象 | 根因 | 细节 |
| --- | --- | --- | --- |
| Telegram 出站全网失败 | 连接报「网络错误」自动重试，同机 curl 正常 | WSL2 双栈域名 IPv6 路由黑洞，node 拨号卡 v6 不回退 v4 | gotchas §5.5 |
| 插件重载丢在途回复 | 重载窗口内的 agent 回复静默丢失 | 内存队列蒸发，job 冻结 dispatch null/sent | gotchas §7 |
| 微信配对无二维码 | 点击扫码配对无响应/白卡 | qrUrl 是 text/html 落地页 + pollLogin 30s 阻塞 + configure 鸡生蛋死锁 | gotchas §5.7 |
| 凭证输入无显示/切换 | 手机端无眼睛按钮 | labelAccessory 仅 web host 渲染 | gotchas §5.6 |
| 改去向不生效 | 换新 agent 后消息仍进旧会话 | 会话绑定压过 target + save 双实例竞态回滚 | gotchas §5.8 |
| 钉钉卡片无令牌（P0） | 整渠道进度流必坏 | 审查发现 | channel-test-matrix |
| P1×10 / P2×30 | 各渠道审查项 | 四组并行深审 | 审查修复提交线（36 文件 +1993/-295） | 同上 |
| 全新安装构建失败（issue #1） | `paseo plugin add` 报 `Could not resolve type dependency "@getpaseo/client"`，侧栏无 IM 入口 | `@getpaseo/client` 只在 devDependencies，`npm ci --omit=dev` 后生产树无包，宿主构建器连 `import type` 也要解析 | gotchas §8（依赖位置已被 2026-12-05 运行时宿主 client 方案取代，见 §8「版本耦合」） |
| Paseo 升级即拒装（0.17+） | 宿主升级后 `paseo plugin add` 被兼容范围拒绝 | runtime 打包固定 `@getpaseo/client` + 硬编码 appVersion，只能靠窄上界保平安 | gotchas §8「版本耦合」/ `tests/runtime-deps.test.ts` |
| 飞书进度卡片降级纯文本（issue #11） | 日志报 `230001 invalid msg_type: card`，卡片实体创建成功但发送失败 | 发送 cardkit 卡片消息 `msg_type` 必须是 `interactive`，插件传了 `card` | gotchas §5.11 / `tests/channels/feishu.test.ts` |
| 关联 closed 聊天不可用（issue #9） | 发消息报“所选的 Paseo 聊天当前不可用（可能已归档）”，目标 agent 实际只处于 `closed` | 0.14.0 起空闲 1 小时回收为 `closed`（0.21.0 起也含 settled error）；插件 `refreshLinkedAgent` 用 `timeline.refetch()` 期望恢复，但 0.19+ 读历史不再加载 runtime，应调用 `reload()` | gotchas §5.10 / `tests/agents.test.ts` |
| Paseo 0.19 飞书启动失败 | 连接详情报 `Cannot find module '@larksuiteoapi/node-sdk'` | 0.19 用共享 `plugin-process.js` 加载插件，`process.argv[1]` 指向 app.asar，运行时装载锚点失效 | gotchas §1「Paseo 0.19+ 追加约束」/ `tests/runtime-loader.test.ts` |
| 钉钉退避期间删连接插件崩溃（issue #7） | 删除连接后 IM 入口消失，宿主报 `Plugin process exited: paseo-im` | `void ensureConnected()` 的后台 promise 在 stop abort `sleep` 时逃逸为 unhandledRejection | gotchas §5.12 / `tests/channels/dingtalk.test.ts` |
| Discord 线程消息全缺 | 频道首条 mention 可达，线程内消息一律收不到，DM 正常 | `/gateway/bot` URL 无版本参数被按旧版对待，线程 MESSAGE_CREATE 不下发 | gotchas §5.13 |
| 设置页 P0 + 客户端双语 | 保存/反馈分散、双语缺失、错误明文包装噪声 | 表单混用保存模型、无 i18n 目录、宿主 RPC 只传 message | `cf1077f` / `9c86354` / gotchas §5.15 |
| 设置页信息架构（Bot settings / Language） | 全局设置挤在主屏底部；语言偏好无入口 | 单屏堆叠、宿主单 settings screen 无 tab | `c2ba129` / `313a8af` / gotchas §5.15 |
| Slack 渠道行图标缺失 | Slack 行空白，其余渠道正常 | Paseo 0.21.5 宿主 Lucide 无 `Slack` 图标名 | `069e9e2` / gotchas §5.14 |
| 双语底部操作栏位置漂移 | 中文下 Save/Discard 横向偏移 84px | PushButton 宽度随文案变化 + 右对齐 | `313a8af` / gotchas §5.15 |
| 渠道图标品牌化 | 渠道图标为通用 Lucide，与各 IM 品牌不一致 | 宿主品牌图标不在 Lucide 集，改用自建内联品牌 SVG + 单色渠道品牌 tint | `4d4750a` / gotchas §5.16 / `client/channel-icons.ts` |
| 设置页 Save/Discard 注意力 | 保存/放弃栏在页面底部，用户可能错过 | 操作栏移至内容上方固定显示，中英文坐标仍一致 | `e3757da` / gotchas §5.15 / [acceptance-log](./acceptance-log.md) |
| WebUI 审查修复与图文验收 | 设置保存回滚、草稿跨 host、错误翻译缺口等 | 审查 H1+M+L1–L7 修复；app.paseo.sh 13/13 验收与截图刷新 | `83d581d` / [acceptance-log](./acceptance-log.md) / `docs/webui-acceptance/accept.mjs` |
| 死代码沙箱挂起与配置瘦身 | `check:all` 单测挂死；假沙箱状态；工具配置持续膨胀 | 移除零引用 `server/sandbox.ts` 与假沙箱 UI（保留旧配置字段剥离）；改为 Bot Console 生成 Space `capabilities.json` + `TOOLS.md` | gotchas §5.17 / §5.19 / `tests/sandbox-policy-hitl.test.ts` |
| `internal` 模板导出与调度可观测补全 | `internal` 模板导出报错；定时任务缺历史/送达核实 | 放宽模板导出支持 `BOT_CHANNEL_IDS`；新增 `schedule_runs` 历史表、送达核实、失败告警日志与 6 个 `im_schedule_*` 工具 | gotchas §5.18 / §5.19 / `tests/scheduler.test.ts` |
| 渐进式多条回复、工具进度与忙时回执 | 微信死等整回合；知音楼调工具空白卡；忙时发新消息零响应；thinking=max 过慢 | `ProgressSink` + `TimelineStreamRelay` 支持微信分段多条发送与 8s 工具状态提示、知音楼 `streamStatus` 灰色进度行；`Bridge` 增忙时即时回执 + 连续追问自动合并 + `/steer`；在线机器人思考档调为 `auto` | gotchas §5.20 / `tests/stream-relay.test.ts` |
| 插件端纯配置收口与交互加固 | 定时任务/记忆浏览器/健康雷达/插件管理混入配置页；空壳全局设置；连点开关撞乐观锁；通道可选参数建后不可改 | 移除 `section-schedule-a2a.tsx` 与运行态运维面板统一归口 Bot Console；全局设置仅保留生效参数；新增 `BotPatchQueue` 串行保存、通道高级参数与已入群移出、手动 Space/Worktree/安全档位编辑、防抖改名冲刷与过期文案清理 | gotchas §5.21 / `tests/client-state.test.ts` |
| 群聊定时权限、内置公网图床与原生封面卡片 | `ops_triage_readonly` 群机器人缺 `im_schedule_*`；知音楼流式卡片出现裂开的 `[Image]`；封面跳转报告误用 `sscard` 且 COS 遇 `170012` 缺兜底 | 放开 `ops_triage_readonly` 本会话定时并硬锁定 `chatId`；在 `CallbackServer` 新增 `shared-media/` 内置公网图床与 `im_image_publish`；流式/终态先托管提取后 DLP 再补发原图（含 COS `170012` 回退公网图）；知音楼卡片按场景分流为原生 `action_card`（封面+摘要+侧边栏/浏览器跳转）、`link` 与 `sscard` 并提供 `im_card_send` / `im.bot.send_card` | gotchas §5.22 / `tests/callback-server.test.ts` / `tests/channels/yach.test.ts` |
| 隔离 Gemini 生图子 Agent、参考图工作台与配图详情页 | 群聊纯文本机器人无法生图、图/文拆分导致参考图丢失，缺多图 `.zip` 公网打包，旧卡片冗长且点卡直弹下载框，知音楼外链图触发 `20007`/`10003` | 新增 `server/zip.ts` + `CallbackServer.publishArchive` 复用内置媒体网关托管 `.zip`；新增 `server/image-subagent.ts` 严格白名单调用 `antigravity/gemini-*` 并规范落盘至 `generated-images/YYYY-MM-DD/<slug>-<id>/`；新增 `YachAdapter` 引用图片下载、`Bridge` 入站图片透传与无图禁盲猜护栏、`server/image-studio.ts` 侧边栏参考图工作台（`im_image_studio_open`）及 `server/image-gallery.ts` `/gallery/<id>` 配图详情页（短小精悍封面卡 → 逐张看大图+按需按钮下载） | gotchas §5.23 / `tests/callback-server.test.ts` / `tests/channels/yach.test.ts` / `tests/sandbox-policy-hitl.test.ts` |
| 过滤 Paseo 内部 `tool-image:*` 截图误发与 `CARD_SENT` 泄漏 | 机器人读参考图或用无头浏览器验收 HTML 报告后向群聊刷屏发送一堆哈希标题图片卡，且流式气泡末尾打印 `CARD_SENT` | `TimelineStreamRelay` 与 `classifyImageSource` 过滤 `tool-image:*` 及 `.paseo/paseo-attachments/` 合成附件；流式与 `Bridge` 静默吸收 `CARD_SENT` 控制词；`YachAdapter.sendMedia` 降级卡屏蔽裸哈希文件名标题 | gotchas §5.24 / `tests/stream-relay.test.ts` |
| 全仓安全/并发审查修复与内置受守护 Bot Console | 外部独立 `bot-console` 进程需手工运维且经 WS RPC 中转；全仓审查发现多项安全/并发/边界隐患（`gray-matter` JS 引擎、SQL 注释绕过、`capabilities.json` 提权、HITL 越权、本地图越界、重载未等 `stop()` 等） | 新增 `server/console-server.ts` + `server/console-assets.ts` 将 Bot Console 内置到插件（127.0.0.1:18794，完整 REST + SSE + 指数退避自愈 + `HealthMonitor` 守护）；逐项修复安全、运行时并发、4 渠道适配器、前端草稿与校验脚本问题 | gotchas §5.25 / `tests/console-server.test.ts` / `tests/audit-regressions.test.ts` |
| 彻底自包含与零外部网关依赖（完整版内置网页 + 插件直达） | 外部用户安装插件时没有外部反代前端，内置页缺少定时/记忆/能力/Webhook/快照完整编辑表单，插件端也缺一键打开控制台按钮，单页报告依赖外部 CLI | 升级 `server/console-assets.ts` 为完整 5 分区自包含管理网页（支持 `?bot=&tab=` 深链）；插件端新增 `im.console.info/config.save` 与一键打开/配置卡片；`CallbackServer` 内置 `/report/<id>` 报告托管并移除全部外部网关硬依赖 | gotchas §5.26 / `tests/console-server.test.ts` / `tests/callback-server.test.ts` |
| 四路对抗审查回归修复（并发/安全/IM 体验/控制台契约） | 澄清提问队列自我死锁、HITL 非管理员点卡锁死且缺 5 分钟自动拒、知音楼 `---` 复读与 `broken` 卡未关、Space 修改不热生效、控制台跨站/竞态隐患 | 澄清回复改派独立队列并支持私聊直答；`CallbackServer` 消费前鉴权+真实 5 分钟自动拒；修复流式尾缀归一化/增量块误丢/8s 抖动/`/steer` 空闲/`/stop` 排队取消；Space 改动递增 `revision`、`knowledgeNamespaces` 交集收敛、`BotConsoleServer` CSRF 防护与停机竞态保护 | gotchas §5.27 / `tests/stream-relay.test.ts` / `tests/audit-regressions.test.ts` / `tests/console-server.test.ts` |
| 公开仓隐私清理、版本兼容校验与配套 Agent Skill | 单测/文案残留私仓 ID/昵称/业务库名；manifest 版本下界过低（`>=0.16.0` vs 0.22+ API）；缺 Agent 安装指引与体检命令 | 移除私有业务工具与个人/私仓标识并加固 `check-redaction.mjs`；升级 `requirements.paseo` 为 `>=0.22.0` 并新增 `server/compat.ts` 启动/设置页/healthz 校验与 `scripts/doctor.mjs`；新增 `skills/paseo-bot/SKILL.md` 与双语 README/OVERVIEW（含渠道凭据清单） | gotchas §5.28 / `tests/compat.test.ts` / `skills/paseo-bot/SKILL.md` |
| 架构分层演进、存储收敛与多渠道纵深加固 | 流式 DLP 跨块边界风险、生图子 Agent `full-access` 过权、微信 Markdown 原文粗糙、飞书流式 QPS 抖动、`Manager`/`CallbackServer` 过重与循环依赖、JSON/明文密钥分散、控制台缺权限锁定透出 | 补齐流式 DLP 滞留缓冲、生图目录隔离与降权、微信纯文本清洗、飞书 latest-wins 节流、全渠道 `onReady` 恢复与 OpenViking→Orama 自动降级；抽离 `media/*` 破循环、拆解 `Manager`（4 服务）与 `CallbackServer`（3 模块）、调度/Webhook 迁入 SQLite WAL、全局密钥迁入 `SecretStore`；新增共享契约 `shared/console-contract.ts` 与 `toolPolicyLocks` 透出 | gotchas §5.29 / `tests/channel-ux-evolution.test.ts` / `tests/security-evolution.test.ts` / `tests/storage-evolution.test.ts` |
| MVRA 全链路可靠性与多渠道根治 | 群聊 `group:cid_demo` 二次脱壳误走单聊报 `50001` 与知音楼 4 级降级风暴；宿主 2s `SIGTERM` 强杀、冷启动早产写、`daemon` 漂移僵死与 `provideHostApi` 斩断在途任务；QQ 复用过期 `msgId`、微信 24h 窗口无校验与日志误报、飞书误拼 `:omt_`、群聊空 `operators` HITL Fail-Open；定时任务缺 Misfire/超时/告警且污染静态会话 | 新增 `normalizeChannelTarget`、`classifyDeliveryError`、`UnifiedOutbox`、`OwnerAlertRouter`、`interaction_tokens` SQLite 持久化与 `resolveEffectiveToolCatalog` 单一工具事实源；改 1.1s 并行停机 + `readyPromise` + 清理废弃 `replaceSchedulesRaw`/`replaceWebhooksRaw` + `daemon` 漂移自愈与 15s 平滑排空；修复知音楼/QQ/微信/飞书渠道缺陷与群聊空 `operators` Fail-Closed；补齐 Cron 15m Misfire、运行超时/崩溃收割与隔离会话 | gotchas §5.30 / `tests/outbox-alerts.test.ts` / `tests/scheduler.test.ts` / `tests/storage-evolution.test.ts` |

## 3. 自测 / 验收命令集（全部无人工可跑）

```sh run
# 全量门禁：双侧 tsc + 全量测试（提交前必跑）
cd "$(git rev-parse --show-toplevel)" && npm run typecheck && npm test
```

```sh run
# 发布形状自检：清单字段 + icon 尺寸 + 生产依赖可解析性（含 @getpaseo/* 导入守卫，issue #1）
cd "$(git rev-parse --show-toplevel)" && npm run check:package
```

```sh run
# 版本兼容守卫：client 不进生产树、源码不静态打包、appVersion 不硬编码
cd "$(git rev-parse --show-toplevel)" && node --test tests/runtime-deps.test.ts
```

```sh run
# 微信扫码配对环回自测（连生产 daemon，无人工）：自动建连复用 + PNG 魔数二维码 + 15s 交付时限 + 孤儿复用
cd "$(git rev-parse --show-toplevel)" && node scripts/verify-pairing.mjs
```

```sh run
# 通道绑定对齐自检：三条连接 im.save 一次（reconcile 会话绑定到 routing 期望值）
cd "$(git rev-parse --show-toplevel)" && timeout 60 node --input-type=module -e "
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { readFileSync } from 'node:fs';
import { execSync } from 'node:child_process';
import os from 'node:os';
const bin = execSync('command -v paseo').toString().trim();
const require_ = createRequire(bin);
const { DaemonClient } = await import(pathToFileURL(require_.resolve('@getpaseo/client/internal/daemon-client')).href);
const home = process.env.PASEO_HOME ?? (os.homedir() + '/.paseo');
const lock = JSON.parse(readFileSync(home + '/paseo.pid', 'utf8'));
const client = new DaemonClient({ url: 'ws://127.0.0.1:' + lock.listen.split(':').pop() + '/ws', clientId: 'paseo-im-selftest', clientType: 'cli', appVersion: execSync('paseo --version').toString().trim(), connectTimeoutMs: 8000,
  localCredential: () => readFileSync(home + '/local-credential', 'utf8').trim(),
  logger: { debug(){}, info(){}, warn(){}, error(){} } });
await client.connect();
const list = await client.invokePluginRpc('paseo-im', 'im.list', {});
for (const bucket of list.channels) for (const view of bucket.connections) {
  const saved = await client.invokePluginRpc('paseo-im', 'im.save', { id: view.config.id, revision: view.config.revision, target: view.config.target, enabled: view.config.enabled });
  console.log(bucket.channel, 'reconciled');
}
await client.close();
"
```

微信回发观测眼：`sendTextChunk` 成功即打 `sendmessage ok to=… client=… bytes=…`（`paseo plugin logs paseo-im` 数行数）——真实发送次数与微信显示数不一致即为 iLink 平台显示层（gotchas §5.9 四层取证法）。

## 4. 协同分工记录（两 agent + 桥接会话）

- `audit-agent`（已完成并归档）：多角度全量审查线——四组并行深审 11 渠道，1×P0+10×P1+30×P2 全修（审查修复提交线），产出测试矩阵与 54 个回归用例。
- `bridge-agent`（桥接会话，QQ/TG/微信汇合）：实机联调修复线——TG IPv6 黑洞、微信配对三坑、凭证 UI 端差异、改去向 reconcile（§5.5–§5.8）。
- `target-agent`（当前三通道共同去向）：在途回复恢复线——重载孤儿 job 统一重放（§7）、三通道补发验收闭环、微信三连终判。
- 协同事实：两个 agent 在同一 repo 各自提交（审查修复线 / 实机联调修复线 / 重载恢复线三条提交线），互不冲突；本文档为其信息合并产物。

## 5. 待办

1. 其余 9 渠道实机联调（凭据到位后按矩阵 K 清单逐渠道验收；TG/微信/QQ 已闭环）。
2. 微信三连若再现：按 gotchas §5.9 四层取证，`sendmessage ok` 行数为唯一判据，超 1 行先查本链路，1 行则反馈 iLink 平台。
3. ~~`state-store` 测试 tmp 清理竞态（ENOTEMPTY，间歇 1/N）~~ **已根修**（写链 `drain()` 静止模式：`withStore` 先排空 fire-and-forget 持久化再 `rm`；`manager.deactivate` 同步获得排空语义，顺带消除重载截断最后一次 `updateJob` 持久化的窗口。state-store 单文件 30 连跑 + 全量 6 连跑验证）。余下 whatsapp 配对/并行全量的时序 flake 为另一类（负载相关，诊断法见 gotchas §7 附带坑），独立跟踪。2026-11-21 复跑 5 轮补充观测：失败分别为 whatsapp 配对 10ms 断言、`bots-contract` loader 2s 轮询等待、slack harness tmp 清理 ENOTEMPTY；单跑均必过，`/tmp` 已累积数百个 `paseo-*` 测试目录（多轮复跑残留）。判定：与本轮依赖声明改动无关（改动未触及 `tests/`、`server/`，且无测试读取 package.json/manifest）。
4. Telegram 偶发 `fetch failed`（IPv6 修复后残余瞬时抖动）：自动重试已覆盖，若频率上升按 §5.5 排查序列复核宿主 v6 路由。
5. 全新安装修复（issue #1）：**已闭环**（2026-11-25）——registry pin 切到 `v0.1.4`（`bfc4fd2`），干净 `PASEO_HOME` + Paseo 0.16.2 实机 `paseo plugin add clarephang/im` 成功（`running` / `Plugin ready` / `im.list` 12 渠道），issue 已回帖关闭。兼容下界 `>=0.16.0`：0.15.4 报告者需先升级宿主。
6. Paseo 0.17+ 支持：**已解并本机验收**（2026-12-05）——原先 `>=0.16.0 <0.17.0` 把宿主升级直接拒装。现改为运行时从运行中的 Paseo 解析其自带 `@getpaseo/client`，`appVersion` 取真实版本，类型从插件 SDK 推导，`@getpaseo/client` 退回 devDependencies；`requirements.paseo` 只留 `>=0.16.0`。验收：本机 Paseo 0.19.1 + 隔离 `PASEO_HOME`/独立端口，`npm ci --omit=dev` 后生产树无 `@getpaseo/*`，`paseo plugin add <dir>` 结果为 `status: running`、日志 `[paseo] Plugin ready`、`im.list` 返回 12 渠道、`im.choices` 触发运行中宿主 client 握手并返回 agents/workspaces/providers；主 daemon（0.19.1，目录安装）同样 `running` 且 `im.choices` 正常；`npm run check:all` 全绿。已通过 registry 审核：`getpaseo/plugins#4496`（issue #4495 已关闭），固定 `v0.1.5` / commit `591747d`，review `passed_with_notes`（score 3；备注：依赖宿主安装暴露 `@getpaseo/client`）。
7. bots+ 插件关联暂缓：当前不对外宣传 owner pairing / bots+ fallback，OVERVIEW 不写该能力；恢复时再补契约路由说明。
