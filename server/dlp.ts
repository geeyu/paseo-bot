/**
 * Outbound DLP (Data Loss Prevention) redaction gateway.
 *
 * Anti-NIH architecture:
 *   - Primary secret detection powered by `@secretlint/core` +
 *     `@secretlint/secretlint-rule-preset-recommend` (AWS, GitHub, GCP, NPM,
 *     Slack, OpenAI, Private Keys, Basic Auth, etc.).
 *   - Thin domain-specific rules for enterprise IM safety: Aliyun AK, gateway
 *     share tokens (`kw_`), Bearer/Cookie/raw_token/appSecret headers, host home
 *     paths (`/Users/...`, `/home/...`), China mainland mobile numbers, and
 *     ISO 7064 checksum-verified 18-digit national ID numbers (avoids false
 *     positives on 18-digit order IDs).
 */
import type { BotDlpConfig } from "../shared/config.ts";
import { loadPackage } from "./channels/runtime-loader.ts";

interface SecretlintMessage {
  ruleId?: string;
  range?: [number, number];
}

interface SecretlintRuntime {
  lintSource: (opts: {
    source: { content: string; filePath: string; ext: string; contentType: "text" };
    options: { config: { rules: Array<{ id: string; rule: unknown }> }; maskSecrets: boolean };
  }) => Promise<{ messages: SecretlintMessage[] }>;
  presetCreator: unknown;
}

let secretlintPromise: Promise<SecretlintRuntime | null> | null = null;

async function getSecretlint(): Promise<SecretlintRuntime | null> {
  if (!secretlintPromise) {
    secretlintPromise = Promise.all([
      loadPackage<{ lintSource: SecretlintRuntime["lintSource"] }>("@secretlint/core"),
      loadPackage<{ creator?: unknown; default?: { creator?: unknown } }>("@secretlint/secretlint-rule-preset-recommend"),
    ])
      .then(([core, preset]) => ({
        lintSource: core.lintSource,
        presetCreator: preset.creator ?? preset.default?.creator ?? preset,
      }))
      .catch(() => null);
  }
  return secretlintPromise;
}

export interface DlpOptions {
  enabled?: boolean;
  redactSecrets?: boolean;
  redactHostPaths?: boolean;
  redactPii?: boolean;
}

export interface DlpFinding {
  ruleId: string;
  count: number;
}

export interface DlpResult {
  text: string;
  redacted: boolean;
  findings: DlpFinding[];
}

interface TextSpan {
  start: number;
  end: number;
  ruleId: string;
  replacement: string;
}

// Secretlint runtime is lazily loaded via `loadPackage` so Paseo's server bundler stays clean.

// Domain-specific high-confidence secret patterns not always covered by secretlint preset
const DOMAIN_SECRET_PATTERNS: ReadonlyArray<{ ruleId: string; regex: RegExp; replacement: string }> = [
  {
    ruleId: "dlp/private-key-block",
    regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    replacement: "[REDACTED:private-key]",
  },
  {
    ruleId: "dlp/aliyun-ak",
    regex: /\bLTAI[A-Za-z0-9]{12,26}\b/g,
    replacement: "[REDACTED:aliyun-ak]",
  },
  {
    ruleId: "dlp/gateway-token",
    regex: /\bkw_[A-Za-z0-9_-]{16,}\b/g,
    replacement: "[REDACTED:gateway-token]",
  },
  {
    ruleId: "dlp/sk-api-key",
    regex: /\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{20,}\b/g,
    replacement: "[REDACTED:api-key]",
  },
  {
    ruleId: "dlp/github-token",
    regex: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g,
    replacement: "[REDACTED:github-token]",
  },
  {
    ruleId: "dlp/aws-ak",
    regex: /\bAKIA[0-9A-Z]{16}\b/g,
    replacement: "[REDACTED:aws-key]",
  },
  {
    ruleId: "dlp/jwt-token",
    regex: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
    replacement: "[REDACTED:jwt]",
  },
  {
    ruleId: "dlp/bearer-auth",
    regex: /\b(Authorization\s*:\s*Bearer\s+)[^\s"'`<>]{12,}/gi,
    replacement: "$1[REDACTED:bearer]",
  },
  {
    ruleId: "dlp/cookie-header",
    regex: /\b(Cookie\s*:\s*)[^\r\n]{12,}/gi,
    replacement: "$1[REDACTED:cookie]",
  },
  {
    ruleId: "dlp/kv-secret",
    regex:
      /((?:"|')?(?:appSecret|app_secret|client_secret|access_key_secret|raw_token|access_token|refresh_token|api_key|apiKey|password|passwd|db_password)(?:"|')?\s*[:=]\s*(?:"|')?)([^\s"',;}{`]{8,})/gi,
    replacement: "$1[REDACTED:secret]",
  },
  {
    ruleId: "dlp/webhook-token",
    regex: /\bwhk_[A-Za-z0-9_-]{24,}\b/g,
    replacement: "[REDACTED:webhook-token]",
  },
  {
    ruleId: "dlp/dsn-credentials",
    regex: /\b((?:mysql|postgres|postgresql|mongodb|redis|amqp)(?:\+[a-z]+)?):\/\/([^:\s/@]+):([^@\s/]+)@/gi,
    replacement: "$1://$2:[REDACTED:password]@",
  },
];

// Match POSIX host home directories (`/Users/<name>/...` or `/home/<name>/...`, including `file:///home/...` & `PATH=...:/home/...`) outside HTTP(S) URLs
const HOST_HOME_PATH_RE = /(?<!https?:\/\/[^\s"'`<>)\]},;]*)(?<![A-Za-z0-9._-])\/(?:Users|home)\/[A-Za-z0-9._-]+(?:\/[^\s"'`<>)\]},;]+)?/g;

// Mainland China mobile number (11 digits, not embedded in a longer number/order ID)
const CN_MOBILE_RE = /(?<![0-9A-Za-z])1[3-9]\d{9}(?![0-9A-Za-z])/g;

// Candidate 18-digit mainland China Resident ID (validated with ISO 7064 Mod 11-2 checksum)
const CN_ID_CARD_RE = /(?<![0-9A-Za-z])[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx](?![0-9A-Za-z])/g;
const CN_ID_WEIGHTS = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2] as const;
const CN_ID_CHECK_CHARS = ["1", "0", "X", "9", "8", "7", "6", "5", "4", "3", "2"] as const;

export function isValidCnIdCard(candidate: string): boolean {
  if (candidate.length !== 18) return false;
  let sum = 0;
  for (let i = 0; i < 17; i += 1) {
    const digit = candidate.charCodeAt(i) - 48;
    if (digit < 0 || digit > 9) return false;
    sum += digit * CN_ID_WEIGHTS[i]!;
  }
  const expected = CN_ID_CHECK_CHARS[sum % 11];
  return candidate[17]!.toUpperCase() === expected;
}

function resolveOptions(options?: DlpOptions | BotDlpConfig | null): Required<DlpOptions> {
  return {
    enabled: options?.enabled ?? true,
    redactSecrets: options?.redactSecrets ?? true,
    redactHostPaths: options?.redactHostPaths ?? true,
    redactPii: options?.redactPii ?? true,
  };
}

function applySpans(text: string, spans: TextSpan[]): string {
  if (!spans.length) return text;
  const sorted = [...spans].sort((a, b) => a.start - b.start || b.end - a.end);
  const merged: TextSpan[] = [];
  for (const span of sorted) {
    const prev = merged[merged.length - 1];
    if (prev && span.start < prev.end) {
      if (span.end > prev.end) prev.end = span.end;
      continue;
    }
    merged.push({ ...span });
  }
  let out = "";
  let cursor = 0;
  for (const span of merged) {
    out += text.slice(cursor, span.start);
    out += span.replacement;
    cursor = span.end;
  }
  out += text.slice(cursor);
  return out;
}

function recordFinding(counts: Map<string, number>, ruleId: string): void {
  counts.set(ruleId, (counts.get(ruleId) ?? 0) + 1);
}

function applySupplementalRedaction(
  input: string,
  opts: Required<DlpOptions>,
  counts: Map<string, number>,
): string {
  let out = input;

  if (opts.redactSecrets) {
    for (const rule of DOMAIN_SECRET_PATTERNS) {
      out = out.replace(rule.regex, (...args) => {
        const fullMatch = String(args[0] ?? "");
        const g1 = typeof args[1] === "string" ? args[1] : "";
        const g2 = typeof args[2] === "string" ? args[2] : "";
        const g3 = typeof args[3] === "string" ? args[3] : "";
        // Determine the sensitive value group rather than skipping an entire header when only one token was redacted
        const valueGroup = rule.replacement.includes("$2") ? g3 : rule.replacement.includes("$1") ? g2 : fullMatch;
        if (/^\[REDACTED:[^\]]+\]$/.test(valueGroup.trim())) return fullMatch;
        if (!rule.replacement.includes("$1") && fullMatch.includes("[REDACTED:")) return fullMatch;
        recordFinding(counts, rule.ruleId);
        if (rule.replacement.includes("$1")) {
          return rule.replacement.replace(/\$1|\$2/g, (tok) => (tok === "$1" ? g1 : g2));
        }
        return rule.replacement;
      });
    }
  }

  if (opts.redactHostPaths) {
    out = out.replace(HOST_HOME_PATH_RE, () => {
      recordFinding(counts, "dlp/host-path");
      return "[REDACTED:host-path]";
    });
  }

  if (opts.redactPii) {
    out = out.replace(CN_ID_CARD_RE, (match) => {
      if (!isValidCnIdCard(match)) return match;
      recordFinding(counts, "dlp/cn-id-card");
      return `${match.slice(0, 3)}***********${match.slice(-4)}`;
    });
    out = out.replace(CN_MOBILE_RE, (match) => {
      recordFinding(counts, "dlp/cn-mobile");
      return `${match.slice(0, 3)}****${match.slice(-4)}`;
    });
  }

  return out;
}

/**
 * Synchronous lightweight DLP pass suitable for incremental streaming chunks.
 * Never blocks the event loop while catching high-risk secrets, paths, and PII mid-stream.
 */
export function redactStreamChunkSync(text: string, options?: DlpOptions | BotDlpConfig | null): DlpResult {
  const opts = resolveOptions(options);
  if (!opts.enabled || !text) {
    return { text, redacted: false, findings: [] };
  }
  const counts = new Map<string, number>();
  const sanitized = applySupplementalRedaction(text, opts, counts);
  const findings: DlpFinding[] = [...counts.entries()].map(([ruleId, count]) => ({ ruleId, count }));
  return {
    text: sanitized,
    redacted: findings.length > 0 && sanitized !== text,
    findings,
  };
}

/**
 * Full async DLP pass combining `@secretlint/core` (`preset-recommend`) with
 * domain-specific secret, host-path, and PII rules.
 */
export async function redactOutboundText(
  text: string,
  options?: DlpOptions | BotDlpConfig | null,
): Promise<DlpResult> {
  const opts = resolveOptions(options);
  if (!opts.enabled || !text) {
    return { text, redacted: false, findings: [] };
  }

  const counts = new Map<string, number>();
  let current = text;

  if (opts.redactSecrets) {
    try {
      const secretlint = await getSecretlint();
      const lintResult = secretlint
        ? await secretlint.lintSource({
            source: {
              content: current,
              filePath: "outbound.txt",
              ext: ".txt",
              contentType: "text",
            },
            options: {
              config: {
                rules: [
                  {
                    id: "@secretlint/secretlint-rule-preset-recommend",
                    rule: secretlint.presetCreator,
                  },
                ],
              },
              maskSecrets: true,
            },
          })
        : { messages: [] };
      if (lintResult.messages.length > 0) {
        const spans: TextSpan[] = [];
        for (const msg of lintResult.messages) {
          if (!Array.isArray(msg.range) || msg.range.length !== 2) continue;
          const [start, end] = msg.range;
          if (typeof start !== "number" || typeof end !== "number" || end <= start) continue;
          const ruleId = msg.ruleId || "secretlint/secret";
          recordFinding(counts, ruleId);
          spans.push({
            start,
            end,
            ruleId,
            replacement: "[REDACTED:secret]",
          });
        }
        current = applySpans(current, spans);
      }
    } catch {
      // Fall through to supplemental rules; never break outbound delivery if secretlint throws.
    }
  }

  current = applySupplementalRedaction(current, opts, counts);

  const findings: DlpFinding[] = [...counts.entries()].map(([ruleId, count]) => ({ ruleId, count }));
  return {
    text: current,
    redacted: findings.length > 0 && current !== text,
    findings,
  };
}

export function formatDlpSummary(findings: readonly DlpFinding[]): string {
  return findings.map((f) => `${f.ruleId}×${f.count}`).join(", ");
}
