import { chmod, mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { writeFile as writeFileAtomic } from "atomically";
import PQueue from "p-queue";

/** Read a JSON document; missing files resolve to undefined. */
export async function readJson<T>(
  path: string,
  parse: (value: unknown) => T,
): Promise<T | undefined> {
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new Error(`无法读取 ${path}: ${(error as Error).message}`);
  }
  try {
    return parse(JSON.parse(raw));
  } catch (error) {
    throw new Error(`无法解析 ${path}: ${(error as Error).message}`);
  }
}

/** Atomic JSON write powered by `atomically` (0700 parent dir, 0600 file; pure ESM safe). */
export async function atomicWrite(path: string, value: unknown): Promise<void> {
  const dir = dirname(path);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700).catch(() => {});
  await writeFileAtomic(path, JSON.stringify(value, null, 2), { encoding: "utf8", mode: 0o600, fsync: false });
}

/** Single-resource concurrency-1 serializer backed by `p-queue`. */
export class WriteChain {
  private readonly queue = new PQueue({ concurrency: 1 });

  run<T>(operation: () => Promise<T>): Promise<T> {
    return this.queue.add(operation) as Promise<T>;
  }

  drain(): Promise<void> {
    return this.queue.onIdle();
  }
}

/** Abort-aware sleep backed directly by Node 22 `node:timers/promises`. */
export async function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) throw signal.reason ?? new Error("aborted");
  try {
    await delay(ms, undefined, signal ? { signal } : undefined);
  } catch (error) {
    if (signal?.aborted && signal.reason !== undefined) throw signal.reason;
    throw error;
  }
}
