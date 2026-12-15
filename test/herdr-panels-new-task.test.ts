import assert from "node:assert/strict";
import test from "node:test";

import { panelMods } from "../src/server/herdr-panels/mods.ts";
import { PANEL_MODS } from "../src/server/herdr-panels/names.ts";
import { HarnessModelCatalogsSchema, HarnessesConfigSchema } from "../src/shared/protocol.ts";
import { failed, json, loadPanel, settle, type DaemonRequest, type Reply } from "./helpers/herdr-panels-harness.ts";

const newTask = panelMods().find((m) => m.name === PANEL_MODS.newTask)!;

// Every fixture is the daemon's own wire shape, so the dialog is tested against what it is really sent.
const choice = (id: string, label: string) => ({ id, label, hint: null, provider: null, contextWindow: null, reasoning: null, inputModes: [] });
const catalog = (...choices: Array<ReturnType<typeof choice>>) => ({ choices, source: "shipped", refreshedAt: null, problem: null });
const MODELS = HarnessModelCatalogsSchema.parse({
  claude: catalog(choice("claude-fable-5-1", "Fable 5.1"), choice("claude-opus-5-5", "Opus 5.5")),
  codex: catalog(choice("gpt-6-astra", "GPT-6 Astra"), choice("gpt-6-sol", "GPT-6 Sol")),
  pi: catalog(choice("pi-1", "Pi One")),
  gemini: catalog(choice("gemini-3", "Gemini 3")),
});
const HARNESSES = HarnessesConfigSchema.parse({ defaultModel: { claude: "claude-opus-5-5", codex: "gpt-6-sol" }, kindDefaults: { plan: { agent: "codex" } } });
const REPOS = ["/w/a", "/w/b"];
const WORKFLOWS = [
  { id: "builtin-workflow:no-mistakes-review", name: "No Mistakes Review", publishedVersion: 1, archivedAt: null },
  { id: "builtin-workflow:bug-fix-review", name: "Bug Fix Review", publishedVersion: 1, archivedAt: null },
  { id: "wf-fast", name: "Fast Review", publishedVersion: 2, archivedAt: null },
  { id: "wf-draft", name: "Draft", publishedVersion: null, archivedAt: null },
  { id: "wf-old", name: "Old", publishedVersion: 1, archivedAt: 5 },
];
const WORKFLOW_CONFIG = { kindWorkflowDefaults: { bugfix: "wf-fast" } };

const SOURCES: Record<string, unknown> = {
  "/api/repos": REPOS, "/api/harnesses/config": HARNESSES, "/api/harnesses/models": MODELS,
  "/api/workflows": WORKFLOWS, "/api/workflows/config": WORKFLOW_CONFIG,
};

interface Setup {
  cwd?: string;
  /** A route's own answer, in place of the fixture's. */
  answer?: (request: DaemonRequest) => Reply | undefined;
  file?: (body: Record<string, unknown>) => Reply;
}

async function open(setup: Setup = {}) {
  const fileCalls: Array<Record<string, unknown>> = [];
  const p = loadPanel(newTask, {
    cwd: setup.cwd ?? "/w/a/src",
    exec: (request) => {
      const mine = setup.answer?.(request);
      if (mine) return mine;
      if (request.path === "/api/tasks") {
        fileCalls.push(request.body!);
        return setup.file ? setup.file(request.body!) : json({ id: "t1" });
      }
      return request.path in SOURCES ? json(SOURCES[request.path]) : undefined;
    },
  });
  await settle();
  p.render();
  return { p, fileCalls, field: p.fields[0]! };
}

const pick = async (p: Awaited<ReturnType<typeof open>>["p"], id: string) => {
  p.handlers.get(id)!({}, p.cx);
  await settle();
  p.render();
};

test("opening reads the dashboard's own routes once, as the operator, with no token", async () => {
  const { p } = await open();
  assert.deepEqual(p.requests.map((r) => [r.method, r.path, r.tokenFile]), Object.keys(SOURCES).map((path) => ["GET", path, null]));
  await pick(p, "kind-bugfix");
  assert.equal(p.requests.length, 5, "a new kind asks nothing again: the choices came with the first reading");
});

test("the dialog offers each field, defaults first, and inside a repository asks no Repo", async () => {
  const { p } = await open();
  const texts = p.texts();
  for (const label of ["Kind", "After work", "Agent", "Model", "When", "ship", "bugfix", "Default (No Mistakes Review)", "None", "Fast Review", "Claude Code", "Codex", "Default (Opus 5.5)", "Fable 5.1", "Start now", "Save to backlog"]) {
    assert.ok(texts.includes(label), label);
  }
  assert.equal(texts.includes("Repo"), false, "inside a repository there is nothing to pick");
  assert.ok(texts.includes("a"), "the heading names the repository it files in");
  assert.equal(p.drawn.includes("model-gpt-6-sol"), false, "only the agent on show offers its models");
  for (const unpublished of ["afterWork-wf-draft", "afterWork-wf-old"]) assert.equal(p.drawn.includes(unpublished), false, unpublished);
});

test("After work's Default names the kind's configured Workflow, and a kind without a diff asks nothing", async () => {
  const { p } = await open();
  await pick(p, "kind-bugfix");
  assert.ok(p.texts().includes("Default (Fast Review)"), "the operator's configured default, over the built-in one");
  assert.ok(p.drawn.includes("afterWork-builtin-workflow:bug-fix-review"), "the built-in one is still offered by name");
  await pick(p, "kind-scout");
  assert.equal(p.texts().includes("After work"), false);
});

test("the agent on show is the kind's own default until one is picked", async () => {
  const { p } = await open();
  await pick(p, "kind-plan");
  assert.equal(p.mod.form.agent, null, "showing the kind's agent is not a pin");
  assert.ok(p.texts().includes("Default (GPT-6 Sol)"), "plan runs on Codex by default here");
});

test("the Repo field shows only when the folder is outside a repository", async () => {
  const { p } = await open({ cwd: "/w" });
  assert.ok(p.texts().includes("Repo"));
  assert.deepEqual(p.drawn.filter((id) => id.startsWith("repo-")), ["repo-/w/a", "repo-/w/b"]);
});

test("a new agent shows its own models and starts from Default; a model pins its agent", async () => {
  const { p } = await open();
  await pick(p, "model-claude-fable-5-1");
  assert.deepEqual({ agent: p.mod.form.agent, model: p.mod.form.model }, { agent: "claude", model: "claude-fable-5-1" }, "a model pins the agent it came from");
  await pick(p, "agent-codex");
  assert.equal(p.mod.form.model, null, "a model belongs to its agent");
  assert.ok(p.texts().includes("Default (GPT-6 Sol)"));
  assert.ok(p.drawn.includes("model-gpt-6-astra"));
  assert.equal(p.drawn.includes("model-claude-fable-5-1"), false);
  await pick(p, "model-default");
  assert.deepEqual({ agent: p.mod.form.agent, model: p.mod.form.model }, { agent: "codex", model: null });
});

test("a new kind resets After work but keeps an agent and model it can still run", async () => {
  const { p } = await open();
  await pick(p, "agent-codex");
  await pick(p, "model-gpt-6-astra");
  await pick(p, "afterWork-none");
  await pick(p, "kind-bugfix");
  assert.deepEqual({ ...p.mod.form }, { kind: "bugfix", repo: null, afterWork: null, agent: "codex", model: "gpt-6-astra", when: "now" });
});

test("an agent with no model catalog draws no Model field, and still picks", async () => {
  const { p } = await open({ answer: (r) => (r.path === "/api/harnesses/models" ? failed("other", "catalog unavailable") : undefined) });
  assert.ok(p.texts().includes("Agent"));
  assert.equal(p.texts().includes("Model"), false);
  await pick(p, "agent-codex");
  assert.equal(p.mod.form.agent, "codex");
});

test("the body names only what the person picked: defaults are left for the daemon to resolve", () => {
  const { helpers } = loadPanel(newTask);
  const sources = { repos: REPOS, harnesses: HARNESSES, models: MODELS, workflows: WORKFLOWS, workflowConfig: WORKFLOW_CONFIG };
  const facts = helpers.factsFor(sources, "ship", "/w/a/src");
  const none = { kind: null, repo: null, afterWork: null, agent: null, model: null, when: "now" };
  assert.deepEqual(helpers.buildBody(none, facts, "  Fix the login redirect  ").body, { repoRoot: "/w/a", intent: "Fix the login redirect", kind: "ship", backlog: false });
  assert.deepEqual(
    helpers.buildBody({ ...none, kind: "bugfix", afterWork: "none", agent: "codex", model: "gpt-6-astra", when: "backlog" }, facts, "x").body,
    { repoRoot: "/w/a", intent: "x", kind: "bugfix", backlog: true, workflowId: null, agent: "codex", model: "gpt-6-astra" },
    "None is no Workflow at all",
  );
  assert.equal(helpers.buildBody({ ...none, afterWork: "wf-fast" }, facts, "x").body.workflowId, "wf-fast");
  assert.equal("workflowId" in helpers.buildBody({ ...none, afterWork: "default" }, facts, "x").body, false, "Default is the kind's own");
  assert.equal(helpers.buildBody({ ...none, model: "default" }, facts, "x").body.model, undefined, "the Default model is not a pin");
  assert.equal(helpers.buildBody(none, facts, "   ").error, "Describe the task first.");

  const outside = helpers.factsFor(sources, "ship", "/w");
  assert.equal(helpers.buildBody(none, outside, "x").body.repoRoot, "/w/a", "the repository shown selected is the one filed");
  assert.equal(helpers.buildBody({ ...none, repo: "/w/b" }, outside, "x").body.repoRoot, "/w/b");
  assert.equal(helpers.buildBody(none, helpers.factsFor({ ...sources, repos: [] }, "ship", "/w"), "x").error, "Pick the repository first.");
});

test("the deepest repository that holds the folder is the one it files in", () => {
  const { helpers } = loadPanel(newTask);
  assert.equal(helpers.repoHolding(["/w", "/w/a", "/w/ab"], "/w/a/src"), "/w/a");
  assert.equal(helpers.repoHolding(["/w/a"], "/w/ab"), null, "a folder beside the root is not in it");
});

test("filing posts the task to the dashboard's route, closes the dialog and says what happened", async () => {
  const { p, fileCalls, field } = await open();
  field.text = "Fix the login redirect\nit loops";
  await pick(p, "agent-codex");
  await pick(p, "model-gpt-6-astra");
  await pick(p, "afterWork-none");
  p.handlers.get("file")!({}, p.cx);
  await settle();
  assert.deepEqual(fileCalls, [{ repoRoot: "/w/a", intent: "Fix the login redirect\nit loops", kind: "ship", backlog: false, workflowId: null, agent: "codex", model: "gpt-6-astra" }]);
  const post = p.requests.find((r) => r.path === "/api/tasks")!;
  assert.deepEqual([post.method, post.tokenFile], ["POST", null]);
  assert.deepEqual(p.closed, ["ov1"]);
  assert.equal(p.notified[0]!.title, "Started: Fix the login redirect");
  assert.equal(p.notified[0]!.level, "success");
});

test("saving to the backlog says so", async () => {
  const { p, field, fileCalls } = await open();
  field.text = "Later";
  await pick(p, "when-backlog");
  p.handlers.get("file")!({}, p.cx);
  await settle();
  assert.equal(fileCalls[0]!.backlog, true);
  assert.equal(p.notified[0]!.title, "Saved to the backlog");
  assert.deepEqual(p.closed, ["ov1"]);
});

test("a refusal stays in the dialog in the daemon's words and the dialog stays open", async () => {
  const { p, field } = await open({ file: () => failed("other", "That repository is not trusted.") });
  field.text = "Do it";
  p.handlers.get("file")!({}, p.cx);
  await settle();
  p.render();
  assert.deepEqual(p.closed, []);
  assert.equal(p.notified.length, 0);
  assert.ok(p.texts().includes("That repository is not trusted."));
  // It can be tried again.
  p.handlers.get("file")!({}, p.cx);
  await settle();
  assert.equal(p.requests.filter((request) => request.path === "/api/tasks").length, 2);

  const down = await open({ file: () => failed("unreachable", "no answer") });
  down.field.text = "Do it";
  down.p.handlers.get("file")!({}, down.p.cx);
  await settle();
  down.p.render();
  assert.ok(down.p.texts().includes("Mission Control isn't running. Open it and this panel fills in on its own."));
});

test("an empty description is not filed", async () => {
  const { p, fileCalls } = await open();
  p.handlers.get("file")!({}, p.cx);
  await settle();
  p.render();
  assert.equal(fileCalls.length, 0);
  assert.ok(p.texts().includes("Describe the task first."));
});

test("Cmd+Enter in the description files it, Shift+Enter does not, and Cancel closes", async () => {
  const { fileCalls, field } = await open();
  field.text = "Do it";
  field.submit({ shift: true });
  await settle();
  assert.equal(fileCalls.length, 0);
  field.submit({ secondary: true });
  await settle();
  assert.equal(fileCalls.length, 1);

  const other = await open();
  other.p.handlers.get("cancel")!({}, other.p.cx);
  assert.deepEqual(other.p.closed, ["ov1"]);
});

test("a daemon that cannot give the choices says why in the dialog", async () => {
  const { p } = await open({ answer: (r) => (r.path === "/api/repos" ? failed("unreachable", "no answer") : undefined) });
  assert.ok(p.texts().includes("Mission Control isn't running. Open it and this panel fills in on its own."));
  assert.equal(p.texts().includes("Kind"), false);

  const unset = loadPanel(newTask, { daemon: null });
  await settle();
  unset.render();
  assert.deepEqual(unset.execs, []);
  assert.ok(unset.texts().includes("These panels aren't connected to Mission Control. Run Setup in Mission Control to add them again."));
});

test("a Workflow list that cannot be read leaves After work at the kind's default", async () => {
  const { p, field, fileCalls } = await open({ answer: (r) => (r.path === "/api/workflows" ? failed("other", "nope") : undefined) });
  assert.deepEqual(p.drawn.filter((id) => id.startsWith("afterWork-")), ["afterWork-default", "afterWork-none"]);
  field.text = "Do it";
  p.handlers.get("file")!({}, p.cx);
  await settle();
  assert.equal("workflowId" in fileCalls[0]!, false);
});
