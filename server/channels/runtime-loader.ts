import { existsSync, readFileSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";

/** Manifest id; also the key the daemon records this plugin under in config.json. */
const PLUGIN_ID = "paseo-bot";

/**
 * Load a node_modules package at runtime instead of letting the daemon's
 * server bundler inline it. Needed for SDKs whose code references bare
 * `__dirname` or `import.meta`: the daemon executes the bundle inside a
 * plain function scope, where neither is defined.
 *
 * Supports both CommonJS packages (via `createRequire().resolve`) and pure-ESM
 * packages whose `exports` only define an `"import"` condition (such as
 * `@tencent-connect/qqbot-nodejs`).
 */
function paseoHome(): string {
  return process.env.PASEO_HOME || join(homedir(), ".paseo");
}

/** Candidate directories holding this plugin's package.json and node_modules. */
export function pluginDirectories(): string[] {
  const directories: string[] = [];

  const configured = process.env.PASEO_PLUGIN_DIR;
  if (configured) directories.push(configured);

  try {
    const config = JSON.parse(readFileSync(join(paseoHome(), "config.json"), "utf8")) as {
      plugins?: Record<string, { path?: unknown }>;
    };
    const path = config.plugins?.[PLUGIN_ID]?.path;
    if (typeof path === "string" && isAbsolute(path)) directories.push(path);
  } catch {
    // Missing or unreadable config: fall through to install-layout scan.
  }

  try {
    const root = join(paseoHome(), "plugins", PLUGIN_ID);
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (entry.isDirectory()) directories.push(join(root, entry.name, "checkout"));
    }
  } catch {
    // No managed installation here.
  }

  const entry = process.argv[1];
  if (entry && isAbsolute(entry)) directories.push(dirname(entry));

  const cwd = process.cwd();
  if (cwd && isAbsolute(cwd)) directories.push(cwd);

  return [...new Set(directories)];
}

/** Resolve ESM entry path from `node_modules/<pkg>/package.json` when CJS `require.resolve` rejects ESM-only exports. */
function resolveEsmExport(directory: string, specifier: string): string | null {
  const parts = specifier.startsWith("@") ? specifier.split("/") : [specifier.split("/")[0]!];
  const pkgName = specifier.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0]!;
  const subpath = specifier.slice(pkgName.length);
  const pkgDir = join(directory, "node_modules", ...pkgName.split("/"));
  const pkgJsonPath = join(pkgDir, "package.json");
  if (!existsSync(pkgJsonPath)) return null;

  const pkg = JSON.parse(readFileSync(pkgJsonPath, "utf8")) as {
    main?: string;
    module?: string;
    exports?: unknown;
  };
  const exportKey = subpath ? `.${subpath}` : ".";

  const pickTarget = (node: unknown): string | null => {
    if (typeof node === "string") return node;
    if (!node || typeof node !== "object") return null;
    const rec = node as Record<string, unknown>;
    for (const cond of ["import", "node", "default", "require"]) {
      const hit = pickTarget(rec[cond]);
      if (hit) return hit;
    }
    return null;
  };

  let target: string | null = null;
  if (pkg.exports && typeof pkg.exports === "object" && !Array.isArray(pkg.exports)) {
    const exp = pkg.exports as Record<string, unknown>;
    if (exportKey in exp) {
      target = pickTarget(exp[exportKey]);
    } else if (exportKey === ".") {
      target = pickTarget(exp);
    }
  } else if (typeof pkg.exports === "string" && exportKey === ".") {
    target = pkg.exports;
  }
  if (!target && exportKey === ".") {
    target = pkg.module || pkg.main || null;
  }
  if (!target) return null;
  const full = join(pkgDir, target);
  return existsSync(full) ? full : null;
}

function resolvePackage(name: string): string {
  const failures: string[] = [];
  for (const directory of pluginDirectories()) {
    try {
      return createRequire(join(directory, "package.json")).resolve(name);
    } catch (error) {
      const esmEntry = resolveEsmExport(directory, name);
      if (esmEntry) return esmEntry;
      failures.push(`${directory}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  throw new Error(`Cannot resolve ${name} from the plugin directory (${failures.join("; ")})`);
}

export async function loadPackage<T = Record<string, unknown>>(name: string): Promise<T> {
  const entry = resolvePackage(name);
  return (await import(pathToFileURL(entry).href)) as T;
}
