// Package entry point declaring types for config files, plus the assetDir()
// helper for bundler configs.

export { assetDir } from "./asset-dir.ts";

// A subset of Temporal.DurationLike so consumers don't need native Temporal.
export interface DurationLike {
  years?: number;
  months?: number;
  weeks?: number;
  days?: number;
  hours?: number;
  minutes?: number;
  seconds?: number;
  milliseconds?: number;
  microseconds?: number;
  nanoseconds?: number;
}

// Storage abstraction for the skewcache archive. The default implementation
// keeps the archive in a Cloudflare R2 bucket via the cf or wrangler CLI,
// whichever is installed. A JS config file may supply a custom storage factory.
export interface Storage {
  // Human-readable location of the archive, used in log messages.
  readonly description: string;

  // Download the cache archive into the local file at `file`. Returns false
  // if no archive exists in storage yet; throws if storage is unusable (bad
  // credentials, missing tooling).
  get(file: string): Promise<boolean>;

  // Upload the local file at `file` as the new cache archive.
  put(file: string): Promise<void>;
}

// The effective config, after CLI flags, the config file, and the built-in
// defaults have been merged. This is what a storage factory receives.
export interface ResolvedConfig {
  name: string; // the R2 object key is <name>
  bucket: string;
  dist: string; // build output directory
  tmp: string; // temp working directory
  maxAge: DurationLike; // prune cache entries older than this
  assetDir: RegExp; // matches the revision directory name in dist
  local: boolean; // use the CLI's local simulated R2
  remotePath: string; // <bucket>/<name>
  cacheDir: string; // <tmp>/skewcache
  archive: string; // <tmp>/skewcache.zip
}

// Builds a Storage implementation from the resolved config.
export type StorageFactory = (cfg: ResolvedConfig) => Storage;

// The built-in storage backends. Both keep the archive in R2, under the same
// bucket and key; they differ in which CLI they run.
export type StorageName = "cf" | "wrangler";

// What a config file may contain. Every key is optional; anything omitted
// falls back to a command-line flag, then to the built-in default.
export interface UserConfig {
  name?: string;
  bucket?: string;
  dist?: string;
  tmp?: string;

  // Prune cache entries older than this, except the newest one. Accepts a
  // Temporal.Duration, a duration-like object such as `{ days: 7 }`, or an
  // ISO 8601 duration string such as "P7D". Mutually exclusive with
  // `maxAgeDays`; supplying both is an error.
  maxAge?: DurationLike | string;
  maxAgeDays?: number;

  // Matches the revision directory name in dist. A string is compiled with
  // `new RegExp`.
  assetDir?: string | RegExp;

  local?: boolean;

  // Where to keep the archive. "cf" or "wrangler" selects R2 via that CLI; by
  // default skewcache picks whichever is installed. A function supplies a
  // custom backend, and can only come from a JS or TS config file, not from
  // JSON or YAML.
  storage?: StorageName | StorageFactory;
}

// Identity function that types a config file without a type annotation.
// Equivalent to `satisfies UserConfig`, and usable from a .js config.
export function defineConfig(config: UserConfig): UserConfig {
  return config;
}
