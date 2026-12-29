import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { resolveConfig } from "./config.ts";
import { setVerbose } from "./logging.ts";
import { findCli } from "./r2-storage.ts";

const origPath = process.env.PATH;
let root: string;
let proj: string;
let globalBin: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "skewcache-r2test-"));
  proj = path.join(root, "repo", "app");
  globalBin = path.join(root, "global");
  fs.mkdirSync(proj, { recursive: true });
  process.chdir(proj);
  process.env.PATH = globalBin;
});
afterEach(() => {
  process.env.PATH = origPath;
  process.chdir(os.tmpdir());
  fs.rmSync(root, { recursive: true, force: true });
});

const ext = process.platform === "win32" ? ".cmd" : "";
function install(dir: string, ...names: string[]) {
  fs.mkdirSync(dir, { recursive: true });
  for (const name of names) fs.writeFileSync(path.join(dir, name + ext), "", { mode: 0o755 });
}
const localBin = (dir: string) => path.join(dir, "node_modules", ".bin");

test("uses whichever CLI is installed", () => {
  install(localBin(proj), "wrangler");
  assert.equal(findCli(), "wrangler");
  fs.rmSync(localBin(proj), { recursive: true });
  install(localBin(proj), "cf", "cloudflare");
  assert.equal(findCli(), "cf");
});

test("a project install beats a global one", () => {
  install(globalBin, "cf", "cloudflare");
  assert.equal(findCli(), "cf");
  install(localBin(path.dirname(proj)), "wrangler");
  assert.equal(findCli(), "wrangler", "found in a parent directory");
  install(localBin(proj), "cf", "cloudflare");
  assert.equal(findCli(), "cf", "nearest directory wins");
});

test("with both side by side, an unmigrated wrangler project uses wrangler", () => {
  install(localBin(proj), "cf", "cloudflare", "wrangler");
  assert.equal(findCli(), "cf");
  fs.writeFileSync("wrangler.jsonc", "{}");
  assert.equal(findCli(), "wrangler");
  fs.writeFileSync("cloudflare.config.ts", "");
  assert.equal(findCli(), "cf");
});

test("the Cloud Foundry CLI is not mistaken for cf", () => {
  install(globalBin, "cf");
  assert.equal(findCli(), undefined);
});

test("with neither installed, storage operations fail with a hint", async () => {
  const { storage } = await resolveConfig({ name: "app" });
  await assert.rejects(storage.get("x"), /neither cf nor wrangler is installed/);
  await assert.rejects(storage.put("x"), /neither cf nor wrangler is installed/);
});

test("config can name the CLI to use, overriding detection", async (t) => {
  install(localBin(proj), "cf", "cloudflare", "wrangler");
  const messages: string[] = [];
  t.mock.method(console, "info", (msg: string) => messages.push(msg));
  setVerbose(true);
  t.after(() => setVerbose(false));
  for (const storage of ["wrangler", "cf"]) {
    fs.writeFileSync("cfg.json", JSON.stringify({ name: "app", storage }));
    await resolveConfig({ config: "cfg.json" });
    assert.equal(messages.pop(), `Using ${storage} to access R2`);
  }
});

test("a named CLI that is not installed fails instead of falling back", async () => {
  install(localBin(proj), "wrangler");
  fs.writeFileSync("cfg.json", '{ "name": "app", "storage": "cf" }');
  const { storage } = await resolveConfig({ config: "cfg.json" });
  await assert.rejects(storage.get("x"), /^Error: cf is not installed; try `npm install -D cf`$/);
});

test("an unknown storage name is rejected", async () => {
  fs.writeFileSync("cfg.json", '{ "name": "app", "storage": "s3" }');
  await assert.rejects(resolveConfig({ config: "cfg.json" }), /expected "cf", "wrangler", or a function/);
});
