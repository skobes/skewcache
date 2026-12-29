import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { cfStorage } from "./cf-storage.ts";
import type { StorageFactory, StorageName as Cli } from "./index.ts";
import { info } from "./logging.ts";
import { wranglerStorage } from "./wrangler-storage.ts";

function hasExecutable(dir: string, name: string): boolean {
  const exts = process.platform === "win32" ? [".cmd", ".exe"] : [""];
  return exts.some((ext) => fs.existsSync(path.join(dir, name + ext)));
}

// The node_modules/.bin directories from cwd upward, then PATH. This is the
// order in which nano-spawn's preferLocal option resolves commands.
function searchDirs(): string[] {
  const dirs: string[] = [];
  for (let dir = process.cwd(); ; dir = path.dirname(dir)) {
    dirs.push(path.join(dir, "node_modules", ".bin"));
    if (dir === path.dirname(dir)) break;
  }
  return [...dirs, ...(process.env.PATH ?? "").split(path.delimiter).filter(Boolean)];
}

// True for a project that is configured for wrangler and not yet migrated.
function isWranglerProject(): boolean {
  return !fs.existsSync("cloudflare.config.ts") &&
    ["wrangler.jsonc", "wrangler.json", "wrangler.toml"].some((f) => fs.existsSync(f));
}

// Choose the CLI found earliest in the search order, so that a project's own
// dependency beats a global install. The two have separate logins, so when
// they're installed side by side, go by which one the project deploys with.
export function findCli(): Cli | undefined {
  for (const dir of searchDirs()) {
    // The cf package installs its CLI under both names. Only look for the long
    // one, since "cf" could be the Cloud Foundry CLI.
    const cf = hasExecutable(dir, "cloudflare");
    const wrangler = hasExecutable(dir, "wrangler");
    if (cf && wrangler) return isWranglerProject() ? "wrangler" : "cf";
    if (cf) return "cf";
    if (wrangler) return "wrangler";
  }
  return undefined;
}

function isInstalled(cli: Cli): boolean {
  const name = cli === "cf" ? "cloudflare" : cli;
  return searchDirs().some((dir) => hasExecutable(dir, name));
}

// The built-in storage backends: R2, via the given CLI or, by default, via
// whichever one is available. Both use the same bucket and key, so a project
// can switch CLIs without losing its cache.
export const r2Storage = (requested?: Cli): StorageFactory => (cfg) => {
  const cli = requested ?? findCli();
  if (!cli || !isInstalled(cli)) {
    const problem = cli ? `${cli} is not installed` : "neither cf nor wrangler is installed";
    const fail = async (): Promise<never> => {
      throw new Error(`${problem}; try \`npm install -D ${cli ?? "cf"}\``);
    };
    return { description: `r2 (${cfg.remotePath})`, get: fail, put: fail };
  }
  info(`Using ${cli} to access R2`);
  return cli === "cf" ? cfStorage(cfg) : wranglerStorage(cfg);
};
