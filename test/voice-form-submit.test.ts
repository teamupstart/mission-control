import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test, { type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { FormCaptures, type FormCaptureUpdate } from "../src/server/voice/form-capture.ts";
import { createVoiceFormService } from "../src/server/voice/form-conversation.ts";
import { VoiceFormOwner } from "../src/server/voice/form-owner.ts";
import { VoiceFormProviders } from "../src/server/voice/form-providers.ts";
import { dispatchForm, dispatchSubmissionDigest, dispatchVoiceAction, voiceForms, VOICE_FORM_CLAIM_HEADER,
  VOICE_FORM_OPERATION_HEADER, type FormClaimBinding, type FormInstruction, type FormRequestChannel,
  type FormState } from "../src/shared/voice-form-targets.ts";
import { DispatchSchema } from "../src/shared/protocol.ts";
import { FormVersions } from "../src/web/lib/voice-forms.ts";
import { tempDir } from "./temp-root.mjs";

const primary = dispatchVoiceAction("dispatch", true);
const backlog = dispatchVoiceAction("backlog", true);
const taskBinding = { target: dispatchForm.id, submissionDigest: "a".repeat(64) } satisfies FormClaimBinding;

function fixture(t: TestContext) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let now = 10_000_000;
  let serial = 0;
  let intent = "Original task";
  let editVersion = 0;
  let instance = "";
  const windowId = crypto.randomUUID();
  const versions = new FormVersions();
  const config = { repository: "demo" as string | null, confidence: 0, unsure: [] as string[],
    actions: [primary, backlog], focused: true, available: true, fail: false, listener: "listener", noChanges: false };
  const requests: { reference: string; windowId: string; channel?: FormRequestChannel }[] = [];
  const actions = new Map<string, string>();
  const attempts: { action: string; intent: string }[] = [];
  const turns: string[] = [];
  const service = createVoiceFormService({ providers: new VoiceFormProviders({
    decisionSettings: () => ({ preference: "off", saved: {}, env: {} }),
    model: provider => provider === "claude" ? "haiku" : null,
    prepare: async () => ({ credential: "fixture", run: async prompt => {
      const last = JSON.parse(prompt).speech.at(-1).text as string;
      turns.push(last);
      if (config.fail) throw Error("transport disconnected");
      const patch = config.noChanges ? {
        set: {}, unsure: [], submitIntent: { wants: false, confidence: 0 },
      } : {
        set: { intent: last }, unsure: config.unsure, submitIntent: { wants: true, confidence: config.confidence },
      };
      return { model: "fixture", text: JSON.stringify(patch) };
    } }),
  }) });
  const ledger = new FormCaptures(() => now, (cb, ms) => setTimeout(cb, ms), timer => clearTimeout(timer as NodeJS.Timeout), () => {});
  const cover = t.mock.fn((deadline: number, signal: AbortSignal) => ledger.openCheck("listener", "revision", deadline, signal));
  const owner = new VoiceFormOwner({
    enabled: () => config.available,
    current: () => config.focused ? { windowId, focused: true, cards: [], formTargets: [dispatchForm.id] } : undefined,
    confirm: async () => config.focused, protected: () => false, editorClaimed: () => false,
    open: scope => service.open(scope), request: (target, reference, channel) => requests.push({ reference, windowId: target, channel }),
    nowUs: () => now, cover, listener: () => config.listener,
  });
  const stop = ledger.subscribe(event => owner.receive(event));
  t.after(() => { owner.dispose(); stop(); });

  function state(overrides: Partial<FormState> = {}): FormState {
    const { fields } = dispatchForm;
    return { ...versions.read(dispatchForm.id, [
      { id: "repository", ...fields.repository, value: config.repository, options: [{ id: "demo", label: "Demo" }] },
      { id: "kind", ...fields.kind, value: "ship", options: [{ id: "ship", label: "Ship" }] },
      { id: "intent", ...fields.intent, value: intent },
      { id: "labels", ...fields.labels, value: "" },
      { id: "model", ...fields.model, value: null },
      { id: "effort", ...fields.effort, value: null },
    ], config.actions), editVersion, unsure: config.unsure, ...overrides };
  }
  function take<K extends FormInstruction["kind"]>(kind: K, channel?: FormRequestChannel) {
    const index = requests.findIndex(request => request.channel === channel);
    assert.notEqual(index, -1, `missing ${kind}`);
    const { reference } = requests.splice(index, 1)[0]!;
    const message = owner.exchange({ kind: "take", reference, windowId });
    assert.ok(message && message !== true);
    assert.equal(message.kind, kind);
    assert.equal(owner.exchange({ kind: "take", reference, windowId }), undefined);
    if (message.kind === "execute") actions.set(message.attempt, message.action.id);
    return { message: message as FormInstruction & { kind: K }, reference };
  }
  function takeCountdown() {
    const { message, reference } = take("submission", "submission");
    assert.equal(message.status, "countdown");
    presentCountdown(reference);
    return message;
  }
  function presentCountdown(reference: string) {
    const started = owner.exchange({ kind: "countdown-presented", reference, windowId, instance });
    assert.equal(started?.kind, "countdown-started");
    return started;
  }
  function snapshot(kind: "open" | "read" | "apply" | "rewind") {
    const { message, reference } = take(kind);
    instance = message.instance;
    if (message.kind === "apply" && typeof message.patch.set.intent === "string") intent = message.patch.set.intent;
    const acknowledged = state();
    assert.equal(owner.exchange({ kind: "snapshot", reference, windowId, instance, ...acknowledged }), true);
    return acknowledged.snapshot.version;
  }
  function speech(text: string, options: Partial<FormCaptureUpdate> = {}) {
    now += 1000;
    return owner.receive({
      text, id: `phrase-${++serial}`, atUs: now, onsetUs: now, sequence: 1, phase: "final",
      held: false, releaseVerified: false, capability: "activity", speech: "ended", replacement: false, ...options,
    });
  }
  function audioStart(id: string, onsetUs: number) {
    assert.equal(ledger.report("listener", "revision", id, false,
      { stream: ledger.stream!, onsetUs, atUs: onsetUs, sequence: 1, phase: "start" }), true);
  }
  function audioFinal(id: string, onsetUs: number, text: string) {
    assert.equal(ledger.final("listener", "revision", id, onsetUs, text, false, true), true);
  }
  function audioPause(id: string, onsetUs: number, text: string) {
    const sample = { stream: ledger.stream!, onsetUs, atUs: now };
    assert.equal(ledger.report("listener", "revision", id, false, { ...sample, sequence: 2, phase: "words", text }), true);
    assert.equal(ledger.report("listener", "revision", id, false, { ...sample, sequence: 3, phase: "pause" }), true);
  }
  function invalidateAudio(id: string, onsetUs: number) {
    assert.equal(ledger.report("listener", "revision", id, false,
      { stream: ledger.stream!, onsetUs, atUs: now, sequence: 2, phase: "invalidated" }), true);
  }
  const check = () => {
    const requested = ledger.pending("listener", "revision", true);
    assert.ok(requested);
    return requested;
  };
  function confirm(request: ReturnType<typeof check>, valid = true) {
    return ledger.acknowledge("listener", "revision", { stream: ledger.stream!, ...request,
      coverage: valid ? { fromUs: request.openedUs, throughUs: now } : null });
  }
  function reserveClaim(attempt: string, overrides: Partial<FormState> = {}, binding: FormClaimBinding | null = taskBinding) {
    const input = { kind: "claim" as const, reference: attempt, windowId, instance, ...state(overrides), binding: binding ?? undefined };
    assert.equal(owner.exchange({ ...input, windowId: crypto.randomUUID() }), undefined);
    if (owner.exchange(input) !== true) return false;
    assert.equal(owner.exchange(input), undefined, "a second claim cannot repeat the dispatch");
    return true;
  }
  function beginWrite(attempt: string, action = actions.get(attempt)!, digest = taskBinding.submissionDigest) {
    return owner.beginNativeSubmission(dispatchForm.id, attempt,
      (offered, binding) => offered.id === action && binding?.submissionDigest === digest);
  }
  function write(attempt: string, action = actions.get(attempt)!) {
    const submission = beginWrite(attempt, action);
    if (!submission?.commit()) return false;
    attempts.push({ action, intent });
    assert.equal(submission.commit(), false, "a claimed action can write only once");
    assert.equal(beginWrite(attempt, action), undefined);
    return true;
  }
  function claim(attempt: string, overrides: Partial<FormState> = {}) {
    return reserveClaim(attempt, overrides) && write(attempt);
  }
  return {
    owner, config, requests, turns, attempts, take, takeCountdown, presentCountdown, snapshot, speech, audioStart, audioFinal, audioPause, invalidateAudio, check, confirm, claim, cover, reserveClaim, beginWrite, write,
    at(us: number) { now = us; },
    tick(ms: number) { now += ms * 1000; t.mock.timers.tick(ms); },
    async open(capability: FormCaptureUpdate["capability"] = "activity") {
      assert.equal(speech("Dispatch", { capability }), true);
      await setImmediate();
      snapshot("open");
    },
    async patch(text: string, options?: Partial<FormCaptureUpdate>) {
      assert.equal(speech(text, options), true);
      snapshot("read");
      await setImmediate();
      return snapshot("apply");
    },
    edit(text: string) {
      intent = text;
      editVersion++;
      assert.equal(owner.exchange({ kind: "edit", windowId, instance, ...state(), editVersion }), true);
    },
    settle(reference: string) {
      assert.equal(owner.exchange({ kind: "settle", windowId, instance, reference }), true);
    },
    stop(reference: string) {
      assert.equal(owner.exchange({ kind: "stop", windowId, instance, reference }), true);
    },
  };
}

test("local grammar preserves action labels and rejects a false-send corpus", () => {
  const command = (text: string) => voiceForms.command(dispatchForm.id, text, [primary, backlog]);
  for (const text of ["Send it.", "SUBMIT!", "Dispatch now", "Add to backlog…"]) {
    assert.equal(command(text)?.kind, "send");
  }
  for (const text of ["Dispatch", "send", "submit button", "Fix the submit button", "Add to backlog is disabled",
    "Document the Send it command", "“Send it”", '"submit"', "Please dispatch now", "Never send it", "Don’t dispatch now"]) {
    assert.equal(command(text), undefined, text);
  }
  for (const text of ["Cancel", "stop.", "WAIT!", "Hold on", "don’t send", "do not send", "Don't submit", "do not submit"]) {
    assert.equal(command(text)?.kind, "stop");
  }
  assert.deepEqual(voiceForms.command(dispatchForm.id, "Add to backlog", [primary]), { kind: "send", action: undefined });
});

test("an explicit command is single-use and its provisional prefix has no effect", async t => {
  const f = fixture(t);
  await f.open("final-only");
  f.speech("send it", { id: "command", phase: "pause", speech: "paused", held: true });
  assert.deepEqual(f.requests, []);
  f.speech("send it", { id: "command", sequence: 2, held: true, releaseVerified: true });
  const { attempt, action } = f.take("execute", "submission").message;
  assert.deepEqual(action, primary);
  assert.equal(f.claim(attempt), true);
  f.settle(attempt);
  assert.equal(f.claim(attempt), false);
  assert.deepEqual(f.attempts, [{ action: "primary", intent: "Original task" }]);
  assert.deepEqual(f.turns, []);
});

test("the native task route refuses text/plain even for a valid operator voice claim", async t => {
  const { buildApp } = await import("../src/server/routes.ts");
  const { Registry } = await import("../src/server/registry.ts");
  const { TaskManager } = await import("./helpers/task-manager-fixture.ts");
  const registry = new Registry();
  const tasks = new TaskManager(registry);
  const app = buildApp({ registry, tasks, reviews: {} as never, queues: {} as never });
  const repoRoot = tempDir("voice-form-native-route-");
  execFileSync("git", ["init", "-q", "-b", "main", repoRoot]);

  const f = fixture(t);
  registry.voiceRouter!.formOwner = f.owner;
  await f.open("final-only");
  f.speech("Add to backlog", { id: "command", held: true, releaseVerified: true });
  const { attempt, action } = f.take("execute", "submission").message;
  assert.deepEqual(action, backlog);
  const input = { repoRoot, title: "Original task", intent: "Original task", backlog: true, workflowId: null };
  const binding = { target: dispatchForm.id, submissionDigest: dispatchSubmissionDigest(DispatchSchema.parse(input)) };
  assert.equal(f.reserveClaim(attempt, {}, binding), true);
  const headers = {
    host: "localhost", origin: "http://localhost",
    [VOICE_FORM_CLAIM_HEADER]: attempt, [VOICE_FORM_OPERATION_HEADER]: "backlog",
  };
  const submit = (contentType: string) => app.request("/api/tasks", {
    method: "POST", headers: { ...headers, "content-type": contentType }, body: JSON.stringify(input),
  });
  const nativeTasks = () => app.request("/api/tasks", { headers: { host: "localhost" } });
  const rejected = await submit("text/plain");
  assert.equal(rejected.status, 403, await rejected.clone().text());
  assert.deepEqual(await rejected.json(), { error: "forbidden", confirmedRefusal: true });
  const empty = await nativeTasks();
  assert.equal(empty.status, 200);
  assert.deepEqual(await empty.json(), []);

  // Only the content type changes. This proves the first refusal did not mask a
  // bad binding, an expired claim, or an otherwise-invalid dispatch.
  const accepted = await submit("application/json");
  assert.equal(accepted.status, 200, await accepted.clone().text());
  const stored = await nativeTasks();
  assert.equal(stored.status, 200);
  assert.deepEqual((await stored.json() as Array<{ intent: string }>).map(row => row.intent), [input.intent]);
});

test("a final-only listener leaves affirmative intent unconfirmed and allows a fresh command", async t => {
  const f = fixture(t);
  await f.open("final-only");
  f.config.confidence = 0.98;
  await f.patch("Fix login and send it", { capability: "final-only" });
  const { message } = f.take("submission", "submission");
  assert.equal(message.status, "unconfirmed");
  assert.equal(f.cover.mock.callCount(), 0);
  assert.deepEqual(f.requests, []);
  assert.deepEqual(f.attempts, []);

  f.speech("send it", { capability: "final-only" });
  const { attempt } = f.take("execute", "submission").message;
  assert.equal(f.claim(attempt), true);
  f.settle(attempt);
  assert.equal(f.claim(attempt), false);
  assert.deepEqual(f.attempts, [{ action: "primary", intent: "Fix login and send it" }]);
  assert.deepEqual(f.turns, ["Fix login and send it"]);
});

test("replacing the listener invalidates a taken execution with the same window and draft", async t => {
  const f = fixture(t);
  await f.open();
  f.speech("send it");
  const { attempt } = f.take("execute", "submission").message;
  f.config.listener = "replacement listener";

  assert.equal(f.reserveClaim(attempt), false);
  assert.equal(f.write(attempt), false);
  assert.deepEqual(f.attempts, []);
});

test("replacing the listener after claim acceptance prevents the native write", async t => {
  const f = fixture(t);
  await f.open();
  f.speech("send it");
  const { attempt } = f.take("execute", "submission").message;
  assert.equal(f.reserveClaim(attempt), true);
  const pending = f.beginWrite(attempt);
  assert.ok(pending);
  f.config.listener = "replacement listener";

  assert.equal(pending.commit(), false);
  assert.deepEqual(f.attempts, []);
});

test("only the matching request owns native preparation and can release a refusal", async t => {
  const f = fixture(t);
  await f.open();
  f.speech("send it");
  const { attempt } = f.take("execute", "submission").message;
  assert.equal(f.reserveClaim(attempt), true);
  assert.equal(f.beginWrite(attempt, "backlog"), undefined);
  assert.equal(f.beginWrite(attempt, "primary", "b".repeat(64)), undefined);
  const refused = f.beginWrite(attempt);
  assert.ok(refused);
  assert.equal(f.beginWrite(attempt), undefined, "a duplicate cannot take over a native check in progress");
  refused.refuse();
  assert.equal(refused.commit(), false);
  assert.equal(f.beginWrite(attempt), undefined);

  f.speech("send it");
  const next = f.take("execute", "submission").message.attempt;
  assert.equal(f.reserveClaim(next), true);
  refused.refuse();
  assert.equal(f.write(next), true);
  assert.deepEqual(f.attempts, [{ action: "primary", intent: "Original task" }]);
});

test("Dispatch refuses a missing or invalid task binding and accepts a fresh bound claim", async t => {
  const f = fixture(t);
  await f.open();
  for (const binding of [null, { ...taskBinding, submissionDigest: "invalid" }, { ...taskBinding, ticket: "extra" }]) {
    f.speech("send it");
    const { attempt } = f.take("execute", "submission").message;
    assert.equal(f.reserveClaim(attempt, {}, binding), false);
    assert.equal(f.take("submission", "submission").message.status, "unavailable");
    assert.equal(f.write(attempt), false);
  }

  f.speech("send it");
  const next = f.take("execute", "submission").message.attempt;
  assert.equal(f.claim(next), true);
  f.settle(next);
  assert.deepEqual(f.attempts, [{ action: "primary", intent: "Original task" }]);
});

test("a recognized stop revokes a claimed action until the native write takes it", async t => {
  const f = fixture(t);
  await f.open();
  f.speech("send it");
  const { attempt } = f.take("execute", "submission").message;
  assert.equal(f.reserveClaim(attempt), true);
  f.speech("cancel");
  assert.equal(f.take("submission", "submission").message.status, "stopped");
  assert.equal(f.write(attempt), false);
  assert.deepEqual(f.attempts, []);

  f.speech("send it");
  const next = f.take("execute", "submission").message.attempt;
  assert.equal(f.claim(next), true);
  f.speech("cancel");
  assert.deepEqual(f.requests, [], "a write already admitted by the native route cannot be stopped");
  f.settle(next);
  assert.deepEqual(f.attempts, [{ action: "primary", intent: "Original task" }]);
});

test("a claimed send ignores a repeated command and keeps a spoken correction for a fresh send", async t => {
  const f = fixture(t);
  await f.open();
  f.speech("send it");
  const { attempt } = f.take("execute", "submission").message;
  assert.equal(f.reserveClaim(attempt), true);
  f.speech("Add to backlog");
  assert.deepEqual(f.requests, []);

  f.config.confidence = 1;
  f.speech("Fix login and cover expired links");
  assert.equal(f.take("submission", "submission").message.status, "stopped");
  assert.equal(f.write(attempt), false);
  f.snapshot("read");
  await setImmediate();
  f.snapshot("apply");
  assert.deepEqual(f.requests, []);
  assert.deepEqual(f.attempts, []);

  f.speech("send it");
  const next = f.take("execute", "submission").message.attempt;
  assert.equal(f.claim(next), true);
  f.settle(next);
  assert.deepEqual(f.attempts, [{ action: "primary", intent: "Fix login and cover expired links" }]);
});

test("speech starting after an explicit claim blocks the write while recognition is pending", async t => {
  const f = fixture(t);
  await f.open();
  f.speech("send it");
  const { attempt } = f.take("execute", "submission").message;
  assert.equal(f.reserveClaim(attempt), true);

  const onsetUs = 10_003_000;
  f.at(onsetUs);
  f.audioStart("unresolved-speech", onsetUs);

  assert.equal(f.write(attempt), false);
  assert.deepEqual(f.attempts, []);
});

test("the native write rejects a different action and an expired claim", async t => {
  const f = fixture(t);
  await f.open();
  f.speech("send it");
  const { attempt } = f.take("execute", "submission").message;
  assert.equal(f.reserveClaim(attempt), true);
  assert.equal(f.write(attempt, "backlog"), false);
  // Advance the monotonic clock without running the expiry callback.
  f.at(20_000_000);
  assert.equal(f.write(attempt), false);
  assert.deepEqual(f.attempts, []);
});

test("a queued send drains only the prior accepted turn", async t => {
  const f = fixture(t);
  await f.open();
  f.config.confidence = 1;
  f.speech("Finish the login change");
  f.snapshot("read");
  f.speech("send it");
  assert.equal(f.take("submission", "submission").message.status, "queued");
  await setImmediate();
  f.snapshot("apply");
  assert.equal(f.claim(f.take("execute", "submission").message.attempt), true);
  assert.deepEqual(f.attempts, [{ action: "primary", intent: "Finish the login change" }]);
  assert.deepEqual(f.turns, ["Finish the login change"]);
});

test("a queued send waits for the preceding capture's final and its patch acknowledgment", async t => {
  const f = fixture(t);
  await f.open();
  const onsetUs = 10_010_000;
  f.at(onsetUs);
  f.audioStart("preceding", onsetUs);
  f.speech("send it");
  assert.equal(f.take("submission", "submission").message.status, "queued");
  assert.deepEqual(f.requests, []);
  assert.deepEqual(f.turns, []);
  assert.deepEqual(f.attempts, []);

  const intent = "Finish the login change and cover expired links";
  f.at(10_025_000);
  f.audioFinal("preceding", onsetUs, intent);
  f.snapshot("read");
  await setImmediate();
  assert.deepEqual(f.turns, [intent]);
  assert.equal(f.requests.length, 1);
  assert.deepEqual(f.attempts, []);
  f.snapshot("apply");

  const { attempt } = f.take("execute", "submission").message;
  assert.equal(f.claim(attempt), true);
  f.settle(attempt);
  assert.deepEqual(f.attempts, [{ action: "primary", intent }]);
});

test("two send commands produce one write when the preceding capture finishes last", async t => {
  const f = fixture(t);
  await f.open();
  const onsetUs = 10_010_000;
  f.at(onsetUs);
  f.audioStart("preceding", onsetUs);
  f.speech("send it");
  assert.equal(f.take("submission", "submission").message.status, "queued");
  assert.deepEqual(f.requests, []);

  f.at(10_025_000);
  f.audioFinal("preceding", onsetUs, "send it");
  const { attempt } = f.take("execute", "submission").message;
  assert.equal(f.claim(attempt), true);
  f.settle(attempt);
  assert.deepEqual(f.requests, []);
  assert.deepEqual(f.turns, []);
  assert.deepEqual(f.attempts, [{ action: "primary", intent: "Original task" }]);
});

test("a correction preview revised to Cancel stops a pending claim without closing the draft", async t => {
  const f = fixture(t);
  await f.open();
  f.speech("send it");
  const { attempt } = f.take("execute", "submission").message;
  assert.equal(f.reserveClaim(attempt), true);
  const onsetUs = 10_010_000;
  f.at(onsetUs);
  f.audioStart("stop", onsetUs);
  f.at(10_025_000);
  f.audioPause("stop", onsetUs, "can");
  assert.equal(f.take("submission", "submission").message.status, "stopped");
  f.snapshot("read");

  f.audioFinal("stop", onsetUs, "cancel");
  assert.equal(f.take("submission", "submission").message.status, "stopped");
  f.snapshot("rewind");
  await setImmediate();
  assert.deepEqual(f.requests, []);
  assert.equal(f.write(attempt), false);
  assert.deepEqual(f.attempts, []);

  f.speech("cancel");
  assert.equal(f.take("close").message.kind, "close");
});

test("Cancel leaves Dispatch open after its unresolved capture blocked the native write", async t => {
  const f = fixture(t);
  await f.open();
  f.speech("send it");
  const { attempt } = f.take("execute", "submission").message;
  assert.equal(f.reserveClaim(attempt), true);
  const onsetUs = 10_010_000;
  f.at(onsetUs);
  f.audioStart("stop", onsetUs);
  assert.equal(f.write(attempt), false);
  f.settle(attempt);

  f.at(10_025_000);
  f.audioFinal("stop", onsetUs, "cancel");
  assert.equal(f.take("submission", "submission").message.status, "stopped");
  assert.deepEqual(f.requests, []);
  assert.deepEqual(f.attempts, []);

  f.speech("cancel");
  assert.equal(f.take("close").message.kind, "close");
});

test("invalidating the preceding capture disarms a queued send and preserves the draft", async t => {
  const f = fixture(t);
  await f.open();
  const onsetUs = 10_010_000;
  f.at(onsetUs);
  f.audioStart("preceding", onsetUs);
  f.speech("send it");
  assert.equal(f.take("submission", "submission").message.status, "queued");

  f.invalidateAudio("preceding", onsetUs);
  assert.equal(f.take("submission", "submission").message.status, "unavailable");
  await setImmediate();
  assert.deepEqual(f.requests, []);
  assert.deepEqual(f.turns, []);
  assert.deepEqual(f.attempts, []);

  f.speech("send it");
  const { attempt } = f.take("execute", "submission").message;
  assert.equal(f.claim(attempt), true);
  f.settle(attempt);
  assert.deepEqual(f.attempts, [{ action: "primary", intent: "Original task" }]);
});

test("a stop invalidates a queued send and its late affirmative provider intent", async t => {
  const f = fixture(t);
  await f.open();
  f.config.confidence = 1;
  f.speech("Fix login");
  f.snapshot("read");
  f.speech("submit");
  assert.equal(f.take("submission", "submission").message.status, "queued");
  f.speech("hold on");
  assert.equal(f.take("submission", "submission").message.status, "stopped");
  await setImmediate();
  f.snapshot("apply");
  assert.deepEqual(f.requests, []);
  assert.deepEqual(f.attempts, []);
  assert.deepEqual(f.turns, ["Fix login"]);
  f.speech("Add to backlog");
  assert.equal(f.claim(f.take("execute", "submission").message.attempt), true);
  assert.deepEqual(f.attempts, [{ action: "backlog", intent: "Fix login" }]);
});

test("a submit alias at the end of a cumulative description is still content", async t => {
  const f = fixture(t);
  await f.open();
  f.speech("Fix the wording", { id: "description", phase: "pause", speech: "paused" });
  f.snapshot("read");
  await setImmediate();
  f.snapshot("apply");
  f.speech("Fix the wording send it", { id: "description", sequence: 2 });
  f.snapshot("read");
  await setImmediate();
  f.snapshot("apply");
  assert.deepEqual(f.turns, ["Fix the wording", "send it"]);
  assert.deepEqual(f.requests, []);
  assert.deepEqual(f.attempts, []);
});

for (const reason of ["below threshold", "missing required repo", "unresolved", "unavailable action", "manual edit"] as const) {
  test(`inferred send stays open with ${reason}`, async t => {
    const f = fixture(t);
    if (reason === "missing required repo") f.config.repository = null;
    if (reason === "unresolved") f.config.unsure = ["kind"];
    if (reason === "unavailable action") f.config.actions = [{ ...primary, enabled: false }];
    await f.open();
    f.config.confidence = reason === "below threshold" ? 0.979999 : 0.98;
    f.speech("Fix login and send it");
    f.snapshot("read");
    if (reason === "manual edit") f.edit("Edited while the result was in flight");
    await setImmediate();
    f.snapshot("apply");
    assert.deepEqual(f.requests, []);
    assert.deepEqual(f.attempts, []);
  });
}

test("affirmative intent at 0.98 needs positive coverage; filler and exact-deadline onset do not reset it", async t => {
  const f = fixture(t);
  await f.open();
  f.config.confidence = 0.98;
  await f.patch("Fix login and send it");
  f.takeCountdown();
  const check = f.check();
  f.speech("um");
  f.speech("[Music]");
  f.at(check.deadlineUs);
  f.audioStart("exact-deadline", check.deadlineUs);
  assert.deepEqual(f.requests, []);
  assert.equal(f.confirm(check), true);
  await setImmediate();
  const { attempt } = f.take("execute", "submission").message;
  // This onset does not hold the countdown, but it must resolve before the write.
  f.audioFinal("exact-deadline", check.deadlineUs, "[Music]");
  assert.equal(f.claim(attempt), true);
  assert.deepEqual(f.attempts, [{ action: "primary", intent: "Fix login and send it" }]);
  assert.deepEqual(f.turns, ["Fix login and send it"]);
});

test("a delayed countdown presentation still starts a full two-second checks window", async t => {
  const f = fixture(t);
  await f.open();
  f.config.confidence = 1;
  await f.patch("Fix login and send it");
  const { message, reference } = f.take("submission", "submission");
  assert.equal(message.status, "countdown");
  f.tick(1500);
  assert.equal(f.cover.mock.callCount(), 0);
  assert.deepEqual(f.requests, []);

  f.presentCountdown(reference);
  const check = f.check();
  assert.equal(check.deadlineUs - check.openedUs, 2_000_000);
  f.at(check.deadlineUs - 1);
  assert.equal(f.confirm(check), false);
  assert.deepEqual(f.requests, []);
  f.at(check.deadlineUs);
  assert.equal(f.confirm(check), true);
  await setImmediate();
  assert.equal(f.claim(f.take("execute", "submission").message.attempt), true);
  assert.deepEqual(f.attempts, [{ action: "primary", intent: "Fix login and send it" }]);
});

test("a provider follow-up with no draft changes or submit intent keeps the original countdown", async t => {
  const f = fixture(t);
  await f.open();
  const intent = "Fix login and send it";
  f.config.confidence = 1;
  const version = await f.patch(intent);
  f.takeCountdown();
  const original = f.check();

  f.config.noChanges = true;
  const followUp = "The task description is already correct";
  const onsetUs = original.deadlineUs - 500_000;
  f.at(onsetUs);
  f.audioStart("follow-up", onsetUs);
  f.audioFinal("follow-up", onsetUs, followUp);
  f.snapshot("read");
  await setImmediate();
  assert.equal(f.snapshot("apply"), version);
  assert.deepEqual(f.turns, [intent, followUp]);
  assert.equal(f.cover.mock.callCount(), 1);
  assert.deepEqual(f.requests, []);
  assert.deepEqual(f.attempts, []);

  f.at(original.deadlineUs);
  assert.equal(f.confirm(original), true);
  await setImmediate();
  const { attempt } = f.take("execute", "submission").message;
  assert.equal(f.claim(attempt), true);
  f.settle(attempt);
  assert.deepEqual(f.attempts, [{ action: "primary", intent }]);
});

for (const final of ["stop", "Also cover expired links"]) {
  test(`coverage reserves a late pre-deadline onset through the final: ${final}`, async t => {
    const f = fixture(t);
    await f.open();
    f.config.confidence = 1;
    await f.patch("Fix login and send it");
    f.takeCountdown();
    const first = f.check();
    const onsetUs = first.deadlineUs - 20_000;
    f.at(first.deadlineUs + 25_000);
    f.audioStart("late", onsetUs);
    assert.equal(f.confirm(first), true);
    await setImmediate();
    assert.deepEqual(f.requests, []);
    f.at(first.deadlineUs + 225_000);
    f.config.confidence = 0;
    f.audioFinal("late", onsetUs, final);
    if (final === "stop") {
      assert.equal(f.take("submission", "submission").message.status, "stopped");
      assert.deepEqual(f.turns, ["Fix login and send it"]);
      assert.deepEqual(f.attempts, []);
      f.speech("Cancel");
      assert.equal(f.take("close").message.kind, "close");
      return;
    }
    f.snapshot("read");
    await setImmediate();
    f.snapshot("apply");
    f.takeCountdown();
    const second = f.check();
    assert.equal(second.deadlineUs, first.deadlineUs + 2_225_000);
    assert.notEqual(first.id, second.id);
    assert.equal(f.confirm(first), false, "the retired check cannot authorize the correction");
    assert.deepEqual(f.attempts, []);
    f.at(second.deadlineUs);
    assert.equal(f.confirm(second), true);
    await setImmediate();
    assert.equal(f.claim(f.take("execute", "submission").message.attempt), true);
    assert.deepEqual(f.attempts, [{ action: "primary", intent: final }]);
  });
}

test("a Stop click on the original countdown also stops its already-restarted correction", async t => {
  const f = fixture(t);
  await f.open();
  f.config.confidence = 1;
  await f.patch("Fix login and send it");
  const original = f.takeCountdown();
  assert.ok(original.stopKey);
  const first = f.check();
  f.at(first.deadlineUs - 50_000);
  f.config.confidence = 0;
  await f.patch("Also cover expired links");
  const restarted = f.takeCountdown();
  assert.equal(restarted.stopKey, original.stopKey);
  const second = f.check();
  f.stop(original.stopKey);
  assert.equal(f.take("submission", "submission").message.status, "stopped");
  f.at(second.deadlineUs);
  assert.equal(f.confirm(second), false);
  assert.deepEqual(f.attempts, []);
});

test("button Stop keeps the draft open when a preceding cancel is recognized late", async t => {
  const f = fixture(t);
  await f.open();
  f.config.confidence = 1;
  await f.patch("Fix login and send it");
  const countdown = f.takeCountdown();
  assert.ok(countdown.stopKey);
  const check = f.check();
  const onsetUs = check.deadlineUs - 100_000;
  f.at(onsetUs);
  f.audioStart("cancel-in-progress", onsetUs);
  f.stop(countdown.stopKey);
  assert.equal(f.take("submission", "submission").message.status, "stopped");
  f.at(check.deadlineUs);
  f.audioFinal("cancel-in-progress", onsetUs, "cancel");
  assert.equal(f.confirm(check), false);
  await setImmediate();
  assert.deepEqual(f.requests, []);
  assert.deepEqual(f.attempts, []);

  f.speech("cancel");
  assert.equal(f.take("close").message.kind, "close");
});

test("speech that started before Stop cannot rearm a countdown when its final arrives late", async t => {
  const f = fixture(t);
  await f.open();
  f.config.confidence = 1;
  await f.patch("Fix login and send it");
  const countdown = f.takeCountdown();
  assert.ok(countdown.stopKey);
  const first = f.check();
  const lateOnset = first.deadlineUs - 20_000;
  f.at(first.deadlineUs + 20_000);
  f.stop(countdown.stopKey);
  f.take("submission", "submission");
  f.speech("send it", { onsetUs: lateOnset });
  assert.deepEqual(f.requests, []);
  await f.patch("Also cover expired links and send it", { onsetUs: lateOnset });
  assert.deepEqual(f.requests, []);
  assert.deepEqual(f.attempts, []);
  f.speech("send it");
  assert.equal(f.claim(f.take("execute", "submission").message.attempt), true);
});
for (const reason of ["coverage refused", "coverage missing", "expired action", "changed action", "different window", "manual edit", "later instruction"]) {
  test(`an armed action commits zero times after ${reason}`, async t => {
    const f = fixture(t);
    await f.open();
    f.config.confidence = 1;
    await f.patch("Fix login and send it");
    f.takeCountdown();
    const check = f.check();
    if (reason === "coverage missing") {
      f.tick(7000);
    } else {
      f.at(check.deadlineUs);
      assert.equal(f.confirm(check, reason !== "coverage refused"), true);
    }
    await setImmediate();
    if (reason.startsWith("coverage")) {
      assert.equal(f.take("submission", "submission").message.status, "unconfirmed");
    } else {
      const { attempt } = f.take("execute", "submission").message;
      if (reason === "expired action") f.at(check.deadlineUs + 5_000_000);
      if (reason === "different window") f.config.focused = false;
      if (reason === "manual edit") f.edit("Edited before the POST");
      if (reason === "later instruction") f.speech("Also cover expired links");
      if (reason === "changed action") f.config.actions = [dispatchVoiceAction("schedule", true)];
      assert.equal(f.claim(attempt), false);
    }
    assert.deepEqual(f.attempts, []);
  });
}

test("provider transport failure retires the queued send without an action", async t => {
  const f = fixture(t);
  await f.open();
  f.config.fail = true;
  f.speech("Fix login");
  f.snapshot("read");
  f.speech("submit");
  assert.equal(f.take("submission", "submission").message.status, "queued");
  await setImmediate();
  f.take("manual");
  assert.deepEqual(f.attempts, []);
});
