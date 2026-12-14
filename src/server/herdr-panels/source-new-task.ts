/**
 * The New task mod: a dialog that files a task through the selected daemon. Its choices come from
 * the same answer the Claude launcher reads (`mctl herdr options`): Kind, After work and Repo from
 * the question pages, flattened the way `chipFactsFrom` in src/modv2/hooks/launcher-routes.ts
 * flattens them, and Agent and Model from the answer's `agents`, each with its model catalog. The
 * picks follow the dashboard's New task dialog. It files with `mctl herdr file`.
 * Plain JavaScript in a raw string; no backticks and no template placeholders.
 */

export const NEW_TASK_IMPORTS =
  'import { View, div } from "gpui-kit";\nimport { v_flex, h_flex, TextareaState, Textarea } from "gpui-base";';

export const NEW_TASK_JS = String.raw`
// ---- Pure decisions

// The Model field's first choice: no pin, so the task runs on its agent's default at launch.
const DEFAULT_MODEL = "default";

const WHEN_OPTIONS = [
  { value: "now", label: "Start now" },
  { value: "backlog", label: "Save to backlog" },
];

// The daemon labels a kind "ship: Deliver a change, ..." for a menu; a pill needs the word alone.
const pillLabel = (option) => (option.label.indexOf(option.value + ": ") === 0 ? option.value : option.label);

// One question's options across its pages, in the daemon's order, without the paging rows.
function flattenOptions(response, id) {
  const questions = response && Array.isArray(response.questions) ? response.questions : [];
  return questions
    .filter((question) => question.id === id)
    .reduce((all, question) => all.concat(question.options), [])
    .filter((option) => option.value !== "more" && option.value !== "other")
    .map((option) => ({ value: option.value, label: pillLabel(option) }));
}

const NO_FACTS = { kinds: [], afterWork: [], repos: [], agents: [], kindAgent: null };

// The question pages give Kind, After work and Repo. The agents come beside them, once a kind is
// asked for: each with the model it runs by default and its catalog (the launcher chip's own list).
function factsFrom(response) {
  const agents = response && Array.isArray(response.agents) ? response.agents : [];
  return {
    kinds: flattenOptions(response, "kind"),
    afterWork: flattenOptions(response, "after-work"),
    repos: flattenOptions(response, "repo"),
    agents: agents,
    kindAgent: (response && response.kindAgent) || null,
  };
}

// The facts after a new answer: the kind page only comes without a kind, so a later answer keeps
// the kinds already known.
function mergeFacts(previous, next) {
  return Object.assign({}, next, { kinds: next.kinds.length > 0 ? next.kinds : previous.kinds });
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

// The mctl herdr options arguments: where the person is, and the kind chosen so far. The agents
// and their models come with the kind, so choosing an agent asks nothing more.
function optionsArgs(cwd, kind) {
  const args = ["herdr", "options"];
  if (cwd) args.push("--cwd", cwd);
  if (kind) args.push("--kind", kind);
  return args;
}

// The body mctl herdr file sends, or the sentence that says what is missing. What the person left
// at its default is left out, so the daemon resolves it: only the agent, model and After work
// the person picked are named.
function buildBody(form, facts, cwd, words) {
  const typed = (words || "").trim();
  if (typed === "") return { error: "Describe the task first." };
  const shown = shownPicks(form, facts);
  if (!shown.kind) return { error: "Mission Control hasn't said which kinds of task it can file yet." };
  if (facts.repos.length > 0 && !shown.repo) return { error: "Pick the repository first." };
  const body = { kind: shown.kind, words: typed, when: form.when };
  if (facts.repos.length > 0) body.repo = shown.repo;
  if (form.afterWork) body.workflowId = form.afterWork;
  if (form.agent) body.agent = form.agent;
  if (form.model && form.model !== DEFAULT_MODEL) body.model = form.model;
  if (cwd) body.cwd = cwd;
  return { body: body };
}

// What mctl herdr file answered: filed, or the sentence to show. A known failure reads as its
// sentence; the daemon's own refusal is shown in the daemon's words.
function fileResult(got) {
  if (got.ok && got.value.ok !== false) return { ok: true, started: got.value.started === true, error: null };
  if (TROUBLE[got.reason]) {
    const trouble = troubleFor(got);
    return { ok: false, started: false, error: trouble.title + " " + trouble.detail };
  }
  const own = got.value && typeof got.value.error === "string" ? got.value.error : "";
  return { ok: false, started: false, error: own || got.error || troubleFor(got).title };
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
    this.profiles = [];
    this.facts = NO_FACTS;
    this.form = NO_PICKS;
    this.loading = true;
    this.filing = false;
    this.error = null;
    this.seq = 0;
    const here = focused();
    this.cwd = (here && here.cwd) || home();
    this.words = TextareaState.new({ placeholder: "What should it do?", rows: 5 });
    // The field is multi-line, so Enter adds a line; Cmd+Enter (its submit) files, as does File.
    this.words.on("submit", (event, cx) => {
      if (!event.shift) this.file(cx);
    });
    if (checking()) return;
    this.words.focus();
    cx.spawn(async (cx) => {
      this.profiles = await loadProfiles();
      await this.load(cx, null);
      // The kind page comes first; the rest of the form follows the kind it opens on.
      const shown = shownPicks(this.form, this.facts);
      if (shown.kind) await this.load(cx, shown.kind);
    });
  }

  profile() {
    return resolveDaemon(this.profiles, shared(KEYS.daemon));
  }

  // Ask the daemon for a kind's choices. An answer that arrives after a newer question was asked
  // is dropped.
  async load(cx, kind) {
    const seq = ++this.seq;
    this.loading = true;
    this.error = null;
    cx.notify();
    const got = await runMctl(this.profile(), optionsArgs(this.cwd, kind), CALL_TIMEOUT_MS);
    if (seq !== this.seq) return;
    this.loading = false;
    if (got.ok) {
      this.facts = mergeFacts(this.facts, factsFrom(got.value));
      this.form = reconcilePicks(this.form, this.facts);
    } else {
      this.error = fileResult(got).error;
    }
    cx.notify();
  }

  pick(cx, field, value) {
    this.form = applyPick(this.form, field, value, this.facts);
    if (field === "kind") this.load(cx, value);
    else cx.notify();
  }

  file(cx) {
    if (this.filing) return;
    const built = buildBody(this.form, this.facts, this.cwd, this.words.value());
    if (built.error) {
      this.error = built.error;
      cx.notify();
      return;
    }
    this.filing = true;
    this.error = null;
    cx.notify();
    const words = this.words.value();
    const when = built.body.when;
    cx.spawn(async (cx) => {
      const got = await runMctl(this.profile(), ["herdr", "file", "--json", JSON.stringify(built.body)], CALL_TIMEOUT_MS);
      const result = fileResult(got);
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
    const profile = this.profile();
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
        .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.dim).child((profile ? profile.label + " · " : "") + this.cwd)))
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
