import type { HomeDispatchLauncherChoicesResponse, HomeDispatchLauncherReposResponse } from "@shared/home-dispatch.ts";
import type { RunRequest } from "@shared/home-dispatch-run.ts";
import { NO_MATCH_LINE, NO_REPOS_LINE, NO_STREAM_MATCH_LINE } from "@shared/launcher-wording.ts";
import type { AgentType, TaskKind } from "@shared/types.ts";
import { WORK_STREAM_DEFAULT_NAME } from "@shared/work-stream.ts";

/**
 * The step launcher's rules as plain data: which steps a kind shows, what each opens on, what a key
 * changes, and the request the choices become. Pure: no engine, no daemon. `launcher-model.ts` holds a
 * flow inside its state and runs `advance` for the keys; `launcher-steps-draw.ts` draws it.
 *
 * Task type is the menu (step 1). The flow here is steps 2 to 5: After work, Model and Effort, Repo,
 * then the Prompt, which is the prompt box itself. A step with one choice is skipped, and every step
 * opens on its default. Choices live in the flow, so going back keeps them.
 */

export type StepId = "afterWork" | "model" | "repo" | "workStream" | "prompt";

export type Choices = HomeDispatchLauncherChoicesResponse;
export type Repos = HomeDispatchLauncherReposResponse;

/** What the daemon said the steps offer. Both answers arrive before the first step is drawn. */
export interface StepFacts {
  choices: Choices;
  repos: Repos;
}

/** One row of the Model list: a model of an agent, or the agent's own default when its catalog does not list it. */
export interface ModelEntry {
  agent: AgentType;
  agentLabel: string;
  /** The catalog id sent as `model`; null leaves the choice to the harness. */
  id: string | null;
  label: string;
  efforts: readonly string[];
  defaultEffort: string | null;
  /** The model this agent runs when none is named. */
  isDefault: boolean;
}

export interface RepoEntry {
  path: string;
  name: string;
  current: boolean;
  /** Why the trusted-folders guard would never trust it, else null. */
  refusal: string | null;
  /** Whether the allowlist already covers it, as the daemon read it when the step opened. */
  trusted: boolean;
}

export interface WorkStreamEntry {
  /** Stream id, or null for Default (no work stream). */
  id: string | null;
  name: string;
  color: string | null;
  activeCount: number;
  needsYouCount: number;
  isDefault: boolean;
}

export interface StepFlow {
  kind: TaskKind;
  /** The step showing now; `loading` until the daemon has answered, and while it has not. */
  at: "loading" | StepId;
  facts: StepFacts | null;
  /** The sentence shown when the daemon could not list the choices. */
  failed?: string;
  /** The menu row picked, which Esc goes back to. Absent: the kind's own row. */
  from?: number;
  /** Opened by `/mission-control-dispatch`, which rides on Headless mode alone. */
  skipsLauncherFlag?: boolean;
  /** The workflow id, or null for None. Absent: the kind's default. */
  afterWork?: string | null;
  /** The model picked, with its agent. Absent: the first agent's default model. */
  model?: { agent: AgentType; id: string | null };
  /** The effort level. Absent: the standing model's default. */
  effort?: string | null;
  /** The repository root picked. Absent: the current repository, else the first nearby. */
  repo?: string;
  /** The work stream id picked, or null for Default. Absent: Default. */
  workStream?: string | null;
  /** What has been typed on the Repo or Work stream step. */
  filter: string;
  /** The last refusal, or what is wrong with the choice, shown on the step it concerns. */
  error?: string;
}

/* ------------------------------------------------------------------ the facts, as lists */

/** After work's choices, the default first; empty when the kind takes none. */
export function afterWorkOptions(facts: StepFacts | null): Choices["afterWork"] {
  return facts && facts.choices.afterWorkApplies ? facts.choices.afterWork : [];
}

export function modelEntries(facts: StepFacts | null): ModelEntry[] {
  if (!facts) return [];
  return facts.choices.agents.flatMap((agent) => {
    const listed = agent.models.some((model) => model.id === agent.defaultModel);
    const own: ModelEntry[] = listed ? [] : [{
      agent: agent.value,
      agentLabel: agent.label,
      id: null,
      label: "Default",
      efforts: agent.defaultEfforts,
      defaultEffort: agent.defaultEffort,
      isDefault: true,
    }];
    return [...own, ...agent.models.map((model) => ({
      agent: agent.value,
      agentLabel: agent.label,
      id: model.id,
      label: model.label,
      efforts: model.efforts,
      defaultEffort: model.defaultEffort,
      isDefault: model.id === agent.defaultModel,
    }))];
  });
}

/** Whether the Model list is grouped by agent: more than one agent can run the kind. */
export const groupsByAgent = (facts: StepFacts | null): boolean => (facts?.choices.agents.length ?? 0) > 1;

/** The repositories the Repo step lists: the current one first, then the nearby, filtered by what was typed. */
export function repoEntries(facts: StepFacts | null, filter = ""): RepoEntry[] {
  if (!facts) return [];
  const all: RepoEntry[] = [
    ...(facts.repos.current ? [{ ...facts.repos.current, current: true }] : []),
    ...facts.repos.nearby.map((repo) => ({ ...repo, current: false })),
  ].map((repo) => ({ path: repo.path, name: repo.name, current: repo.current, refusal: repo.refusal, trusted: repo.trusted }));
  const wanted = filter.trim().toLowerCase();
  // By name: the folders share a parent, so matching the path would match every one of them.
  return wanted === "" ? all : all.filter((repo) => repo.name.toLowerCase().includes(wanted));
}

/**
 * The Work stream step's list: Default first (always kept visible so one Enter or Arrow-up reaches
 * it), followed by open streams matching `filter`. Empty when Work streams is disabled or has no
 * open streams (so the step is skipped).
 */
export function workStreamEntries(facts: StepFacts | null, filter = ""): WorkStreamEntry[] {
  const streams = facts?.choices.workStreams;
  if (!streams || streams.length === 0) return [];
  const defaultEntry: WorkStreamEntry = {
    id: null,
    name: WORK_STREAM_DEFAULT_NAME,
    color: null,
    activeCount: 0,
    needsYouCount: 0,
    isDefault: true,
  };
  const wanted = filter.trim().toLowerCase();
  const openEntries: WorkStreamEntry[] = streams
    .filter((s) => wanted === "" || s.name.toLowerCase().includes(wanted) || s.id.toLowerCase().includes(wanted))
    .map((s) => ({
      id: s.id,
      name: s.name,
      color: s.color,
      activeCount: s.active,
      needsYouCount: s.needsYou,
      isDefault: false,
    }));
  if (wanted !== "" && openEntries.length === 0 && !WORK_STREAM_DEFAULT_NAME.toLowerCase().includes(wanted)) {
    return [];
  }
  return [defaultEntry, ...openEntries];
}

/* ------------------------------------------------------------------ what stands now */

export function afterWorkSelected(flow: StepFlow): Choices["afterWork"][number] | null {
  const options = afterWorkOptions(flow.facts);
  if (options.length === 0) return null;
  if (flow.afterWork === undefined) return options.find((option) => option.default) ?? options[0]!;
  return options.find((option) => option.value === flow.afterWork) ?? options.find((option) => option.default) ?? options[0]!;
}

export function modelSelected(flow: StepFlow): ModelEntry | null {
  const entries = modelEntries(flow.facts);
  if (entries.length === 0) return null;
  const chosen = flow.model && entries.find((entry) => entry.agent === flow.model!.agent && entry.id === flow.model!.id);
  return chosen ?? entries.find((entry) => entry.isDefault) ?? entries[0]!;
}

/** The effort shown: the one chosen when the standing model offers it, else that model's default. */
export function effortSelected(flow: StepFlow): string | null {
  const entry = modelSelected(flow);
  if (!entry || entry.efforts.length === 0) return null;
  if (flow.effort !== undefined && flow.effort !== null && entry.efforts.includes(flow.effort)) return flow.effort;
  return entry.defaultEffort !== null && entry.efforts.includes(entry.defaultEffort) ? entry.defaultEffort : entry.efforts[0]!;
}

/** The repository standing now among those the filter shows: the one picked, else the first. */
export function repoSelected(flow: StepFlow): RepoEntry | null {
  const shown = repoEntries(flow.facts, flow.filter);
  return shown.find((repo) => repo.path === flow.repo) ?? shown[0] ?? null;
}

/** The repository filed against: the one picked or the default, whatever the filter now hides. */
export function repoChosen(flow: StepFlow): RepoEntry | null {
  const all = repoEntries(flow.facts);
  return all.find((repo) => repo.path === flow.repo) ?? all[0] ?? null;
}

/** The work stream standing now among those the filter shows: the one picked, else Default (or first). */
export function workStreamSelected(flow: StepFlow): WorkStreamEntry | null {
  const shown = workStreamEntries(flow.facts, flow.filter);
  if (shown.length === 0) return null;
  if (flow.workStream === undefined) return shown[0] ?? null;
  return shown.find((entry) => entry.id === flow.workStream) ?? shown[0] ?? null;
}

/** The work stream filed against: the one picked or Default, whatever the filter now hides. */
export function workStreamChosen(flow: StepFlow): WorkStreamEntry | null {
  const all = workStreamEntries(flow.facts);
  if (all.length === 0) return null;
  if (flow.workStream === undefined || flow.workStream === null) return all[0] ?? null;
  return all.find((entry) => entry.id === flow.workStream) ?? all[0] ?? null;
}

/** What is wrong with the repository about to be used, in the sentence the Repo step shows; null when it can be used. */
function repoProblem(flow: StepFlow): string | null {
  const chosen = repoChosen(flow);
  if (chosen === null) return NO_REPOS_LINE;
  return chosen.refusal;
}

/** Whether the chosen After work delivers Live: the only case in which Live delivery's state matters to Enter. */
export function afterWorkNeedsLive(flow: StepFlow): boolean {
  return afterWorkSelected(flow)?.needsLive === true;
}

/** Whether Enter must ask, given Live delivery's state as the daemon holds it now (not as the step opened). */
export function needsLiveAsk(flow: StepFlow, liveEnabled: boolean): boolean {
  return afterWorkNeedsLive(flow) && !liveEnabled;
}

/* ------------------------------------------------------------------ the steps shown */

/** The steps this kind shows, in order. A step with one choice (or none) is skipped; the Prompt always shows. */
export function visibleSteps(flow: StepFlow): StepId[] {
  const facts = flow.facts;
  if (!facts) return [];
  const model = modelSelected(flow);
  const steps: StepId[] = [];
  if (afterWorkOptions(facts).length > 1) steps.push("afterWork");
  if (modelEntries(facts).length > 1 || (model?.efforts.length ?? 0) > 1) steps.push("model");
  // A sole repository is skipped only when it can be used: a refused one stays visible, with its reason.
  const repos = repoEntries(facts);
  if (repos.length !== 1 || repos[0]?.refusal) steps.push("repo");
  if ((facts.choices.workStreams?.length ?? 0) > 0) steps.push("workStream");
  steps.push("prompt");
  return steps;
}

/** A flow for `kind`; `kept` (the same kind's flow Esc brought back to the menu) keeps its choices. */
export function openFlow(kind: TaskKind, options: { from?: number; skipsLauncherFlag?: boolean; kept?: StepFlow } = {}): StepFlow {
  const base: StepFlow = options.kept && options.kept.kind === kind
    ? { ...options.kept, filter: "" }
    : { kind, at: "loading", facts: null, filter: "" };
  const { error: _error, failed: _failed, ...rest } = base;
  const flow: StepFlow = {
    ...rest,
    ...(options.from === undefined ? {} : { from: options.from }),
    ...(options.skipsLauncherFlag ? { skipsLauncherFlag: true } : {}),
  };
  return { ...flow, at: flow.facts ? (visibleSteps(flow)[0] ?? "prompt") : "loading" };
}

const ORDER: readonly StepId[] = ["afterWork", "model", "repo", "workStream", "prompt"];

/**
 * The step to show for a refusal that concerns `step`: that step if it is shown, else the Prompt. A
 * refusal about the repository always lands on Repo, even when it is the only one and the step is
 * skipped, because the daemon's reason (a guarded folder, a grant that failed) is about that choice.
 */
export function landingStep(flow: StepFlow, step: StepId): StepId {
  return step === "repo" || visibleSteps(flow).includes(step) ? step : "prompt";
}

/** The shown step after `at`, or before it: by the steps' own order, so a Repo step that is not in the run still has neighbours. */
function neighbour(flow: StepFlow, at: StepId, direction: 1 | -1): StepId | undefined {
  const here = ORDER.indexOf(at);
  const shown = visibleSteps(flow).filter((id) => (direction === 1 ? ORDER.indexOf(id) > here : ORDER.indexOf(id) < here));
  return direction === 1 ? shown[0] : shown[shown.length - 1];
}

/* ------------------------------------------------------------------ events */

export type StepEvent =
  | { type: "loaded"; choices: Choices; repos: Repos }
  | { type: "loadFailed"; line: string }
  /** Up or down: the highlighted row of the step moves, wrapping. */
  | { type: "move"; delta: 1 | -1 }
  /** Left or right on the Model step: the Effort level moves, wrapping. */
  | { type: "effort"; delta: 1 | -1 }
  /** A row pressed with the mouse: it becomes the choice without leaving the step. */
  | { type: "pickAt"; index: number }
  /** A character typed on the Repo step. */
  | { type: "type"; text: string }
  | { type: "backspace" }
  /** Enter: accept the step and go to the next one shown. */
  | { type: "accept" }
  /** Tab: accept this step and go to the Prompt, the steps between taking what they hold. */
  | { type: "jump" }
  /** Esc: back one step, keeping the choices; from the first step, back to Task type. */
  | { type: "back" };

export type Advance = { flow: StepFlow; exit?: undefined } | { flow: StepFlow; exit: "menu" };

const wrap = (index: number, delta: number, count: number): number => (index + delta + count) % count;

function withChoice(flow: StepFlow, change: Partial<StepFlow>): StepFlow {
  const { error: _error, ...rest } = flow;
  return { ...rest, ...change };
}

/** The flow after `event`. `exit: "menu"` says Esc went back past the first step. */
export function advance(flow: StepFlow, event: StepEvent): Advance {
  switch (event.type) {
    case "loaded": {
      if (flow.at !== "loading") return { flow: { ...flow, facts: { choices: event.choices, repos: event.repos } } };
      const loaded: StepFlow = { ...flow, facts: { choices: event.choices, repos: event.repos } };
      const { failed: _failed, ...rest } = loaded;
      return { flow: { ...rest, at: visibleSteps(rest)[0] ?? "prompt" } };
    }
    case "loadFailed":
      return { flow: { ...flow, failed: event.line } };
    case "move":
    case "pickAt":
      return { flow: moveRow(flow, event) };
    case "effort": {
      if (flow.at !== "model") return { flow };
      const entry = modelSelected(flow);
      if (!entry || entry.efforts.length < 2) return { flow };
      const at = Math.max(0, entry.efforts.indexOf(effortSelected(flow) ?? ""));
      return { flow: withChoice(flow, { effort: entry.efforts[wrap(at, event.delta, entry.efforts.length)]! }) };
    }
    case "type": {
      if (flow.at !== "repo" && flow.at !== "workStream") return { flow };
      return { flow: refilter(flow, flow.filter + event.text) };
    }
    case "backspace": {
      if ((flow.at !== "repo" && flow.at !== "workStream") || flow.filter === "") return { flow };
      return { flow: refilter(flow, flow.filter.slice(0, -1)) };
    }
    case "accept":
      return { flow: leave(flow, false) };
    case "jump":
      return { flow: leave(flow, true) };
    case "back": {
      if (flow.at === "loading") return { flow, exit: "menu" };
      const before = neighbour(flow, flow.at, -1);
      const { error: _error, ...rest } = flow;
      return before === undefined ? { flow: { ...rest, filter: "" }, exit: "menu" } : { flow: { ...rest, filter: "", at: before } };
    }
  }
}

/** A filter change: the highlight goes to the first matching row so Enter takes what matched. */
function refilter(flow: StepFlow, filter: string): StepFlow {
  if (flow.at === "workStream") {
    const shown = workStreamEntries(flow.facts, filter);
    // When typing a filter, highlight the first matching named stream (keeping Default visible above it);
    // when the filter is cleared, return to Default.
    const first = filter.trim() !== ""
      ? (shown.find((entry) => !entry.isDefault) ?? shown[0])
      : shown[0];
    const { error: _error, workStream: _ws, ...rest } = flow;
    return {
      ...rest,
      filter,
      ...(first !== undefined ? { workStream: first.id } : flow.workStream === undefined ? {} : { workStream: flow.workStream }),
    };
  }
  const first = repoEntries(flow.facts, filter)[0];
  const { error: _error, repo: _repo, ...rest } = flow;
  return { ...rest, filter, ...(first ? { repo: first.path } : flow.repo === undefined ? {} : { repo: flow.repo }) };
}

function moveRow(flow: StepFlow, event: { type: "move"; delta: 1 | -1 } | { type: "pickAt"; index: number }): StepFlow {
  const to = (count: number, at: number): number => (event.type === "move" ? wrap(at, event.delta, count) : event.index);
  switch (flow.at) {
    case "afterWork": {
      const options = afterWorkOptions(flow.facts);
      const at = options.findIndex((option) => option.value === afterWorkSelected(flow)?.value);
      const next = options[to(options.length, at)];
      return next ? withChoice(flow, { afterWork: next.value }) : flow;
    }
    case "model": {
      const entries = modelEntries(flow.facts);
      const standing = modelSelected(flow);
      const at = entries.findIndex((entry) => entry === standing || (entry.agent === standing?.agent && entry.id === standing?.id));
      const next = entries[to(entries.length, at)];
      if (!next) return flow;
      // Changing the model resets Effort to the new model's default.
      const { effort: _effort, ...rest } = flow;
      return withChoice(rest, { model: { agent: next.agent, id: next.id } });
    }
    case "repo": {
      const shown = repoEntries(flow.facts, flow.filter);
      const at = shown.findIndex((repo) => repo.path === repoSelected(flow)?.path);
      const next = shown[to(shown.length, at)];
      return next ? withChoice(flow, { repo: next.path }) : flow;
    }
    case "workStream": {
      const shown = workStreamEntries(flow.facts, flow.filter);
      const standing = workStreamSelected(flow);
      const at = shown.findIndex((entry) => entry.id === standing?.id);
      const next = shown[to(shown.length, at)];
      return next ? withChoice(flow, { workStream: next.id }) : flow;
    }
    default:
      return flow;
  }
}

/** Enter or Tab: the step is accepted and the next is shown; Tab goes on to the Prompt. */
function leave(flow: StepFlow, toPrompt: boolean): StepFlow {
  if (flow.at === "loading" || flow.at === "prompt") return flow;
  const here = flow.at;
  if (flow.at === "repo") {
    // The highlighted repository is the choice; one that cannot be used stays on the step with the reason.
    const picked = repoSelected(flow);
    if (picked === null) return withChoice(flow, { error: flow.filter === "" ? NO_REPOS_LINE : NO_MATCH_LINE });
    if (picked.refusal !== null) return withChoice(flow, { repo: picked.path, error: picked.refusal });
    flow = withChoice(flow, { repo: picked.path });
  } else if (flow.at === "workStream") {
    const picked = workStreamSelected(flow);
    if (picked === null) return withChoice(flow, { error: NO_STREAM_MATCH_LINE });
    flow = withChoice(flow, { workStream: picked.id });
  }
  const accepted: StepFlow = { ...withChoice(flow, {}), filter: "" };
  if (!toPrompt) return { ...accepted, at: neighbour(accepted, here, 1) ?? "prompt" };
  // Tab leaves the steps after this one on what they hold; a repository that cannot be used still stops it.
  const problem = repoProblem(accepted);
  return problem === null ? { ...accepted, at: "prompt" } : { ...accepted, at: "repo", error: problem };
}

/* ------------------------------------------------------------------ the request */

/**
 * The `POST /dispatch/run` body for the choices shown, or `null` while there is no repository to name.
 * Every choice on screen is sent as shown, so the daemon runs exactly what the person saw: After work
 * only for a kind that takes one, the agent and model of the standing Model row, and its Effort.
 */
export function runRequest(flow: StepFlow, words: string, when: "now" | "backlog", sessionId: string): RunRequest | null {
  const repo = repoChosen(flow);
  if (repo === null) return null;
  const afterWork = afterWorkSelected(flow);
  const model = modelSelected(flow);
  const effort = effortSelected(flow);
  const workStream = workStreamChosen(flow);
  return {
    prompt: words,
    repo: repo.path,
    kind: flow.kind,
    ...(afterWork === null ? {} : { workflowId: afterWork.value }),
    ...(model === null ? {} : { agent: model.agent }),
    ...(model === null || model.id === null ? {} : { model: model.id }),
    ...(effort === null ? {} : { effort }),
    ...(workStream !== null && workStream.id !== null ? { workStream: workStream.id } : {}),
    ...(when === "backlog" ? { shelve: true } : {}),
    sessionId,
  };
}

/**
 * The step a daemon refusal concerns, read from its sentence: a trust refusal (it carries a `fix`) is
 * about the repository, After work and model refusals name those words, and anything else is about the
 * prompt. The sentence itself is shown as the daemon wrote it.
 */
export function concernedStep(refusal: { message: string; fix?: string }): StepId {
  if (refusal.fix !== undefined) return "repo";
  const said = refusal.message.toLowerCase();
  if (/after work|workflow/u.test(said)) return "afterWork";
  if (/model|effort|agent|harness|provider/u.test(said)) return "model";
  if (/work stream|stream/u.test(said)) return "workStream";
  if (/repo|trust|folder|allowlist|checkout|worktree/u.test(said)) return "repo";
  return "prompt";
}
