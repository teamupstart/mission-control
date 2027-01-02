// `mctl plugin`: `check` reads a folder with the daemon's own code and calls nothing; `add` calls
// the one route an agent may use. The daemon here is a recorded fetch. The real route, and what
// it refuses, is in ui-plugin-routes.test.ts.
import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { beforeEach } from "node:test";
import { runCli } from "../src/cli/index.ts";
import type { CliIo } from "../src/cli/commands/index.ts";
import { pluginManifestText, writeFiles, writePluginFolder } from "./helpers/ui-plugin-folder.ts";
import { tempDir } from "./temp-root.mjs";

let root = "";
beforeEach(() => { root = writePluginFolder(join(realpathSync(tempDir("mctl-plugin-")), "acme-board")); });

async function mctl(args: string[], answer?: () => Promise<Response>) {
  let stdout = "";
  let stderr = "";
  const calls: Array<{ url: string; method?: string; body: unknown; sentAs?: string }> = [];
  const io: CliIo = {
    stdout: (text) => { stdout += text; },
    stderr: (text) => { stderr += text; },
    env: { MISSION_API_TOKEN: "machine", MISSION_PORT: "7317" },
    cwd: dirname(root),
    stdinIsTty: false,
    fetch: async (url, init) => {
      calls.push({ url, method: init?.method, body: JSON.parse(String(init?.body)), sentAs: new Headers(init?.headers).get("x-harness-token") ?? undefined });
      if (!answer) throw new Error("fetch failed");
      return answer();
    },
  };
  const code = await runCli(["plugin", ...args], io);
  return { code, stdout, stderr, calls };
}
const json = (body: unknown, status = 200) => async () => Response.json(body, { status });

test("check describes a good folder and never calls the daemon", async () => {
  writeFiles(root, { "mcp.json": "{}" });
  const good = await mctl(["check", "acme-board"]);
  assert.equal(good.code, 0, good.stderr);
  assert.match(good.stdout, /^Acme Board 1\.0\.0 can be added\n/);
  assert.match(good.stdout, /Adds: a board, a page called Stats, background work/);
  assert.match(good.stdout, /Notes:\n {2}Included, not used by this version: MCP servers \(mcp\.json\)\n/);
  assert.deepEqual(good.calls, []);

  const machine = JSON.parse((await mctl(["check", root, "--json"])).stdout);
  assert.equal(machine.ok, true);
  assert.match(machine.fingerprint, /^[0-9a-f]{64}$/);
  assert.equal(machine.files, 5);
});

test("check says every reason a folder cannot be added", async () => {
  writeFiles(root, { "plugin.json": pluginManifestText().replace('"api": 1', '"api": 2').replace('"isolated"', '"full"') });
  const bad = await mctl(["check", root]);
  assert.equal(bad.code, 1);
  assert.equal(bad.stdout, "");
  assert.match(bad.stderr, /plugin API "2"/);
  assert.match(bad.stderr, /access "full"/);
  assert.equal(JSON.parse((await mctl(["check", root, "--json"])).stdout).problems.length, 2);
  const missing = await mctl(["check", "nowhere"]);
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /There is no folder at /);
});

test("add sends the full path with the token and says the operator must approve", async () => {
  const added = await mctl(["add", "acme-board"], json({ plugin: { name: "Acme Board" }, waiting: true }));
  assert.equal(added.code, 0, added.stderr);
  assert.match(added.stdout, /It does nothing until you approve it in Settings > Plugins in the desktop app/);
  assert.deepEqual(added.calls, [{ url: "http://127.0.0.1:7317/mcp/plugins", method: "POST", body: { path: root }, sentAs: "machine" }]);
  const same = await mctl(["add", root], json({ plugin: { name: "Acme Board" }, waiting: false }));
  assert.match(same.stdout, /already approved, and these are the same files/);
});

test("add explains a refusal, a switched-off preview and a daemon that is not there", async () => {
  const refused = await mctl(["add", root], json({ error: "a b", problems: ["a", "b"] }, 400));
  assert.equal(refused.code, 1);
  assert.equal(refused.stderr, "mctl plugin: the plugin was not added\n  a\n  b\n");
  const off = await mctl(["add", root], json({ error: "This feature is disabled.", feature: "plugins" }, 404));
  assert.equal(off.code, 1);
  assert.match(off.stderr, /Turn Plugins on in Settings > Feature flags\n$/);
  const down = await mctl(["add", root]);
  assert.equal(down.code, 1);
  assert.match(down.stderr, /is the Mission Control daemon running\?/);
  // With --json every failure is still one JSON object, and nothing else.
  for (const [answer, problem] of [
    [json({ error: "This feature is disabled.", feature: "plugins" }, 404), /Turn Plugins on in Settings > Feature flags$/],
    [undefined, /is the Mission Control daemon running\?/],
  ] as const) {
    const failed = await mctl(["add", root, "--json"], answer);
    assert.equal(failed.code, 1);
    assert.equal(failed.stderr, "");
    const reply = JSON.parse(failed.stdout) as { ok: boolean; problems: string[] };
    assert.equal(reply.ok, false);
    assert.match(reply.problems.join(), problem);
  }
});

test("anything else is a usage error, and there is no way to approve from here", async () => {
  for (const args of [[], ["approve", root], ["enable", root], ["remove", root], ["add"], ["check", root, root], ["check", root, "--approve"]]) {
    const result = await mctl(args);
    assert.equal(result.code, 2, args.join(" "));
    assert.match(result.stderr, /usage: mctl plugin <check \| add> <folder \| link>/);
    assert.deepEqual(result.calls, []);
  }
});
