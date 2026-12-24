import { unlink } from "node:fs/promises";
import { z } from "zod";
import { atomicWrite, readJson, WriteChain } from "./files.ts";
import { secretPath } from "./paths.ts";

const secretDocumentSchema = z.record(z.string(), z.string().max(20_000));
type SecretDocument = z.output<typeof secretDocumentSchema>;

/** One 0600 JSON file per connection holding only that connection's secrets. */
export class SecretStore {
  private readonly chain = new WriteChain();

  read(id: string): Promise<SecretDocument | undefined> {
    return readJson(secretPath(id), secretDocumentSchema.parse);
  }

  write(id: string, secrets: SecretDocument): Promise<void> {
    return this.chain.run(() => atomicWrite(secretPath(id), secrets));
  }

  merge(id: string, secrets: SecretDocument): Promise<void> {
    return this.chain.run(async () => {
      const current = (await readJson(secretPath(id), secretDocumentSchema.parse)) ?? {};
      await atomicWrite(secretPath(id), { ...current, ...secrets });
    });
  }

  /** Delete only the specified keys while preserving unrelated secrets (e.g. `openVikingApiKey`). */
  async deleteKeys(id: string, keys: readonly string[]): Promise<void> {
    if (!keys.length) return;
    await this.chain.run(async () => {
      const current = await readJson(secretPath(id), secretDocumentSchema.parse);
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
        await unlink(secretPath(id)).catch(() => {});
      } else {
        await atomicWrite(secretPath(id), next);
      }
    });
  }

  async remove(id: string): Promise<void> {
    await this.chain.run(async () => {
      await unlink(secretPath(id)).catch(() => {});
    });
  }
}
