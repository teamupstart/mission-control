import { AGENT_IDENTITY } from "@shared/agent.ts";
import { AGENT_TYPES } from "@shared/types.ts";
import { kindsInOrder, asksAfterWork } from "@shared/dispatch-options.ts";
import { INHERITED_TASK_AGENT } from "@shared/kind-defaults.ts";
import { BUILTIN_KIND_WORKFLOW_DEFAULTS, TASK_KIND_INFO, taskKindLaunchesHarness } from "@shared/task.ts";

/**
 * The New task mod: a dialog that files a task with `POST /api/tasks`, as the dashboard's New task
 * does. Its choices come from the dashboard's own routes: the repositories (`/api/repos`), each
 * agent's model catalog (`/api/harnesses/models`) and defaults (`/api/harnesses/config`), and the
 * published Workflows with each kind's default (`/api/workflows`, `/api/workflows/config`). The
 * kinds, their order and which of them ask about After work are the launcher's, written in from
 * `src/shared/dispatch-options.ts`. A field left at Default is left out of the request, so the
 * daemon applies its own default, as it does for every surface.
 * Plain JavaScript in a raw string; no backticks and no template placeholders.
 */

const kinds = kindsInOrder(undefined);
const TABLES_JS = [
  `const OFFERED_KINDS = ${JSON.stringify(kinds.map((kind) => ({ value: kind, label: TASK_KIND_INFO[kind].label })))};`,
  `const ASKS_AFTER_WORK = ${JSON.stringify(Object.fromEntries(kinds.map((kind) => [kind, asksAfterWork(kind)])))};`,
  `const BUILTIN_AFTER_WORK = ${JSON.stringify(Object.fromEntries(kinds.filter(taskKindLaunchesHarness).map((kind) => [kind, BUILTIN_KIND_WORKFLOW_DEFAULTS[kind]])))};`,
  `const AGENTS = ${JSON.stringify(AGENT_TYPES.map((agent) => ({ value: agent, label: AGENT_IDENTITY[agent].label })))};`,
  `const INHERITED_AGENT = ${JSON.stringify(INHERITED_TASK_AGENT)};`,
  "",
].join("\n");

export const NEW_TASK_IMPORTS =
  'import { View, div } from "gpui-kit";\nimport { v_flex, h_flex, TextareaState, Textarea } from "gpui-base";';

export const NEW_TASK_JS = TABLES_JS + String.raw`
// ---- Pure decisions

// A field's first choice: no pin, so the daemon applies its own default.
const DEFAULT_PICK = "default";
const DEFAULT_MODEL = DEFAULT_PICK;
// After work's "None": the task runs no Workflow after its work (workflowId null).
const NO_AFTER_WORK = "none";

const WHEN_OPTIONS = [
  { value: "now", label: "Start now" },
  { value: "backlog", label: "Save to backlog" },
];

// What the dialog reads when it opens, each from the dashboard's own route.
const SOURCES = {
  repos: "/api/repos",
  harnesses: "/api/harnesses/config",
  models: "/api/harnesses/models",
  workflows: "/api/workflows",
  workflowConfig: "/api/workflows/config",
};

const NO_FACTS = { kinds: [], afterWork: [], repos: [], repoHere: null, agents: [], kindAgent: null };

const baseName = (path) => path.replace(/\/+$/, "").split("/").pop() || path;

// The repository the person is in: the deepest listed one that holds the folder, or null.
function repoHolding(repos, cwd) {
  const holding = repos.filter((root) => within(cwd, root));
  return holding.sort((a, b) => b.length - a.length)[0] || null;
}

// A kind's After work: Default first (the daemon's choice, named when it can be), then None, then
// every published Workflow. A kind with no diff to review asks nothing.
function afterWorkOptions(kind, workflows, configured) {
  if (!kind || !ASKS_AFTER_WORK[kind]) return [];
  const published = (Array.isArray(workflows) ? workflows : []).filter((w) => w && !w.archivedAt && w.publishedVersion !== null && w.publishedVersion !== undefined);
  const chosen = configured && Object.prototype.hasOwnProperty.call(configured, kind) ? configured[kind] : BUILTIN_AFTER_WORK[kind];
  const named = published.find((w) => w.id === chosen);
  const options = [{ value: DEFAULT_PICK, label: named ? "Default (" + named.name + ")" : "Default" }, { value: NO_AFTER_WORK, label: "None" }];
  return options.concat(published.filter((w) => w.id !== chosen).map((w) => ({ value: w.id, label: w.name })));
}

// Each agent with its catalog and the model it runs when none is picked.
function agentChoices(harnesses, models) {
  const defaults = (harnesses && harnesses.defaultModel) || {};
  return AGENTS.map((agent) => {
    const catalog = models && models[agent.value] && Array.isArray(models[agent.value].choices) ? models[agent.value].choices : [];
    const pinned = catalog.find((m) => m.id === defaults[agent.value]);
    return {
      value: agent.value,
      label: agent.label,
      defaultModel: pinned ? pinned.label : defaults[agent.value] || null,
      models: catalog.map((m) => ({ value: m.id, label: m.label })),
    };
  });
}

// The dialog's facts for a kind, from what the routes answered. A repository the person is in
// needs no question; elsewhere every known repository is offered.
function factsFor(sources, kind, cwd) {
  const repos = Array.isArray(sources.repos) ? sources.repos : [];
  const here = repoHolding(repos, cwd);
  const kindDefault = sources.harnesses && sources.harnesses.kindDefaults && sources.harnesses.kindDefaults[kind];
  return {
    kinds: OFFERED_KINDS,
    afterWork: afterWorkOptions(kind, sources.workflows, sources.workflowConfig && sources.workflowConfig.kindWorkflowDefaults),
    repos: here ? [] : repos.map((root) => ({ value: root, label: baseName(root) })),
    repoHere: here,
    agents: agentChoices(sources.harnesses, sources.models),
    kindAgent: (kindDefault && kindDefault.agent) || INHERITED_AGENT,
  };
}

// The agent the task runs on: the one picked, else the kind's own, else the first the daemon offers.
function shownAgent(form, facts) {
  return form.agent || facts.kindAgent || (facts.agents.length > 0 ? facts.agents[0].value : null);
}

// The Agent field's pills.
function agentOptions(facts) {
  return facts.agents.map((agent) => ({ value: agent.value, label: agent.label }));
}

// The Model field's pills for an agent: Default, naming the model it stands for, then the catalog.
// None when the daemon did not list the agent's models (an older daemon): the field is not drawn.
function modelOptions(facts, agent) {
  const choice = facts.agents.find((offered) => offered.value === agent);
  if (!choice || !Array.isArray(choice.models) || choice.models.length === 0) return [];
  const label = choice.defaultModel ? "Default (" + choice.defaultModel + ")" : "Default";
  return [{ value: DEFAULT_MODEL, label: label }].concat(choice.models);
}

const NO_PICKS = { kind: null, repo: null, afterWork: null, agent: null, model: null, when: "now" };

// A pick, and what it resets, as the dashboard's dialog and the Claude launcher do it. After work
// belongs to its kind. An agent and model picked by hand stay across a kind change (reconcilePicks
// drops them if the new kind cannot run them). A model belongs to its agent, so a new agent starts
// again from Default, and picking a model pins the agent it came from.
function applyPick(form, field, value, facts) {
  if (field === "kind") return Object.assign({}, form, { kind: value, afterWork: null });
  if (field === "agent") return Object.assign({}, form, { agent: value, model: null });
  if (field === "model") {
    if (value === DEFAULT_MODEL) return Object.assign({}, form, { model: null });
    return Object.assign({}, form, { model: value, agent: shownAgent(form, facts) });
  }
  const next = Object.assign({}, form);
  next[field] = value;
  return next;
}

// Drop a pick the new facts no longer offer, so a stale choice is never filed. The agents are
// only known for a kind, so until they are, an agent pick waits rather than being dropped.
function reconcilePicks(form, facts) {
  const offered = (options, value) => value === null || options.some((o) => o.value === value);
  const agentKnown = facts.agents.length === 0 || offered(facts.agents, form.agent);
  const next = {
    kind: offered(facts.kinds, form.kind) ? form.kind : null,
    repo: offered(facts.repos, form.repo) ? form.repo : null,
    afterWork: offered(facts.afterWork, form.afterWork) ? form.afterWork : null,
    agent: agentKnown ? form.agent : null,
    model: form.model,
    when: form.when,
  };
  if (!agentKnown) next.model = null;
  else if (facts.agents.length > 0 && !offered(modelOptions(facts, shownAgent(next, facts)), next.model)) next.model = null;
  return next;
}

// What each field shows selected: the pick, else the daemon's own default (its first option).
function shownPicks(form, facts) {
  const first = (options) => (options.length > 0 ? options[0].value : null);
  return {
    kind: form.kind || first(facts.kinds),
    repo: form.repo || first(facts.repos),
    afterWork: form.afterWork || first(facts.afterWork),
    agent: shownAgent(form, facts),
    model: form.model || DEFAULT_MODEL,
    when: form.when,
  };
}

// The body the panel sends, or the sentence that says what is missing. What the person left at
// Default is left out, so the daemon resolves it: only the agent, model and After work picked
// are named.
function buildBody(form, facts, words) {
  const typed = (words || "").trim();
  if (typed === "") return { error: "Describe the task first." };
  const shown = shownPicks(form, facts);
  const repoRoot = facts.repoHere || shown.repo;
  if (!repoRoot) return { error: "Pick the repository first." };
  const body = { repoRoot: repoRoot, intent: typed, kind: shown.kind, backlog: form.when === "backlog" };
  if (form.afterWork === NO_AFTER_WORK) body.workflowId = null;
  else if (form.afterWork && form.afterWork !== DEFAULT_PICK) body.workflowId = form.afterWork;
  if (form.agent) body.agent = form.agent;
  if (form.model && form.model !== DEFAULT_MODEL) body.model = form.model;
  return { body: body };
}

// What the daemon answered: filed, or the sentence to show. A known failure reads as its
// sentence; the daemon's own refusal is shown in the daemon's words.
function fileResult(got, when) {
  if (got.ok) return { ok: true, started: when !== "backlog", error: null };
  if (TROUBLE[got.reason]) {
    const trouble = troubleFor(got);
    return { ok: false, started: false, error: trouble.title + " " + trouble.detail };
  }
  return { ok: false, started: false, error: got.error || troubleFor(got).title };
}

// The first line of what the person wrote, short enough for a toast.
function shortTitle(words) {
  const line = (words || "").trim().split("\n")[0];
  return line.length > 60 ? line.slice(0, 57) + "…" : line;
}

// The toast that says what filing did.
function receiptFor(result, when, words) {
  if (when === "backlog") return "Saved to the backlog";
  return (result.started ? "Started: " : "Filed: ") + shortTitle(words);
}

// ---- The view

export default class MissionControlNewTask extends View {
  init(_props, cx) {
    this.daemon = null;
    this.sources = null;
    this.facts = NO_FACTS;
    this.form = NO_PICKS;
    this.loading = true;
    this.filing = false;
    this.error = null;
    const here = focused();
    this.cwd = (here && here.cwd) || home();
    this.words = TextareaState.new({ placeholder: "What should it do?", rows: 5 });
    // The field is multi-line, so Enter adds a line; Cmd+Enter (its submit) files, as does File.
    this.words.on("submit", (event, cx) => {
      if (!event.shift) this.file(cx);
    });
    if (checking()) return;
    this.words.focus();
    cx.spawn((cx) => this.load(cx));
  }

  // Read every source once. The repositories and the agents are what the form cannot do without;
  // a Workflow list that does not read leaves After work at the daemon's default.
  async load(cx) {
    this.daemon = await loadDaemon();
    const names = Object.keys(SOURCES);
    const got = await Promise.all(names.map((name) => operatorCall(this.daemon, "GET", SOURCES[name])));
    const failed = got.find((answer, i) => !answer.ok && (names[i] === "repos" || names[i] === "harnesses"));
    this.loading = false;
    if (failed) {
      this.error = fileResult(failed, "now").error;
    } else {
      this.sources = {};
      names.forEach((name, i) => { this.sources[name] = got[i].ok ? got[i].value : null; });
      this.refresh();
    }
    cx.notify();
  }

  // The facts for the kind now shown, with any pick they no longer offer dropped.
  refresh() {
    if (!this.sources) return;
    const kind = this.form.kind || OFFERED_KINDS[0].value;
    this.facts = factsFor(this.sources, kind, this.cwd);
    this.form = reconcilePicks(this.form, this.facts);
  }

  pick(cx, field, value) {
    this.form = applyPick(this.form, field, value, this.facts);
    if (field === "kind") this.refresh();
    cx.notify();
  }

  file(cx) {
    if (this.filing) return;
    const built = buildBody(this.form, this.facts, this.words.value());
    if (built.error) {
      this.error = built.error;
      cx.notify();
      return;
    }
    this.filing = true;
    this.error = null;
    cx.notify();
    const words = this.words.value();
    const when = this.form.when;
    cx.spawn(async (cx) => {
      const got = await operatorCall(this.daemon, "POST", "/api/tasks", built.body);
      const result = fileResult(got, when);
      this.filing = false;
      if (result.ok) {
        notify({ title: receiptFor(result, when, words), level: "success" });
        const overlay = props() && props().overlay;
        if (overlay) closeOverlay(overlay);
        return;
      }
      this.error = result.error;
      cx.notify();
    });
  }

  pill(t, id, option, selected, onPick) {
    return h_flex().id(id).h(24).px(9).flex_none().max_w_full().overflow_hidden().items_center().rounded(6).cursor_pointer().text_size(12).border_1()
      .border_color(selected ? t.input || t.border : t.border)
      .when(selected, (el) => el.bg(t.selected).text_color(t.foreground))
      .when(!selected, (el) => el.text_color(t.dim).hover((s) => s.bg(t.hover)))
      .on_click((_e, cx) => onPick(cx))
      .child(div().truncate().child(option.label));
  }

  choice(t, field, label, options, selected) {
    return h_flex().gap(10).items_start()
      .child(div().w(76).flex_none().pt(4).text_size(11.5).text_color(t.dim).child(label))
      .child(h_flex().flex_1().min_w(0).flex_wrap().gap(6).children(options.map((option) =>
        this.pill(t, field + "-" + option.value, option, option.value === selected, (cx) => this.pick(cx, field, option.value)))));
  }

  render(cx) {
    const t = theme();
    const facts = this.facts;
    const shown = shownPicks(this.form, facts);
    const fields = [];
    const agents = agentOptions(facts);
    const models = modelOptions(facts, shown.agent);
    if (facts.kinds.length > 0) fields.push(this.choice(t, "kind", "Kind", facts.kinds, shown.kind));
    if (facts.repos.length > 0) fields.push(this.choice(t, "repo", "Repo", facts.repos, shown.repo));
    if (agents.length > 0) fields.push(this.choice(t, "agent", "Agent", agents, shown.agent));
    if (models.length > 0) fields.push(this.choice(t, "model", "Model", models, shown.model));
    if (facts.afterWork.length > 0) fields.push(this.choice(t, "afterWork", "After work", facts.afterWork, shown.afterWork));
    fields.push(this.choice(t, "when", "When", WHEN_OPTIONS, shown.when));
    return v_flex()
      .id("root")
      .w_full()
      .p(16)
      .gap(12)
      .bg(t.popover || t.surface)
      .text_size(12.5)
      .text_color(t.foreground)
      .child(h_flex().items_baseline().gap(8)
        .child(div().text_size(14).font_semibold().child("New task"))
        .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.dim).child(facts.repoHere ? baseName(facts.repoHere) : this.cwd)))
      .when(this.loading && facts.kinds.length === 0, (el) => el.child(note(t, "Reading the choices…")))
      .children(fields)
      .child(div().child(Textarea.new(this.words).h(110).px(8).py(6).rounded(7).border_1()
        .border_color(t.input || t.border).bg(t.background).text_size(12.5).text_color(t.foreground)))
      .when(this.filing, (el) => el.child(div().text_size(11.5).text_color(t.dim).child("Filing…")))
      .when(Boolean(this.error), (el) => el.child(div().whitespace_normal().text_size(11.5).text_color(t.blocked).child(this.error)))
      .child(h_flex().gap(8).items_center()
        .child(div().flex_1().text_size(11).text_color(t.dim).child("Cmd+Enter files · Esc closes"))
        .child(button(t, "cancel", "Cancel", false, () => closeOverlay(props() && props().overlay)))
        .child(button(t, "file", this.filing ? "Filing…" : this.form.when === "backlog" ? "Save to backlog" : "File", true, (cx) => this.file(cx))));
  }
}
`;
