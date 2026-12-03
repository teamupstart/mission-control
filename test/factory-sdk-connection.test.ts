import assert from "node:assert/strict";
import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { listFactoryModels, probeFactorySession, withFactorySession } from "../src/server/factory-sdk.ts";
import { tempDir } from "./temp-root.mjs";

const testKey = "synthetic-factory-key";
const framingFailures = [
  "an oversized incomplete response",
  "malformed JSON",
  "an unsolicited permission request",
  "no response",
] as const;

async function fixture(mode: "success" | "vendor-error" | "wrong-cwd" | "wrong-initial-cwd" | typeof framingFailures[number]) {
  const root = await realpath(tempDir("factory-sdk-"));
  const cwd = join(root, "checkout");
  const home = join(root, "home");
  const executable = join(root, "droid");
  const tracePath = join(root, "calls.jsonl");
  await Promise.all([mkdir(cwd), mkdir(home)]);
  await writeFile(executable, `#!${process.execPath}
const assert = require("node:assert/strict");
const { appendFileSync } = require("node:fs");
const { createInterface } = require("node:readline");

assert.equal(process.env.FACTORY_API_KEY, ${JSON.stringify(testKey)});
assert.equal(process.env.HOME, ${JSON.stringify(home)});
assert.equal(process.env.MISSION_FACTORY_FIXTURE_SECRET, undefined);
assert.equal(process.cwd(), ${JSON.stringify(cwd)});
assert.deepEqual(process.argv.slice(2), [
  "exec", "--input-format", "stream-jsonrpc", "--output-format", "stream-jsonrpc",
]);

const mode = ${JSON.stringify(mode)};
const sessionId = "factory-fixture-session";
const session = { messages: [] };
const settings = { modelId: "fixture-model", reasoningEffort: "low" };
const models = [{
  id: "fixture-model", displayName: "Fixture Model", shortDisplayName: "Fixture",
  modelProvider: "anthropic", supportedReasoningEfforts: ["low"], defaultReasoningEffort: "low",
}];

createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params, factoryApiVersion, factoryProtocolVersion } = JSON.parse(line);
  assert.equal(factoryApiVersion, "1.0.0");
  const envelope = { type: "response", jsonrpc: "2.0", id, factoryApiVersion, factoryProtocolVersion };
  assert.ok(!line.includes(process.env.FACTORY_API_KEY));
  appendFileSync(${JSON.stringify(tracePath)}, JSON.stringify({ method, params, pid: process.pid }) + "\\n");
  switch (mode) {
    case "an oversized incomplete response":
      process.stdout.write("x".repeat(1024 * 1024 + 1));
      return;
    case "malformed JSON":
      console.log("{");
      return;
    case "an unsolicited permission request":
      console.log(JSON.stringify({ ...envelope, id: "permission-request", type: "request",
        method: "droid.request_permission", params: {} }));
      return;
    case "no response":
      // Stay alive after stdin closes to exercise the forced cleanup path.
      setInterval(() => {}, 60_000);
      return;
  }
  if (mode === "vendor-error") {
    console.log(JSON.stringify({ ...envelope, error: {
      code: -32603, message: process.env.FACTORY_API_KEY,
    } }));
    return;
  }
  let result;
  switch (method) {
    case "droid.list_models":
      console.log(JSON.stringify({ ...envelope, id: "another-request", result: { models: [] } }));
      console.log(JSON.stringify({ jsonrpc: "2.0", method: "droid.session_notification", params: {} }));
      result = { models };
      break;
    case "droid.initialize_session":
      assert.equal(params.cwd, process.cwd());
      assert.equal(params.autoRejectPermissionRequests, true);
      result = { sessionId, session, settings };
      break;
    case "droid.load_session":
      assert.equal(params.sessionId, sessionId);
      assert.equal(params.autoRejectPermissionRequests, true);
      result = { session, settings, cwd: mode === "wrong-cwd" ? process.env.HOME : process.cwd() };
      break;
    case "droid.change_working_directory":
      assert.equal(params.workingDirectory, process.cwd());
      result = { resolvedPath: mode === "wrong-initial-cwd" ? process.env.HOME : process.cwd() };
      break;
    case "droid.close_session":
      result = {};
      break;
    default:
      assert.fail("Unexpected Droid method " + method);
  }
  console.log(JSON.stringify({ ...envelope, result }));
});
`, { mode: 0o700 });
  return {
    options: { cwd, home, executable, apiKey: testKey },
    async calls(): Promise<Array<{ method: string; pid: number }>> {
      const raw = await readFile(tracePath, "utf8");
      return raw.trim().split("\n").map((line) => JSON.parse(line));
    },
  };
}

test("discovers models and opens and resumes through Droid's stdio protocol", async (t) => {
  const before = process.env.MISSION_FACTORY_FIXTURE_SECRET;
  process.env.MISSION_FACTORY_FIXTURE_SECRET = "do-not-inherit";
  t.after(() => {
    if (before === undefined) delete process.env.MISSION_FACTORY_FIXTURE_SECRET;
    else process.env.MISSION_FACTORY_FIXTURE_SECRET = before;
  });
  const { options, calls } = await fixture("success");
  const models = await listFactoryModels(options);
  assert.deepEqual(models.map(({ id }) => id), ["fixture-model"]);
  await probeFactorySession(options);
  const requests = await calls();
  assert.deepEqual(requests.map(({ method }) => method), [
    "droid.list_models",
    "droid.initialize_session", "droid.change_working_directory", "droid.close_session",
    "droid.load_session", "droid.close_session",
  ]);
  const children = new Set(requests.map(({ pid }) => pid));
  assert.equal(children.size, 3);
  for (const pid of children) assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
});

test("refuses missing credentials or executable before talking to Droid", async () => {
  const { options, calls } = await fixture("success");
  await assert.rejects(listFactoryModels({ ...options, apiKey: " " }), /Set FACTORY_API_KEY/);
  await assert.rejects(listFactoryModels({ ...options, executable: `${options.executable}-missing` }), /Droid CLI is unavailable/);
  await assert.rejects(calls(), { code: "ENOENT" });
});

test("reports a vendor failure without including its potentially sensitive details", async () => {
  const { options } = await fixture("vendor-error");
  await assert.rejects(listFactoryModels(options), (error: Error) => {
    assert.equal(error.message, "Factory model discovery failed. Check the Droid CLI version, API key, and network.");
    assert.equal(error.cause, undefined);
    return true;
  });
});

test("rejects a resumed session in another directory and closes its child", async () => {
  const { options, calls } = await fixture("wrong-cwd");
  let entered = false;
  await assert.rejects(
    withFactorySession({ ...options, resumeId: "factory-fixture-session" }, async () => {
      entered = true;
    }),
    /Factory session resume failed or restored a different directory/,
  );
  assert.equal(entered, false);
  const requests = await calls();
  const resumed = requests.find(({ method }) => method === "droid.load_session");
  assert.ok(resumed);
  assert.throws(() => process.kill(resumed.pid, 0), { code: "ESRCH" });
});

test("checks the directory Droid selects when initialization omits the worktree", async () => {
  const { options, calls } = await fixture("wrong-initial-cwd");
  let entered = false;
  await assert.rejects(withFactorySession(options, async () => { entered = true; }), /Factory session creation or operation failed/);
  assert.equal(entered, false);
  const requests = await calls();
  assert.deepEqual(requests.map(({ method }) => method), [
    "droid.initialize_session", "droid.change_working_directory", "droid.close_session",
  ]);
});

test("keeps the verified session alive inside the callback and closes it on failure", async () => {
  const { options, calls } = await fixture("success");
  let observed = false;
  await assert.rejects(
    withFactorySession(options, async ({ id, cwd }) => {
      assert.equal(id, "factory-fixture-session");
      assert.equal(cwd, options.cwd);
      const [opened] = await calls();
      assert.ok(opened);
      assert.doesNotThrow(() => process.kill(opened.pid, 0));
      observed = true;
      throw new Error("callback failed");
    }),
    /Factory session creation or operation failed/,
  );
  assert.ok(observed);
  const requests = await calls();
  assert.deepEqual(requests.map(({ method }) => method), [
    "droid.initialize_session", "droid.change_working_directory", "droid.close_session",
  ]);
  for (const { pid } of requests) assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
});

for (const mode of framingFailures) {
  test(`rejects ${mode} and closes the Droid child`, async () => {
    const { options, calls } = await fixture(mode);
    await assert.rejects(listFactoryModels(options), /Factory model discovery failed/);
    const [request] = await calls();
    assert.ok(request);
    assert.throws(() => process.kill(request.pid, 0), { code: "ESRCH" });
  });
}
