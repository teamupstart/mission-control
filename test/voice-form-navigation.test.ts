import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { FEATURE_FLAGS_DEFAULTS } from "../src/shared/feature-flags.ts";
import { currentDestination, destinationSnapshot, findSettings, settingsLookup } from "../src/shared/voice-form-navigation.ts";
import { resolveFormTarget, settingsForm, voiceForms } from "../src/shared/voice-form-targets.ts";
import { validateVoiceFormPatch } from "../src/shared/voice-form-fill.ts";
import { settingsControls } from "../src/web/lib/settings-search.ts";
import { VoiceFormOwner } from "../src/server/voice/form-owner.ts";
import { createVoiceFormService } from "../src/server/voice/form-conversation.ts";
import { VoiceFormProviders } from "../src/server/voice/form-providers.ts";

const visible = settingsControls(FEATURE_FLAGS_DEFAULTS);
const format = visible.find(c => c.id === "format-messages")!;

test("IDs, labels, categories, anchors and keywords repeat the same location without reading a toggle", () => {
  const guarded = { ...format, get value(): never { throw new Error("value read"); },
    get(): never { throw new Error("toggle read"); }, set(): never { throw new Error("toggle write"); } };
  for (const phrase of [format.id, format.label, format.anchor, "Display Format messages!", "rich text", "Format messages"]) {
    const result = findSettings([guarded], phrase);
    assert.equal(result.status, "match");
    assert.deepEqual(result.choices, [{ key: format.id, label: format.label, category: format.category, anchor: format.anchor }]);
    assert.ok(currentDestination([guarded], result.choices[0]!));
  }
  assert.equal(findSettings([{ ...format, anchor: "" }], format.id).status, "missing");
  assert.equal(findSettings([{ ...format, anchor: "voice/other" }], format.id).status, "missing");
});

test("ambiguity needs deliberate selection, broad searches never truncate and hidden or stale options cannot land", () => {
  const other = { ...format, id: "other", category: "voice" as const, anchor: "voice/other" };
  const result = findSettings([format, other], "format messages");
  assert.equal(result.status, "choose");
  assert.equal(resolveFormTarget(result.choices), undefined);
  for (const source of ["speech", "keyboard", "pointer"] as const) {
    assert.equal(resolveFormTarget(result.choices, { key: other.id, source })?.anchor, other.anchor);
  }
  assert.equal(currentDestination([format], result.choices[1]!), false);
  assert.equal(currentDestination([{ ...other, anchor: "voice/moved" }], result.choices[1]!), false);
  assert.deepEqual(findSettings(visible, "display"), { status: "narrow", choices: [] });
  const flags = { ...FEATURE_FLAGS_DEFAULTS, overrides: { "task-shaping": false } };
  assert.ok(!findSettings(settingsControls(flags), "Shapers").choices.some(c => c.category === "task-shaping"));
  const snapshot = destinationSnapshot(result.choices.slice(0, 1), 2);
  assert.equal(validateVoiceFormPatch(snapshot, { set: { destination: other.id }, unsure: [],
    submitIntent: { wants: true, confidence: 1 } }), null);
});

test("a description admits twelve provider candidates and asks for clarification at thirteen", () => {
  const controls = Array.from({ length: 13 }, (_, i) => ({
    ...format, id: `style-${i}`, label: `Style ${i}`, anchor: `display/style-${i}`, keywords: ["markdown"],
  }));
  const query = "render markdown please";
  const twelve = controls.slice(0, 12);
  const result = findSettings(twelve, query);
  assert.equal(result.status, "describe");
  assert.deepEqual(result.choices.map(choice => choice.key), twelve.map(control => control.id));
  assert.deepEqual(findSettings(controls, query), { status: "narrow", choices: [] });
});

test("uncertainty overrides a proposed destination even with a single visible choice", () => {
  const lookup = settingsLookup(() => [format]).resolve("render markdown please", 1);
  assert.ok("snapshot" in lookup);
  const patch = { set: { destination: format.id }, unsure: ["destination"], submitIntent: { wants: true, confidence: 1 } };
  assert.equal(validateVoiceFormPatch(lookup.snapshot, patch), null);
  // The resolver must also fail closed if an adapter supplies this contradictory patch directly.
  assert.deepEqual(lookup.complete(patch, "fixture"), {
    model: "fixture", status: "unsure", choices: findSettings([format], format.id).choices,
  });
});

test("navigation accepts no edits or actions, even forged action labels and bindings", () => {
  const forged = { id: "primary", label: "Dispatch now", enabled: true };
  for (const formId of ["settings", "achievements"]) {
    const snapshot = { formId, fields: [], version: 0 };
    assert.ok(voiceForms.accepts(snapshot, []));
    assert.ok(!voiceForms.accepts(snapshot, [forged]));
    assert.ok(!voiceForms.acceptsBinding(formId, undefined));
    assert.equal(voiceForms.defaultAction(formId, [forged]), undefined);
    for (const label of ["submit", "send it", forged.label]) assert.equal(voiceForms.command(formId, label, [forged]), undefined);
  }
  assert.equal(voiceForms.match("Achievements please"), undefined);
  assert.equal(voiceForms.match("Settings, Speech speed.")?.suffix, "Speech speed.");
});

function rig(t: TestContext, available = true) {
  const requests: string[] = [];
  const calls: string[] = [];
  const windowId = crypto.randomUUID();
  const state = { enabled: true, targets: ["settings", "achievements"], controls: visible };
  const service = createVoiceFormService({ providers: new VoiceFormProviders({
    decisionSettings: () => ({ preference: "off", saved: {}, env: {} }), warm: async () => {},
    model: id => available && id === "claude" ? "fixture" : null,
    prepare: async () => ({ credential: "fixture", run: async prompt => {
      calls.push(prompt);
      return { model: "fixture", text: JSON.stringify({ set: { destination: format.id }, unsure: [],
        submitIntent: { wants: true, confidence: 1 } }) };
    } }),
  }) });
  const owner = new VoiceFormOwner({
    enabled: () => state.enabled, lookups: new Map([[settingsForm.id, settingsLookup(() => state.controls)]]),
    current: () => ({ windowId, formTargets: state.targets, focused: true, cards: [] }),
    confirm: async () => true, protected: () => false, editorClaimed: () => false,
    open: scope => service.open(scope), request: (_, reference, channel) => {
      assert.equal(channel, undefined, "no submission or countdown");
      requests.push(reference);
    },
  });
  t.after(() => owner.dispose());
  let sequence = 0;
  const say = (text: string, id = crypto.randomUUID(),
    { final = true, releaseVerified = final }: { final?: boolean; releaseVerified?: boolean } = {}) => owner.receive({
    id, sequence: ++sequence, phase: final ? "final" : "pause", atUs: 100, onsetUs: 1,
    text, held: true, capability: "activity", speech: final ? "ended" : "paused", releaseVerified, replacement: false,
  });
  const take = () => {
    const reference = requests.shift()!;
    const command = owner.exchange({ kind: "take", windowId, reference });
    assert.ok(command && command !== true);
    if (command.formId === "settings" && !["manual", "close", "restore"].includes(command.kind)) {
      assert.equal(owner.exchange({ kind: "snapshot", windowId, instance: command.instance, reference,
        snapshot: { formId: command.formId, fields: [], version: 0 }, actions: [] }), true);
    }
    return command;
  };
  return { say, take, state, owner, calls, requests };
}

test("final Settings speech opens the panel but waits for verified release to jump", async t => {
  const r = rig(t);
  const id = crypto.randomUUID();
  const text = "Settings format messages";
  assert.equal(r.say(text, id, { releaseVerified: false }), true);
  await setImmediate();
  assert.equal(r.take().kind, "open");
  await setImmediate();
  assert.deepEqual(r.requests, []);
  r.say(text, id, { releaseVerified: true });
  assert.equal(r.take().kind, "read");
  const result = r.take();
  assert.ok(result.kind === "destinations" && result.result.choices[0]?.key === format.id);
  assert.deepEqual(r.calls, []);
});

test("final Achievements speech waits for verified release before opening the page", async t => {
  const r = rig(t);
  const id = crypto.randomUUID();
  assert.equal(r.say("Achievements", id, { releaseVerified: false }), true);
  await setImmediate();
  assert.deepEqual(r.requests, []);
  r.say("Achievements", id, { releaseVerified: true });
  await setImmediate();
  const command = r.take();
  assert.equal(command.kind, "open");
  assert.equal(command.formId, "achievements");
  assert.deepEqual(r.calls, []);
});

test("a bare Achievements pause does not open the page when the same capture ends with more words", async t => {
  const r = rig(t);
  const id = crypto.randomUUID();
  assert.equal(r.say("Achievements", id, { final: false }), true);
  await setImmediate();
  assert.deepEqual(r.requests, []);

  assert.equal(r.say("Achievements from last week", id, { final: true, releaseVerified: true }), true);
  await setImmediate();
  assert.deepEqual(r.requests, []);
  assert.deepEqual(r.calls, []);
});

test("bare Settings accepts a local follow-up after a revised pause and stop stays local", async t => {
  const r = rig(t);
  const id = crypto.randomUUID();
  r.say("Settings format messages", id, { final: false });
  await setImmediate();
  assert.equal(r.take().kind, "open");
  assert.deepEqual(r.requests, []);
  r.say("Settings", id);
  r.say("Format messages");
  assert.equal(r.take().kind, "read");
  const result = r.take();
  assert.ok(result.kind === "destinations" && result.result.choices[0]?.key === format.id);
  r.say("send it");
  r.say("submit");
  assert.deepEqual(r.requests, []);
  r.say("stop");
  assert.equal(r.take().kind, "restore");
  assert.deepEqual(r.calls, []);
});

test("a descriptive lookup uses only location options and ignores affirmative intent", async t => {
  const r = rig(t);
  r.say("Settings render markdown please");
  await setImmediate();
  assert.equal(r.take().kind, "open");
  assert.equal(r.take().kind, "read");
  await setImmediate();
  const result = r.take();
  assert.ok(result.kind === "destinations" && result.result.model === "fixture" && result.result.status === "match");
  const { form } = JSON.parse(r.calls[0]!);
  assert.deepEqual(form, destinationSnapshot(findSettings(visible, "render markdown please").choices, 1));
  assert.deepEqual(r.requests, []);
});

test("unavailable providers leave manual navigation and changed visibility discards results", async t => {
  for (const available of [false, true]) {
    const r = rig(t, available);
    r.say("Settings render markdown please");
    await setImmediate();
    r.take();
    r.take();
    if (available) r.state.controls = [];
    await setImmediate();
    assert.equal(r.take().kind, "manual");
  }
});

test("page gates and in-flight opt-out are live, and Achievements never invokes a model", async t => {
  const r = rig(t);
  r.state.targets = ["settings"];
  assert.equal(r.say("Achievements"), false);
  r.state.targets.push("achievements");
  assert.equal(r.say("Achievements"), true);
  await setImmediate();
  assert.equal(r.take().formId, "achievements");
  assert.deepEqual(r.calls, []);
  r.say("Settings render markdown please");
  await setImmediate();
  r.take();
  r.take();
  r.state.enabled = false;
  r.owner.reconcile();
  await setImmediate();
  assert.deepEqual(r.requests, []);
});
