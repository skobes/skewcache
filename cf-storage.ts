import fs from "node:fs/promises";
import process from "node:process";
import spawn, { SubprocessError } from "nano-spawn";
import type { Options } from "nano-spawn";
import type { StorageFactory } from "./index.ts";
import { isVerbose, warn } from "./logging.ts";

// Run cf from the project's node_modules/.bin (preferLocal), falling back to
// PATH. It's spawned as "cloudflare", an equivalent command from the same
// package, because "cf" could be the Cloud Foundry CLI. In verbose mode its
// output streams to the terminal; otherwise it is captured, and fatal-error
// handlers replay it as needed. stdin is ignored so that cf never waits on a
// prompt the user can't see.
function cf(args: string[], stdout: "pipe" | "inherit" | number = isVerbose() ? "inherit" : "pipe") {
  const opts: Options = {
    preferLocal: true,
    stdio: ["ignore", stdout, isVerbose() ? "inherit" : "pipe"],
  };
  return spawn("cloudflare", args, opts);
}

// Confirm the user is authenticated. Unlike wrangler, `cf auth whoami` exits 0
// when logged out, so the JSON has to be checked.
async function checkCf(): Promise<void> {
  let authenticated = false;
  try {
    const { stdout } = await cf(["auth", "whoami", "--json"], "pipe");
    authenticated = JSON.parse(stdout).authenticated === true;
  } catch (err) {
    if (err instanceof SubprocessError && err.stderr) process.stderr.write(err.stderr + "\n");
    throw new Error("could not check cf login status (`cf auth whoami` failed)");
  }
  if (!authenticated) throw new Error("cf is not logged in; try `npx cf auth login`");
}

// Keeps the archive in R2 via the cf CLI. r2-storage.ts only selects this
// backend after finding cf installed.
export const cfStorage: StorageFactory = (cfg) => {
  const objectArgs = [cfg.name, "--bucket-name", cfg.bucket, ...(cfg.local ? ["--local"] : [])];
  return {
    description: `r2 (${cfg.remotePath})`,

    get: async (file) => {
      if (!cfg.local) {
        await checkCf();
        // Create bucket if it doesn't exist yet.
        await cf(["r2", "buckets", "get", cfg.bucket]).catch(async () => {
          warn(`R2 bucket ${cfg.bucket} does not exist; creating it`);
          await cf(["r2", "buckets", "create", "--name", cfg.bucket]).catch((err) => {
            if (err.stderr) process.stderr.write(err.stderr + "\n");
            throw new Error(`cf r2 buckets create ${cfg.bucket} failed`);
          });
        });
      }
      // cf has no --file option for downloads; it writes the object to stdout.
      // Send that straight to the file, since capturing it as text would
      // corrupt the zip.
      const out = await fs.open(file, "w");
      try {
        await cf(["r2", "objects", "get", ...objectArgs], out.fd);
        return true;
      } catch {
        return false;
      } finally {
        await out.close();
      }
    },

    put: async (file) => {
      // predeploy and postdeploy are separate invocations, so get()'s check
      // does not cover this one.
      if (!cfg.local) await checkCf();
      await cf(["r2", "objects", "put", ...objectArgs, "--file", file]).catch((err) => {
        if (err.stderr) process.stderr.write(err.stderr + "\n");
        throw new Error(`cf r2 objects put ${cfg.remotePath} failed`);
      });
    },
  };
};
