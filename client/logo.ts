/**
 * Precision hardware brand marks for `paseo-bot` (机器人).
 *
 * - `BOT_SIDEBAR_SVG`: Monochrome `currentColor` geometric bot + space frame
 *   for Paseo's sidebar (matches sibling `线上雷达` & `项目` in light/dark themes).
 * - `BOT_BADGE_SVG`: Full-color precision obsidian hardware emblem mirroring
 *   `assets/icon.svg` (filterless, passes Paseo's `findSvgIconProblem` validator).
 */
export const BOT_SIDEBAR_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round">
  <line x1="12" y1="3.5" x2="12" y2="6.5"/>
  <circle cx="12" cy="2.75" r="1" fill="currentColor" stroke="none"/>
  <rect x="4.25" y="6.75" width="15.5" height="12.5" rx="3.75"/>
  <line x1="2" y1="11.5" x2="4.25" y2="11.5"/>
  <line x1="2" y1="14.5" x2="4.25" y2="14.5"/>
  <line x1="19.75" y1="11.5" x2="22" y2="11.5"/>
  <line x1="19.75" y1="14.5" x2="22" y2="14.5"/>
  <circle cx="9.25" cy="12.75" r="1.25" fill="currentColor" stroke="none"/>
  <rect x="13.5" y="11.75" width="2.75" height="2" rx="1" fill="currentColor" stroke="none"/>
  <line x1="9.5" y1="16.25" x2="14.5" y2="16.25"/>
</svg>`;

export const BOT_BADGE_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 512 512">
  <rect x="0" y="0" width="512" height="512" rx="112" fill="#0E1116"/>
  <rect x="10" y="10" width="492" height="492" rx="104" fill="none" stroke="#1E293B" stroke-width="4"/>
  <path d="M84 148 V104 Q84 84 104 84 H148" fill="none" stroke="#334155" stroke-width="14" stroke-linecap="round"/>
  <path d="M364 84 H408 Q428 84 428 104 V148" fill="none" stroke="#334155" stroke-width="14" stroke-linecap="round"/>
  <path d="M84 364 V408 Q84 428 104 428 H148" fill="none" stroke="#334155" stroke-width="14" stroke-linecap="round"/>
  <path d="M364 428 H408 Q428 428 428 408 V364" fill="none" stroke="#334155" stroke-width="14" stroke-linecap="round"/>
  <line x1="256" y1="126" x2="256" y2="170" stroke="#64748B" stroke-width="16" stroke-linecap="round"/>
  <circle cx="256" cy="112" r="22" fill="#10B981"/>
  <circle cx="256" cy="112" r="9" fill="#D1FAE5"/>
  <rect x="102" y="238" width="24" height="68" rx="12" fill="#475569"/>
  <rect x="386" y="238" width="24" height="68" rx="12" fill="#475569"/>
  <rect x="128" y="168" width="256" height="200" rx="54" fill="#F1F5F9"/>
  <rect x="152" y="196" width="208" height="128" rx="34" fill="#0F172A"/>
  <circle cx="212" cy="260" r="26" fill="#10B981"/>
  <circle cx="212" cy="260" r="10" fill="#ECFDF5"/>
  <rect x="274" y="242" width="52" height="36" rx="18" fill="#F59E0B"/>
  <circle cx="300" cy="260" r="8" fill="#FEF3C7"/>
  <rect x="206" y="340" width="100" height="10" rx="5" fill="#94A3B8"/>
</svg>`;

/** Legacy alias preserved for backward-compatible test imports. */
export const IM_LOGO_SVG = BOT_BADGE_SVG;
