import assert from "node:assert/strict";
import test from "node:test";

import { panelMods } from "../src/server/herdr-panels/mods.ts";
import { PANEL_MODS } from "../src/server/herdr-panels/names.ts";
import { daemonsJson, failed, json, loadPanel, profile, settle, type Reply } from "./helpers/herdr-panels-harness.ts";

const newTask = panelMods().find((m) => m.name === PANEL_MODS.newTask)!;

const opt = (value: string, label = value) => ({ value, label });
const page = (id: string, ...options: Array<{ value: string; label: string }>) => ({ id, header: id, question: id, options });

// What the daemon answers: the kind pages without a kind, then a kind's pages (and an agent's models).
const KINDS = { questions: [page("kind", opt("ship", "Ship a change"), opt("bugfix", "Fix a bug"), opt("more", "More...")), page("kind", opt("plan", "Make a plan"))] };
const forKind = (kind: string, agent: string, repos: Array<{ value: string; label: string }> = []) => ({
  questions: [
    page("after-work", opt(`${kind}-flow`, "General Review"), opt("none", "None")),
    ...(repos.length > 0 ? [page("repo", ...repos, opt("other", "Other"))] : []),
    page("agent", opt("claude", "Claude Code"), opt("codex", "Codex")),
    page("model", opt("default", `Default (${agent})`), opt(`${agent}-fast`, `${agent} fast`)),
  ],
});

interface Setup { cwd?: string; repos?: Array<{ value: string; label: string }>; file?: (body: Record<string, unknown>) => Reply }

async function open(setup: Setup = {}) {
  const optionCalls: string[][] = [];
  const fileCalls: string[][] = [];
  const p = loadPanel(newTask, {
    daemons: daemonsJson(profile("prod")),
    cwd: setup.cwd ?? "/w/a",
    exec: (argv) => {
      if (argv.includes("options")) {
        optionCalls.push(argv.slice(2));
        const arg = (name: string) => argv[argv.indexOf(name) + 1];
        if (!argv.includes("--kind")) return json(KINDS);
        return json(forKind(arg("--kind")!, argv.includes("--agent") ? arg("--agent")! : "claude", setup.repos));
      }
      if (argv.includes("file")) {
        fileCalls.push(argv);
        return setup.file ? setup.file(JSON.parse(argv.at(-1)!)) : json({ ok: true, taskId: "t1", started: true });
      }
      return undefined;
    },
  });
  await settle();
  p.render();
  return { p, optionCalls, fileCalls, field: p.fields[0]! };
}

const pick = async (p: Awaited<ReturnType<typeof open>>["p"], id: string) => {
  p.handlers.get(id)!({}, p.cx);
  await settle();
  p.render();
};

test("the question pages are flattened per id, in the daemon's order, without the paging rows", () => {
  const { helpers } = loadPanel(newTask);
  assert.deepEqual(helpers.flattenOptions(KINDS, "kind"), [opt("ship", "Ship a change"), opt("bugfix", "Fix a bug"), opt("plan", "Make a plan")]);
  assert.deepEqual(helpers.flattenOptions(forKind("ship", "claude", [opt("/w/b", "b")]), "repo"), [opt("/w/b", "b")], "Other is dropped too");
  assert.deepEqual(helpers.flattenOptions({ questions: [] }, "model"), []);
  const menu = { questions: [{ id: "kind", options: [opt("ship", "ship: Deliver a change, as a pull request."), opt("fable", "Fable: 5"), opt("more", "More...")] }] };
  assert.deepEqual(helpers.flattenOptions(menu, "kind"), [opt("ship", "ship"), opt("fable", "Fable: 5")], "a kind's menu description is cut to the word; any other label stands");
  assert.deepEqual(helpers.flattenOptions(null, "model"), []);
});

test("opening asks for the kinds from where the person is, then for that kind's choices, defaults first", async () => {
  const { p, optionCalls } = await open();
  assert.deepEqual(optionCalls, [["options", "--cwd", "/w/a"], ["options", "--cwd", "/w/a", "--kind", "ship"]]);
  const texts = p.texts();
  for (const label of ["Kind", "After work", "Agent", "Model", "When", "Ship a change", "General Review", "Claude Code", "Default (claude)", "Start now", "Save to backlog"]) {
    assert.ok(texts.includes(label), label);
  }
  assert.equal(texts.includes("Repo"), false, "inside a repository there is nothing to pick");
  assert.ok(p.drawn.includes("kind-ship"));
  assert.equal(p.drawn.includes("kind-more"), false);
});

test("the Repo field shows only when the folder is outside a repository", async () => {
  const { p } = await open({ cwd: "/w", repos: [opt("/w/a", "a"), opt("/w/b", "b")] });
  assert.ok(p.texts().includes("Repo"));
  assert.deepEqual(p.drawn.filter((id) => id.startsWith("repo-")), ["repo-/w/a", "repo-/w/b"]);
});

test("a new agent asks for its own models and resets the model to Default; a new kind resets the rest", async () => {
  const { p, optionCalls } = await open();
  await pick(p, "model-claude-fast");
  assert.equal(p.mod.form.model, "claude-fast");
  await pick(p, "agent-codex");
  assert.deepEqual(optionCalls.at(-1), ["options", "--cwd", "/w/a", "--kind", "ship", "--agent", "codex"]);
  assert.equal(p.mod.form.model, null, "a model belongs to its agent");
  assert.ok(p.drawn.includes("model-codex-fast"));

  await pick(p, "afterWork-none");
  await pick(p, "kind-bugfix");
  assert.deepEqual(optionCalls.at(-1), ["options", "--cwd", "/w/a", "--kind", "bugfix"], "the kind's own agent is asked for, not the last pick");
  assert.deepEqual({ ...p.mod.form }, { kind: "bugfix", repo: null, afterWork: null, agent: null, model: null, when: "now" });
});

test("the body names only what the person picked: defaults are left for the daemon to resolve", () => {
  const { helpers } = loadPanel(newTask);
  const facts = helpers.factsFrom({ questions: [...KINDS.questions, ...forKind("ship", "claude").questions] });
  const none = { kind: null, repo: null, afterWork: null, agent: null, model: null, when: "now" };
  assert.deepEqual(helpers.buildBody(none, facts, "/w/a", "  Fix the login redirect  ").body, { kind: "ship", words: "Fix the login redirect", when: "now", cwd: "/w/a" });
  assert.deepEqual(
    helpers.buildBody({ ...none, kind: "bugfix", afterWork: "none", agent: "codex", model: "codex-fast", when: "backlog" }, facts, "/w/a", "x").body,
    { kind: "bugfix", words: "x", when: "backlog", workflowId: "none", agent: "codex", model: "codex-fast", cwd: "/w/a" },
  );
  assert.equal(helpers.buildBody({ ...none, model: "default" }, facts, null, "x").body.model, undefined, "the Default model is not a pin");
  assert.equal("cwd" in helpers.buildBody(none, facts, null, "x").body, false);
  assert.equal(helpers.buildBody(none, facts, "/w/a", "   ").error, "Describe the task first.");
  assert.match(helpers.buildBody(none, helpers.NO_FACTS, "/w/a", "x").error, /which kinds/);
  const outside = helpers.factsFrom({ questions: [...KINDS.questions, ...forKind("ship", "claude", [opt("/w/a", "a")]).questions] });
  assert.equal(helpers.buildBody(none, outside, "/w", "x").body.repo, "/w/a", "the repository shown selected is the one filed");
  assert.equal(helpers.buildBody({ ...none, repo: "/w/b" }, outside, "/w", "x").body.repo, "/w/b");
});

test("filing sends the body through mctl, closes the dialog and says what happened", async () => {
  const { p, fileCalls, field } = await open();
  field.text = "Fix the login redirect\nit loops";
  await pick(p, "agent-codex");
  p.handlers.get("file")!({}, p.cx);
  await settle();
  assert.equal(fileCalls.length, 1);
  assert.deepEqual(fileCalls[0]!.slice(1, 4), ["herdr", "file", "--json"]);
  assert.deepEqual(JSON.parse(fileCalls[0]!.at(-1)!), { kind: "ship", words: "Fix the login redirect\nit loops", when: "now", agent: "codex", cwd: "/w/a" });
  assert.deepEqual(p.closed, ["ov1"]);
  assert.equal(p.notified[0]!.title, "Started: Fix the login redirect");
  assert.equal(p.notified[0]!.level, "success");
});

test("saving to the backlog says so", async () => {
  const { p, field } = await open({ file: () => json({ ok: true, taskId: "t1", started: false }) });
  field.text = "Later";
  await pick(p, "when-backlog");
  p.handlers.get("file")!({}, p.cx);
  await settle();
  assert.equal(p.notified[0]!.title, "Saved to the backlog");
  assert.deepEqual(p.closed, ["ov1"]);
});

test("a refusal stays in the dialog in the daemon's words and the dialog stays open", async () => {
  const { p, field } = await open({ file: () => json({ ok: false, error: "That repository is not trusted." }) });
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
  assert.equal(p.execs.filter((argv) => argv.includes("file")).length, 2);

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
  const p = loadPanel(newTask, { daemons: daemonsJson(profile("prod")), exec: () => failed("preview-off", "off") });
  await settle();
  p.render();
  assert.ok(p.texts().includes("Mission Control in the Herdr app is off. Turn it on in Mission Control's feature flags."));
});

test("the dialog follows the selected daemon", async () => {
  const shared = new Map<string, unknown>([["mission-control.daemon", "dev"]]);
  const p = loadPanel(newTask, { daemons: daemonsJson(profile("prod"), profile("dev")), shared, exec: () => json(KINDS) });
  await settle();
  assert.equal(p.execs[0]![0], "/bin/mctl-dev");
});
