import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { z } from "zod";
import { deferred } from "./helpers/deferred.ts";
import type { OpenCardsReport } from "../src/shared/voice-answers.ts";
import { VoiceFormOwner } from "../src/server/voice/form-owner.ts";
import { createVoiceFormService } from "../src/server/voice/form-conversation.ts";
import { VoiceFormProviders } from "../src/server/voice/form-providers.ts";
import { voiceLabelInput } from "../src/web/lib/task-draft.ts";
import { FormVersions, VoiceFormClient, currentFormChanges } from "../src/web/lib/voice-forms.ts";
import { dispatchForm, dispatchVoiceAction, formRegistry, voiceForms, VoiceFormExchange, type FormInstruction } from "../src/shared/voice-form-targets.ts";
import type { FormCaptureUpdate } from "../src/server/voice/form-capture.ts";

const actions = [dispatchVoiceAction("schedule", true), dispatchVoiceAction("backlog", false)];
function draft(versions = new FormVersions(), intent = "secret", repo = "demo") {
  const { fields } = dispatchForm;
  return versions.read("dispatch", [
    { id: "repository", ...fields.repository, value: null, options: [{ id: repo, label: "Repo" }] },
    { id: "kind", ...fields.kind, value: "ship", options: [{ id: "ship", label: "Ship" }] },
    { id: "intent", ...fields.intent, value: intent }, { id: "labels", ...fields.labels, value: "" },
    { id: "model", ...fields.model, value: null }, { id: "effort", ...fields.effort, value: null },
  ], actions);
}

function rig(t: TestContext, unavailable = false) {
  const calls: string[] = [];
  let warms = 0;
  const service = createVoiceFormService({ providers: new VoiceFormProviders({
    decisionSettings: () => ({ preference: "off", saved: {}, env: {} }),
    warm: async () => { warms++; },
    model: id => id === "claude" && !unavailable ? "haiku" : null,
    prepare: async () => ({ credential: "fixture", run: async prompt => {
      calls.push(prompt);
      return { model: "fixture", text: JSON.stringify({ set: { intent: "change" }, unsure: [],
        submitIntent: { wants: true, confidence: 1 } }) };
    } }),
  }) });
  const dashboard: OpenCardsReport = { windowId: crypto.randomUUID(), focused: true, cards: [] };
  const frames: { windowId: string; reference: string }[] = [];
  const flags = { voice: true, fill: true, focus: true, editor: false, confirm: true, eligible: true };
  const confirm = t.mock.fn(async () => flags.confirm);
  const owner = new VoiceFormOwner({
    enabled: () => flags.voice && flags.fill,
    current: () => flags.focus ? { ...dashboard, formTargets: flags.eligible ? ["dispatch"] : [] } : undefined,
    confirm, protected: text => text.startsWith("Steve"), editorClaimed: () => flags.editor,
    open: scope => service.open(scope), request: (windowId, reference) => frames.push({ windowId, reference }),
  });
  t.after(() => owner.dispose());
  const send = (text: string, phase: FormCaptureUpdate["phase"] = "final", sequence = 1, id = "one", wake?: FormCaptureUpdate["wake"]) =>
    owner.receive({ text, phase, sequence, id, wake, capability: "activity", atUs: 100, onsetUs: 1, held: true,
      releaseVerified: phase === "final", speech: phase === "words" ? "speaking" : phase === "pause" ? "paused" : "ended", replacement: false });
  const take = () => {
    const frame = frames.at(-1)!;
    assert.equal(owner.exchange({ kind: "take", ...frame, windowId: crypto.randomUUID() }), undefined);
    const command = owner.exchange({ kind: "take", ...frame });
    assert.ok(command && command !== true);
    assert.equal(owner.exchange({ kind: "take", ...frame }), undefined);
    return command;
  };
  const acknowledge = (command: FormInstruction) => owner.exchange({ kind: "snapshot", ...draft(),
    instance: command.instance, ...frames.at(-1)! });
  return { send, owner, flags, dashboard, confirm, frames, take, acknowledge, calls, warms: () => warms };
}

test("unique leading keywords, opt-in targets and standalone action labels only", () => {
  assert.throws(() => formRegistry([dispatchForm, { ...dispatchForm, id: "other", keywords: ["Dispatch!"] }]));
  assert.equal(voiceForms.match("DISPATCH, fix dispatch now")?.suffix, "fix dispatch now");
  for (const other of ["dispatching", "dispatch-me", "please dispatch", "Steve dispatch", "inboxes"]) assert.equal(voiceForms.match(other), undefined);
  for (const text of ["Send it.", "submit", "SCHEDULE after dependencies", "Add to backlog"]) {
    assert.equal(voiceForms.command(dispatchForm.id, text, actions)?.kind, "send");
  }
  for (const text of ["Dispatch", "don't submit", "fix the submit button", "“send it”"]) {
    assert.notEqual(voiceForms.command(dispatchForm.id, text, actions)?.kind, "send");
  }
});

test("Dispatch admits only action IDs and labels matching their native operation", async t => {
  const r = rig(t);
  r.send("Dispatch");
  await setImmediate();
  const open = r.take();
  const { snapshot } = draft();
  const input = { kind: "snapshot" as const, ...r.frames.at(-1)!, instance: open.instance, snapshot };
  const immediate = dispatchVoiceAction("dispatch", true);
  for (const invalid of [
    { ...immediate, operation: undefined },
    { ...immediate, operation: "accept-review" },
    { ...immediate, id: "backlog" },
    { ...immediate, label: "Schedule after dependencies" },
    { ...immediate, operation: "schedule" as const, enabled: false },
  ]) assert.equal(r.owner.exchange(VoiceFormExchange.parse({ ...input, actions: [invalid] })), undefined, JSON.stringify(invalid));

  assert.ok(voiceForms.accepts(snapshot, [immediate, dispatchVoiceAction("backlog", true)]));
  assert.equal(r.owner.exchange({ ...input, actions }), true);
});

test("a registered target defines its default action, reserved labels and claim binding", () => {
  const bindingSchema = z.strictObject({ target: z.literal("review-example"), ticket: z.uuid() });
  const target = {
    id: "review-example", keywords: ["review"], fields: {}, actions: ["accept"],
    defaultActionId: "accept", reservedActionLabels: ["Accept review"],
    acceptsAction: (action: { operation?: string }) => action.operation === "accept-review",
    acceptsClaimBinding: (binding: unknown) => bindingSchema.safeParse(binding).success,
  };
  const registry = formRegistry([dispatchForm, target]);
  const claim = VoiceFormExchange.parse({
    kind: "claim", instance: crypto.randomUUID(), windowId: crypto.randomUUID(), reference: crypto.randomUUID(),
    snapshot: { formId: target.id, version: 0, fields: [] },
    actions: [{ id: "accept", label: "Accept review", enabled: true, operation: "accept-review" }],
    binding: { target: target.id, ticket: crypto.randomUUID() },
  });
  assert.equal(claim.kind, "claim");
  assert.ok(registry.accepts(claim.snapshot, claim.actions));
  assert.equal(registry.accepts(claim.snapshot, [dispatchVoiceAction("dispatch", true)]), false);
  assert.ok(registry.acceptsBinding(target.id, claim.binding));
  assert.equal(registry.acceptsBinding(target.id, { target: target.id, ticket: "invalid" }), false);
  assert.equal(registry.acceptsBinding(dispatchForm.id, claim.binding), false);
  const [accept] = claim.actions;
  assert.equal(registry.defaultAction(target.id, claim.actions), accept);
  for (const alias of ["send it", "submit"]) {
    assert.deepEqual(registry.command(target.id, alias, claim.actions), { kind: "send", action: accept });
    assert.deepEqual(registry.command(target.id, alias, []), { kind: "send", action: undefined });
  }
  assert.deepEqual(registry.command(target.id, "Accept review", []), { kind: "send", action: undefined });
  assert.equal(registry.command(target.id, "Add to backlog", []), undefined);
  assert.equal(registry.command(dispatchForm.id, "Accept review", []), undefined);
  assert.throws(() => formRegistry([{ ...target, defaultActionId: "missing" }]), /default action is not registered/);
});

test("no warmup or work without both gates, an eligible foreground surface and no editor claim", async t => {
  const r = rig(t);
  for (const key of ["voice", "fill", "focus", "eligible", "editor"] as const) {
    r.flags[key] = !r.flags[key];
    assert.equal(r.send("Dispatch private"), false);
    r.flags[key] = !r.flags[key];
  }
  assert.equal(r.warms(), 0);
  r.flags.confirm = false;
  r.send("Dispatch private");
  await setImmediate();
  assert.deepEqual(r.frames, []);
  assert.deepEqual(r.calls, []);
});

test("an editor claiming dictation during focus confirmation prevents Dispatch from opening", async t => {
  const r = rig(t);
  const release = deferred();
  r.confirm.mock.mockImplementationOnce(async () => {
    await release.promise;
    return true;
  });
  assert.ok(r.send("Dispatch fix login"));
  assert.equal(r.confirm.mock.callCount(), 1);
  r.dashboard.dictationTarget = crypto.randomUUID();
  release.resolve();
  await setImmediate();

  assert.deepEqual(r.frames, []);
  assert.deepEqual(r.calls, []);
  assert.equal(r.send("follow up", "final", 1, "two"), false);
});

test("a taken reference rejects an older snapshot and accepts the acknowledged version on retry", async t => {
  const r = rig(t);
  const versions = new FormVersions();
  const older = draft(versions, "before the manual edit");
  const current = draft(versions, "current draft");
  assert.equal(older.snapshot.version, current.snapshot.version - 1);

  assert.ok(r.send("Dispatch include login"));
  await setImmediate();
  const open = r.take();
  assert.equal(open.kind, "open");
  assert.equal(r.owner.exchange({ kind: "snapshot", ...r.frames.at(-1)!, instance: open.instance, ...current }), true);
  const read = r.take();
  assert.equal(read.kind, "read");
  const request = { kind: "snapshot", ...r.frames.at(-1)!, instance: read.instance };
  const stale = VoiceFormExchange.parse({ ...request, ...older });
  assert.ok(voiceForms.accepts(older.snapshot, older.actions));
  assert.equal(r.owner.exchange(stale), undefined);
  await setImmediate();
  assert.deepEqual(r.calls, []);

  // Reuse the same window, instance and taken reference without another take.
  assert.equal(r.owner.exchange(VoiceFormExchange.parse({ ...request, ...current })), true);
  await setImmediate();
  assert.equal(r.calls.length, 1);
  assert.deepEqual(JSON.parse(r.calls[0]!).form, current.snapshot);
});

for (const delay of [4_999, 5_000]) {
  const expires = delay === 5_000;
  test(`Dispatch ${expires ? "rejects" : "accepts"} a taken read acknowledgement at ${delay} ms`, async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const r = rig(t);
    assert.ok(r.send("Dispatch fix login"));
    await setImmediate();
    const open = r.take();
    assert.equal(open.kind, "open");
    // The read gets its own five seconds, measured from the new request.
    t.mock.timers.tick(1_000);
    assert.equal(r.acknowledge(open), true);
    const read = r.take();
    assert.equal(read.kind, "read");
    const acknowledgement = VoiceFormExchange.parse({
      kind: "snapshot", ...r.frames.at(-1)!, instance: read.instance, ...draft(),
    });

    t.mock.timers.tick(delay);
    assert.equal(r.owner.exchange(acknowledgement), expires ? undefined : true);
    await setImmediate();
    if (expires) {
      assert.deepEqual(r.calls, []);
      assert.equal(r.send("follow up", "final", 1, "two"), false);
    } else {
      assert.equal(r.calls.length, 1);
      assert.equal(r.take().kind, "apply");
    }
  });
}

test("an idle Dispatch reaches manual completion at the 590-second owner deadline", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const r = rig(t);
  assert.ok(r.send("Dispatch"));
  await setImmediate();
  const open = r.take();
  assert.equal(open.kind, "open");
  assert.equal(r.acknowledge(open), true);

  t.mock.timers.tick(589_999);
  assert.equal(r.frames.length, 1);
  t.mock.timers.tick(1);
  assert.equal(r.frames.length, 2);
  const manual = r.take();
  assert.equal(manual.kind, "manual");
  assert.equal(manual.instance, open.instance);
  assert.equal(r.send("follow up", "final", 1, "two"), false);
  assert.deepEqual(r.calls, []);
});

test("an opening action label stays idle without a provider call", async t => {
  const r = rig(t);
  assert.ok(r.send("Dispatch Add to backlog"));
  await setImmediate();
  const open = r.take();
  assert.equal(open.kind, "open");
  assert.equal(r.acknowledge(open), true);
  await setImmediate();
  assert.equal(r.frames.length, 1);
  assert.deepEqual(r.calls, []);
});

test("Dispatch alone keeps its instance through autofocus without a provider turn", async t => {
  const r = rig(t);
  assert.ok(r.send("Dispatch"));
  await setImmediate();
  const open = r.take();
  assert.equal(open.kind, "open");
  r.acknowledge(open);
  assert.deepEqual(r.calls, []);
  r.flags.editor = true;
  assert.ok(r.send("fix login", "final", 1, "two"));
  const read = r.take();
  assert.equal(read.kind, "read");
  assert.equal(read.instance, open.instance);
  r.acknowledge(read);
  await setImmediate();
  assert.deepEqual(JSON.parse(r.calls[0]!).speech, [{ sequence: 0, status: "new", text: "fix login" }]);
});

test("a keyword-only final supersedes the suffix and buffers a new capture during rollback", async t => {
  const r = rig(t);
  r.send("Dispatch discarded", "pause");
  await setImmediate();
  const open = r.take();
  r.acknowledge(open);
  const stale = r.take();
  assert.equal(stale.kind, "read");
  assert.ok(r.send("Dispatch", "final", 2));
  assert.equal(r.acknowledge(stale), undefined);
  const rollback = r.take();
  assert.equal(rollback.kind, "rewind");
  const count = r.frames.length;
  assert.ok(r.send("fix login", "final", 1, "two"));
  assert.equal(r.frames.length, count);
  assert.equal(r.acknowledge(rollback), true);
  await setImmediate();
  assert.deepEqual(JSON.parse(r.calls[0]!).speech.map((entry: { text: string }) => entry.text), ["fix login"]);
  const apply = r.take();
  assert.equal(apply.instance, open.instance);
  assert.equal(apply.kind, "apply");
});

test("a wake word found after a pause takes the message back out of the form", async t => {
  const r = rig(t);
  r.send("Dispatch");
  await setImmediate();
  r.acknowledge(r.take());
  assert.equal(r.send("Hous Bill check the logs", "pause", 1, "two", "none"), true);
  const read = r.take();
  assert.equal(read.kind, "read");
  assert.equal(r.send("Steve, check the logs", "final", 2, "two", "heard"), false, "the message is left to ordinary routing");
  assert.equal(r.owner.claimed("two"), false);
  assert.equal(r.acknowledge(read), undefined);
  const rollback = r.take();
  assert.equal(rollback.kind, "rewind");
  assert.ok(r.send("fix login", "final", 1, "three", "none"));
  r.acknowledge(rollback);
  await setImmediate();
  assert.deepEqual(JSON.parse(r.calls[0]!).speech.map((entry: { text: string }) => entry.text), ["fix login"]);
});

test("private window exchange buffers one suffix and acknowledges the settled snapshot, never intent", async t => {
  const r = rig(t);
  assert.ok(r.send("Dispatch", "words"));
  await setImmediate();
  const open = r.take();
  assert.equal(open.kind, "open");
  assert.ok(r.send("Dispatch secret", "pause", 2));
  assert.ok(r.send("Dispatch stale", "pause", 1));
  assert.deepEqual(r.calls, []);
  assert.equal(r.acknowledge(open), true);
  const read = r.take();
  assert.equal(read.kind, "read");
  r.acknowledge(read);
  await setImmediate();
  assert.deepEqual(JSON.parse(r.calls[0]!).speech, [{ sequence: 0, status: "new", text: "secret" }]);
  assert.doesNotMatch(JSON.stringify(r.frames), /secret|intent|draft/);
  const apply = r.take();
  assert.equal(apply.kind, "apply");
  assert.ok(!("submitIntent" in apply.patch));
  assert.equal(r.acknowledge(apply), true);
  r.send("Dispatch secret", "final", 3);
  r.send("Dispatch retry", "final", 4);
  r.send("Send it", "final", 1, "send");
  r.send("um", "final", 1, "noise");
  r.send("[Music]", "final", 1, "music");
  r.send("…", "final", 1, "silence");
  assert.equal(r.send("Steve hello", "final", 1, "named"), false);
  assert.equal(r.calls.length, 1);
  assert.equal(r.frames.length, 4);
  const unavailable = r.take();
  assert.equal(unavailable.kind, "submission");
  if (unavailable.kind === "submission") assert.equal(unavailable.status, "unavailable");
  r.send("also links", "final", 1, "two");
  r.acknowledge(r.take());
  await setImmediate();
  assert.deepEqual(JSON.parse(r.calls[1]!).speech.map((entry: { status: string }) => entry.status), ["accepted", "new"]);
});

test("a stale close from the owning window leaves the current Dispatch read active", async t => {
  const r = rig(t);
  assert.ok(r.send("Dispatch"));
  await setImmediate();
  const previous = r.take();
  assert.equal(previous.kind, "open");
  assert.equal(r.acknowledge(previous), true);
  const close = { kind: "close", windowId: r.frames[0]!.windowId, instance: previous.instance } as const;
  assert.equal(r.owner.exchange(close), true);

  assert.ok(r.send("Dispatch fix login", "final", 1, "two"));
  await setImmediate();
  const current = r.take();
  assert.equal(current.kind, "open");
  assert.notEqual(current.instance, previous.instance);
  assert.equal(r.acknowledge(current), true);
  const read = r.take();
  assert.equal(read.kind, "read");
  assert.equal(read.instance, current.instance);
  assert.equal(r.frames.at(-1)!.windowId, close.windowId);

  assert.equal(r.owner.exchange(close), undefined);
  assert.equal(r.acknowledge(read), true);
  await setImmediate();
  const apply = r.take();
  assert.equal(apply.kind, "apply");
  assert.equal(apply.instance, current.instance);
  assert.equal(apply.patch.set.intent, "change");
});

test("retraction, unload and disabled gates retire pending work and block stale finals", async t => {
  for (const key of ["focus", "fill", "voice", "retract", "unload"] as const) {
    const r = rig(t);
    r.send("Dispatch login", "pause");
    await setImmediate();
    const open = r.take();
    r.acknowledge(open);
    const pending = r.take();
    if (key === "retract") {
      r.send("This patch login", "words", 2);
      assert.equal(r.take().kind, "restore");
    } else if (key === "unload") {
      assert.equal(r.owner.exchange({ kind: "close", instance: open.instance, windowId: r.frames[0]!.windowId }), true);
    } else r.flags[key] = false;
    r.owner.reconcile();
    assert.equal(r.acknowledge(pending), undefined);
    assert.equal(r.send("Dispatch late", "final", 3), true);
    assert.equal(r.calls.length, 0);
  }
});

test("Dispatch applies speech segment 32 and returns manual on segment 33 without another provider call", async t => {
  const r = rig(t);
  let transcript = "Dispatch";
  assert.ok(r.send(transcript, "words", 1));
  await setImmediate();
  const open = r.take();
  assert.equal(open.kind, "open");
  assert.equal(r.acknowledge(open), true);

  // Keep one capture and acknowledge only the latest read so all 32 segments reach one turn.
  for (let i = 1; i <= 32; i++) {
    transcript += ` step ${i}`;
    assert.ok(r.send(transcript, "pause", i + 1));
  }
  const read = r.take();
  assert.equal(read.kind, "read");
  assert.equal(r.acknowledge(read), true);
  await setImmediate();
  assert.equal(r.calls.length, 1);
  const { speech } = JSON.parse(r.calls[0]!);
  assert.equal(speech.length, 32);
  assert.deepEqual(speech.at(-1), { sequence: 31, status: "new", text: "step 32" });
  const apply = r.take();
  assert.equal(apply.kind, "apply");
  assert.equal(apply.instance, open.instance);
  assert.equal(apply.patch.set.intent, "change");
  assert.equal(r.acknowledge(apply), true);

  assert.ok(r.send(transcript + " step 33", "final", 34));
  const manual = r.take();
  assert.equal(manual.kind, "manual");
  assert.equal(manual.instance, open.instance);
  await setImmediate();
  assert.equal(r.calls.length, 1);
});

test("Dispatch accepts capture 64 and retires on capture 65 without another provider turn", async t => {
  const r = rig(t);
  const capture = (index: number, text: string) => r.send(text, "final", 1, `capture-${index}`);
  assert.ok(capture(1, "Dispatch"));
  await setImmediate();
  const open = r.take();
  assert.equal(open.kind, "open");
  assert.equal(r.acknowledge(open), true);

  // Filler counts toward the owner's capture limit without adding provider speech segments.
  for (let i = 2; i < 64; i++) assert.ok(capture(i, "um"));
  assert.equal(r.frames.length, 1);
  assert.equal(r.calls.length, 0);

  assert.ok(capture(64, "fix login"));
  const read = r.take();
  assert.equal(read.kind, "read");
  assert.equal(read.instance, open.instance);
  assert.equal(r.acknowledge(read), true);
  await setImmediate();
  assert.deepEqual(JSON.parse(r.calls[0]!).speech, [{ sequence: 0, status: "new", text: "fix login" }]);
  const apply = r.take();
  assert.equal(apply.kind, "apply");
  assert.equal(apply.instance, open.instance);
  assert.equal(r.acknowledge(apply), true);
  assert.equal(r.calls.length, 1);

  assert.ok(capture(65, "also cover expired links"));
  await setImmediate();
  const manual = r.take();
  assert.equal(manual.kind, "manual");
  assert.equal(manual.instance, open.instance);
  assert.equal(r.calls.length, 1);
  assert.equal(capture(66, "follow up"), false);
});

test("a pending terminal instruction respects protected speech and reserves other captures through final", async t => {
  const r = rig(t, true);
  assert.ok(r.send("Dispatch help"));
  await setImmediate();
  r.acknowledge(r.take());
  r.acknowledge(r.take());
  await setImmediate();
  assert.equal(r.send("Steve hello", "words", 1, "addressed"), false);
  assert.equal(r.owner.claimed("addressed"), false);
  assert.ok(r.send("follow up", "words", 1, "pending"));
  assert.ok(r.owner.claimed("pending"));
  assert.equal(r.take().kind, "manual");
  assert.ok(r.send("follow up", "final", 2, "pending"));
  assert.equal(r.send("fresh phrase", "final", 1, "fresh"), false);
});

test("provider exhaustion offers manual completion then disposes", async t => {
  const r = rig(t, true);
  r.send("Dispatch help");
  await setImmediate();
  r.acknowledge(r.take());
  r.acknowledge(r.take());
  await setImmediate();
  assert.equal(r.take().kind, "manual");
  assert.equal(r.send("follow up", "final", 1, "two"), false);
});

function clientRig(t: TestContext, { ready }: { ready: boolean }) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const windowId = crypto.randomUUID();
  const instance = crypto.randomUUID();
  let instruction: FormInstruction;
  const requests: unknown[] = [];
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    requests.push(body);
    return Response.json(body.kind === "take" ? instruction : true);
  });

  // A focused dashboard with no editor claiming dictation.
  const browser = {
    window: new EventTarget(),
    document: Object.assign(new EventTarget(), { hasFocus: () => true, hidden: false, activeElement: null }),
    HTMLElement: class {}, HTMLInputElement: class {}, HTMLTextAreaElement: class {},
  };
  for (const [key, value] of Object.entries(browser)) {
    const original = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => {
      if (original) Object.defineProperty(globalThis, key, original);
      else Reflect.deleteProperty(globalThis, key);
    });
  }

  const feedback: (string | null)[] = [];
  const adapter: Parameters<VoiceFormClient["attach"]>[0] = {
    id: dispatchForm.id, ready, resumed: false,
    fields: () => draft().snapshot.fields, actions: () => actions,
    apply: () => [], reveal: () => {}, feedback: value => feedback.push(value?.status ?? null),
  };
  const client = new VoiceFormClient(windowId);
  const disconnect = client.connect();
  client.offer(dispatchForm.id, () => client.attach(adapter));
  const notify = async (kind: "open" | "read") => {
    const reference = crypto.randomUUID();
    instruction = { kind, formId: dispatchForm.id, instance, finalOnly: false };
    window.dispatchEvent(new CustomEvent("voice-form-request", { detail: { type: "voice_form_request", windowId, reference } }));
    await setImmediate();
    return reference;
  };
  return { client, adapter, windowId, instance, notify, feedback, requests, disconnect };
}

test("VoiceFormClient expires an unready Dispatch after 4.5 seconds and ignores late readiness", async t => {
  const { client, adapter, windowId, instance, notify, feedback, requests, disconnect } = clientRig(t, { ready: false });
  const reference = await notify("open");
  const take = { kind: "take", windowId, reference };
  const close = { kind: "close", windowId, instance };
  t.mock.timers.tick(4499);
  assert.deepEqual(feedback, ["listening"]);
  assert.deepEqual(requests, [take]);
  t.mock.timers.tick(1);
  assert.deepEqual(feedback, ["listening", "manual"]);
  assert.deepEqual(requests, [take, close]);

  client.attach({ ...adapter, ready: true });
  await setImmediate();
  disconnect();
  assert.deepEqual(requests, [take, close]);
  assert.deepEqual(feedback, ["listening", "manual"]);
});

test("VoiceFormClient falls back to manual after 26 seconds without a result for an acknowledged read", async t => {
  const { windowId, instance, notify, feedback, requests, disconnect } = clientRig(t, { ready: true });
  const opening = await notify("open");
  t.mock.timers.tick(1000);
  const read = await notify("read");
  const acknowledged = [opening, read].flatMap(reference => [
    { kind: "take", windowId, reference },
    { kind: "snapshot", windowId, reference, instance, ...draft(), editVersion: 0, unsure: [] },
  ]);
  assert.deepEqual(requests, acknowledged);

  t.mock.timers.tick(25_999);
  assert.deepEqual(feedback, ["listening", "processing"]);
  assert.deepEqual(requests, acknowledged);
  t.mock.timers.tick(1);
  assert.deepEqual(feedback, ["listening", "processing", "manual"]);
  const closed = [...acknowledged, { kind: "close", windowId, instance }];
  assert.deepEqual(requests, closed);
  disconnect();
  assert.deepEqual(requests, closed);
});

test("changed options and manual edits including edit-back preserve independent fields and reject extra input", () => {
  const versions = new FormVersions();
  const initial = draft(versions);
  const fieldVersions = Object.fromEntries(initial.snapshot.fields.map(f => [f.id, f.version]));
  draft(versions, "manual");
  const live = draft(versions, "secret", "new");
  assert.deepEqual(currentFormChanges(live, { instance: "a", formId: "dispatch", kind: "apply",
    versions: fieldVersions, speculative: null, model: "fake", finalOnly: false, speech: "label auth",
    patch: { set: { repository: "demo", intent: "overwrite", labels: "auth" }, unsure: [] } }),
  { changes: { labels: "auth" }, unsure: ["repository"] });
  assert.equal(voiceForms.accepts({ ...initial.snapshot, fields: initial.snapshot.fields.slice(1) }, actions), false);
  const request = { kind: "snapshot", instance: crypto.randomUUID(), reference: crypto.randomUUID(), windowId: crypto.randomUUID(), ...initial };
  assert.ok(VoiceFormExchange.safeParse(request).success);
  assert.ok(!VoiceFormExchange.safeParse({ ...request, attachments: ["private"] }).success);
});

test("labels require explicit spoken values, preserve existing tags, and use the ordinary parser", () => {
  assert.equal(voiceLabelInput("ui", "auth", "fix auth"), undefined);
  assert.equal(voiceLabelInput("ui", "auth", "label it authentication"), undefined);
  assert.equal(voiceLabelInput("ui", "auth, AUTH", "Label it auth."), "ui, auth");
  assert.equal(voiceLabelInput("ui", "auth", "label it auth and remove dead code"), "ui, auth");
  assert.equal(voiceLabelInput("ui", "auth", "replace the login screen and label it auth"), "ui, auth");
  assert.equal(voiceLabelInput("ui, auth", "auth", "remove the ui label"), "auth");
  assert.equal(voiceLabelInput("ui", "new work", "replace labels with new work"), "new work");
  assert.equal(voiceLabelInput("ui", "", "clear all labels"), "");
});
