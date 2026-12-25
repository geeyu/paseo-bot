/**
 * Self-contained, zero-build, full-featured Bot Console web UI (`127.0.0.1:18794`).
 *
 * Bundled directly inside `paseo-bot` as inline constants with ZERO external CDN
 * or reverse-proxy dependencies so anyone installing `paseo-bot` gets a
 * complete local web operations console out of the box:
 *   1. Schedules & Run History (create/edit/toggle/delete/run + cron presets + once picker)
 *   2. Memory Vault (OpenViking/Orama overview, search, add, forget, consolidate, doc viewer)
 *   3. Capabilities & Space Files (`capabilities.json` -> `TOOLS.md`, HEARTBEAT/SOUL/MEMORY editor)
 *   4. Event-Driven Webhooks (create with one-time token copy, test, toggle, delete)
 *   5. Ops & Health (bot toggles, supervised health radar, live activity stream, config snapshots rollback)
 *
 * Relative `./api/...` paths + `html.kw-embed` iframe class keep full compatibility
 * with any reverse proxy or iframe host.
 */

export const CONSOLE_INDEX_HTML = `<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
    <meta name="color-scheme" content="light" />
    <meta name="theme-color" content="#f2f2f7" />
    <script>
      (function () {
        try {
          if (window.self !== window.top) document.documentElement.classList.add("kw-embed");
        } catch (e) {
          document.documentElement.classList.add("kw-embed");
        }
      })();
    </script>
    <title>Bot Console · Paseo</title>
    <link rel="stylesheet" href="./styles.css" />
  </head>
  <body>
    <div class="shell">
      <header class="topbar standalone-only">
        <div class="brand-wrap">
          <div class="brand-mark" aria-hidden="true">B</div>
          <div class="title-wrap">
            <h1>Bot Console</h1>
            <span class="sub" id="health-pill">连接中…</span>
          </div>
        </div>
        <div class="top-actions">
          <button type="button" class="alert-badge-btn hidden" id="btn-ops-alert-badge" title="查看未处理告警与投递死信">
            <span>告警/死信</span>
            <span class="badge" id="ops-alert-badge-count">0</span>
          </button>
          <select id="global-bot" class="select-sm" aria-label="筛选机器人"></select>
          <button type="button" class="btn btn-sec" id="btn-health">立即巡检</button>
          <button type="button" class="btn btn-sec" id="btn-refresh">刷新</button>
        </div>
      </header>

      <div class="nav-row">
        <div class="seg-bar" role="tablist" aria-label="控制台功能分区">
          <button type="button" class="seg-btn active" data-tab="schedules" role="tab" aria-selected="true">定时任务</button>
          <button type="button" class="seg-btn" data-tab="memory" role="tab" aria-selected="false">记忆库</button>
          <button type="button" class="seg-btn" data-tab="space" role="tab" aria-selected="false">能力与文件</button>
          <button type="button" class="seg-btn" data-tab="webhooks" role="tab" aria-selected="false">Webhook</button>
          <button type="button" class="seg-btn" data-tab="ops" role="tab" aria-selected="false">运维与健康<span class="badge hidden" id="nav-ops-badge">0</span></button>
        </div>
        <div class="embed-bot-pick embed-only">
          <select id="embed-bot" class="select-sm" aria-label="筛选机器人"></select>
        </div>
      </div>

      <div id="err-banner" class="banner error hidden" role="alert"></div>

      <!-- TAB 1: SCHEDULES & RUNS -->
      <section id="pane-schedules" class="pane">
        <div class="section-head">
          <div>
            <h2>定时任务与巡检</h2>
            <p class="muted">管理提醒、周期指令、心跳巡检与夜间记忆整理任务</p>
          </div>
          <button type="button" class="btn btn-pri" id="btn-new-schedule">+ 新建定时任务</button>
        </div>

        <form id="schedule-form" class="card form-card hidden">
          <div class="card-head">
            <h3 id="sched-form-title">新建定时任务</h3>
            <button type="button" class="btn btn-ghost" id="btn-cancel-schedule">取消</button>
          </div>
          <input type="hidden" id="sched-id" />
          <div class="grid-2">
            <label class="field">
              <span>所属机器人</span>
              <select id="sched-bot" required></select>
            </label>
            <label class="field">
              <span>任务名称</span>
              <input id="sched-name" type="text" placeholder="例如：每日数据日报 / 晚间复盘提醒" maxlength="120" required />
            </label>
            <label class="field">
              <span>任务类型</span>
              <select id="sched-kind">
                <option value="reminder_text">定时提醒（直接推送文案）</option>
                <option value="agent_prompt">定时指令（唤起 AI 生成后推送）</option>
                <option value="heartbeat">心跳巡检（无异常静默 HEARTBEAT_OK）</option>
                <option value="memory_consolidate">记忆整理（提炼长期记忆）</option>
              </select>
            </label>
            <label class="field">
              <span>触发方式</span>
              <select id="sched-trigger-type">
                <option value="cron">周期循环（Cron）</option>
                <option value="once">一次性时间点</option>
              </select>
            </label>
          </div>

          <div id="sched-cron-group" class="grid-2">
            <label class="field">
              <span>Cron 表达式（5 段）</span>
              <input id="sched-cron" type="text" value="0 9 * * *" placeholder="分 时 日 月 周，如 30 10 * * *" />
            </label>
            <label class="field">
              <span>时区</span>
              <select id="sched-tz">
                <option value="Asia/Shanghai">Asia/Shanghai (UTC+8)</option>
                <option value="Asia/Tokyo">Asia/Tokyo (UTC+9)</option>
                <option value="UTC">UTC</option>
                <option value="America/Los_Angeles">America/Los_Angeles</option>
                <option value="America/New_York">America/New_York</option>
                <option value="Europe/London">Europe/London</option>
              </select>
            </label>
            <div class="preset-bar span-2">
              <span class="muted">快捷周期：</span>
              <button type="button" class="chip" data-cron="0 9 * * *">每天 09:00</button>
              <button type="button" class="chip" data-cron="30 9 * * 1-5">工作日 09:30</button>
              <button type="button" class="chip" data-cron="30 10 * * *">每天 10:30</button>
              <button type="button" class="chip" data-cron="0 23 * * *">每晚 23:00</button>
              <button type="button" class="chip" data-cron="0 * * * *">每小时</button>
            </div>
          </div>

          <div id="sched-once-group" class="grid-2 hidden">
            <label class="field">
              <span>一次性执行时间（本地时间）</span>
              <input id="sched-run-at" type="datetime-local" />
            </label>
          </div>

          <div class="grid-2">
            <label class="field">
              <span>投递会话快速选择（可选）</span>
              <select id="sched-chat-pick">
                <option value="">自动（默认投递给主人或最近会话）</option>
              </select>
            </label>
            <label class="field">
              <span>目标会话 ID（可手填或留空）</span>
              <input id="sched-chat-id" type="text" placeholder="留空自动投递；群聊示例 group:xxx" />
            </label>
          </div>

          <label class="field">
            <span>提醒正文 / AI 执行指令</span>
            <textarea id="sched-payload" rows="4" placeholder="填写提醒内容，或让机器人在触发时执行的指令…"></textarea>
          </label>

          <div class="form-foot">
            <label class="check-label">
              <input id="sched-enabled" type="checkbox" checked />
              <span>创建/保存后立即启用</span>
            </label>
            <div class="btn-row">
              <button type="button" class="btn btn-sec" id="btn-cancel-schedule-2">取消</button>
              <button type="submit" class="btn btn-pri" id="btn-save-schedule">保存定时任务</button>
            </div>
          </div>
        </form>

        <div class="card" id="schedule-list"></div>

        <div class="section-head sub-head">
          <div>
            <h3>近期执行历史</h3>
            <p class="muted" id="runs-filter-label">显示最近 40 条自动、手动与补发记录</p>
          </div>
          <button type="button" class="btn btn-ghost hidden" id="btn-clear-run-filter">查看全部历史</button>
        </div>
        <div class="card" id="run-list"></div>
      </section>

      <!-- TAB 2: MEMORY VAULT -->
      <section id="pane-memory" class="pane hidden">
        <div class="section-head">
          <div>
            <h2>长期记忆库</h2>
            <p class="muted" id="mem-meta">选择机器人浏览私域记忆、语义检索与共享只读知识</p>
          </div>
          <button type="button" class="btn btn-sec" id="btn-consolidate">立即整理记忆</button>
        </div>

        <div class="grid-2 stack-md">
          <div class="card pad">
            <h3 class="card-sub-title">语义 / 全文检索</h3>
            <form id="mem-search-form" class="inline-form">
              <input id="mem-q" type="search" placeholder="输入关键词或自然语言查询…" />
              <select id="mem-scope" class="select-sm">
                <option value="all">全部范围</option>
                <option value="private">仅私域</option>
                <option value="shared">仅共享</option>
              </select>
              <button type="submit" class="btn btn-pri">检索</button>
            </form>
            <div id="mem-search-results" class="sub-list hidden"></div>
          </div>

          <div class="card pad">
            <h3 class="card-sub-title">记入一条精炼记忆</h3>
            <form id="mem-add-form" class="stack-sm">
              <div class="inline-form">
                <select id="mem-cat" class="select-sm">
                  <option value="fact">事实 (fact)</option>
                  <option value="preference">偏好 (preference)</option>
                  <option value="decision">决策 (decision)</option>
                  <option value="lesson">教训 (lesson)</option>
                  <option value="project">项目 (project)</option>
                  <option value="contact">联系人 (contact)</option>
                </select>
                <input id="mem-text" type="text" placeholder="写一条完整陈述句（严禁录入原始聊天流水账）" required />
                <button type="submit" class="btn btn-pri">记入</button>
              </div>
            </form>
          </div>
        </div>

        <div class="section-head sub-head">
          <h3 id="mem-private-title">私域长期记忆</h3>
        </div>
        <div class="card" id="memory-list"></div>

        <div id="mem-shared-wrap" class="hidden">
          <div class="section-head sub-head">
            <h3>全局只读共享知识层</h3>
            <span class="muted">点击任意条目预览文档内容</span>
          </div>
          <div class="card" id="shared-memory-list"></div>
        </div>
      </section>

      <!-- TAB 3: CAPABILITIES & SPACE FILES -->
      <section id="pane-space" class="pane hidden">
        <div class="section-head">
          <div>
            <h2>能力配置与 Space 文件</h2>
            <p class="muted" id="space-path-label">编辑机器人能力开关、工具指引（capabilities.json → TOOLS.md）与心跳/人设文件</p>
          </div>
          <div class="seg-mini">
            <button type="button" class="mini-btn active" data-sub="caps">能力与工具指引</button>
            <button type="button" class="mini-btn" data-sub="files">Space 核心文件</button>
          </div>
        </div>

        <!-- Sub-view A: Capabilities -->
        <div id="space-sub-caps" class="stack-md">
          <div class="card pad stack-md">
            <div class="card-head-plain">
              <h3>内置运行时能力开关</h3>
              <span class="muted">与机器人安全档位取交集生效</span>
            </div>
            <div class="switch-grid">
              <label class="switch-tile">
                <input type="checkbox" id="cap-memory" />
                <div>
                  <div class="row-title">长期记忆</div>
                  <div class="row-sub">im_memory_* 检索与沉淀</div>
                </div>
              </label>
              <label class="switch-tile">
                <input type="checkbox" id="cap-scheduler" />
                <div>
                  <div class="row-title">定时任务</div>
                  <div class="row-sub">im_schedule_* 自助管理提醒</div>
                </div>
              </label>
              <label class="switch-tile">
                <input type="checkbox" id="cap-a2a" />
                <div>
                  <div class="row-title">同伴协作 (A2A)</div>
                  <div class="row-sub">im_bots_list / im_bot_ask</div>
                </div>
              </label>
              <label class="switch-tile">
                <input type="checkbox" id="cap-knowledge" />
                <div>
                  <div class="row-title">静态知识库</div>
                  <div class="row-sub">im_knowledge_search / read</div>
                </div>
              </label>
            </div>

            <label class="field">
              <span>只读知识库命名空间（每行一个，如 viking://resources/knowledge/...）</span>
              <textarea id="cap-namespaces" rows="2" placeholder="可选，每行填写一个只读命名空间 URI"></textarea>
            </label>

            <div class="card-head-plain">
              <div>
                <h3>外部工具 / Skill / 数据源指引</h3>
                <p class="muted">自动渲染写入 TOOLS.md 供模型判断何时调用</p>
              </div>
              <button type="button" class="btn btn-sec" id="btn-add-guide">+ 添加指引</button>
            </div>
            <div id="cap-guides-list" class="stack-sm"></div>

            <label class="field">
              <span>附加决策与执行提示词（extraPrompt）</span>
              <textarea id="cap-extra-prompt" rows="4" placeholder="可选：写入额外的回答风格、汇报模板或执行准则…"></textarea>
            </label>

            <div class="form-foot">
              <button type="button" class="btn btn-ghost" id="btn-toggle-tools-preview">预览生成的 TOOLS.md</button>
              <button type="button" class="btn btn-pri" id="btn-save-caps">保存能力并生成 TOOLS.md</button>
            </div>
            <pre id="tools-md-preview" class="code-box hidden"></pre>
          </div>
        </div>

        <!-- Sub-view B: Space Files -->
        <div id="space-sub-files" class="stack-md hidden">
          <div class="card pad stack-sm">
            <div class="file-tabs" id="space-file-tabs">
              <button type="button" class="chip active" data-file="HEARTBEAT.md">HEARTBEAT.md</button>
              <button type="button" class="chip" data-file="SOUL.md">SOUL.md</button>
              <button type="button" class="chip" data-file="IDENTITY.md">IDENTITY.md</button>
              <button type="button" class="chip" data-file="MEMORY.md">MEMORY.md</button>
              <button type="button" class="chip" data-file="TOOLS.md">TOOLS.md</button>
            </div>
            <textarea id="space-file-editor" class="mono-editor" rows="14" placeholder="文件内容…"></textarea>
            <div class="form-foot">
              <span class="muted" id="space-file-status">已同步</span>
              <button type="button" class="btn btn-pri" id="btn-save-space-file">保存文件</button>
            </div>
          </div>

          <div class="section-head sub-head">
            <h3>近期每日日志（memory/*.md）</h3>
          </div>
          <div class="card" id="daily-log-list"></div>
        </div>
      </section>

      <!-- TAB 4: WEBHOOKS -->
      <section id="pane-webhooks" class="pane hidden">
        <div class="section-head">
          <div>
            <h2>事件驱动告警 Webhook</h2>
            <p class="muted" id="wh-base-note">接收 Grafana / SLS / GitHub 或通用 JSON 告警并自动唤起机器人排查</p>
          </div>
          <button type="button" class="btn btn-pri" id="btn-new-webhook">+ 新建 Webhook</button>
        </div>

        <div id="wh-token-banner" class="banner info hidden"></div>

        <form id="webhook-form" class="card form-card hidden">
          <div class="card-head">
            <h3>新建告警 Webhook</h3>
            <button type="button" class="btn btn-ghost" id="btn-cancel-webhook">取消</button>
          </div>
          <div class="grid-2">
            <label class="field">
              <span>名称</span>
              <input id="wh-name" type="text" placeholder="例如：核心接口 5xx 告警" required />
            </label>
            <label class="field">
              <span>处理机器人</span>
              <select id="wh-bot" required></select>
            </label>
            <label class="field">
              <span>告警源格式</span>
              <select id="wh-source">
                <option value="generic">通用 JSON (generic)</option>
                <option value="grafana">Grafana Alerting</option>
                <option value="sls">阿里云 SLS 告警</option>
                <option value="github">GitHub Webhook</option>
              </select>
            </label>
            <label class="field">
              <span>推送目标会话 ID</span>
              <input id="wh-chat-id" type="text" placeholder="例如 group:xxx 或 user:xxx" required />
            </label>
            <label class="field">
              <span>同指纹冷却时间（秒）</span>
              <input id="wh-cooldown" type="number" min="0" max="86400" value="120" />
            </label>
          </div>
          <label class="field">
            <span>排查指令模板（可选）</span>
            <textarea id="wh-prompt" rows="3" placeholder="留空使用默认告警排查模板…"></textarea>
          </label>
          <div class="form-foot">
            <span class="muted">创建后仅展示一次 Bearer Token，请妥善保存</span>
            <button type="submit" class="btn btn-pri" id="btn-save-webhook">创建 Webhook</button>
          </div>
        </form>

        <div class="card" id="webhook-list"></div>
      </section>

      <!-- TAB 5: OPS & HEALTH -->
      <section id="pane-ops" class="pane hidden">
        <div class="section-head">
          <div>
            <h2>机器人状态与插件守护雷达</h2>
            <p class="muted">查看各机器人运行状态、内置守护组件、活动流与配置快照</p>
          </div>
          <button type="button" class="btn btn-sec" id="btn-ops-health">重新巡检</button>
        </div>

        <div id="ops-alerts-section" class="stack-sm" style="margin-bottom:18px;">
          <div class="section-head" style="margin-bottom:0;">
            <div>
              <h3>主人告警与投递死信</h3>
              <p class="muted" id="ops-alert-summary">当前无未处理告警或投递死信</p>
            </div>
          </div>
          <div class="card" id="alert-list"></div>
          <div class="card" id="dead-letter-list"></div>
        </div>

        <div class="card" id="bot-list"></div>

        <div class="section-head sub-head">
          <h3>组件健康与内置守护</h3>
        </div>
        <div class="card" id="health-list"></div>

        <div class="section-head sub-head">
          <h3>近期活动流</h3>
        </div>
        <div class="card" id="activity-list"></div>

        <div class="section-head sub-head">
          <h3>配置快照与回滚</h3>
          <span class="muted">每次保存配置自动归档，可一键回滚</span>
        </div>
        <div class="card" id="snapshot-list"></div>
      </section>
    </div>

    <!-- Read-only Document Viewer Modal -->
    <div id="doc-modal" class="modal-backdrop hidden" role="dialog" aria-modal="true" aria-labelledby="doc-modal-title">
      <div class="modal-card">
        <div class="card-head">
          <h3 id="doc-modal-title">文档预览</h3>
          <button type="button" class="btn btn-ghost" id="btn-close-doc">关闭</button>
        </div>
        <div class="muted doc-uri" id="doc-modal-uri"></div>
        <pre class="code-box doc-body" id="doc-modal-body"></pre>
      </div>
    </div>

    <div id="toast" class="toast" role="status" aria-live="polite"></div>
    <script type="module" src="./app.js"></script>
  </body>
</html>
`;

export const CONSOLE_STYLES_CSS = `/* Self-contained Porcelain Light design system (zero external CDN dependencies) */
:root {
  color-scheme: light;
  --bg: #f2f2f7;
  --surface: #ffffff;
  --subtle: rgba(118, 118, 128, 0.1);
  --subtle-2: #f8fafc;
  --border: rgba(15, 23, 42, 0.08);
  --border-ctrl: rgba(15, 23, 42, 0.15);
  --text: #111318;
  --text-2: #4b5563;
  --muted: #6e7684;
  --ink: #111318;
  --ink-fg: #ffffff;
  --accent: #2563eb;
  --accent-soft: rgba(37, 99, 235, 0.1);
  --ok: #15803d;
  --ok-soft: rgba(21, 128, 61, 0.1);
  --warn: #a16207;
  --warn-soft: rgba(161, 98, 7, 0.12);
  --danger: #dc2626;
  --danger-soft: rgba(220, 38, 38, 0.1);
}
* { box-sizing: border-box; -webkit-tap-highlight-color: transparent; }
html, body {
  margin: 0;
  padding: 0;
  min-height: 100%;
  background: var(--bg);
  color: var(--text);
  font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Noto Sans SC", system-ui, sans-serif;
  font-size: 14px;
  line-height: 1.5;
  overflow-x: clip;
  -webkit-font-smoothing: antialiased;
}
html.kw-embed .standalone-only { display: none !important; }
html:not(.kw-embed) .embed-only { display: none !important; }

.shell { max-width: 1040px; margin: 0 auto; padding: 18px 20px 64px; }
.topbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
  margin-bottom: 16px;
}
.brand-wrap { display: flex; align-items: center; gap: 10px; min-width: 0; }
.brand-mark {
  width: 34px;
  height: 34px;
  border-radius: 10px;
  background: var(--ink);
  color: var(--ink-fg);
  font-weight: 700;
  font-size: 15px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
}
.title-wrap { display: flex; align-items: baseline; gap: 10px; flex-wrap: wrap; min-width: 0; }
h1 { margin: 0; font-size: 20px; font-weight: 700; letter-spacing: -0.02em; }
h2 { margin: 0; font-size: 16px; font-weight: 650; letter-spacing: -0.01em; }
h3 { margin: 0; font-size: 14.5px; font-weight: 600; }
p { margin: 0; }
.sub, .muted { font-size: 12.5px; color: var(--muted); }
.top-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }

.nav-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
  margin-bottom: 16px;
}
.seg-bar {
  display: inline-flex;
  gap: 6px;
  padding: 4px;
  background: var(--subtle);
  border-radius: 9999px;
  max-width: 100%;
  overflow-x: auto;
}
.seg-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: 0;
  background: transparent;
  color: var(--text-2);
  font: inherit;
  font-size: 13px;
  font-weight: 500;
  line-height: 1;
  height: 32px;
  padding: 0 16px;
  border-radius: 9999px;
  white-space: nowrap;
  flex-shrink: 0;
  cursor: pointer;
}
.seg-btn.active {
  background: var(--surface);
  color: var(--text);
  font-weight: 600;
  box-shadow: 0 1px 4px rgba(15, 23, 42, 0.08);
}

.seg-mini {
  display: inline-flex;
  gap: 4px;
  padding: 3px;
  background: var(--subtle);
  border-radius: 10px;
}
.mini-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: 0;
  background: transparent;
  color: var(--text-2);
  font: inherit;
  font-size: 12.5px;
  font-weight: 500;
  line-height: 1;
  height: 30px;
  padding: 0 16px;
  border-radius: 8px;
  white-space: nowrap;
  cursor: pointer;
}
.mini-btn.active {
  background: var(--surface);
  color: var(--text);
  font-weight: 600;
  box-shadow: 0 1px 3px rgba(15, 23, 42, 0.08);
}

.section-head {
  display: flex;
  align-items: flex-end;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
  margin-bottom: 10px;
}
.sub-head { margin-top: 20px; }

.card {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 16px;
  overflow: hidden;
}
.card.pad { padding: 16px; }
.form-card { padding: 16px; margin-bottom: 14px; display: flex; flex-direction: column; gap: 12px; }
.card-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding-bottom: 10px;
  border-bottom: 1px solid var(--border);
}
.card-head-plain {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}
.card-sub-title { margin-bottom: 10px; }

.grid-2 { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }
.span-2 { grid-column: 1 / -1; }
.stack-md { display: flex; flex-direction: column; gap: 14px; }
.stack-sm { display: flex; flex-direction: column; gap: 10px; }

.field { display: flex; flex-direction: column; gap: 5px; min-width: 0; }
.field > span { font-size: 12.5px; font-weight: 500; color: var(--text-2); }
input[type="text"], input[type="search"], input[type="number"], input[type="datetime-local"], select, textarea {
  width: 100%;
  min-width: 0;
  padding: 8px 11px;
  border-radius: 10px;
  border: 1px solid var(--border-ctrl);
  background: var(--surface);
  color: var(--text);
  font: inherit;
  font-size: 14px;
}
textarea { resize: vertical; line-height: 1.55; }
.mono-editor {
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 13px;
  line-height: 1.6;
  background: var(--subtle-2);
}
.select-sm { width: auto; min-width: 132px; height: 32px; padding: 0 10px; font-size: 13px; border-radius: 8px; }

.btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  height: 32px;
  padding: 0 16px;
  border-radius: 8px;
  border: 1px solid transparent;
  font: inherit;
  font-size: 13px;
  font-weight: 500;
  line-height: 1;
  white-space: nowrap;
  flex-shrink: 0;
  cursor: pointer;
}
.btn:disabled { opacity: 0.5; cursor: not-allowed; }
.btn-pri { background: var(--accent); color: #ffffff; border-color: var(--accent); }
.btn-sec { background: var(--surface); color: var(--text); border-color: var(--border-ctrl); }
.btn-ghost { background: transparent; color: var(--text-2); }
.btn-danger { background: var(--danger-soft); color: var(--danger); border-color: rgba(220, 38, 38, 0.25); }
.btn-sm { height: 28px; padding: 0 10px; font-size: 12px; border-radius: 7px; }
.btn-row { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }

.chip {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  height: 28px;
  padding: 0 10px;
  border-radius: 9999px;
  border: 1px solid var(--border-ctrl);
  background: var(--surface);
  color: var(--text-2);
  font: inherit;
  font-size: 12px;
  line-height: 1;
  white-space: nowrap;
  cursor: pointer;
}
.chip.active { background: var(--ink); color: var(--ink-fg); border-color: var(--ink); }
.preset-bar, .file-tabs { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }

.inline-form { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.inline-form input { flex: 1; min-width: 160px; }
.form-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
  padding-top: 4px;
}
.check-label { display: inline-flex; align-items: center; gap: 7px; font-size: 13px; cursor: pointer; }

.row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 13px 16px;
  border-bottom: 1px solid var(--border);
}
.row:last-child { border-bottom: 0; }
.row-main { min-width: 0; flex: 1; }
.row-title-line { display: flex; align-items: center; gap: 7px; flex-wrap: wrap; }
.row-title { font-size: 14px; font-weight: 600; color: var(--text); overflow-wrap: anywhere; }
.row-sub { font-size: 12.5px; color: var(--muted); margin-top: 3px; overflow-wrap: anywhere; font-variant-numeric: tabular-nums; }
.row-actions { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; flex-shrink: 0; }

.pill {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  height: 21px;
  padding: 0 8px;
  border-radius: 9999px;
  font-size: 11.5px;
  font-weight: 600;
  line-height: 1;
  background: var(--subtle);
  color: var(--text-2);
  white-space: nowrap;
  flex-shrink: 0;
}
.pill.ok { background: var(--ok-soft); color: var(--ok); }
.pill.warn { background: var(--warn-soft); color: var(--warn); }
.pill.danger { background: var(--danger-soft); color: var(--danger); }
.pill.accent { background: var(--accent-soft); color: var(--accent); }

.badge {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 18px;
  height: 18px;
  padding: 0 5px;
  border-radius: 9999px;
  background: var(--danger);
  color: #ffffff;
  font-size: 11px;
  font-weight: 700;
  line-height: 1;
  margin-left: 6px;
  font-variant-numeric: tabular-nums;
}
.alert-badge-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 32px;
  padding: 0 10px;
  border-radius: 9999px;
  border: 1px solid rgba(220, 38, 38, 0.25);
  background: var(--danger-soft);
  color: var(--danger);
  font: inherit;
  font-size: 12.5px;
  font-weight: 600;
  line-height: 1;
  white-space: nowrap;
  flex-shrink: 0;
  cursor: pointer;
}
.alert-badge-btn .badge { margin-left: 0; }
.card-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 10px 16px;
  background: var(--subtle-2);
  border-bottom: 1px solid var(--border);
  font-size: 12.5px;
  font-weight: 600;
  color: var(--text-2);
}

.switch-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; }
.switch-tile {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  padding: 12px;
  border-radius: 12px;
  border: 1px solid var(--border);
  background: var(--subtle-2);
  cursor: pointer;
}
.switch-tile input { margin-top: 3px; width: 16px; height: 16px; flex-shrink: 0; }

.guide-card {
  border: 1px solid var(--border);
  border-radius: 12px;
  padding: 12px;
  background: var(--subtle-2);
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.sub-list { margin-top: 12px; border-top: 1px solid var(--border); padding-top: 8px; }
.sub-hit { padding: 8px 0; border-bottom: 1px solid var(--border); }
.sub-hit:last-child { border-bottom: 0; }

.code-box {
  margin: 0;
  padding: 12px;
  border-radius: 10px;
  background: var(--subtle-2);
  border: 1px solid var(--border);
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 12.5px;
  line-height: 1.55;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  max-height: 360px;
  overflow-y: auto;
}

.banner { padding: 12px 14px; border-radius: 12px; margin-bottom: 14px; font-size: 13px; overflow-wrap: anywhere; }
.banner.error { background: var(--danger-soft); color: var(--danger); }
.banner.info { background: var(--accent-soft); color: #1e40af; border: 1px solid rgba(37, 99, 235, 0.2); }
.empty { padding: 26px 16px; text-align: center; color: var(--muted); font-size: 13px; }
.hidden { display: none !important; }

.modal-backdrop {
  position: fixed;
  inset: 0;
  background: rgba(15, 23, 42, 0.45);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 16px;
  z-index: 60;
}
.modal-card {
  width: 100%;
  max-width: 720px;
  max-height: 86vh;
  background: var(--surface);
  border-radius: 16px;
  padding: 16px;
  display: flex;
  flex-direction: column;
  gap: 10px;
  box-shadow: 0 18px 48px rgba(15, 23, 42, 0.22);
}
.doc-uri { font-family: ui-monospace, monospace; word-break: break-all; }
.doc-body { max-height: 62vh; }

.toast {
  position: fixed;
  left: 50%;
  bottom: 20px;
  transform: translateX(-50%);
  background: var(--ink);
  color: var(--ink-fg);
  padding: 9px 16px;
  border-radius: 9999px;
  font-size: 13px;
  display: none;
  z-index: 70;
  box-shadow: 0 8px 24px rgba(15, 23, 42, 0.22);
}
.toast.show { display: block; }

@media (max-width: 720px) {
  .shell { padding: 12px 12px 56px; }
  .grid-2, .switch-grid { grid-template-columns: 1fr; }
  .row { flex-direction: column; align-items: stretch; }
  .row-actions { justify-content: flex-end; }
  input[type="text"], input[type="search"], input[type="number"], input[type="datetime-local"], select, .select-sm, textarea {
    font-size: 16px;
    max-width: 100%;
  }
}
`;

export const CONSOLE_APP_JS = `/* Self-contained Bot Console client (embedded inside paseo-bot, zero external dependencies). */
const $ = (id) => document.getElementById(id);
const esc = (s) =>
  String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");

const KIND_LABELS = {
  reminder_text: "提醒",
  agent_prompt: "AI 指令",
  heartbeat: "心跳",
  memory_consolidate: "记忆整理",
};
const VALID_TABS = new Set(["schedules", "memory", "space", "webhooks", "ops"]);

const urlParams = new URLSearchParams(window.location.search);
const state = {
  tab: VALID_TABS.has(urlParams.get("tab") || "") ? urlParams.get("tab") : "schedules",
  filterBotId: urlParams.get("bot") || "",
  bots: [],
  schedules: [],
  runs: [],
  runFilterScheduleId: "",
  webhooks: [],
  webhookBaseUrl: null,
  health: null,
  activity: [],
  alerts: [],
  deadLetters: [],
  snapshots: [],
  memoryOverview: null,
  spaceSnapshot: null,
  capabilities: null,
  toolsMarkdown: "",
  spaceSub: "caps",
  activeSpaceFile: "HEARTBEAT.md",
  spaceFileDirty: false,
  confirmKey: "",
};

let toastTimer = null;
let reloadTimer = null;

async function api(path, opts = {}) {
  const res = await fetch(\`./api/\${path.replace(/^\\/+/, "")}\`, {
    headers: { "content-type": "application/json", ...(opts.headers || {}) },
    ...opts,
  });
  const data = await res.json().catch(() => ({ ok: false, error: \`HTTP \${res.status}\` }));
  if (!res.ok || data.ok === false) throw new Error(data.error || \`HTTP \${res.status}\`);
  return data;
}

function showToast(msg) {
  const el = $("toast");
  el.textContent = msg;
  el.classList.add("show");
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove("show"), 2600);
}

function fmtTime(iso) {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toLocaleString("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

function statusPillClass(status) {
  if (status === "connected" || status === "healthy" || status === "ok") return "ok";
  if (status === "disabled" || status === "connecting" || status === "degraded" || status === "skipped" || status === "info") {
    return "warn";
  }
  return "danger";
}

function statusLabel(status) {
  const map = {
    connected: "在线",
    connecting: "连接中",
    disabled: "已暂停",
    disconnected: "未连接",
    healthy: "健康",
    degraded: "降级",
    down: "异常",
    ok: "成功",
    error: "失败",
    skipped: "已跳过",
    info: "信息",
  };
  return map[status] || status || "未知";
}

function activeSingleBotId() {
  if (state.filterBotId && state.bots.some((b) => b.id === state.filterBotId)) return state.filterBotId;
  return state.bots[0]?.id || "";
}

function syncUrlState() {
  try {
    const next = new URL(window.location.href);
    next.searchParams.set("tab", state.tab);
    if (state.filterBotId) next.searchParams.set("bot", state.filterBotId);
    else next.searchParams.delete("bot");
    window.history.replaceState(null, "", next.toString());
  } catch {
    // ignore history errors in sandboxed iframes
  }
}

function switchTab(tab) {
  if (!VALID_TABS.has(tab)) return;
  state.tab = tab;
  syncUrlState();
  document.querySelectorAll(".seg-btn").forEach((btn) => {
    const active = btn.dataset.tab === tab;
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-selected", active ? "true" : "false");
  });
  document.querySelectorAll(".pane").forEach((pane) => {
    pane.classList.toggle("hidden", pane.id !== \`pane-\${tab}\`);
  });
  if (tab === "memory") void loadMemoryTab();
  if (tab === "space") void loadSpaceTab();
  if (tab === "ops") void loadSnapshots();
}

function populateBotSelects() {
  const optsAll = [
    \`<option value="">全部机器人（\${state.bots.length}）</option>\`,
    ...state.bots.map((b) => \`<option value="\${esc(b.id)}">\${esc(b.name)}（\${esc(b.channel)}）</option>\`),
  ].join("");
  const optsSingle = state.bots.length
    ? state.bots.map((b) => \`<option value="\${esc(b.id)}">\${esc(b.name)}（\${esc(b.channel)}）</option>\`).join("")
    : \`<option value="">暂无机器人</option>\`;

  for (const id of ["global-bot", "embed-bot"]) {
    const el = $(id);
    if (!el) continue;
    el.innerHTML = optsAll;
    el.value = state.bots.some((b) => b.id === state.filterBotId) ? state.filterBotId : "";
  }
  const prevSchedBot = $("sched-bot").value;
  $("sched-bot").innerHTML = optsSingle;
  if (prevSchedBot && state.bots.some((b) => b.id === prevSchedBot)) $("sched-bot").value = prevSchedBot;
  else if (activeSingleBotId()) $("sched-bot").value = activeSingleBotId();

  const prevWhBot = $("wh-bot").value;
  $("wh-bot").innerHTML = optsSingle;
  if (prevWhBot && state.bots.some((b) => b.id === prevWhBot)) $("wh-bot").value = prevWhBot;
  else if (activeSingleBotId()) $("wh-bot").value = activeSingleBotId();

  refreshScheduleChatPicker();
}

function normalizeConversationChatId(channel, rawKey) {
  const raw = String(rawKey || "").trim();
  const internalSynthetic = /^(?:playground|schedule|heartbeat|webhook|a2a|consolidate):/i;
  if (!raw || internalSynthetic.test(raw)) return "";
  const ch = String(channel || "").trim().toLowerCase();
  const bare = new Set(["user", "user:", "group", "group:", "c2c", "c2c:", "dm", "dm:", "guild", "guild:", "channel", "channel:"]);
  const firstSeg = (s) => {
    const seg = String(s || "").split(":")[0].trim();
    return seg && !bare.has(seg) ? seg : "";
  };

  if (ch === "yach") {
    if (raw.startsWith("group:group:")) {
      const id = firstSeg(raw.slice("group:group:".length));
      return id ? \`group:\${id}\` : "";
    }
    if (raw.startsWith("group:")) {
      const id = firstSeg(raw.slice("group:".length));
      return id ? \`group:\${id}\` : "";
    }
    if (raw.startsWith("dm:user:")) {
      const id = firstSeg(raw.slice("dm:user:".length));
      return id ? \`user:\${id}\` : "";
    }
    if (raw.startsWith("user:")) {
      const id = firstSeg(raw.slice("user:".length));
      return id ? \`user:\${id}\` : "";
    }
    if (raw.startsWith("dm:")) {
      const id = firstSeg(raw.slice("dm:".length));
      return id ? \`user:\${id}\` : "";
    }
    return bare.has(raw) ? "" : raw;
  }

  if (ch === "qq") {
    if (raw.startsWith("group:guild:")) {
      const id = firstSeg(raw.slice("group:guild:".length));
      return id ? \`guild:\${id}\` : "";
    }
    if (raw.startsWith("group:channel:")) {
      const id = firstSeg(raw.slice("group:channel:".length));
      return id ? \`channel:\${id}\` : "";
    }
    if (raw.startsWith("guild:")) {
      const id = firstSeg(raw.slice("guild:".length));
      return id ? \`guild:\${id}\` : "";
    }
    if (raw.startsWith("channel:")) {
      const id = firstSeg(raw.slice("channel:".length));
      return id ? \`channel:\${id}\` : "";
    }
    if (raw.startsWith("group:group:")) {
      const id = firstSeg(raw.slice("group:group:".length));
      return id ? \`group:\${id}\` : "";
    }
    if (raw.startsWith("group:")) {
      const id = firstSeg(raw.slice("group:".length));
      return id ? \`group:\${id}\` : "";
    }
    if (raw.startsWith("dm:c2c:")) {
      const id = firstSeg(raw.slice("dm:c2c:".length));
      return id ? \`c2c:\${id}\` : "";
    }
    if (raw.startsWith("c2c:")) {
      const id = firstSeg(raw.slice("c2c:".length));
      return id ? \`c2c:\${id}\` : "";
    }
    if (raw.startsWith("dm:")) {
      return firstSeg(raw.slice("dm:".length));
    }
    return bare.has(raw) ? "" : raw;
  }

  if (ch === "feishu") {
    let v = raw;
    while (v.startsWith("group:") || v.startsWith("dm:")) {
      v = v.startsWith("group:") ? v.slice("group:".length).trim() : v.slice("dm:".length).trim();
    }
    const omtIdx = v.indexOf(":omt_");
    if (omtIdx >= 0) v = v.slice(0, omtIdx);
    v = v.split(":")[0].trim();
    return v && !internalSynthetic.test(v) && !bare.has(v) ? v : "";
  }

  if (ch === "weixin") {
    let v = raw;
    while (v.startsWith("dm:") || v.startsWith("group:")) {
      v = v.startsWith("dm:") ? v.slice("dm:".length).trim() : v.slice("group:".length).trim();
    }
    return v && !internalSynthetic.test(v) && !bare.has(v) ? v : "";
  }

  const m = /^(?:dm|group):(.*)$/.exec(raw);
  const v = (m ? m[1] : raw).trim();
  return v && !internalSynthetic.test(v) && !bare.has(v) ? v : "";
}

function refreshScheduleChatPicker() {
  const bot = state.bots.find((b) => b.id === $("sched-bot").value);
  const items = [];
  if (bot) {
    for (const g of bot.groups || []) {
      const gid = normalizeConversationChatId(bot.channel, g.id) || g.id;
      if (gid && !items.some((i) => i.value === gid)) {
        items.push({ value: gid, label: \`群聊 · \${g.title || gid}\` });
      }
    }
    for (const c of bot.conversations || []) {
      const cid = normalizeConversationChatId(bot.channel, c.key || "");
      if (cid && !items.some((i) => i.value === cid)) {
        items.push({ value: cid, label: \`会话 · \${c.title || cid}\` });
      }
    }
  }
  $("sched-chat-pick").innerHTML = [
    \`<option value="">自动（主人或最近会话）</option>\`,
    ...items.map((it) => \`<option value="\${esc(it.value)}">\${esc(it.label)}</option>\`),
  ].join("");
}

// ── TAB 1: SCHEDULES ────────────────────────────────────────────────────────

function renderSchedules() {
  const botMap = new Map(state.bots.map((b) => [b.id, b.name]));
  const rows = state.filterBotId
    ? state.schedules.filter((s) => s.connectionId === state.filterBotId)
    : state.schedules;

  $("schedule-list").innerHTML = rows.length
    ? rows
        .map((s) => {
          const trig = s.trigger.type === "cron" ? \`Cron: \${s.trigger.expr} (\${s.trigger.timezone || "Asia/Shanghai"})\` : \`单次: \${fmtTime(s.trigger.runAt)}\`;
          const delKey = \`del-sched:\${s.id}\`;
          return \`
            <div class="row">
              <div class="row-main">
                <div class="row-title-line">
                  <span class="row-title">\${esc(s.name)}</span>
                  <span class="pill accent">\${esc(KIND_LABELS[s.kind] || s.kind)}</span>
                  <span class="pill \${s.enabled ? "ok" : "warn"}">\${s.enabled ? "已启用" : "已暂停"}</span>
                  \${s.lastStatus ? \`<span class="pill \${statusPillClass(s.lastStatus)}">上次\${esc(statusLabel(s.lastStatus))}</span>\` : ""}
                </div>
                <div class="row-sub">
                  \${esc(botMap.get(s.connectionId) || "未知机器人")} · \${esc(trig)}
                  \${s.nextRunAt ? \` · 下次 \${esc(fmtTime(s.nextRunAt))}\` : ""}
                  \${s.chatId ? \` · 目标 \${esc(s.chatId)}\` : ""}
                </div>
                \${s.lastError ? \`<div class="row-sub" style="color:var(--danger);">错误：\${esc(s.lastError)}</div>\` : ""}
              </div>
              <div class="row-actions">
                <button type="button" class="btn btn-sec btn-sm" data-sched-run="\${esc(s.id)}">立即执行</button>
                <button type="button" class="btn btn-sec btn-sm" data-sched-toggle="\${esc(s.id)}">\${s.enabled ? "暂停" : "启用"}</button>
                <button type="button" class="btn btn-sec btn-sm" data-sched-edit="\${esc(s.id)}">编辑</button>
                <button type="button" class="btn btn-ghost btn-sm" data-sched-runs="\${esc(s.id)}">记录</button>
                \${
                  state.confirmKey === delKey
                    ? \`<button type="button" class="btn btn-danger btn-sm" data-sched-del-confirm="\${esc(s.id)}">确认删除</button>
                       <button type="button" class="btn btn-ghost btn-sm" data-cancel-confirm="1">取消</button>\`
                    : \`<button type="button" class="btn btn-ghost btn-sm" data-ask-confirm="\${esc(delKey)}">删除</button>\`
                }
              </div>
            </div>\`;
        })
        .join("")
    : \`<div class="empty">暂无定时任务，点击右上角「新建定时任务」开始创建</div>\`;
}

function renderRuns() {
  const botMap = new Map(state.bots.map((b) => [b.id, b.name]));
  let rows = state.runs;
  if (state.runFilterScheduleId) {
    rows = rows.filter((r) => r.scheduleId === state.runFilterScheduleId);
    const sched = state.schedules.find((s) => s.id === state.runFilterScheduleId);
    $("runs-filter-label").textContent = \`仅看任务「\${sched?.name || state.runFilterScheduleId}」的执行记录\`;
    $("btn-clear-run-filter").classList.remove("hidden");
  } else if (state.filterBotId) {
    rows = rows.filter((r) => r.botId === state.filterBotId);
    $("runs-filter-label").textContent = "已按当前机器人筛选近期执行记录";
    $("btn-clear-run-filter").classList.add("hidden");
  } else {
    $("runs-filter-label").textContent = "显示最近 40 条自动、手动与补发记录";
    $("btn-clear-run-filter").classList.add("hidden");
  }

  const srcMap = { auto: "定时", manual: "手动", catchup: "补发" };
  $("run-list").innerHTML = rows.length
    ? rows
        .map(
          (r) => \`
        <div class="row">
          <div class="row-main">
            <div class="row-title-line">
              <span class="row-title">\${esc(r.scheduleName)}</span>
              <span class="pill \${statusPillClass(r.status)}">\${esc(statusLabel(r.status))}</span>
              <span class="pill">\${esc(srcMap[r.triggerSource] || r.triggerSource)}</span>
              \${r.delivered ? \`<span class="pill ok">已送达</span>\` : ""}
            </div>
            <div class="row-sub">
              \${esc(botMap.get(r.botId) || "")} · \${esc(fmtTime(r.startedAt))} · \${r.durationMs}ms
              \${r.detail ? \` · \${esc(r.detail.slice(0, 180))}\` : ""}
            </div>
            \${r.outputPreview && r.outputPreview.trim() !== (r.detail || "").trim() ? \`<div class="row-sub">\${esc(r.outputPreview.slice(0, 160))}</div>\` : ""}
          </div>
        </div>\`,
        )
        .join("")
    : \`<div class="empty">暂无执行历史</div>\`;
}

function openScheduleForm(existing = null) {
  $("schedule-form").classList.remove("hidden");
  $("sched-form-title").textContent = existing ? \`编辑定时任务 · \${existing.name}\` : "新建定时任务";
  $("sched-id").value = existing?.id || "";
  $("sched-bot").value = existing?.connectionId || activeSingleBotId();
  refreshScheduleChatPicker();
  $("sched-name").value = existing?.name || "";
  $("sched-kind").value = existing?.kind || "reminder_text";
  const isOnce = existing?.trigger?.type === "once";
  $("sched-trigger-type").value = isOnce ? "once" : "cron";
  $("sched-cron-group").classList.toggle("hidden", isOnce);
  $("sched-once-group").classList.toggle("hidden", !isOnce);
  $("sched-cron").value = !isOnce && existing?.trigger?.expr ? existing.trigger.expr : "0 9 * * *";
  $("sched-tz").value = (!isOnce && existing?.trigger?.timezone) || "Asia/Shanghai";
  if (isOnce && existing?.trigger?.runAt) {
    const d = new Date(existing.trigger.runAt);
    const localIso = new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
    $("sched-run-at").value = localIso;
  } else {
    const def = new Date(Date.now() + 30 * 60000);
    $("sched-run-at").value = new Date(def.getTime() - def.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
  }
  $("sched-chat-id").value = existing?.chatId || "";
  $("sched-chat-pick").value = existing?.chatId || "";
  $("sched-payload").value = existing?.payload || "";
  $("sched-enabled").checked = existing ? Boolean(existing.enabled) : true;
  $("sched-name").focus();
}

// ── TAB 2: MEMORY VAULT ─────────────────────────────────────────────────────

async function loadMemoryTab() {
  const botId = activeSingleBotId();
  if (!botId) {
    $("memory-list").innerHTML = \`<div class="empty">请先在 Paseo 插件中创建机器人</div>\`;
    return;
  }
  const bot = state.bots.find((b) => b.id === botId);
  try {
    const res = await api(\`bots/\${encodeURIComponent(botId)}/memory\`);
    state.memoryOverview = res;
    const engineText = res.engine === "openviking" ? \`OpenViking (\${res.connected ? "已连通" : "降级"})\` : "本地 Markdown + Orama";
    $("mem-meta").textContent = \`当前机器人：\${bot?.name || ""} · 引擎：\${engineText} · 命名空间：\${res.namespace || "—"}\`;
    const entries = res.privateEntries || [];
    $("mem-private-title").textContent = \`私域长期记忆（\${entries.length} 条）\`;
    $("memory-list").innerHTML = entries.length
      ? entries
          .map((e) => {
            const delKey = \`del-mem:\${e.id}\`;
            return \`
            <div class="row">
              <div class="row-main">
                <div class="row-title">\${esc(e.text)}</div>
                <div class="row-sub">
                  <span class="pill accent">\${esc(e.category)}</span>
                  <span class="pill">\${esc(e.source || "local")}</span>
                  \${esc(e.date)} · ID: \${esc(e.id)}
                </div>
              </div>
              <div class="row-actions">
                \${
                  state.confirmKey === delKey
                    ? \`<button type="button" class="btn btn-danger btn-sm" data-mem-del-confirm="\${esc(e.id)}">确认删除</button>
                       <button type="button" class="btn btn-ghost btn-sm" data-cancel-confirm="1">取消</button>\`
                    : \`<button type="button" class="btn btn-ghost btn-sm" data-ask-confirm="\${esc(delKey)}">删除</button>\`
                }
              </div>
            </div>\`;
          })
          .join("")
      : \`<div class="empty">暂无私域长期记忆</div>\`;

    const shared = res.sharedNodes || [];
    $("mem-shared-wrap").classList.toggle("hidden", shared.length === 0);
    $("shared-memory-list").innerHTML = shared
      .map(
        (n) => \`
        <div class="row">
          <div class="row-main">
            <div class="row-title-line">
              <span class="row-title">\${esc(n.label || n.name)}</span>
              <span class="pill">\${esc(n.group)}</span>
              <span class="pill">只读</span>
            </div>
            <div class="row-sub">\${esc(n.uri)}</div>
          </div>
          <div class="row-actions">
            <button type="button" class="btn btn-sec btn-sm" data-mem-doc="\${esc(n.uri)}">查看全文</button>
          </div>
        </div>\`,
      )
      .join("");
  } catch (err) {
    $("memory-list").innerHTML = \`<div class="empty">\${esc(err.message)}</div>\`;
  }
}

// ── TAB 3: CAPABILITIES & SPACE FILES ───────────────────────────────────────

function renderToolGuidesEditor() {
  const guides = state.capabilities?.toolGuides || [];
  const box = $("cap-guides-list");
  if (!guides.length) {
    box.innerHTML = \`<div class="empty" style="padding:14px;">暂无自定义工具指引，点击上方「添加指引」可向模型说明 CLI、Skill 或业务数据源用法</div>\`;
    return;
  }
  box.innerHTML = guides
    .map(
      (g, idx) => \`
      <div class="guide-card" data-guide-idx="\${idx}">
        <div class="grid-2">
          <label class="field">
            <span>指引名称</span>
            <input type="text" data-gf="name" value="\${esc(g.name || "")}" placeholder="例如：业务日志查询" />
          </label>
          <label class="field">
            <span>分类</span>
            <select data-gf="category">
              <option value="data" \${g.category === "data" ? "selected" : ""}>数据与日志 (data)</option>
              <option value="doc" \${g.category === "doc" ? "selected" : ""}>文档与知识 (doc)</option>
              <option value="ops" \${g.category === "ops" ? "selected" : ""}>运维与发布 (ops)</option>
              <option value="workflow" \${g.category === "workflow" ? "selected" : ""}>工作流协作 (workflow)</option>
              <option value="custom" \${!g.category || g.category === "custom" ? "selected" : ""}>自定义 (custom)</option>
            </select>
          </label>
        </div>
        <label class="field">
          <span>何时使用</span>
          <input type="text" data-gf="whenToUse" value="\${esc(g.whenToUse || "")}" placeholder="说明什么场景下触发使用…" />
        </label>
        <label class="field">
          <span>调用与获取方式</span>
          <textarea rows="3" data-gf="instructions" placeholder="填写命令、接口、脚本或口径说明…">\${esc(g.instructions || "")}</textarea>
        </label>
        <label class="field">
          <span>安全红线（可选）</span>
          <input type="text" data-gf="guardrails" value="\${esc(g.guardrails || "")}" placeholder="例如：禁止写库、禁止输出原文令牌" />
        </label>
        <div class="form-foot">
          <label class="check-label">
            <input type="checkbox" data-gf="enabled" \${g.enabled !== false ? "checked" : ""} />
            <span>启用此指引</span>
          </label>
          <button type="button" class="btn btn-ghost btn-sm" data-guide-remove="\${idx}">移除</button>
        </div>
      </div>\`,
    )
    .join("");
}

function collectCapabilitiesFromForm() {
  const guides = [];
  document.querySelectorAll("#cap-guides-list .guide-card").forEach((card, idx) => {
    const existing = state.capabilities?.toolGuides?.[idx];
    const read = (field) => card.querySelector(\`[data-gf="\${field}"]\`);
    const name = read("name")?.value?.trim() || "";
    if (!name) return;
    guides.push({
      id: existing?.id || \`tg_\${Date.now().toString(36)}_\${idx}\`,
      name,
      category: read("category")?.value || "custom",
      enabled: Boolean(read("enabled")?.checked),
      whenToUse: read("whenToUse")?.value?.trim() || "",
      instructions: read("instructions")?.value?.trim() || "",
      guardrails: read("guardrails")?.value?.trim() || "",
    });
  });
  const namespaces = $("cap-namespaces")
    .value.split(/\\r?\\n/)
    .map((s) => s.trim())
    .filter(Boolean);
  return {
    version: 1,
    builtin: {
      memory: $("cap-memory").checked,
      scheduler: $("cap-scheduler").checked,
      a2a: $("cap-a2a").checked,
      knowledge: $("cap-knowledge").checked,
    },
    knowledgeNamespaces: namespaces,
    toolGuides: guides,
    extraPrompt: $("cap-extra-prompt").value,
  };
}

function loadActiveSpaceFileIntoEditor() {
  const files = state.spaceSnapshot?.files || {};
  const map = {
    "HEARTBEAT.md": files.heartbeat ?? "",
    "SOUL.md": files.soul ?? "",
    "IDENTITY.md": files.identity ?? "",
    "MEMORY.md": files.memory ?? "",
    "TOOLS.md": files.tools ?? state.toolsMarkdown ?? "",
  };
  $("space-file-editor").value = map[state.activeSpaceFile] ?? "";
  state.spaceFileDirty = false;
  $("space-file-status").textContent = \`当前编辑：\${state.activeSpaceFile}（已同步）\`;
  document.querySelectorAll("#space-file-tabs .chip").forEach((c) => {
    c.classList.toggle("active", c.dataset.file === state.activeSpaceFile);
  });
}

async function loadSpaceTab(force = false) {
  const botId = activeSingleBotId();
  if (!botId) return;
  const bot = state.bots.find((b) => b.id === botId);
  try {
    const [capRes, spaceRes] = await Promise.all([
      api(\`bots/\${encodeURIComponent(botId)}/capabilities\`),
      api(\`bots/\${encodeURIComponent(botId)}/space\`),
    ]);
    state.capabilities = capRes.capabilities;
    state.toolsMarkdown = capRes.toolsMarkdown || "";
    state.spaceSnapshot = spaceRes;
    $("space-path-label").textContent = \`当前机器人：\${bot?.name || ""} · Space：\${spaceRes.spacePath || "未绑定本地目录"}\`;

    const c = capRes.capabilities;
    const locks = capRes.toolPolicyLocks?.lockedBuiltin || {};
    const bindCapCheckbox = (id, key, defaultSub) => {
      const input = $(id);
      const lockReason = locks[key];
      const tile = input.closest(".switch-tile");
      const subEl = tile?.querySelector(".row-sub");
      if (lockReason) {
        input.checked = false;
        input.disabled = true;
        if (tile) tile.title = lockReason;
        if (subEl) subEl.textContent = lockReason;
      } else {
        input.disabled = false;
        input.checked = Boolean(c?.builtin?.[key]);
        if (tile) tile.title = "";
        if (subEl) subEl.textContent = defaultSub;
      }
    };
    bindCapCheckbox("cap-memory", "memory", "im_memory_* 检索与沉淀");
    bindCapCheckbox("cap-scheduler", "scheduler", "im_schedule_* 自助管理提醒");
    bindCapCheckbox("cap-a2a", "a2a", "im_bots_list / im_bot_ask");
    bindCapCheckbox("cap-knowledge", "knowledge", "im_knowledge_search / read");
    $("cap-namespaces").disabled = Boolean(locks.knowledge);
    $("cap-namespaces").value = (c?.knowledgeNamespaces || []).join("\\n");
    $("cap-extra-prompt").value = c?.extraPrompt || "";
    $("tools-md-preview").textContent = state.toolsMarkdown;
    renderToolGuidesEditor();

    if (force || !state.spaceFileDirty) {
      loadActiveSpaceFileIntoEditor();
    }

    const logs = spaceRes.dailyLogs || [];
    $("daily-log-list").innerHTML = logs.length
      ? logs
          .map(
            (d) => \`
          <div class="row">
            <div class="row-main">
              <div class="row-title">\${esc(d.date)} · \${esc(d.filename)}</div>
              <div class="row-sub">\${esc(d.preview || "（空）")}</div>
            </div>
            <span class="pill">\${Math.max(1, Math.round((d.size || 0) / 1024))} KB</span>
          </div>\`,
          )
          .join("")
      : \`<div class="empty">暂无每日日志</div>\`;
  } catch (err) {
    showToast(err.message);
  }
}

// ── TAB 4: WEBHOOKS ─────────────────────────────────────────────────────────

function renderWebhooks() {
  const botMap = new Map(state.bots.map((b) => [b.id, b.name]));
  $("wh-base-note").textContent = state.webhookBaseUrl
    ? \`当前公网回调基址：\${state.webhookBaseUrl}/webhook/<id>\`
    : "提示：尚未配置公网回调基址（callback.json），仍可创建并在本机演练测试";

  const rows = state.filterBotId
    ? state.webhooks.filter((w) => w.connectionId === state.filterBotId)
    : state.webhooks;

  $("webhook-list").innerHTML = rows.length
    ? rows
        .map((w) => {
          const url = state.webhookBaseUrl ? \`\${state.webhookBaseUrl}/webhook/\${w.id}\` : \`/webhook/\${w.id}\`;
          const delKey = \`del-wh:\${w.id}\`;
          return \`
          <div class="row">
            <div class="row-main">
              <div class="row-title-line">
                <span class="row-title">\${esc(w.name)}</span>
                <span class="pill accent">\${esc(w.source)}</span>
                <span class="pill \${w.enabled ? "ok" : "warn"}">\${w.enabled ? "启用" : "停用"}</span>
              </div>
              <div class="row-sub">
                \${esc(botMap.get(w.connectionId) || "")} → \${esc(w.chatId)} · 冷却 \${w.cooldownSec}s
                \${w.lastTriggeredAt ? \` · 上次 \${esc(fmtTime(w.lastTriggeredAt))} (\${esc(w.lastStatus || "")})\` : ""}
              </div>
              <div class="row-sub" style="font-family:ui-monospace,monospace;">\${esc(url)}</div>
            </div>
            <div class="row-actions">
              <button type="button" class="btn btn-sec btn-sm" data-wh-test="\${esc(w.id)}">演练测试</button>
              \${
                state.confirmKey === delKey
                  ? \`<button type="button" class="btn btn-danger btn-sm" data-wh-del-confirm="\${esc(w.id)}">确认删除</button>
                     <button type="button" class="btn btn-ghost btn-sm" data-cancel-confirm="1">取消</button>\`
                  : \`<button type="button" class="btn btn-ghost btn-sm" data-ask-confirm="\${esc(delKey)}">删除</button>\`
              }
            </div>
          </div>\`;
        })
        .join("")
    : \`<div class="empty">暂无告警 Webhook</div>\`;
}

// ── TAB 5: OPS & HEALTH ─────────────────────────────────────────────────────

function updateAlertBadges() {
  const openCount = (state.alerts || []).length;
  const deadCount = (state.deadLetters || []).length;
  const total = openCount + deadCount;
  const topBtn = $("btn-ops-alert-badge");
  const topCnt = $("ops-alert-badge-count");
  const navCnt = $("nav-ops-badge");
  if (topBtn && topCnt) {
    topBtn.classList.toggle("hidden", total === 0);
    topCnt.textContent = String(total);
  }
  if (navCnt) {
    navCnt.classList.toggle("hidden", total === 0);
    navCnt.textContent = String(total);
  }
}

function renderAlertsAndDeadLetters() {
  const botMap = new Map(state.bots.map((b) => [b.id, b.name]));
  const alerts = state.filterBotId
    ? state.alerts.filter((a) => !a.botId || a.botId === state.filterBotId)
    : state.alerts;
  const deadLetters = state.filterBotId
    ? state.deadLetters.filter((d) => d.botId === state.filterBotId)
    : state.deadLetters;

  const summary = $("ops-alert-summary");
  if (summary) {
    summary.textContent =
      alerts.length || deadLetters.length
        ? \`待处理告警 \${alerts.length} 条 · 投递异常/死信 \${deadLetters.length} 条\`
        : "当前无未处理告警或投递死信";
  }

  const sevPill = (sev) => (sev === "critical" ? "danger" : sev === "warning" ? "warn" : "accent");
  const sevLabel = (sev) => (sev === "critical" ? "严重" : sev === "warning" ? "告警" : "提醒");

  $("alert-list").innerHTML =
    \`<div class="card-bar"><span>未处理主人告警（\${alerts.length}）</span><span class="muted">状态：open</span></div>\` +
    (alerts.length
      ? alerts
          .map(
            (a) => \`
          <div class="row">
            <div class="row-main">
              <div class="row-title-line">
                <span class="row-title">\${esc(a.title || a.dedupeKey || a.id)}</span>
                <span class="pill \${sevPill(a.severity)}">\${esc(sevLabel(a.severity))}</span>
                <span class="pill">累计 \${Number(a.occurrences || 1)} 次</span>
                \${a.category ? \`<span class="pill">\${esc(a.category)}</span>\` : ""}
              </div>
              <div class="row-sub">
                \${a.botId ? \`\${esc(botMap.get(a.botId) || a.botId)} · \` : ""}\${esc(fmtTime(a.updatedAt || a.createdAt))}
                \${a.chatId ? \` · 会话 \${esc(a.chatId)}\` : ""}
              </div>
              \${a.detail ? \`<div class="row-sub" style="color:var(--danger);">错因：\${esc(a.detail)}</div>\` : ""}
              \${a.playbookHint ? \`<div class="row-sub">建议：\${esc(a.playbookHint)}</div>\` : ""}
            </div>
            <div class="row-actions">
              <button type="button" class="btn btn-sec btn-sm" data-alert-ack="\${esc(a.id)}">确认已阅</button>
            </div>
          </div>\`,
          )
          .join("")
      : \`<div class="empty">暂无未处理告警</div>\`);

  $("dead-letter-list").innerHTML =
    \`<div class="card-bar"><span>投递死信与结果不确定队列（\${deadLetters.length}）</span><span class="muted">支持原路重发、转发给主人或丢弃</span></div>\` +
    (deadLetters.length
      ? deadLetters
          .map((d) => {
            const isUncertain = d.status === "uncertain";
            const preview = String(d.preview || d.payload?.text || "").replace(/\\s+/g, " ").trim();
            const discKey = \`disc-outbox:\${d.id}\`;
            return \`
            <div class="row">
              <div class="row-main">
                <div class="row-title-line">
                  <span class="row-title">\${esc(d.sourceName || d.source || d.id)}</span>
                  <span class="pill \${isUncertain ? "warn" : "danger"}">\${isUncertain ? "结果不确定" : "死信"}</span>
                  \${d.channel ? \`<span class="pill">\${esc(d.channel)}</span>\` : ""}
                </div>
                <div class="row-sub">
                  \${esc(botMap.get(d.botId) || d.botId || "")} → \${esc(d.chatId || "—")}
                  · 尝试 \${Number(d.attempts || 0)}/\${Number(d.maxAttempts || 0)}
                  · \${esc(fmtTime(d.updatedAt || d.createdAt))}
                </div>
                \${d.lastError ? \`<div class="row-sub" style="color:var(--danger);">错因：\${esc(d.lastError)}\${d.errorCode ? \`（\${esc(d.errorCode)}）\` : ""}</div>\` : ""}
                \${preview ? \`<div class="row-sub">预览：\${esc(preview.slice(0, 180))}</div>\` : ""}
              </div>
              <div class="row-actions">
                <button type="button" class="btn btn-pri btn-sm" data-outbox-replay="\${esc(d.id)}">原路重发</button>
                <button type="button" class="btn btn-sec btn-sm" data-outbox-forward="\${esc(d.id)}">转发给我</button>
                \${
                  state.confirmKey === discKey
                    ? \`<button type="button" class="btn btn-danger btn-sm" data-outbox-discard-confirm="\${esc(d.id)}">确认丢弃</button>
                       <button type="button" class="btn btn-ghost btn-sm" data-cancel-confirm="1">取消</button>\`
                    : \`<button type="button" class="btn btn-ghost btn-sm" data-ask-confirm="\${esc(discKey)}">丢弃</button>\`
                }
              </div>
            </div>\`;
          })
          .join("")
      : \`<div class="empty">暂无投递死信</div>\`);
}

function renderOps() {
  updateAlertBadges();
  renderAlertsAndDeadLetters();
  const bots = state.filterBotId ? state.bots.filter((b) => b.id === state.filterBotId) : state.bots;
  $("bot-list").innerHTML = bots.length
    ? bots
        .map(
          (b) => \`
        <div class="row">
          <div class="row-main">
            <div class="row-title-line">
              <span class="row-title">\${esc(b.name)}</span>
              <span class="pill">\${esc(b.channel)}</span>
              <span class="pill \${statusPillClass(b.status)}">\${esc(statusLabel(b.status))}</span>
            </div>
            <div class="row-sub">
              定时 \${b.scheduleCount} · 记忆 \${b.memoryCount} · 群聊 \${(b.groups || []).length}
              \${b.spacePath ? \` · \${esc(b.spacePath)}\` : ""}
            </div>
            \${b.error ? \`<div class="row-sub" style="color:var(--danger);">异常：\${esc(b.error)}</div>\` : ""}
          </div>
          <div class="row-actions">
            <button type="button" class="btn btn-sec btn-sm" data-bot-toggle="\${esc(b.id)}" data-bot-enabled="\${b.enabled ? "1" : "0"}" data-bot-rev="\${b.revision}">
              \${b.enabled ? "暂停" : "启用"}
            </button>
          </div>
        </div>\`,
        )
        .join("")
    : \`<div class="empty">暂无机器人</div>\`;

  const components = state.health?.components || [];
  $("health-list").innerHTML = components.length
    ? components
        .map(
          (c) => \`
        <div class="row">
          <div class="row-main">
            <div class="row-title">\${esc(c.name)}</div>
            <div class="row-sub">\${esc(c.detail)} · 巡检于 \${esc(fmtTime(c.lastCheckedAt))}</div>
          </div>
          <span class="pill \${statusPillClass(c.status)}">\${esc(statusLabel(c.status))}</span>
        </div>\`,
        )
        .join("")
    : \`<div class="empty">暂无巡检数据</div>\`;

  const botMap = new Map(state.bots.map((b) => [b.id, b.name]));
  const acts = state.filterBotId ? state.activity.filter((a) => a.botId === state.filterBotId) : state.activity;
  $("activity-list").innerHTML = acts.length
    ? acts
        .slice(0, 30)
        .map(
          (a) => \`
        <div class="row">
          <div class="row-main">
            <div class="row-title-line">
              <span class="row-title">\${esc(a.title)}</span>
              <span class="pill \${statusPillClass(a.status)}">\${esc(a.kind)}</span>
            </div>
            <div class="row-sub">
              \${esc(botMap.get(a.botId) || "")} · \${esc(fmtTime(a.createdAt))}
              \${a.durationMs ? \` · \${a.durationMs}ms\` : ""}
              \${a.summary ? \` · \${esc(a.summary.slice(0, 140))}\` : ""}
            </div>
          </div>
        </div>\`,
        )
        .join("")
    : \`<div class="empty">暂无近期活动记录</div>\`;
}

async function loadSnapshots() {
  try {
    const res = await api("snapshots?limit=20");
    state.snapshots = res.snapshots || [];
    $("snapshot-list").innerHTML = state.snapshots.length
      ? state.snapshots
          .map((s) => {
            const rbKey = \`rb-snap:\${s.id}\`;
            return \`
            <div class="row">
              <div class="row-main">
                <div class="row-title">\${esc(s.reason || s.id)}</div>
                <div class="row-sub">\${esc(fmtTime(s.createdAt))} · 共 \${s.botCount} 个机器人（\${esc((s.botNames || []).join("、"))}）</div>
              </div>
              <div class="row-actions">
                \${
                  state.confirmKey === rbKey
                    ? \`<button type="button" class="btn btn-danger btn-sm" data-snap-rb-confirm="\${esc(s.id)}">确认回滚</button>
                       <button type="button" class="btn btn-ghost btn-sm" data-cancel-confirm="1">取消</button>\`
                    : \`<button type="button" class="btn btn-sec btn-sm" data-ask-confirm="\${esc(rbKey)}">回滚</button>\`
                }
              </div>
            </div>\`;
          })
          .join("")
      : \`<div class="empty">暂无配置快照</div>\`;
  } catch (err) {
    $("snapshot-list").innerHTML = \`<div class="empty">\${esc(err.message)}</div>\`;
  }
}

// ── BOOTSTRAP & LIVE SSE ────────────────────────────────────────────────────

async function loadAll(quiet = false) {
  $("err-banner").classList.add("hidden");
  try {
    const data = await api("bootstrap");
    state.bots = data.bots || [];
    state.schedules = data.schedules || [];
    state.runs = data.runs || [];
    state.webhooks = data.webhooks || [];
    state.webhookBaseUrl = data.webhookBaseUrl || null;
    state.health = data.health || null;
    state.activity = data.activity || [];
    state.alerts = Array.isArray(data.alerts) ? data.alerts.filter((a) => !a.state || a.state === "open") : [];
    const deadItems = Array.isArray(data.deadLetters) ? [...data.deadLetters] : [];
    try {
      const uncRes = await api("outbox?status=uncertain&limit=30");
      const seenIds = new Set(deadItems.map((it) => it.id));
      for (const it of uncRes.items || []) {
        if (it && it.id && !seenIds.has(it.id)) {
          seenIds.add(it.id);
          deadItems.push(it);
        }
      }
    } catch {
      // ignore if uncertain outbox query unavailable
    }
    state.deadLetters = deadItems;

    const overall = state.health?.overall === "healthy" ? "全部健康" : statusLabel(state.health?.overall || "healthy");
    $("health-pill").textContent = \`\${overall} · 插件内置守护\`;
    updateAlertBadges();
    populateBotSelects();
    renderSchedules();
    renderRuns();
    renderWebhooks();
    renderOps();
    if (state.tab === "memory") await loadMemoryTab();
    if (state.tab === "space" && !quiet) await loadSpaceTab(false);
    if (state.tab === "ops") await loadSnapshots();
  } catch (err) {
    $("err-banner").textContent = err.message;
    $("err-banner").classList.remove("hidden");
  }
}

function connectEvents() {
  if (typeof EventSource === "undefined") return;
  try {
    const es = new EventSource("./api/events");
    es.onmessage = () => {
      if (reloadTimer) clearTimeout(reloadTimer);
      reloadTimer = setTimeout(() => void loadAll(true), 700);
    };
    es.onerror = () => {};
  } catch {
    // ignore SSE errors
  }
}

// ── EVENT BINDINGS ──────────────────────────────────────────────────────────

document.querySelectorAll(".seg-btn").forEach((btn) => {
  btn.addEventListener("click", () => switchTab(btn.dataset.tab));
});

function onBotFilterChange(val) {
  state.filterBotId = val;
  syncUrlState();
  populateBotSelects();
  renderSchedules();
  renderRuns();
  renderWebhooks();
  renderOps();
  if (state.tab === "memory") void loadMemoryTab();
  if (state.tab === "space") void loadSpaceTab(true);
}
$("global-bot").addEventListener("change", (e) => onBotFilterChange(e.target.value));
$("embed-bot").addEventListener("change", (e) => onBotFilterChange(e.target.value));

$("btn-refresh").addEventListener("click", () => void loadAll().then(() => showToast("已刷新")));

async function triggerHealthProbe(btn) {
  btn.disabled = true;
  try {
    const res = await api("health/refresh", { method: "POST" });
    state.health = res.health || state.health;
    const overall = state.health?.overall === "healthy" ? "全部健康" : statusLabel(state.health?.overall || "healthy");
    $("health-pill").textContent = \`\${overall} · 插件内置守护\`;
    renderOps();
    showToast("巡检完成");
  } catch (err) {
    showToast(err.message);
  } finally {
    btn.disabled = false;
  }
}
$("btn-health").addEventListener("click", (e) => void triggerHealthProbe(e.currentTarget));
$("btn-ops-health").addEventListener("click", (e) => void triggerHealthProbe(e.currentTarget));
$("btn-ops-alert-badge").addEventListener("click", () => {
  switchTab("ops");
  $("ops-alerts-section")?.scrollIntoView?.({ behavior: "smooth", block: "start" });
});

// Schedule form interactions
$("btn-new-schedule").addEventListener("click", () => openScheduleForm(null));
const closeSchedForm = () => $("schedule-form").classList.add("hidden");
$("btn-cancel-schedule").addEventListener("click", closeSchedForm);
$("btn-cancel-schedule-2").addEventListener("click", closeSchedForm);
$("sched-bot").addEventListener("change", refreshScheduleChatPicker);
$("sched-chat-pick").addEventListener("change", (e) => {
  $("sched-chat-id").value = e.target.value;
});
$("sched-trigger-type").addEventListener("change", (e) => {
  const isOnce = e.target.value === "once";
  $("sched-cron-group").classList.toggle("hidden", isOnce);
  $("sched-once-group").classList.toggle("hidden", !isOnce);
});
document.querySelectorAll("[data-cron]").forEach((btn) => {
  btn.addEventListener("click", () => {
    $("sched-cron").value = btn.dataset.cron;
  });
});

$("schedule-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const btn = $("btn-save-schedule");
  btn.disabled = true;
  try {
    const triggerType = $("sched-trigger-type").value;
    let trigger;
    if (triggerType === "once") {
      const raw = $("sched-run-at").value;
      if (!raw) throw new Error("请选择一次性执行时间");
      trigger = { type: "once", runAt: new Date(raw).toISOString() };
    } else {
      trigger = { type: "cron", expr: $("sched-cron").value.trim(), timezone: $("sched-tz").value };
    }
    const id = $("sched-id").value.trim();
    const chatId = $("sched-chat-id").value.trim();
    await api("schedules", {
      method: "POST",
      body: JSON.stringify({
        ...(id ? { id } : {}),
        connectionId: $("sched-bot").value,
        name: $("sched-name").value.trim(),
        kind: $("sched-kind").value,
        trigger,
        chatId: chatId || null,
        payload: $("sched-payload").value,
        enabled: $("sched-enabled").checked,
      }),
    });
    closeSchedForm();
    showToast(id ? "定时任务已更新" : "定时任务已创建");
    await loadAll();
  } catch (err) {
    showToast(err.message);
  } finally {
    btn.disabled = false;
  }
});

$("btn-clear-run-filter").addEventListener("click", () => {
  state.runFilterScheduleId = "";
  renderRuns();
});

// Memory interactions
$("mem-search-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const botId = activeSingleBotId();
  const q = $("mem-q").value.trim();
  const box = $("mem-search-results");
  if (!botId || !q) {
    box.classList.add("hidden");
    return;
  }
  try {
    const res = await api(\`bots/\${encodeURIComponent(botId)}/memory/search?q=\${encodeURIComponent(q)}&scope=\${encodeURIComponent($("mem-scope").value)}&limit=15\`);
    const hits = res.hits || [];
    box.classList.remove("hidden");
    box.innerHTML = hits.length
      ? hits
          .map(
            (h) => \`
          <div class="sub-hit">
            <div class="row-title-line">
              <span class="pill accent">\${esc(h.source)}</span>
              <span class="muted">\${esc(h.file)} · 相关度 \${Number(h.score || 0).toFixed(2)}</span>
            </div>
            <div class="row-sub" style="color:var(--text);">\${esc(h.snippet)}</div>
          </div>\`,
          )
          .join("")
      : \`<div class="empty" style="padding:12px;">未检索到匹配记忆</div>\`;
  } catch (err) {
    showToast(err.message);
  }
});

$("mem-add-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const botId = activeSingleBotId();
  const text = $("mem-text").value.trim();
  if (!botId || !text) return;
  try {
    await api(\`bots/\${encodeURIComponent(botId)}/memory\`, {
      method: "POST",
      body: JSON.stringify({ text, category: $("mem-cat").value }),
    });
    $("mem-text").value = "";
    showToast("已记入长期记忆");
    await loadMemoryTab();
  } catch (err) {
    showToast(err.message);
  }
});

$("btn-consolidate").addEventListener("click", async (e) => {
  const botId = activeSingleBotId();
  if (!botId) return;
  const btn = e.currentTarget;
  btn.disabled = true;
  try {
    const res = await api(\`bots/\${encodeURIComponent(botId)}/memory/consolidate\`, { method: "POST" });
    showToast(res.summary?.slice(0, 60) || "记忆整理完成");
    await loadMemoryTab();
  } catch (err) {
    showToast(err.message);
  } finally {
    btn.disabled = false;
  }
});

// Space & Capabilities interactions
document.querySelectorAll(".mini-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    state.spaceSub = btn.dataset.sub;
    document.querySelectorAll(".mini-btn").forEach((b) => b.classList.toggle("active", b.dataset.sub === state.spaceSub));
    $("space-sub-caps").classList.toggle("hidden", state.spaceSub !== "caps");
    $("space-sub-files").classList.toggle("hidden", state.spaceSub !== "files");
  });
});

$("btn-add-guide").addEventListener("click", () => {
  state.capabilities = collectCapabilitiesFromForm();
  state.capabilities.toolGuides.push({
    id: \`tg_\${Date.now().toString(36)}\`,
    name: "",
    category: "custom",
    enabled: true,
    whenToUse: "",
    instructions: "",
    guardrails: "",
  });
  renderToolGuidesEditor();
});

$("btn-toggle-tools-preview").addEventListener("click", () => {
  $("tools-md-preview").classList.toggle("hidden");
});

$("btn-save-caps").addEventListener("click", async (e) => {
  const botId = activeSingleBotId();
  if (!botId) return;
  const btn = e.currentTarget;
  btn.disabled = true;
  try {
    const payload = collectCapabilitiesFromForm();
    const res = await api(\`bots/\${encodeURIComponent(botId)}/capabilities\`, {
      method: "PUT",
      body: JSON.stringify({ capabilities: payload }),
    });
    state.capabilities = res.capabilities;
    state.toolsMarkdown = res.toolsMarkdown || "";
    $("tools-md-preview").textContent = state.toolsMarkdown;
    showToast("已保存能力配置并更新 TOOLS.md");
  } catch (err) {
    showToast(err.message);
  } finally {
    btn.disabled = false;
  }
});

$("space-file-tabs").addEventListener("click", (e) => {
  const chip = e.target.closest("[data-file]");
  if (!chip) return;
  state.activeSpaceFile = chip.dataset.file;
  loadActiveSpaceFileIntoEditor();
});

$("space-file-editor").addEventListener("input", () => {
  state.spaceFileDirty = true;
  $("space-file-status").textContent = \`当前编辑：\${state.activeSpaceFile}（有未保存更改）\`;
});

$("btn-save-space-file").addEventListener("click", async (e) => {
  const botId = activeSingleBotId();
  if (!botId) return;
  const btn = e.currentTarget;
  btn.disabled = true;
  try {
    await api(\`bots/\${encodeURIComponent(botId)}/space/file\`, {
      method: "PUT",
      body: JSON.stringify({ file: state.activeSpaceFile, content: $("space-file-editor").value }),
    });
    state.spaceFileDirty = false;
    $("space-file-status").textContent = \`当前编辑：\${state.activeSpaceFile}（已保存）\`;
    showToast(\`已保存 \${state.activeSpaceFile}\`);
    await loadSpaceTab(true);
  } catch (err) {
    showToast(err.message);
  } finally {
    btn.disabled = false;
  }
});

// Webhook interactions
$("btn-new-webhook").addEventListener("click", () => $("webhook-form").classList.remove("hidden"));
$("btn-cancel-webhook").addEventListener("click", () => $("webhook-form").classList.add("hidden"));
$("webhook-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const btn = $("btn-save-webhook");
  btn.disabled = true;
  try {
    const res = await api("webhooks", {
      method: "POST",
      body: JSON.stringify({
        name: $("wh-name").value.trim(),
        connectionId: $("wh-bot").value,
        source: $("wh-source").value,
        chatId: $("wh-chat-id").value.trim(),
        cooldownSec: Number($("wh-cooldown").value || 120),
        promptTemplate: $("wh-prompt").value,
      }),
    });
    $("webhook-form").classList.add("hidden");
    $("webhook-form").reset();
    if (res.rawToken) {
      const b = $("wh-token-banner");
      b.innerHTML = \`<div><strong>Webhook 已创建（令牌仅显示一次）</strong></div>
        <div style="margin-top:4px;font-family:ui-monospace,monospace;">URL: \${esc(res.url || \`/webhook/\${res.webhook?.id}\`)}</div>
        <div style="margin-top:2px;font-family:ui-monospace,monospace;">Authorization: Bearer \${esc(res.rawToken)}</div>\`;
      b.classList.remove("hidden");
    }
    showToast("Webhook 已创建");
    await loadAll();
  } catch (err) {
    showToast(err.message);
  } finally {
    btn.disabled = false;
  }
});

// Modal close
$("btn-close-doc").addEventListener("click", () => $("doc-modal").classList.add("hidden"));
$("doc-modal").addEventListener("click", (e) => {
  if (e.target === $("doc-modal")) $("doc-modal").classList.add("hidden");
});

// Global delegated click actions
document.addEventListener("click", async (e) => {
  const target = e.target.closest("button");
  if (!target) return;

  if (target.dataset.askConfirm) {
    state.confirmKey = target.dataset.askConfirm;
    renderSchedules();
    renderWebhooks();
    if (state.tab === "memory") void loadMemoryTab();
    if (state.tab === "ops") {
      renderOps();
      void loadSnapshots();
    }
    return;
  }
  if (target.dataset.cancelConfirm) {
    state.confirmKey = "";
    renderSchedules();
    renderWebhooks();
    if (state.tab === "memory") void loadMemoryTab();
    if (state.tab === "ops") {
      renderOps();
      void loadSnapshots();
    }
    return;
  }

  if (target.dataset.alertAck) {
    const id = target.dataset.alertAck;
    target.disabled = true;
    try {
      await api(\`alerts/\${encodeURIComponent(id)}/ack\`, { method: "POST" });
      showToast("已确认告警");
      await loadAll(true);
    } catch (err) {
      showToast(err.message);
    } finally {
      target.disabled = false;
    }
    return;
  }

  if (target.dataset.outboxReplay) {
    const id = target.dataset.outboxReplay;
    target.disabled = true;
    try {
      const res = await api(\`outbox/\${encodeURIComponent(id)}/replay\`, { method: "POST", body: "{}" });
      showToast(res.detail || "已原路重发");
      await loadAll(true);
    } catch (err) {
      showToast(err.message);
    } finally {
      target.disabled = false;
    }
    return;
  }

  if (target.dataset.outboxForward) {
    const id = target.dataset.outboxForward;
    target.disabled = true;
    try {
      const res = await api(\`outbox/\${encodeURIComponent(id)}/forward\`, { method: "POST" });
      showToast(res.detail || "已转发给主人");
      await loadAll(true);
    } catch (err) {
      showToast(err.message);
    } finally {
      target.disabled = false;
    }
    return;
  }

  if (target.dataset.outboxDiscardConfirm) {
    const id = target.dataset.outboxDiscardConfirm;
    state.confirmKey = "";
    target.disabled = true;
    try {
      await api(\`outbox/\${encodeURIComponent(id)}/discard\`, { method: "POST" });
      showToast("已丢弃死信记录");
      await loadAll(true);
    } catch (err) {
      showToast(err.message);
    } finally {
      target.disabled = false;
    }
    return;
  }

  if (target.dataset.guideRemove !== undefined) {
    const idx = Number(target.dataset.guideRemove);
    state.capabilities = collectCapabilitiesFromForm();
    state.capabilities.toolGuides.splice(idx, 1);
    renderToolGuidesEditor();
    return;
  }

  if (target.dataset.schedRun) {
    target.disabled = true;
    try {
      const res = await api(\`schedules/\${encodeURIComponent(target.dataset.schedRun)}/run\`, { method: "POST" });
      showToast(res.detail || "已触发执行");
      await loadAll();
    } catch (err) {
      showToast(err.message);
    } finally {
      target.disabled = false;
    }
    return;
  }

  if (target.dataset.schedToggle) {
    const item = state.schedules.find((s) => s.id === target.dataset.schedToggle);
    if (!item) return;
    target.disabled = true;
    try {
      await api("schedules", {
        method: "POST",
        body: JSON.stringify({
          id: item.id,
          connectionId: item.connectionId,
          chatId: item.chatId ?? null,
          name: item.name,
          kind: item.kind,
          trigger: item.trigger,
          payload: item.payload,
          enabled: !item.enabled,
        }),
      });
      showToast(item.enabled ? "已暂停任务" : "已启用任务");
      await loadAll();
    } catch (err) {
      showToast(err.message);
    } finally {
      target.disabled = false;
    }
    return;
  }

  if (target.dataset.schedEdit) {
    const item = state.schedules.find((s) => s.id === target.dataset.schedEdit);
    if (item) openScheduleForm(item);
    return;
  }

  if (target.dataset.schedRuns) {
    state.runFilterScheduleId = target.dataset.schedRuns;
    try {
      const res = await api(\`schedules/\${encodeURIComponent(state.runFilterScheduleId)}/runs?limit=30\`);
      state.runs = res.runs || [];
    } catch {}
    renderRuns();
    return;
  }

  if (target.dataset.schedDelConfirm) {
    const id = target.dataset.schedDelConfirm;
    state.confirmKey = "";
    try {
      await api(\`schedules/\${encodeURIComponent(id)}\`, { method: "DELETE" });
      showToast("已删除定时任务");
      await loadAll();
    } catch (err) {
      showToast(err.message);
    }
    return;
  }

  if (target.dataset.memDelConfirm) {
    const botId = activeSingleBotId();
    const entryId = target.dataset.memDelConfirm;
    state.confirmKey = "";
    try {
      await api(\`bots/\${encodeURIComponent(botId)}/memory/\${encodeURIComponent(entryId)}\`, { method: "DELETE" });
      showToast("已删除记忆");
      await loadMemoryTab();
    } catch (err) {
      showToast(err.message);
    }
    return;
  }

  if (target.dataset.memDoc) {
    const botId = activeSingleBotId();
    const uri = target.dataset.memDoc;
    try {
      const res = await api(\`bots/\${encodeURIComponent(botId)}/memory/doc?uri=\${encodeURIComponent(uri)}\`);
      $("doc-modal-title").textContent = res.title || "共享文档预览";
      $("doc-modal-uri").textContent = res.uri || uri;
      $("doc-modal-body").textContent = res.content || res.overview || "（空文档）";
      $("doc-modal").classList.remove("hidden");
    } catch (err) {
      showToast(err.message);
    }
    return;
  }

  if (target.dataset.whTest) {
    target.disabled = true;
    try {
      await api(\`webhooks/\${encodeURIComponent(target.dataset.whTest)}/test\`, { method: "POST", body: "{}" });
      showToast("已触发 Webhook 演练");
      await loadAll();
    } catch (err) {
      showToast(err.message);
    } finally {
      target.disabled = false;
    }
    return;
  }

  if (target.dataset.whDelConfirm) {
    const id = target.dataset.whDelConfirm;
    state.confirmKey = "";
    try {
      await api(\`webhooks/\${encodeURIComponent(id)}\`, { method: "DELETE" });
      showToast("已删除 Webhook");
      await loadAll();
    } catch (err) {
      showToast(err.message);
    }
    return;
  }

  if (target.dataset.botToggle) {
    const id = target.dataset.botToggle;
    const enabled = target.dataset.botEnabled !== "1";
    const revision = Number(target.dataset.botRev);
    target.disabled = true;
    try {
      await api(\`bots/\${encodeURIComponent(id)}/enabled\`, {
        method: "PATCH",
        body: JSON.stringify({ enabled, revision }),
      });
      showToast(enabled ? "机器人已启用" : "机器人已暂停");
      await loadAll();
    } catch (err) {
      showToast(err.message);
    } finally {
      target.disabled = false;
    }
    return;
  }

  if (target.dataset.snapRbConfirm) {
    const id = target.dataset.snapRbConfirm;
    state.confirmKey = "";
    try {
      const res = await api(\`snapshots/\${encodeURIComponent(id)}/rollback\`, { method: "POST" });
      showToast(\`已回滚配置（共 \${res.botCount} 个机器人）\`);
      await loadAll();
    } catch (err) {
      showToast(err.message);
    }
  }
});

switchTab(state.tab);
void loadAll();
connectEvents();
`;
