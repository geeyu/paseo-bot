/**
 * Self-contained Porcelain Light interactive Image Studio web page served from
 * `CallbackServer` (`GET /studio/<token>`).
 *
 * Designed specifically for Yach PC right-hand sidebar (`pc_slide=true`, ~400–480px)
 * and mobile webview: lets users paste (Ctrl+V), drag-and-drop, or pick 1–4 reference
 * images alongside prompt/aspect-ratio/count, invokes the isolated Gemini image subagent,
 * previews outputs + `.zip` download inline, and auto-pushes the result card to the group.
 */
import type { GenerateImageSubagentResult, ImageAspectRatio } from "./image-subagent.ts";

export interface StudioSessionSpec {
  botId: string;
  botName: string;
  chatId: string;
  initialPrompt?: string;
}

export interface StudioSessionRecord extends StudioSessionSpec {
  token: string;
  createdAt: number;
  expiresAt: number;
  runCount: number;
}

export interface StudioReferenceUpload {
  name: string;
  dataUri: string;
}

export interface StudioGeneratePayload {
  prompt: string;
  count: number;
  aspectRatio: ImageAspectRatio;
  bundleName?: string;
  visibleInPaseo?: boolean;
  references: StudioReferenceUpload[];
}

export interface StudioPublicImageItem {
  filename: string;
  relativePath: string;
  url: string | null;
  size: number;
}

export interface StudioJobSnapshot {
  jobId: string;
  token: string;
  botId: string;
  chatId: string;
  status: "running" | "done" | "error";
  phase?: "saving_refs" | "creating" | "generating" | "publishing" | "delivering" | "done" | "error";
  phaseMessage?: string;
  subagentId?: string;
  provider?: string;
  paseoUrl?: string;
  startedAt: number;
  finishedAt?: number;
  elapsedMs: number;
  cardDelivered?: boolean;
  messageId?: string | null;
  error?: string;
  result?: {
    provider: string;
    relativeOutputDir: string;
    galleryUrl?: string | null;
    images: StudioPublicImageItem[];
    archive: GenerateImageSubagentResult["archive"];
  };
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function safeJsonForScript(value: unknown): string {
  return JSON.stringify(value).replace(/</g, "\\u003c").replace(/>/g, "\\u003e").replace(/&/g, "\\u0026");
}

export function renderStudioExpiredHtml(): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>生图工作台链接已失效</title>
  <style>
    body { margin:0; font-family:-apple-system,BlinkMacSystemFont,"PingFang SC","Noto Sans SC",sans-serif; background:#f6f7f9; color:#1f2329; display:grid; place-items:center; min-height:100vh; padding:20px; box-sizing:border-box; }
    .card { max-width:380px; width:100%; background:#fff; border:1px solid #e5e7eb; border-radius:14px; padding:24px; text-align:center; box-shadow:0 4px 16px rgba(15,23,42,.05); }
    h1 { margin:0 0 8px; font-size:17px; }
    p { margin:0; font-size:13px; color:#64748b; line-height:1.6; }
  </style>
</head>
<body>
  <div class="card">
    <h1>生图工作台链接已过期或无效</h1>
    <p>请在知音楼群聊中重新发送 <code>/生图</code> 或 @机器人，获取新的 24 小时有效工作台卡片。</p>
  </div>
</body>
</html>`;
}

export function renderImageStudioHtml(session: StudioSessionRecord): string {
  const botName = escapeHtml(session.botName || "AI 助手");
  const isGroup = session.chatId.startsWith("group:");
  const targetBadge = isGroup ? "生成后自动同步封面卡片至当前群聊" : "生成后自动同步封面卡片至当前私聊";
  const bootstrapJson = safeJsonForScript({
    botName: session.botName || "AI 助手",
    initialPrompt: session.initialPrompt ?? "",
    maxRefs: 4,
  });

  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${botName} · Gemini 生图工作台</title>
  <style>
    :root {
      --bg: #f6f8fb;
      --surface: #ffffff;
      --border: #e2e8f0;
      --text: #0f172a;
      --muted: #64748b;
      --accent: #1677ff;
      --accent-soft: #eff6ff;
      --ok: #15803d;
      --ok-soft: #f0fdf4;
      --err: #dc2626;
      --err-soft: #fef2f2;
      --radius: 12px;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      background: var(--bg);
      color: var(--text);
      font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Noto Sans CJK SC", "Microsoft YaHei", sans-serif;
      font-size: 14px;
      line-height: 1.5;
      -webkit-font-smoothing: antialiased;
    }
    .wrap { max-width: 560px; margin: 0 auto; padding: 14px 14px 28px; }
    .header {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      padding: 14px 16px;
      margin-bottom: 12px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
    }
    .title { font-size: 16px; font-weight: 700; margin: 0; letter-spacing: -0.01em; }
    .sub { font-size: 12px; color: var(--muted); margin: 3px 0 0; }
    .badge {
      flex-shrink: 0;
      font-size: 11px;
      font-weight: 600;
      color: var(--accent);
      background: var(--accent-soft);
      padding: 4px 9px;
      border-radius: 999px;
    }
    .card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      padding: 14px 16px;
      margin-bottom: 12px;
    }
    .label {
      display: flex;
      align-items: center;
      justify-content: space-between;
      font-size: 13px;
      font-weight: 600;
      margin-bottom: 8px;
    }
    .hint { font-size: 11px; font-weight: 400; color: var(--muted); }
    .dropzone {
      border: 1.5px dashed #cbd5e1;
      border-radius: 10px;
      background: #fafcff;
      padding: 14px 12px;
      text-align: center;
      cursor: pointer;
      transition: border-color .15s, background .15s;
    }
    .dropzone.dragover { border-color: var(--accent); background: var(--accent-soft); }
    .dropzone-title { font-size: 13px; font-weight: 600; color: #1e293b; }
    .dropzone-sub { font-size: 12px; color: var(--muted); margin-top: 3px; }
    .ref-grid {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(92px, 1fr));
      gap: 8px;
      margin-top: 10px;
    }
    .ref-item {
      position: relative;
      border: 1px solid var(--border);
      border-radius: 8px;
      overflow: hidden;
      background: #f8fafc;
      aspect-ratio: 1 / 1;
    }
    .ref-item img { width: 100%; height: 100%; object-fit: cover; display: block; }
    .ref-rm {
      position: absolute;
      top: 4px;
      right: 4px;
      width: 20px;
      height: 20px;
      border-radius: 50%;
      border: none;
      background: rgba(15,23,42,.72);
      color: #fff;
      font-size: 13px;
      line-height: 20px;
      cursor: pointer;
      padding: 0;
    }
    textarea, input[type="text"] {
      width: 100%;
      border: 1px solid var(--border);
      border-radius: 9px;
      padding: 10px 12px;
      font: inherit;
      color: var(--text);
      background: #fff;
      outline: none;
      transition: border-color .15s, box-shadow .15s;
    }
    textarea { min-height: 92px; resize: vertical; }
    textarea:focus, input[type="text"]:focus {
      border-color: var(--accent);
      box-shadow: 0 0 0 3px rgba(22,119,255,.12);
    }
    .pills { display: flex; flex-wrap: wrap; gap: 6px; }
    .pill {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      white-space: nowrap;
      flex-shrink: 0;
      border: 1px solid var(--border);
      background: #fff;
      color: #334155;
      border-radius: 8px;
      padding: 6px 11px;
      font-size: 12px;
      line-height: 1.25;
      font-weight: 500;
      cursor: pointer;
      transition: all .12s;
    }
    .pill.active {
      border-color: var(--accent);
      background: var(--accent-soft);
      color: var(--accent);
      font-weight: 600;
    }
    .row2 { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
    @media (max-width: 420px) { .row2 { grid-template-columns: 1fr; } }
    .btn-primary {
      width: 100%;
      border: none;
      border-radius: 10px;
      background: var(--accent);
      color: #fff;
      font-size: 14px;
      font-weight: 600;
      padding: 11px 16px;
      cursor: pointer;
      transition: opacity .15s, transform .08s;
    }
    .btn-primary:hover:not(:disabled) { opacity: .92; }
    .btn-primary:active:not(:disabled) { transform: scale(.99); }
    .btn-primary:disabled { opacity: .55; cursor: not-allowed; }
    .status-box {
      display: none;
      border-radius: 10px;
      padding: 12px 14px;
      font-size: 13px;
      margin-bottom: 12px;
    }
    .status-box.running { display: block; background: var(--accent-soft); color: #1d4ed8; border: 1px solid #bfdbfe; }
    .status-box.done { display: block; background: var(--ok-soft); color: var(--ok); border: 1px solid #bbf7d0; }
    .status-box.error { display: block; background: var(--err-soft); color: var(--err); border: 1px solid #fecaca; }
    .status-main { font-weight: 500; }
    .status-meta {
      margin-top: 6px;
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 6px;
      font-size: 11px;
    }
    .agent-chip {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      padding: 2px 8px;
      border-radius: 999px;
      background: rgba(255, 255, 255, 0.78);
      border: 1px solid rgba(15, 23, 42, 0.12);
      color: #0f172a;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      white-space: nowrap;
    }
    .agent-link {
      display: inline-flex;
      align-items: center;
      padding: 2px 8px;
      border-radius: 999px;
      background: #fff;
      border: 1px solid rgba(22, 119, 255, 0.35);
      color: var(--accent);
      text-decoration: none;
      font-weight: 600;
      white-space: nowrap;
    }
    .agent-link:hover { background: #dbeafe; }
    .opt-check {
      margin-top: 10px;
      display: flex;
      align-items: center;
      gap: 7px;
      font-size: 12px;
      color: #334155;
      cursor: pointer;
      user-select: none;
    }
    .opt-check input { width: 15px; height: 15px; accent-color: var(--accent); margin: 0; cursor: pointer; }
    .results { display: none; }
    .results.show { display: block; }
    .res-grid { display: grid; grid-template-columns: 1fr; gap: 10px; margin-top: 10px; }
    .res-card {
      border: 1px solid var(--border);
      border-radius: 10px;
      overflow: hidden;
      background: #fff;
    }
    .res-card img { width: 100%; max-height: 280px; object-fit: contain; background: #f1f5f9; display: block; }
    .res-meta {
      padding: 8px 10px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      font-size: 12px;
      border-top: 1px solid var(--border);
    }
    .res-actions { display: flex; gap: 6px; flex-shrink: 0; }
    .btn-sm {
      border: 1px solid var(--border);
      background: #fff;
      color: var(--text);
      border-radius: 7px;
      padding: 4px 9px;
      font-size: 12px;
      text-decoration: none;
      cursor: pointer;
    }
    .btn-sm:hover { border-color: var(--accent); color: var(--accent); }
    .zip-bar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      background: #f8fafc;
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 10px 12px;
      margin-top: 10px;
    }
    .zip-btn {
      flex-shrink: 0;
      background: #0f172a;
      color: #fff;
      border-radius: 8px;
      padding: 7px 12px;
      font-size: 12px;
      font-weight: 600;
      text-decoration: none;
    }
    .foot { text-align: center; font-size: 11px; color: var(--muted); margin-top: 12px; }
  </style>
</head>
<body>
  <div class="wrap">
    <div class="header">
      <div>
        <h1 class="title">${botName} · 生图工作台</h1>
        <p class="sub">${targetBadge}</p>
      </div>
      <span class="badge">Gemini</span>
    </div>

    <div id="statusBox" class="status-box"></div>

    <form id="studioForm">
      <div class="card">
        <div class="label">
          <span>1. 参考图（可选，最多 4 张）</span>
          <span class="hint">支持 Ctrl+V 粘贴 / 拖拽 / 点击选择</span>
        </div>
        <div id="dropzone" class="dropzone" tabindex="0">
          <div class="dropzone-title">粘贴截图、拖拽或点击上传参考图</div>
          <div class="dropzone-sub">支持 PNG / JPG / WebP / GIF，单张 ≤ 10 MB</div>
          <input id="fileInput" type="file" accept="image/png,image/jpeg,image/webp,image/gif" multiple hidden />
        </div>
        <div id="refGrid" class="ref-grid"></div>
      </div>

      <div class="card">
        <div class="label">
          <span>2. 画面描述（Prompt）</span>
          <span class="hint">建议说明风格、主体、场景与配色</span>
        </div>
        <textarea id="promptInput" placeholder="例如：参考上传的卡通海狸角色和线条风格，生成 4 张不同学习场景（做题、看数据看板、打卡庆祝、查资料）的配图，简洁浅色背景，无乱码文字" required>${escapeHtml(session.initialPrompt ?? "")}</textarea>
      </div>

      <div class="card">
        <div class="row2">
          <div>
            <div class="label"><span>3. 画幅比例</span></div>
            <div id="ratioPills" class="pills">
              <button type="button" class="pill active" data-val="16:9">16:9</button>
              <button type="button" class="pill" data-val="2:1">2:1 封面</button>
              <button type="button" class="pill" data-val="1:1">1:1 图标</button>
              <button type="button" class="pill" data-val="9:16">9:16 竖版</button>
              <button type="button" class="pill" data-val="4:3">4:3</button>
              <button type="button" class="pill" data-val="3:4">3:4</button>
            </div>
          </div>
          <div>
            <div class="label"><span>4. 生成张数</span></div>
            <div id="countPills" class="pills">
              <button type="button" class="pill active" data-val="1">1 张</button>
              <button type="button" class="pill" data-val="2">2 张</button>
              <button type="button" class="pill" data-val="3">3 张</button>
              <button type="button" class="pill" data-val="4">4 张</button>
            </div>
          </div>
        </div>
        <div style="margin-top: 12px;">
          <div class="label"><span>5. 压缩包名称（可选）</span><span class="hint">自动规范归档与命名</span></div>
          <input id="bundleInput" type="text" maxlength="48" placeholder="例如：beaver-style-pack" />
          <label class="opt-check">
            <input id="visibleCheck" type="checkbox" checked />
            <span>在 Paseo 列表实时可见（点进子 Agent 可看执行过程）</span>
          </label>
        </div>
      </div>

      <button id="submitBtn" class="btn-primary" type="submit">✨ 开始生成并回发群聊</button>
    </form>

    <div id="resultsPanel" class="card results">
      <div class="label">
        <span>生成结果</span>
        <span id="resultSummary" class="hint"></span>
      </div>
      <div id="zipWrap"></div>
      <div id="resGrid" class="res-grid"></div>
    </div>

    <div class="foot">所有原图与 .zip 压缩包由插件内置媒体服务直接托管（7 天有效，不上传第三方 OSS）</div>
  </div>

  <script>
    const BOOT = ${bootstrapJson};
    const basePath = window.location.pathname.replace(/\\/+$/, "");
    const refs = [];
    let aspectRatio = "16:9";
    let count = 1;
    let countManuallyPicked = false;
    let pollTimer = null;

    const dropzone = document.getElementById("dropzone");
    const fileInput = document.getElementById("fileInput");
    const refGrid = document.getElementById("refGrid");
    const promptInput = document.getElementById("promptInput");
    const bundleInput = document.getElementById("bundleInput");
    const visibleCheck = document.getElementById("visibleCheck");
    const submitBtn = document.getElementById("submitBtn");
    const statusBox = document.getElementById("statusBox");
    const resultsPanel = document.getElementById("resultsPanel");
    const resultSummary = document.getElementById("resultSummary");
    const zipWrap = document.getElementById("zipWrap");
    const resGrid = document.getElementById("resGrid");

    function selectCount(n) {
      const clamped = Math.max(1, Math.min(4, Number(n) || 1));
      count = clamped;
      const el = document.getElementById("countPills");
      el.querySelectorAll(".pill").forEach((p) => {
        p.classList.toggle("active", Number(p.dataset.val) === clamped);
      });
    }

    function syncCountFromPrompt() {
      if (countManuallyPicked) return;
      const m = /(?:生成|画|来|做|出|再来|搞)\\s*([1-4一二两三四])\\s*张/.exec(promptInput.value || "");
      if (!m) return;
      const map = { "1": 1, "2": 2, "3": 3, "4": 4, "一": 1, "二": 2, "两": 2, "三": 3, "四": 4 };
      const parsed = map[m[1]];
      if (parsed) selectCount(parsed);
    }

    if (BOOT.initialPrompt) {
      promptInput.value = BOOT.initialPrompt;
      syncCountFromPrompt();
    }
    promptInput.addEventListener("input", syncCountFromPrompt);

    function setStatus(kind, msg, meta) {
      statusBox.className = "status-box " + kind;
      statusBox.innerHTML = "";
      const mainEl = document.createElement("div");
      mainEl.className = "status-main";
      mainEl.textContent = msg;
      statusBox.appendChild(mainEl);
      if (meta && (meta.subagentId || meta.provider)) {
        const metaRow = document.createElement("div");
        metaRow.className = "status-meta";
        if (meta.subagentId) {
          const shortId = String(meta.subagentId).slice(0, 7);
          const chip = document.createElement("span");
          chip.className = "agent-chip";
          chip.title = "Paseo 子 Agent ID: " + meta.subagentId;
          chip.textContent = "Paseo 子 Agent: " + shortId;
          metaRow.appendChild(chip);
        }
        if (meta.paseoUrl && /^paseo:\/\//i.test(String(meta.paseoUrl))) {
          const link = document.createElement("a");
          link.className = "agent-link";
          link.href = meta.paseoUrl;
          link.textContent = "在 Paseo 中查看";
          metaRow.appendChild(link);
        }
        if (meta.provider) {
          const prov = document.createElement("span");
          prov.className = "agent-chip";
          prov.textContent = meta.provider;
          metaRow.appendChild(prov);
        }
        statusBox.appendChild(metaRow);
      }
    }

    function bindPills(containerId, onSelect) {
      const el = document.getElementById(containerId);
      el.addEventListener("click", (e) => {
        const btn = e.target.closest(".pill");
        if (!btn) return;
        el.querySelectorAll(".pill").forEach((p) => p.classList.remove("active"));
        btn.classList.add("active");
        onSelect(btn.dataset.val);
      });
    }
    bindPills("ratioPills", (v) => { aspectRatio = v; });
    bindPills("countPills", (v) => { countManuallyPicked = true; count = Number(v) || 1; });

    function renderRefs() {
      refGrid.innerHTML = "";
      refs.forEach((item, idx) => {
        const div = document.createElement("div");
        div.className = "ref-item";
        const img = document.createElement("img");
        img.src = item.dataUri;
        img.alt = item.name;
        const rm = document.createElement("button");
        rm.type = "button";
        rm.className = "ref-rm";
        rm.textContent = "×";
        rm.addEventListener("click", () => {
          refs.splice(idx, 1);
          renderRefs();
        });
        div.appendChild(img);
        div.appendChild(rm);
        refGrid.appendChild(div);
      });
    }

    function readAndOptimizeImage(file) {
      return new Promise((resolve, reject) => {
        if (!/^image\\/(png|jpeg|webp|gif)$/i.test(file.type)) {
          return reject(new Error("仅支持 PNG / JPG / WebP / GIF 图片"));
        }
        if (file.size > 10 * 1024 * 1024) {
          return reject(new Error("单张参考图不能超过 10 MB"));
        }
        const reader = new FileReader();
        reader.onerror = () => reject(new Error("读取图片失败"));
        reader.onload = () => {
          const dataUri = String(reader.result || "");
          if (file.size <= 1.5 * 1024 * 1024 || file.type === "image/gif") {
            return resolve({ name: file.name || "ref.png", dataUri });
          }
          const img = new Image();
          img.onload = () => {
            const maxDim = 1600;
            const scale = Math.min(1, maxDim / Math.max(img.width, img.height));
            const canvas = document.createElement("canvas");
            canvas.width = Math.max(1, Math.round(img.width * scale));
            canvas.height = Math.max(1, Math.round(img.height * scale));
            const ctx = canvas.getContext("2d");
            ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
            const outMime = file.type === "image/png" ? "image/png" : "image/jpeg";
            resolve({ name: file.name || "ref.jpg", dataUri: canvas.toDataURL(outMime, 0.9) });
          };
          img.onerror = () => resolve({ name: file.name || "ref.png", dataUri });
          img.src = dataUri;
        };
        reader.readAsDataURL(file);
      });
    }

    async function addFiles(fileList) {
      for (const file of Array.from(fileList || [])) {
        if (refs.length >= BOOT.maxRefs) {
          setStatus("error", "最多支持上传 " + BOOT.maxRefs + " 张参考图");
          break;
        }
        try {
          const item = await readAndOptimizeImage(file);
          refs.push(item);
          renderRefs();
        } catch (err) {
          setStatus("error", err.message || String(err));
        }
      }
    }

    dropzone.addEventListener("click", () => fileInput.click());
    fileInput.addEventListener("change", () => { addFiles(fileInput.files); fileInput.value = ""; });
    dropzone.addEventListener("dragover", (e) => { e.preventDefault(); dropzone.classList.add("dragover"); });
    dropzone.addEventListener("dragleave", () => dropzone.classList.remove("dragover"));
    dropzone.addEventListener("drop", (e) => {
      e.preventDefault();
      dropzone.classList.remove("dragover");
      addFiles(e.dataTransfer?.files);
    });
    window.addEventListener("paste", (e) => {
      const items = e.clipboardData?.items;
      if (!items) return;
      const files = [];
      for (const it of items) {
        if (it.kind === "file" && it.type.startsWith("image/")) {
          const f = it.getAsFile();
          if (f) files.push(f);
        }
      }
      if (files.length) addFiles(files);
    });

    function renderResults(job) {
      const res = job.result;
      if (!res) return;
      resultsPanel.classList.add("show");
      resultSummary.textContent = res.images.length + " 张 · " + Math.max(1, Math.round(job.elapsedMs / 1000)) + "s";
      zipWrap.innerHTML = "";
      if (res.galleryUrl || (res.archive && res.archive.url)) {
        const bar = document.createElement("div");
        bar.className = "zip-bar";
        const left = document.createElement("div");
        left.innerHTML =
          '<div style="font-weight:600;font-size:13px;">共 ' +
          res.images.length +
          ' 张高清配图</div><div style="font-size:11px;color:#64748b;">' +
          (res.archive ? (res.archive.size / 1024).toFixed(1) + " KB · 可按需打包下载" : "点击下方可逐张查看并下载") +
          "</div>";
        const right = document.createElement("div");
        right.style.display = "flex";
        right.style.gap = "6px";
        right.style.flexShrink = "0";
        if (res.galleryUrl) {
          const galA = document.createElement("a");
          galA.className = "btn-sm";
          galA.href = res.galleryUrl;
          galA.target = "_blank";
          galA.rel = "noopener";
          galA.textContent = "配图详情页";
          right.appendChild(galA);
        }
        if (res.archive && res.archive.url) {
          const zipA = document.createElement("a");
          zipA.className = "zip-btn";
          zipA.href = res.archive.url;
          zipA.setAttribute("download", res.archive.downloadName || "images.zip");
          zipA.textContent = "下载配图 (.zip)";
          right.appendChild(zipA);
        }
        bar.appendChild(left);
        bar.appendChild(right);
        zipWrap.appendChild(bar);
      }
      resGrid.innerHTML = "";
      res.images.forEach((img, idx) => {
        const card = document.createElement("div");
        card.className = "res-card";
        if (img.url) {
          const pic = document.createElement("img");
          pic.src = img.url;
          pic.alt = img.filename;
          card.appendChild(pic);
        }
        const meta = document.createElement("div");
        meta.className = "res-meta";
        const nameEl = document.createElement("span");
        nameEl.textContent = "配图 " + (idx + 1) + " (" + (img.size / 1024).toFixed(1) + " KB)";
        const acts = document.createElement("div");
        acts.className = "res-actions";
        if (img.url) {
          const openA = document.createElement("a");
          openA.className = "btn-sm";
          openA.href = img.url;
          openA.target = "_blank";
          openA.rel = "noopener";
          openA.textContent = "查看大图";
          const dlA = document.createElement("a");
          dlA.className = "btn-sm";
          dlA.href = img.url + (img.url.includes("?") ? "&" : "?") + "download=1&name=" + encodeURIComponent(img.filename);
          dlA.setAttribute("download", img.filename);
          dlA.textContent = "下载配图";
          acts.appendChild(openA);
          acts.appendChild(dlA);
        }
        meta.appendChild(nameEl);
        meta.appendChild(acts);
        card.appendChild(meta);
        resGrid.appendChild(card);
      });
    }

    let pollRetries = 0;
    async function pollJob(jobId) {
      try {
        const r = await fetch(basePath + "/jobs/" + encodeURIComponent(jobId), { cache: "no-store" });
        const rawText = await r.text();
        let data = null;
        try { data = JSON.parse(rawText); } catch {}
        if (!data) {
          if ((r.status >= 500 || r.status === 0) && pollRetries < 6) {
            pollRetries += 1;
            setStatus("running", "⏳ 服务正在重连（第 " + pollRetries + " 次重试），继续等待生成结果…");
            pollTimer = setTimeout(() => pollJob(jobId), 2500);
            return;
          }
          throw new Error("服务暂时不可用（HTTP " + r.status + "），请稍后重试");
        }
        pollRetries = 0;
        if (!r.ok) throw new Error(data.error || "查询任务失败");
        const sec = Math.max(1, Math.round((data.elapsedMs || 0) / 1000));
        const meta = {
          subagentId: data.subagentId || "",
          paseoUrl: data.paseoUrl || "",
          provider: data.provider || "",
        };
        if (data.status === "running") {
          const phaseText = data.phaseMessage || "Gemini 子 Agent 正在生成图片…";
          setStatus("running", "⏳ " + phaseText + "（已耗时 " + sec + "s）", meta);
          pollTimer = setTimeout(() => pollJob(jobId), 2000);
          return;
        }
        submitBtn.disabled = false;
        submitBtn.textContent = "✨ 再生成一组";
        if (data.status === "done") {
          setStatus("done", "✅ 生成完成（" + sec + "s）" + (data.cardDelivered ? "，已自动把精简封面卡片发到群聊！" : "！"), meta);
          renderResults(data);
        } else {
          setStatus("error", "生成失败：" + (data.error || "未知错误"), meta);
        }
      } catch (err) {
        if (pollRetries < 4 && /Failed to fetch|NetworkError/i.test(String(err?.message || err))) {
          pollRetries += 1;
          setStatus("running", "⏳ 网络抖动重连中（第 " + pollRetries + " 次重试）…");
          pollTimer = setTimeout(() => pollJob(jobId), 2500);
          return;
        }
        submitBtn.disabled = false;
        submitBtn.textContent = "✨ 重新生成";
        setStatus("error", "状态轮询异常：" + (err.message || String(err)));
      }
    }

    document.getElementById("studioForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      if (pollTimer) clearTimeout(pollTimer);
      pollRetries = 0;
      const prompt = promptInput.value.trim();
      if (!prompt) {
        setStatus("error", "请先填写画面描述");
        return;
      }
      submitBtn.disabled = true;
      submitBtn.textContent = "⏳ 正在提交给 Gemini 子 Agent…";
      setStatus("running", "⏳ 正在保存参考图并启动隔离的 Gemini 生图子 Agent…");
      try {
        const resp = await fetch(basePath + "/generate", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            prompt,
            count,
            aspectRatio,
            bundleName: bundleInput.value.trim() || undefined,
            visibleInPaseo: Boolean(visibleCheck && visibleCheck.checked),
            references: refs,
          }),
        });
        const rawBody = await resp.text();
        let data = null;
        try { data = JSON.parse(rawBody); } catch {}
        if (!resp.ok || !data || !data.jobId) {
          throw new Error((data && data.error) || ("提交失败（HTTP " + resp.status + "）"));
        }
        pollJob(data.jobId);
      } catch (err) {
        submitBtn.disabled = false;
        submitBtn.textContent = "✨ 开始生成并回发群聊";
        setStatus("error", err.message || String(err));
      }
    });
  </script>
</body>
</html>`;
}
