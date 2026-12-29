// Exercises the skewcache command end-to-end against the real cf and wrangler
// CLIs in local mode (--local), which round-trips objects through their
// simulated R2 storage under .cloudflare/state and .wrangler/state. Those CLIs
// take seconds per call, so anything that doesn't need them belongs in the unit
// tests.

import { describe, test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import spawn, { SubprocessError } from "nano-spawn";

const pkgDir = path.dirname(fileURLToPath(import.meta.url));
const cli = path.join(pkgDir, "main.ts");
const binDir = path.join(pkgDir, "node_modules", ".bin");

// Create a temp project in which skewcache finds only the given tool.
function setUp(t: TestContext, tool: "cloudflare" | "wrangler") {
  const proj = fs.mkdtempSync(path.join(os.tmpdir(), "skewcache-itest-"));
  t.after(() => fs.rmSync(proj, { recursive: true, force: true }));

  // The test project has no dependencies of its own, so the spawned skewcache
  // looks for cf and wrangler on PATH. Put just the one under test there.
  const toolDir = path.join(proj, "bin");
  fs.mkdirSync(toolDir);
  fs.symlinkSync(path.join(binDir, tool), path.join(toolDir, tool));
  if (tool === "cloudflare") {
    // cf's local mode only works inside a cf project.
    fs.writeFileSync(
      path.join(proj, "cloudflare.config.ts"),
      'export default { worker: { name: "itest", compatibilityDate: "2026-12-01" } };\n',
    );
  }

  // Mimics zx's nothrow mode: a failed run resolves to the SubprocessError,
  // which carries the same stdout/stderr/exitCode fields as a success.
  const run = async (...args: string[]) => {
    try {
      const result = await spawn("node", [cli, ...args, "--local"], {
        cwd: proj,
        env: { PATH: `${toolDir}${path.delimiter}${process.env.PATH}` },
      });
      return { ...result, exitCode: 0 };
    } catch (err) {
      if (err instanceof SubprocessError) return err;
      throw err;
    }
  };

  fs.writeFileSync(path.join(proj, "package.json"), '{ "name": "skewcache-itest", "type": "module" }\n');
  const makeBuild = (rev: number) => {
    fs.rmSync(path.join(proj, "dist"), { recursive: true, force: true });
    fs.mkdirSync(path.join(proj, "dist", `r.${rev}`), { recursive: true });
    fs.writeFileSync(path.join(proj, "dist", `r.${rev}`, "app.js"), `asset-v${rev}\n`);
  };

  return { proj, run, makeBuild };
}

const testDeploys = (tool: "cloudflare" | "wrangler") => async (t: TestContext) => {
  const { proj, run, makeBuild } = setUp(t, tool);

  await t.test("deploy 1: starts with empty cache, uploads r.1", async () => {
    makeBuild(1);
    const pre = await run("predeploy");
    assert.equal(pre.exitCode, 0, pre.stderr);
    assert.match(pre.stderr, /starting with empty skewcache/);
    assert.doesNotMatch(pre.stderr, /Restoring recent skew revisions/, "quiet by default: no step headers");
    assert.doesNotMatch(pre.stderr, /wrangler|cloudflare/i, "quiet by default: no CLI output");

    const post = await run("postdeploy");
    assert.equal(post.exitCode, 0, post.stderr);
    assert.ok(!fs.existsSync(path.join(proj, ".deploytmp")), ".deploytmp cleaned up");
    assert.ok(fs.existsSync(path.join(proj, `.${tool}`, "state")), `archive stored by ${tool}`);
  });

  await t.test("deploy 2: fetches the cache and restores r.1 alongside r.2", async () => {
    makeBuild(2);
    const pre = await run("predeploy", "--verbose");
    assert.equal(pre.exitCode, 0, pre.stderr);
    assert.match(pre.stdout, /Restoring recent skew revisions/, "verbose shows step headers");
    assert.match(pre.stdout, /restoring \^\d{8}-r\.1 -> dist\/r\.1/, "r.1 is marked newest");
    assert.equal(
      fs.readFileSync(path.join(proj, "dist", "r.1", "app.js"), "utf8"),
      "asset-v1\n",
    );

    const post = await run("postdeploy");
    assert.equal(post.exitCode, 0, post.stderr);
  });

  await t.test("deploy 3: cache now carries both r.1 and r.2", async () => {
    makeBuild(3);
    const pre = await run("predeploy");
    assert.equal(pre.exitCode, 0, pre.stderr);
    for (const rev of [1, 2, 3]) {
      assert.ok(fs.existsSync(path.join(proj, "dist", `r.${rev}`)), `dist/r.${rev} present`);
    }
    // Exactly one entry carries the "^" newest marker: the fresh build.
    const marked = fs
      .readdirSync(path.join(proj, ".deploytmp", "skewcache"))
      .filter((n) => n.startsWith("^"));
    assert.equal(marked.length, 1);
    assert.match(marked[0], /^\^\d{8}-r\.3$/);

    const post = await run("postdeploy");
    assert.equal(post.exitCode, 0, post.stderr);
  });
};

describe("skewcache", { concurrency: true }, () => {
  test("round-trips revisions through cf's local R2", testDeploys("cloudflare"));
  test("round-trips revisions through wrangler's local R2", testDeploys("wrangler"));

  test("reports a fatal error in one line and exits 1", async (t) => {
    const { proj, run } = setUp(t, "wrangler");
    fs.mkdirSync(path.join(proj, "dist", "r.7"), { recursive: true });
    const pre = await run("predeploy");
    assert.equal(pre.exitCode, 1);
    assert.match(pre.stderr, /^.*error:.* dist\/r\.7\/ contains no files$/);
  });
});
