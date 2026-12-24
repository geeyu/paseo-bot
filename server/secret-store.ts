import { unlink } from "node:fs/promises";
import { basename, join } from "node:path";
import { z } from "zod";
import { atomicWrite, readJson, WriteChain } from "./files.ts";
import { secretPath, secretsRoot } from "./paths.ts";

const secretDocumentSchema = z.record(z.string(), z.string().max(20_000));
type SecretDocument = z.output<typeof secretDocumentSchema>;

const GLOBAL_SCOPE_PATTERN = /^[a-z0-9_-]{1,48}$/i;

/** One 0600 JSON file per connection (or global scope) holding secrets strictly off plaintext config. */
export class SecretStore {
  private readonly chain = new WriteChain();
  private readonly customDir?: string;

  constructor(dir?: string) {
    this.customDir = dir;
  }

  private get dir(): string {
    return this.customDir ?? secretsRoot();
  }

  private connectionPath(id: string): string {
    const validated = secretPath(id);
    return this.customDir ? join(this.customDir, basename(validated)) : validated;
  }

  private globalPath(scope: string): string {
    if (!GLOBAL_SCOPE_PATTERN.test(scope)) {
      throw new Error(`Invalid global secret scope: ${scope}`);
    }
    return join(this.dir, `_global.${scope}.json`);
  }

  read(id: string): Promise<SecretDocument | undefined> {
    return readJson(this.connectionPath(id), secretDocumentSchema.parse);
  }

  write(id: string, secrets: SecretDocument): Promise<void> {
    const target = this.connectionPath(id);
    return this.chain.run(() => atomicWrite(target, secrets));
  }

  merge(id: string, secrets: SecretDocument): Promise<void> {
    const target = this.connectionPath(id);
    return this.chain.run(async () => {
      const current = (await readJson(target, secretDocumentSchema.parse)) ?? {};
      await atomicWrite(target, { ...current, ...secrets });
    });
  }

  /** Delete only the specified keys while preserving unrelated secrets (e.g. `openVikingApiKey`). */
  async deleteKeys(id: string, keys: readonly string[]): Promise<void> {
    if (!keys.length) return;
    const target = this.connectionPath(id);
    await this.chain.run(async () => {
      const current = await readJson(target, secretDocumentSchema.parse);
      if (!current) return;
      const next: SecretDocument = { ...current };
      let changed = false;
      for (const k of keys) {
        if (k in next) {
          delete next[k];
          changed = true;
        }
      }
      if (!changed) return;
      if (Object.keys(next).length === 0) {
        await unlink(target).catch(() => {});
      } else {
        await atomicWrite(target, next);
      }
    });
  }

  async remove(id: string): Promise<void> {
    const target = this.connectionPath(id);
    await this.chain.run(async () => {
      await unlink(target).catch(() => {});
    });
  }

  async readGlobal(scope: string): Promise<Record<string, string> | undefined> {
    const target = this.globalPath(scope);
    return readJson(target, secretDocumentSchema.parse);
  }

  async writeGlobal(scope: string, values: Record<string, string>): Promise<void> {
    const target = this.globalPath(scope);
    const validated = secretDocumentSchema.parse(values);
    await this.chain.run(() => atomicWrite(target, validated));
  }

  async deleteGlobal(scope: string): Promise<void> {
    const target = this.globalPath(scope);
    await this.chain.run(async () => {
      await unlink(target).catch(() => {});
    });
  }
}
