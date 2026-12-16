import { setImmediate } from "node:timers/promises";
import { VoiceFormOwner } from "../src/server/voice/form-owner.ts";
import { createVoiceFormService } from "../src/server/voice/form-conversation.ts";
import { VoiceFormProviders } from "../src/server/voice/form-providers.ts";
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { ReviewItem } from "../src/shared/types.ts";
import { formReady, resolveFormTarget, voiceForms } from "../src/shared/voice-form-targets.ts";
import { validateVoiceFormPatch } from "../src/shared/voice-form-fill.ts";
import { decisionField, inboxDigest, inboxFields, inboxPin, standingControl, STANDING_LABEL, voiceReviewEligible } from "../src/shared/voice-form-inbox.ts";
import { fixedInboxPatch, VoicePlanForms } from "../src/server/voice/plan-forms.ts";
import { currentFormChanges, FormVersions } from "../src/web/lib/voice-forms.ts";
import { applyReviewFields } from "../src/web/lib/voice-review-draft.ts";
import { readReviewDraft } from "../src/web/lib/review-drafts.ts";
import { isAnswered } from "../src/web/lib/reviews.ts";

const plan: ReviewItem = {
  id: "one", sessionId: "alpha", status: "pending", createdAt: 10, resolvedAt: null,
  kind: "plan-decisions", response: null, body: "Private plan", title: "Test",
  decisions: [
    { id: "db", question: "Which database?", options: [{ id: "a", label: "SQLite" }, { id: "b", label: "Redis" }] },
    { id: "tools", question: "Tools?", multiSelect: true, allowOther: true,
      options: ["test", "build", "docs"].map(id => ({ id, label: id })) },
  ],
};
const draft = readReviewDraft("one");
const form = (versions = new FormVersions(), current = draft, directAnswers = true) =>
  versions.read("inbox", inboxFields(plan, "", current.decisions, directAnswers),
    [{ id: "answer", label: "Submit", enabled: true }]);

test("a deliberate target or a sole eligible form wins, never the automatic first or next highlight", () => {
  const rows = [{ key: "a" }, { key: "b" }, { key: "c" }];
  assert.equal(resolveFormTarget(rows), undefined);
  for (const source of ["pointer", "keyboard", "speech"] as const) {
    assert.equal(resolveFormTarget(rows, { key: "b", source }), rows[1]);
    assert.equal(resolveFormTarget([rows[0]!, rows[2]!], { key: "b", source }), undefined);
  }
  assert.equal(resolveFormTarget(rows.slice(2)), rows[2]);
  assert.equal(voiceForms.match("Inbox, option A")?.suffix, "option A");
  assert.equal(voiceForms.match("write Inbox, option A"), undefined);
  assert.equal(voiceReviewEligible(plan, false), false);
  assert.equal(voiceReviewEligible({ ...plan, kind: "input", decisions: null }, false), true);
  for (const status of ["snoozed", "answered", "dismissed"] as const) assert.equal(voiceReviewEligible({ ...plan, status }, true), false);
});

test("review identity pins the revision, options, session and payload including future consent", () => {
  for (const change of [{ sessionId: "beta" }, { id: "two" }, { decisions: plan.decisions!.slice(1) },
    { revision: { number: 2, previousId: "old" } }, { standingApprovalEligible: true }]) {
    assert.notDeepEqual(inboxPin(plan), inboxPin({ ...plan, ...change }));
  }
  assert.notEqual(inboxDigest("yes", null, true), inboxDigest("yes", null, false));
  assert.notEqual(inboxDigest("yes", null, false), inboxDigest("no", null, false));
  const odd = { ...plan.decisions![0]!, id: "A.B / 5" };
  assert.match(decisionField(odd), /^choice\.id\.[a-f0-9]+$/);
});

test("the Inbox footer examples resolve as fixed commands without the decision model", () => {
  const db = plan.decisions![0]!;
  const tools = plan.decisions![1]!;
  const fixed = (review: ReviewItem, words: string) => {
    const { snapshot } = new FormVersions().read("inbox", inboxFields(review, "", {}), []);
    return fixedInboxPatch(review, snapshot, words);
  };
  for (const words of ["pick A", "select A"]) {
    assert.deepEqual(fixed({ ...plan, kind: "input", decisions: [db] }, words), { set: { "choice.db": "a" }, unsure: [] });
  }
  assert.deepEqual(fixed({ ...plan, kind: "input", decisions: [tools] }, "A C"),
    { set: { "choice.tools": ["test", "docs"] }, unsure: [] });
  const three = { ...plan, decisions: [db, tools, { ...db, id: "third" }] };
  assert.deepEqual(fixed(three, "first A, second C, third B"),
    { set: { "choice.db": "a", "choice.tools": ["docs"], "choice.third": "b" }, unsure: [] });
  assert.deepEqual(fixed(three, "second A C"), { set: { "choice.tools": ["test", "docs"] }, unsure: [] });
});

test("incomplete, ambiguous and forged choices stay unsubmitted and fixed shortcuts follow displayed order", () => {
  const state = form();
  assert.equal(formReady(state), false);
  const partialWhitespace = form(new FormVersions(), {
    ...draft,
    decisions: {
      db: { selected: ["a"], other: "", note: "" },
      tools: { selected: [], other: "   \n\t  ", note: "" },
    },
  });
  assert.equal(formReady(partialWhitespace), false);
  const mixedValid = form(new FormVersions(), {
    ...draft,
    decisions: {
      db: { selected: ["a"], other: "", note: "" },
      tools: { selected: [], other: "Custom script", note: "" },
    },
  });
  assert.equal(formReady(mixedValid), true);
  const textOnly = form(new FormVersions(), {
    ...draft,
    decisions: {
      db: { selected: [], other: "DuckDB", note: "" },
      tools: { selected: [], other: "Custom script", note: "" },
    },
  });
  assert.equal(formReady(textOnly), true);
  assert.deepEqual(
    textOnly.snapshot.fields.map(f => ({ id: f.id, required: f.required })),
    state.snapshot.fields.map(f => ({ id: f.id, required: f.required })),
  );
  assert.equal(isAnswered(plan.decisions![1]!, { decisionId: "tools", selected: [], other: "custom" }), true);
  const fixed = (words: string) => fixedInboxPatch(plan, state.snapshot, words);
  assert.deepEqual(fixed("first one B, second one C A")?.set, { "choice.db": "b", "choice.tools": ["test", "docs"] });
  assert.deepEqual(fixed("first one A B")?.unsure, ["choice.db"]);
  assert.deepEqual(fixed("first one go with your recommendation")?.unsure, ["choice.db"]);
  assert.deepEqual(fixed("option A")?.unsure, ["choice.db", "choice.tools"]);
  for (const set of [{ "choice.db": "bad" }, { "choice.db": ["a", "b"] }, { "choice.tools": ["test", "test"] },
    { "other.unknown": "bad" }, { approveFuture: "true" }, { approveFutureBundles: true }]) {
    assert.equal(validateVoiceFormPatch(state.snapshot, { set, unsure: [], submitIntent: { wants: true, confidence: 1 } }), null);
  }
});

test("a positioned Inbox checkbox command updates only its decision", () => {
  const state = form(new FormVersions(), { ...draft, decisions: { db: { selected: ["b"], other: "", note: "" } } });
  assert.deepEqual(fixedInboxPatch(plan, state.snapshot, "second one select A C"), {
    set: { "choice.tools": ["test", "docs"] },
    unsure: [],
  });
});

test("single badges take precedence over conflicting labels and ordinary words still match labels", () => {
  const options = [{ id: "first", label: "B" }, { id: "second", label: "A" }, { id: "third", label: "No" }];
  const review = { ...plan, decisions: [{ ...plan.decisions![0]!, options }] };
  const { snapshot } = new FormVersions().read("inbox", inboxFields(review, "", {}), []);
  const fixed = (words: string) => fixedInboxPatch(review, snapshot, words);
  assert.deepEqual(fixed("first one A")?.set, { "choice.db": "first" });
  assert.deepEqual(fixed("b")?.set, { "choice.db": "second" });
  assert.deepEqual(fixed("first one no")?.set, { "choice.db": "third" });
  assert.deepEqual(fixed("first one D")?.unsure, ["choice.db"]);
});

test("an exact Inbox radio label can look like a checkbox command", () => {
  const options = [{ id: "first", label: "Select A B" }, { id: "second", label: "Yeah. Select A B" }];
  const review: ReviewItem = { ...plan, kind: "input", decisions: [{ ...plan.decisions![0]!, options }] };
  const { snapshot } = new FormVersions().read("inbox", inboxFields(review, "", {}), []);
  assert.deepEqual(fixedInboxPatch(review, snapshot, "select A B"), { set: { "choice.db": "first" }, unsure: [] });
  assert.deepEqual(fixedInboxPatch(review, snapshot, "Yeah. Select A B"), { set: { "choice.db": "second" }, unsure: [] });
  assert.equal(fixedInboxPatch(review, snapshot, "select B A"), undefined);
});

test("a manual correction wins over a delayed patch, independent notes apply and chat and other context survive", () => {
  const versions = new FormVersions();
  const before = form(versions);
  const edited = { ...draft, decisions: {
    db: { selected: ["a"], other: "", note: "", manualChoiceAt: 100 },
    tools: { selected: [], other: "typed", note: "context", chat: true },
  } };
  const { changes } = currentFormChanges(form(versions, edited), {
    kind: "apply", formId: "inbox", instance: "one", finalOnly: false, speech: "correction", speculative: null, model: "fake",
    versions: Object.fromEntries(before.snapshot.fields.map(f => [f.id, f.version])),
    patch: { set: { "choice.db": "b", "other.db": "Keep it", "choice.tools": ["docs"] }, unsure: [] },
  });
  const applied = applyReviewFields(plan, edited, changes, true);
  assert.deepEqual(applied.decisions.db, { ...edited.decisions.db, other: "Keep it", note: "" });
  assert.deepEqual(applied.decisions.tools, edited.decisions.tools);

  // Preview OFF: plan decisions without allowOther expose only choice + note, and note updates independently.
  const legacyFields = inboxFields(plan, "", {}, false);
  assert.deepEqual(
    legacyFields.map(f => ({ id: f.id, required: f.required })),
    [
      { id: "choice.db", required: true },
      { id: "note.db", required: false },
      { id: "choice.tools", required: false },
      { id: "other.tools", required: false },
      { id: "note.tools", required: false },
    ],
  );
  assert.equal(applyReviewFields(plan, draft, { "note.db": "Legacy note", "other.db": "ignored" }, false).decisions.db?.note, "Legacy note");
  assert.equal(applyReviewFields(plan, draft, { "note.db": "Legacy note", "other.db": "ignored" }, false).decisions.db?.other, "");

  // Selection-only confirmations keep text disabled in both voice fields and draft application,
  // while legacy request_input (`id: "q"`) uses the shared free-form eligibility rule.
  const productConfirm: ReviewItem = {
    ...plan,
    kind: "input",
    decisions: [{
      id: "product-issue-publication",
      question: "Publish this public issue?",
      options: [{ id: "submit-public-issue", label: "Submit public issue" }],
    }],
  };
  assert.deepEqual(inboxFields(productConfirm, "", {}, true).map(f => ({ id: f.id, required: f.required })), [
    { id: "choice.product-issue-publication", required: true },
  ]);
  assert.deepEqual(
    applyReviewFields(productConfirm, draft, { "other.product-issue-publication": "not allowed" }, true).decisions,
    {},
  );
  const legacyAsk: ReviewItem = {
    ...plan,
    kind: "input",
    decisions: [{
      id: "q",
      question: "Which linter?",
      allowOther: false,
      options: [{ id: "o0", label: "ESLint" }, { id: "o1", label: "Oxlint" }],
    }],
  };
  assert.deepEqual(inboxFields(legacyAsk, "", {}, true).map(f => ({ id: f.id, required: f.required })), [
    { id: "choice.q", required: false },
    { id: "other.q", required: false },
  ]);
  assert.equal(applyReviewFields(legacyAsk, draft, { "other.q": "Use Oxlint" }, true).decisions.q?.other, "Use Oxlint");

  // A manual edit to the unified textarea beats a stale delayed voice patch to that same field.
  const sameFieldVersions = new FormVersions();
  const baseline = form(sameFieldVersions);
  const manualText = { ...draft, decisions: { db: { selected: [], other: "Manual local NVMe", note: "" } } };
  const conflict = currentFormChanges(form(sameFieldVersions, manualText), {
    kind: "apply", formId: "inbox", instance: "one", finalOnly: false, speech: "delayed other", speculative: null, model: "fake",
    versions: Object.fromEntries(baseline.snapshot.fields.map(f => [f.id, f.version])),
    patch: { set: { "other.db": "Local disk" }, unsure: [] },
  });
  assert.deepEqual(conflict.changes, {});
  assert.deepEqual(applyReviewFields(plan, manualText, conflict.changes, true).decisions.db, manualText.decisions.db);

  // When Direct decision answers is ON, unified textarea uses one voice field identity (`other.<id>`):
  // legacy `note.<id>` patches are ignored by the draft adapter.
  assert.deepEqual(applyReviewFields(plan, draft, { "note.db": "Legacy note" }, true).decisions, {});
});

test("a slow plan match precedes the five-second, claim-bound single-use token", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const forms = new VoicePlanForms();
  forms.observed(plan.id);
  const turn = forms.beginFill(plan.id, 1);
  t.mock.timers.tick(7000);
  assert.equal(forms.isMatching(plan.id), true);
  assert.equal(forms.submitting(plan.id), false);
  turn.finish();
  assert.equal(forms.isMatching(plan.id), false);
  const refused = t.mock.fn();
  const token = forms.request(plan.id, 2, refused, "claim");
  assert.equal(forms.take(token, "two", "claim"), false);
  assert.equal(forms.take(token, plan.id), false);
  assert.equal(forms.take(token, plan.id, "claim"), true);
  assert.equal(forms.take(token, plan.id, "claim"), false);
  const expired = forms.request(plan.id, 3, refused, "claim");
  t.mock.timers.tick(5000);
  assert.equal(forms.take(expired, plan.id, "claim"), false);
  assert.equal(refused.mock.callCount(), 1);
  forms.clear();
});

test("only a standalone label on an eligible pending final bundle can edit standing consent", () => {
  const bundle = { ...plan, standingApprovalEligible: true,
    decisions: [{ ...plan.decisions![0]!, id: "approve-final-bundle" }] };
  assert.equal(standingControl(bundle), true);
  assert.equal(standingControl({ ...bundle, standingApprovalEligible: false }), false);
  assert.equal(standingControl({ ...bundle, status: "dismissed" }), false);
  assert.equal(standingControl({ ...bundle, kind: "input" }), false);
  assert.equal(voiceForms.command("inbox", STANDING_LABEL + ".", [])?.kind, "standing");
  for (const words of ["don't " + STANDING_LABEL, STANDING_LABEL + " and send it", "“" + STANDING_LABEL + "”"]) {
    assert.equal(voiceForms.command("inbox", words, []), undefined);
  }
  assert.equal(voiceForms.command("dispatch", STANDING_LABEL, []), undefined);
  assert.equal(applyReviewFields(bundle, draft, { approveFuture: "true" }).approveFuture, false);
});

function inboxOwner(t: TestContext, review: ReviewItem, reserveReview: (id: string) => boolean) {
  const report = { windowId: crypto.randomUUID(), focused: true, cards: [], formTargets: ["inbox"], inboxGeneration: crypto.randomUUID() };
  const requests: string[] = [];
  const service = createVoiceFormService({ providers: new VoiceFormProviders({
    decisionSettings: () => ({ preference: "off", saved: {}, env: {} }),
    model: () => null, warm: async () => {},
  }) });
  const owner = new VoiceFormOwner({
    enabled: () => true, editorClaimed: () => false, protected: () => false,
    current: () => report, confirm: async () => true, open: scope => service.open(scope),
    review: id => id === review.id ? review : undefined, reserveReview, request: (_, ref) => requests.push(ref),
    nowUs: () => 1,
  });
  t.after(() => owner.dispose());
  const speak = (id: string, text: string) => owner.receive({ id, phase: "final", text, capability: "activity",
    sequence: 1, atUs: 1, onsetUs: 1, held: false, releaseVerified: false, speech: "ended", replacement: false });
  return { report, requests, owner, speak };
}

test("a live Inbox input claim can be consumed only once while the review remains pending", async t => {
  const input: ReviewItem = { ...plan, kind: "input", decisions: null };
  const { report: { windowId }, requests, owner, speak } = inboxOwner(t, input, () => true);
  assert.equal(speak("open", "Inbox"), true);
  await setImmediate();
  const reference = requests.shift()!;
  const open = owner.exchange({ kind: "take", windowId, reference });
  assert.ok(open && open !== true && open.kind === "open");
  const answer = "February build";
  const review = inboxPin(input);
  const state = { windowId, instance: open.instance, review,
    ...new FormVersions().read("inbox", inboxFields(input, answer, {}),
      [{ id: "answer", label: "Send answer", enabled: true }]) };
  assert.equal(owner.exchange({ kind: "snapshot", reference, ...state }), true);
  assert.equal(speak("send", "send it"), true);
  const execute = owner.exchange({ kind: "take", windowId, reference: requests.shift()! });
  assert.ok(execute && execute !== true && execute.kind === "execute");
  const binding = { target: "inbox", ...review, submissionDigest: inboxDigest(answer, null, false) };
  const claim = { kind: "claim" as const, reference: execute.attempt, binding, ...state };
  assert.equal(owner.exchange(claim), true);

  // Consume the claim without calling the resolver or settling the review.
  const begin = () => owner.beginNativeSubmission("inbox", execute.attempt, (action, bound) =>
    action.id === "answer" && bound?.id === review.id && bound.revision === review.revision &&
    bound.submissionDigest === binding.submissionDigest);
  const first = begin();
  assert.ok(first);
  assert.equal(first.commit(), true);
  assert.equal(input.status, "pending");
  assert.equal(owner.ownsReview(input.id), true);
  assert.equal(begin(), undefined);
  assert.equal(first.commit(), false);
  assert.equal(owner.exchange(claim), undefined);
  assert.equal(input.status, "pending");
});

test("focus confirmation cannot redirect captured words to a new generation or claim a competing answer", async t => {
  const { report, requests, owner, speak } = inboxOwner(t, plan, () => false);
  assert.equal(speak("old", "Inbox option A"), true);
  report.inboxGeneration = crypto.randomUUID();
  await setImmediate();
  assert.equal(requests.length, 0);
  assert.equal(speak("old", "Inbox option A"), true);
  assert.equal(speak("new", "Inbox option A"), true);
  await setImmediate();
  const scope = { windowId: report.windowId, reference: requests[0]! };
  const open = owner.exchange({ kind: "take", ...scope });
  assert.ok(open && open !== true && open.kind === "open");
  assert.equal(owner.exchange({ kind: "snapshot", ...scope, instance: open.instance, review: inboxPin(plan), ...form() }), undefined);
  assert.equal(owner.ownsReview(plan.id), false);
});
