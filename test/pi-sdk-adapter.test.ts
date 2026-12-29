import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { rmSync, writeFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { deferred } from "./helpers/deferred.ts";
import { tempDir } from "./temp-root.mjs";

// What is at stake: a managed Pi session that looks dispatched and is running something
// else - a different model, a different conversation, or nothing at all.
//
// Every one of those is a REFUSAL in the adapter rather than a fallback, which is only
// checkable from outside. So this file drives the real `piSdkSpec` against a scripted Pi
// (`helpers/pi-sdk-fake.ts`): the event normalization, the turn accounting, the controls
// and the diagnostics are the shipped code. No `pi` is installed, no credential is read,
// no session file is opened, and no token is spent - and the fake has no path to any of
// those, which is what makes that a property rather than a promise.

const home = tempDir("pi-sdk-adapter-");
process.env.HARNESS_HOME = join(home, "state");

const { piSdkSpec, splitPiModelId, usageFrom, toolActivity } = await import(
  "../src/server/harness/pi/sdk.ts"
);
const { PiSdkError } = await import("../src/server/harness/pi/sdk-errors.ts");
const { LiveRun, LiveRunDraining } = await import("../src/server/live-run.ts");
/** The instance type behind the dynamically imported class, for the rejection predicates. */
type PiFailure = InstanceType<typeof PiSdkError>;
const {
  FakePiSdk,
  FakePiSession,
  collect,
  eventOfKind,
  fakePiSdkDeps,
  launchOptions,
  settle,
} = await import("./helpers/pi-sdk-fake.ts");

test.after(() => rmSync(home, { recursive: true, force: true }));

/** Launch against a scripted Pi and hand back everything a test needs to drive it. */
async function launch(
  over: Partial<import("../src/server/harness/types.ts").SdkLaunchOptions> = {},
  configure: (sdk: InstanceType<typeof FakePiSdk>) => void = () => {},
) {
  const sdk = new FakePiSdk();
  configure(sdk);
  const deps = fakePiSdkDeps(sdk);
  const handle = await piSdkSpec(deps).launch(launchOptions(over));
  const stream = collect(handle);
  await settle();
  return { sdk, deps, handle, ...stream };
}

// ---- model identity ------------------------------------------------------------------

test("a provider-qualified model id is split once, at its FIRST slash", () => {
  // Pi's own catalog emits ids whose model half carries slashes, so a split on the last
  // separator renames the model and a split on every one loses most of it. Bedrock's ids
  // are the ordinary case; the nested one is the case that makes the rule visible.
  assert.deepEqual(splitPiModelId("amazon-bedrock/deepseek.v3.2"), {
    provider: "amazon-bedrock",
    id: "deepseek.v3.2",
  });
  assert.deepEqual(splitPiModelId("openrouter/anthropic/claude-sonnet-5"), {
    provider: "openrouter",
    id: "anthropic/claude-sonnet-5",
  });
  // Nothing usable: Pi's catalog always qualifies, so a bare id came from somewhere else.
  assert.equal(splitPiModelId("deepseek.v3.2"), null);
  assert.equal(splitPiModelId("/leading"), null);
  assert.equal(splitPiModelId("trailing/"), null);
});

test("the exact model id reaches Pi's runtime and is never rewritten", async () => {
  const { sdk } = await launch({ model: "amazon-bedrock/deepseek.v3.2" });
  assert.deepEqual(sdk.created[0]!.model, {
    provider: "amazon-bedrock",
    id: "deepseek.v3.2",
  });

  const nested = await launch({ model: "openrouter/meta-llama/llama-4-maverick" });
  assert.deepEqual(nested.sdk.created[0]!.model, {
    provider: "openrouter",
    id: "meta-llama/llama-4-maverick",
  });
});

test("no model at all lets Pi follow its own configured default", async () => {
  const { sdk } = await launch({ model: null });
  assert.equal(sdk.created[0]!.model, null);
});

test("a model id with no provider half fails the launch rather than being guessed at", async () => {
  await assert.rejects(
    () => launch({ model: "deepseek.v3.2" }),
    (err: PiFailure) => {
      assert.equal(err.kind, "model-unavailable");
      assert.match(err.message, /provider-qualified/);
      return true;
    },
  );
});

test("an explicit model Pi does not offer is a launch failure, not a fallback", async () => {
  // The whole reason `SdkSpec.launch` rejects rather than degrades: substituting the
  // nearest model would bill a provider nobody selected against a card that looks correct.
  await assert.rejects(
    () =>
      launch({}, (sdk) => {
        sdk.createError = new PiSdkError(
          "model-unavailable",
          "Pi does not offer the model amazon-bedrock/deepseek.v3.2",
        );
      }),
    (err: PiFailure) => {
      assert.equal(err.kind, "model-unavailable");
      assert.match(err.message, /amazon-bedrock\/deepseek\.v3\.2/);
      return true;
    },
  );
});

test("a signed-out provider names the Pi login that repairs it", async () => {
  await assert.rejects(
    () =>
      launch({}, (sdk) => {
        sdk.createError = new Error("No API key found for provider amazon-bedrock");
      }),
    (err: PiFailure) => {
      assert.equal(err.kind, "provider-signed-out");
      assert.match(err.message, /\/login amazon-bedrock/);
      return true;
    },
  );
});

// ---- effort --------------------------------------------------------------------------

test("the launch effort is handed to Pi verbatim, and null leaves its default alone", async () => {
  const high = await launch({ effort: "high" });
  assert.equal(high.sdk.created[0]!.thinkingLevel, "high");
  const none = await launch({ effort: null });
  assert.equal(none.sdk.created[0]!.thinkingLevel, null);
});

test("the launch's work unit is in the environment of Pi's tools, and none leaves it out", async () => {
  // Pi runs in the daemon's process, so its tools' environment is its launch environment.
  const tagged = await launch({ workUnitId: "wu_01JD00000000000000000000AA" });
  assert.equal(tagged.sdk.created[0]!.toolEnv.WORK_UNIT_ID, "wu_01JD00000000000000000000AA");
  const untagged = await launch({ workUnitId: null });
  assert.equal("WORK_UNIT_ID" in untagged.sdk.created[0]!.toolEnv, false);
});

test("a live effort change is applied to the session Pi is running", async () => {
  const { sdk, handle } = await launch();
  await handle.setEffort!("xhigh");
  assert.deepEqual(sdk.runtime.session.thinkingLevels, ["xhigh"]);
});

// ---- launch, binding, and turn one -----------------------------------------------------

test("expiry while Pi binds extensions disposes the runtime without submitting turn one", async (t) => {
  let now = 0;
  const run = new LiveRun(1000, () => now);
  const sdk = new FakePiSdk();
  const session = sdk.runtime.session;
  const bindExtensions = session.bindExtensions.bind(session);
  t.mock.method(session, "bindExtensions", async (...args: Parameters<typeof bindExtensions>) => {
    await bindExtensions(...args);
    now = 1000;
  });
  await assert.rejects(
    piSdkSpec(fakePiSdkDeps(sdk)).launch(launchOptions({ assertCanStart: () => run.assertCanStart() })),
    LiveRunDraining,
  );
  assert.equal(sdk.created.length, 1);
  assert.equal(session.deliveries.length, 0);
  assert.equal(sdk.runtime.disposals, 1);
});

test("a launch binds Pi's identity and transcript before it delivers turn one", async () => {
  const { sdk, events, handle } = await launch();
  assert.equal(handle.recoveryProcessId, process.pid);
  const bound = eventOfKind(events[0], "bound");
  assert.equal(bound.agentSessionId, "pi-session-1");
  assert.match(bound.transcriptPath ?? "", /pi-session-1\.jsonl$/);
  assert.equal(bound.modelId, "amazon-bedrock/deepseek.v3.2");
  // No subprocess exists: Pi's SDK runs inside the daemon. A pid here would name a process
  // nobody could look up.
  assert.equal(bound.pid, null);
  assert.equal(bound.cleared, undefined);
  // Turn one, and the driver was already subscribed when it went.
  assert.equal(sdk.runtime.session.deliveries[0]!.text, "do the thing");
  assert.equal(sdk.runtime.session.listenerCount, 1);
});

test("a launch hands Pi's in-process shell tools Mission Control's isolated environment", async () => {
  // The one thing this driver has to do that the other two get from a spawn boundary: Pi's
  // SDK runs in the DAEMON's process, so without this the bash tool inherits the daemon's
  // own MISSION_HOME, its loopback bearer and its terminal pane identity.
  const { sdk, deps } = await launch();
  assert.deepEqual(deps.toolEnvCalls, [["/repo", "/tmp/disposable-state"]]);
  assert.equal(sdk.created[0]!.toolEnv.MISSION_HOME, "/tmp/disposable-state");
});

test("a refused turn one fails the launch and disposes the runtime it created", async () => {
  const sdk = new FakePiSdk();
  sdk.runtime.session.refusal = new Error("ExpiredToken: the security token has expired");
  await assert.rejects(
    () => piSdkSpec(fakePiSdkDeps(sdk)).launch(launchOptions()),
    (err: PiFailure) => {
      assert.equal(err.kind, "credentials-expired");
      return true;
    },
  );
  // Nothing durable exists yet, so the only thing to unwind is the runtime.
  assert.equal(sdk.runtime.disposals, 1);
});

test("standing instructions ride Pi's system-prompt append, not turn one", async () => {
  // Pi declares an out-of-band channel on this runtime, so the dispatcher leaves the block
  // OUT of `prompt` and passes it separately. A driver that ignored it would deliver the
  // operator's rules nowhere at all - the failure is silent on both ends.
  const { sdk } = await launch({ standingInstructions: "never force-push" });
  assert.deepEqual(sdk.created[0]!.appendSystemPrompt, ["never force-push"]);
  // Turn one stays the intent alone.
  assert.equal(sdk.runtime.session.deliveries[0]!.text, "do the thing");

  // And a launch with no standing instructions appends nothing rather than an empty string.
  const none = await launch({ standingInstructions: "" });
  assert.deepEqual(none.sdk.created[0]!.appendSystemPrompt, []);
});

test("the launch's session skill folder is handed to Pi as an extra skill path, and none adds none", async () => {
  const { sdk } = await launch({ sessionSkillsDir: "/state/session-skills/pi-sdk-1/pi" });
  assert.deepEqual(sdk.created[0]!.additionalSkillPaths, ["/state/session-skills/pi-sdk-1/pi"]);
  for (const sessionSkillsDir of [null, undefined]) {
    const none = await launch({ sessionSkillsDir });
    assert.equal(none.sdk.created[0]!.additionalSkillPaths, undefined);
  }
});

test("a dispatched Pi SDK session carries operator input guidance on launch and resume", async () => {
  for (const resume of [null, "pi-session-1"]) {
    const { sdk, handle } = await launch(
      { missionToolsRequired: true, standingInstructions: "Watch the release branches.", resume, prompt: resume ? "" : "do the thing" },
      (sdk) => sdk.sessions.set("pi-session-1", "/fake/sessions/one.jsonl"),
    );
    const [guidance, standing] = sdk.created[0]!.appendSystemPrompt;
    assert.match(guidance!, /use Mission Control's `request_input` MCP tool/);
    assert.match(guidance!, /approval of a plan, use `request_plan_decisions`/);
    assert.equal(standing, "Watch the release branches.");
    assert.deepEqual(sdk.runtime.session.deliveries.map(({ text }) => text), resume ? [] : ["do the thing"]);
    await handle.stop();
  }
});

test("a resume with no intent still delivers the standing-instruction block", async () => {
  // A resume has no turn one to compose the rules into, and coming back running under none
  // of them is the outcome an operator cannot see. Pi has no out-of-band channel on either
  // runtime, so the block rides as prose or nowhere.
  const { sdk } = await launch(
    { prompt: "", standingInstructionsPrompt: "never force-push", resume: "pi-session-1" },
    (sdk) => sdk.sessions.set("pi-session-1", "/fake/sessions/one.jsonl"),
  );
  assert.equal(sdk.runtime.session.deliveries[0]!.text, "never force-push");
});

test("a resume with neither intent nor rules sends nothing at all", async () => {
  const { sdk } = await launch({ prompt: "", resume: "pi-session-1" }, (sdk) =>
    sdk.sessions.set("pi-session-1", "/fake/sessions/one.jsonl"),
  );
  assert.deepEqual(sdk.runtime.session.deliveries, []);
});

// ---- resume --------------------------------------------------------------------------

test("a resume reopens the EXACT stored conversation", async () => {
  const { sdk } = await launch({ resume: "pi-session-1" }, (sdk) =>
    sdk.sessions.set("pi-session-1", "/fake/sessions/exact.jsonl"),
  );
  assert.equal(sdk.created[0]!.sessionPath, "/fake/sessions/exact.jsonl");
});

test("a fresh launch asks for a new durable session rather than any stored one", async () => {
  const { sdk } = await launch({ resume: null });
  assert.equal(sdk.created[0]!.sessionPath, null);
});

test("a resume whose conversation is gone fails rather than starting a look-alike", async () => {
  // The failure this refuses is silent: a fresh session under the old Mission Control id
  // leaves the note, the goal and the work episode attached to a conversation that no
  // longer exists, with a card that looks like it came back.
  await assert.rejects(
    () => launch({ resume: "pi-session-1" }),
    (err: PiFailure) => {
      assert.equal(err.kind, "resume-unavailable");
      assert.match(err.message, /no longer holds the session pi-session-1/);
      return true;
    },
  );
});

test("a session store that cannot be read is reported as itself", async () => {
  await assert.rejects(
    () =>
      launch({ resume: "pi-session-1" }, (sdk) => {
        sdk.listError = new Error("EACCES: permission denied");
      }),
    (err: PiFailure) => {
      assert.equal(err.kind, "resume-unavailable");
      assert.match(err.message, /could not read its session store/);
      return true;
    },
  );
});

// ---- project trust --------------------------------------------------------------------

test("an undecided checkout pauses before its project-local executable resources", async () => {
  // Attachment alone cannot grant project trust while the shared question is pending.
  const { sdk, handle } = await launch({}, (sdk) => {
    sdk.trustRequiring = true;
    sdk.trust = null;
  });
  assert.equal(typeof sdk.created[0]!.projectTrust, "function");
  assert.equal("trusted" in sdk.created[0]!, false);
  assert.equal("resolveTrust" in sdk.created[0]!, false);
  assert.deepEqual(sdk.trustDecisions, []);
  await handle.stop();
});

test("a checkout Pi has already refused stays refused", async () => {
  const { sdk } = await launch({}, (sdk) => {
    sdk.trustRequiring = true;
    sdk.trust = false;
  });
  assert.deepEqual(sdk.trustDecisions, [false]);
});

test("a durable trusted decision is consumed without prompting", async () => {
  const { sdk } = await launch({}, (sdk) => {
    sdk.trustRequiring = true;
    sdk.trust = true;
  });
  assert.deepEqual(sdk.trustDecisions, [true]);
});

test("a checkout with no trust-requiring resources needs no decision at all", async () => {
  // A resolved true here is not a grant - there is nothing to gate. Global Pi configuration
  // and the built-in coding tools are unaffected either way.
  const { sdk } = await launch({}, (sdk) => {
    sdk.trustRequiring = false;
    sdk.trust = null;
  });
  assert.deepEqual(sdk.trustDecisions, [true]);
});

// ---- capabilities this harness does not have -------------------------------------------

test("a launch carrying Mission MCP is refused rather than quietly dropped", async () => {
  const sdk = new FakePiSdk();
  await assert.rejects(
    () =>
      piSdkSpec(fakePiSdkDeps(sdk)).launch(
        launchOptions({
          mcp: {
            env: { MISSION_HOME: "/tmp/x" },
          } as unknown as import("../src/server/harness/types.ts").SdkLaunchOptions["mcp"],
        }),
      ),
    /no MCP client/,
  );
  assert.deepEqual(sdk.created, [], "nothing may be created for a launch we cannot honour");
});

test("a multi-repository launch is refused rather than starting without write access", async () => {
  const sdk = new FakePiSdk();
  await assert.rejects(
    () => piSdkSpec(fakePiSdkDeps(sdk)).launch(launchOptions({ extraDirs: ["/other-repo"] })),
    /multi-repository write grant/,
  );
  assert.deepEqual(sdk.created, []);
});

test("Pi has no permission modes, so the handle declares none rather than stubbing one", async () => {
  const { handle } = await launch();
  assert.equal(handle.setPermissionMode, null);
  assert.notEqual(handle.setEffort, null);
  assert.notEqual(handle.setModel, null);
  assert.notEqual(handle.clearContext, null);
});

test("there is no request to answer in Phase 1, and asking says so", async () => {
  const { handle } = await launch();
  await assert.rejects(() => handle.answer("req-1", { kind: "text", text: "yes" }), /no longer pending/);
});

// ---- delivery ---------------------------------------------------------------------------

test("a send resolves at Pi's acceptance boundary, not when the turn ends", async () => {
  // The ack `injectPrompt` never had. If this resolved on turn completion, every dispatch
  // would block until the agent was finished and the outbox would have nothing to release.
  const { sdk, handle } = await launch({ prompt: "" });
  const session = sdk.runtime.session;
  let resolved = false;
  const sending = handle.send({ text: "hello" }).then((disposition) => {
    resolved = true;
    return disposition;
  });
  assert.equal(await sending, "started");
  assert.equal(resolved, true);
  // Pi's own promise is still open - the turn is running.
  assert.equal(session.streaming, true);
});

test("a send into a busy session steers rather than claiming a second turn", async () => {
  const { sdk, handle } = await launch();
  const session = sdk.runtime.session;
  assert.equal(session.streaming, true, "turn one is running");
  assert.equal(await handle.send({ text: "also do this" }), "steered");
  const steer = session.deliveries.at(-1)!;
  assert.equal(steer.steered, true);
  assert.equal(steer.behavior, "steer");
});

test("the steering behaviour rides EVERY send, so a turn starting mid-call cannot refuse it", async () => {
  // Pi reads `streamingBehavior` only inside its own streaming branch, so sending it
  // unconditionally is harmless when idle and closes the window where a turn begins between
  // our reading of `idle` and Pi's - which Pi answers by throwing.
  const { sdk } = await launch();
  assert.equal(sdk.runtime.session.deliveries[0]!.behavior, "steer");
});

test("sendIfIdle refuses a busy session and starts an idle one", async () => {
  const { sdk, handle } = await launch();
  const session = sdk.runtime.session;
  const before = session.deliveries.length;
  assert.equal(await handle.sendIfIdle({ text: "queued work" }), null);
  // And delivered NOTHING. This path backs Mission Control's editable outbox, which keeps
  // the row and retries on the next confirmed idle - so a driver that steered the message
  // and then said "not delivered" would have the agent read it twice.
  assert.equal(session.deliveries.length, before);
  session.finish();
  await settle();
  assert.equal(await handle.sendIfIdle({ text: "queued work" }), "started");
  assert.equal(session.deliveries.at(-1)!.text, "queued work");
  // The idle path withholds the behaviour precisely so Pi refuses rather than queues.
  assert.equal(session.deliveries.at(-1)!.behavior, undefined);
});

test("a turn starting between the idle check and Pi's own is refused, not steered", async () => {
  // The race `sendIfIdle`'s refusal exists for. The pre-check is an optimization; what makes
  // this safe is that Pi has no way to queue a message it was given no behaviour for.
  const { sdk, handle } = await launch({ prompt: "" });
  const session = sdk.runtime.session;
  session.idle = true;
  session.streaming = true;
  const before = session.deliveries.length;
  assert.equal(await handle.sendIfIdle({ text: "must not be steered" }), null);
  assert.equal(session.deliveries.length, before);
});

test("an image attachment is read and encoded before it reaches Pi", async () => {
  const png = join(home, "shot.png");
  writeFileSync(png, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  const { sdk, handle } = await launch({ prompt: "" });
  await handle.send({ text: "look", images: [{ path: png, mediaType: null }] });
  assert.deepEqual(sdk.runtime.session.deliveries[0]!.images, [
    { data: Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString("base64"), mimeType: "image/png" },
  ]);
});

test("a screenshot queued through the real outbox reaches Pi's image mapper with its bytes and media type", async () => {
  const { saveImageUpload } = await import("../src/server/uploads.ts");
  const { Registry } = await import("../src/server/registry.ts");
  const { PendingTurnManager } = await import("../src/server/pending-turns.ts");
  const bytes = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
  const saved = saveImageUpload(new Uint8Array(bytes), "queued.png");
  const { sdk, handle } = await launch({ prompt: "" });
  const session = sdk.runtime.session;
  session.idle = true;

  const registry = new Registry();
  const registered = registry.registerSdkSession({
    id: "sdk:pi-outbox-image", agent: "pi", name: "pi outbox image", cwd: "/repo/pi", agentSessionId: "agent:pi-outbox-image",
  });
  registry.applyDriverEvent(registered.id, { kind: "state", state: "idle", activity: null });
  // The supervisor stand-in forwards the outbox's turn to the real Pi driver, as the supervisor does.
  const supervisor = {
    send: async (_id: string, turn: never) => handle.send(turn),
    sendWhenIdle: async (_id: string, turn: never) => handle.sendIfIdle(turn),
  } as never;
  const outbox = new PendingTurnManager(registry, supervisor, { idleSettleMs: 0 });
  outbox.start();
  const before = session.deliveries.length;
  const queued = outbox.submit(registered.id, "see it", true, undefined, undefined, [{ uploadId: saved.uploadId, name: "queued.png" }]);
  assert.ok(queued.ok);
  for (let attempt = 0; attempt < 200 && session.deliveries.length === before; attempt += 1) await new Promise((r) => setTimeout(r, 20));
  assert.equal(session.deliveries.at(-1)!.text.includes("see it"), true);
  assert.deepEqual(session.deliveries.at(-1)!.images, [{ data: bytes.toString("base64"), mimeType: "image/png" }]);
});

test("expiry while encoding an image prevents the Pi SDK from accepting it", async (t) => {
  const png = join(home, "shot-after-expiry.png");
  writeFileSync(png, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  const { sdk, handle } = await launch({ prompt: "" });
  t.after(() => handle.stop());
  let now = 0;
  const run = new LiveRun(1000, () => now);
  const sending = handle.sendIfIdle(
    { text: "look", images: [{ path: png, mediaType: null }] },
    () => run.assertCanStart(),
  );
  // The read is already in flight, but Pi has not yet been handed the image.
  now = 1000;
  await assert.rejects(sending, LiveRunDraining);
  assert.equal(sdk.runtime.session.deliveries.length, 0);
});

test("an attachment whose type cannot be established is refused by name", async () => {
  const blob = join(home, "mystery.bin");
  writeFileSync(blob, "not an image");
  const { handle } = await launch({ prompt: "" });
  await assert.rejects(
    () => handle.send({ text: "look", images: [{ path: blob, mediaType: null }] }),
    /cannot tell what kind of image/,
  );
});

// ---- interrupt, clear, stop --------------------------------------------------------------

test("interrupt aborts the running turn and is a no-op on an idle one", async () => {
  const { sdk, handle } = await launch();
  const session = sdk.runtime.session;
  await handle.interrupt();
  assert.equal(session.aborts, 1);
  session.finish();
  await settle();
  // Interrupting a session that just finished must not error - being a moment late is not
  // a failure, and the pane path's Escape is a no-op on an idle composer too.
  await handle.interrupt();
  assert.equal(session.aborts, 1);
});

test("clearing context rebinds to the replacement conversation and says it was a clear", async () => {
  const { sdk, handle, events } = await launch();
  const first = sdk.runtime.session;
  await handle.clearContext!();
  await settle();
  const rebind = eventOfKind(events.filter((event) => event.kind === "bound").at(-1), "bound");
  assert.equal(rebind.agentSessionId, "replacement-1");
  assert.equal(rebind.cleared, true);
  // The old conversation's listener is gone, so a late event from it reaches nobody, and
  // the replacement has exactly one.
  assert.equal(first.listenerCount, 0);
  assert.equal(sdk.runtime.session.listenerCount, 1);
});

test("a clear that arrives MID-TURN aborts the old run and does not settle the new one", async () => {
  // The gap this closes: `clearContext` replaces the conversation while a turn may still be
  // in flight, and `deliver`'s continuation reads instance state - `this.settled`,
  // `completeTurn`, `note` - that the rebind has already moved onto the replacement. If the
  // OLD turn's completion were observed after that swap, its turn_done and its idle would be
  // published against a conversation that never ran it.
  const { sdk, handle, events } = await launch();
  const first = sdk.runtime.session;

  await handle.send({ text: "a turn that will not finish before the clear" });
  await settle();
  assert.equal(first.streaming, true, "the old conversation is mid-turn");

  await handle.clearContext!();
  await settle();

  assert.equal(first.aborts, 1, "Pi aborts the running turn as part of the replacement");
  assert.equal(first.streaming, false);
  const replacement = sdk.runtime.session;
  assert.notEqual(replacement, first);

  // Now let the abandoned turn's prompt settle LATE, which is the race itself.
  const turnDoneBefore = events.filter((event) => event.kind === "turn_done").length;
  first.finish();
  await settle();

  assert.equal(
    events.filter((event) => event.kind === "turn_done").length,
    turnDoneBefore,
    "the abandoned turn must not retire a reservation against the replacement",
  );
  // And the replacement is still the live conversation, still subscribed, still idle.
  assert.equal(sdk.runtime.session, replacement);
  assert.equal(replacement.listenerCount, 1);
  assert.equal(first.listenerCount, 0);
});

test("events from the replacement conversation reach the stream", async () => {
  const { sdk, handle, events } = await launch();
  await handle.clearContext!();
  await settle();
  const before = events.length;
  sdk.runtime.session.emit({ type: "agent_start" }, { type: "agent_settled" });
  await settle();
  assert.ok(events.length > before, "the driver re-subscribed to the replacement");
  assert.equal(events.at(-1)!.kind, "state");
});

test("a refused clear leaves the session usable rather than half-replaced", async () => {
  const { sdk, handle } = await launch();
  sdk.runtime.newSessionError = new Error("AccessDeniedException: not authorized");
  await assert.rejects(() => handle.clearContext!(), (err: PiFailure) => {
    assert.equal(err.kind, "access-denied");
    return true;
  });
  sdk.runtime.newSessionError = null;
  await handle.clearContext!();
  await settle();
  assert.equal(sdk.runtime.newSessions, 1);
});

test("stop aborts before disposing, reports an exit, and ends the stream", async () => {
  const { sdk, handle, events, done } = await launch();
  await handle.stop();
  await done;
  const session = sdk.runtime.session;
  // Aborted BEFORE disposal: `dispose` does not stop a running turn, so a session that was
  // streaming would go on spending against a conversation nobody is looking at.
  assert.equal(session.aborts, 1);
  assert.equal(sdk.runtime.disposals, 1);
  const exited = eventOfKind(events.at(-1), "exited");
  assert.equal(exited.resumable, true);
});

for (const succeeds of [true, false]) {
  test(`Pi runtime closure evidence ${succeeds ? "resolves after disposal" : "stays absent after disposal rejects"}`, async t => {
    const {sdk, handle, done} = await launch();
    const entered = deferred();
    const finish = deferred();
    const dispose = t.mock.method(sdk.runtime, "dispose", async () => {
      entered.resolve();
      await finish.promise;
      if (!succeeds) throw new Error("fixture disposal failed");
    });
    assert.equal(handle.runtimeClosed, undefined);
    const stopping = handle.stop();
    await entered.promise;
    assert.equal(handle.runtimeClosed, undefined);
    finish.resolve();
    if (!succeeds) {
      await assert.rejects(stopping, /fixture disposal failed/);
      assert.equal(handle.runtimeClosed, undefined);
      dispose.mock.restore();
      await handle.stop();
    } else await stopping;
    await done;
    assert.ok(handle.runtimeClosed);
    await handle.runtimeClosed;
  });
}

test("every control refuses after the driver has stopped", async () => {
  const { handle } = await launch();
  await handle.stop();
  await assert.rejects(() => handle.send({ text: "too late" }), /driver has stopped/);
  await assert.rejects(() => handle.sendIfIdle({ text: "too late" }), /driver has stopped/);
  await assert.rejects(() => handle.setEffort!("low"), /driver has stopped/);
  await assert.rejects(() => handle.setModel!("anthropic/claude-sonnet-5"), /driver has stopped/);
  await assert.rejects(() => handle.clearContext!(), /driver has stopped/);
  // Stopping twice is not a second stop.
  await handle.stop();
});

test("a live model change reaches Pi's session and updates what the card reports", async () => {
  const { sdk, handle, events } = await launch();
  await handle.setModel!("amazon-bedrock/anthropic.claude-3-5-sonnet");
  assert.deepEqual(sdk.runtime.session.modelChanges, [
    { provider: "amazon-bedrock", id: "anthropic.claude-3-5-sonnet" },
  ]);
  // And a model id Pi cannot even parse is refused before it reaches the session.
  await assert.rejects(() => handle.setModel!("bare-id"), /is not a Pi model id/);
  assert.equal(sdk.runtime.session.modelChanges.length, 1);
  assert.ok(events.length > 0);
});

// ---- pure helpers ---------------------------------------------------------------------

test("usage is reported flat, and deliberately carries no ledger identity", () => {
  const usage = usageFrom({
    modelId: "amazon-bedrock/deepseek.v3.2",
    stopReason: "stop",
    errorMessage: null,
    usage: { input: 10, output: 4, cacheRead: 2, cacheWrite: 1, reasoning: 3, costUsd: 0.02 },
  });
  assert.deepEqual(usage, {
    input: 10,
    output: 4,
    cacheRead: 2,
    cacheWrite: 1,
    reasoningOutput: 3,
    modelId: "amazon-bedrock/deepseek.v3.2",
    costUsd: 0.02,
  });
  // `turnId` and `models` travel together or not at all, and Pi mints no turn identity that
  // survives a restart - a resumed conversation would re-record turns already paid for.
  assert.equal("turnId" in usage!, false);
  assert.equal("models" in usage!, false);
  assert.equal(usageFrom(null), null);
  assert.equal(
    usageFrom({ modelId: null, stopReason: "stop", errorMessage: null, usage: null }),
    null,
  );
});

test("a tool's activity line is bounded and collapses its whitespace", () => {
  assert.equal(toolActivity("read", null), "read");
  assert.equal(toolActivity("bash", "git   status\n"), "bash: git status");
  const long = toolActivity("bash", "x".repeat(500));
  assert.ok(long.length < 120, long);
  assert.ok(long.endsWith("…"));
});

test("a session that never binds a file still reports an honest transcript path", async () => {
  const sdk = new FakePiSdk(new FakePiSession("in-memory", { sessionFile: null }));
  const handle = await piSdkSpec(fakePiSdkDeps(sdk)).launch(launchOptions());
  const { events } = collect(handle);
  await settle();
  assert.equal(eventOfKind(events[0], "bound").transcriptPath, null);
});

// `createRuntime` against a stand-in vendor.
//
// Everything above drives `piSdkSpec`, which is the right level for behaviour an operator
// can see. The ordering below is not visible from there: it only shows up when a SECOND
// factory invocation - the one a clear performs, while the previous session is still live
// and still answering - fails partway. The real vendor cannot be steered into that, because
// the model lookup that fails on the second invocation would already have failed on the
// first.
const { createRuntime } = await import("../src/server/harness/pi/sdk-deps.ts");

/** A `ModelRuntime` stand-in offering exactly the ids it was built with, and no others. */
function modelRuntime(name: string, offered: string[]) {
  return {
    name,
    getModel: (provider: string, id: string) =>
      offered.includes(id) ? { provider, id, name } : undefined,
    hasConfiguredAuth: () => true,
    checkAuth: async () => ({}),
  };
}

/**
 * A vendor stand-in whose services differ per factory invocation, so which one the runtime
 * ended up holding is observable. `newSession` re-enters the factory exactly as Pi's does.
 */
function standInVendor(
  runtimes: Array<ReturnType<typeof modelRuntime>>,
  onTrust?: (trusted: boolean) => void,
  onServices?: (options: { resourceLoaderOptions?: Record<string, unknown> }) => void,
) {
  let call = 0;
  let factory: (target: unknown) => Promise<unknown>;
  const target = {
    cwd: "/tmp/stand-in",
    agentDir: "/tmp/stand-in/agent",
    sessionManager: {},
  };
  const vendor = {
    getAgentDir: () => target.agentDir,
    createAgentSessionServices: async (options: {
      resourceLoaderReloadOptions: { resolveProjectTrust: () => Promise<boolean> };
      resourceLoaderOptions?: Record<string, unknown>;
    }) => {
      onServices?.(options);
      const trusted = await options.resourceLoaderReloadOptions.resolveProjectTrust();
      onTrust?.(trusted);
      return {
        cwd: target.cwd,
        agentDir: target.agentDir,
        modelRuntime: runtimes[Math.min(call++, runtimes.length - 1)],
        settingsManager: {},
        resourceLoader: {},
        diagnostics: [],
      };
    },
    createAgentSessionFromServices: async () => ({ session: {}, events: [] }),
    createBashToolDefinition: () => ({ name: "bash" }),
    SessionManager: { open: () => ({}), create: () => ({}) },
    createAgentSessionRuntime: async (f: (t: unknown) => Promise<unknown>) => {
      factory = f;
      await factory(target);
      return {
        session: { on: () => {}, off: () => {}, setModel: async () => {} },
        setRebindSession: () => {},
        newSession: async () => {
          await factory(target);
          return { cancelled: false };
        },
        dispose: async () => {},
      };
    },
  };
  return vendor as unknown as typeof import("@earendil-works/pi-coding-agent");
}

function runtimeOptions() {
  return {
    cwd: "/tmp/stand-in",
    sessionPath: null,
    model: { provider: "amazon-bedrock", id: "deepseek.v3.2" },
    thinkingLevel: null,
    projectTrust: false,
    appendSystemPrompt: [],
    toolEnv: {},
  };
}

test("a session skill folder reaches Pi's resource loader on launch and again on a clear", async () => {
  const seen: unknown[] = [];
  const runtime = await createRuntime(
    standInVendor([modelRuntime("skills", ["deepseek.v3.2"])], undefined, (options) => seen.push(options.resourceLoaderOptions?.additionalSkillPaths)),
    { ...runtimeOptions(), additionalSkillPaths: ["/state/session-skills/pi-1/pi"] },
  );
  try {
    await runtime.newSession();
    assert.deepEqual(seen, [["/state/session-skills/pi-1/pi"], ["/state/session-skills/pi-1/pi"]]);
  } finally { await runtime.dispose(); }

  // None given: the loader's option is not set at all, as before.
  const without: unknown[] = [];
  const plain = await createRuntime(
    standInVendor([modelRuntime("plain", ["deepseek.v3.2"])], undefined, (options) => without.push(options.resourceLoaderOptions && "additionalSkillPaths" in options.resourceLoaderOptions)),
    runtimeOptions(),
  );
  try {
    assert.deepEqual(without, [false]);
  } finally { await plain.dispose(); }
});

test("a resolved project-trust policy preserves allow and deny across replacement", async () => {
  for (const projectTrust of [false, true]) {
    const decisions: boolean[] = [];
    const options = Object.freeze({ ...runtimeOptions(), projectTrust });
    const runtime = await createRuntime(
      standInVendor([modelRuntime("trusted", ["deepseek.v3.2"])], (value) => decisions.push(value)),
      options,
    );
    try {
      assert.deepEqual(decisions, [projectTrust]);
      await runtime.newSession();
      assert.deepEqual(decisions, [projectTrust, projectTrust]);
      assert.equal(options.projectTrust, projectTrust);
    } finally { await runtime.dispose(); }
  }
});

test("a deferred project-trust policy is awaited and re-evaluated before resource loading", async () => {
  const decisions: boolean[] = [];
  let resolve!: (trusted: boolean) => void;
  let entered!: () => void;
  const decision = new Promise<boolean>((done) => { resolve = done; });
  const pending = new Promise<void>((done) => { entered = done; });
  let calls = 0;
  const projectTrust = async () => {
    calls += 1;
    entered();
    return calls === 1 ? decision : true;
  };
  const options = Object.freeze({ ...runtimeOptions(), projectTrust });
  const creating = createRuntime(
    standInVendor([modelRuntime("trusted", ["deepseek.v3.2"])], (value) => decisions.push(value)),
    options,
  );
  await Promise.race([
    pending,
    creating.then(() => { throw new Error("resource loading bypassed the project-trust policy"); }),
  ]);
  assert.deepEqual(decisions, [], "resource loading must wait for the policy's decision");
  resolve(false);
  const runtime = await creating;
  try {
    assert.deepEqual(decisions, [false]);
    await runtime.newSession();
    assert.equal(calls, 2);
    assert.deepEqual(decisions, [false, true]);
    assert.equal(options.projectTrust, projectTrust, "a resolved value cannot replace the policy");
  } finally { await runtime.dispose(); }
});

test("a rejected project-trust policy prevents resource loading", async () => {
  const decisions: boolean[] = [];
  await assert.rejects(createRuntime(
    standInVendor([modelRuntime("trusted", ["deepseek.v3.2"])], (value) => decisions.push(value)),
    { ...runtimeOptions(), projectTrust: async () => { throw new Error("trust resolver failed"); } },
  ), /trust resolver failed/);
  assert.deepEqual(decisions, []);
});

test("a clear that fails partway leaves the live session resolving against its OWN services", async () => {
  // First invocation offers the model, second does not: the credential lapsed or the model
  // was withdrawn between turns, which is the case the vendor itself surfaces as a throw.
  const live = modelRuntime("live", ["deepseek.v3.2"]);
  const runtime = await createRuntime(
    standInVendor([live, modelRuntime("half-built", [])]),
    runtimeOptions(),
  );

  await assert.rejects(
    () => runtime.newSession(),
    (err: unknown) => (err as PiFailure).kind === "model-unavailable",
  );

  // The old session is still the live one, so the model runtime it reaches has to be the
  // one it is actually running on - not the services the failed clear half-built.
  await assert.rejects(
    () => runtime.session.setModel({ provider: "amazon-bedrock", id: "nope" }),
    (err: unknown) => /amazon-bedrock\/nope/.test((err as PiFailure).message),
  );
  await runtime.session.setModel({ provider: "amazon-bedrock", id: "deepseek.v3.2" });
});

test("a clear that succeeds does move the live session onto the replacement services", async () => {
  const runtime = await createRuntime(
    standInVendor([modelRuntime("first", []), modelRuntime("second", ["deepseek.v3.2"])]),
    { ...runtimeOptions(), model: null },
  );
  await runtime.newSession();
  // `second` offers the model and `first` does not, so this resolving at all is the proof.
  await runtime.session.setModel({ provider: "amazon-bedrock", id: "deepseek.v3.2" });
});

// ---- workflow turn provenance lifecycle ----------------------------------------------------

test("piSdkSpec declares confirmStartedTranscriptTurn without native clientMessageIds", () => {
  const spec = piSdkSpec(fakePiSdkDeps(new FakePiSdk()));
  assert.equal(spec.confirmStartedTranscriptTurn, true);
  assert.equal(spec.clientMessageIds, undefined);
});

test("Pi SDK invokes turnLifecycle with baseline transcript offsets, refusal rollback, steered consumption, and abort cleanup", async () => {
  const { appendFileSync } = await import("node:fs");
  const { transcriptSnapshot } = await import("../src/server/transcript-boundary.ts");
  const dir = tempDir("pi-turn-lifecycle-");
  const transcriptFile = join(dir, "pi-turn-lifecycle.jsonl");
  const missingFile = join(dir, "pi-turn-lifecycle-missing.jsonl");
  rmSync(missingFile, { force: true });
  try {

  // 1) Brand-new session whose transcript file does not exist on disk yet reports offset 0 / fileId null.
  {
    const session = new FakePiSession("pi-missing-file", { sessionFile: missingFile });
    const { handle, events } = await launch({ prompt: "" }, (sdk) => {
      sdk.runtime.session = session;
    });
    const trace: string[] = [];
    assert.equal(
      await handle.send({
        text: "first packet",
        turnLifecycle: {
          beforeStart: (d) => trace.push(`beforeStart:${d?.priorSameFingerprint}:${d?.priorStartOffset}:${d?.priorStartFileId}`),
          onSettled: (phase, delivered) => trace.push(`onSettled:${phase}:${delivered}`),
        },
      }),
      "started",
    );
    assert.deepEqual(trace, ["beforeStart:0:0:null", "onSettled:accepted:true"]);
    session.emit({ type: "agent_settled" });
    session.finish();
    await settle();
    assert.deepEqual(trace, [
      "beforeStart:0:0:null",
      "onSettled:accepted:true",
      "onSettled:finished:true",
    ]);
    assert.equal(events.filter((e) => e.kind === "turn_done").length, 1);
    await handle.stop();
  }

  // 2) Existing transcript file: baseline offset/fileId reuse, refusal rollback, steered consumption,
  //    aborted unconsumed steer rollback, and clearContext per-session reset.
  writeFileSync(
    transcriptFile,
    JSON.stringify({ type: "session", id: "pi-lifecycle", cwd: "/repo", timestamp: new Date().toISOString() }) + "\n",
  );
  const baseline = transcriptSnapshot(transcriptFile)!;
  assert.ok(baseline && baseline.size > 0 && baseline.fileId);

  const session = new FakePiSession("pi-lifecycle", { sessionFile: transcriptFile });
  const { handle, sdk } = await launch({ prompt: "" }, (fake) => {
    fake.runtime.session = session;
  });
  const trace: string[] = [];
  const seenFileIds: Array<string | null | undefined> = [];
  try {
    // Direct start (1st "same text") -> accepted, then finish.
    assert.equal(
      await handle.send({
        text: "same text",
        turnLifecycle: {
          beforeStart: (d) => {
            seenFileIds.push(d?.priorStartFileId);
            trace.push(`t1:beforeStart:${d?.priorSameFingerprint}:${d?.priorStartOffset}`);
          },
          onSettled: (phase, delivered) => trace.push(`t1:${phase}:${delivered}`),
        },
      }),
      "started",
    );
    // Refused sendIfIdle while busy must roll back its fingerprint count and fire finished:false
    // without touching the active turn's lifecycle.
    assert.equal(
      await handle.sendIfIdle({
        text: "same text",
        turnLifecycle: {
          beforeStart: () => trace.push("idleRefused:beforeStart"),
          onSettled: (phase, delivered) => trace.push(`idleRefused:${phase}:${delivered}`),
        },
      }),
      null,
    );
    session.emit({ type: "message_end", assistant: null, user: true });

    // Grow transcript before subsequent sends so reuse of the original baseline is verified.
    appendFileSync(
      transcriptFile,
      JSON.stringify({
        type: "message",
        id: "m-1",
        parentId: null,
        timestamp: new Date().toISOString(),
        message: { role: "user", content: [{ type: "text", text: "same text" }] },
      }) + "\n",
    );

    // Steered turn 2 ("same text"): consumed via message_end(user:true) before abort.
    assert.equal(
      await handle.send({
        text: "same text",
        turnLifecycle: {
          beforeStart: (d) => {
            seenFileIds.push(d?.priorStartFileId);
            trace.push(`steerConsumed:beforeStart:${d?.priorSameFingerprint}:${d?.priorStartOffset}`);
          },
          onSettled: (phase, delivered) => trace.push(`steerConsumed:${phase}:${delivered}`),
        },
      }),
      "steered",
    );
    // Steered turn 3 ("same text"): NOT consumed before interrupt() aborts.
    assert.equal(
      await handle.send({
        text: "same text",
        turnLifecycle: {
          beforeStart: (d) => {
            seenFileIds.push(d?.priorStartFileId);
            trace.push(`steerAborted:beforeStart:${d?.priorSameFingerprint}:${d?.priorStartOffset}`);
          },
          onSettled: (phase, delivered) => trace.push(`steerAborted:${phase}:${delivered}`),
        },
      }),
      "steered",
    );

    // Emit user message_end for steerConsumed; queueMicrotask delivers its accepted callback.
    session.emit({ type: "message_end", assistant: null, user: true });
    await settle();
    assert.ok(trace.includes("steerConsumed:accepted:true"), "consumed steer must fire accepted after user message_end");
    assert.equal(trace.includes("steerAborted:accepted:true"), false, "unconsumed steer must not fire accepted");

    // Interrupt aborts the run: t1 and steerConsumed finish delivered=true, steerAborted finishes delivered=false
    // and rolls back its fingerprint count.
    await handle.interrupt();
    await settle();

    // Next turn ("same text") must see priorSameFingerprint: 2 (t1 + steerConsumed, NOT steerAborted)
    // and still reuse the original baseline offset & fileId.
    session.refusal = new Error("preflight rejected");
    await assert.rejects(
      () => handle.send({
        text: "same text",
        turnLifecycle: {
          beforeStart: (d) => {
            seenFileIds.push(d?.priorStartFileId);
            trace.push(`preflightRefused:beforeStart:${d?.priorSameFingerprint}:${d?.priorStartOffset}`);
          },
          onSettled: (phase, delivered) => trace.push(`preflightRefused:${phase}:${delivered}`),
        },
      }),
    );

    // Confirm preflightRefused also rolled back count (still 2).
    assert.equal(
      await handle.send({
        text: "same text",
        turnLifecycle: {
          beforeStart: (d) => {
            seenFileIds.push(d?.priorStartFileId);
            trace.push(`afterRefusal:beforeStart:${d?.priorSameFingerprint}:${d?.priorStartOffset}`);
          },
          onSettled: (phase, delivered) => trace.push(`afterRefusal:${phase}:${delivered}`),
        },
      }),
      "started",
    );

    // clearContext mid-turn settles afterRefusal on the old session and resets counts on the replacement.
    await handle.clearContext!();
    await settle();
    assert.equal(
      await handle.send({
        text: "same text",
        turnLifecycle: {
          beforeStart: (d) => trace.push(`replacement:beforeStart:${d?.priorSameFingerprint}:${d?.priorStartOffset}`),
          onSettled: (phase, delivered) => trace.push(`replacement:${phase}:${delivered}`),
        },
      }),
      "started",
    );
    sdk.runtime.session.emit({ type: "agent_settled" });
    sdk.runtime.session.finish();
    await settle();

    assert.deepEqual(seenFileIds, [baseline.fileId, baseline.fileId, baseline.fileId, baseline.fileId, baseline.fileId]);
    assert.deepEqual(trace, [
      `t1:beforeStart:0:${baseline.size}`,
      "t1:accepted:true",
      `steerConsumed:beforeStart:1:${baseline.size}`,
      `steerAborted:beforeStart:2:${baseline.size}`,
      "steerConsumed:accepted:true",
      "t1:finished:true",
      "steerConsumed:finished:true",
      "steerAborted:finished:false",
      `preflightRefused:beforeStart:2:${baseline.size}`,
      "preflightRefused:finished:false",
      `afterRefusal:beforeStart:2:${baseline.size}`,
      "afterRefusal:accepted:true",
      "afterRefusal:finished:true",
      "replacement:beforeStart:0:0",
      "replacement:accepted:true",
      "replacement:finished:true",
    ]);
  } finally {
    await handle.stop();
  }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- dispatched-fingerprint cap and callback isolation --------------------------------------

/** The per-session ceiling `PiSdkSession` keeps on remembered dispatch fingerprints. */
const FINGERPRINT_CAP = 256;

test("the dispatched-fingerprint cap keeps exactly 256 entries and evicts the oldest first", async () => {
  const { handle, sdk } = await launch({ prompt: "" });
  const session = sdk.runtime.session;
  try {
    /** Deliver one turn to completion and report how many earlier same-text turns the driver counted. */
    const deliver = async (text: string): Promise<number | undefined> => {
      let prior: number | undefined;
      const disposition = await handle.send({
        text,
        turnLifecycle: { beforeStart: (dispatch) => { prior = dispatch?.priorSameFingerprint; } },
      });
      assert.equal(disposition, "started");
      session.emit({ type: "agent_settled" });
      session.finish();
      await settle();
      return prior;
    };

    // 257 distinct texts: one past the cap, so exactly the oldest (fp-0) is dropped.
    for (let i = 0; i <= FINGERPRINT_CAP; i += 1) assert.equal(await deliver(`fp-${i}`), 0);

    // fp-1 survived the overflow: the cap is 256 retained, not 255, and eviction stopped at one.
    // The resend also touches it, moving it to the newest end.
    assert.equal(await deliver("fp-1"), 1);
    // fp-0 was the oldest and is gone, so its count and baseline restart. Re-adding it overflows
    // again and drops the oldest remaining entry, fp-2, because fp-1 was just touched.
    assert.equal(await deliver("fp-0"), 0);
    assert.equal(await deliver("fp-2"), 0);
    // The newest entry and the touched one are both still counted.
    assert.equal(await deliver(`fp-${FINGERPRINT_CAP}`), 1);
    assert.equal(await deliver("fp-1"), 2);
  } finally {
    await handle.stop();
  }
});

test("the dispatched-fingerprint cap never evicts a fingerprint that still has a queued steer", async () => {
  const { handle, sdk } = await launch({ prompt: "" });
  const session = sdk.runtime.session;
  try {
    // A running turn, then the steer whose fingerprint must survive: it is the OLDEST entry once
    // enough later steers queue behind it.
    assert.equal(await handle.send({ text: "busy-turn" }), "started");
    assert.equal(await handle.send({ text: "pinned-steer" }), "steered");
    // 255 more steers take the map to 257, which evicts the one unpinned entry: the running turn.
    for (let i = 1; i < FINGERPRINT_CAP; i += 1) {
      assert.equal(await handle.send({ text: `queued-${i}` }), "steered");
    }
    // One more: every entry is now a queued steer or the current text, so nothing is evictable
    // and the oldest pinned fingerprint must still be there. Without the pin it would go here.
    assert.equal(await handle.send({ text: `queued-${FINGERPRINT_CAP}` }), "steered");

    // The run ends with the queue drained as delivered, which keeps every count.
    session.emit({ type: "agent_settled" });
    session.finish();
    await settle();

    const priorOf = async (text: string): Promise<number | undefined> => {
      let prior: number | undefined;
      assert.equal(
        await handle.send({
          text,
          turnLifecycle: { beforeStart: (dispatch) => { prior = dispatch?.priorSameFingerprint; } },
        }),
        "started",
      );
      session.emit({ type: "agent_settled" });
      session.finish();
      await settle();
      return prior;
    };
    assert.equal(await priorOf("pinned-steer"), 1, "the pinned steer keeps its count");
    assert.equal(await priorOf(`queued-${FINGERPRINT_CAP}`), 1, "the newest queued steer keeps its count");
    assert.equal(await priorOf("busy-turn"), 0, "the unpinned running turn was the one evicted");
  } finally {
    await handle.stop();
  }
});

test("a throwing turnLifecycle callback is logged and neither fails the send nor stalls the turn", async () => {
  const logged: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => {
    const line = args.map(String).join(" ");
    if (line.includes("turn attribution callback failed")) logged.push(line);
  };
  try {
    const { handle, sdk, events } = await launch({ prompt: "" });
    const session = sdk.runtime.session;
    try {
      assert.equal(
        await handle.send({
          text: "throwing hooks",
          turnLifecycle: {
            beforeStart: () => { throw new Error("beforeStart boom"); },
            onSettled: (phase) => { throw new Error(`onSettled ${phase} boom`); },
          },
        }),
        "started",
      );
      session.emit({ type: "agent_settled" });
      session.finish();
      await settle();

      // The turn still completed, and the session is idle enough to take the next one.
      assert.equal(events.filter((e) => e.kind === "turn_done").length, 1);
      assert.equal(await handle.send({ text: "a later turn" }), "started");

      assert.equal(logged.length, 3);
      const [beforeStart = "", accepted = "", finished = ""] = logged;
      assert.match(beforeStart, /phase=beforeStart, session=pi-session-1.*beforeStart boom/);
      assert.match(accepted, /phase=accepted, session=pi-session-1.*onSettled accepted boom/);
      assert.match(finished, /phase=finished, session=pi-session-1.*onSettled finished boom/);
    } finally {
      await handle.stop();
    }
  } finally {
    console.error = original;
  }
});

// ---- Pi 1.10.0 dispatch outcome and interrupt ---------------------------------------------

test("a send is classified by Pi's own dispatch outcome, though Pi marks an idle start's run active first", async () => {
  const { handle, sdk } = await launch({ prompt: "" });
  const session = sdk.runtime.session;
  try {
    const trace: string[] = [];
    const lifecycle = (label: string) => ({
      onSettled: (phase?: string, delivered?: boolean) => trace.push(`${label}:${phase}:${delivered}`),
    });
    // The fake reports `streaming: true` at the moment Pi says `started`, as Pi 1.10.0 does, so
    // reading `streaming` would call this idle packet a steer and never accept it.
    assert.equal(await handle.send({ text: "idle packet", turnLifecycle: lifecycle("idle") }), "started");
    assert.deepEqual(trace, ["idle:accepted:true"]);

    // Into the running turn Pi answers `queued`: a steer, accepted only once Pi flushes it.
    assert.equal(await handle.send({ text: "steered packet", turnLifecycle: lifecycle("steer") }), "steered");
    assert.deepEqual(trace, ["idle:accepted:true"]);
    session.emit({ type: "message_end", assistant: null, user: true });
    session.emit({ type: "message_end", assistant: null, user: true });
    await settle();
    assert.deepEqual(trace, ["idle:accepted:true", "steer:accepted:true"]);
  } finally {
    await handle.stop();
  }
});

test("an interrupt drops the steers Pi keeps across an abort before it reports them undelivered", async () => {
  const { handle, sdk } = await launch({ prompt: "" });
  const session = sdk.runtime.session;
  try {
    let queuedWhenReported: number | null = null;
    assert.equal(await handle.send({ text: "running turn" }), "started");
    assert.equal(
      await handle.send({
        text: "queued packet",
        turnLifecycle: {
          onSettled: (phase, delivered) => {
            if (phase === "finished" && delivered === false) queuedWhenReported = session.queuedSteers.length;
          },
        },
      }),
      "steered",
    );
    assert.deepEqual(session.queuedSteers, ["queued packet"]);

    await handle.interrupt();
    await settle();

    // Pi's abort alone leaves the packet queued for the next run. It was reported undelivered
    // only after the queue was cleared, so the report is true and nothing lands unattributed.
    assert.equal(queuedWhenReported, 0);
    assert.deepEqual(session.queuedSteers, []);
  } finally {
    await handle.stop();
  }
});

test("an interrupt clears the queue of the session it aborted, not a replacement a clear installed meanwhile", async () => {
  const { handle, sdk, events } = await launch({ prompt: "" });
  const first = sdk.runtime.session;
  try {
    assert.equal(await handle.send({ text: "running turn" }), "started");
    const gate = deferred();
    first.abortGate = gate.promise;
    const interrupting = handle.interrupt();
    await settle();

    // The clear lands while the interrupt still awaits the first session's abort.
    await handle.clearContext!();
    const second = sdk.runtime.session;
    assert.notEqual(second, first);
    assert.equal(await handle.send({ text: "turn on the replacement" }), "started");
    const trace: string[] = [];
    assert.equal(
      await handle.send({
        text: "steer on the replacement",
        turnLifecycle: { onSettled: (phase, delivered) => trace.push(`${phase}:${delivered}`) },
      }),
      "steered",
    );
    const turnsDone = events.filter((e) => e.kind === "turn_done").length;

    gate.resolve();
    await interrupting;
    await settle();
    // The old session's interrupt neither drops the replacement's steer in Pi nor settles the
    // replacement's turn or reports its steer: that steer is accepted when Pi flushes it.
    assert.deepEqual(second.queuedSteers, ["steer on the replacement"]);
    assert.equal(events.filter((e) => e.kind === "turn_done").length, turnsDone);
    assert.deepEqual(trace, []);
    second.emit({ type: "message_end", assistant: null, user: true });
    second.emit({ type: "message_end", assistant: null, user: true });
    await settle();
    assert.deepEqual(trace, ["accepted:true"]);
  } finally {
    await handle.stop();
  }
});

test("a second interrupt waits for the first to clear Pi's queue before any steer is reported undelivered", async () => {
  const { handle, sdk } = await launch({ prompt: "" });
  const session = sdk.runtime.session;
  try {
    const reports: Array<number> = [];
    assert.equal(await handle.send({ text: "running turn" }), "started");
    assert.equal(
      await handle.send({
        text: "queued packet",
        turnLifecycle: {
          onSettled: (phase, delivered) => {
            if (phase === "finished" && delivered === false) reports.push(session.queuedSteers.length);
          },
        },
      }),
      "steered",
    );
    const gate = deferred();
    session.abortGate = gate.promise;
    const first = handle.interrupt();
    await settle();
    // Pi already reads idle, so without the wait this call would skip the abort and report now.
    const second = handle.interrupt();
    await settle();
    assert.deepEqual(reports, []);

    gate.resolve();
    await Promise.all([first, second]);
    assert.deepEqual(reports, [0]);
  } finally {
    await handle.stop();
  }
});

test("a prompt that starts after a clear replaced its session leaves the replacement's turn state alone", async () => {
  const { handle, sdk, events } = await launch({ prompt: "" });
  const first = sdk.runtime.session;
  try {
    const gate = deferred();
    first.preflightGate = gate.promise;
    const trace: string[] = [];
    const sending = handle.send({
      text: "late packet",
      turnLifecycle: { onSettled: (phase, delivered) => trace.push(`${phase}:${delivered}`) },
    });
    await settle();

    await handle.clearContext!();
    const second = sdk.runtime.session;
    assert.notEqual(second, first);
    const states = () => events.filter((e) => e.kind === "state");
    const before = states().length;

    gate.resolve();
    await sending;
    await settle();

    // The stale start never marks the replacement working, and the send still completes.
    assert.equal(states().length, before);
    assert.equal(states().at(-1)?.state, "idle");
    assert.equal(second.streaming, false);
  } finally {
    await handle.stop();
  }
});

test("an input Pi handled without queueing never takes the acceptance meant for the next steer", async () => {
  const { handle, sdk } = await launch({ prompt: "" });
  const session = sdk.runtime.session;
  try {
    const trace: string[] = [];
    const lifecycle = (label: string) => ({
      onSettled: (phase?: string, delivered?: boolean) => trace.push(`${label}:${phase}:${delivered}`),
    });
    assert.equal(await handle.send({ text: "running turn" }), "started");

    // A hook handles this one mid-run: Pi writes no user record for it and queues nothing.
    session.handleNext = true;
    await handle.send({ text: "handled input", turnLifecycle: lifecycle("handled") });
    assert.deepEqual(trace, ["handled:finished:false"]);

    assert.equal(await handle.send({ text: "real steer", turnLifecycle: lifecycle("steer") }), "steered");
    session.emit({ type: "message_end", assistant: null, user: true });
    session.emit({ type: "message_end", assistant: null, user: true });
    await settle();
    assert.deepEqual(trace, ["handled:finished:false", "steer:accepted:true"]);
  } finally {
    await handle.stop();
  }
});

test("an interrupt tells the operator which of their queued messages it dropped, and says nothing of workflow packets", async () => {
  const { handle, sdk, events } = await launch({ prompt: "" });
  const session = sdk.runtime.session;
  try {
    assert.equal(await handle.send({ text: "running turn" }), "started");
    // An operator send carries no lifecycle; a workflow packet carries one.
    assert.equal(await handle.send({ text: "please also check the   migration" }), "steered");
    assert.equal(
      await handle.send({ text: "workflow packet text", turnLifecycle: { onSettled: () => {} } }),
      "steered",
    );
    assert.equal(session.queuedSteers.length, 2);

    await handle.interrupt();
    await settle();

    assert.deepEqual(session.queuedSteers, []);
    const note = events.filter((e) => e.kind === "state").at(-1);
    assert.equal(note?.state, "idle");
    assert.match(note?.activity ?? "", /A queued message was not delivered\. Send again: "please also check the migration"$/);
  } finally {
    await handle.stop();
  }
});

test("an interrupt on a replacement session aborts it rather than joining the replaced session's pending interrupt", async () => {
  const { handle, sdk } = await launch({ prompt: "" });
  const first = sdk.runtime.session;
  const gate = deferred();
  try {
    assert.equal(await handle.send({ text: "running turn" }), "started");
    first.abortGate = gate.promise;
    const firstInterrupt = handle.interrupt();
    await settle();

    await handle.clearContext!();
    const second = sdk.runtime.session;
    assert.equal(await handle.send({ text: "turn on the replacement" }), "started");
    assert.equal(second.streaming, true);

    // The first session's abort is still pending, and this interrupt must not wait on it.
    const outcome = await Promise.race([
      handle.interrupt().then(() => "aborted"),
      settle().then(() => "still waiting on the replaced session"),
    ]);
    assert.equal(outcome, "aborted");
    assert.equal(second.aborts, 1);
    assert.equal(second.streaming, false);
    gate.resolve();
    await firstInterrupt;
  } finally {
    // Idempotent: a failed assertion above must not leave the gated abort holding `stop`.
    gate.resolve();
    await handle.stop();
  }
});

test("a send that arrives while an interrupt is still aborting waits, then starts a turn the interrupt does not touch", async () => {
  const { handle, sdk, events } = await launch({ prompt: "" });
  const session = sdk.runtime.session;
  try {
    assert.equal(await handle.send({ text: "running turn" }), "started");
    const gate = deferred();
    session.abortGate = gate.promise;
    const interrupting = handle.interrupt();
    await settle();

    // Pi already reads idle, so this send would start a turn the interrupt then clears and completes.
    const sending = handle.send({ text: "next turn" });
    await settle();
    assert.equal(session.deliveries.length, 1);

    gate.resolve();
    await interrupting;
    assert.equal(await sending, "started");
    assert.equal(session.deliveries.length, 2);
    assert.equal(session.streaming, true);
    await settle();
    assert.equal(events.filter((e) => e.kind === "state").at(-1)?.state, "working");
  } finally {
    await handle.stop();
  }
});

test("an interrupt on a replacement session keeps its own abort settlement when the replaced session's interrupt exits first", async () => {
  const { handle, sdk } = await launch({ prompt: "" });
  const first = sdk.runtime.session;
  const firstGate = deferred();
  const secondGate = deferred();
  try {
    assert.equal(await handle.send({ text: "running turn" }), "started");
    first.abortGate = firstGate.promise;
    const firstInterrupt = handle.interrupt();
    await settle();

    await handle.clearContext!();
    const second = sdk.runtime.session;
    assert.equal(await handle.send({ text: "turn on the replacement" }), "started");
    const finished: Array<{ delivered: boolean; queued: number }> = [];
    assert.equal(
      await handle.send({
        text: "workflow packet",
        turnLifecycle: {
          onSettled: (phase, delivered) => {
            if (phase === "finished") finished.push({ delivered: Boolean(delivered), queued: second.queuedSteers.length });
          },
        },
      }),
      "steered",
    );
    assert.equal(second.queuedSteers.length, 1);

    // Pi settles the replacement only once its run unwinds, which is after the first interrupt is done.
    second.abortGate = secondGate.promise;
    second.settleAfterGate = true;
    const secondInterrupt = handle.interrupt();
    await settle();
    firstGate.resolve();
    await firstInterrupt;
    await settle();
    assert.deepEqual(finished, [], "the first interrupt's exit must not release the second's abort");

    secondGate.resolve();
    await secondInterrupt;
    await settle();
    // Reported undelivered, and only after the interrupt had cleared the steer Pi kept.
    assert.deepEqual(finished, [{ delivered: false, queued: 0 }]);
  } finally {
    firstGate.resolve();
    secondGate.resolve();
    await handle.stop();
  }
});

test("a send that waited out an interrupt does not reach Pi if the driver stopped in the meantime", async () => {
  const { handle, sdk } = await launch({ prompt: "" });
  const session = sdk.runtime.session;
  const gate = deferred();
  try {
    assert.equal(await handle.send({ text: "running turn" }), "started");
    session.abortGate = gate.promise;
    const interrupting = handle.interrupt();
    await settle();

    const sending = handle.send({ text: "too late" });
    const outcome = sending.then(() => "delivered", (err: Error) => err.message);
    await settle();
    const stopping = handle.stop();
    gate.resolve();
    await interrupting;
    await stopping;

    assert.match(await outcome, /driver has stopped/);
    assert.equal(session.deliveries.length, 1);
  } finally {
    gate.resolve();
    await handle.stop();
  }
});

test("a pending send that Pi handled leaves the count of a newer send of the same text alone", async () => {
  const { handle, sdk } = await launch({ prompt: "" });
  const session = sdk.runtime.session;
  const gate = deferred();
  try {
    // The first X is held in Pi's input hooks, so it is counted but not yet queued or pinned.
    session.preflightGate = gate.promise;
    const pending = handle.send({ text: "repeated text" });
    await settle();

    const deliver = async (text: string): Promise<number | undefined> => {
      let prior: number | undefined;
      assert.equal(
        await handle.send({
          text,
          turnLifecycle: { beforeStart: (dispatch) => { prior = dispatch?.priorSameFingerprint; } },
        }),
        "started",
      );
      session.emit({ type: "agent_settled" });
      session.finish();
      await settle();
      return prior;
    };
    // Enough distinct sends to evict the pending X's entry, then a fresh X that starts its own.
    for (let i = 0; i < FINGERPRINT_CAP; i += 1) assert.equal(await deliver(`other-${i}`), 0);
    assert.equal(await deliver("repeated text"), 0);

    // Pi's hook now swallows the first X, which rolls back ITS count and no one else's.
    session.handleNext = true;
    gate.resolve();
    await pending;
    await settle();

    assert.equal(await deliver("repeated text"), 1, "the newer send's count survived the older one's rollback");
  } finally {
    gate.resolve();
    await handle.stop();
  }
});

test("a send whose image encoding outlasts the start of an interrupt waits for that interrupt before it reaches Pi", async () => {
  // A FIFO holds the encode open until the test writes to it, so the interrupt can begin mid-encode.
  const fifoDir = tempDir("pi-sdk-fifo-");
  const fifo = join(fifoDir, "gated-shot.png");
  execFileSync("mkfifo", [fifo]);
  let released = false;
  const release = async (): Promise<void> => {
    if (released) return;
    released = true;
    await writeFile(fifo, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  };
  const { handle, sdk } = await launch({ prompt: "" });
  const session = sdk.runtime.session;
  const gate = deferred();
  try {
    assert.equal(await handle.send({ text: "running turn" }), "started");
    const sending = handle.send({ text: "with an image", images: [{ path: fifo, mediaType: null }] });
    await settle();
    assert.equal(session.deliveries.length, 1, "the send is blocked reading the image");

    // The interrupt starts only now, after the send passed the point where it used to look.
    session.abortGate = gate.promise;
    const interrupting = handle.interrupt();
    await settle();
    await release();
    // Wait out the encode: a send that skipped the interrupt would reach Pi within a few
    // milliseconds of it, so one that has not by now is waiting on the interrupt.
    const deadline = Date.now() + 300;
    while (session.deliveries.length === 1 && Date.now() < deadline) {
      await new Promise<void>((resolve) => setTimeout(resolve, 5));
    }
    assert.equal(session.deliveries.length, 1, "no prompt reaches Pi while the interrupt is still aborting");

    gate.resolve();
    await interrupting;
    assert.equal(await sending, "started");
    assert.equal(session.deliveries.length, 2);
    assert.equal(session.deliveries[1]!.images.length, 1);
  } finally {
    gate.resolve();
    await release();
    await handle.stop();
    rmSync(fifoDir, { recursive: true, force: true });
  }
});
