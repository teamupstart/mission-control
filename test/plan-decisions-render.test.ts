import { test } from "node:test";
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { DecisionForm } from "../src/web/components/PlanDecisions.tsx";
import type { PlanDecision } from "../src/shared/types.ts";
import { tooltipLabels } from "./helpers/markup.ts";

// Rendered rather than driven through a browser: the dashboard's SSE stream holds the
// connection open, which hangs headless automation. Static markup is enough to prove the
// form renders each question with the right control type, the recommended/detail hints,
// an "Other" field only where asked, and a Submit that starts disabled so the agent can't
// unblock on an empty form. (The form is rendered directly rather than through ReviewModal
// because this unit only needs the decision form, not the surrounding review protocols.)

const decisions: PlanDecision[] = [
  {
    id: "store",
    question: "Where should sessions live?",
    options: [
      { id: "redis", label: "Use Redis", detail: "one more service to run", recommended: true },
      { id: "pg", label: "Postgres table" },
    ],
  },
  {
    id: "providers",
    question: "Which providers ship first?",
    options: [
      { id: "google", label: "Google" },
      { id: "github", label: "GitHub" },
    ],
    multiSelect: true,
    allowOther: true,
  },
];

function render(ds: PlanDecision[] = decisions): string {
  return renderToStaticMarkup(
    createElement(DecisionForm, { decisions: ds, busy: false, onSubmit: () => {} }),
  );
}

test("renders every question and option", () => {
  const html = render();
  assert.match(html, /Where should sessions live\?/);
  assert.match(html, /Which providers ship first\?/);
  assert.match(html, /Use Redis/);
  assert.match(html, /Postgres table/);
  assert.match(html, /Google/);
  assert.match(html, /GitHub/);
});

test("single-select renders radios, multi-select renders checkboxes", () => {
  const html = render();
  // The group name is the decision id under a per-form prefix, because a `name` is
  // document-scoped and several forms can share one document - see `namePrefix`.
  assert.match(html, /type="radio"[^>]*name="[^"]*-store"/);
  assert.match(html, /type="checkbox"[^>]*name="[^"]*-providers"/);
});

test("a recommended option shows the hint and details render", () => {
  const html = render();
  assert.match(html, /recommended/);
  assert.match(html, /one more service to run/);
});

test("an option's detail is printed once, not repeated in a tooltip", () => {
  const html = render();
  assert.equal(html.split("one more service to run").length - 1, 1);
  assert.deepEqual(tooltipLabels(html), ["Answer every decision above first"]);
  assert.match(
    html,
    /<label[^>]*class="decision-option"[^>]*><input[^>]*type="radio"[^>]*\/><span class="decision-option-body">.*?one more service to run/,
  );
});

test("a request_input form keeps the chat tooltip and puts none on its options", () => {
  // The props ReviewModal passes for an option-carrying request_input.
  const html = renderToStaticMarkup(
    createElement(DecisionForm, {
      decisions: [decisions[0]!],
      busy: false,
      onSubmit: () => {},
      hideQuestions: true,
      allowChat: true,
    }),
  );
  const labels = tooltipLabels(html);
  assert.equal(labels.filter((l) => l.startsWith("Skip choosing for now")).length, 1);
  for (const text of ["one more service to run", "Use Redis", "Postgres table"]) {
    assert.equal(labels.includes(text), false, `a tooltip repeats "${text}"`);
  }
});

test("allowOther adds a free-text field only where asked", () => {
  // Exactly one "Other…" input: the providers decision, not the store decision.
  assert.equal(render().match(/placeholder="Other/g)?.length, 1);
});

test("allowNote puts an optional note box under every decision, and only when asked", () => {
  assert.equal(render().includes("decision-note"), false, "off by default");
  const html = renderToStaticMarkup(
    createElement(DecisionForm, { decisions, busy: false, onSubmit: () => {}, allowNote: true }),
  );
  assert.equal(html.match(/<textarea[^>]*class="decision-note"/g)?.length, decisions.length);
  assert.match(html, /aria-label="Note to the agent: Where should sessions live\?"/);
});

test("Submit starts disabled so the agent can't unblock on an empty form", () => {
  const html = render();
  assert.match(html, /<button[^>]*disabled[^>]*>Submit<\/button>/);
});

test("a review can expose Dismiss without treating it as a submitted choice", () => {
  const html = renderToStaticMarkup(
    createElement(DecisionForm, {
      decisions,
      busy: false,
      onSubmit: () => {},
      onDismiss: () => {},
    }),
  );
  assert.match(html, /<button[^>]*>Dismiss<\/button>/);
  assert.match(html, /<button[^>]*disabled[^>]*>Submit<\/button>/);
});

test("zero decisions leave Submit disabled rather than vacuously complete", () => {
  // A degraded `decisions` blob reaches the form as an empty list; "every decision is
  // answered" is trivially true for none of them, so Submit must be gated on having
  // something to submit or the agent unblocks on a content-free response.
  assert.match(render([]), /<button[^>]*disabled[^>]*>Submit<\/button>/);
});

test("plan examples match only visible badges, including checkboxes after the first decision", async () => {
  const { PlanVoiceHint } = await import("../src/web/components/VoiceAnswerFooter.tsx");
  const hint = (rows: PlanDecision[], unnamed = true, missing = 0, refused = false) => renderToStaticMarkup(createElement(PlanVoiceHint, {
    address: "Steve", answered: missing, missing, refused, unnamed, decisions: rows,
  }));
  const radio = decisions[0]!;
  const checkbox = decisions[1]!;
  const three = { ...checkbox, options: [...checkbox.options, { id: "gitlab", label: "GitLab" }] };
  const mixed = hint([radio, three, radio]);
  assert.match(mixed, /<q>first A, second C, third B<\/q>/);
  assert.match(mixed, /For Google and GitLab, say <q>second A C<\/q>/);
  assert.doesNotMatch(mixed, /Steve|own words/);
  const four = hint([radio, three, { ...radio, id: "third" }, { ...radio, id: "fourth" }]);
  assert.equal(four.match(/<q>([^<]+)<\/q>/)?.[1], "first A, second C, third B");
  assert.match(hint(decisions, false), /Steve, first A, second B</);
  assert.match(hint(decisions, false), /Steve, second A B</);
  const emptyRefusal = hint(decisions, true, 0, true);
  assert.match(emptyRefusal, /Answer the missing decision\./);
  assert.match(emptyRefusal, /<q>first A<\/q>/);
  assert.doesNotMatch(emptyRefusal, /first A, second B|Draft only\./);
  assert.doesNotMatch(emptyRefusal, /<q>submit<\/q>/);
  const twoRemaining = hint([...decisions, { ...radio, id: "third" }], true, 1);
  assert.match(twoRemaining, /Draft only\./);
  assert.doesNotMatch(twoRemaining, /<q>submit<\/q>/);
  const draft = hint(decisions, true, 1);
  assert.match(draft, /Draft only\./);
  assert.doesNotMatch(draft, /Answer the missing decision\./);
  assert.match(draft, /<q>second A B<\/q>/);
  assert.match(draft, /Then say <q>submit<\/q>\./);
  const refused = hint(decisions, true, 1, true);
  assert.match(refused, /Answer the missing decision\./);
  assert.doesNotMatch(refused, /Draft only\./);
  assert.match(refused, /<q>second A B<\/q>/);
  assert.match(refused, /Then say <q>submit<\/q>\./);
  assert.doesNotMatch(hint([radio, { ...checkbox, options: checkbox.options.slice(0, 1) }]), /second [BC]|A [BC]/);
  assert.equal(hint([]), "");
  assert.equal(hint([radio, { ...checkbox, options: [] }]), "");
});

test("when only the second decision is answered, the footer prompts first A then submit", async () => {
  const { PlanVoiceHint } = await import("../src/web/components/VoiceAnswerFooter.tsx");
  const footer = renderToStaticMarkup(createElement(PlanVoiceHint, {
    address: "Steve", unnamed: true, decisions, answered: 1, missing: 0, refused: false,
  }));
  assert.match(footer, /Say <q>first A<\/q>\. Then say <q>submit<\/q>\./);
});

test("unnamed free-text questions teach dictation and warn that a call sign starts a message", async () => {
  const { QuestionVoiceHint } = await import("../src/web/components/VoiceAnswerFooter.tsx");
  const footer = renderToStaticMarkup(createElement(QuestionVoiceHint, { name: "Steve", mode: "unnamed" }));
  assert.match(footer, /Say your answer in your own words\. A call sign starts a message\./);
  assert.doesNotMatch(footer, /Steve|<q>/);
});

test("a free-text question without a spoken name quotes the reply command in named mode", async () => {
  const { QuestionVoiceHint } = await import("../src/web/components/VoiceAnswerFooter.tsx");
  const footer = renderToStaticMarkup(createElement(QuestionVoiceHint, { mode: "named" }));
  assert.match(footer, /No spoken name\. With this card open, say <q>reply, …<\/q> to answer in your own words\./);
  assert.doesNotMatch(footer, /A call sign starts a message\./);
});

test("practice mode always omits the name and teaches option B only when available", async () => {
  const { QuestionVoiceHint } = await import("../src/web/components/VoiceAnswerFooter.tsx");
  const hint = (decision?: PlanDecision) =>
    renderToStaticMarkup(createElement(QuestionVoiceHint, { name: "Echo", mode: "practice", decision }));
  const radio = decisions[0]!;
  const practice = hint(radio);
  assert.match(practice, /Say <q>option B<\/q>\./);
  assert.doesNotMatch(practice, /Echo|pick A|select A|call sign/);
  const single = hint({ ...radio, options: radio.options.slice(0, 1) });
  assert.match(single, /Say <q>pick A<\/q> or <q>select A<\/q>/);
  assert.doesNotMatch(single, /Echo|option B/);
  assert.match(hint(), /Say your answer in your own words\./);
  assert.doesNotMatch(hint(), /Echo|<q>/);
});

test("questions keep fixed commands alongside direct dictation guidance only when Other is available", async () => {
  const { QuestionVoiceHint } = await import("../src/web/components/VoiceAnswerFooter.tsx");
  const hint = (decision: PlanDecision, mode: "named" | "unnamed", name?: string) =>
    renderToStaticMarkup(createElement(QuestionVoiceHint, { name, mode, decision }));
  const checkbox = decisions[1]!;
  const radio = { ...checkbox, multiSelect: false };
  assert.match(hint(radio, "unnamed", "Steve"), /Say <q>pick A<\/q> or <q>select A<\/q>/);
  assert.match(hint(radio, "unnamed", "Steve"), /A call sign starts a message\. Focus the Other field to dictate your answer\./);
  assert.doesNotMatch(hint(radio, "unnamed", "Steve"), /Steve|own words|A B/);
  assert.match(hint(checkbox, "unnamed"), /<q>A B<\/q> to choose Google and GitHub/);
  assert.match(hint(checkbox, "named", "Steve"), /<q>Steve, my answer is A B<\/q>/);
  assert.match(hint(checkbox, "named"), /<q>reply, A B<\/q>/);
  for (const mode of ["named", "unnamed"] as const) {
    assert.match(hint(checkbox, mode), /Focus the Other field to dictate your answer\./);
    assert.doesNotMatch(hint({ ...checkbox, allowOther: false }, mode), /dictate your answer/);
  }
  const one = { ...checkbox, options: checkbox.options.slice(0, 1) };
  assert.doesNotMatch(hint(one, "unnamed"), /A [BC]/);
  assert.match(hint(one, "unnamed"), /pick A/);
  assert.equal(hint({ ...checkbox, options: [] }, "unnamed"), "");
  const withThird = (label: string) => hint({ ...checkbox, options: [...checkbox.options, { id: "enterprise", label }] }, "unnamed");
  const atLimit = "GitHub Enterprise Cloud teams";
  const overLimit = "GitHub Enterprise Cloud groups";
  assert.equal(("Google and " + atLimit).length, 40);
  assert.equal(("Google and " + overLimit).length, 41);
  assert.match(withThird(atLimit), /<q>A C<\/q> to choose Google and GitHub Enterprise Cloud teams\./);
  assert.match(withThird(overLimit), /<q>A C<\/q> to choose options A and C\./);
  const long = { ...checkbox, options: [...checkbox.options, { id: "long", label: "x".repeat(100) }] };
  assert.match(hint(long, "unnamed"), /<q>A C<\/q> to choose options A and C/);
});
