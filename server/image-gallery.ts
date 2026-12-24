/**
 * Self-contained Porcelain Light Image Gallery detail page served from
 * `CallbackServer` (`GET /gallery/<id>`).
 *
 * Replaces direct `.zip` auto-download links on IM cards: clicking a concise cover
 * card opens this page in Yach's PC right sidebar (`pc_slide=true`) or browser,
 * letting users inspect every generated image in full detail, zoom via lightbox,
 * download any single image, or click one button to download all images as `.zip`.
 */

export interface GalleryImageItem {
  filename: string;
  url: string;
  size: number;
}

export interface GalleryArchiveInfo {
  downloadName: string;
  url: string;
  size: number;
  fileCount: number;
}

export interface GalleryBundleSpec {
  title: string;
  botName: string;
  prompt?: string;
  aspectRatio?: string;
  provider?: string;
  referenceCount?: number;
  images: GalleryImageItem[];
  archive?: GalleryArchiveInfo | null;
  studioUrl?: string;
}

export interface GalleryBundleRecord extends GalleryBundleSpec {
  id: string;
  createdAt: number;
  expiresAt: number;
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

function formatSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "";
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

function safeHttpUrl(raw?: string | null): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  return null;
}

function buildDirectDownloadUrl(url: string, filename: string): string {
  const safe = safeHttpUrl(url);
  if (!safe) return "#";
  const sep = safe.includes("?") ? "&" : "?";
  return `${safe}${sep}download=1&name=${encodeURIComponent(filename)}`;
}

export function renderGalleryExpiredHtml(): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>配图详情页已失效</title>
  <style>
    body { margin:0; font-family:-apple-system,BlinkMacSystemFont,"PingFang SC","Noto Sans SC",sans-serif; background:#f6f8fb; color:#0f172a; display:grid; place-items:center; min-height:100vh; padding:20px; box-sizing:border-box; }
    .card { max-width:360px; width:100%; background:#fff; border:1px solid #e2e8f0; border-radius:14px; padding:24px; text-align:center; box-shadow:0 4px 16px rgba(15,23,42,.05); }
    h1 { margin:0 0 8px; font-size:16px; }
    p { margin:0; font-size:13px; color:#64748b; line-height:1.6; }
  </style>
</head>
<body>
  <div class="card">
    <h1>配图预览链接已过期</h1>
    <p>内置媒体托管默认保留 7 天，如需重新生成请在群聊中发送 <code>/生图</code>。</p>
  </div>
</body>
</html>`;
}

export function renderImageGalleryHtml(bundle: GalleryBundleRecord): string {
  const safeTitle = escapeHtml(bundle.title || "配图详情");
  const safeBot = escapeHtml(bundle.botName || "AI 助手");
  const safeImages = bundle.images
    .map((img) => {
      const url = safeHttpUrl(img.url);
      return url ? { ...img, url } : null;
    })
    .filter((item): item is GalleryImageItem => Boolean(item));
  const count = safeImages.length;
  const firstImg = safeImages[0];
  const hasMulti = count > 1;
  const rawArchive = bundle.archive ?? null;
  const archiveUrl = safeHttpUrl(rawArchive?.url);
  const archive = rawArchive && archiveUrl ? { ...rawArchive, url: archiveUrl } : null;
  const safeStudioUrl = safeHttpUrl(bundle.studioUrl);

  // Primary CTA: multi-image → .zip bundle; single-image → direct image download (no unzip friction)
  const primaryHref =
    hasMulti && archive?.url
      ? archive.url
      : firstImg
        ? buildDirectDownloadUrl(firstImg.url, firstImg.filename)
        : (archive?.url ?? "#");
  const primaryLabel =
    hasMulti && archive?.url
      ? `下载全部配图 (${formatSize(archive.size)})`
      : "下载配图";

  const metaPills: string[] = [`${count} 张`];
  if (bundle.aspectRatio) metaPills.push(bundle.aspectRatio);
  if (bundle.referenceCount && bundle.referenceCount > 0) {
    metaPills.push(`参考图 ${bundle.referenceCount} 张`);
  }

  const cardsHtml = safeImages
    .map((img, idx) => {
      const dlUrl = buildDirectDownloadUrl(img.url, img.filename);
      const sizeText = formatSize(img.size);
      return `<article class="pic-card">
        <div class="pic-stage" role="button" tabindex="0" data-idx="${idx}" aria-label="放大查看第 ${idx + 1} 张配图">
          <img src="${escapeHtml(img.url)}" alt="${escapeHtml(img.filename)}" loading="${idx === 0 ? "eager" : "lazy"}" />
          <span class="pic-index">#${idx + 1}</span>
        </div>
        <div class="pic-bar">
          <div class="pic-info">
            <span class="pic-name" title="${escapeHtml(img.filename)}">配图 ${idx + 1}</span>
            ${sizeText ? `<span class="pic-size">${escapeHtml(sizeText)}</span>` : ""}
          </div>
          <div class="pic-actions">
            <button type="button" class="btn-ghost" data-zoom="${idx}">查看大图</button>
            <a class="btn-dl" href="${escapeHtml(dlUrl)}" download="${escapeHtml(img.filename)}">下载配图</a>
          </div>
        </div>
      </article>`;
    })
    .join("\n");

  const lightboxData = safeJsonForScript(
    safeImages.map((img, idx) => ({
      index: idx + 1,
      filename: img.filename,
      url: img.url,
      downloadUrl: buildDirectDownloadUrl(img.url, img.filename),
      sizeText: formatSize(img.size),
    })),
  );

  const promptHtml = bundle.prompt?.trim()
    ? `<details class="prompt-fold">
        <summary>查看生图描述与规格</summary>
        <p class="prompt-text">${escapeHtml(bundle.prompt.trim())}</p>
        ${bundle.provider ? `<div class="prompt-meta">模型：${escapeHtml(bundle.provider)} · 由 ${safeBot} 生成 · 7 天有效</div>` : ""}
      </details>`
    : "";

  const studioLinkHtml = safeStudioUrl
    ? `<a class="btn-secondary" href="${escapeHtml(safeStudioUrl)}">继续生图</a>`
    : "";

  const zipFallbackHtml =
    !hasMulti && archive?.url
      ? `<a class="btn-secondary" href="${escapeHtml(archive.url)}" download="${escapeHtml(archive.downloadName)}">下载 .zip</a>`
      : "";

  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${safeTitle} · ${safeBot}</title>
  <style>
    :root {
      --bg: #f6f8fb;
      --surface: #ffffff;
      --border: #e2e8f0;
      --text: #0f172a;
      --muted: #64748b;
      --accent: #1677ff;
      --accent-hover: #0958d9;
      --accent-soft: #eff6ff;
      --radius: 14px;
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
    .topbar {
      position: sticky;
      top: 0;
      z-index: 20;
      background: rgba(255, 255, 255, 0.94);
      backdrop-filter: blur(10px);
      border-bottom: 1px solid var(--border);
    }
    .topbar-inner {
      max-width: 1080px;
      margin: 0 auto;
      padding: 12px 14px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      flex-wrap: wrap;
    }
    .title-group { min-width: 0; flex: 1 1 180px; }
    .title {
      margin: 0;
      font-size: 15px;
      font-weight: 700;
      letter-spacing: -0.01em;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .pills {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
      margin-top: 5px;
    }
    .pill {
      display: inline-flex;
      align-items: center;
      white-space: nowrap;
      font-size: 11px;
      font-weight: 500;
      color: #475569;
      background: #f1f5f9;
      padding: 2px 8px;
      border-radius: 999px;
    }
    .top-actions {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-shrink: 0;
    }
    .btn-primary {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 5px;
      padding: 8px 14px;
      border-radius: 10px;
      background: var(--accent);
      color: #fff;
      font-size: 13px;
      font-weight: 600;
      text-decoration: none;
      white-space: nowrap;
      border: none;
      cursor: pointer;
      transition: background 0.15s ease;
    }
    .btn-primary:hover { background: var(--accent-hover); }
    .btn-secondary {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      padding: 7px 12px;
      border-radius: 10px;
      background: #fff;
      color: #334155;
      border: 1px solid var(--border);
      font-size: 12px;
      font-weight: 500;
      text-decoration: none;
      white-space: nowrap;
    }
    .btn-secondary:hover { border-color: #cbd5e1; background: #f8fafc; }

    .wrap {
      max-width: 1080px;
      margin: 0 auto;
      padding: 14px 14px 32px;
    }
    .gallery {
      display: grid;
      grid-template-columns: 1fr;
      gap: 14px;
    }
    @media (min-width: 760px) {
      .gallery.multi {
        grid-template-columns: repeat(2, minmax(0, 1fr));
      }
    }
    .pic-card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      overflow: hidden;
      box-shadow: 0 2px 10px rgba(15, 23, 42, 0.04);
    }
    .pic-stage {
      position: relative;
      display: block;
      width: 100%;
      background: #f8fafc;
      cursor: zoom-in;
      line-height: 0;
    }
    .pic-stage img {
      display: block;
      width: 100%;
      height: auto;
      background: #f8fafc;
    }
    .pic-index {
      position: absolute;
      top: 10px;
      left: 10px;
      background: rgba(15, 23, 42, 0.72);
      color: #fff;
      font-size: 11px;
      font-weight: 600;
      line-height: 1.4;
      padding: 2px 8px;
      border-radius: 999px;
      backdrop-filter: blur(4px);
    }
    .pic-bar {
      padding: 10px 12px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      border-top: 1px solid #f1f5f9;
    }
    .pic-info {
      display: flex;
      align-items: baseline;
      gap: 8px;
      min-width: 0;
    }
    .pic-name {
      font-size: 13px;
      font-weight: 600;
      color: var(--text);
      white-space: nowrap;
    }
    .pic-size {
      font-size: 12px;
      color: var(--muted);
      white-space: nowrap;
    }
    .pic-actions {
      display: flex;
      align-items: center;
      gap: 6px;
      flex-shrink: 0;
    }
    .btn-ghost {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      padding: 6px 11px;
      border-radius: 8px;
      border: 1px solid var(--border);
      background: #fff;
      color: #334155;
      font-size: 12px;
      font-weight: 500;
      line-height: 1.4;
      cursor: pointer;
      white-space: nowrap;
      flex-shrink: 0;
    }
    .btn-ghost:hover { background: #f8fafc; border-color: #cbd5e1; }
    .btn-dl {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      padding: 6px 11px;
      border-radius: 8px;
      background: var(--accent-soft);
      color: var(--accent);
      font-size: 12px;
      font-weight: 600;
      line-height: 1.4;
      text-decoration: none;
      white-space: nowrap;
      flex-shrink: 0;
    }
    .btn-dl:hover { background: #dbeafe; }

    .footer-tools {
      margin-top: 14px;
      display: flex;
      flex-direction: column;
      gap: 10px;
    }
    .prompt-fold {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 10px 14px;
    }
    .prompt-fold summary {
      font-size: 12px;
      font-weight: 600;
      color: var(--muted);
      cursor: pointer;
      user-select: none;
    }
    .prompt-text {
      margin: 8px 0 0;
      font-size: 13px;
      color: #334155;
      white-space: pre-wrap;
      word-break: break-word;
    }
    .prompt-meta {
      margin-top: 6px;
      font-size: 11px;
      color: #94a3b8;
    }
    .footer-links {
      display: flex;
      align-items: center;
      justify-content: flex-end;
      gap: 8px;
      flex-wrap: wrap;
    }

    /* Fullscreen Lightbox */
    .lightbox {
      position: fixed;
      inset: 0;
      z-index: 100;
      background: rgba(15, 23, 42, 0.92);
      display: none;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      padding: 16px;
    }
    .lightbox.open { display: flex; }
    .lb-head {
      position: absolute;
      top: 12px;
      left: 16px;
      right: 16px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      color: #e2e8f0;
      font-size: 13px;
    }
    .lb-actions { display: flex; align-items: center; gap: 8px; }
    .lb-btn {
      padding: 6px 12px;
      border-radius: 8px;
      border: 1px solid rgba(255, 255, 255, 0.22);
      background: rgba(255, 255, 255, 0.1);
      color: #fff;
      font-size: 12px;
      font-weight: 500;
      text-decoration: none;
      cursor: pointer;
      white-space: nowrap;
    }
    .lb-btn:hover { background: rgba(255, 255, 255, 0.2); }
    .lb-img {
      max-width: 94vw;
      max-height: 82vh;
      object-fit: contain;
      border-radius: 8px;
      box-shadow: 0 12px 40px rgba(0, 0, 0, 0.45);
    }
    .lb-nav {
      position: absolute;
      top: 50%;
      transform: translateY(-50%);
      width: 38px;
      height: 38px;
      border-radius: 999px;
      border: 1px solid rgba(255, 255, 255, 0.22);
      background: rgba(15, 23, 42, 0.6);
      color: #fff;
      font-size: 18px;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      justify-content: center;
    }
    .lb-prev { left: 12px; }
    .lb-next { right: 12px; }
  </style>
</head>
<body>
  <header class="topbar">
    <div class="topbar-inner">
      <div class="title-group">
        <h1 class="title">${safeTitle}</h1>
        <div class="pills">${metaPills.map((p) => `<span class="pill">${escapeHtml(p)}</span>`).join("")}</div>
      </div>
      <div class="top-actions">
        <a class="btn-primary" href="${escapeHtml(primaryHref)}" download>${escapeHtml(primaryLabel)}</a>
      </div>
    </div>
  </header>

  <main class="wrap">
    <section class="gallery${hasMulti ? " multi" : ""}">
      ${cardsHtml}
    </section>

    <div class="footer-tools">
      ${promptHtml}
      ${studioLinkHtml || zipFallbackHtml ? `<div class="footer-links">${zipFallbackHtml}${studioLinkHtml}</div>` : ""}
    </div>
  </main>

  <div class="lightbox" id="lightbox" role="dialog" aria-modal="true" aria-label="大图预览">
    <div class="lb-head">
      <span id="lbCounter">1 / ${count}</span>
      <div class="lb-actions">
        <a id="lbDl" class="lb-btn" href="#" download>下载原图</a>
        <button type="button" id="lbClose" class="lb-btn">关闭</button>
      </div>
    </div>
    ${hasMulti ? '<button type="button" class="lb-nav lb-prev" id="lbPrev" aria-label="上一张">‹</button>' : ""}
    <img id="lbImg" class="lb-img" src="" alt="" />
    ${hasMulti ? '<button type="button" class="lb-nav lb-next" id="lbNext" aria-label="下一张">›</button>' : ""}
  </div>

  <script>
    const ITEMS = ${lightboxData};
    const lb = document.getElementById("lightbox");
    const lbImg = document.getElementById("lbImg");
    const lbCounter = document.getElementById("lbCounter");
    const lbDl = document.getElementById("lbDl");
    let current = 0;

    function showLightbox(index) {
      if (!ITEMS.length) return;
      current = (index + ITEMS.length) % ITEMS.length;
      const item = ITEMS[current];
      lbImg.src = item.url;
      lbImg.alt = item.filename;
      lbCounter.textContent = (current + 1) + " / " + ITEMS.length + (item.sizeText ? " · " + item.sizeText : "");
      lbDl.href = item.downloadUrl;
      lbDl.setAttribute("download", item.filename);
      lb.classList.add("open");
    }
    function closeLightbox() {
      lb.classList.remove("open");
    }

    document.querySelectorAll("[data-idx]").forEach((el) => {
      el.addEventListener("click", () => showLightbox(Number(el.getAttribute("data-idx") || 0)));
      el.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          showLightbox(Number(el.getAttribute("data-idx") || 0));
        }
      });
    });
    document.querySelectorAll("[data-zoom]").forEach((el) => {
      el.addEventListener("click", () => showLightbox(Number(el.getAttribute("data-zoom") || 0)));
    });
    document.getElementById("lbClose").addEventListener("click", closeLightbox);
    const prevBtn = document.getElementById("lbPrev");
    const nextBtn = document.getElementById("lbNext");
    if (prevBtn) prevBtn.addEventListener("click", () => showLightbox(current - 1));
    if (nextBtn) nextBtn.addEventListener("click", () => showLightbox(current + 1));
    lb.addEventListener("click", (e) => {
      if (e.target === lb) closeLightbox();
    });
    document.addEventListener("keydown", (e) => {
      if (!lb.classList.contains("open")) return;
      if (e.key === "Escape") closeLightbox();
      if (e.key === "ArrowLeft") showLightbox(current - 1);
      if (e.key === "ArrowRight") showLightbox(current + 1);
    });
  </script>
</body>
</html>`;
}
