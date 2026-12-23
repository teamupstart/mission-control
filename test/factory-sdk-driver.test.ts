import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmod, copyFile, mkdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createFactorySdk } from "../src/server/factory-droid/sdk.ts";
import { factoryMessages } from "../src/server/factory-droid/transcript.ts";
import type { SdkEvent, SdkLaunchOptions } from "../src/server/harness/types.ts";
import { injectionFingerprint } from "../src/server/injections.ts";
import { failFactoryReplyWrites } from "./helpers/factory-transcript.ts";
import { tempDir } from "./temp-root.mjs";

async function fixture(t: TestContext, mode = "normal") {
  const stateDir = await realpath(tempDir("factory-driver-"));
  const cwd = join(stateDir, mode);
  const binary = join(stateDir, "droid.mjs");
  const key = join(stateDir, "FACTORY_API_KEY");
  await mkdir(cwd);
  await copyFile(new URL("./fixtures/fake-factory-session.mjs", import.meta.url), binary);
  await chmod(binary, 0o700);
  await writeFile(key, "synthetic-droid-test", { mode: 0o600 });
  const owned = new Set<number>();
  const opts: SdkLaunchOptions = {
    cwd, prompt: "", stateHome: join(stateDir, "disposable"), resume: null,
    model: null, effort: null, permissionMode: null, mcp: null, extraDirs: [],
    standingInstructions: "", standingInstructionsPrompt: "",
    workUnitId: "fixture-unit", traceContext: { traceparent: "00-0123456789abcdef0123456789abcdef-0123456789abcdef-01" },
    childOwner: {
      driverInstance: "driver",
      record(pid) {
        owned.add(pid);
        return () => owned.delete(pid);
      },
    },
  };
  const config = { stateDir, binary, enabled: () => true };
  const sdk = createFactorySdk(config);
  async function launch(overrides: Partial<SdkLaunchOptions> = {}) {
    const handle = await sdk.launch({ ...opts, ...overrides });
    t.after(() => handle.stop());
    const stream = handle.events[Symbol.asyncIterator]();
    async function next<K extends SdkEvent["kind"]>(kind: K) {
      const event = await stream.next();
      assert.equal(event.value?.kind, kind);
      return event.value as Extract<SdkEvent, { kind: K }>;
    }
    const bound = await next("bound");
    return { handle, stream, next, bound };
  }
  async function calls() {
    const lines = await readFile(join(cwd, "calls.jsonl"), "utf8");
    return lines.trim().split("\n").map((line): { method: string; text?: string } => JSON.parse(line));
  }
  return { config, key, owned, opts, sdk, launch, calls, cwd };
}

test("binds one owned native Droid, acknowledges before completion, interrupts and takes another turn", async (t) => {
  const { launch, calls, owned, sdk } = await fixture(t);
  const { handle, stream, next, bound } = await launch({ prompt: "hold" });
  assert.ok(bound.pid && owned.has(bound.pid));
  assert.equal(handle.recoveryProcessId, bound.pid);
  assert.equal(bound.modelId, "fixture-model");
  assert.equal(handle.acceptedPromptFingerprint, injectionFingerprint("hold"));
  assert.equal((await next("state")).state, "working");
  assert.equal(await handle.sendIfIdle({ text: "busy" }), null);
  await assert.rejects(handle.send({ text: "busy" }), /busy/);
  assert.equal(sdk.answersRequests, true);
  await assert.rejects(handle.answer("unknown", { kind: "text", text: "yes" }), /no longer current/);
  await Promise.all([handle.interrupt(), handle.interrupt()]);
  assert.equal((await next("turn_done")).usage, null);
  assert.deepEqual(await next("state"), { kind: "state", state: "idle", activity: "Interrupted" });

  await handle.interrupt();
  await assert.rejects(handle.send({ text: "image", images: [{ path: "/missing", mediaType: null }] }), /plain text/);
  assert.equal(await handle.sendIfIdle({ text: "again" }), "started");
  assert.equal((await next("state")).state, "working");
  assert.deepEqual((await next("turn_done")).usage, {
    input: 10, output: 8, cacheRead: 4, cacheWrite: 2, reasoningOutput: 1, costUsd: null, modelId: "fixture-model",
  });
  assert.equal((await next("state")).state, "idle");
  assert.ok(bound.transcriptPath);
  const messages = factoryMessages.initial(bound.transcriptPath).messages;
  assert.deepEqual(messages.map(({ role, text }) => [role, text]), [
    ["user", "hold"], ["assistant", "reply partial"], ["user", "again"], ["assistant", "reply again"],
  ]);
  assert.equal(messages[1]?.tools[0]?.activity?.state, "unconfirmed");
  assert.equal(await handle.send({ text: "error" }), "started");
  assert.equal((await next("state")).state, "working");
  assert.equal((await next("turn_done")).usage, null);
  assert.match((await next("state")).activity ?? "", /failed/);

  await Promise.all([handle.stop(), handle.stop(), handle.runtimeClosed]);
  assert.equal((await next("exited")).resumable, true);
  assert.equal((await stream.next()).done, true);
  assert.equal(owned.size, 0);
  assert.throws(() => process.kill(bound.pid!, 0), { code: "ESRCH" });
  await assert.rejects(handle.sendIfIdle({ text: "too late" }), /closed/);
  assert.deepEqual((await calls()).map((call) => call.method), [
    "droid.initialize_session", "droid.load_session", "droid.add_user_message", "droid.interrupt_session",
    "droid.add_user_message", "droid.add_user_message", "droid.close_session",
  ]);
});

test("a completed turn is reported once when closing retries a failed reply write", { timeout: 15_000 }, async (t) => {
  const { launch } = await fixture(t);
  const { handle, next, bound, stream } = await launch();
  await next("state");
  failFactoryReplyWrites(t, 1);
  assert.equal(await handle.send({ text: "recover" }), "started");
  assert.equal((await next("state")).state, "working");
  assert.equal((await next("turn_done")).usage?.output, 8);
  assert.deepEqual(factoryMessages.initial(bound.transcriptPath!).messages.map(({ text }) => text), ["recover", "reply recover"]);
  assert.deepEqual(await next("state"), { kind: "state", state: "idle", activity: null });
  assert.match((await next("exited")).reason, /recovered a failed transcript write/);
  assert.equal((await stream.next()).done, true);
});

for (const [prompt, activity] of [
  ["model_rate_limited", "Factory rate limited the turn. Wait before retrying."],
  ["hold", "Interrupted"],
] as const) {
  test(`transcript recovery preserves the native activity for ${prompt}`, { timeout: 15_000 }, async (t) => {
    const { launch } = await fixture(t);
    const { handle, next, stream } = await launch();
    await next("state");
    failFactoryReplyWrites(t, 1);
    assert.equal(await handle.send({ text: prompt }), "started");
    assert.equal((await next("state")).state, "working");
    if (prompt === "hold") await handle.interrupt();

    await next("turn_done");
    assert.deepEqual(await next("state"), { kind: "state", state: "idle", activity });
    assert.match((await next("exited")).reason, /recovered a failed transcript write/);
    assert.equal((await stream.next()).done, true);
  });
}

test("a persistent reply write failure exits clearly without reporting completion", { timeout: 15_000 }, async (t) => {
  const { launch } = await fixture(t);
  const { handle, next, bound, stream } = await launch();
  await next("state");
  failFactoryReplyWrites(t, Infinity);
  assert.equal(await handle.send({ text: "cannot persist" }), "started");
  assert.equal((await next("state")).state, "working");
  assert.match((await next("exited")).reason, /could not finish writing its transcript/);
  assert.equal((await stream.next()).done, true);
  const path = bound.transcriptPath!;
  assert.deepEqual(factoryMessages.initial(path).messages.map(({ text }) => text), ["cannot persist"]);
  assert.equal(factoryMessages.live(path), null);
  assert.equal((await readFile(path, "utf8")).trim().split("\n").length, 1);
});

test("binds the selected model and verifies the saved model and effort before resuming", async (t) => {
  const { launch, calls } = await fixture(t);
  const selection = { model: "fixture-pinned", effort: "high" } as const;
  const first = await launch(selection);
  assert.equal(first.bound.modelId, selection.model);
  const resume = first.bound.agentSessionId;
  await first.handle.stop();
  await assert.rejects(launch({ ...selection, resume, effort: "low" }), /did not confirm the requested Factory model settings/);
  await assert.rejects(launch({ model: "other", prompt: "never" }), /selected Factory model is unavailable/);
  const restored = await launch({ ...selection, resume });
  assert.equal(restored.bound.modelId, selection.model);
  await restored.handle.stop();
  assert.equal((await calls()).some((call) => call.method === "droid.add_user_message"), false);
});

test("failed startup-home removal has a safe diagnostic and does not mask startup refusal", async (t) => {
  if (process.getuid?.() === 0) return t.skip("root bypasses directory mode");
  const { config, launch, owned } = await fixture(t, "cleanup-denied");
  const warning = t.mock.method(console, "warn", () => {});
  try {
    await assert.rejects(launch(), { code: "startup" });
    assert.equal(owned.size, 0);
    const diagnostics = warning.mock.calls.map((call) => String(call.arguments[0])).join("\n");
    assert.match(diagnostics, /could not remove failed startup home.*factory-droid-/i);
    assert.doesNotMatch(diagnostics, /synthetic-droid-test/);
  } finally {
    await chmod(config.stateDir, 0o700);
  }
});

test("completion cannot release the turn before the interrupt acknowledgement", async (t) => {
  const { launch, opts } = await fixture(t, "gate-interrupt");
  const { handle, next } = await launch({ prompt: "hold" });
  assert.equal((await next("state")).state, "working");
  const done = next("turn_done");
  const interrupted = handle.interrupt();
  try {
    await t.waitFor(() => stat(join(opts.cwd, "completion-sent")), { timeout: 5000 });
    assert.equal(await Promise.race([done, delay(100, "pending")]), "pending");
    assert.equal(await handle.sendIfIdle({ text: "too early" }), null);
  } finally {
    await writeFile(join(opts.cwd, "release-interrupt"), "");
    await interrupted;
  }
  assert.equal((await done).usage, null);
  assert.equal((await next("state")).state, "idle");
  assert.equal(await handle.sendIfIdle({ text: "after acknowledgement" }), "started");
});

test("resume reuses the native home, verifies the checkout, and never replays the prompt", async (t) => {
  const { launch, calls, config } = await fixture(t);
  const first = await launch({ prompt: "once" });
  const resume = first.bound.agentSessionId;
  await first.next("state");
  await first.next("turn_done");
  await first.handle.stop();
  assert.ok(first.bound.transcriptPath);
  const home = dirname(first.bound.transcriptPath);
  assert.equal((await stat(home)).mode & 0o777, 0o700);
  await assert.rejects(launch({ resume, prompt: "once" }), /no initial prompt/);
  await assert.rejects(launch({ resume, cwd: config.stateDir }), { code: "startup" });
  const second = await launch({ resume, stateHome: join(config.stateDir, "different") });
  assert.equal(second.bound.agentSessionId, resume);
  assert.equal(second.bound.transcriptPath, first.bound.transcriptPath);
  assert.equal(second.handle.acceptedPromptFingerprint, null);
  assert.equal((await second.next("state")).state, "idle");
  assert.equal(await second.handle.send({ text: "next" }), "started");
  await second.next("state");
  await second.next("turn_done");
  await second.handle.stop();
  assert.deepEqual((await calls()).flatMap((call) => call.text ?? []), ["once", "next"]);
  await chmod(home, 0o755);
  await assert.rejects(launch({ resume }), /private session home/);
});

test("a lost turn exits without a false completion and flushes partial text", async (t) => {
  const { launch, owned } = await fixture(t);
  const { handle, bound, next } = await launch({ prompt: "crash" });
  assert.equal((await next("state")).state, "working");
  assert.match((await next("exited")).reason, /unexpectedly/);
  await handle.runtimeClosed;
  assert.equal(owned.size, 0);
  assert.ok(bound.transcriptPath);
  assert.deepEqual(factoryMessages.initial(bound.transcriptPath).messages.map((entry) => entry.text), ["crash", "reply partial"]);
  await assert.rejects(handle.send({ text: "orphan" }), /closed/);
});

test("the owned turn exposes pre-ack evidence only after acceptance and confirms neither approval nor progress", { timeout: 15_000 }, async (t) => {
  const { launch, opts } = await fixture(t);
  const { handle, next, bound } = await launch();
  await next("state");
  const path = bound.transcriptPath!;
  const sent = handle.send({ text: "permission-activity" });
  const marker = (file: string) => join(opts.cwd, file);
  try {
    await t.waitFor(() => stat(marker("early-sent")), { timeout: 5000 });
    assert.equal(factoryMessages.live(path), null);
    assert.deepEqual(factoryMessages.initial(path).messages, []);
    await writeFile(marker("release-ack"), "");
    assert.equal(await sent, "started");
    await next("state");
    const { request } = await next("request");
    const preview = factoryMessages.live(path)!;
    assert.equal(preview.text, "Waiting for permission. ");
    assert.deepEqual(preview.tools.map(t => t.activity?.state), ["invoked", "invoked"]);
    await handle.answer(request.id, { kind: "option", number: 1, label: "Allow once" });
    await t.waitFor(() => stat(marker("approval-answered")), { timeout: 5000 });
    assert.strictEqual(factoryMessages.live(path), preview);
    await writeFile(marker("release-result"), "");
    await t.waitFor(() => assert.equal(factoryMessages.live(path)?.tools[0]?.activity?.state, "output"), { timeout: 5000 });
    assert.equal(factoryMessages.live(path)?.tools[1]?.activity?.state, "invoked");
    assert.equal(factoryMessages.initial(path).messages.length, 1);
    await writeFile(marker("release-completion"), "");
    await next("request_resolved");
    await next("turn_done");
    const settled = factoryMessages.initial(path).messages[1]!;
    assert.equal(settled.id, preview.id);
    assert.deepEqual(settled.tools.map(t => t.activity), [{ state: "failed", exitCode: 7 }, { state: "result" }]);
    assert.doesNotMatch(await readFile(path, "utf8"), /fixture output|do not record|approval-action|other-action/);
    assert.equal(factoryMessages.live(path), null);
  } finally {
    for (const release of ["release-ack", "release-result", "release-completion"]) await writeFile(marker(release), "");
    await sent.catch(() => {});
  }
});

test("disconnect preserves the partial as unconfirmed and resume rejects its stale tool result", async (t) => {
  const { launch, calls } = await fixture(t);
  const first = await launch({ prompt: "disconnect" });
  await first.next("state");
  await first.next("exited");
  const path = first.bound.transcriptPath!;
  const partial = factoryMessages.initial(path).messages[1]!;
  assert.equal(partial.text, "reply partial");
  assert.equal(partial.tools[0]?.activity?.state, "unconfirmed");
  const second = await launch({ resume: first.bound.agentSessionId });
  await second.next("state");
  await second.handle.send({ text: "after disconnect" });
  await second.next("state");
  await second.next("turn_done");
  const messages = factoryMessages.initial(path).messages;
  assert.equal(messages.length, 4);
  assert.deepEqual(messages[1], partial);
  assert.deepEqual(messages[3]?.tools.map(t => [t.name, t.activity?.state]), [["Read", "result"]]);
  assert.deepEqual((await calls()).flatMap(call => call.text ?? []), ["disconnect", "after disconnect"]);
});

test("stop aborts an accepted turn and an idle child exit releases the driver", async (t) => {
  const { launch, owned } = await fixture(t);
  const busy = await launch({ prompt: "hold" });
  await busy.next("state");
  await busy.handle.stop();
  await busy.next("exited");
  assert.equal(owned.size, 0);
  const idle = await launch();
  assert.equal((await idle.next("state")).state, "idle");
  assert.ok(idle.bound.pid && owned.has(idle.bound.pid));
  process.kill(idle.bound.pid, "SIGTERM");
  assert.match((await idle.next("exited")).reason, /unexpectedly/);
  assert.equal(owned.size, 0);
});

test("invalid bindings and unacknowledged prompts fail launch, reap the child and redact vendor details", async (t) => {
  for (const mode of ["elsewhere", "mismatch", "unsafe", "reject"]) {
    const { launch, owned, calls } = await fixture(t, mode);
    await assert.rejects(launch({ prompt: "reject" }), (error: Error) => {
      assert.doesNotMatch(error.message, /synthetic-droid-test/);
      assert.equal(error.cause, undefined);
      return true;
    });
    assert.equal(owned.size, 0);
    assert.equal((await calls()).some((call) => call.text === "reject"), mode === "reject");
  }
});

test("refuses disabled preview, inaccessible credentials and unsupported launch options before spawning", async (t) => {
  const { launch, config, opts, key, calls } = await fixture(t);
  await assert.rejects(createFactorySdk({ ...config, enabled: () => false }).launch(opts), { code: "disabled" });
  for (const unsupported of [
    { extraDirs: ["/other"] }, { permissionMode: "default" as const },
    { missionToolsRequired: true }, { builtinTools: [] }, { standingInstructions: "rules" },
    { namedEnvironment: { extraEnv: { PRIVATE: "value" }, missing: [] } },
  ]) await assert.rejects(launch(unsupported), /Unsupported Factory/);
  await assert.rejects(launch({ resume: "../other" }), /native session ID/);
  await chmod(key, 0o644);
  await assert.rejects(launch(), { code: "missing-key" });
  await assert.rejects(calls(), { code: "ENOENT" });
});

test("the managed driver correlates native answers and retires each request before completing", async (t) => {
  const { launch, calls } = await fixture(t);
  const { handle, next } = await launch();
  await next("state");
  for (const [text, number, label] of [
    ["permission", 1, "Allow once"], ["permission-deny", 2, "Deny"], ["ask", 2, "Unit"], ["interrupt", 1, "Allow once"],
  ] as const) {
    await handle.send({ text });
    assert.equal((await next("state")).state, "working");
    const { request } = await next("request");
    assert.equal(request.operatorInboxOnly, true);
    assert.notEqual(request.id, text);
    const answer = { kind: "option" as const, number, label };
    await assert.rejects(handle.answer(text, answer));
    if (text === "interrupt") await handle.interrupt();
    else await handle.answer(request.id, answer);
    assert.equal((await next("request_resolved")).requestId, request.id);
    await assert.rejects(handle.answer(request.id, answer));
    await next("turn_done");
    assert.equal((await next("state")).state, "idle");
  }
  assert.deepEqual((await calls()).filter((c) => c.method === "answer"), [
    { method: "answer", id: "permission", result: { selectedOption: "proceed_once" } },
    { method: "answer", id: "permission-deny", result: { selectedOption: "cancel" } },
    { method: "answer", id: "ask", result: { answers: [{ index: 7, question: "Which tests?", answer: "Unit" }] } },
    { method: "answer", id: "interrupt", result: { selectedOption: "cancel" } },
  ]);
});

test("an unanswered approval expires without replay, late approval, or false completion", async (t) => {
  const { launch, calls, owned } = await fixture(t);
  const { handle, next, stream } = await launch();
  await next("state");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  assert.equal(await handle.send({ text: "permission" }), "started");
  await next("state");
  const { request } = await next("request");
  t.mock.timers.tick(5 * 60_000);
  assert.equal((await next("request_resolved")).requestId, request.id);
  assert.match((await next("exited")).reason, /timed out without a confirmed result/);
  assert.equal((await stream.next()).done, true);
  assert.equal(owned.size, 0);
  await assert.rejects(handle.answer(request.id, { kind: "option", number: 1, label: "Allow once" }));
  assert.deepEqual((await calls()).flatMap((call) => call.text ?? []), ["permission"]);
});

test("resume bounds history without replay, and refuses a response that ignores the frame budget", async (t) => {
  for (const mode of ["bounded-history", "oversized-history"]) {
    const { launch, calls, owned } = await fixture(t, mode);
    const first = await launch({ prompt: "once" });
    await first.next("state");
    await first.next("turn_done");
    await first.handle.stop();
    const resume = first.bound.agentSessionId;
    assert.equal((await stat(join(dirname(first.bound.transcriptPath!), "saved-history"))).size, 2 * 1024 * 1024);
    if (mode === "bounded-history") {
      const restored = await launch({ resume });
      assert.equal(restored.bound.agentSessionId, resume);
      await restored.next("state");
      await restored.handle.stop();
    } else {
      await assert.rejects(launch({ resume }), { code: "frame-limit" });
    }
    assert.equal(owned.size, 0);
    assert.deepEqual((await calls()).flatMap((call) => call.text ?? []), ["once"]);
  }
});

test("reports stable provider failures as safe actionable turn activity", async (t) => {
  const { launch } = await fixture(t);
  const { handle, next } = await launch();
  await next("state");
  for (const [reason, diagnosis] of [
    ["model_authentication_failed", /Check the API key/],
    ["model_rate_limited", /Wait before retrying/],
    ["model_usage_exhausted", /Check the account or workstream budget/],
  ] as const) {
    await handle.send({ text: reason });
    await next("state");
    await next("turn_done");
    const { activity } = await next("state");
    assert.match(activity ?? "", diagnosis);
    assert.doesNotMatch(activity ?? "", /untrusted vendor details/);
  }
});

test("clean shutdown terminates same-group descendants even with redirected stdio", async (t) => {
  const { launch, opts, owned } = await fixture(t, "descendant");
  const { handle, bound } = await launch();
  await handle.stop();
  const descendant = Number(await readFile(join(opts.cwd, "descendant.pid"), "utf8"));
  assert.ok(descendant > 1);
  const isAlive = () => {
    const result = spawnSync("ps", ["-o", "stat=", "-p", String(descendant)], { encoding: "utf8" });
    return result.status === 0 && !result.stdout.trim().startsWith("Z");
  };
  t.after(() => { if (isAlive()) process.kill(descendant, "SIGKILL"); });
  await t.waitFor(() => assert.equal(isAlive(), false), { timeout: 2000 });
  assert.equal(owned.size, 0);
  assert.throws(() => process.kill(bound.pid!, 0), { code: "ESRCH" });
});

test("loss of Droid retires its request before exit and cannot accept a late approval", async (t) => {
  const { launch, calls } = await fixture(t);
  const { handle, next } = await launch({ prompt: "permission-crash" });
  await next("state");
  const { request } = await next("request");
  assert.equal((await next("request_resolved")).requestId, request.id);
  await next("exited");
  await assert.rejects(handle.answer(request.id, { kind: "option", number: 1, label: "Allow once" }));
  assert.ok(!(await calls()).some((c) => c.method === "answer"));
});

async function settledTurn(h: Awaited<ReturnType<Awaited<ReturnType<typeof fixture>>["launch"]>>, text: string) {
  assert.equal(await h.handle.send({ text }), "started");
  await h.next("state");
  await h.next("turn_done");
  await h.next("state");
}

test("compacts an idle session in place on the same native ID and resumes after restart", async (t) => {
  const { launch, calls, config } = await fixture(t, "compact-ok");
  const first = await launch({ prompt: "before" });
  await first.next("state");
  await first.next("turn_done");
  await first.next("state");
  const id = first.bound.agentSessionId;
  const pid = first.bound.pid;
  const transcript = first.bound.transcriptPath!;
  const display = await readFile(transcript, "utf8");
  assert.deepEqual(await first.handle.compact!("  keep the plan  "), { contextTokens: 1000, contextWindow: 100000 });
  assert.deepEqual(await first.next("compacted"), { kind: "compacted" });
  assert.equal(first.handle.recoveryProcessId, pid);
  assert.equal(await readFile(transcript, "utf8"), display, "the display transcript is not rewritten");
  await settledTurn(first, "after");
  await first.handle.stop();

  const second = await launch({ resume: id });
  assert.equal(second.bound.agentSessionId, id);
  assert.equal(second.bound.transcriptPath, transcript);
  assert.equal((await second.next("state")).state, "idle");
  assert.equal((await second.handle.compact!("")).contextTokens, 1000);
  await second.next("compacted");
  await settledTurn(second, "again");
  const recorded = await calls();
  assert.deepEqual(recorded.filter((c) => c.method === "compact-params").map((c) => (c as { params?: unknown }).params), [
    { customInstructions: "keep the plan" }, {},
  ]);
  assert.deepEqual(recorded.flatMap((call) => call.text ?? []), ["before", "after", "again"]);
  assert.equal(config.enabled(), true);
});

test("compaction is refused while a turn or request is pending and a turn is refused while it runs", async (t) => {
  const { launch, calls, cwd } = await fixture(t, "compact-hold");
  const busy = await launch({ prompt: "hold" });
  assert.equal((await busy.next("state")).state, "working");
  await assert.rejects(busy.handle.compact!("x"), /busy/);
  await busy.handle.interrupt();
  await busy.next("turn_done");
  await busy.next("state");
  const ask = await launch({});
  await ask.next("state");
  assert.equal(await ask.handle.send({ text: "ask" }), "started");
  await ask.next("state");
  await ask.next("request");
  await assert.rejects(ask.handle.compact!("x"), /busy/);
  await ask.handle.interrupt();

  const idle = await launch({});
  await idle.next("state");
  await settledTurn(idle, "prime");
  const running = idle.handle.compact!("x");
  while (!(await calls()).some((c) => c.method === "compact-params")) await delay(10);
  assert.equal(await idle.handle.sendIfIdle({ text: "overlap" }), null);
  await assert.rejects(idle.handle.send({ text: "overlap" }), /busy/);
  await assert.rejects(idle.handle.compact!("again"), /busy/);
  await writeFile(join(cwd, "release-compact"), "");
  assert.equal((await running).contextTokens, 1000);
  assert.equal((await calls()).filter((c) => c.method === "compact-params").length, 1);
  assert.ok(!(await calls()).some((c) => c.text === "overlap"));
});

for (const [mode, message] of [
  ["compact-newid", /changed the native session ID/],
  ["compact-flat", /did not lower the measured context/],
  ["compact-estimated", /not confirmed/],
  ["compact-malformed", /not confirmed/],
  ["stats-malformed", /not confirmed/],
] as const) {
  test(`${mode} gives no compaction receipt`, async (t) => {
    const { launch } = await fixture(t, mode);
    const h = await launch({ prompt: "prime" });
    await h.next("state");
    await h.next("turn_done");
    await h.next("state");
    await assert.rejects(h.handle.compact!(""), message);
  });
}

for (const mode of ["compact-post-estimated", "compact-post-malformed"]) {
  test(`${mode} after native compaction gives no receipt or compacted event and stays resumable`, async (t) => {
    const { launch } = await fixture(t, mode);
    const h = await launch({ prompt: "prime" });
    await h.next("state");
    await h.next("turn_done");
    await h.next("state");
    await assert.rejects(h.handle.compact!(""), /not confirmed/);
    // The very next event is the exit: no compacted event was published.
    assert.equal((await h.next("exited")).resumable, true);
    assert.equal((await launch({ resume: h.bound.agentSessionId })).bound.agentSessionId, h.bound.agentSessionId);
  });
}

for (const mode of ["compact-hang", "compact-disconnect"]) {
  test(`${mode} closes the session without a receipt and the native ID resumes`, async (t) => {
    process.env.MISSION_RESIDENT_COMPACTION_STALL_MS = "200";
    t.after(() => { delete process.env.MISSION_RESIDENT_COMPACTION_STALL_MS; });
    const { launch } = await fixture(t, mode);
    const h = await launch({ prompt: "prime" });
    await h.next("state");
    await h.next("turn_done");
    await h.next("state");
    await assert.rejects(h.handle.compact!(""), (error: Error & { retryable?: boolean }) => error.retryable === false);
    const exited = await h.next("exited");
    assert.equal(exited.resumable, true);
    const again = await launch({ resume: h.bound.agentSessionId });
    assert.equal(again.bound.agentSessionId, h.bound.agentSessionId);
  });
}
