import assert from "node:assert/strict";
import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { listFactoryModels, probeFactorySession, withFactorySession } from "../src/server/factory-sdk.ts";
import { tempDir } from "./temp-root.mjs";

const testKey = "synthetic-factory-key";
const framingFailures = [
  "an oversized incomplete response",
  "an oversized multibyte frame",
  "malformed JSON",
  "an unsolicited permission request",
  "no response",
] as const;

type FixtureMode = "success" | "vendor-error" | "unsupported-protocol" | "catalog-credential-echo" | "text-credential-echo" | "wrong-cwd" | "wrong-initial-cwd" | "lost-turn" | "ack-only" | "stuck-turn"
  | "reported-worktree" | "reload-fallback" | "effort-fallback" | "missing-settings"
  | "oversized-supported-efforts" | "oversized-disabled-efforts" | typeof framingFailures[number];

const fixtureSessionId = "factory-fixture-session";
const fixtureModels = [
  {
    id: "fixture-model", displayName: "Fixture Model",
    supportedReasoningEfforts: ["low", "medium", "high"], disabledReasoningEfforts: ["medium"],
  },
  {
    id: "custom:fixture-model-0", displayName: "Custom Fixture Model", supportedReasoningEfforts: ["none"],
  },
  { id: "fixture-disabled", displayName: "Disabled Fixture Model", disabled: true },
  { id: "fixture-legacy", displayName: "Fixture Model Without Effort Metadata" },
];

async function fixture(mode: FixtureMode) {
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
assert.equal(process.env.FACTORY_DROID_AUTO_UPDATE_ENABLED, "false");
assert.equal(process.env.FACTORY_REQUIRE_FOLDER_TRUST, "1");
assert.equal(process.cwd(), ${JSON.stringify(cwd)});
assert.deepEqual(process.argv.slice(2), [
  "exec", "--input-format", "stream-jsonrpc", "--output-format", "stream-jsonrpc",
]);

const mode = ${JSON.stringify(mode)};
const sessionId = ${JSON.stringify(fixtureSessionId)};
const session = { messages: [] };
const defaults = { modelId: "fixture-model", reasoningEffort: "low" };
let settings = defaults;
let initialized = false;
let boundId = sessionId;
const models = ${JSON.stringify(fixtureModels)};
if (mode === "oversized-supported-efforts") models[0].supportedReasoningEfforts = Array(65).fill("low");
if (mode === "oversized-disabled-efforts") models[0].disabledReasoningEfforts = Array(65).fill("medium");

createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params, factoryApiVersion, factoryProtocolVersion } = JSON.parse(line);
  assert.equal(factoryApiVersion, "1.0.0");
  assert.equal(factoryProtocolVersion, "1.406.0");
  const envelope = { type: "response", jsonrpc: "2.0", id, factoryApiVersion, factoryProtocolVersion: "1.473.0" };
  assert.ok(!line.includes(process.env.FACTORY_API_KEY));
  appendFileSync(${JSON.stringify(tracePath)}, JSON.stringify({ method, params, pid: process.pid }) + "\\n");
  switch (mode) {
    case "an oversized incomplete response":
      process.stdout.write("x".repeat(1024 * 1024 + 1));
      return;
    case "an oversized multibyte frame":
      console.log(JSON.stringify({ ...envelope, result: "é".repeat(600_000) }));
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
  if (mode === "vendor-error" || mode === "unsupported-protocol") {
    console.error(process.env.FACTORY_API_KEY);
    console.log(JSON.stringify({ ...envelope, error: {
      code: mode === "vendor-error" ? -32603 : -32601, message: process.env.FACTORY_API_KEY,
    } }));
    return;
  }
  let result;
  switch (method) {
    case "droid.list_models":
      console.log(JSON.stringify({ ...envelope, id: "another-request", result: { models: [] } }));
      console.log(JSON.stringify({ jsonrpc: "2.0", method: "droid.session_notification", params: {} }));
      result = { models: mode === "catalog-credential-echo" ? [{ ...models[0], displayName: process.env.FACTORY_API_KEY }] : models };
      break;
    case "droid.initialize_session": {
      initialized = true;
      if (params.sessionId) {
        assert.equal(params.autonomyLevel, "off");
        boundId = params.sessionId;
      }
      assert.equal(params.cwd, process.cwd());
      assert.equal(params.autoRejectPermissionRequests, true);
      const model = models.find(({ id }) => id === (params.modelId ?? defaults.modelId));
      settings = {
        modelId: model?.id ?? defaults.modelId,
        reasoningEffort: mode === "effort-fallback" ? defaults.reasoningEffort
          : params.reasoningEffort ?? model?.supportedReasoningEfforts?.[0] ?? defaults.reasoningEffort,
      };
      result = {
        sessionId: boundId, session, settings: { ...settings, autonomyLevel: "off" },
        worktree: mode === "reported-worktree" ? { path: process.cwd() } : undefined,
      };
      break;
    }
    case "droid.load_session":
      assert.ok(params.sessionId === boundId || /^[0-9a-f-]{36}$/.test(params.sessionId));
      assert.equal(params.autoRejectPermissionRequests, true);
      assert.equal(params.loadAllMessages, false);
      assert.equal(params.messageLimit, 1);
      assert.equal(params.maxBytes, 512 * 1024);
      result = {
        session,
        settings: mode === "missing-settings" ? undefined : { ...(mode === "reload-fallback" ? defaults : settings), autonomyLevel: "off" },
        cwd: mode === "wrong-cwd" || (initialized && mode === "wrong-initial-cwd") ? process.env.HOME : process.cwd(),
      };
      break;
    case "droid.add_user_message": {
      assert.equal(params.queuePlacement, "end_of_turn");
      assert.ok(params.messageId);
      const notify = (notification, session = sessionId) => console.log(JSON.stringify({
        jsonrpc: "2.0", method: "droid.session_notification", params: { sessionId: session, notification },
      }));
      const complete = (reason, turnId = params.messageId) => ({
        type: "agent_turn_completed", reason, turnId,
      });
      const delta = (textDelta) => ({
        type: "assistant_text_delta", messageId: "assistant-" + params.messageId, blockIndex: 0, textDelta,
      });
      notify(delta("foreign"), "another-session");
      notify(complete("error", "older-turn"));
      if (mode === "text-credential-echo") {
        notify(delta(process.env.FACTORY_API_KEY));
        return;
      }
      notify(delta("reply to " + params.text));
      if (mode === "ack-only" || mode === "stuck-turn") {
        // A stuck turn keeps the process alive even after stdin closes.
        if (mode === "stuck-turn") setInterval(() => {}, 60_000);
        console.log(JSON.stringify({ ...envelope, result: {} }));
        notify(delta("acknowledged"));
        return;
      }
      if (mode === "lost-turn") {
        process.stdout.write(JSON.stringify({ ...envelope, result: {} }) + "\\n", () => process.exit(0));
        return;
      }
      notify(complete(params.text === "cancel" ? "cancelled" : params.text === "error" ? "error" : "completed"));
      notify(delta("late"));
      result = {};
      break;
    }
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
    async calls(): Promise<Array<{ method: string; params: Record<string, unknown>; pid: number }>> {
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
  assert.deepEqual(models, fixtureModels);
  await probeFactorySession(options);
  const requests = await calls();
  assert.deepEqual(requests.map(({ method }) => method), [
    "droid.list_models",
    "droid.initialize_session", "droid.load_session", "droid.close_session",
    "droid.load_session", "droid.close_session",
  ]);
  const children = new Set(requests.map(({ pid }) => pid));
  assert.equal(children.size, 3);
  for (const { params } of requests) {
    assert.equal(Object.hasOwn(params, "modelId"), false);
    assert.equal(Object.hasOwn(params, "reasoningEffort"), false);
  }
  for (const pid of children) assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
});

test("selects and verifies a catalog model and reasoning effort in the same child before sending a turn", async () => {
  const { options, calls } = await fixture("reported-worktree");
  const outcome = await withFactorySession({ ...options, model: "fixture-model", reasoningEffort: "high" },
    ({ sendText }) => sendText("offline turn"));
  assert.equal(outcome, "completed");
  const requests = await calls();
  assert.deepEqual(requests.map(({ method }) => method), [
    "droid.list_models", "droid.initialize_session", "droid.add_user_message", "droid.close_session",
  ]);
  assert.deepEqual(requests[1]?.params, {
    machineId: "default", cwd: options.cwd, autoRejectPermissionRequests: true, disableBuiltinSkills: true,
    modelId: "fixture-model", reasoningEffort: "high",
  });
  assert.equal(new Set(requests.map(({ pid }) => pid)).size, 1);
});

test("allows a model-only catalog custom ID and an effort-only selection on Droid's default model", async () => {
  const { options, calls } = await fixture("success");
  assert.equal(await withFactorySession({ ...options, model: "custom:fixture-model-0" }, async ({ id }) => id), fixtureSessionId);
  assert.equal(await withFactorySession({ ...options, reasoningEffort: "high" }, async ({ id }) => id), fixtureSessionId);
  const initializations = (await calls()).filter(({ method }) => method === "droid.initialize_session");
  assert.deepEqual(initializations.map(({ params }) => [params.modelId, params.reasoningEffort]), [
    ["custom:fixture-model-0", undefined], [undefined, "high"],
  ]);
});

test("rejects unavailable model IDs and reasoning efforts without opening a session", async (t) => {
  const unavailable = [
    { model: "" },
    { model: "FIXTURE-MODEL" },
    { model: "custom:unknown" },
    { model: "fixture-disabled" },
    { model: "fixture-legacy", reasoningEffort: "low" },
    { model: "fixture-model", reasoningEffort: "max" },
    { model: "fixture-model", reasoningEffort: "medium" },
  ];
  for (const selection of unavailable) {
    await t.test(JSON.stringify(selection), async () => {
      const { options, calls } = await fixture("success");
      let entered = false;
      await assert.rejects(withFactorySession({ ...options, ...selection }, async () => { entered = true; }),
        /unavailable/);
      assert.equal(entered, false);
      const requests = await calls();
      assert.deepEqual(requests.map(({ method }) => method), ["droid.list_models"]);
      for (const { pid } of requests) assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
    });
  }
});

test("checks an effort-only selection against the effective model's policy", async () => {
  const { options, calls } = await fixture("success");
  let entered = false;
  await assert.rejects(withFactorySession({ ...options, reasoningEffort: "medium" }, async () => { entered = true; }),
    /The selected reasoning effort is unavailable for the Factory model/);
  assert.equal(entered, false);
  assert.deepEqual((await calls()).map(({ method }) => method), [
    "droid.list_models", "droid.initialize_session", "droid.load_session", "droid.close_session",
  ]);
});

test("rejects oversized supported or disabled effort lists from Droid", async (t) => {
  for (const mode of ["oversized-supported-efforts", "oversized-disabled-efforts"] as const) {
    await t.test(mode, async () => {
      const { options, calls } = await fixture(mode);
      await assert.rejects(listFactoryModels(options), /Factory model discovery failed/);
      assert.deepEqual((await calls()).map(({ method }) => method), ["droid.list_models"]);
    });
  }
});

test("rejects missing or changed settings in the session that would run the turn", async (t) => {
  for (const mode of ["reload-fallback", "effort-fallback", "missing-settings"] as const) {
    await t.test(mode, async () => {
      const { options, calls } = await fixture(mode);
      let entered = false;
      await assert.rejects(withFactorySession({ ...options, model: "custom:fixture-model-0", reasoningEffort: "none" },
        async () => { entered = true; }), /Droid did not confirm the requested Factory model settings/);
      assert.equal(entered, false);
      const requests = await calls();
      assert.deepEqual(requests.map(({ method }) => method), [
        "droid.list_models", "droid.initialize_session", "droid.load_session", "droid.close_session",
      ]);
    });
  }
});

test("refuses to report probe success when Droid omits the effective settings", async () => {
  const { options } = await fixture("missing-settings");
  await assert.rejects(probeFactorySession(options), /Factory session creation or operation failed/);
});

test("checks explicit pins on resume without changing the stored session settings", async () => {
  const { options, calls } = await fixture("success");
  const resume = { ...options, resumeId: fixtureSessionId, model: "fixture-model" };
  const restored = await withFactorySession({ ...resume, reasoningEffort: "low" }, async ({ id }) => id);
  assert.equal(restored, fixtureSessionId);
  let entered = false;
  await assert.rejects(withFactorySession({ ...resume, reasoningEffort: "high" }, async () => { entered = true; }),
    /Droid did not confirm the requested Factory model settings/);
  assert.equal(entered, false);
  const requests = await calls();
  assert.deepEqual(requests.map(({ method }) => method), [
    "droid.list_models", "droid.load_session", "droid.close_session",
    "droid.list_models", "droid.load_session", "droid.close_session",
  ]);
  for (const { params } of requests.filter(({ method }) => method === "droid.load_session")) {
    assert.deepEqual(params, {
      sessionId: fixtureSessionId, autoRejectPermissionRequests: true, disableBuiltinSkills: true,
      loadAllMessages: false, messageLimit: 1, maxBytes: 512 * 1024,
    });
  }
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

test("reports an incompatible request using only the stable code", async () => {
  const { options } = await fixture("unsupported-protocol");
  await assert.rejects(listFactoryModels(options), { code: "protocol", message: /Check CLI compatibility/ });
});

test("refuses a credential echoed in a successful catalog or in a text notification", async () => {
  const catalog = await fixture("catalog-credential-echo");
  await assert.rejects(listFactoryModels(catalog.options), /Factory model discovery failed/);
  const turn = await fixture("text-credential-echo");
  let deltas = 0;
  await assert.rejects(withFactorySession(turn.options, async ({ sendText }) => {
    await assert.rejects(sendText("test", { onText: () => { deltas += 1; } }), /without a confirmed result/);
  }), /Factory session creation or operation failed/);
  assert.equal(deltas, 0);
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
    "droid.initialize_session", "droid.load_session", "droid.close_session",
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
    "droid.initialize_session", "droid.load_session", "droid.close_session",
  ]);
  for (const { pid } of requests) assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
});

test("streams serial Factory turns and correlates each completion with its request", async () => {
  const { options, calls } = await fixture("success");
  const deltas: Array<{ messageId: string; blockIndex: number; text: string }> = [];
  await withFactorySession(options, async ({ sendText }) => {
    const onText = (delta: typeof deltas[number]) => { deltas.push(delta); };
    const first = sendText("first", { onText });
    await assert.rejects(sendText("concurrent"), /already running/);
    assert.equal(await first, "completed");
    assert.equal(await sendText("cancel", { onText }), "interrupted");
    assert.equal(await sendText("error"), "failed");
  });
  assert.deepEqual(deltas.map(({ blockIndex, text }) => [blockIndex, text]), [
    [0, "reply to first"],
    [0, "reply to cancel"],
  ]);
  assert.notEqual(deltas[0]?.messageId, deltas[1]?.messageId);
  const requests = await calls();
  assert.deepEqual(requests.map(({ method }) => method), [
    "droid.initialize_session", "droid.load_session", "droid.add_user_message", "droid.add_user_message",
    "droid.add_user_message", "droid.close_session",
  ]);
  assert.equal(new Set(requests.map(({ pid }) => pid)).size, 1);
});

test("fails an accepted Factory turn when the process exits without its completion", async () => {
  const { options, calls } = await fixture("lost-turn");
  let partial: string | undefined;
  let turnError: Error | undefined;
  await assert.rejects(
    withFactorySession(options, async ({ sendText }) => {
      // A close_session failure in the session's cleanup would mask a rejection thrown here.
      await sendText("first", { onText: ({ text }) => { partial = text; } }).then(
        () => assert.fail("sendText resolved without a confirmed result"),
        (error: Error) => { turnError = error; },
      );
    }),
    /Factory session creation or operation failed/,
  );
  assert.match(turnError?.message ?? "", /without a confirmed result/);
  assert.equal(partial, "reply to first");
  const turn = (await calls()).find(({ method }) => method === "droid.add_user_message");
  assert.ok(turn);
  assert.throws(() => process.kill(turn.pid, 0), { code: "ESRCH" });
});

test("retires an acknowledged Factory turn that outlives its deadline", async (t) => {
  const { options, calls } = await fixture("ack-only");
  let turnError: Error | undefined;
  let refusal: Error | undefined;
  await assert.rejects(withFactorySession(options, async ({ sendText }) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    let acknowledged!: () => void;
    const seen = new Promise<void>((resolve) => { acknowledged = resolve; });
    const turn = sendText("first", {
      onText: ({ text }) => { if (text === "acknowledged") acknowledged(); },
    }).then(
      () => assert.fail("sendText resolved without a confirmed result"),
      (error: Error) => { turnError = error; },
    );
    // The fixture writes this delta after the acknowledgment, so the turn is accepted.
    await seen;
    t.mock.timers.tick(5 * 60_000);
    await turn;
    await sendText("after timeout").then(
      () => assert.fail("a retired session accepted another turn"),
      (error: Error) => { refusal = error; },
    );
  }), { code: "turn-timeout" });
  assert.match(turnError?.message ?? "", /timed out without a confirmed result/);
  assert.match(refusal?.message ?? "", /cannot start/);
  const requests = await calls();
  assert.deepEqual(requests.map(({ method }) => method), [
    "droid.initialize_session", "droid.load_session", "droid.add_user_message",
  ]);
  for (const { pid } of requests) assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
});

test("aborting a Factory turn stops a stuck process before the callback returns", async () => {
  const { options, calls } = await fixture("stuck-turn");
  const abort = new AbortController();
  let exitError: unknown;
  await assert.rejects(withFactorySession(options, async ({ sendText }) => {
    await assert.rejects(
      sendText("first", {
        signal: abort.signal,
        onText: ({ text }) => { if (text === "acknowledged") abort.abort(); },
      }),
      /without a confirmed result/,
    );
    await assert.rejects(sendText("after abort"), /cannot start/);
    const [request] = await calls();
    assert.ok(request);
    const deadline = performance.now() + 5_000;
    while (performance.now() < deadline) {
      try {
        process.kill(request.pid, 0);
      } catch (error) {
        exitError = error;
        break;
      }
      await delay(25);
    }
  }), /Factory session creation or operation failed/);
  assert.equal((exitError as NodeJS.ErrnoException | undefined)?.code, "ESRCH", "Droid should exit before the callback returns");
  const requests = await calls();
  assert.deepEqual(requests.map(({ method }) => method), [
    "droid.initialize_session", "droid.load_session", "droid.add_user_message",
  ]);
  for (const { pid } of requests) assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
});

for (const mode of framingFailures) {
  test(`rejects ${mode} and closes the Droid child`, async () => {
    const { options, calls } = await fixture(mode);
    const expected = mode.startsWith("an oversized") ? /exceeded the stream frame limit/ : /Factory model discovery failed/;
    await assert.rejects(listFactoryModels(options), expected);
    const [request] = await calls();
    assert.ok(request);
    assert.throws(() => process.kill(request.pid, 0), { code: "ESRCH" });
  });
}
