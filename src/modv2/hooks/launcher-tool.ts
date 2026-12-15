import { HOME_DISPATCH_OFFERED_KINDS, recommendKind } from "@shared/dispatch-options.ts";
import type { DispatchIntent } from "@shared/home-dispatch.ts";
import { LAUNCHER_AGENTS, agentLabel, launcherModels, resolveNamedAgent, resolveNamedModel } from "@shared/launcher-choices.ts";
import { launcherKindLabel } from "@shared/launcher-menu.ts";
import { DEFAULT_TASK_KIND, type AgentType, type TaskKind } from "@shared/types.ts";
import type { TaskProposal } from "./launcher-model.ts";
import { effectiveAgent } from "./launcher-slots.ts";
import type { ChipFacts, PickOption } from "./launcher-routes.ts";

/**
 * The `start_dispatch` tool for modv2, in two calls. The first proposes: it files nothing and
 * answers with what the task would be (kind, repository, After work and its default, when), which
 * Claude tells the person before waiting for their reply. The second, carrying the confirmation code
 * the first gave, files it. Neither call waits on the person: the engine ends a `tool.run` hook that
 * holds a call past its budget, so the conversation itself is the confirmation. The wiring refuses a
 * confirm until the person has submitted a prompt since the proposal (`confirmRefusal`).
 * Pure, so a test can pin what the model is promised.
 */

export const LAUNCHER_TOOL = "start_dispatch";

export const LAUNCHER_TOOL_DESCRIPTION = [
  "Propose a Mission Control task to the person, and file it once they confirm. It takes two calls.",
  "Call it only when the person asks, in any words, to run, start, send, ship, scout, dispatch or delegate something in Mission Control, or to save or queue it to Mission Control's backlog. Never offer it unprompted. Do not call it when Mission Control is only the subject of the work, such as designing, changing or discussing Mission Control itself.",
  "First call: pass what the task should do as `brief`. It becomes the task's description, so it must be the work itself. When the person describes the work, use their own words unchanged. When their words are only a go-ahead (\"go ahead\", \"yes, run it\"), write a summary of what was agreed in the conversation instead, so the task reads as the spec and not as the approval. Put supporting detail (what \"this\" means, files, errors, decisions so far) in `context`. Never put secrets in `brief` or `context`, including ones raised while the work was agreed: leave them out of the summary.",
  "Give a short `title` of at most eight words.",
  "Set `kind` to the kind that fits best: ship (deliver a change as a pull request), bugfix (fix a bug), plan (a reviewed plan), scout (investigate and report, no code change) or document (update documentation).",
  "Set `intent` to `backlog` only when the person asked to save or queue it; otherwise `now`. Pass `repo` only when the person named one, as a folder name or a path. Pass `afterWork` only when the person chose one.",
  "Pass `agent` (Claude Code or Codex) and `model` only when the person named them; otherwise leave both out and the kind's own agent and its default model run. A model belongs to one agent, and a name that does not is refused with the valid choices.",
  "The first call creates nothing. It answers with the task's kind, repository, After work (the workflow that reviews the work, with the kind's default and the other choices) and when it starts, and a confirmation code. Tell the person that summary in one or two lines, ask whether to go ahead or change anything, and end your turn to wait for their reply.",
  "When they approve it, call again with only `confirm` set to the code. When they change anything, make the first call again with the changes and ask them again. Never confirm without their reply.",
  "If neither the words nor the conversation say what the task should do, ask the person one question before the first call.",
  "The confirmed call answers with one line: what was started or saved, or why it could not be. Tell the person nothing more about it, and go straight back to the work in progress without changing the session's files, branch or working folder. If either call fails, tell the person; never create the task another way.",
].join(" ");

export const LAUNCHER_TOOL_SCHEMA = {
  type: "object",
  properties: {
    brief: { type: "string", description: "First call: what the task should do. The person's own words when they describe the work; a summary of what was agreed in the conversation when their words are only a go-ahead (\"go ahead\", \"yes, run it\")." },
    context: { type: "string", description: "First call: supporting detail the brief points to in the conversation (files, errors, decisions so far)." },
    title: { type: "string", description: "First call: a short title, at most eight words." },
    kind: { type: "string", enum: [...HOME_DISPATCH_OFFERED_KINDS] },
    intent: { type: "string", enum: ["now", "backlog"] },
    repo: { type: "string", description: "Only when the person named a repository: a folder name or a path." },
    afterWork: { type: "string", description: "Only when the person chose one: an After work choice the first call listed, by name, or `none`." },
    agent: { type: "string", description: "Only when the person named one: Claude Code or Codex, as the first call's refusal lists them." },
    model: { type: "string", description: "Only when the person named one: a model of that agent by name, or `Default`." },
    confirm: { type: "string", description: "Second call only, after the person approved: the confirmation code the first call gave." },
  },
} as const;

export const NEEDS_BRIEF = "start_dispatch needs a brief: what the task should do.";

const text = (value: unknown): string | undefined => (typeof value === "string" && value.trim() !== "" ? value.trim() : undefined);

/**
 * The kind proposed: the one named when the launcher offers it, else the recommendation, else the
 * default. `/mission-dispatch` with a brief and no kind picks its chip the same way.
 */
export function kindFor(named: unknown, words: string): TaskKind {
  const offered = HOME_DISPATCH_OFFERED_KINDS.find((kind) => kind === named);
  if (offered) return offered;
  const recommended = recommendKind(words);
  return recommended && HOME_DISPATCH_OFFERED_KINDS.includes(recommended) ? recommended : DEFAULT_TASK_KIND;
}

/** The confirmation code a call carries, or `undefined` for a first call. */
export function confirmCodeFrom(input: Record<string, unknown>): string | undefined {
  return text(input.confirm);
}

/**
 * The proposal from a first call's input, or `null` with no brief. The words are kept as typed.
 * After work is left to the kind's default here; `resolveAfterWork` matches a named one against
 * the choices the daemon offers.
 */
export function proposalFrom(input: Record<string, unknown>): TaskProposal | null {
  const words = typeof input.brief === "string" && input.brief.trim() !== "" ? input.brief : undefined;
  if (words === undefined) return null;
  const context = text(input.context);
  const title = text(input.title);
  const when: DispatchIntent = input.intent === "backlog" ? "backlog" : "now";
  return {
    kind: kindFor(input.kind, context ? `${words} ${context}` : words),
    repo: text(input.repo) ?? null,
    afterWork: null,
    when,
    words,
    ...(title === undefined ? {} : { title }),
    ...(context === undefined ? {} : { context }),
  };
}

/**
 * The After work Claude named, matched by id or by name (case aside) against the kind's choices:
 * `{ afterWork: null }` keeps the default when none was named, and an unknown name is refused with
 * the choices so Claude can ask again.
 */
export function resolveAfterWork(named: unknown, kind: TaskKind, facts: ChipFacts): { afterWork: string | null } | { refusal: string } {
  const wanted = text(named);
  if (wanted === undefined) return { afterWork: null };
  const lower = wanted.toLowerCase();
  const match = facts.afterWork.find((option) => option.value === wanted || option.label.toLowerCase() === lower);
  if (match) return { afterWork: match.value };
  const choices = facts.afterWork.map((option) => option.label).join(", ");
  return { refusal: `"${wanted}" is not an After work choice for ${launcherKindLabel(kind)}${choices ? `. The choices are: ${choices}` : ", which has none to choose"}. Nothing was created.` };
}

/**
 * The agent and model Claude named, checked against what the chip offers: the agents that can run
 * the kind now and the agent's catalog. Naming neither keeps the kind's own agent and default model.
 * A choice that is not offered is refused with the valid ones, before any proposal exists.
 */
export function resolveLaunchPick(agent: unknown, model: unknown, facts: ChipFacts): { agent: AgentType | null; model: string | null } | { refusal: string } {
  const namedAgent = text(agent);
  const namedModel = text(model);
  if (namedAgent === undefined && namedModel === undefined) return { agent: null, model: null };
  // A kind whose own agent the chip never offers (Pi) is configured, so it can run: a model alone is checked
  // against it and filed with no agent named, which keeps the kind on that agent.
  if (namedAgent === undefined && facts.kindAgent !== undefined && !(LAUNCHER_AGENTS as readonly string[]).includes(facts.kindAgent)) {
    const own = resolveNamedModel(namedModel ?? "", facts.kindAgent);
    return "refusal" in own ? own : { agent: null, model: own.model };
  }
  const offered = facts.agents ?? [];
  if (offered.length === 0) return { refusal: "Mission Control did not say which agents can run this task, so nothing was proposed or created. Tell the person, and try again in a moment." };
  // With no agent named, the kind's own agent: the one a model must be valid for.
  let chosen = offered.find((choice) => choice.value === facts.kindAgent) ?? offered[0]!;
  if (namedAgent !== undefined) {
    const found = resolveNamedAgent(namedAgent, offered);
    if ("refusal" in found) return found;
    chosen = found;
  }
  if (namedModel === undefined) return { agent: namedAgent === undefined ? null : chosen.value, model: null };
  const found = resolveNamedModel(namedModel, chosen.value);
  if ("refusal" in found) return found;
  // The agent the model was checked against is filed with it, so the daemon checks the same pair.
  return { agent: chosen.value, model: found.model };
}

/** The Agent and Model lines of the summary, only when Claude named either: what runs, as the chip would show it. */
function launchParts(task: TaskProposal, facts: ChipFacts): string[] {
  if (!task.agent && !task.model) return [];
  const agent = effectiveAgent(task, facts);
  const defaultModel = facts.agents?.find((offered) => offered.value === agent)?.defaultModel ?? null;
  const model = task.model ? (launcherModelLabel(agent, task.model)) : defaultModel ? `Default (${defaultModel})` : "Default";
  return [`Agent: ${agent ? agentLabel(agent) : "the kind's own"}${task.agent ? "" : " (the default)"}`, `Model: ${model}`];
}

function launcherModelLabel(agent: AgentType | null, id: string): string {
  return (agent ? launcherModels(agent).find((choice) => choice.value === id)?.label : undefined) ?? id;
}

const labelOf = (options: readonly PickOption[], value: string): string => options.find((option) => option.value === value)?.label ?? value;

/** The After work line of the summary: what runs, whether it is the kind's default, and what else could. */
function afterWorkPart(task: TaskProposal, facts: ChipFacts): string {
  if (facts.afterWork.length === 0) return "After work: none for this kind";
  const [standard] = facts.afterWork;
  const chosen = task.afterWork ?? standard!.value;
  const others = facts.afterWork.filter((option) => option.value !== chosen).map((option) => option.label);
  const name = labelOf(facts.afterWork, chosen);
  const tag = chosen === standard!.value ? ` (the default for ${task.kind})` : "";
  return `After work: ${name}${tag}${others.length > 0 ? `; other choices: ${others.join(", ")}` : ""}`;
}

/** How a first call's answer opens, which also tells the tool-call card that a resumed row is a proposal. */
export const PROPOSAL_PREFIX = "Not created yet.";

/** The repository a proposal would file to: the one named, else the session's own, else `null`. */
export function proposalRepo(task: TaskProposal, facts: ChipFacts, repoName: string | null): string | null {
  return task.repo === null ? repoName : labelOf(facts.repos, task.repo);
}

/** The After work a proposal would run, by name, or `null` when its kind has none. The tool-call card shows it. */
export function proposalAfterWork(task: TaskProposal, facts: ChipFacts): string | null {
  const [standard] = facts.afterWork;
  return standard === undefined ? null : labelOf(facts.afterWork, task.afterWork ?? standard.value);
}

/**
 * What the first call answers: the task as it would be filed, for Claude to tell the person, and
 * the code that files it. Repository falls back to the session's own; outside one it asks for one.
 */
export function confirmationText(task: TaskProposal, facts: ChipFacts, repoName: string | null, code: string): string {
  const repo = proposalRepo(task, facts, repoName);
  const repoPart = repo === null
    ? `Repo: none chosen; ask which one${facts.repos.length > 0 ? ` (${facts.repos.map((option) => option.label).join(", ")})` : ""}`
    : `Repo: ${repo}`;
  const lines = [
    `${PROPOSAL_PREFIX} Tell the person this and ask them to go ahead or change it, then wait for their reply:`,
    `Kind: ${launcherKindLabel(task.kind)} (${task.kind})`,
    repoPart,
    afterWorkPart(task, facts),
    ...launchParts(task, facts),
    `When: ${task.when === "backlog" ? "save to the backlog" : "start now"}`,
    ...(task.title === undefined ? [] : [`Title: ${task.title}`]),
    `When they approve, call start_dispatch with only confirm: "${code}".`,
  ];
  return lines.join("\n");
}

/** A proposal Claude has put to the person and not yet filed. */
export interface PendingProposal {
  code: string;
  task: TaskProposal;
  /** The person submitted a prompt after the proposal was made: their reply to it. */
  replied: boolean;
}

/** The parts of a `prompt.submit` that say who sent it. */
export interface SubmittedPrompt {
  command?: unknown;
  isMeta?: true;
  origin?: { kind: string };
}

/**
 * Whether a submitted prompt is the person's own message, which counts as their reply to a proposal:
 * typed at the terminal or sent through Remote Control. A slash command, a prompt the person does not
 * see as typed, and one a notification, a peer or a plugin delivered are not.
 */
export function isPersonReply(prompt: SubmittedPrompt): boolean {
  if (prompt.command || prompt.isMeta) return false;
  return prompt.origin?.kind === "composer" || prompt.origin?.kind === "bridge";
}

export const CONFIRM_UNKNOWN = "That confirmation code is not the latest proposal. Make the first call again and ask the person to confirm it. Nothing was created.";
export const CONFIRM_TOO_SOON = "The person has not replied to the proposal yet. Tell them the summary, ask them to go ahead or change it, and confirm only after they reply. Nothing was created.";

/**
 * Why a confirm may not file, or `null` when it may: the code must name the latest proposal, and the
 * person must have replied since it was made. The reply is the confirmation, so a confirm in the same
 * turn as its proposal is refused: Claude cannot approve its own proposal. `workflow_fix` applies the
 * same rule, saying `nothing` was run instead of created.
 */
export function confirmRefusal(pending: Pick<PendingProposal, "code" | "replied"> | null, code: string, nothing = "created"): string | null {
  const worded = (line: string): string => (nothing === "created" ? line : line.replace("Nothing was created.", `Nothing was ${nothing}.`));
  if (pending === null || pending.code !== code) return worded(CONFIRM_UNKNOWN);
  if (!pending.replied) return worded(CONFIRM_TOO_SOON);
  return null;
}
