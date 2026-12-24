import * as PaseoClient from "@getpaseo/plugin/client";
import { Linking } from "react-native";

export type ConsoleTabId = "schedules" | "memory" | "space" | "webhooks" | "ops";

/**
 * Open an HTTP(S) URL cleanly across Paseo Desktop, Web, and Mobile:
 * uses Paseo's unified `openExternalUrl` when provided, with safe fallbacks.
 */
export async function openExternalLink(url: string): Promise<void> {
  const target = url.trim();
  if (!/^https?:\/\//i.test(target)) return;
  const hostOpen = (PaseoClient as { openExternalUrl?: (href: string) => Promise<void> }).openExternalUrl;
  if (typeof hostOpen === "function") {
    await hostOpen(target);
    return;
  }
  const win = (globalThis as { open?: (href: string, target?: string, features?: string) => unknown }).open;
  if (typeof win === "function") {
    win(target, "_blank", "noopener,noreferrer");
    return;
  }
  await Linking.openURL(target);
}

/** Build a Bot Console URL with optional `?bot=<id>&tab=<tab>` deep-link parameters. */
export function buildConsoleDeepLink(
  baseUrl: string,
  options?: { botId?: string | null; tab?: ConsoleTabId },
): string {
  const fallback = "http://127.0.0.1:18794/";
  const raw = baseUrl.trim() || fallback;
  if (!/^https?:\/\//i.test(raw)) return fallback;
  const pairs: string[] = [];
  if (options?.tab) pairs.push(`tab=${encodeURIComponent(options.tab)}`);
  if (options?.botId) pairs.push(`bot=${encodeURIComponent(options.botId)}`);
  if (!pairs.length) return raw;
  const hashIdx = raw.indexOf("#");
  const basePart = hashIdx >= 0 ? raw.slice(0, hashIdx) : raw;
  const hashPart = hashIdx >= 0 ? raw.slice(hashIdx) : "";
  const sep = basePart.includes("?") ? "&" : "?";
  return `${basePart}${sep}${pairs.join("&")}${hashPart}`;
}
