# 调试与修复知识库（gotchas）

来源：paseo-im 验收期（2026-11-06/07）真实故障与修复。每条含 现象/根因/修复/验证，可复用于后续渠道联调与本插件维护。
关联：`docs/design.md`（架构）、`docs/archive/plan.md`（历史验收标准）、`docs/acceptance-log.md`（实机验收流水）、`docs/webui-acceptance.md`（验收清单）、QQ 实机闭环修复提交链（按序：验收修复 → 归档轮换幂等键 → updateJob 落盘 → 随机键重建 → 模型 ID 切分 → 入站不预填，详见 docs/status.md 修复索引）。
编号约定：§1–§4、§6–§9 为跨渠道/流程；§5.x 为渠道与平台专项（§5 为 QQ 专项，§5.5–§5.13 为网络/端差异/微信/飞书/钉钉/Discord 等实机坑）。

---

## 1. Paseo daemon 插件包运行时约束 ⭐ 最高频

**现象**：装依赖即崩 `ReferenceError: __dirname is not defined`；或 `createRequire(import.meta.url)` 报 "The argument 'filename' must be a file URL object… Received undefined"。

**根因**：daemon（0.15.2）用 esbuild 把插件 server 入口打成 **CJS**，再经 `wrapCommonJsBundle` 包成 `(function(require){…})` 在普通函数作用域内 eval——`__dirname` / `__filename` / `import.meta` 全部不可用。任何被静态 import 的依赖只要源码引用裸 `__dirname` 就会加载即炸（实测：`@larksuiteoapi/node-sdk` 顶层读自身 package.json；`@whiskeysockets/baileys` 拖进 pino/thread-stream/protobufjs）。

**修复**：重 SDK 走运行时装载（`server/channels/runtime-loader.ts`），specifier 收进运行时字符串（esbuild 保持不透明）：

```ts
export async function loadPackage<T>(name: string): Promise<T> {
  const entry = createRequire(join(pluginDirectory(), "package.json")).resolve(name);
  return import(pathToFileURL(entry).href) as T;  // CJS/ESM 通吃
}
```

**Paseo 0.19+ 追加约束**：daemon 改为用共享的 `plugin-process.js` 子进程加载所有插件，`process.argv[1]` 指向 `app.asar/.../plugins/plugin-process.js` 而非插件目录；仍用 argv 锚点会报 `Cannot find module '@larksuiteoapi/node-sdk'`（Require stack 指向 `app.asar/.../plugins/package.json`）。`pluginDirectory()` 按优先级取 `PASEO_PLUGIN_DIR` → `$PASEO_HOME/config.json` 的 `plugins.<id>.path`（daemon 记录的编译目录，跟随更新）→ `$PASEO_HOME/plugins/<id>/*/checkout` 扫描 → 旧版 `process.argv[1]` 回退。验证：`paseo plugin reload paseo-im` 后日志出现 SDK 的 `event-dispatch is ready`，`im.list` 返回 `running: true / ready: true / lastError: null`。

类型侧用 `import type` + `typeof import("pkg")` 别名（擦除，不影响打包）。ws/marked/entities 等干净包可静态 import。

**其余同族约束**：
- daemon 日志**按行**捕获插件 console 输出——多行 stack 被拆成独立日志条目，取帧要按时间窗抓连续 sequence；跨 RPC 重建的 Error 无 stack（`stack ?? message` 记日志可兜底）。
- `features.webUi.enabled` 属 `restartRequiredPaths`：改了必须 `paseo daemon restart`（会杀掉以该 daemon 为宿主的 agent 会话）。
- 双实例验收：`PASEO_HOME=~/.paseo-webui`（独立 home + 端口 + WebUI 开 + `pluginsEnabled`）起第二 daemon，Playwright headless 对真实 WebUI 断言，不动生产。

## 2. Node 24 strip-only 直跑 TS + zod v4

- **禁 TS 参数属性** `constructor(private readonly x)`（strip-only 不支持）→ 显式字段 + 构造器赋值。
- tsconfig `lib` 需含 **ES2024**（`Promise.withResolvers`）；注意脚本改 tsconfig 会写出重复顶层键（第一个生效）。
- zod v4：`z.string().hex()` 不存在 → regex；顶层 `z.literal(1)` 解析空文档需 `.default(1)`；绕过 `parse` 的内存写会在后续 parse 时炸。
- `.mjs` 文件（非 TS）不能写 `!` 非空断言。

## 3. provider/model 斜杠约定与长列表选择器

**现象**：选完模型显示"未选择"；模型下拉无法滚动，后方选项点不到。

**根因/修复**：
- `config.provider` 约定 `"provider/model…"`，**model 本身可含斜杠**（`omp/acme-inc/model-x`、`omp/other-provider/deep-model-v2`；daemon 解析：首段=provider，其余=model）。拆分只能按**第一个斜杠**（`indexOf('/')` + slice）——`split("/")` 解构两段会截断 model。
- 宿主 SettingsSelect（自适应菜单）选项超出可视高度时**不可滚动**、后方项点不到（菜单背景拦截）。≥5 项的长列表用屏内自绘 `OptionPicker`（`client/route-editor.tsx`：Pressable 行 + maxHeight 260 ScrollView，`nestedScrollEnabled`，web 滚轮/触屏均可滚）；短菜单（<5 项）保留 SettingsSelect。
- choices 必须过滤不可用 provider（`status:"unavailable"`/`models:[]`）——否则用户随机选到不可用项。providers.snapshot：omp=ready+167 模型；models[].id 已含子前缀，choices 直接用。
- providers.snapshot 字段形状：models 元素 `{provider,id,label,thinkingOptions}`、modes `{id,label}`——用运行时探针（node 直连 SDK 打印）核对，勿靠文档猜。

**Playwright 驱动宿主菜单的坑**：菜单选项无 role（`role=menuitem` 计 0）；选项文本与页面文本同名（"默认去向"既是菜单项又是行值），必须 `page.locator('#overlay-root').getByText(...)` 限定作用域；首启向导遮罩（`aria-label="关闭"` ×2 层叠）拦截一切点击——点「跳过设置」文本按钮关闭（waitFor visible → click → waitFor hidden），点 X 层叠不可靠。

## 4. agent 绑定生命周期：幂等键、归档轮换、状态落盘

**现象（QQ 实机）**：绑定 workspace 后每条消息必败"关联的 Paseo 聊天当前不可用。"

**根因链**（三个独立缺陷叠加）：
1. `workspace.agents.create({idempotencyKey})` 的幂等映射**长于 agent 生命**：agent 归档后同 key 创建返回的仍是归档实例（labels 不参与去重；实测同 labels + 新 key → 全新 agent）。
2. 入站 `handle()` 从 conversation 绑定**预填 job.agentId** → `answer()` 里 `if (!job.agentId)` 为假 → **跳过 prepare** → 归档轮换逻辑永远不执行。
3. 归档 agent 的 `refresh()` 返回**空值快照**（archivedAt/status 均 undefined）——判活不能 `!archivedAt` 反推。

**修复**：
- prepare 的 known 分支刷新判死（空快照即死）→ 删 conversation 绑定 → **轮换幂等键**（`…-r<archivedAt.getTime()>`，undefined 时 `-r1`——键稳定，跨重试仍确定）。
- create 返回后**验活**（同判据），死则随机键 `-g<Date.now36>` 重建一次，再失败才报错（`routing.ts` isAlive/retry）。
- `handle()` 不预填 agentId（置 null），prepare 成为唯一解析点。
- `updateJob` 细粒度变更**内存改后立即异步落盘**（`void chain.run(() => atomicWrite(path, state))`）——只改内存会让 dispatch/failure 标记永不写盘，崩溃恢复 receipt 链路失效。

## 5. QQ 渠道专项（实机已验证）

- 传输：QQ 官方 bot WebSocket（`@tencent-connect` 协议自实现），断线 RESUME 会话恢复、4004 鉴权失败停连。
- 回复：c2c 被动回复窗口 60min / 群 5min，msg_id 每条上限 4/5 片，markdown msg_type=2 被拒（40034090）回退纯文本。
- 入站：C2C_MESSAGE_CREATE / GROUP_AT_MESSAGE_CREATE（群 @ 天然 addressed）；msgId seen 环去重落盘重启有效。
- 端到端验收通过记录：`docs/acceptance-log.md` QQ 节。

## 5.5 出站网络：双栈域名 IPv6 黑洞（WSL2 实机踩坑）

**症状**：连接报「无法连接 XX API（网络错误）」自动重试，但 `curl` 同机直连正常。

**根因链**（api.telegram.org 实测）：
1. 双栈域名（A + AAAA 都有）；本机 WSL2 的 IPv6 路由黑洞——`curl -6` 超时、`curl -4` 秒通。
2. node（v24 实测）按主机名拨号时命中 AAAA：happy-eyeballs 竞速里 v6 SYN 被黑洞吞掉后 ~400ms 内以 ETIMEDOUT **整体失败，不回退 v4**；`fetch(域名)` 必挂。
3. 关键鉴别：`net.connect` 裸 IP v4 秒通、`fetch(https://IP)` TLS 完整走完（报证书名不符是预期）——网络通，只有「域名→选址」坏。

**修复**（`index.server.ts` 引导期，进程级）：

```ts
dns.setDefaultResultOrder("ipv4first");
net.setDefaultAutoSelectFamily(false);
```

只影响解析顺序偏好，仅有 AAAA 的域名仍走 IPv6，无副作用。覆盖所有渠道出站（telegram/slack/matrix 等同理会撞）。

**排查顺序**：`curl -4`/`curl -6` 分家族测 → `node -e net.connect(裸IP)` 与 `fetch(域名)` 对比 → 定位在选址层再改 node 默认，不要先怀疑凭据/库。

## 5.6 插件 UI：labelAccessory 仅 web host 渲染（手机端不可见）⭐ 端差异

**症状**：web 预览正常的「label 旁按钮」，手机 App 同位置什么都不渲染。

**根因**：宿主 `SettingsInput` 把自有 FormTextInput 作为 row children 注入（插件传入的 `children` 被覆盖），唯一可用插槽是 `labelAccessory`——它存在于 web bundle 的行包装器实现里，但**手机端 host 不渲染**，且 SDK 类型从未声明该 prop（依赖它是赌宿主版本）。

**修复**：只用 SDK 公开契约组件拼装（`SettingsInput` + 输入框下方 `Pressable`+`Icon`）。凭证揭示按钮因此从 label 旁移到输入框下方。。**通用规则**：插件 UI 只依赖 `@getpaseo/plugin/client/ui` 的 .d.ts 声明面；未声明即不可依赖，哪怕 web 端实测可见。

## 5.7 微信扫码配对三坑合一（实机全修）

1. **qrUrl 是落地页不是图片**：iLink `get_bot_qrcode` 返回的 `qrcode_img_content` 实为 `liteapp.weixin.qq.com/q/...` 链接（HTTP 200 + `text/html`，1362 字节落地页）。旧 `defaultMakeQr` fetch 该 URL 把整页 HTML base64 成 `data:text/html` 塞给 `<Image>` → 手机端渲染空白、配对永远无码。修复：本地 `qrcode.toDataURL(qrUrl)` 生成标准 PNG（同 WhatsApp 适配器模式，零网络依赖）。
2. **pollLogin 是 30s 长轮询**：在 `poll()` 里同步 `await` 它，首个二维码要 30s 后才交付，且客户端 1s 轮询会在服务端堆几十个并发长轮询。修复：`poll()` 快照化（立即返回当前状态+缓存二维码），pollLogin 转**后台单飞**（同会话永不多飞）；`need_verifycode` 时暂停后台（空转会触发 verify_code_blocked 锁死），`submitVerification` 后恢复。
3. **配对渠道创建表单鸡生蛋死锁**：微信 token 只能由配对产生，但接入表单走 `connectRpc` → `configure({})` 空字段抛「缺少微信登录凭据」→ 创建必败。修复：配对渠道表单直连 `pairingStartRpc`（服务端无 connectionId 时自动建连接，配对成功自动激活回传 connectionId）；表单内嵌二维码直出。

**验证基线**：`scripts/verify-pairing.mjs`（RPC 环回，无人工）：断言自动建连、PNG 魔数级可渲染二维码（曾回归出 HTML 冒充图片）、15s 内交付、重复执行不堆僵尸行（`pairingStart` 复用最近孤儿连接）。

**测试竞态附坑**：会话 `stop()` 必须 `await backgroundLogin` 等后台单飞静止再返回——否则测试清理 `rm` 与幽灵 `persist()` 竞态（`ENOTEMPTY`，间歇 1/N 概率，8 连跑验证修复）。

## 5.8 会话绑定压过 target + save 双实例 StateStore 竞态（实机全修）

**症状 1**：App 里把连接「消息去向」改到新 agent，实际对话仍进旧 agent。
**根因**：`routing.prepare` 的 `conversations[key].agentId`（会话绑定）只要旧 agent 活着就**永远优先于 target**——改连接去向对已绑定会话不生效。

**修复（save 时对齐 reconcile）**：显式保存 target 时把全会话绑定对齐 routing 期望值 `bindings[key]?.kind==='agent' ? bindings[key].agentId : (target.kind==='agent' ? target.agentId : null)`：跟随旧 agent 的绑定随 target 迁移（agent→agent）或解除（agent→workspace）；历史漂移绑定一次性矫正。迁移规则纯函数在 `routing.ts`（`migrateConversationTargets/migrateBindingTargets`，有单测）。

**症状 2（矫正后回滚复发）**：矫正写盘成功，下一条消息又派回旧 agent。
**根因**：矫正用**独立 StateStore 实例**只写盘；运行中 bridge 持有**另一个内存实例**（旧值），其下一次 mutate 把整个 state 文件覆盖回去。
**修复**：矫正必须优先改写 `active.get(id)?.state`（bridge 正在用的实例），连接未运行才 fallback 独立实例（c57355c）。**通用规则**：凡「读改写共享持久状态」，必须先找运行中组件持有的同一实例；独立实例只适用于确认无人持有的场景。

**存量矫正**：修复只覆盖未来 save；历史漂移绑定需显式触发一次 `im.save`（target 传现值即可）——`scripts/verify-pairing.mjs` 的 RPC 环回模式可直接复用。

## 5.9 微信三连显示判定（出站链路干净证明法）

「一条回复微信显示三条」的取证顺序（勿直接怀疑平台）：
1. agent 会话观测（ai-memory `read_session_observations`）：每条入站应恰好一次 user-prompt + 一次 stop；
2. `connections/<id>/state.json`：单 job 单 `answer`、`delivery=done`；
3. `sendTextChunk` mock HTTP 计数：`sendmessage` 恰 1 次（scripts/selftest-weixin-send.ts）；
4. 生产加观测日志 `sendmessage ok client=<id> bytes=<n>`，真实消息后数行数。
四层各 1 次 → 重复在 iLink 平台显示层，拿第 4 步日志可直接反馈平台。`target-agent` 实测终判：出站 1 次 = 微信显示 1 遍（历史三连为旧缺陷时期遗留显示）。

## 5.10 关联 closed 聊天被误判为“可能已归档”（Paseo 0.19+ 行为变化）

**现象**：IM 连接绑定已有 Paseo 聊天时，发消息报 `所选的 Paseo 聊天当前不可用（可能已归档）。`；目标 agent 的 `archivedAt` 为空、并未归档。在 Paseo 中打开该聊天后重试恢复正常。

**根因**：Paseo 0.14.0 起，空闲超过 1 小时的 `idle` agent 会被 idle runtime cleanup 回收为 `closed`（0.21.0 起也回收 settled `error` 状态，见 Paseo PR #12842）；无 live runtime，记录/历史/会话句柄保留，可恢复。插件 `server/agents.ts` 的 `refreshLinkedAgent()` 遇到 `closed` 调用 `agent.timeline.refetch()` 期望触发恢复：Paseo 0.15–0.18 的 timeline 请求会调用 `ensureAgentLoaded()` 拉起 runtime；0.19+ 改为只读持久化历史（`loadAgentHistoryPayload()`），不再恢复，`closed` 状态保留后被 `Router.prepare` 判为不可用，和归档混成同一错误。

**修复**：`refreshLinkedAgent()` 改为 `agent.reload()`（`refresh_agent_request`）恢复 closed 会话并直接使用其返回快照；归档会话不尝试恢复；reload 失败时抛出带原始原因的用户错误。回归测试 `tests/agents.test.ts` 锁定 closed→reload、idle/archived 不 reload、失败带原因。

**验证**：Paseo 0.21.3 上对 closed agent 直连 daemon 调用 `reload()` 后状态变为 `idle`；插件重载后日志正常出现 `event-dispatch is ready`。

## 5.11 飞书 cardkit 进度卡片发送失败：invalid msg_type: card（230001）

**现象**：飞书连接回复时日志告警 `飞书进度卡片创建失败，将直接发送最终回复：飞书发送消息失败（错误码 230001）… ext=invalid msg_type: card`；卡实体创建成功，但最终回复退化为纯文本，没有进度卡片。

**根因**：`server/channels/feishu/index.ts` 的 `streamStart()` 调 `#deliver()` 发送 cardkit 卡片实体时把 `msg_type` 写成 `"card"`。飞书「发送消息」接口要求用 `card_id` 发送卡片时 `msg_type` 为 `"interactive"`，`content` 为 `{"type":"card","data":{"card_id":"<card-id>"}}`。

**修复**：`streamStart()` 发送卡片消息的 `msg_type` 改为 `"interactive"`，同步更新 `tests/channels/feishu.test.ts` 断言。

**验证**：Paseo 0.21.3 实机飞书私聊验证进度卡片显示 `⏳ 正在处理…`，运行中每 8 秒原地刷新计时（如 `⏳ 24s`），完成后同一张卡片原地更新为最终回复并按 Markdown 渲染。

## 5.12 钉钉退避重连期间 stop/删连接导致未处理拒绝（插件进程退出）

**现象**：钉钉连接首次连接失败或断线进入退避重连后，在退避等待期间删除连接（或停用/重载）：IM 侧栏消失，宿主报 `Plugin process exited: paseo-im`，同插件其他连接一起中断。

**根因**：`start()`/`monitorTick()` 以 `void this.ensureConnected()` 启动重连循环；`ensureConnected()` 的 catch 里 `await sleep(delay, this.internal.signal)`，`stop()` 调 `this.internal.abort(...)` 后 `sleep` reject（`server/files.ts`），该拒绝从无 catch 的后台 promise 逃逸为 unhandledRejection，Node 默认直接终止插件进程。

**修复**：`ensureConnected()` 的退避 `sleep` 加 `try/catch`，abort 时安静 return；`start()`/`monitorTick()` 改经 `kickEnsureConnected()` 统一 `.catch` 兜底（仅非 abort 才走 `ctx.onError`）。回归测试 `tests/channels/dingtalk.test.ts`「退避等待期间 stop 不产生未处理拒绝」。

**验证**：回归测试在修复前代码稳定失败（28/29，unhandledRejection 被捕获），修复后 `tests/channels/dingtalk.test.ts` 29/29 通过，`npm run typecheck` 通过。

## 6. 调试工作法（本次沉淀的流程）

1. **失败详情优先**：deliver catch 同时打 `error.stack ?? message`（原始）与 `userMessage(error)`（用户文案）两行——原始行给定位，文案行给回显核对。
2. **时间过滤读日志**：daemon.log 条目带 timestamp（UTC），对比最后一次 "Plugin ready" 时间判断消息是否跑在新代码上；`grep | python json` 按时间窗过滤，避免旧行误导。
3. **状态直读**：`$PASEO_HOME/plugin-data/paseo-im/connections/<id>/state.json` 即真相（updateJob 持久化修复后文件≈内存）。
4. **RPC 环回**：CLI/脚本直连 daemon `invokePluginRpc('paseo-im', …)` 验证管理面（见 `docs/webui-acceptance.md` E 节脚本）。
5. **复现优先于猜测**：SDK 调用（create/refresh/send）逐个直连复现拿真实报错，再改代码；跨进程/打包边界的错误会丢 stack，纯靠推理容易走偏。

## 7. 插件重载丢失在途回复（孤儿 job）——实机复现并修复

**现象**：wechat test 3（23:25:14Z 派发）后恰逢 23:26:12Z 插件重载，agent 回复产出（23:33Z）但微信侧**静默丢失**，无任何 投递失败 日志。

**根因**：`deliver` 的在途等待是纯内存态，只有超时（DeferredTimeoutError）后才 `deadlineAt`+`deferred.track`；重载 abort（`signal.aborted`）时 catch **提前 return 不标 failure**，且内存队列（会话级 + agent 级 `agent:${id}` 串行链）整体蒸发——job 冻结在 `delivery:null && failure:null`，dispatch 三形态皆可能：`null`（队列中未起跑，实证 TG `/status` 15:39Z 排在 peer agent 长任务后、`test 3` 23:24Z）、`sending`（打断在标记间隙）、`sent`（已派发未答复，实证 weixin `test 3`）。`sweepDeferred` 只遍历 deferred registry，启动路径无任何孤儿扫描。

**修复**（初版落地，后经 TG test 3 实证扩为统一重放）：`StateStore.resumableJobs()` 选出全部冻结态（`!delivery && !failure && !question`，dispatch 三形态通吃；**每会话只取最新一条**，平局按插入序；`question` 非空 = 等用户回复，排除）；`manager.activate` 在 `adapter.start()` **之前**逐条 `bridge.rerunQueued` 重放完整 deliver 管道——`findDispatch` 按 message_id 幂等去重（`sending` 不会重复派发），`dispatch:null` 且非问题回复的 job 重置 agentId 交 prepare 按当前绑定重解析（归档轮换本就是 prepare 的职责）。

**验证**：重载后日志 `恢复 1 条中断的在途回复。`（weixin/qq 各一）→ 补发走完 `sendmessage ok`（bytes=274，恰好 1 次 HTTP）→ 用户截图确认微信侧恰好显示 1 遍。1 发 = 1 显，出站链路干净；历史「三连显示」若再现即为 iLink 平台显示层。

**附带坑**：并行全量 `npm test` 下 whatsapp 配对测试（二维码→scanned→ok）会时序 flake（10ms 级断言），单独跑必过（HEAD 与改动侧均验证）——判「我的改动弄坏的」之前先单跑该文件。

## 8. 全新安装构建失败：宿主 SDK 被当成 devDependency（issue #1）

> 状态：本节记录的「把 `@getpaseo/client` 移入 dependencies」已被 2026-12-05 的运行时宿主 client 方案取代（见本节末「版本耦合」）。现在 client 是 devDependency，生产树**不应**包含它；下面的旧验证命令保留作历史对照。

**现象**：`paseo plugin add clarephang/im`（或 `github:ClarePhang/paseo-im`）在 server 构建阶段失败，IM 侧栏永不出现：

```
ERROR: [plugin: paseo-plugin-server-runtime-boundary] Could not resolve type dependency
"@getpaseo/client" imported by .../checkout/server/manager.ts
```

报错文件可能落在任一 `server/*.ts`；偶发只在 `manager.ts`，因为那是遍历到的第一个。

**根因**：`@getpaseo/client` 只声明在 `devDependencies`，而 manifest 的安装命令是 `npm ci --omit=dev --ignore-scripts`，生产树里根本没有这个包。宿主构建器（`@getpaseo/server` 的 `compiler-build.js`）有两条约束叠加：

1. `external` 只含宿主注入的 `PLUGIN_SDK_SPECIFIERS`（`@getpaseo/plugin/*`）与 `zod`——`@getpaseo/client` **不在**其中，会被 esbuild 内联，必须先装下来才能解析；
2. boundary 插件对 `import type` 也做**类型依赖解析**（`Could not resolve type dependency`），所以把导入改成 `import type` 并不能绕过。`server/daemon.ts` 还真实调用 `createPaseoApi` / `DaemonClient`，本来就无法擦除。

**修复**（历史，已被 2026-12-05 方案取代）：`@getpaseo/client` 移入 `dependencies`（`@getpaseo/plugin` 仍留 devDependencies，它是宿主注入的构建期 SDK）；重新生成 `npm-shrinkwrap.json` 使其为 `dev: false`（连同 `@getpaseo/relay`、`@getpaseo/protocol`）。`scripts/check-package.mjs` 增加守卫：扫描 `index.server.ts`/`server/`/`shared/` 的 `@getpaseo/*` 导入（含 `type`），除宿主注入的 `@getpaseo/plugin` 与擦除的 `@getpaseo/protocol` 类型外，必须在 `dependencies` 中。后续改为运行时加载宿主副本后，client 回到 `devDependencies`，守卫目标变成「源码不得静态导入 `@getpaseo/client`」。

**锁文件坑**：`npm install --package-lock-only` 只更新 `npm-shrinkwrap.json`，`package-lock.json` 仍保持旧的 `dev: true`；npm 只认 shrinkwrap，两份共存必然漂移——已删除 `package-lock.json`，发布形态只保留 shrinkwrap。

**验证**（本机 Paseo 0.16.2 内置构建器，隔离副本，无需 daemon）：

```sh run
# 1) 干净副本按 manifest 安装 → 生产树不应含 @getpaseo/client
cd "$(git rev-parse --show-toplevel)" && npm run check:package
# 2) 与 daemon 等价的全新安装（当前期望：无 client 也能构建）
T=$(mktemp -d) && git archive HEAD | tar -x -C "$T" && (cd "$T" && npm ci --omit=dev --ignore-scripts && node -e "try{require.resolve('@getpaseo/client/package.json');throw new Error('client leaked')}catch(e){if(/leaked/.test(e.message))throw e;console.log('ok: no @getpaseo/client')}")
```

实测结果（历史，依赖形状已过时）：修复前干净副本 `node_modules/@getpaseo` 整个不存在，宿主构建器逐字复现上述报错；当时的修复后 `npm ci --omit=dev` 装出 `client`/`protocol`/`relay`，构建通过（server bundle 11.4 MB、client 47 KB），把 bundle 按 daemon 语义包成 `(function(require){…})` 在函数作用域执行可正常 load（未触发 §1 的 `__dirname` 类崩溃），`tsc` 双侧 + 457 测试全绿。实机安装用独立 `PASEO_HOME`+独立端口（`pluginsEnabled=true`）复跑 `paseo plugin add <repo>`：安装成功、状态 `running/enabled`、日志 `[paseo] Plugin ready` 无未捕获异常、RPC `im.list` 返回 12 渠道/`im.choices` 正常。真实 IM 收发与 0.15.4 环境仍待实机补验。当前方案的生产树不含 `@getpaseo/client`，见下方「版本耦合」。

**版本耦合（已解，2026-12-05）**：旧实现把 `@getpaseo/client@0.16.0` 打进 runtime，并在 `server/daemon.ts` 硬编码 `appVersion: "0.16.0"`（该字符串参与 daemon 能力门控），因此只能靠 `requirements.paseo: ">=0.16.0 <0.17.0"` 保平安，宿主一升就被拒装。现改为运行时从运行中的 Paseo 安装解析它自己的 `@getpaseo/client`：`createRequire(anchor).resolve("@getpaseo/client/node" | "@getpaseo/client")` + `pathToFileURL` 动态 import；`appVersion` 取该副本 `package.json` 的真实版本；类型改从插件 SDK 的 `PluginHandlerContext["paseo"]` 推导（`server/paseo-types.ts`），`@getpaseo/client` 退回 devDependencies。`requirements.paseo` 只保留下界 `>=0.16.0`，宿主升级不再触发拒装。守卫：`tests/runtime-deps.test.ts` 禁止静态打包 client 与硬编码 appVersion；`npm run check:package` 继续验证发布形状。验证：本机 Paseo 0.19.1 上 `createHostClient` / `createPaseoApi` 均可解析，`npm run typecheck && npm test` 全绿。

## 9. 本机安装验收：目录源与隔离 daemon

### 9.1 目录源安装不会执行 manifest 的 build

**现象**：`paseo plugin add /path/to/paseo-im` 直接失败：

```
[plugin: paseo-plugin-server-runtime-boundary] Could not resolve type dependency
"@larksuiteoapi/node-sdk" imported by .../server/channels/feishu/index.ts
```

即使 `paseo-plugin.json` 的 `build` 已写 `npm ci --omit=dev --ignore-scripts`。

**根因**：目录源是**原地构建**——宿主只跑自己的构建器，不执行 manifest 的 `build` 命令（该命令用于 git/registry 源安装）。目录里没有 `node_modules`，渠道 SDK 无法解析。

**修复**：目录源先在目录内执行 `npm ci --omit=dev --ignore-scripts`，再 `paseo plugin add <dir>`。Git/registry 源无需手动（manifest `build` 会自动跑）。

**验证**（2026-12-05，Paseo 0.19.1）：隔离 `PASEO_HOME` 与主 daemon 均按此顺序安装成功，`running / Plugin ready`。

### 9.2 `paseo daemon run` 是前台进程，不适合后台验收

**现象**：用 `paseo daemon run --home <tmp>` 起隔离 daemon，命令结束/父任务被回收后，`daemon.log` 出现 `DaemonRunner ... supervisor_exit`，`paseo.pid` 消失，随后 `paseo plugin add` 报 `DAEMON_NOT_RUNNING`。

**根因**：`daemon run` 是前台 supervisor，生命周期绑定启动它的进程；后台验收需要独立 supervisor。

**修复**：先写配置再启动：

```sh
PASEO_HOME=$T paseo daemon config set daemon.listen 127.0.0.1:$PORT
PASEO_HOME=$T paseo daemon config set pluginsEnabled true
PASEO_HOME=$T paseo daemon start --home $T --timeout 60
# …验…
PASEO_HOME=$T paseo daemon stop --home $T
```

**验证**（2026-12-05）：`daemon start` 后进程独立存活，插件安装/RPC/停止全流程通过；生产 daemon 未受影响。

## 5.13 Discord gateway 无版本号连接收不到线程消息

**现象**：Discord 频道首条 mention 可达，但线程内的消息（无论是否 mention）一律收不到；DM 与频道顶层消息正常。READY/GUILD_CREATE/CHANNEL_CREATE/heartbeat 均正常，adapter 日志里 MESSAGE_CREATE 完全缺席。

**根因**：`/gateway/bot` 返回的 URL 本身**不带版本参数**，直接连接会被 Discord 按旧版本（线程概念诞生前，v6 时代）对待——线程内的 MESSAGE_CREATE 不下发。DM 与顶层频道消息在所有版本都下发，因此恰好形成"只有线程消息缺失"的假象。重连、intents、bot 权限全部无关（已逐一排除）。

**修复**：连接前强制 `searchParams.set("v","10") + set("encoding","json")`（`new URL()` 归一化，覆盖尾斜杠与既有 query 变体）。

**验证**：对照实验——同 token 同 intents，裸 websocket 带 `?v=10&encoding=json` 连接能收到同一线程的 MESSAGE_CREATE；修复后插件 reload 于 09:49:58 首次在线程内收到 MESSAGE_CREATE（bot 自发 probe 消息，正常走完 bot 过滤）。回归用例：tests/channels/discord.test.ts「未版本化的 gateway URL 强制附加 v=10&encoding=json」「尾斜杠与既有 query 归一化」。

## 5.14 渠道图标空白：宿主 Lucide 图标集没有 `Slack` 品牌图标

**现象**：IM 主屏渠道列表里 Slack 行图标位置空白；其余渠道图标正常。DOM 中该行没有 `<svg>`。

**根因**：`shared/channels.ts` 给 Slack 用了 `icon: "Slack"`，但 Paseo 0.21.5 宿主 Web UI 的 Lucide 图标集不含 `Slack`（`Icon name=...` 查不到时静默不渲染）。`Index` 的 `PluginIcon` 类型只声明字符串/Lucide 名，不提供可用名称清单，编译期无法发现。

**修复**：slack 当日先改用宿主可解析的 `Hash` 临时兜底；2026-12-18 已按 §5.16 将全部渠道替换为品牌内联 SVG，删除了 Lucide 图标名 allowlist 测试。

**验证**：`app.paseo.sh` 实机 12 渠道行均渲染图标（Slack `svg=1`）；`node --test tests/client-channel-icons.test.ts tests/client-i18n.test.ts` 通过。

## 5.15 设置页双语切换后 Save / Discard 横向位置漂移

**现象**：Bot settings 底部操作栏在英文下 `Save` x=1104 / `Discard changes` x=1180（宽 68/160）；切到简体中文后 `保存` x=1188 / `放弃修改` x=1254（宽 58/86），纵向位置一致但整组向左偏移 84px。

**根因**：`PushButton` 宽度 = 文本宽度 + 固定 padding（无 `minWidth`）；footer 内部是 `justifyContent: space-between` + 反馈文本 `flexGrow: 1`，按钮组右对齐。翻译后按钮文本宽度变化 → 按钮组总宽变化 → 右边缘固定时整组左移。

**修复**：`client/controls.tsx` 的 `PushButton` 增加可选 `minWidth`；`client/settings-screen.tsx` footer 按钮组 `flexShrink: 0`，`Save` `minWidth: 88`、`Discard` `minWidth: 160`（覆盖英文最长文案），使中英文按钮组宽度一致。2026-12-18 进一步把该操作栏从底部前置到内容上方，避免用户错过保存；`minWidth` 固定策略保留。

**验证**：2026-12-18 操作栏从底部前置到内容上方后，`app.paseo.sh` 1440×900 实测 EN/ZH 坐标完全一致：Save `{x:1084,y:270,w:88,h:44}`、Discard `{x:1180,y:270,w:160,h:44}`、按钮组 `{x:1084,w:256}`；1440×500 滚动至 scrollTop=400 后 Save 固定于 y=46；无 console error。（前置前的底部坐标为 y=846，已随布局改造失效。）

## 5.16 渠道图标升级为品牌内联 SVG

**现象**：Lucide 渠道图标（`Send`/`Hash`/`Gamepad2` 等）看起来与 IM 品牌无关，无法满足“更接近各 IM”的展示需求。

**根因**：宿主 `Icon name=` 只查 Lucide 图标集；品牌图标不在其中（§5.14）。宿主 `Icon` 同时支持 `PluginSvgIcon { svg }`，但需要自包含 SVG 并通过 `findSvgIconProblem` 校验，内联多图标时还要求避免重复 `id`。

**修复**：新增 `client/channel-icons.ts`（12 渠道品牌 SVG 映射 + `channelIcon(channel, fallback)`），`shared/channels.ts` 的 Lucide `icon` 仅保留作未知渠道 fallback；`client/screen.tsx` 改用 `<Icon icon={channelIcon(spec.id, spec.icon)} size={channelIconSize(spec.id)} color={channelIconTint(spec.id) ?? theme.colors.foregroundMuted} />`。单色品牌 SVG 用 `currentColor`，由 `CHANNEL_ICON_TINTS` 按渠道传品牌色；多色品牌保留固定品牌色、不设 tint；`CHANNEL_ICON_SIZES` 按图形留白给出 18–25px 光学尺寸；`wecom-app` 在 WeCom 图标上叠加应用角标并复用同一 SVG 常量；图标 path 参考 dsh-im `channel-logos.js`（Simple Icons CC0 / 内联识别矢量），来源写入 `THIRD_PARTY_NOTICES.md`。

**验证**：`tests/client-channel-icons.test.ts` 对每个渠道断言 `findSvgIconProblem === null`、`viewBox` 存在、无重复 `id`、单色图标必有 tint 且多色图标无 tint、每个渠道有 16–26px 光学尺寸、`wecom-app` 与 `wecom` 图标不同，并覆盖未知渠道 fallback；本地 Web UI（daemon 0.21.6）实机 12 渠道均渲染品牌 SVG、单色图标计算颜色为品牌色、尺寸按映射生效、无 console error（详见 `acceptance-log.md`）。

## 5.17 死代码 `server/sandbox.ts` 导致单测永久挂起与假沙箱状态

**现象**：运行 `npm run check:all` 时在 `tests/sandbox-policy-hitl.test.ts` 永久卡死不退出；`/status` 与设置页展示「沙箱已启用」，但实际执行路径并未接入沙箱隔离。

**根因**：`server/sandbox.ts` 仅在单测中被引用、服务端零调用；`@anthropic-ai/sandbox-runtime` 初始化后会遗留未释放的网络代理/事件循环句柄导致 Node 测试进程挂起。

**修复**：删除 `server/sandbox.ts` 及对应的假沙箱 UI/状态文案；在 `shared/config.ts` 通过 `z.preprocess` 于 `.strict()` 校验前静默剥离历史 `connections.json` 中遗留的 `sandbox` 字段，确保旧配置无缝加载。

**验证**：`tests/sandbox-policy-hitl.test.ts` 覆盖遗留 `sandbox` 字段剥离兼容；全量 214 项测试约 5.5s 内干净退出，`npm run check:all` 全绿。

## 5.18 `internal` 模板导出校验与告警解耦

**现象**：导出包含 `internal` 内部机器人的模板快照时抛出 Zod 枚举校验失败；早期宿主机告警逻辑耦合了外部 CLI 命令，在无外部网关的环境中会报错。

**根因**：`server/config-snapshots.ts` 模板 schema 仅允许 `CHANNEL_IDS`，遗漏了 `internal`；健康告警默认调用了外部宿主机命令而非内建日志/可注入回调。

**修复**：`server/config-snapshots.ts` 渠道校验放宽为 `BOT_CHANNEL_IDS`；健康监控与定时任务连续失败告警统一解耦为结构化日志、SQLite 活动事件及可选自定义 `notify` 回调，不再依赖任何外部宿主机 CLI。

**验证**：`tests/scheduler.test.ts` 覆盖 `internal` 模板导出与还原；`npm run check:all` 全绿。

## 5.19 Bot Console 契约漂移、定时执行可观测与 Space `capabilities.json` → `TOOLS.md`

**现象**：Bot Console 旧版调用 `im.schedules.run_now` 与 `file: "heartbeat"` 触发 RPC 校验失败；修改配置刷新时 `syncManagedConsolidation` 会覆盖用户手动暂停的托管整理任务；定时任务缺少执行历史与送达核实；且各类外部业务工具不断堆进 `paseo-bot` 插件配置。

**根因**：Bot Console 接口名未与 `shared/contracts.ts` 保持唯一事实源（正确为 `im.schedules.run` 与 `"HEARTBEAT.md"`）；调度器未持久化执行记录也未核验消息是否真实送达；工具使用指南耦合在插件静态配置而非 Bot 独立 Space。

**修复**：
1. `server/runtime-db.ts` 与 `server/scheduler.ts` 新增 SQLite `schedule_runs` 执行历史表、统一 `onRunComplete` 钩子（记录 `auto`/`manual`/`catchup`、耗时、`delivered` 送达核实与连续失败告警），`syncManagedConsolidation` 保留用户暂停态。
2. `server/tools.ts` 补齐 6 个 `im_schedule_*` 工具（`create`/`list`/`update`/`toggle`/`delete`/`run`），并在会话中按 Space 配置驱动。
3. 新增 `server/space-config.ts` 与 `im.space.capabilities.{get,save}` RPC：保持 `paseo-bot` 核心配置精简，由 Bot Console 可视化维护各 Bot 的通用能力、外部工具/CLI/Skill/数据源指南与决策提示词，写入 Space `capabilities.json` 并自动渲染 `TOOLS.md` 注入会话上下文。

**验证**：`tests/scheduler.test.ts` 覆盖 `schedule_runs` 历史记录、`onRunComplete` 触发、`im_schedule_*` 完整 6 工具及 Space `capabilities.json` → `TOOLS.md` 渲染注入；`npm run check:all` 全绿。

## 5.20 微信死等整回合、知音楼工具阶段空白与忙时连发零响应

**现象**：机器人单次回复动辄 39–223 秒；微信整个多步工具调用期间无任何阶段消息，必须等到彻底结束才发最后一条；知音楼在深度思考与连续调工具期间展示空白卡片；上一条未完成时再发新消息完全没有任何回应，体感类似卡死。

**根因**：
1. 在线机器人 `thinkingOptionId` 全配成 `max`，简单对话也先深度推理数十秒（部分模型提供方有效档位为 `auto`/`low`/`high`/`max`，无 `medium`）。
2. `weixin` 渠道 `progress: "typing"`，旧版 `attachTimelineStreamRelay` 仅服务 `stream`/`edit` 渠道，非流式渠道直接 `noop`；且 `tool_call`/`reasoning` 事件被直接丢弃，不向用户透出进度。
3. `Bridge.handle` 将新消息直接推入 `concurrency: 1` 的 `conversation:` 串行队列且无任何入队回执，外层队列亦彻底阻塞了内层原本配置的 `activeTurnBehavior: "steer"`。

**修复**：
1. `server/progress.ts`、`server/stream-relay.ts`、`server/channels/yach/index.ts`：为 `typing` 渠道启用 `supportsSegmentStream`（在 `tool_call` / `messageId` 边界将中间段落拆成独立消息即时发出 + 8s 节流工具状态提示 + 最终段去重）；为知音楼新增 `streamStatus`（单独追踪 `pushedContentText`，用官方白名单 `<span style="font-size:12px;color:#8c8c8c;">` 展示工具进度且不污染 `computeYachStreamTail`）。
2. `server/queue.ts`、`server/bridge.ts`：新增 `isBusy`/`pendingCount`；忙时 300ms 内先回排队回执（含运行耗时、当前工具活动与追问计数），自动合并忙时连续追问为单次后续回合；新增 `/steer <内容>`（`/插话`）绕过慢队列实时注入当前回合。
3. `server/memory.ts` 补充渐进式对话节奏提示词，并将本机在线机器人 `thinkingOptionId` 从 `max` 调整为 `auto`。

**验证**：`tests/stream-relay.test.ts` 新增微信多条渐进回复 + 8s 工具状态提示、知音楼 `streamStatus` 非污染正文、Bridge 忙时即时回执 + 追问合并 + `/steer` 三组回归用例；`npm run check:all` 全绿并完成 `paseo plugin reload paseo-bot`。

## 5.21 插件配置页混入运行态控制台、空壳设置与并发保存冲突

**现象**：Paseo 插件配置页中同时展示定时任务列表/试跑、HEARTBEAT.md、完整记忆浏览器/检索台、A2A 测试台与全局健康雷达/插件管理器，与 Bot Console 职责重叠；全局设置里 5 个表单项未在服务端接线；创建页残留「OS 严格沙箱」过期文案；快速连点开关易触发 `revisionConflict`，切换大脑预设可能清空手写附加提示词。

**根因**：前期仅精简了第 4 节安全护栏，未同步收口第 3 节、第 5 节与全局设置页；`handlePatch` 直接读取渲染闭包中的旧 `revision` 并发发送 `im.save`；大脑预设空串通过 `??` 覆盖了已有 `systemPrompt`；通道编辑表单未回填可选参数且缺少 `revokeRpc` 已入群移出入口。

**修复**：
1. 收口 `client/screen.tsx`、`client/section-memory.tsx`、`client/section-security-ops.tsx`、`client/settings-screen.tsx`，移除 `client/section-schedule-a2a.tsx` 与所有运行态/运维面板，使 Paseo 插件端严格聚焦 4 个纯配置区 + 独立底部危险区，并将定时/记忆/健康/快照等统一指引至 Bot Console。
2. 精简 `client/settings-diff.ts` 仅暴露服务端真实生效的 `imageMaxDownloadMb` 与 `deferTimeoutMinutes`（`shared/settings.ts` 保持兼容不破坏既有 `settings.json`）。
3. 新增 `client/bot-config-helpers.ts`（`BotPatchQueue` 按机器人串行化保存与 revision 推进、`resolveSystemPromptOnBrainSelect` 保留自定义提示词、`extractExistingChannelFields` 回填通道非密钥参数）；补齐通道高级参数编辑、已接入群移出、手动 Space 路径编辑、Git Worktree 切换、安全档位回显/修改、状态胶囊对齐 `statusText`、防抖改名切换时自动冲刷，并清理 `client/create-bot-view.tsx` 的沙箱过期文案与内部研发术语。

**验证**：`tests/client-state.test.ts` 覆盖精简后设置校验与历史字段透传、`BotPatchQueue` 并发串行化/防回退/异常恢复、`resolveSystemPromptOnBrainSelect` 与 `extractExistingChannelFields`；`npm run check:all` 全绿。

## 5.22 群聊只读排查机器人定时推送被拦与知音楼流式卡片图片裂开

**现象**：1）知音楼群聊中的 `ops_triage_readonly` 机器人具备群发消息权限，却声称「不能向群里定时推送」，调用 `im_schedule_create` 返回 `Unknown tool`；2）机器人截图验收后回复的知音楼流式卡片中出现多个裂开的 `[broken img] Image` 图标，且未收到原生图片消息。

**根因**：
1. `server/tool-policy.ts` 在 `ops_triage_readonly` 档位硬编码了 `allowScheduler: false`，导致 `buildBotAgentTools` 过滤掉全部 6 个 `im_schedule_*` 工具；同时 `server/memory.ts` 无条件向系统提示词写入了所有工具说明，与实际注入能力不一致。
2. 出站 DLP（`redactStreamChunkSync` / `applyOutboundDlp`）在图片提取之前执行，先把 `/home/<user>/.../*.png` 替换成 `[REDACTED:host-path]`，导致后续 `extractMarkdownImages` 识别不到本地图片；且 `YachAdapter.streamContent` 与 `streamFinish` 把原始 Markdown 图片语法直接推入只追加不可撤回的知音楼流式卡片，造成永久裂图。

**修复**：
1. `server/tool-policy.ts` 将 `ops_triage_readonly` 的 `allowScheduler` 改为 `true`（仍可通过 Space `capabilities.json` 的 `builtin.scheduler: false` 关闭），并在 `server/tools.ts` 中为该档位施加**当前会话 `chatId` 锁定**：允许创建/管理本群定时任务，物理拦截跨群或跨私聊投递并写安全审计；同步修正 `server/memory.ts` 系统提示词按真实生效策略生成。
2. 在插件内置 `CallbackServer`（`server/callback-server.ts`）上新增集中式图片托管目录 `shared-media/` 与 `GET|HEAD /media/<32-hex>.<ext>` 路由（7 天 TTL、仅允许位图拒绝 SVG/HTML、随机不可猜测文件名、`nosniff` + 严格 CSP），并新增 `im_image_publish` 工具供按需生成公网图片链接。
3. 在 `server/channels/yach/cards.ts`、`server/stream-relay.ts`、`server/channels/yach/index.ts`、`server/bridge.ts` 与 `server/manager.ts` 打通「先分片缓冲与托管提取、后 DLP 脱敏、再原生补发图片」链路：流式与终态卡片中统一将本地/Data URI/HTML 图片替换为可点击的公网托管链接并清理失效图标签，同时经各渠道原生 `sendMedia`（Yach COS 优先、内置媒体网关公网链接兜底）发送原图；定时任务出站同步补齐图片托管、DLP 脱敏与纯群机器人回退投递。
4. 扩展 `OutboundCard` 支持 `style`（`action_card` / `link` / `interactive`）与 `coverImageUrl` / `coverImagePath`：在知音楼侧按官方卡片语义分流——带封面与跳转地址的报告/通知卡默认走原生 `action_card`（顶部 `image` 封面 + `content_title` + Markdown 摘要 + `single_title`/`single_url` 自动拼 `pc_slide=true&browser_url=...` 支持 PC 侧边栏与浏览器打开），支持显式 `style: "link"` 走原生 `msgtype: "link"` 链接图文卡，仅交互回调/审批卡走 `sscard`；同步新增 `im_card_send` 工具（`ops_triage_readonly` 下同样锁定当前会话）与 `im.bot.send_card` RPC，并让定时 `agent_prompt` 自动透传目标群 `TARGET_CHAT_LABEL` 及自动提升封面图与单页报告跳转卡。
5. **实机发现（知音楼 COS 权限 `code=170012`）**：部分开放平台应用未开通 COS 上传凭证接口（返回 `code=170012: 应用无权限访问当前接口`），但 `action_card.image` / `sscard` `type: "image"` / `image` 实测可直接渲染内置媒体网关 `/media/<hex>.<ext>` 公网图片。因此在 `OutboundMedia` 与 `deliverCollectedImages` 中同步透传 `url`（`hostedUrl`），让 `YachAdapter.sendMedia` 与卡片封面发送在命中 `170012` 后自动缓存该应用状态并无缝降级走内置媒体网关公网图片地址（若原生 `image` 消息也拒收则降级卡片封面图）。

**验证**：`tests/sandbox-policy-hitl.test.ts` 验证 `ops_triage_readonly` 本群定时放行与跨群拦截；`tests/callback-server.test.ts` 验证集中式 `shared-media/` 托管、SVG 拦截、GET/HEAD 与 TTL 过期；`tests/channels/yach.test.ts` 与 `tests/stream-relay.test.ts` 验证流式卡片零原始 Markdown 图片裂图、先于 DLP 的宿主机图片托管、`action_card` / `link` / `sscard` 分流路由、`pc_slide=true&browser_url=...` 与 COS `170012` 回退公网链接；实机调用 `im.bot.send_card` 向群聊投递原生 `action_card` 封面日报卡成功；`npm run check:all` 全绿。

## 5.23 隔离 Gemini 生图子 Agent、规范落盘与内置媒体网关压缩包公网下载

**现象**：群聊排查/助手机器人自身运行在纯文本推理模型上，无法直接生图，也缺少将多张原图或报告一键打包为 `.zip` 公网下载地址的能力；同时不能把生图文件散落到随机路径或绕道上传第三方 OSS/COS。

**根因**：原有 `CallbackServer` 仅开放位图（PNG/JPG/WebP/GIF/BMP）托管，未提供 `.zip` 打包与附件下载响应头；且群聊机器人为防提示词注入禁用通用 `allowPaseoAdmin`/`allowA2a`，缺少白名单化的生图子 Agent 委派通道与规范输出目录约束。

**修复**：
1. 新增零依赖标准 PKZIP 构造器 `server/zip.ts`（防 Zip Slip、UTF-8 文件名、自动对图片 STORE 与文本 DEFLATE），并在 `server/callback-server.ts` 扩展 `publishArchive()` 与 `GET|HEAD /media/<32-hex>.zip` 路由（复用内置媒体网关，带 `Content-Type: application/zip`、`Content-Disposition: attachment`、`nosniff` 与 7 天 TTL，绝不走第三方 OSS/COS）。
2. 新增 `server/image-subagent.ts`：`runGeminiImageSubagent` 仅允许委派白名单内的 Gemini 供应商子 Agent（默认 `antigravity/gemini-helium`，硬拦截非 `antigravity/gemini-*`），通过 `im/subagent` 标签隔离使其不注入业务工具、默认在 Paseo 列表保持可见（`visibleInPaseo: true`，不再默认设为隐藏 `background` 或跑完立刻归档，并实时上报 `phase`/`subagentId`/`paseoUrl`）；所有产出严格规范归档至 `<spacePath>/generated-images/<YYYY-MM-DD>/<slug>-<runId>/`（带 `manifest.json`），并统一通过内置 `CallbackServer` 签发单图公网访问地址、配图详情页与整包 `.zip` 下载地址。
3. 在 `server/tools.ts` / `server/tool-policy.ts` / `shared/contracts.ts` 新增 `im_image_generate`、`im_archive_publish`（硬校验路径严格收敛在机器人 Space 目录内，防越界打包）与 `im.bot.generate_image` RPC，并在 `Manager.sendBotCard` 中优先复用内置媒体网关公网封面地址，跳过多余的 COS 上传请求。
4. **群聊图文拆分、无图禁盲猜与实机 10003/20007 修复**：知音楼群聊中单独发的图片不会推送给机器人，且 `Bridge.handle` 此前未将入站 `message.media` / `replyTo` 写入 `job.text`；实机还发现知音楼 `msgtype: "image"` 对非 COS 外链返回 `code=20007`，且 `action_card` 缺少 `single_url`/`btn_json_list` 会返回 `code=10003`。已同步落地：① `YachAdapter.#onRecvMsg` 自动解析并下载 `replyMsgType === "image"` 的被引用参考图；② `Bridge` 持久化入站附件路径与 3 分钟同人图文关联，若用户提及参考/分析图片但本条消息实际未收到任何图片附件，则硬注入「未收到图片、严禁猜测旧图」系统事实校验，同时 `im_image_generate` 代码层拒绝缺参考图的盲猜生图调用；③ 新增 `server/image-studio.ts` + `CallbackServer` `/studio/<token>` 侧边栏交互生图工作台（支持 Ctrl+V 粘贴/上传 1–4 张参考图、`studio-sessions.json` 重载持久化、Prompt 张数自动联动与轮询 5xx 自动重试）与 `im_image_studio_open` / `/生图`；④ `YachAdapter` 在无 `actionUrl` 时避免走 `action_card`（杜绝 `10003`），并在命中 `20007` 后直接走带 `actionUrl` 的高清原图 `action_card`。
5. **精简群卡片与独立配图详情页（`/gallery/<id>`）**：卡片直接跳转 `.zip` 会在点击时立刻弹出下载框，且在群消息里罗列全部链接/文件名/归档目录过于冗长。新增 `server/image-gallery.ts` 与 `CallbackServer` `/gallery/<id>` 路由（持久化 `gallery-bundles.json`）及 `/media/<hex>.<ext>?download=1&name=...` 按需附件下载头：群聊 `action_card` 严格收口为封面图 + 1 行精悍摘要 +「查看配图详情」按钮，点击后在知音楼侧边栏打开配图详情页，先逐张查看高清大图/灯箱放大，再按需点击「下载配图」或「下载全部配图 (.zip)」。

**验证**：`tests/callback-server.test.ts` 验证 `.zip` 打包、Zip Slip 清洗、`Content-Disposition` 附件头（含单图 `?download=1`）、TTL 清理、`/studio/<token>` 侧边栏工作台与 `/gallery/<id>` 配图详情页（含重启持久化）；`tests/sandbox-policy-hitl.test.ts` 验证 Gemini 供应商白名单、规范落盘路径、Space 越界拦截、`composeInboundJobText`、`/生图` 指令与 `im_image_studio_open` 本群锁定；`tests/channels/yach.test.ts` 验证引用图片下载与 `20007`/`10003` 降级缓存；实机触发 `im.bot.generate_image` 与 `im.bot.open_image_studio` 并用无头浏览器实拍确认工作台与配图详情页侧边栏 UI 正常；`npm run check:all` 全绿。

## 5.24 Paseo 内部 `tool-image:*` 工具截图误发成群聊卡片与 `CARD_SENT` 泄漏

**现象**：1）机器人在排查/出 HTML 看板期间用 `read` 读参考图或用无头浏览器工具连续截多张自检图，结果流式气泡里冒出多行 `🖼️ 查看图片`，回合结束还向群聊刷屏发送一堆以 32 位哈希命名的「点击下方查看高清原图」卡片；2）生图后机器人发完 `im_card_send` 卡片又在流式气泡末尾打印出原始英文 `CARD_SENT`。

**根因**：
1. 当 Agent 工具返回图片（如 `read` 读图片、无头浏览器 `browser_screenshot`）时，Paseo daemon 会向时间线合成一条 `type: "assistant_message"`、`messageId: "tool-image:<callId>:<idx>"`、正文为指向 `~/.paseo/paseo-attachments/<sha256>.<ext>` 的 Markdown 图片条目供桌面端展示；`TimelineStreamRelay` 未识别该合成条目，误将其当成模型发给用户的图片，先在流式卡里托管为 `🖼️ 查看图片`，又通过 `collectedImages` 经 `Bridge` + `YachAdapter.sendMedia`（以原始哈希文件名作标题）群发出去。
2. `CARD_SENT` 原是定时调度器（`server/scheduler.ts`）静默收口哨兵，但交互会话中 `TimelineStreamRelay` 与 `Bridge` 未过滤该控制词，且工具说明曾建议交互回复输出 `CARD_SENT`。

**修复**：
1. `server/stream-relay.ts` 新增 `isInternalToolImageMessage`（识别 `messageId` 前缀 `tool-image:` 及 `.paseo/paseo-attachments/` 内部附件图）与 `isSilentControlToken`（识别 `CARD_SENT` / `HEARTBEAT_OK`）：流式阶段直接丢弃内部工具截图与独立控制词（含拆块到达前缀缓冲），绝不流式透出也不收集到 `collectedImages`；`sanitizeAssistantOutput` 同步兜底剥离。
2. `server/channels/yach/cards.ts` 的 `classifyImageSource` 物理拒绝 `.paseo/paseo-attachments/` 路径；`server/channels/yach/index.ts` 的 `sendMedia` 降级卡片在无明确 `caption` 且文件名为随机哈希时使用可读标题「图片预览」而非裸哈希；`server/bridge.ts` 在终态收到 `CARD_SENT` 时仅静默关闭既有流式卡或温和收尾，不再把 `CARD_SENT` 输出给用户。
3. 同步更新 `server/tools.ts`、`server/memory.ts` 与机器人 `SOUL.md`/`systemPrompt`：明确 `CARD_SENT` 仅用于静默定时任务，且数据大盘/看板类需求默认一步到位生成单文件 HTML 报告并仅发 1 张简洁卡片。

**验证**：`tests/stream-relay.test.ts` 新增用例覆盖 `tool-image:*` 合成截图零流式透出/零托管/零外发、`CARD_SENT` 拆块过滤以及 `extractMarkdownImages` 剥离 `.paseo/paseo-attachments/`；`npm run check:all` 全绿。

## 5.25 全仓安全与可靠性深度审查修复 + Bot Console 内置进程守护

**现象**：1）独立部署的 `bot-console` 以 PM2 进程运行在 `127.0.0.1:18794`，不仅多占一份 Node 运行时内存并额外经由 Paseo daemon WebSocket RPC 中转，而且不受 `paseo-bot` 插件生命周期统一启停与自愈守护；2）全仓代码三路深度审查发现多处高危安全与并发隐患（如 `gray-matter` 默认开启 JS frontmatter 执行引擎、只读 SQL 门禁可被字符串内注释与 MySQL `/*!` 可执行注释绕过、Space `capabilities.json` 可越权放大 `toolPolicy`、知音楼/群聊 HITL 回调审批缺空操作者/管理员名单校验、出站本地图片缺 Space 边界校验、客户端 `i18n.ts` 残留本机用户名路径、插件重载未 `await manager.stop()` 导致偶发 `EADDRINUSE`、`bindChannel`/`unbindChannel` 误删 `openVikingApiKey` 等）。

**根因**：
1. 早期为解耦 Web UI 将 `bot-console` 拆为独立仓库进程，需手工靠 PM2 托管；实际上 `paseo-bot` 已引入 `hono` 与 `@hono/node-server`，完全可在进程内直接提供零中转的同源 API 与守护能力。
2. 安全与生命周期防线随功能快速迭代出现缺口：前置正则顺序清洗存在语法组合绕过，`CallbackServer` / `Manager` 的并发启停、持久化排空与客户端状态同步存在竞态与资源泄漏。

**修复**：
1. **内置受插件守护的 Bot Console（`server/console-server.ts`、`server/console-assets.ts`、`server/paths.ts`）**：
   - 将原 `bot-console` 的 22 个 REST API 100% 兼容迁入 `paseo-bot` 进程内（零 WebSocket RPC 跳数，直连 `Manager`），新增 `GET /api/events` SSE 实时推送流与内嵌 Porcelain Light 独立兜底页面（支持 `html.kw-embed`、CSP 与 `nosniff`）。
   - 保持严格双端口隔离：`127.0.0.1:18791` 仅作回调/媒体/生图工作台，`127.0.0.1:18794` 仅作私密 Bot 运维中台（支持任意本机或反向代理访问）。
   - 双重进程守护：`BotConsoleServer` 监听 HTTP Server 意外 `error`/`close` 并按指数退避（1s → 30s）自动重拉；同时接入 `HealthMonitor` 新增 `"console"` 组件巡检与 `recoverConsole` 主动自愈，插件重载或停机时优雅关闭并排空连接。
2. **全仓安全、运行时、渠道与前端修复**：
   - **安全加固**：`server/memory.ts` 与 `server/memory-openviking.ts` 禁用 `gray-matter` JS/eval 引擎；`server/tool-policy.ts` 改用单遍词法扫描器并拦截 `/*!` 可执行注释；`server/tools.ts` 强制 Space `capabilities.json` 与 `toolPolicy` 取交集（只能收窄、禁止提权）且 `ops_triage_readonly` 无 `defaultChatId` 时默认拒绝；`server/callback-server.ts` 与 `server/bridge.ts` 封堵 HITL 回调空 `actorUserId` 与群聊非管理员点击绕过；`server/channels/yach/cards.ts`、`server/manager.ts`、`server/image-subagent.ts` 补齐本地图片/封面/子 Agent 产物符号链接与 Space 目录收敛校验；`server/dlp.ts` 新增 `whk_` 与 `file:///home/` 脱敏及重叠区间合并；`server/channels/card-renderer.ts` 修复 `fc*`/`fd*` 合法域名误判 IPv6 及重定向 SSRF；`server/zip.ts` 剥离 Windows 盘符并校验 ZIP32 边界；`client/i18n.ts` 与 `scripts/check-redaction.mjs` 清除并守卫本机绝对路径。
   - **生命周期与并发加固**：`index.server.ts` 返回 `manager.stop()` Promise 彻底消除重载端口抢占；`Manager` 补齐幂等 `stopPromise`、按连接串行化 `WriteChain`、每连接独立 `AbortController`、`SecretStore.deleteKeys` 保留 `openVikingApiKey`、`runBotPrompt`/`chatWithBot` 进 `AgentQueue` 串行队列、`~` 路径展开、Webhook 统一走 `deliverOutboundText` 及停机全缓存/子资源释放；修复 `CallbackServer.stop()` 持久化写链排空、`RuntimeDb` 关库防重开、`StateStore` 终态清理、`DeferredRegistry` 定时丢失、`A2aRouter` abort 清理、`agents.ts` 无回调阻塞、`Yach`/`QQ`/`Weixin`/`Feishu` 适配器重连/信号/状态持久化与 `sendMedia` 降级统一；修复客户端配置页草稿被刷新覆盖、空模型预设、二维码轮询容错与校验脚本正则缺陷，清理死文件 `client/web.ts` 与 `scripts/selftest-weixin-send.mjs`。

**验证**：新增 `tests/console-server.test.ts`（验证全套 REST API、SSE、安全头、HTTP 意外关闭自愈重拉及 `HealthMonitor` 拉起）与 `tests/audit-regressions.test.ts`（覆盖上述关键安全回归）；`npm run check:all` 全绿；实机迁移至 `paseo-bot` 内置守护后，`127.0.0.1:18794/healthz` 与 `/api/bootstrap` 实测正常，无头浏览器实拍桌面/移动端控制台页面无异常。

## 5.26 彻底自包含与零外部网关依赖（一键跳转完整版内置网页控制台）

**现象**：此前 `paseo-bot` 虽然已把 `bot-console` 服务端迁入进程内，但内置网页仅提供精简只读/试跑兜底页，完整编辑界面依赖外部托管前端，Paseo 插件端也缺少点击直达管理网页的按钮；此外 `im_report_publish` 依赖外部单文件分享 CLI，不利于外部用户直接安装使用。

**根因**：早期自托管环境中复用了外部反代网关的前端外壳、通知命令与单文件分享，未把完整管理 UI、单页 HTML 报告托管和插件端外链跳转收口为插件自身标配能力。

**修复**：
1. **完整版自包含内置 Bot Console（`server/console-assets.ts`、`server/console-server.ts`）**：零外部 CDN 与零构建依赖，直接在 `http://127.0.0.1:18794/` 提供 5 大完整管理分区——定时任务（新建/编辑/启停/试跑/删除、Cron 快捷预设、一次性时间选择器、会话快捷选择与执行历史）、记忆库（OpenViking/Orama 检索、记入、删除、立即整理、共享只读文档弹窗）、能力与文件（`capabilities.json` 开关与工具指引增删改 + `TOOLS.md` 预览、`HEARTBEAT.md`/`SOUL.md`/`IDENTITY.md`/`MEMORY.md` 编辑器与每日日志）、Webhook（新建并展示一次性 Token、演练、删除）及运维与健康（机器人启停、组件健康与守护雷达、活动流、配置快照一键回滚），并支持 `?bot=<id>&tab=<tab>` 深度链接。
2. **Paseo 插件端一键直达入口与配置（`client/open-url.ts`、`client/screen.tsx`、`client/section-memory.tsx`、`client/section-security-ops.tsx`、`client/settings-screen.tsx`、`shared/contracts.ts`）**：新增 `im.console.info` / `im.console.config.save` RPC；在插件顶栏、左侧导轨、记忆与安全分区提供直达对应机器人与分区的「打开管理网页 / 记忆管理 / 定时任务 / 能力与文件」按钮；在全局设置新增「内置 Bot Console」卡片，支持一键打开、复制地址，以及热修改监听地址/端口/可选外部反代 URL（默认零外部依赖，开箱即用）。
3. **彻底去外部网关依赖（`server/callback-server.ts`、`server/narrow-tools.ts`、`server/health-monitor.ts`）**：`CallbackServer` 新增自包含单页 HTML 报告托管 `publishReport` + `GET|HEAD /report/<id>`，`im_report_publish` 完全使用插件内置托管与本地归档；移除外部网关通知桥接文件，实现 100% 独立分发与零外部依赖运行。

**验证**：扩展 `tests/console-server.test.ts`（验证 `/api/console/info`、`/api/snapshots`、完整 5 分区表单节点及 `saveConfigAndReload` 热更新与协议校验）与 `tests/callback-server.test.ts`（验证自包含 `/report/<id>` 托管、重启恢复与 TTL 过期）；`npm run check:all` 全绿；重载插件后实拍桌面 `1280×800` 与手机 `390×844` 页面复核无溢出。

## 5.27 四路对抗审查回归修复（死锁、HITL 越权、流式复读与控制台体验）

**现象**：四路对抗审查（架构分层 / 容错并发 / IM 体验与延迟 / 控制台与移动端契约）暴露出一组高隐蔽性缺陷：
1. **澄清问题 AB-BA 队列死锁**：Agent 在回合中提问并等待用户答复时，主回合持有着 `conversation:<convKey>` 队列锁，用户的澄清答复又试图排入同一条 `conversation:<convKey>` 队列，导致长达 30 分钟的自我死锁；且私聊直答不点引用时无法命中问题。
2. **HITL 审批漏洞与误锁死**：非管理员先点击群聊知音楼审批卡片会提前消费同组按钮，导致真正管理员点不了；审批超时定时器未真正挂载（注释写 5 分钟实则干等 30 分钟）；跨会话与无空格 `允许#CODE` 处理不一致；`respondToPermission` 抛错仍回复「✅ 已批准」。
3. **流式与会话体验缺陷**：知音楼 `computeYachStreamTail` 因末尾 `\n` 差异回落 `---` 整篇复读，且 `streamStatus` 灰字误触 `pushedText.length > 0` 使 9 分钟卡片轮换失效、`broken` 卡片不关流；`TimelineStreamRelay` 在增量模式下误丢 4+ 字符重复块（如 `"----"`）；微信 8s 状态提示缺抖动容差而拖到 16s；`/steer` 空闲吞消息、`/stop` 后弹红卡且不取消排队追问、群聊合并丢失发送者身份；Space 修改 `SOUL.md`/`capabilities.json` 不递增 `revision` 导致活跃会话不自动生效；重启恢复孤儿任务早于 `adapter.start()` 触发导致丢单。
4. **权限与控制台缺口**：`capabilities.json` 的 `knowledgeNamespaces` 未对 `botConfig.knowledge.namespaces` 取交集；`parseNaturalTrigger` 把「每天早上 9 点」静默建为一次性提醒；`BotConsoleServer` 写接口缺 CSRF/Content-Type 防护且 `onListening` 遇 `stop()` 竞态漏端口；`RuntimeDb` 关闭后读接口可能抛异常。

**根因**：会话队列、审批状态与卡片生命周期横跨 `Bridge`、`CallbackServer`、`ProgressSink` 与各渠道适配器，缺少端到端状态不变量守卫；控制台与后端在错误字段与 `chatId` 归一化上存在隐式契约漂移。

**修复**：
1. **`server/bridge.ts` & `server/callback-server.ts`**：澄清回复在源回合运行中时改派独立队列 `question:<agentId>:<requestId>` 彻底打破死锁，并支持私聊免引用直答；`CallbackServer` 在消费按钮组前先校验 `allowedActorIds`；HITL 补齐真实 5 分钟自动拒绝定时器、6 位十六进制短码、跨会话/操作者校验、容错 `允许#CODE`、审批异常 fail-closed 及等待期间 `sink.pause()/resume()`；`/steer` 空闲透明走正常回合、`/stop` 与 `/new` 清空排队追问并静默收敛、群聊合并持久化到主 job 并标注各发送者身份；去除热路径冗余 `timelineAfter()` 并在入站消息注入当前时间锚点。
2. **`server/progress.ts`、`server/stream-relay.ts`、`server/channels/yach/*`**：`ProgressSink` 增加 `pause()/resume()`、`abandon()` 阻断、启动异常降级与 250ms 抖动容差；`TimelineStreamRelay` 仅在确认累计流时按前缀去重，保留合法重复增量块；`computeYachStreamTail` 归一化换行与尾缀消除 `---` 复读；知音楼轮换仅以正文 `pushedContentText` 为准且 `broken` 卡片必调用 `closeStreamCard`。
3. **`server/manager.ts`、`server/tools.ts`、`server/scheduler.ts`、`server/memory.ts`、`server/runtime-db.ts`、`server/console-server.ts`**：孤儿恢复移至 `adapter.start()` 就绪后；Space 保存递增 `revision` 自动通知活跃会话刷新；`knowledgeNamespaces` 强制前缀交集收窄；`parseNaturalTrigger` 拒绝周期性自然语言并引导改用 Cron；`buildSessionMemoryContext` 剥离 `SOUL.md` YAML frontmatter 并为 `MEMORY.md` 保留最低预算；`RuntimeDb` 读方法增 `closed` 守卫与 `schedule_runs` 2,000 行上限；`BotConsoleServer` 补齐 `Sec-Fetch-Site: cross-site` / 非 JSON 拦截、`onListening` 停机竞态保护与失败 `error` 字段透出。
4. **客户端体验修复**：修复 `applySecurityProfile` 切回非只读档位不还原配置、`statusText` 区分连接中状态，同步补齐控制台表单防刷新覆盖与错误反馈透出。

**验证**：在 `tests/stream-relay.test.ts`、`tests/audit-regressions.test.ts` 与 `tests/console-server.test.ts` 补齐 10+ 项对抗回归用例，运行 `npm run check:all` 全部通过并完成插件重载实测。

## 5.28 公开仓隐私治理、版本兼容自检与配套 Agent Skill

**现象**：准备将 `paseo-bot` 开源公开前，全局扫描发现若干敏感/耦合项：1）部分单测夹杂真实用户/群 ID、个人昵称与私有业务库名；2）`paseo-plugin.json` 仍声明 `requirements.paseo: ">=0.16.0"`，但插件已使用 Paseo 0.22+ API（`addSidebarHeaderItem`、`defineAgentTool`、`agent.open.before` 工具注入），旧版用户装上会直接缺失 API；3）缺少给 AI Agent 直接读取安装的配套 `SKILL.md` 与一键环境体检命令。

**根因**：历史私仓演进期间将业务侧窄工具、个人占位文案与旧版 manifest 沿用下来，未做公开发布前的版本下界校准与脱敏守卫加固。

**修复**：
1. **彻底移除私有/个人信息与业务耦合**：删除外部网关 CLI 桥接与业务专用库/文档窄工具，`botToolPolicySchema` 通过 `z.preprocess` 按已知字段集合自动剥离历史废弃布尔键（兼容旧 `connections.json` 无损升级）；全面替换测试/文案/文档中的真实 ID、个人昵称与私有库名，并在 `scripts/check-redaction.mjs` 新增 PUBLIC 脱敏规则防止回归。
2. **明确版本要求与三处兼容校验**：`paseo-plugin.json` 收口为 `requirements.paseo: ">=0.22.0"`；新增 `server/compat.ts` 在插件启动时自动核对 Node.js（`>=22.18.0`）与 Paseo（`>=0.22.0`）并输出结构化诊断至日志、`/healthz`、`im.console.info` 与设置页状态行；新增 `scripts/doctor.mjs`（`npm run doctor`，支持 `--json` / `--strict`）供人与 AI Agent 一键体检。
3. **配套 Agent Skill 与双语说明**：新增 `skills/paseo-bot/SKILL.md`，重写双语 `README.md` / `README.zh-CN.md` / `OVERVIEW.md` / `OVERVIEW.zh-CN.md`，明确版本前提、安装验收命令、微信/知音楼/飞书/QQ/本地 Space 所需账号凭据清单与内置 Bot Console 架构分工。

**验证**：新增 `tests/compat.test.ts` 验证 SemVer 比较、manifest/package 单一事实源一致与 `scripts/doctor.mjs --json`；在干净临时目录通过 `git archive` + `npm ci --omit=dev --ignore-scripts` 验证开箱构建，运行 `npm run check:all` 全绿且全仓与提交历史脱敏扫描 0 命中。

## 5.29 架构分层演进、存储收敛与多渠道纵深加固

**现象**：此前审查暴露出的中长期结构债务集中在四处：
1. **流式与生图安全纵深**：append-only 流式卡片若遇到被分片劈开的密钥/路径，缺跨块滞留缓冲存在前缀透出风险；`image-subagent` 以 `modeId: "full-access"` 跑在完整 `spacePath` 工作区上，提示词注入面偏大。
2. **渠道体验与恢复毛刺**：微信纯文本直接发原生 Markdown（`**`/`##`/表格）可读性差；飞书 `streamContent` 逐块直打 `updateCardById` 易触发高频限流；渠道瞬断自愈后缺少统一 `onReady` 钩子清理错误并触发延后补跑；OpenViking 离线时记忆检索直接抛错未自动回退本地 Orama；`Router.prepare` 未透传单机器人 `openVikingApiKey`。
3. **上帝对象、依赖倒置与存储碎片**：`Manager`（3,087 行）与 `CallbackServer`（1,343 行）职责过重；核心模块反向依赖 `channels/yach/cards.ts` 且与 `image-subagent` 存在循环依赖；`schedules.json` / `webhooks.json` 未收口进 SQLite WAL，`openviking.json` / `callback.json` 仍存明文密钥；`memory-openviking.ts` 残留硬编码个人文件名标签。
4. **控制台权限透明度**：Bot Console 未显式标出受安全档位（如 `ops_triage_readonly`）锁定的内置能力开关与知识库命名空间上限。

**根因**：快速迭代阶段把运行态存储、媒体托管与多子系统编排集中堆在核心文件里，缺少跨端共享契约、叶子类型层与渠道级流控抽象。

**修复**：
1. **安全纵深与多渠道体感精修**：
   - `server/stream-relay.ts` 新增 `computeDlpSafeCutoff()` 流式 DLP 跨块滞留缓冲（按 PEM/敏感头/长令牌与 48–64 字符边界滞留，分段与 `finalize()` 完整刷出，未启用 DLP 时零延迟）。
   - `server/image-subagent.ts` 彻底移除 `modeId: "full-access"`（显式拒绝高权模式），并将子 Agent 工作区严格隔离至当次生成的 `outputDir`（仅含显式拷贝的 `refs/`，零访问上级 Space 文件）。
   - 新增 `server/format/plain-markdown.ts`，微信出站自动清洗标题、粗斜体、链接、引用、表格（完整保护代码块、`snake_case` 与算术表达式）；飞书 `streamContent` 增加 latest-wins 合并节流（默认 220ms，首包零延迟，`streamFinish`/`streamAbort`/`stop` 立即清定时器防旧包覆写）。
   - `AdapterContext` 新增 `onReady` 钩子并接入微信/飞书/知音楼/QQ，`Manager` 在就绪与瞬断恢复时自动清错误、恢复在途任务并调用 `Scheduler.notifyConnectionReady` 触发延后补跑；`searchSpaceMemory` 在 OpenViking 瞬时离线/5xx 时自动降级本地 Orama；`Router.prepare` 全链路透传 `openVikingApiKey`。
2. **架构拆解、破循环与存储三层收敛**：
   - 抽离叶子层 `server/media/publisher-types.ts` 与平台无关 `server/media/markdown-images.ts`，切断核心层与 `channels/yach/*`、`callback-server.ts` 间全部反向与循环导入。
   - 拆分 `CallbackServer`（`callback-config.ts` + `callback-media.ts` + 瘦身后的 `callback-server.ts`）与 `Manager`（`manager-space.ts` + `manager-memory.ts` + `manager-studio.ts` + `manager-ops.ts`）。
   - `RuntimeDb` 新增 `schedules`、`webhooks` 与 `runtime_meta` 事务表，`Scheduler`/`WebhookManager` 自动将旧 JSON 一次性无损迁入 `runtime.sqlite` WAL；`SecretStore` 新增 `readGlobal/writeGlobal/deleteGlobal`（`0o600`），启动与保存时自动将 `openviking.json` API Key 与 `callback.json` HMAC Secret 迁入 `SecretStore` 并抹除明文；移除 `memory-openviking.ts` 硬编码个人文件名映射。
3. **共享契约与权限上限透出**：
   - 新增纯共享契约 `shared/console-contract.ts`；`BotConsoleServer` 在 `GET/PUT /api/bots/:id/capabilities` 透出 `toolPolicyLocks`（含锁定开关与知识库前缀上限）。

**验证**：新增 `tests/channel-ux-evolution.test.ts`、`tests/security-evolution.test.ts`、`tests/storage-evolution.test.ts` 共 25+ 项回归测试；`npm run check:all`（含脱敏守卫、运行时边界检查与文档守卫）全绿并完成插件重载实测。

## 5.30 MVRA（最小必要可靠架构）全链路根治：寻址脱壳、停机强杀、渠道边界与调度告警闭环

**现象**：线上实机运行与深层链路审计暴露出四组系统性可靠性隐患：
1. **群聊 `group:<id>` 二次脱壳与知音楼 4 级无效降级风暴**：群聊目标（如 `group:cid_demo`）经过多处非幂等前缀裁剪后被剥成裸 ID 误走单聊接口，触发知音楼 `code=50001`；同时旧出站链路在任意报错后盲目沿 `action_card → sscard → markdown → text` 连环重试，将鉴权/目标无效/网络错误放大为 4 级无效降级风暴，且 `access_token` 提前失效无自动强刷、COS/外链失败后永久锁死。
2. **宿主 2s `SIGTERM` 强杀、冷启动早产写与连接漂移斩断**：宿主重载插件仅给约 2s 优雅退出窗口，旧 `Manager.stop()` 串行关闭 HTTP 服务、多渠道适配器与持久化写链，超时即被强杀并丢 SQLite WAL checkpoint；冷启动阶段 RPC/Hook 早于 `start()` 完成落盘并曾保留整表 `DELETE + INSERT` 覆写方法，存在空内存反写清空表的风险；本地 Paseo daemon 重启更换 PID/socket 后 `daemon.ts` 持有旧客户端僵死；`provideHostApi` 切换宿主 API 时立刻关闭旧 `daemonConnection`，直接斩断在途任务。
3. **多渠道静默故障与群聊 HITL Fail-Open**：QQ 定时主动推送沿用过期被动 `msgId`（超过 55 分钟被动回复窗口或次数上限）导致送达失败；微信 `context_token` 超过 24 小时被动窗口无前置校验，且 iLink 拒收时日志误报 `sendmessage ok` 掩盖丢消息；飞书线程选择器将 `:omt_<threadId>` 拼入 `chatId` 并在缺 `replyToId` 时误传线程回复参数；跨渠道（知音楼/飞书/QQ/微信）群聊在 `policy.operators` 为空时高危审批出现 Fail-Open 误放行。
4. **定时任务不可靠与故障静默**：Cron 任务在进程短时重启窗口缺 Misfire 补发；定时执行无硬超时约束，崩溃残留 `running` 记录无人收割；`agent_prompt` 复用静态会话导致上下文持续污染；任务失败、推送入死信或进程未捕获异常均无主动 Owner 告警通道，交互卡片按钮与生图 Studio 会话存内存，重载即失效。

**根因**：寻址归一化、送达错误语义、出站重试与 Owner 告警散落在各渠道适配器与调用方，缺少统一的协议不变量与 SQLite 持久状态机；同时生命周期编排未以宿主 2s 退出线为硬预算，内置工具裁剪规则也在运行时注入、Space 文档与控制台之间存在多处派生副本。

**修复**：
1. **统一寻址归一化与五类送达错误分层（`server/channels/errors.ts`、`server/channels/yach/*`）**：
   - 新增幂等 `normalizeChannelTarget(channel, raw)`（严格满足 `f(f(x)) === f(x)`）与 `isGroupTarget()`：知音楼稳定保持 `group:cid_demo` / `user:uid_demo`（杜绝二次脱壳报 `code=50001`），QQ 保持 `group:cid_demo` / `c2c:openid_demo`，飞书剥离外层前缀与 `:omt_<threadId>` 话题后缀，拒绝 `playground:*` 与空残缺前缀。
   - 新增 `classifyDeliveryError()` 将所有渠道报错归纳为 `AUTH_REFRESHABLE` / `FORMAT_UNSUPPORTED` / `TRANSIENT` / `AMBIGUOUS` / `PERMANENT` 五类：知音楼仅在 `FORMAT_UNSUPPORTED` 时允许卡片降级，其余错误立刻短路终止 4 级降级风暴；`YachApiClient.#withTokenRetry` 对 `AUTH_REFRESHABLE` 自动强刷 `access_token` 并原地重试一次；COS `170012` 与外链禁令改为 30 分钟 TTL 熔断（不再永久锁死）；群聊 `updateCard` 降级发送简洁状态文本回执，避免审批结果无反馈。
2. **宿主 2s 停机预算、冷启动门控、防漂移连接与彻底清除整表覆写（`index.server.ts`、`server/manager.ts`、`server/daemon.ts`、`server/runtime-db.ts`）**：
   - `Manager.stop()` 改为先立停定时器与入口，再以 **350ms 在途 Outbox 优雅排空 + 950ms 并行停机预算**同时关闭 Console/Callback HTTP 服务、配对会话、全部活跃通道与 daemon 连接，继而以 **180ms 预算**排空调度写链并执行 `runtimeDb.checkpointAndClose()`；同时针对 vendored `tal-msg-sdk` 内部 `SimpleCache.init()` 丢弃定时器句柄（`this.timer = setInterval(...), this.timer = null`）及异步 `RemoteLog`/`MessageManager`/WebSocket 泄漏导致的事件循环挂死，在 `server/channels/yach/index.ts` 采用模块级沙箱注入局部 `setInterval`/`setTimeout` 与透明 `Proxy(WebSocket)`（零全局污染、零修改 vendor 包），将全通道在线稳态下的插件重载总停机耗时从 `2035ms`（触发宿主 2s `SIGTERM` 强杀）降至 **`440ms`（0 次强杀、SQLite WAL checkpoint 归零）**。
   - 新增 `Manager.readyPromise`，所有 RPC 与 `agent.open.before` Hook 必须等待启动装载完成才放行；彻底删除 `RuntimeDb` 中废弃的整表 `DELETE + INSERT` 方法 `replaceSchedulesRaw` / `replaceWebhooksRaw`，调度与 Webhook 全量收敛为事务行级 `upsert*Raw` / `delete*Raw` / `delete*ForConnection`；`CallbackServer` 未手工配置密钥时首次自动生成并持久化 HMAC Secret 至 `SecretStore`，保障 SQLite `interaction_tokens` 跨重载验签存活。
   - `server/daemon.ts` 新增 `readDaemonLock()` 与 `DaemonConnection.isStale()`，检测 PID/endpoint 漂移后自动重建连接；`Manager.provideHostApi()` 改为 **15s 平滑排空**旧本地连接而非立刻强关，保护在途任务；`index.server.ts` 仅挂载非侵入式 `uncaughtExceptionMonitor`（不改变宿主进程 `unhandledRejection` 语义）主动日志并通知宿主。
3. **多渠道边界修复与群聊 HITL Fail-Closed（`server/channels/qq/index.ts`、`server/channels/weixin/*`、`server/channels/feishu/index.ts`、`server/bridge.ts`）**：
   - QQ 拆分持久地址 `PeerAddress` 与被动回复上下文 `PassiveReplyContext`（55 分钟窗口 + C2C 4 次 / 群聊 5 次上限），超窗/超次或主动推送自动剥离过期 `msgId` 改走纯主动推送。
   - 微信新增 `WeixinState.isContextTokenExpired()` 24 小时窗口前置校验（过期直接抛 `WeixinApiError("window-expired")`，明确提示用户发消息激活）；`sendTextChunk` 仅在 iLink 返回成功时记录 `sendmessage ok`，拒收时输出 `sendmessage rejected` 告警；停机通知收紧至 800ms 预算。
   - 飞书仅在同时存在 `replyToId` 与 `threadId` 时才传 `replyInThread: true`，且入口/出站通过 `normalizeChannelTarget` 彻底清除误拼 `:omt_` 后缀。
   - 跨渠道群聊与私聊审批（卡片按钮与文本 `允许#CODE`）统一落实 **Fail-Closed 与同口径 `operators` 白名单**：群聊 `policy.operators` 为空时一律拒绝放行高危操作；私聊配置了 `operators` 时卡片按钮同样强制校验管理员身份；`resolveOwnerDmTarget` 严禁向 `directMessages: "everyone"` 且无归属的外部最近 DM 泄露告警或死信正文；`card-renderer.ts` 补齐远端图片流式字节上限（防 OOM）、TCP `lookup` 钉死已校验公网 IP（防 DNS Rebinding TOCTOU）与全量 IPv6 保留段拦截；`BotConsoleServer` 升级 CSRF 防护拦截同主机跨端口 `same-site`、异源 `Origin` 与非 JSON 请求体。
4. **持久 Outbox、Owner 告警路由、交互令牌持久化、可靠调度与单一工具事实源（`server/outbox.ts`、`server/alerts.ts`、`server/callback-server.ts`、`server/scheduler.ts`、`server/tool-policy.ts`）**：
   - 新增 `UnifiedOutbox`（SQLite `outbound_queue` 表）：主动消息先落库再发送，按 `dedupeKey` 去重；`TRANSIENT` 走 Full-Jitter 指数退避重试（5s → 30s → 2m → 10m）；`AMBIGUOUS` 标为 `uncertain` 严禁自动重发防重复骚扰；`PERMANENT`/耗尽/过期入 `dead_letter` 并支持 Bot Console 重放、转发与丢弃。
   - 新增 `OwnerAlertRouter`（SQLite `alert_incidents` 表）：跨重启 15 分钟冷却去重（恢复后复发 `reopened` 自动重置冷却立即重推）、按规范化 `chatId` 排除故障通道防告警自循环、支持静默时段（`critical` 可穿透）、IM 健康通道与 Paseo 宿主通知并行投递，无健康通道时标 `pending_notify` 待恢复后自动冲刷并按 `deadLetterId` 与剩余死信数精准自动消警。
   - 新增 SQLite `interaction_tokens` 表，`CallbackServer` 将交互按钮组与 Studio 会话持久化落库，跨重载不丢失。
   - `Scheduler` 升级：新增 Cron 15 分钟 Misfire 合并补发（仅启动 `load()` 触发，`upsert()` 编辑不误触发；`slot_key` 唯一索引防重）、一次性 `once` 任务在完成或永久错误（`PERMANENT`）后自动停用防僵尸（瞬态失败仍保留重试并在 5 次后自动熔断）、启动收割崩溃残留 `running` 记录并回写失败状态告警、心跳（2m）与 `agent_prompt`（5m）硬超时、`agent_prompt` 改用隔离临时会话并自动归档防静态会话污染、代码事实 `sentCardSessions` 防发卡二次推送、执行失败直连 `OwnerAlertRouter` 通知 Owner。
   - `server/tool-policy.ts` + `server/memory.ts` 新增单一工具事实源 `resolveEffectiveToolCatalog()` 与 `resolveSessionToolAvailability()`，统一驱动运行时工具注入、Space `TOOLS.md` / `SOUL.md` 渲染与控制台锁定态展示；`Manager` 复用实例级 `Router` 避免绕过 `prepareInFlight` singleflight，并将 `idempotencyKey` 指纹剥离每日动态日志以防跨天误建孤儿 Agent；新增 `scripts/check-dead-security.mjs` 静态守卫并接入 `npm run check:all`。

**验证**：新增 `tests/e2e-contracts.test.ts`（9 项真实 HTTP + SQLite + Manager 端到端闭环）、`tests/contracts-tool-prompt.test.ts`（192 组合工具/提示词矩阵 + 5 渠道寻址幂等）、`tests/channels/card-renderer.test.ts` 与 `tests/outbox-alerts.test.ts`，并扩展全套渠道/调度/存储/控制台单测；`npm run check:all`（342 项测试、双侧类型检查、脱敏守卫、运行时边界、文档一致性与 5 模块 27 函数死安全静态守卫）及 `npm-shrinkwrap.json` 校验全绿，全通道在线稳态真机重载实测停机耗时 440ms（0 SIGTERM、WAL 归零）、全部机器人与内置控制台均 `healthy`。
