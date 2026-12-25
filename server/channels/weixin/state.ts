/** Durable Weixin adapter state: long-poll cursor, O(1) LRU seen-message dedupe,
 * per-user context tokens (bound to the login credential), and recent inbound
 * run ids for reply threading. Persisted via server/files.ts atomicWrite. */
import { createHash } from "node:crypto";
import { atomicWrite, readJson, WriteChain } from "../../files.ts";
import { createPersistentDeduper } from "../middleware.ts";
import { asRecord, nonEmptyString, WEIXIN_CONTEXT_TOKEN_MAX_AGE_MS } from "./api.ts";

export { WEIXIN_CONTEXT_TOKEN_MAX_AGE_MS };

export interface WeixinContextTokenEntry {
  token: string;
  seq: string | null;
  messageTimeMs: number | null;
  receivedAt: number;
}

export interface WeixinStateDoc {
  version: 1;
  getUpdatesBuf: string;
  seenMessageIds: string[];
  contextTokens: { credentialHash: string; users: Record<string, WeixinContextTokenEntry> } | null;
  inboundRuns: Record<string, { toUserId: string; runId: string }>;
}

const SEEN_CAP = 1_000;
const CONTEXT_TOKEN_CAP = 1_000;
const INBOUND_RUN_CAP = 200;

function seqString(value: unknown): string | null {
  const text =
    typeof value === "string"
      ? value
      : typeof value === "number" && Number.isSafeInteger(value)
        ? String(value)
        : "";
  return /^\d+$/.test(text) ? text : null;
}

function timestampNum(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function emptyDoc(): WeixinStateDoc {
  return {
    version: 1,
    getUpdatesBuf: "",
    seenMessageIds: [],
    contextTokens: null,
    inboundRuns: {},
  };
}

/** Lenient normalization: corrupt or older files load to what still applies. */
function normalizeState(value: unknown): WeixinStateDoc {
  const record = asRecord(value);
  if (!record || record.version !== 1) return emptyDoc();
  const seenMessageIds = Array.isArray(record.seenMessageIds)
    ? record.seenMessageIds.filter((id): id is string => typeof id === "string").slice(-SEEN_CAP)
    : [];
  const getUpdatesBuf = typeof record.getUpdatesBuf === "string" ? record.getUpdatesBuf : "";

  let contextTokens: WeixinStateDoc["contextTokens"] = null;
  const rawTokens = asRecord(record.contextTokens);
  const credentialHash =
    rawTokens !== null &&
    typeof rawTokens.credentialHash === "string" &&
    /^[a-f0-9]{64}$/.test(rawTokens.credentialHash)
      ? rawTokens.credentialHash
      : null;
  if (credentialHash) {
    const users: Record<string, WeixinContextTokenEntry> = {};
    const rawUsers = asRecord(rawTokens?.users);
    if (rawUsers) {
      for (const [userId, entry] of Object.entries(rawUsers).slice(-CONTEXT_TOKEN_CAP)) {
        const parsed = asRecord(entry);
        const token = nonEmptyString(parsed?.token);
        if (!userId || !token) continue;
        const messageTimeMs = timestampNum(parsed?.messageTimeMs);
        const rawReceivedAt = timestampNum(parsed?.receivedAt);
        const receivedAt =
          rawReceivedAt !== null && rawReceivedAt > 0
            ? rawReceivedAt
            : messageTimeMs !== null && messageTimeMs > 0
              ? messageTimeMs
              : (rawReceivedAt ?? 0);
        users[userId] = {
          token,
          seq: seqString(parsed?.seq),
          messageTimeMs,
          receivedAt,
        };
      }
    }
    contextTokens = { credentialHash, users };
  }

  const inboundRuns: WeixinStateDoc["inboundRuns"] = {};
  const rawRuns = asRecord(record.inboundRuns);
  if (rawRuns) {
    for (const [messageId, entry] of Object.entries(rawRuns).slice(-INBOUND_RUN_CAP)) {
      const parsed = asRecord(entry);
      const toUserId = nonEmptyString(parsed?.toUserId);
      const runId = nonEmptyString(parsed?.runId);
      if (!messageId || !toUserId || !runId) continue;
      inboundRuns[messageId] = { toUserId, runId };
    }
  }

  return { version: 1, getUpdatesBuf, seenMessageIds, contextTokens, inboundRuns };
}

export class WeixinState {
  private readonly path: string;
  private readonly onWarn?: (message: string) => void;
  private doc: WeixinStateDoc = emptyDoc();
  private readonly seenLru = createPersistentDeduper(SEEN_CAP);
  private chain = new WriteChain();

  constructor(path: string, onWarn?: (message: string) => void) {
    this.path = path;
    this.onWarn = onWarn;
  }

  async load(): Promise<void> {
    try {
      const loaded = await readJson(this.path, normalizeState);
      if (loaded) {
        this.doc = loaded;
        this.seenLru.hydrateIds(loaded.seenMessageIds);
      }
    } catch (error) {
      this.onWarn?.(`读取微信状态文件失败（${this.path}）：${error instanceof Error ? error.message : String(error)}`);
      throw error;
    }
  }

  getUpdatesBuf(): string {
    return this.doc.getUpdatesBuf;
  }

  async setGetUpdatesBuf(value: string): Promise<void> {
    if (value === this.doc.getUpdatesBuf) return;
    this.doc.getUpdatesBuf = value;
    await this.persist();
  }

  hasSeen(messageId: string): boolean {
    return this.seenLru.has(messageId);
  }

  async markSeen(messageId: string): Promise<void> {
    if (!this.seenLru.add(messageId)) return;
    this.doc.seenMessageIds = this.seenLru.snapshotIds();
    await this.persist();
  }

  /** Context tokens belong to one bot login: a new credential starts fresh. */
  async bindContextTokens(token: string): Promise<void> {
    const credentialHash = createHash("sha256").update(token).digest("hex");
    if (this.doc.contextTokens?.credentialHash === credentialHash) return;
    this.doc.contextTokens = { credentialHash, users: {} };
    await this.persist();
  }

  contextTokenFor(userId: string): string | undefined {
    return this.doc.contextTokens?.users[userId]?.token ?? undefined;
  }

  contextTokenEntry(
    toUserId: string,
  ): { token: string; receivedAt: number; messageTimeMs: number | null } | undefined {
    const entry = this.doc.contextTokens?.users[toUserId];
    if (!entry) return undefined;
    const effectiveReceivedAt =
      entry.receivedAt <= 0 && entry.messageTimeMs !== null && entry.messageTimeMs > 0
        ? entry.messageTimeMs
        : entry.receivedAt;
    return {
      token: entry.token,
      receivedAt: effectiveReceivedAt,
      messageTimeMs: entry.messageTimeMs,
    };
  }

  isContextTokenExpired(
    toUserId: string,
    nowMs = Date.now(),
    maxAgeMs = WEIXIN_CONTEXT_TOKEN_MAX_AGE_MS,
  ): boolean {
    const entry = this.doc.contextTokens?.users[toUserId];
    if (!entry) return true;
    const refTime =
      entry.receivedAt <= 0 && entry.messageTimeMs !== null && entry.messageTimeMs > 0
        ? entry.messageTimeMs
        : entry.receivedAt;
    return refTime > 0 && nowMs - refTime > maxAgeMs;
  }

  async rememberContextToken(entry: {
    userId: string;
    contextToken: string;
    seq?: unknown;
    messageTimeMs?: number | null;
    receivedAt?: number;
  }): Promise<void> {
    const users = this.doc.contextTokens?.users;
    if (!users) return;
    const previous = users[entry.userId];
    const next: WeixinContextTokenEntry = {
      token: entry.contextToken,
      seq: seqString(entry.seq),
      messageTimeMs: timestampNum(entry.messageTimeMs ?? null),
      receivedAt: timestampNum(entry.receivedAt ?? null) ?? Date.now(),
    };
    if (previous) {
      if (previous.seq !== null && next.seq !== null && BigInt(next.seq) <= BigInt(previous.seq)) return;
      if (previous.messageTimeMs !== null && next.messageTimeMs !== null && next.messageTimeMs < previous.messageTimeMs) {
        return;
      }
    }
    delete users[entry.userId];
    users[entry.userId] = next;
    const keys = Object.keys(users);
    while (keys.length > CONTEXT_TOKEN_CAP) {
      const oldest = keys.shift();
      if (oldest !== undefined) delete users[oldest];
    }
    await this.persist();
  }

  async rememberInboundRun(messageId: string, toUserId: string, runId: string): Promise<void> {
    const runs = this.doc.inboundRuns;
    delete runs[messageId];
    runs[messageId] = { toUserId, runId };
    const keys = Object.keys(runs);
    while (keys.length > INBOUND_RUN_CAP) {
      const oldest = keys.shift();
      if (oldest !== undefined) delete runs[oldest];
    }
    await this.persist();
  }

  runForReply(toUserId: string, replyToId: string): string | undefined {
    const entry = this.doc.inboundRuns[replyToId];
    return entry && entry.toUserId === toUserId ? entry.runId : undefined;
  }

  async flush(): Promise<void> {
    await this.chain.run(async () => {});
  }

  private async persist(): Promise<void> {
    try {
      await this.chain.run(() => atomicWrite(this.path, this.doc));
    } catch (error) {
      this.onWarn?.(`写入微信状态文件失败（${this.path}）：${error instanceof Error ? error.message : String(error)}`);
      throw error;
    }
  }
}
