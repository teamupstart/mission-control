import assert from "node:assert/strict";
import test from "node:test";
import type { HomeDispatchLauncherChoicesResponse, HomeDispatchLauncherReposResponse } from "../src/shared/home-dispatch.ts";
import { RunRequestSchema } from "../src/shared/home-dispatch-run.ts";
import { launcherMenuRows } from "../src/shared/launcher-menu.ts";
import { CHECKING_TRUST_LINE, LAUNCHER_BACKLOG_KEY, LIVE_ASK, PROMPT_EMPTY_LINE, failedNotice, runningNotice, savingLine, startingLine, trustedLine } from "../src/shared/launcher-wording.ts";
import { HIDDEN, decideKey, step, type LauncherEvent, type LauncherState } from "../src/modv2/hooks/launcher-model.ts";
import {
  advance,
  afterWorkSelected,
  concernedStep,
  effortSelected,
  modelEntries,
  modelSelected,
  needsLiveAsk,
  openFlow,
  repoEntries,
  repoSelected,
  runRequest,
  visibleSteps,
  type StepEvent,
  type StepFlow,
} from "../src/modv2/hooks/launcher-steps.ts";

const ROWS = launcherMenuRows();

const CHOICES: HomeDispatchLauncherChoicesResponse = {
  kind: "ship",
  kindLabel: "Ship",
  afterWorkApplies: true,
  afterWork: [
    { value: "wf-ship", label: "Ship Review", default: true, needsLive: false },
    { value: "wf-light", label: "Light Review", default: false, needsLive: false },
    { value: null, label: "None", default: false, needsLive: false },
  ],
  agents: [
    {
      value: "claude", label: "Claude Code", defaultModel: "opus-5-5", defaultEfforts: [], defaultEffort: null,
      models: [
        { id: "opus-5-5", label: "Opus 5.5", efforts: ["low", "medium", "high"], defaultEffort: "medium" },
        { id: "sonnet-5-5", label: "Sonnet 5.5", efforts: ["low", "high"], defaultEffort: "high" },
      ],
    },
    {
      value: "codex", label: "Codex", defaultModel: null, defaultEfforts: ["medium"], defaultEffort: "medium",
      models: [{ id: "gpt-6-2", label: "GPT-6.2", efforts: ["medium", "xhigh"], defaultEffort: "xhigh" }],
    },
  ],
  liveEnabled: true,
};
const repo = (name: string, over: Partial<HomeDispatchLauncherReposResponse["nearby"][number]> = {}) => ({ name, path: `/work/${name}`, trusted: true, refusal: null, ...over });
const INSIDE: HomeDispatchLauncherReposResponse = { current: repo("web"), nearby: [repo("api"), repo("docs")], truncated: false };
const OUTSIDE: HomeDispatchLauncherReposResponse = { current: null, nearby: [repo("api"), repo("docs")], truncated: false };

/** A flow with the daemon's answers loaded, opened on its first step. */
const loaded = (choices = CHOICES, repos = INSIDE, kind: StepFlow["kind"] = "ship"): StepFlow => {
  const result = advance(openFlow(kind), { type: "loaded", choices, repos });
  return result.flow;
};

const press = (flow: StepFlow, ...events: StepEvent[]): StepFlow => events.reduce((current, event) => advance(current, event).flow, flow);
const accept: StepEvent = { type: "accept" };

test("every step opens on its default: After work's default, the first agent's default model and effort, the current repo", () => {
  const flow = loaded();
  assert.equal(flow.at, "afterWork");
  assert.deepEqual(visibleSteps(flow), ["afterWork", "model", "repo", "prompt"]);
  assert.equal(afterWorkSelected(flow)?.value, "wf-ship");
  assert.equal(modelSelected(flow)?.id, "opus-5-5");
  assert.equal(effortSelected(flow), "medium");
  assert.equal(repoSelected(flow)?.path, "/work/web", "the current repo is preselected");
});

test("Enter accepts each step in order and lands on the Prompt", () => {
  let flow = loaded();
  const seen: string[] = [flow.at];
  for (let i = 0; i < 3; i += 1) {
    flow = press(flow, accept);
    seen.push(flow.at);
  }
  assert.deepEqual(seen, ["afterWork", "model", "repo", "prompt"]);
  assert.equal(press(flow, accept).at, "prompt", "Enter on the Prompt step is the filing key, never another step");
});

test("up and down change the choice on the step, wrapping, and the choice is kept when going on and back", () => {
  let flow = press(loaded(), { type: "move", delta: 1 });
  assert.equal(afterWorkSelected(flow)?.value, "wf-light");
  flow = press(flow, { type: "move", delta: -1 }, { type: "move", delta: -1 });
  assert.equal(afterWorkSelected(flow)?.value, null, "wraps from the first to None");
  flow = press(flow, accept, { type: "back" });
  assert.equal(flow.at, "afterWork");
  assert.equal(afterWorkSelected(flow)?.label, "None", "Esc back keeps what was chosen");
});

test("Tab jumps to the Prompt, taking the step shown and the defaults of the steps after it", () => {
  const first = press(loaded(), { type: "move", delta: 1 }, { type: "jump" });
  assert.equal(first.at, "prompt");
  assert.equal(afterWorkSelected(first)?.value, "wf-light", "the step Tab was pressed on keeps its highlighted choice");
  assert.equal(modelSelected(first)?.id, "opus-5-5");
  assert.equal(repoSelected(first)?.path, "/work/web");
  const request = runRequest(first, "do it", "now", "s1");
  assert.equal(request?.workflowId, "wf-light");
  assert.equal(request?.repo, "/work/web");
  // From the Model step, the choices made before it stay and the Repo step is at its default.
  const later = press(loaded(), accept, { type: "move", delta: 1 }, { type: "jump" });
  assert.equal(later.at, "prompt");
  assert.equal(modelSelected(later)?.id, "sonnet-5-5");
});

test("Esc goes back one step at a time through every step, keeping the choices, then leaves for Task type", () => {
  let flow = press(loaded(), { type: "move", delta: 1 }, accept, { type: "move", delta: 1 }, accept, { type: "move", delta: 1 }, accept);
  assert.equal(flow.at, "prompt");
  const trail: string[] = [];
  for (let i = 0; i < 3; i += 1) {
    flow = advance(flow, { type: "back" }).flow;
    trail.push(flow.at);
  }
  assert.deepEqual(trail, ["repo", "model", "afterWork"]);
  assert.equal(afterWorkSelected(flow)?.value, "wf-light");
  assert.equal(modelSelected(flow)?.id, "sonnet-5-5");
  assert.equal(repoSelected(flow)?.path, "/work/api");
  const left = advance(flow, { type: "back" });
  assert.equal(left.exit, "menu", "Esc on the first step goes back to Task type");
});

test("Esc to Task type keeps the choices for the same kind, and Esc on Task type is plain chat", () => {
  const rows = ROWS;
  const ship = rows.findIndex((row) => row.id === "kind" && row.kind === "ship");
  const open: LauncherState = { phase: "steps", flow: { ...loaded(), from: ship } };
  const chosen = step(open, { type: "flow", event: { type: "move", delta: 1 } }).state;
  const back = step(chosen, { type: "flow", event: { type: "back" }, draft: "half a thought" });
  assert.equal(back.state.phase, "menu");
  assert.equal(back.state.phase === "menu" && back.state.highlight, ship, "the menu is on the row that was picked");
  assert.equal(back.state.phase === "menu" && back.state.draft, "half a thought", "the typed prompt text stays and the menu knows it is there");
  assert.deepEqual(back.effects, [], "nothing clears the box");
  const again = step(back.state, { type: "pick", row: rows[ship]!, index: ship }).state;
  assert.equal(again.phase === "steps" && afterWorkSelected(again.flow)?.value, "wf-light", "the same kind comes back as it was left");
  assert.equal(again.phase === "steps" && again.flow.at, "afterWork");
  const other = step(back.state, { type: "pick", row: rows[ship + 1]!, index: ship + 1 }).state;
  assert.equal(other.phase === "steps" && other.flow.kind, rows[ship + 1] && "kind" in rows[ship + 1]! ? (rows[ship + 1] as { kind: string }).kind : "", "another kind starts again");
  assert.equal(other.phase === "steps" && other.flow.facts, null);
  assert.deepEqual(step(back.state, { type: "cancel" }).state, HIDDEN, "Esc on Task type returns to plain chat");
});

test("a step with one choice is skipped", () => {
  const oneAfterWork = { ...CHOICES, afterWork: [CHOICES.afterWork[0]!] };
  assert.deepEqual(visibleSteps(loaded(oneAfterWork)), ["model", "repo", "prompt"]);
  assert.equal(loaded(oneAfterWork).at, "model", "the first step shown is the first with a choice");
  const noDiff = { ...CHOICES, afterWorkApplies: false, afterWork: [] };
  assert.deepEqual(visibleSteps(loaded(noDiff, INSIDE, "scout")), ["model", "repo", "prompt"], "a kind with no After work shows none");
  const oneModel = { ...CHOICES, agents: [{ ...CHOICES.agents[0]!, models: [CHOICES.agents[0]!.models[0]!] }] };
  assert.deepEqual(visibleSteps(loaded(oneModel)), ["afterWork", "model", "repo", "prompt"], "one model with several efforts still has Effort to choose");
  const fixed = { ...CHOICES, agents: [{ ...CHOICES.agents[0]!, models: [{ ...CHOICES.agents[0]!.models[0]!, efforts: ["high"] }] }] };
  assert.deepEqual(visibleSteps(loaded(fixed)), ["afterWork", "repo", "prompt"], "one model and one effort is no choice");
  const onlyCurrent = { current: repo("web"), nearby: [], truncated: false };
  assert.deepEqual(visibleSteps(loaded(CHOICES, onlyCurrent)), ["afterWork", "model", "prompt"], "one repository is no choice");
  const onlyRefused = { current: repo("web", { refusal: "That folder is too broad to trust." }), nearby: [], truncated: false };
  assert.deepEqual(visibleSteps(loaded(CHOICES, onlyRefused)), ["afterWork", "model", "repo", "prompt"], "a sole repository that is refused stays visible with its reason");
  // Esc skips them too: from the Prompt it goes back to the last step shown.
  const skipping = loaded(oneAfterWork, onlyCurrent);
  assert.equal(skipping.at, "model");
  assert.equal(press(skipping, accept).at, "prompt");
  assert.equal(advance(press(skipping, accept), { type: "back" }).flow.at, "model");
});

test("models are grouped by agent when more than one can run, and a Codex model chooses Codex", () => {
  const flow = press(loaded(), accept);
  assert.equal(flow.at, "model");
  assert.deepEqual(modelEntries(flow.facts).map((entry) => `${entry.agentLabel}:${entry.label}`), [
    "Claude Code:Opus 5.5", "Claude Code:Sonnet 5.5", "Codex:Default", "Codex:GPT-6.2",
  ]);
  const codex = press(flow, { type: "move", delta: 1 }, { type: "move", delta: 1 }, { type: "move", delta: 1 });
  assert.deepEqual(modelSelected(codex)?.agent, "codex");
  assert.equal(runRequest(press(codex, { type: "jump" }), "go", "now", "s1")?.agent, "codex");
  const single = loaded({ ...CHOICES, agents: [CHOICES.agents[0]!] });
  assert.equal(modelEntries(single.facts).every((entry) => entry.agent === "claude"), true);
});

test("changing the Model resets Effort to that model's default, and left and right move within its levels", () => {
  let flow = press(loaded(), accept);
  assert.equal(effortSelected(flow), "medium");
  flow = press(flow, { type: "effort", delta: 1 });
  assert.equal(effortSelected(flow), "high");
  flow = press(flow, { type: "effort", delta: 1 });
  assert.equal(effortSelected(flow), "low", "wraps");
  flow = press(flow, { type: "move", delta: 1 });
  assert.equal(modelSelected(flow)?.id, "sonnet-5-5");
  assert.equal(effortSelected(flow), "high", "Sonnet's own default, not the level chosen on Opus");
  flow = press(flow, { type: "effort", delta: 1 }, { type: "move", delta: -1 });
  assert.equal(effortSelected(flow), "medium", "moving back to Opus resets again");
  const codexDefault = press(flow, { type: "move", delta: 1 }, { type: "move", delta: 1 });
  assert.equal(modelSelected(codexDefault)?.id, null, "the agent's own default model");
  assert.equal(effortSelected(codexDefault), "medium");
  assert.equal(effortSelected(press(codexDefault, { type: "effort", delta: 1 })), "medium", "one level: nothing to move");
});

test("the Repo step lists the current repo first and preselected, then its siblings, when started inside a repository", () => {
  const flow = press(loaded(), accept, accept);
  assert.equal(flow.at, "repo");
  assert.deepEqual(repoEntries(flow.facts).map((entry) => [entry.name, entry.current]), [["web", true], ["api", false], ["docs", false]]);
  assert.equal(repoSelected(flow)?.name, "web");
});

test("started in a folder that is not a repository, the repos inside it are listed with the first preselected", () => {
  const flow = press(loaded(CHOICES, OUTSIDE), accept, accept);
  assert.equal(flow.at, "repo");
  assert.deepEqual(repoEntries(flow.facts).map((entry) => [entry.name, entry.current]), [["api", false], ["docs", false]]);
  assert.equal(repoSelected(flow)?.name, "api");
  assert.equal(runRequest(press(flow, accept), "x", "now", "s1")?.repo, "/work/api");
});

test("typing on the Repo step filters the list, Enter takes what is on top, and a typo can be erased", () => {
  const start = press(loaded(), accept, accept);
  const typed = press(start, { type: "type", text: "d" }, { type: "type", text: "o" });
  assert.deepEqual(repoEntries(typed.facts, typed.filter).map((entry) => entry.name), ["docs"]);
  assert.equal(repoSelected(typed)?.name, "docs");
  assert.equal(press(typed, accept).at, "prompt");
  assert.equal(repoSelected(press(typed, accept))?.name, "docs", "the filtered choice is the one filed");
  const erased = press(typed, { type: "backspace" }, { type: "backspace" });
  assert.equal(repoEntries(erased.facts, erased.filter).length, 3);
  const none = press(start, { type: "type", text: "z" });
  assert.equal(repoSelected(none), null);
  const stuck = press(none, accept);
  assert.equal(stuck.at, "repo", "nothing matches: Enter stays and says so");
  assert.match(stuck.error ?? "", /No repository matches/);
  assert.equal(repoEntries(start.facts, "API").length, 1, "filtering ignores case");
  // Down moves within the filtered rows only.
  const crowded = press(loaded(CHOICES, { ...INSIDE, nearby: [repo("api"), repo("docs"), repo("apps")] }), accept, accept, { type: "type", text: "a" }, { type: "type", text: "p" }, { type: "move", delta: 1 });
  assert.deepEqual(repoEntries(crowded.facts, crowded.filter).map((entry) => entry.name), ["api", "apps"]);
  assert.equal(repoSelected(crowded)?.name, "apps");
  assert.equal(repoEntries(start.facts, "work").length, 0, "the folder the repos share is not what is filtered");
});

test("a repository the trusted-folders guard refuses stays on Repo with its reason, and Tab cannot slip past it", () => {
  const guarded = { current: repo("home", { refusal: "That folder is too broad to trust." }), nearby: [repo("api")], truncated: false };
  const flow = loaded(CHOICES, guarded);
  const tried = press(flow, accept, accept, accept);
  assert.equal(tried.at, "repo");
  assert.equal(tried.error, "That folder is too broad to trust.");
  const tabbed = press(flow, { type: "jump" });
  assert.equal(tabbed.at, "repo", "Tab returns to Repo when the default repository cannot be used");
  assert.equal(tabbed.error, "That folder is too broad to trust.");
  const fine = press(tried, { type: "move", delta: 1 }, accept);
  assert.equal(fine.at, "prompt");
  assert.equal(fine.error, undefined);
});

test("with no repository to list, the steps stop at Repo and say so", () => {
  const empty = loaded(CHOICES, { current: null, nearby: [], truncated: false });
  assert.deepEqual(visibleSteps(empty), ["afterWork", "model", "repo", "prompt"]);
  const tabbed = press(empty, { type: "jump" });
  assert.equal(tabbed.at, "repo");
  assert.match(tabbed.error ?? "", /No git repository/);
  assert.equal(runRequest(empty, "x", "now", "s1"), null);
});

test("the daemon's answers move a loading flow to its first step, and a failed load says so", () => {
  const loading = openFlow("ship");
  assert.equal(loading.at, "loading");
  assert.deepEqual(visibleSteps(loading), []);
  assert.equal(advance(loading, { type: "back" }).exit, "menu", "Esc leaves while it loads");
  assert.equal(press(loading, accept).at, "loading");
  const failed = press(loading, { type: "loadFailed", line: "Mission Control could not list the choices." });
  assert.equal(failed.failed, "Mission Control could not list the choices.");
  assert.equal(openFlow("ship", { kept: failed }).failed, undefined, "picking the kind again asks again");
});

test("a filed request carries exactly the choices shown", () => {
  let flow = loaded();
  flow = press(flow, { type: "move", delta: 1 }, accept, { type: "move", delta: 1 }, { type: "move", delta: 1 }, { type: "move", delta: 1 }, { type: "effort", delta: 1 }, accept, { type: "move", delta: 1 }, accept);
  assert.equal(flow.at, "prompt");
  const now = runRequest(flow, "add a flag", "now", "s1");
  assert.deepEqual(now, {
    prompt: "add a flag", repo: "/work/api", kind: "ship", workflowId: "wf-light", agent: "codex", model: "gpt-6-2", effort: "medium", sessionId: "s1",
  }, "After work, the Codex model, its effort and the repo, as the steps showed them");
  assert.deepEqual(runRequest(flow, "add a flag", "backlog", "s1"), { ...now!, shelve: true }, "the backlog key saves it instead");
  assert.equal(RunRequestSchema.safeParse(now).success, true, "the daemon's own schema accepts it");
  const defaults = runRequest(press(loaded(), { type: "jump" }), "x", "now", "s1");
  assert.deepEqual(defaults, { prompt: "x", repo: "/work/web", kind: "ship", workflowId: "wf-ship", agent: "claude", model: "opus-5-5", effort: "medium", sessionId: "s1" });
  const none = runRequest(press(loaded(), { type: "move", delta: -1 }, { type: "jump" }), "x", "now", "s1");
  assert.equal(none?.workflowId, null, "None is sent as no After work");
  const noDiff = runRequest(loaded({ ...CHOICES, afterWorkApplies: false, afterWork: [] }, INSIDE, "scout"), "x", "now", "s1");
  assert.equal("workflowId" in noDiff!, false, "a kind with no After work names none");
  const harnessDefault = runRequest(press(loaded(), accept, { type: "move", delta: 1 }, { type: "move", delta: 1 }, { type: "jump" }), "x", "now", "s1");
  assert.equal("model" in harnessDefault!, false, "the harness's own default is not sent as a model");
  assert.equal(harnessDefault?.agent, "codex");
});

test("a refusal is read for the step it concerns", () => {
  assert.equal(concernedStep({ message: "the repository is not trusted for workflows", fix: "Settings > Workflows" }), "repo");
  assert.equal(concernedStep({ message: "no published workflow has the id wf-x" }), "afterWork");
  assert.equal(concernedStep({ message: "After work does not apply to Scout tasks: they produce no diff to review" }), "afterWork");
  assert.equal(concernedStep({ message: "\"x\" is not a Codex model. The choices are: GPT-6.2" }), "model");
  assert.equal(concernedStep({ message: "\"max\" is not an effort Claude Code offers. The choices are: low, high" }), "model");
  assert.equal(concernedStep({ message: "/work/web is outside your trusted folders" }), "repo");
  assert.equal(concernedStep({ message: "Mission Control is busy" }), "prompt");
});

// ---- the launcher state: the keys, the filing, and a refusal

const STEPS = (flow: StepFlow): LauncherState => ({ phase: "steps", flow });
const key = (state: LauncherState, k: string, extra: Record<string, unknown> = {}) => decideKey(state, { key: k, ...extra }, ROWS);
const run = (state: LauncherState, ...events: LauncherEvent[]) => {
  const effects = [];
  for (const event of events) {
    const next = step(state, event);
    state = next.state;
    effects.push(...next.effects);
  }
  return { state, effects };
};

test("on a list step: arrows move, Enter accepts, Tab jumps to the Prompt, Esc goes back, and the keys are taken", () => {
  const state = STEPS(loaded());
  assert.deepEqual(key(state, "down"), { event: { type: "flow", event: { type: "move", delta: 1 } }, take: true });
  assert.deepEqual(key(state, "up"), { event: { type: "flow", event: { type: "move", delta: -1 } }, take: true });
  assert.deepEqual(key(state, "return", { action: "chat:submit" }), { event: { type: "flow", event: { type: "accept" } }, take: true });
  assert.deepEqual(key(state, "tab"), { event: { type: "flow", event: { type: "jump" } }, take: true });
  assert.deepEqual(key(state, "escape"), { event: { type: "flow", event: { type: "back" } }, take: true });
  assert.equal(key(state, "return", { shift: true }), null, "Shift+Enter stays the prompt's newline");
  assert.deepEqual(key(state, "x"), { event: null, take: true }, "a character is not typed into the prompt from a list step");
  const model = STEPS(press(loaded(), accept));
  assert.deepEqual(key(model, "right"), { event: { type: "flow", event: { type: "effort", delta: 1 } }, take: true });
  assert.deepEqual(key(model, "left"), { event: { type: "flow", event: { type: "effort", delta: -1 } }, take: true });
  assert.equal(key(state, "left"), null, "left and right belong to the Model step");
});

test("on Repo, characters filter and Backspace erases; space is a character", () => {
  const repoStep = STEPS(press(loaded(), accept, accept));
  assert.deepEqual(key(repoStep, "a"), { event: { type: "flow", event: { type: "type", text: "a" } }, take: true });
  assert.deepEqual(key(repoStep, "space"), { event: { type: "flow", event: { type: "type", text: " " } }, take: true });
  assert.deepEqual(key(repoStep, "backspace"), { event: { type: "flow", event: { type: "backspace" } }, take: true });
});

test("on the Prompt step: Enter starts now with the box's text, the backlog key saves it, and every other key is the prompt's", () => {
  const prompt = STEPS(press(loaded(), { type: "jump" }));
  assert.deepEqual(key(prompt, "return", { action: "chat:submit" }), { event: { type: "submitSteps", when: "now", words: "" }, take: true, withPromptText: true });
  assert.deepEqual(key(prompt, LAUNCHER_BACKLOG_KEY.key, { ctrl: true }), { event: { type: "submitSteps", when: "backlog", words: "" }, take: true, withPromptText: true });
  assert.equal(key(prompt, LAUNCHER_BACKLOG_KEY.key), null, "the letter alone is just typing");
  assert.equal(key(prompt, "a"), null);
  assert.equal(key(prompt, "tab"), null, "Tab is not taken on the Prompt");
  assert.equal(key(prompt, "return", { shift: true }), null);
  assert.deepEqual(key(prompt, "escape"), { event: { type: "flow", event: { type: "back" } }, take: true });
  assert.equal(key(STEPS(loaded()), LAUNCHER_BACKLOG_KEY.key, { ctrl: true }), null, "the backlog key does nothing before the Prompt");
});

/** The key chords Claude Code binds by default, which the backlog key must not be (Chat context and the prompt's own editing). */
const CLAUDE_CODE_DEFAULT_CHORDS = [
  "ctrl+a", "ctrl+b", "ctrl+c", "ctrl+d", "ctrl+e", "ctrl+f", "ctrl+g", "ctrl+h", "ctrl+j", "ctrl+k", "ctrl+l", "ctrl+m",
  "ctrl+n", "ctrl+o", "ctrl+p", "ctrl+r", "ctrl+s", "ctrl+t", "ctrl+u", "ctrl+v", "ctrl+w", "ctrl+y", "ctrl+z", "ctrl+_",
  "ctrl+x ctrl+e", "ctrl+x ctrl+k", "shift+tab", "alt+p", "alt+t", "alt+o",
];

test("the backlog key collides with no Claude Code default binding and the hint names it", () => {
  const chord = `ctrl+${LAUNCHER_BACKLOG_KEY.key}`;
  assert.equal(LAUNCHER_BACKLOG_KEY.label, chord);
  assert.equal(CLAUDE_CODE_DEFAULT_CHORDS.includes(chord), false);
  assert.equal(chord.startsWith("ctrl+x"), false, "and it is not the mod's own chord prefix");
  const hint = step(STEPS(press(loaded(), { type: "jump" })), { type: "ended" });
  assert.deepEqual(hint.state, HIDDEN);
});

test("Enter files with exactly the choices shown, empties the prompt, and shows one progress line", () => {
  const prompt = STEPS(press(loaded(), { type: "move", delta: 1 }, { type: "jump" }));
  const empty = run(prompt, { type: "submitSteps", when: "now", words: "   " });
  assert.equal(empty.state.phase === "steps" && empty.state.flow.error, PROMPT_EMPTY_LINE);
  assert.deepEqual(empty.effects, []);
  const filed = run(prompt, { type: "submitSteps", when: "now", words: " add a flag " });
  assert.equal(filed.state.phase, "running");
  // The first line is the trust check; the wiring replaces it with Starting once the repository is cleared.
  assert.equal(filed.state.phase === "running" && filed.state.progress, CHECKING_TRUST_LINE);
  assert.equal(filed.effects[0]?.type, "clearPrompt");
  const effect = filed.effects[1]!;
  assert.equal(effect.type, "run");
  assert.equal(effect.type === "run" && effect.words, "add a flag");
  assert.equal(effect.type === "run" && effect.when, "now");
  assert.equal(effect.type === "run" && runRequest(effect.flow, effect.words, effect.when, "s1")?.workflowId, "wf-light");
  const saved = run(prompt, { type: "submitSteps", when: "backlog", words: "later" });
  assert.equal(saved.state.phase === "running" && saved.state.progress, CHECKING_TRUST_LINE);
  assert.equal(saved.effects[1]?.type === "run" && saved.effects[1].when, "backlog");
});

test("the receipt leaves a line in the conversation and a toast, and the keys stay with the task until it is filed", () => {
  const running = run(STEPS(press(loaded(), { type: "jump" })), { type: "submitSteps", when: "now", words: "go" }).state;
  assert.deepEqual(key(running, "return"), { event: null, take: true });
  assert.deepEqual(key(running, "tab"), { event: null, take: true });
  const done = run(running, { type: "filed", line: "Started: Add a flag" });
  assert.deepEqual(done, { state: HIDDEN, effects: [
    { type: "clearPrompt", text: "go" },
    { type: "log", text: "Started: Add a flag" },
    { type: "toast", text: "Started: Add a flag" },
  ] });
  assert.equal(run(running, { type: "progress", line: "next" }).state.phase === "running" && (run(running, { type: "progress", line: "next" }).state as { progress: string }).progress, "next");
});

test("a refusal shows the daemon's sentence on the step it concerns, with the prompt text intact", () => {
  const running = run(STEPS(press(loaded(), { type: "jump" })), { type: "submitSteps", when: "now", words: "add a flag" }).state;
  const toRepo = run(running, { type: "refused", line: "/work/web is outside your trusted folders", step: "repo" });
  assert.equal(toRepo.state.phase === "steps" && toRepo.state.flow.at, "repo");
  assert.equal(toRepo.state.phase === "steps" && toRepo.state.flow.error, "/work/web is outside your trusted folders");
  assert.deepEqual(toRepo.effects, [{ type: "fillPrompt", text: "add a flag" }]);
  const choices = toRepo.state.phase === "steps" ? toRepo.state.flow : null;
  assert.equal(choices && afterWorkSelected(choices)?.value, "wf-ship", "the choices made are kept");
  const toModel = run(running, { type: "refused", line: "\"x\" is not a Codex model", step: "model" });
  assert.equal(toModel.state.phase === "steps" && toModel.state.flow.at, "model");
  const toPrompt = run(running, { type: "refused", line: "Mission Control is busy" });
  assert.equal(toPrompt.state.phase === "steps" && toPrompt.state.flow.at, "prompt");
  // A step that is not shown for this kind lands on the Prompt, where the sentence is still read.
  const skipped = loaded({ ...CHOICES, afterWork: [CHOICES.afterWork[0]!] });
  const onSkipped = run(STEPS(press(skipped, { type: "jump" })), { type: "submitSteps", when: "now", words: "x" }, { type: "refused", line: "no published workflow has the id wf-x", step: "afterWork" });
  assert.equal(onSkipped.state.phase === "steps" && onSkipped.state.flow.at, "prompt");
  assert.equal(onSkipped.state.phase === "steps" && onSkipped.state.flow.error, "no published workflow has the id wf-x");
});

test("Esc at a step never discards typed prompt text: it stays in the box, and the menu remembers it", () => {
  const repoStep = STEPS({ ...press(loaded(), accept, accept), from: 0 });
  const back = run(repoStep, { type: "flow", event: { type: "back" } });
  assert.deepEqual(back.effects, [], "no event of the flow empties or fills the prompt box");
  const first = run(STEPS({ ...loaded(), from: 0 }), { type: "flow", event: { type: "back" }, draft: "typed before" });
  assert.equal(first.state.phase === "menu" && first.state.draft, "typed before");
});

test("a launcher over a running or open task is not replaced, and the session ending closes it", () => {
  const steps = STEPS(loaded());
  assert.deepEqual(run(steps, { type: "summon", kind: "plan", words: "x" }), { state: steps, effects: [] });
  assert.deepEqual(run(steps, { type: "summon" }), { state: steps, effects: [] });
  assert.deepEqual(run(steps, { type: "ended" }), { state: HIDDEN, effects: [] });
  const running = run(STEPS(press(loaded(), { type: "jump" })), { type: "submitSteps", when: "now", words: "go" }).state;
  assert.deepEqual(run(running, { type: "ended" }).state, HIDDEN);
});

test("/mission-control-dispatch {kind} opens at After work with the kind chosen, and its words are the prompt", () => {
  const summoned = run(HIDDEN, { type: "summon", kind: "bugfix", words: "  the retry test flakes " });
  assert.equal(summoned.state.phase === "steps" && summoned.state.flow.kind, "bugfix");
  assert.deepEqual(summoned.effects, [{ type: "fillPrompt", text: "the retry test flakes" }]);
  const answered = run(summoned.state, { type: "flow", event: { type: "loaded", choices: { ...CHOICES, kind: "bugfix" }, repos: INSIDE } });
  assert.equal(answered.state.phase === "steps" && answered.state.flow.at, "afterWork");
  const escaped = run(answered.state, { type: "flow", event: { type: "back" } }).state;
  assert.equal(escaped.phase === "menu" && escaped.highlight, ROWS.findIndex((row) => row.id === "kind" && row.kind === "bugfix"), "Esc goes back to Task type on the kind's row");
});

/* ------------------------------------------------------------------ trust, Live delivery and the notices */

const LIVE_CHOICES: HomeDispatchLauncherChoicesResponse = {
  ...CHOICES,
  afterWork: [{ value: "wf-live", label: "Live Review", default: true, needsLive: true }, { value: null, label: "None", default: false, needsLive: false }],
  liveEnabled: false,
};
const submitted = (choices = CHOICES, repos = INSIDE, when: "now" | "backlog" = "now") =>
  run(STEPS(press(loaded(choices, repos), { type: "jump" })), { type: "submitSteps", when, words: "add a flag" }).state;

test("the progress lines come in order: checking, then optionally trusted, then starting (or saving), then the receipt", () => {
  const running = submitted();
  const seen: string[] = [running.phase === "running" ? running.progress : ""];
  let state: LauncherState = running;
  for (const line of [trustedLine("web"), startingLine("ship", "web")]) {
    state = run(state, { type: "progress", line }).state;
    seen.push(state.phase === "running" ? state.progress : "");
  }
  assert.deepEqual(seen, ["Checking trust…", "Trusted web for workflows", "Starting Ship a change in web…"]);
  assert.equal(savingLine("ship", "web"), "Saving Ship a change in web to the backlog…");
  assert.equal(run(state, { type: "filed", line: "Started: Add a flag" }).state.phase, "hidden");
});

test("a Live After work asks once, only when Live delivery is off for the machine, and no answer never turns it on", () => {
  // Live delivery's state is the daemon's now, passed in; the flow's snapshot of it is not consulted.
  assert.equal(needsLiveAsk(loaded(LIVE_CHOICES), false), true);
  assert.equal(needsLiveAsk(loaded({ ...LIVE_CHOICES, liveEnabled: true }), false), true, "a stale snapshot saying on does not skip the question");
  assert.equal(needsLiveAsk(loaded(LIVE_CHOICES), true), false, "Live is on now");
  assert.equal(needsLiveAsk(loaded({ ...CHOICES, liveEnabled: false }), false), false, "the chosen After work does not need Live");
  const asked = run(submitted(LIVE_CHOICES), { type: "askLive" });
  assert.deepEqual(asked.effects, []);
  assert.equal(asked.state.phase === "running" && asked.state.liveAsk?.highlight, 1, "it opens on going back");
  // Enter on the opening highlight, and Esc, both go back; neither runs anything.
  assert.deepEqual(key(asked.state, "return"), { event: { type: "liveAnswer", yes: false }, take: true });
  assert.deepEqual(key(asked.state, "escape"), { event: { type: "liveAnswer", yes: false }, take: true });
  const back = run(asked.state, { type: "liveAnswer", yes: false });
  assert.equal(back.state.phase === "steps" && back.state.flow.at, "afterWork");
  assert.equal(back.state.phase === "steps" && back.state.flow.error, undefined);
  assert.deepEqual(back.effects, [{ type: "fillPrompt", text: "add a flag" }], "the words come back; nothing runs");
  // Only a deliberate move to the yes, then Enter, turns it on and continues.
  const moved = run(asked.state, { type: "liveMove" }).state;
  assert.equal(moved.phase === "running" && moved.liveAsk?.highlight, 0);
  assert.deepEqual(key(moved, "return"), { event: { type: "liveAnswer", yes: true }, take: true });
  const yes = run(moved, { type: "liveAnswer", yes: true });
  assert.equal(yes.state.phase === "running" && yes.state.liveAsk, undefined);
  assert.equal(yes.state.phase === "running" && yes.state.progress, startingLine("ship", "web"));
  assert.equal(yes.effects.length, 1);
  assert.equal(yes.effects[0]?.type === "run" && yes.effects[0].resume, "live");
  assert.ok(LIVE_ASK.yes.length > 0 && LIVE_ASK.back.length > 0);
});

test("a repository the guard refuses stays a step of its own even when it is the only one, so its reason has somewhere to show", () => {
  const guarded = loaded(CHOICES, { current: repo("home", { path: "/Users/me", refusal: "/Users/me is too broad to trust" }), nearby: [], truncated: false });
  assert.ok(visibleSteps(guarded).includes("repo"));
  const lone = loaded(CHOICES, { current: repo("web"), nearby: [], truncated: false });
  assert.equal(visibleSteps(lone).includes("repo"), false);
});

test("the final notices name the task by its call sign or title, the kind and the repo, and never an id", () => {
  assert.equal(runningNotice("Nova", "ship", "web"), "Nova is running · Ship a change · web");
  assert.equal(failedNotice("Nova", "the worktree could not be created"), "Nova did not start: the worktree could not be created");
  for (const line of [runningNotice("Fix flaky retry test", "bugfix", "web"), failedNotice("Fix flaky retry test", "no session"), trustedLine("web"), CHECKING_TRUST_LINE]) {
    assert.doesNotMatch(line, /\bt-?\d+\b|[0-9a-f]{8}-[0-9a-f]{4}/u);
  }
});

test("a refusal about a lone repository still returns to Repo, and Esc from there goes to the step before it", () => {
  const lone = loaded(CHOICES, { current: repo("web"), nearby: [], truncated: false });
  assert.equal(visibleSteps(lone).includes("repo"), false);
  const running = run(STEPS(press(lone, { type: "jump" })), { type: "submitSteps", when: "now", words: "add a flag" }).state;
  const refused = run(running, { type: "refused", line: "/work/web is too broad to trust", step: "repo" });
  assert.equal(refused.state.phase === "steps" && refused.state.flow.at, "repo");
  assert.equal(refused.state.phase === "steps" && refused.state.flow.error, "/work/web is too broad to trust");
  assert.deepEqual(refused.effects, [{ type: "fillPrompt", text: "add a flag" }]);
  const back = refused.state.phase === "steps" ? advance(refused.state.flow, { type: "back" }).flow : null;
  assert.equal(back?.at, "model", "the step before Repo that is shown");
  const forward = refused.state.phase === "steps" ? advance(refused.state.flow, { type: "accept" }).flow : null;
  assert.equal(forward?.at, "prompt");
});

test("going back from the Live question lands on After work even when it has one choice", () => {
  const single = loaded({ ...LIVE_CHOICES, afterWork: [LIVE_CHOICES.afterWork[0]!] });
  assert.equal(visibleSteps(single).includes("afterWork"), false);
  const asked = run(run(STEPS(press(single, { type: "jump" })), { type: "submitSteps", when: "now", words: "go" }).state, { type: "askLive" }).state;
  const back = run(asked, { type: "liveAnswer", yes: false });
  assert.equal(back.state.phase === "steps" && back.state.flow.at, "afterWork");
  assert.deepEqual(back.effects, [{ type: "fillPrompt", text: "go" }]);
});

test("a failed Live enablement lands on After work even when it has one choice", () => {
  const single = loaded({ ...LIVE_CHOICES, afterWork: [LIVE_CHOICES.afterWork[0]!] });
  assert.equal(visibleSteps(single).includes("afterWork"), false);
  const running = run(STEPS(press(single, { type: "jump" })), { type: "submitSteps", when: "now", words: "go" }).state;
  const refused = run(running, { type: "refused", line: "Live delivery was not turned on.", step: "afterWork", pinned: true });
  assert.equal(refused.state.phase === "steps" && refused.state.flow.at, "afterWork");
  assert.equal(refused.state.phase === "steps" && refused.state.flow.error, "Live delivery was not turned on.");
  assert.deepEqual(refused.effects, [{ type: "fillPrompt", text: "go" }]);
});

test("under one-press shortcuts the Prompt takes no backlog key, so ctrl+q goes on to the Inbox binding", () => {
  const prompt = STEPS(press(loaded(), { type: "jump" }));
  for (const letter of ["q", "s", "l", "f", "g", "o"]) assert.equal(decideKey(prompt, { key: letter, ctrl: true }, [], null), null, letter);
  assert.ok(decideKey(prompt, { key: "return", action: "chat:submit" }, [], null), "Enter still starts the task");
});
