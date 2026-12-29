import fs from "node:fs";
import path from "node:path";
import { cosmiconfig } from "cosmiconfig";
import { die, warn } from "./logging.ts";
import { r2Storage } from "./r2-storage.ts";
import type { ResolvedConfig, Storage, StorageFactory, UserConfig } from "./index.ts";

// Cache entries are named "<YYYYMMDD>-<revdir>", where <revdir> is the
// revision directory's name in dist, verbatim. A leading "^" marks the
// newest entry for internal bookkeeping.
export const ENTRY_RE = /^(\^?)(\d{8})-(.+)$/;

// Where `cf build` puts the default Worker's static assets. The path is fixed by
// v1 of Cloudflare's Build Output Specification (see the constants in
// @cloudflare/build-output-utils), and `cf deploy --prebuilt` reads from it.
const CF_ASSETS = ".cloudflare/output/v1/workers/default/assets";

// The internal view of the resolved config. Identical to the public
// ResolvedConfig except that maxAge is a real Temporal.Duration,
// and the chosen storage backend is attached.
export interface Config extends ResolvedConfig {
  maxAge: Temporal.Duration;
  storage: Storage; // where the cache archive lives (R2 by default)
}

// Deploy settings, resolved from CLI flags, then the config file, then
// built-in defaults. The rest of Config is derived from these.
type Settings = Pick<
  Config,
  "name" | "bucket" | "dist" | "tmp" | "maxAge" | "assetDir" | "local"
>;

// A config file's contents, after validation.
type FileConfig = Partial<Settings> & { storage?: StorageFactory };

// The config-related command-line options, as parsed by main.ts.
export interface CliOptions {
  name?: string;
  bucket?: string;
  dist?: string;
  tmp?: string;
  "max-age-days"?: string;
  "asset-dir"?: string;
  local?: boolean;
  config?: string;
}

function readPackageName(): string {
  let pkg: unknown;
  try {
    pkg = JSON.parse(fs.readFileSync("package.json", "utf8"));
  } catch {
    die("could not read ./package.json (or pass --name)");
  }
  const name = (pkg as { name?: unknown }).name;
  if (typeof name !== "string" || name === "") {
    die("could not read package name from package.json");
  }
  return name;
}

function validateFileConfig(raw: unknown, source: string): FileConfig {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    die(`invalid config in ${source}: expected an object`);
  }
  if ("maxAge" in raw && "maxAgeDays" in raw) {
    die(`invalid config in ${source}: specify only one of "maxAge" and "maxAgeDays"`);
  }
  const out: FileConfig = {};
  for (const [rawKey, value] of Object.entries(raw)) {
    // Narrowing to keyof UserConfig lets the default branch below assert
    // that every documented key is handled here.
    const key = rawKey as keyof UserConfig;
    switch (key) {
      case "name":
      case "bucket":
      case "dist":
      case "tmp":
        if (typeof value !== "string" || value === "") {
          die(`invalid "${key}" in ${source}: expected a non-empty string`);
        }
        out[key] = value;
        break;
      case "maxAgeDays":
        if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
          die(`invalid "maxAgeDays" in ${source}: expected a non-negative integer`);
        }
        out.maxAge = Temporal.Duration.from({ days: value });
        break;
      case "maxAge": {
        let maxAge: Temporal.Duration;
        try {
          maxAge = Temporal.Duration.from(
            value as Temporal.Duration | Temporal.DurationLike | string,
          );
        } catch {
          die(
            `invalid "maxAge" in ${source}: expected a Temporal.Duration, ` +
              `duration-like object, or ISO 8601 duration string`,
          );
        }
        if (maxAge.sign < 0) die(`invalid "maxAge" in ${source}: must not be negative`);
        out.maxAge = maxAge;
        break;
      }
      case "assetDir": {
        if (value instanceof RegExp) {
          out.assetDir = value;
          break;
        }
        if (typeof value !== "string" || value === "") {
          die(`invalid "assetDir" in ${source}: expected a non-empty string or RegExp`);
        }
        try {
          out.assetDir = new RegExp(value);
        } catch {
          die(`invalid "assetDir" in ${source}: not a valid regular expression`);
        }
        break;
      }
      case "local":
        if (typeof value !== "boolean") {
          die(`invalid "local" in ${source}: expected a boolean`);
        }
        out.local = value;
        break;
      case "storage":
        if (value === "cf" || value === "wrangler") {
          out.storage = r2Storage(value);
          break;
        }
        if (typeof value !== "function") {
          die(
            `invalid "storage" in ${source}: expected "cf", "wrangler", or a ` +
              `function returning a Storage implementation (only possible from ` +
              `a JS config file)`,
          );
        }
        out.storage = value as StorageFactory;
        break;
      default:
        // Adding a key to UserConfig without validating it here is an error.
        key satisfies never;
        warn(`ignoring unknown key "${rawKey}" in ${source}`);
    }
  }
  return out;
}

async function loadFileConfig(configPath: string | undefined): Promise<FileConfig> {
  let result;
  try {
    // Note: cosmiconfig eagerly parses package.json.
    const explorer = cosmiconfig("skewcache");
    result = configPath ? await explorer.load(configPath) : await explorer.search();
  } catch (err) {
    die(`failed to load config: ${err instanceof Error ? err.message : err}`);
  }
  if (!result || result.isEmpty || result.config == null) return {};
  return validateFileConfig(result.config, result.filepath);
}

// Resolve the effective config: CLI flags take precedence over the config
// file, which takes precedence over the built-in defaults.
export async function resolveConfig(cli: CliOptions): Promise<Config> {
  const fileCfg = await loadFileConfig(cli.config);

  let maxAge: Temporal.Duration;
  if (cli["max-age-days"] !== undefined) {
    const days = Number(cli["max-age-days"]);
    if (!Number.isInteger(days) || days < 0) {
      die(`invalid --max-age-days: ${cli["max-age-days"]}`);
    }
    maxAge = Temporal.Duration.from({ days });
  } else {
    maxAge = fileCfg.maxAge ?? Temporal.Duration.from({ days: 7 });
  }

  let assetDir: RegExp;
  if (cli["asset-dir"] !== undefined) {
    try {
      assetDir = new RegExp(cli["asset-dir"]);
    } catch {
      die(`invalid --asset-dir: not a valid regular expression`);
    }
  } else {
    assetDir = fileCfg.assetDir ?? /^r\.\d+$/;
  }

  const settings: Settings = {
    name: cli.name ?? fileCfg.name ?? readPackageName(),
    bucket: cli.bucket ?? fileCfg.bucket ?? "skewcache",
    dist: cli.dist ?? fileCfg.dist ?? (fs.existsSync(CF_ASSETS) ? CF_ASSETS : "dist"),
    tmp: cli.tmp ?? fileCfg.tmp ?? ".deploytmp",
    maxAge,
    assetDir,
    local: cli.local ?? fileCfg.local ?? false,
  };
  const base: Omit<Config, "storage"> = {
    ...settings,
    remotePath: `${settings.bucket}/${settings.name}`,
    cacheDir: path.join(settings.tmp, "skewcache"),
    archive: path.join(settings.tmp, "skewcache.zip"),
  };
  return { ...base, storage: (fileCfg.storage ?? r2Storage())(base) };
}
