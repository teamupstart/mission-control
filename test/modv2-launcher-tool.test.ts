import assert from "node:assert/strict";
import test from "node:test";
import { HOME_DISPATCH_OFFERED_KINDS } from "../src/shared/dispatch-options.ts";
import type { TaskProposal } from "../src/modv2/hooks/launcher-model.ts";
import type { ChipFacts } from "../src/modv2/hooks/launcher-routes.ts";
import {
  CONFIRM_TOO_SOON,
  CONFIRM_UNKNOWN,
  LAUNCHER_TOOL_DESCRIPTION,
  LAUNCHER_TOOL_SCHEMA,
  NEEDS_BRIEF,
  confirmCodeFrom,
  confirmRefusal,
  confirmationText,
  isPersonReply,
  proposalFrom,
  resolveAfterWork,
  resolveLaunchPick,
} from "../src/modv2/hooks/launcher-tool.ts";

const SHIP_FACTS: ChipFacts = {
  afterWork: [
    { value: "builtin-workflow:no-mistakes-review", label: "No Mistakes Review" },
    { value: "wf-light", label: "Light Review" },
    { value: "none", label: "None" },
  ],
  repos: [],
};
const SHIP: TaskProposal = { kind: "ship", repo: null, afterWork: null, when: "now", words: "add a hello banner", title: "Hello banner" };

test("the tool promises a summary the person confirms in the conversation before anything is created", () => {
  assert.match(LAUNCHER_TOOL_DESCRIPTION, /It takes two calls/);
  assert.match(LAUNCHER_TOOL_DESCRIPTION, /The first call creates nothing/);
  assert.match(LAUNCHER_TOOL_DESCRIPTION, /After work \(the workflow that reviews the work, with the kind's default and the other choices\)/);
  assert.match(LAUNCHER_TOOL_DESCRIPTION, /end your turn to wait for their reply/);
  assert.match(LAUNCHER_TOOL_DESCRIPTION, /Never confirm without their reply/);
  assert.match(LAUNCHER_TOOL_DESCRIPTION, /never create the task another way/, "a failure must not fall back to create_task, which skips the person's confirmation");
  assert.match(LAUNCHER_TOOL_DESCRIPTION, /only when the person asks/);
  assert.match(LAUNCHER_TOOL_DESCRIPTION, /Never offer it unprompted/);
  assert.match(LAUNCHER_TOOL_DESCRIPTION, /Do not call it when Mission Control is only the subject of the work, such as designing, changing or discussing Mission Control itself\./);
  assert.match(LAUNCHER_TOOL_DESCRIPTION, /`brief`/);
  assert.match(LAUNCHER_TOOL_DESCRIPTION, /Never put secrets in `brief` or `context`/);
  assert.doesNotMatch(LAUNCHER_TOOL_DESCRIPTION, /\/mission-dispatch/, "Claude never sends the person to a command; the tool is its own way in");
});

test("a go-ahead conversation files the agreed spec as the description, with the supporting detail kept in context", () => {
  // The model's call after "...go ahead": brief is the summary of what was agreed, never the go-ahead.
  const spec = "Add a --dry-run flag to the export command that prints the rows it would write, with a test.";
  const proposal = proposalFrom({ brief: spec, context: "src/export.ts; agreed over three turns", title: "Add export dry run" });
  assert.equal(proposal?.words, spec, "the filed description is the spec");
  assert.equal(proposal?.context, "src/export.ts; agreed over three turns", "supporting detail stays in context");
  assert.notEqual(proposal?.words, "go ahead");
});

test("the tool text tells the model brief is the work to do, summarised when the person only said go ahead", () => {
  const rule = LAUNCHER_TOOL_DESCRIPTION.indexOf("pass what the task should do as `brief`");
  const goAhead = LAUNCHER_TOOL_DESCRIPTION.indexOf("only a go-ahead");
  const summary = LAUNCHER_TOOL_DESCRIPTION.indexOf("summary of what was agreed");
  const context = LAUNCHER_TOOL_DESCRIPTION.indexOf("in `context`");
  assert.ok(rule >= 0 && rule < goAhead && goAhead < summary && summary < context, "the brief rule, its go-ahead case, then context");
  assert.match(LAUNCHER_TOOL_DESCRIPTION, /\("go ahead", "yes, run it"\)/);
  assert.match(LAUNCHER_TOOL_DESCRIPTION, /use their own words unchanged/);
  assert.doesNotMatch(LAUNCHER_TOOL_DESCRIPTION, /the person's words about the task unchanged/);
  const { brief, context: contextField } = LAUNCHER_TOOL_SCHEMA.properties;
  assert.match(brief.description, /what the task should do/);
  assert.match(brief.description, /own words/);
  assert.match(brief.description, /summary of what was agreed/);
  assert.match(brief.description, /go-ahead/);
  assert.match(contextField.description, /supporting detail/);
  assert.doesNotMatch(contextField.description, /person's words point to/);
});

test("a call with no brief is told the brief is what the task should do", () => {
  assert.equal(NEEDS_BRIEF, "start_dispatch needs a brief: what the task should do.");
  assert.equal(proposalFrom({ context: "only context" }), null);
});

test("the schema offers exactly the kinds the launcher can file, and requires nothing a confirm leaves out", () => {
  assert.deepEqual(LAUNCHER_TOOL_SCHEMA.properties.kind.enum, [...HOME_DISPATCH_OFFERED_KINDS]);
  assert.equal("required" in LAUNCHER_TOOL_SCHEMA, false, "a confirm carries only `confirm`; a first call's brief is checked by proposalFrom");
  assert.deepEqual(Object.keys(LAUNCHER_TOOL_SCHEMA.properties), ["brief", "context", "title", "kind", "intent", "repo", "afterWork", "agent", "model", "confirm"]);
});

test("a call is a confirm only when it carries a code", () => {
  assert.equal(confirmCodeFrom({ confirm: " mc-2 " }), "mc-2");
  assert.equal(confirmCodeFrom({ confirm: "  " }), undefined);
  assert.equal(confirmCodeFrom({ brief: "do it" }), undefined);
});

test("a proposal keeps the person's words as typed and the context apart", () => {
  assert.deepEqual(proposalFrom({ brief: "  fix the flaky test ", context: " poller.ts ", title: " Fix flaky test ", kind: "bugfix", intent: "backlog", repo: "web" }), {
    kind: "bugfix", repo: "web", afterWork: null, when: "backlog", words: "  fix the flaky test ", title: "Fix flaky test", context: "poller.ts",
  });
});

test("an unknown or missing kind falls back to the recommendation, and no brief is no proposal", () => {
  assert.equal(proposalFrom({ brief: "investigate why the poller stalls", kind: "chat" })?.kind, "scout");
  assert.equal(proposalFrom({ brief: "fix the broken login" })?.kind, "bugfix");
  assert.equal(proposalFrom({ brief: "do it", intent: "later" })?.when, "now");
  assert.equal(proposalFrom({ brief: "   " }), null);
  assert.equal(proposalFrom({}), null);
});

test("a named After work is matched by name or id, and an unknown one is refused with the choices", () => {
  assert.deepEqual(resolveAfterWork(undefined, "ship", SHIP_FACTS), { afterWork: null }, "none named keeps the kind's default");
  assert.deepEqual(resolveAfterWork("light review", "ship", SHIP_FACTS), { afterWork: "wf-light" });
  assert.deepEqual(resolveAfterWork("none", "ship", SHIP_FACTS), { afterWork: "none" });
  assert.deepEqual(resolveAfterWork("wf-light", "ship", SHIP_FACTS), { afterWork: "wf-light" });
  assert.deepEqual(resolveAfterWork("Deep Review", "ship", SHIP_FACTS), {
    refusal: "\"Deep Review\" is not an After work choice for Ship a change. The choices are: No Mistakes Review, Light Review, None. Nothing was created.",
  });
  assert.deepEqual(resolveAfterWork("x", "scout", { afterWork: [], repos: [] }), { refusal: "\"x\" is not an After work choice for Scout it out, which has none to choose. Nothing was created." });
});

test("the first call's summary names the kind, the repo, the default After work and its alternatives, and the code", () => {
  assert.equal(confirmationText(SHIP, SHIP_FACTS, "mission-control", "mc-1"), [
    "Not created yet. Tell the person this and ask them to go ahead or change it, then wait for their reply:",
    "Kind: Ship a change (ship)",
    "Repo: mission-control",
    "After work: No Mistakes Review (the default for ship); other choices: Light Review, None",
    "When: start now",
    "Title: Hello banner",
    "When they approve, call start_dispatch with only confirm: \"mc-1\".",
  ].join("\n"));
});

test("the summary says when After work is a change from the default, and when nothing is chosen", () => {
  const changed = confirmationText({ ...SHIP, afterWork: "none", when: "backlog" }, SHIP_FACTS, "mission-control", "mc-2");
  assert.match(changed, /^After work: None; other choices: No Mistakes Review, Light Review$/m);
  assert.match(changed, /^When: save to the backlog$/m);
  const scout = confirmationText({ ...SHIP, kind: "scout", title: undefined }, { afterWork: [], repos: [] }, "web", "mc-3");
  assert.match(scout, /^After work: none for this kind$/m);
  assert.doesNotMatch(scout, /Title:/);
});

test("outside a repository the summary asks which one, listing the daemon's", () => {
  const outside = confirmationText(SHIP, { ...SHIP_FACTS, repos: [{ value: "/w/web", label: "web" }, { value: "/w/api", label: "api" }] }, null, "mc-4");
  assert.match(outside, /^Repo: none chosen; ask which one \(web, api\)$/m);
  assert.match(confirmationText({ ...SHIP, repo: "/w/api" }, { ...SHIP_FACTS, repos: [{ value: "/w/api", label: "api" }] }, null, "mc-5"), /^Repo: api$/m);
});

test("a confirm files only the latest proposal, and only after the person replied to it", () => {
  const pending = { code: "mc-3", task: SHIP, replied: false };
  assert.equal(confirmRefusal(null, "mc-3"), CONFIRM_UNKNOWN, "nothing proposed");
  assert.equal(confirmRefusal({ ...pending, replied: true }, "mc-2"), CONFIRM_UNKNOWN, "a replaced proposal");
  assert.equal(confirmRefusal(pending, "mc-3"), CONFIRM_TOO_SOON, "Claude cannot approve its own proposal in the same turn");
  assert.equal(confirmRefusal({ ...pending, replied: true }, "mc-3"), null);
});

test("only the person's own message counts as a reply", () => {
  assert.equal(isPersonReply({ origin: { kind: "composer" } }), true);
  assert.equal(isPersonReply({ origin: { kind: "bridge" } }), true, "Remote Control is the person too");
  assert.equal(isPersonReply({ origin: { kind: "composer" }, command: { name: "clear" } }), false, "a slash command is not a reply");
  assert.equal(isPersonReply({ origin: { kind: "composer" }, isMeta: true }), false);
  for (const kind of ["sdk", "notification", "peer", "plugin", "unclassified"]) assert.equal(isPersonReply({ origin: { kind } }), false, kind);
  assert.equal(isPersonReply({}), false);
});

const PICK_FACTS: ChipFacts = {
  afterWork: [{ value: "wf-bug", label: "Bug Fix Review" }, { value: "none", label: "None" }],
  repos: [],
  agents: [{ value: "claude", label: "Claude Code", defaultModel: "Opus 5.5" }, { value: "codex", label: "Codex", defaultModel: "GPT-6.2 Sol" }],
};

test("an agent and model Claude names are checked against the chip's own catalog, in the first call", () => {
  assert.deepEqual(resolveLaunchPick(undefined, undefined, PICK_FACTS), { agent: null, model: null }, "naming neither keeps today's behaviour");
  assert.deepEqual(resolveLaunchPick("codex", "GPT-6.2 Sol", PICK_FACTS), { agent: "codex", model: "gpt-6.2-sol" }, "by label, case aside");
  assert.deepEqual(resolveLaunchPick("Claude Code", undefined, PICK_FACTS), { agent: "claude", model: null });
  assert.deepEqual(resolveLaunchPick(undefined, "sonnet 5.5", PICK_FACTS), { agent: "claude", model: "claude-sonnet-5-5" }, "a model alone is checked against the kind's own agent, which is filed with it");
  assert.deepEqual(resolveLaunchPick("claude", "default", PICK_FACTS), { agent: "claude", model: null });
});

test("an agent that cannot run, or a model of another agent, is refused with the valid choices", () => {
  const unknownAgent = resolveLaunchPick("pi", undefined, PICK_FACTS);
  assert.ok("refusal" in unknownAgent && unknownAgent.refusal.includes("Claude Code, Codex") && unknownAgent.refusal.endsWith("Nothing was created."));
  const onlyClaude = { ...PICK_FACTS, agents: [PICK_FACTS.agents![0]!] };
  const codex = resolveLaunchPick("codex", undefined, onlyClaude);
  assert.ok("refusal" in codex && codex.refusal.includes("Claude Code") && !codex.refusal.includes("Codex,"), "an agent that cannot run now is not listed");
  const wrongModel = resolveLaunchPick("codex", "Opus 5.5", PICK_FACTS);
  assert.ok("refusal" in wrongModel && wrongModel.refusal.includes("is not a Codex model") && wrongModel.refusal.includes("GPT-6.2 Sol"), JSON.stringify(wrongModel));
  const invented = resolveLaunchPick(undefined, "nonsense", PICK_FACTS);
  assert.ok("refusal" in invented && invented.refusal.includes("Default"));
  const noAgents = resolveLaunchPick("codex", undefined, { afterWork: [], repos: [] });
  assert.ok("refusal" in noAgents, "with no list to check against, nothing is proposed");
});

test("the proposal names the agent and model when Claude named them, and says nothing new when it did not", () => {
  const base = { kind: "bugfix" as const, repo: null, afterWork: null, when: "now" as const };
  const named = confirmationText({ ...base, agent: "codex", model: "gpt-6.2-sol" }, PICK_FACTS, "mission-control", "mc-1");
  assert.match(named, /Agent: Codex/);
  assert.match(named, /Model: GPT-6\.2 Sol/);
  const modelOnly = confirmationText({ ...base, model: "claude-sonnet-5-5" }, PICK_FACTS, "mission-control", "mc-1");
  assert.match(modelOnly, /Agent: Claude Code \(the default\)/);
  assert.match(modelOnly, /Model: Sonnet 5\.5/);
  const plain = confirmationText(base, PICK_FACTS, "mission-control", "mc-1");
  assert.equal(/Agent:|Model:/.test(plain), false);
});

test("a model alone is filed with the agent it was checked against, even when the kind's own agent cannot run", () => {
  // The kind is configured for Codex, only Claude Code can run: the model is checked against, and filed on, Claude Code.
  const facts = { ...PICK_FACTS, kindAgent: "codex" as const, agents: [PICK_FACTS.agents![0]!] };
  assert.deepEqual(resolveLaunchPick(undefined, "Opus 5.5", facts), { agent: "claude", model: "claude-opus-5-5" });
  // The kind's own agent, when it can run, is the one a model alone is checked against, wherever it is listed.
  const codexKind = { ...PICK_FACTS, kindAgent: "codex" as const };
  assert.deepEqual(resolveLaunchPick(undefined, "GPT-6.2 Sol", codexKind), { agent: "codex", model: "gpt-6.2-sol" });
  const wrong = resolveLaunchPick(undefined, "Opus 5.5", codexKind);
  assert.ok("refusal" in wrong, "a Claude model is not a Codex model");
});

test("a model alone on a kind that runs on Pi is checked against Pi and filed with no agent named", () => {
  const piKind = { ...PICK_FACTS, kindAgent: "pi" as const };
  assert.deepEqual(resolveLaunchPick(undefined, "Default", piKind), { agent: null, model: null }, "Default keeps the kind on Pi, not Claude Code");
  const opus = resolveLaunchPick(undefined, "Opus 5.5", piKind);
  assert.ok("refusal" in opus && opus.refusal.includes("is not a Pi model"), JSON.stringify(opus));
  assert.deepEqual(resolveLaunchPick("codex", "GPT-6.2 Sol", piKind), { agent: "codex", model: "gpt-6.2-sol" }, "naming an agent still switches off Pi");
});

test("a model alone on a Pi kind is checked against Pi even when no Claude Code or Codex agent can run", () => {
  const noneOffered = { afterWork: [], repos: [], kindAgent: "pi" as const, agents: [] };
  assert.deepEqual(resolveLaunchPick(undefined, "Default", noneOffered), { agent: null, model: null });
  const named = resolveLaunchPick("codex", "Default", noneOffered);
  assert.ok("refusal" in named, "naming an agent still needs the offered list");
});
