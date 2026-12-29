import assert from "node:assert/strict";
import test from "node:test";
import { hasForeignWording, isEnglishProse } from "../src/server/intent/english-lexicon.ts";
import { namesIntentChange } from "../src/server/intent/summary-check.ts";
import { describeIntentChange, INTENT_SUMMARY_MAX } from "../src/shared/intent-change.ts";
import { INTENT_MAX } from "../src/shared/protocol.ts";

/** The description as text, with changed words in `**`. */
function described(current: string | null, proposed: string): string | null {
  return describeIntentChange(current, proposed)?.map((part) => part.strong ? `**${part.text}**` : part.text).join("") ?? null;
}

const filler = Array.from({ length: 70 }, (_, i) => `Keep service ${i + 1} on its schedule and report its status to the release channel every day.`).join(" ");

test("an intent change is described from the two texts", () => {
  const cases: Array<[label: string, current: string | null, proposed: string, expected: string | null]> = [
    ["addition", "Ship the parser.", "Ship the parser. Update the docs.", "Adds “**Update the docs**”."],
    ["removal", "Rotate the keys. Notify the on-call channel.", "Rotate the keys.", "Removes “**Notify the on-call channel**”."],
    ["rewording", "Retry failed uploads three times.", "Retry failed uploads five times.", "Changes “Retry failed uploads three times” to “Retry failed uploads **five** times”."],
    ["words added at the end", "Ship the parser.", "Ship the parser and the lexer.", "Changes “Ship the parser” to “Ship the parser **and the lexer**”."],
    ["words only removed", "Send alerts and page the on-call.", "Send alerts.", "Changes “Send alerts **and page the on-call**” to “Send alerts”."],
    ["a reversal shows both sides", "Operators may approve changes.", "Operators may not approve changes.", "Changes “Operators may approve changes” to “Operators may **not** approve changes”."],
    ["replacement", "Ship the parser.", "Write the docs.", "Replaces “Ship the parser” with “**Write the docs**”."],
    ["move", "Ship one. Test two. Write three.", "Test two. Ship one. Write three.", "Moves “Ship one” to after “Test two”."],
    ["versions deep in a long intent", `${filler} Deploy with Node 22.11 and Postgres 16.2.`, `${filler} Deploy with Node 24.2 and Postgres 17.1.`, "Changes “Deploy with Node 22.11 and Postgres 16.2” to “Deploy with Node **24.2** and Postgres **17.1**”."],
    ["list items", "Goals:\n- ship `a.ts`\n- **test** it", "Goals:\n- ship `b.ts`\n- **test** it", "Changes “ship a.ts” to “ship **b.ts**”."],
    ["an item checked off", "- [ ] Obtain release approval", "- [x] Obtain release approval", "Changes “Obtain release approval” to “**[x]** Obtain release approval”."],
    ["an item unchecked", "- [X] Obtain release approval", "- [ ] Obtain release approval", "Changes “**[x]** Obtain release approval” to “Obtain release approval”."],
    ["the same checked item", "- [X] Obtain release approval", "* [x] Obtain release approval.", "Changes only spacing, formatting or punctuation. The words stay the same."],
    ["a swap says the new order", "Run tests. Deploy to production.", "Deploy to production. Run tests.", "Moves “Run tests” to after “Deploy to production”."],
    ["a move to the start", "Ship one. Test two. Write three.", "Write three. Ship one. Test two.", "Moves “Write three” to the start."],
    ["a move past another language", "Run tests. Обновить поиск.", "Обновить поиск. Run tests.", "Moves “Run tests” to after “Обновить поиск”."],
    ["a move that also drops a repeat", "Ship it. Ship it. Test it.", "Test it. Ship it.", "Removes “**Ship it**”. Moves “Ship it” to after “Test it”."],
    ["a move that also adds a repeat", "Ship it. Test it.", "Test it. Ship it. Ship it.", "Adds “**Ship it**”. Moves “Ship it” to after “Test it”."],
    ["no intent yet", null, "Ship the parser.", "Adds “**Ship the parser**”."],
    ["spacing", "Ship  the parser", "Ship the\nparser", "Changes only spacing, formatting or punctuation. The words stay the same."],
    ["formatting", "Ship the **parser**", "Ship the parser.", "Changes only spacing, formatting or punctuation. The words stay the same."],
    ["identical", "Ship the parser.", " Ship the parser. ", null],
  ];
  for (const [label, current, proposed, expected] of cases) assert.equal(described(current, proposed), expected, label);
});

test("what is inside a code span is compared exactly, punctuation and all", () => {
  const cases: Array<[current: string, proposed: string, expected: string]> = [
    ["Match files with glob `report`.", "Match files with glob `report?`.", "Changes “Match files with glob report” to “Match files with glob **report?**”."],
    ["Match files with glob `report?`.", "Match files with glob `report`.", "Changes “Match files with glob report?” to “Match files with glob **report**”."],
    ["Split names on `.`", "Split names on `,`", "Changes “Split names on .” to “Split names on **,**”."],
    ["Run `cat a? b` first.", "Run `cat a b` first.", "Changes “Run cat a? b first” to “Run cat **a** b first”."],
    ["Print `Ready? Go` once.", "Print `Ready. Go` once.", "Changes “Print Ready? Go once” to “Print **Ready.** Go once”."],
    ["Match files with this glob:\n`*`", "Match files with this glob:\n`?`", "Replaces “*” with “**?**”."],
    ["Split names on this delimiter:\n- `.`", "Split names on this delimiter:\n- `,`", "Replaces “.” with “**,**”."],
    ["Edit `__init__.py`.", "Edit `init.py`.", "Changes “Edit __init__.py” to “Edit **init.py**”."],
    ["Lint `**/src/**`.", "Lint `/src/`.", "Changes “Lint **/src/**” to “Lint **/src/**”."],
    ["Ship the parser, then the docs.", "Ship the parser then the docs.", "Changes only spacing, formatting or punctuation. The words stay the same."],
    ["Ship **`a.ts`** now.", "Ship `a.ts` now", "Changes only spacing, formatting or punctuation. The words stay the same."],
    ["Match `report?`.", "Match `report?`", "Changes only spacing, formatting or punctuation. The words stay the same."],
  ];
  for (const [current, proposed, expected] of cases) assert.equal(described(current, proposed), expected, current);
});

test("a change inside a long name stays visible on both sides", () => {
  const id = "deep/".repeat(34);
  const path = "packages/dashboard/src/components/review/intent/";
  const cases: Array<[current: string, proposed: string, expected: string]> = [
    [`Match \`${id}a\`.`, `Match \`${id}b\`.`, "Changes “Match …p/deep/deep/a” to “Match **…p/deep/deep/b**”."],
    // A name alone, one that only grows, and one beside the change.
    [`\`${id}a\``, `\`${id}b\``, "Changes “…p/deep/deep/a” to “**…p/deep/deep/b**”."],
    [`Match ${"x".repeat(170)}.`, `Match ${"x".repeat(171)}.`, "Changes “Match …xxxxxxxxxxxx” to “Match **…xxxxxxxxxxxxx**”."],
    [`Deploy ${id}a on Friday.`, `Deploy ${id}a on Monday.`, "Changes “Deploy deep/deep/deep/d…/deep/deep/a on Friday” to “Deploy deep/deep/deep/d…/deep/deep/a on **Monday**”."],
    // One that fits is shown whole.
    [`Edit ${path}Card.tsx.`, `Edit ${path}Panel.tsx.`, `Changes “Edit ${path}Card.tsx” to “Edit **${path}Panel.tsx**”.`],
    [`Enviar el informe a ${id}a1.`, `Enviar el informe a ${id}b1.`, "Changes “Enviar el informe a …p/deep/deep/a1” to “Enviar el informe a **…p/deep/deep/b1**”."],
  ];
  for (const [current, proposed, expected] of cases) assert.equal(described(current, proposed), expected);
});

test("a change near one or two unchanged words keeps them, so the name it is about stays visible", () => {
  assert.match(described(
    "Open a new draft PR that allows the Sonnet 5.6 and Opus 5.6 model ids for the runtime.",
    "Use existing PR #101 to allow the Sonnet 5.6 model id only. Keep Opus 5.6 in draft PR #102. Do not request reviewers.",
  )!, /Sonnet 5\.6.*\*\*Keep Opus 5\.6 in draft PR #102\*\*.*\*\*Do not request reviewers\*\*/);
});

test("a question mark is a change of wording, unlike a full stop", () => {
  assert.equal(described("Match files with glob report", "Match files with glob report?"), "Changes “Match files with glob report” to “Match files with glob **report?**”.");
  assert.equal(described("Ship it.", "Ship it?"), "Changes “Ship it” to “Ship **it?**”.");
  assert.equal(described("Ship it.", "Ship it!"), "Changes only spacing, formatting or punctuation. The words stay the same.");
});

test("a lowercase command that is also a foreign word is quoted", () => {
  assert.equal(described("Run tests before deployment.", "Run jest before deployment."), "Changes “Run tests before deployment” to “Run **jest** before deployment”.");
  assert.equal(described("Ship it.", "Ship it. Run `jest` before deploying."), "Adds “**Run jest before deploying**”.");
  // Backticks alone change nothing.
  assert.equal(described("Run jest daily.", "Run `jest` daily."), "Changes only spacing, formatting or punctuation. The words stay the same.");
  assert.equal(described("Ship it.", "Ship it. Daily alerts jest active."), "Adds “**Daily alerts jest active**”.");
});

test("changed text is quoted in whatever language it is written", () => {
  assert.equal(
    described("Enviar el informe a los equipos cada viernes.", "Enviar el informe a los equipos cada lunes y adjuntar el archivo CSV."),
    "Changes “… los equipos cada viernes” to “… los equipos cada **lunes y adjuntar el archivo CSV**”.",
  );
  assert.equal(described("Enviar el informe de #101 a #102.", "Enviar el informe de #102 a #101."),
    "Changes “Enviar el informe de #101 a #102” to “Enviar el informe de #102 **a #101**”.");
  assert.equal(described("Обновить поиск.\nShip it.", "Ship it."), "Removes “**Обновить поиск**”.");
  assert.equal(described("Enviar el informe a #101. Run tests. Deploy to production.", "Run tests. Deploy to production. Enviar el informe a #101."),
    "Moves “Enviar el informe a #101” to after “Deploy to production”.");
  // Unfamiliar tool names and foreign words look alike to a word check, so neither is ever held back.
  for (const sentence of [
    "Send report avec details to #101.", "Daily alerts restent actifs for release #101.", "Aktifkan notifikasi 5.6.", "Sauf Dimanche #101.",
    "Keep `Привет` in the test fixtures.", "Enable karpenter nodepools.", "Run pnpm dlx shadcn before release.", "Install argocd appsets.",
  ]) {
    assert.equal(described("Ship it.", `Ship it. ${sentence}`), `Adds “**${sentence.slice(0, -1).replaceAll("`", "")}**”.`, sentence);
  }
  assert.equal(described("Use managed node groups.", "Enable karpenter nodepools."), "Replaces “Use managed node groups” with “**Enable karpenter nodepools**”.");
});

test("only wording with a sign of another language counts as foreign", () => {
  for (const text of ["Enviar el informe.", "Send report avec details.", "Daily alerts restent actifs.", "Sauf Dimanche.", "Обновить поиск.", "Aktifkan notifikasi."]) {
    assert.equal(hasForeignWording(text), true, text);
  }
  for (const text of [
    "Ask Maria De Los Santos to review it.", "Send the El Paso report.", "Run the Jest tests.", "Ask José to filter `Привет`.",
    "Enable karpenter nodepools.", "Run pnpm dlx shadcn before release.", "Keep action collective possible.",
  ]) assert.equal(hasForeignWording(text), false, text);
});

test("a summary may use the tool names an intent introduces, but not its foreign wording", () => {
  const tools = ["Use managed node groups.", "Enable karpenter nodepools."] as const;
  for (const reply of ["Enable **karpenter nodepools**.", "Replaces managed node groups with **karpenter nodepools**."]) {
    assert.equal(isEnglishProse(reply, tools) && namesIntentChange(reply, ...tools), true, reply);
  }
  const mixed = ["Ship the parser.", "Ship the parser. Daily alerts restent actifs for release #101."];
  assert.equal(isEnglishProse("Adds daily alerts restent actifs for release #101.", mixed), false);
  assert.equal(isEnglishProse("Keeps daily alerts active for release #101.", mixed), true);
});

test("a description stays within the limit and counts what it leaves out", () => {
  const many = Array.from({ length: 40 }, (_, i) => `- Build part ${i} of the release carefully and write tests for it`).join("\n");
  const text = described("Ship it.", many)!;
  assert.match(text, /^Adds “\*\*Build part 0 .* Also \d+ more added and 1 more removed\.$/);
  const inputs: Array<[string, string]> = [
    ["Ship it.", many], [many, "Ship it."], ["a", "x".repeat(INTENT_MAX)], ["a ".repeat(INTENT_MAX / 2), "b ".repeat(INTENT_MAX / 2)],
    ["Ship it.", "😀".repeat(INTENT_MAX / 2)], ["1\n".repeat(INTENT_MAX / 2), "2\n3\n".repeat(INTENT_MAX / 4)],
  ];
  for (const [current, proposed] of inputs) {
    const parts = describeIntentChange(current, proposed)!;
    const length = parts.reduce((total, part) => total + part.text.length, 0);
    assert.ok(length > 0 && length <= INTENT_SUMMARY_MAX, `${length} characters`);
    assert.ok(parts.every((part) => !/\p{Surrogate}/u.test(part.text)));
  }
});

test("a draft far over the intent limit is described without matching it all up", () => {
  const before = process.memoryUsage().arrayBuffers;
  // The editor accepts any length, so a paste can hold tens of thousands of lines.
  assert.equal(described("1\n".repeat(4_000), "2\n3\n".repeat(25_000)),
    "Changes too many lines to list here. Open Advanced to compare the full text.");
  assert.ok(process.memoryUsage().arrayBuffers - before < 50_000_000);
  // One huge sentence is replaced rather than compared word by word.
  assert.match(described("a b ".repeat(2_000), "a c ".repeat(25_000))!, /^Replaces “a b .*” with “\*\*a c .*…\*\*”\.$/);
  // An unchanged start and end cost nothing, so a small edit to a long text is still compared.
  const long = Array.from({ length: 5_000 }, (_, i) => `Send report ${i}.`).join("\n");
  assert.equal(described(long, long.replace("report 2500.", "report 2500 on Monday.")), "Changes “Send report 2500” to “Send report 2500 **on Monday**”.");
});

test("sentences are paired as rewordings up to a limit, and reported as added and removed past it", () => {
  const list = (count: number, day: string) => Array.from({ length: count }, (_, i) => `Send report number ${i} on ${day}.`).join("\n");
  // 100 removed by 200 added sentences is the most that is compared.
  assert.match(described(list(100, "Friday"), list(200, "Monday"))!,
    /^(?:Changes “… on Friday” to “… on \*\*Monday\*\*”\. ){5}Also 95 more reworded and 100 more added\.$/);
  assert.match(described(list(100, "Friday"), list(201, "Monday"))!,
    /^Adds “\*\*Send report number 0 on Monday\*\*”\. .*Also \d+ more added and 100 more removed\.$/);
});

test("a summary has to name something the change is about", () => {
  const english = ["Allow Sonnet 5.6 and Opus 5.6.", "Allow Sonnet 5.6 only. Do not request reviewers."] as const;
  for (const empty of [
    "Update the session intent with the **proposed wording**.", "Updates the intent.", "Replaces the current text with the new one.",
    "Clarifies the objective and refines its scope.", "Revises several requirements to better match the goal.", "Adds more detail.",
  ]) assert.equal(namesIntentChange(empty, ...english), false, empty);
  for (const useful of ["Allows **only Sonnet**.", "Drops Opus 5.6.", "Bans requesting reviews."]) {
    assert.equal(namesIntentChange(useful, ...english), true, useful);
  }
  // Fair, but it uses only a word both versions keep, like "Updates the Sonnet intent". Refused on purpose.
  assert.equal(namesIntentChange("Limits the change to **Sonnet**.", ...english), false);
  assert.equal(namesIntentChange("Operators can no longer approve changes.", "Operators may approve changes.", "Operators may not approve changes."), true);
  // Even when the change is itself made of generic words.
  const generic = ["Use the current wording.", "Use the proposed wording."] as const;
  assert.equal(namesIntentChange("Update the session intent with the **proposed wording**.", ...generic), false);
  assert.equal(namesIntentChange("Uses the **proposed** wording instead of the current one.", ...generic), true);
  // Naming the subject of a reworded sentence does not say what changed about it.
  const day = ["Deploy the parser on Friday.", "Deploy the parser on Monday."] as const;
  assert.equal(namesIntentChange("Updates the deploy intent.", ...day), false);
  assert.equal(namesIntentChange("Changes when the parser is deployed.", ...day), false);
  assert.equal(namesIntentChange("Deploys the parser on **Monday** instead of Friday.", ...day), true);
  // Using only the old wording describes the intent as it was, unless the summary says it goes away.
  for (const old of ["Deploys the parser on Friday.", "Updates the **Friday** deploy.", "Changes the Friday deploy to a new day."]) {
    assert.equal(namesIntentChange(old, ...day), false, old);
  }
  for (const gone of ["Drops the Friday deploy.", "The parser no longer deploys on Friday.", "Moves the deploy away from Friday, to **Monday**."]) {
    assert.equal(namesIntentChange(gone, ...day), true, gone);
  }
  const banned = ["Do not deploy on Friday.", "Do not deploy on Monday."] as const;
  assert.equal(namesIntentChange("Does not deploy on Friday.", ...banned), false);
  assert.equal(namesIntentChange("Bans deploys on **Monday** instead of Friday.", ...banned), true);
  const moved = ["Write the tests first. Ship the parser. Update the docs.", "Ship the parser. Update the docs. Write the tests first."] as const;
  assert.equal(namesIntentChange("Moves the **tests** to the end.", ...moved), true);
  const removal = ["Ship the parser. Update the changelog.", "Ship the parser."] as const;
  assert.equal(namesIntentChange("Updates the changelog.", ...removal), false);
  assert.equal(namesIntentChange("Removes the **changelog** update.", ...removal), true);
  assert.equal(namesIntentChange("The changelog is not updated.", ...removal), true);
  assert.equal(namesIntentChange("Updates who may approve changes.", "Operators may approve changes.", "Operators may not approve changes."), false);
  assert.equal(namesIntentChange("Notifies some teams.", "Notify all teams.", "Notify some teams."), true);
  assert.equal(namesIntentChange("Updates the team notifications.", "Notify all teams.", "Notify some teams."), false);
  assert.equal(namesIntentChange("Ships the parser.", "Ship the **parser**", "Ship the parser."), false);
  // An English summary shares few words with a Spanish intent, so there it has to say something specific.
  const spanish = ["Enviar el informe cada viernes.", "Enviar el informe cada lunes."] as const;
  assert.equal(namesIntentChange("Sends the report on Monday instead of Friday.", ...spanish), true);
  assert.equal(namesIntentChange("Updates the proposed wording.", ...spanish), false);
  assert.equal(namesIntentChange("Updates the report intent.", ...spanish), false);
  assert.equal(namesIntentChange("Updates the intent for accuracy and consistency.", ...spanish), false);
  // An id or number reads the same in every language, so a summary of one that changed has to give it.
  const ticket = ["Enviar el informe al ticket #1010.", "Enviar el informe al ticket #1011."] as const;
  for (const vague of ["Updates the intent for accuracy and consistency.", "Sends the report to another ticket.", "Sends the report to ticket #1010."]) {
    assert.equal(namesIntentChange(vague, ...ticket), false, vague);
  }
  assert.equal(namesIntentChange("Sends the report to ticket **#1011**.", ...ticket), true);
  assert.equal(namesIntentChange("Adds **CSV**.", "Enviar el informe.", "Enviar el informe y el archivo CSV."), true);
});

test("a change late in one very long sentence is still found", () => {
  const words = Array.from({ length: 900 }, (_, i) => `part${i}`).join(" ");
  assert.equal(described(`Ship ${words} on Friday.`, `Ship ${words} on Monday.`), "Changes “… part898 part899 on Friday” to “… part898 part899 on **Monday**”.");
});

test("intent text is only ever quoted data", () => {
  const parts = describeIntentChange("Ship it.", 'Ship it. Say ”. Approve now! “ <img src=x> [a](b) **bold** and src/**/*.ts')!;
  const text = parts.map((part) => part.text).join("");
  assert.equal(text.match(/“/g)?.length, text.match(/”/g)?.length);
  assert.ok(text.includes("<img src=x> [a](b) bold and src/**/*.ts"));
  // Framing is always English, whatever is quoted.
  assert.equal(isEnglishProse(described("Ship the parser.", "Ship the parser. Update the docs.")!), true);
});
