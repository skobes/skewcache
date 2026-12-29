import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Config } from "./config.ts";
import type { Storage } from "./index.ts";
import { FatalError, setSilent } from "./logging.ts";
import { postdeploy, predeploy } from "./skewcache.ts";

setSilent(); // silence expected warnings

let root: string;
let cfg: Config;

// Keeps the archive as a plain file.
function fileStorage(remote: string): Storage {
  return {
    description: remote,
    async get(file) {
      if (!fs.existsSync(remote)) return false;
      fs.copyFileSync(remote, file);
      return true;
    },
    async put(file) {
      fs.copyFileSync(file, remote);
    },
  };
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "skewcache-stest-"));
  const tmp = path.join(root, "tmp");
  cfg = {
    name: "app",
    bucket: "skewcache",
    dist: path.join(root, "dist"),
    tmp,
    maxAge: Temporal.Duration.from({ days: 7 }),
    assetDir: /^r\.\d+$/,
    local: false,
    remotePath: "skewcache/app",
    cacheDir: path.join(tmp, "skewcache"),
    archive: path.join(tmp, "skewcache.zip"),
    storage: fileStorage(path.join(root, "remote.zip")),
  };
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

// Replace dist with a fresh build holding a single revision.
function makeBuild(rev: string): void {
  fs.rmSync(cfg.dist, { recursive: true, force: true });
  fs.mkdirSync(path.join(cfg.dist, rev), { recursive: true });
  fs.writeFileSync(path.join(cfg.dist, rev, "app.js"), `asset-${rev}\n`);
}
const readDist = (...parts: string[]) => fs.readFileSync(path.join(cfg.dist, ...parts), "utf8");

test("an empty revision directory is rejected", async () => {
  fs.mkdirSync(path.join(cfg.dist, "r.7", "chunks"), { recursive: true });
  await assert.rejects(predeploy(cfg), (err) =>
    err instanceof FatalError && /r\.7\/ contains no files/.test(err.message));
  assert.ok(!fs.existsSync(cfg.tmp), "fails before creating the temp directory");
});

test("a broken symlink in the revision is rejected", async () => {
  makeBuild("r.7");
  fs.symlinkSync("../gone/logo.svg", path.join(cfg.dist, "r.7", "logo.svg"));
  await assert.rejects(predeploy(cfg), (err) =>
    err instanceof FatalError && /r\.7\/ contains a broken symlink: logo\.svg/.test(err.message));
  assert.ok(!fs.existsSync(cfg.tmp), "fails before creating the temp directory");
});

test("a symlinked revision directory is followed", async (t) => {
  t.mock.method(console, "log", () => {});
  const build = path.join(root, "build-out");
  fs.mkdirSync(path.join(build, "r.8"), { recursive: true });
  fs.writeFileSync(path.join(build, "r.8", "app.js"), "asset-r.8\n");
  // Links inside the revision, pointing outside it, must be followed too.
  fs.mkdirSync(path.join(build, "shared", "vendor"), { recursive: true });
  fs.writeFileSync(path.join(build, "shared", "logo.svg"), "<svg/>\n");
  fs.writeFileSync(path.join(build, "shared", "vendor", "lib.js"), "lib-v8\n");
  fs.symlinkSync("../shared/logo.svg", path.join(build, "r.8", "logo.svg"));
  fs.symlinkSync("../shared/vendor", path.join(build, "r.8", "vendor"));
  // A bundler may leave dist/r.8 as a link to the real output directory.
  fs.mkdirSync(cfg.dist);
  fs.symlinkSync(path.join(build, "r.8"), path.join(cfg.dist, "r.8"));
  await predeploy(cfg);
  await postdeploy(cfg);

  // The link's target, not the link, was cached: a later deploy restores r.8
  // as a real directory holding the files.
  makeBuild("r.9");
  await predeploy(cfg);
  for (const p of ["", "app.js", "logo.svg", "vendor", "vendor/lib.js"]) {
    const st = fs.lstatSync(path.join(cfg.dist, "r.8", p));
    assert.ok(!st.isSymbolicLink(), `r.8/${p} is not a symlink`);
  }
  assert.equal(readDist("r.8", "app.js"), "asset-r.8\n");
  assert.equal(readDist("r.8", "logo.svg"), "<svg/>\n");
  assert.equal(readDist("r.8", "vendor", "lib.js"), "lib-v8\n");
});

test("custom revision formats round-trip", async (t) => {
  t.mock.method(console, "log", () => {});
  cfg.assetDir = /^v\d+\.\d+\.\d+$/;
  makeBuild("v1.2.3");
  await predeploy(cfg);
  await postdeploy(cfg);
  assert.ok(!fs.existsSync(cfg.tmp), "temp directory cleaned up");

  makeBuild("v1.3.0");
  await predeploy(cfg);
  assert.equal(readDist("v1.2.3", "app.js"), "asset-v1.2.3\n");
  assert.equal(readDist("v1.3.0", "app.js"), "asset-v1.3.0\n");
});
