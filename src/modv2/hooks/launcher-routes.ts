import type { HomeDispatchDraftSummary, HomeDispatchOptionsResponse } from "@shared/home-dispatch.ts";
import { launcherKindLabel } from "@shared/launcher-menu.ts";
import type { AgentType, TaskKind } from "@shared/types.ts";
import { filedButNotStarted, isNoSuchDraft, isRepoSelectorRefusal, unreachableLine } from "../../mod/flows/dispatch.ts";
import { confirmDraft, createDraft, fetchOptions, updateDraft, type FlowSession, type Outcome } from "../../mod/flows/routes.ts";
import type { DaemonFetcher } from "./daemon.ts";
import type { TaskProposal } from "./launcher-model.ts";

/**
 * The launcher's two daemon calls: what the chip and the picker may offer for a kind, and filing a
 * task in one pass (create the draft with its description, then confirm it). Both go through v1's
 * route helpers, so the daemon's refusal sentences reach the person as written.
 */

export interface PickOption {
  value: string;
  label: string;
}

/** What the chip shows and the picker offers for one kind, as the daemon built it. */
export interface ChipFacts {
  /** The kind's After work choices, its default first; empty when the kind has none to choose. */
  afterWork: PickOption[];
  /** Repositories to choose from; empty when the session is inside one (the daemon resolves it). */
  repos: PickOption[];
  /** The agents that can run the task, the kind's own first; empty until the daemon says. */
  agents: PickOption[];
  /** The listed agent's models, Default (no pin) first; empty until the daemon says. */
  models: PickOption[];
}

export const NO_FACTS: ChipFacts = { afterWork: [], repos: [], agents: [], models: [] };

/** The options for every field after a question's pages, flattened by id in the daemon's order. */
export function chipFactsFrom(response: HomeDispatchOptionsResponse): ChipFacts {
  const optionsOf = (id: "after-work" | "repo" | "agent" | "model"): PickOption[] =>
    response.questions
      .filter((question) => question.id === id)
      .flatMap((question) => question.options)
      .filter((option) => option.value !== "more" && option.value !== "other")
      .map((option) => ({ value: option.value, label: option.label }));
  return { afterWork: optionsOf("after-work"), repos: optionsOf("repo"), agents: optionsOf("agent"), models: optionsOf("model") };
}

/** What the daemon offers for a kind, with `agent`'s models (the kind's own agent's without one), or `null` when it could not say. */
export async function fetchChipFacts(fetcher: DaemonFetcher, session: FlowSession, kind: TaskKind, agent?: AgentType): Promise<ChipFacts | null> {
  const answer = await fetchOptions(fetcher, session, { entry: "command", kind, ...(agent === undefined ? {} : { agent }) });
  return answer.ok ? chipFactsFrom(answer.value) : null;
}

/** The chip's facts: none while the daemon cannot say, so the chip shows what it knows. */
export async function loadChipFacts(fetcher: DaemonFetcher, session: FlowSession, kind: TaskKind, agent?: AgentType): Promise<ChipFacts> {
  return (await fetchChipFacts(fetcher, session, kind, agent)) ?? NO_FACTS;
}

/**
 * Said to Claude when the daemon could not list a kind's choices: a summary without them would name
 * the wrong After work, so nothing is proposed.
 */
export const OPTIONS_UNAVAILABLE = "Mission Control did not answer with this task's choices, so nothing was proposed or created. Tell the person, and try again in a moment.";

const baseName = (path: string): string => path.split("/").filter(Boolean).at(-1) ?? path;

/** The receipt the toast shows and Claude is told. It names the task by what it is, never by its id. */
export function receiptLine(started: boolean, what: { title?: string; kind: TaskKind; repoRoot: string }): string {
  const verb = started ? "Started" : "Saved to the backlog";
  const where = `${launcherKindLabel(what.kind)} in ${baseName(what.repoRoot)}`;
  return what.title ? `${verb} "${what.title}": ${where}.` : `${verb}: ${where}.`;
}

/**
 * What the chip says while the daemon confirms the draft it now holds: the task by what it is, never
 * by its id, as the receipt will name it.
 */
export function progressLine(when: TaskProposal["when"], what: { title?: string; kind: TaskKind; repoRoot: string }): string {
  const named = what.title ? `"${what.title}"` : `${launcherKindLabel(what.kind)} in ${baseName(what.repoRoot)}`;
  return when === "now" ? `Starting ${named}…` : `Saving ${named} to the backlog…`;
}

/** A refusal carries `draftId` when the daemon kept the draft for a retry with another repository. */
export type Filed = { ok: true; line: string } | { ok: false; line: string; draftId?: string };

export const NEEDS_REPO_LINE = "This task needs a repo. Press Tab to choose or type one.";
/** The same refusal said to Claude, which has no Tab to press: it asks the person instead. */
export const NEEDS_REPO_TOOL_LINE = "This task needs a repo. Nothing was created. Ask the person which repository, then make the first call again with `repo`.";

/**
 * Who reads a refusal: the person at the chip, told which key retries, or Claude after a confirmed
 * `start_dispatch` call, told what to ask the person.
 */
export type RefusalAudience = "chip" | "tool";

type Failure = Extract<Outcome<unknown>, { ok: false }>;

/** A refusal about the repository: missing, unknown, not a repository, or matching several. */
export function isRepoRefusal(outcome: Failure): boolean {
  return outcome.kind === "refused" && (outcome.error === "the task needs a repo" || isRepoSelectorRefusal(outcome));
}

function refusal(outcome: Failure, audience: RefusalAudience): string {
  if (outcome.kind !== "refused") return unreachableLine(outcome);
  if (outcome.error === "the task needs a repo") return audience === "chip" ? NEEDS_REPO_LINE : NEEDS_REPO_TOOL_LINE;
  if (!isRepoSelectorRefusal(outcome)) return unreachableLine(outcome);
  return audience === "chip"
    ? `${outcome.error}. Press Tab to type another repo.`
    : `${outcome.error}. Nothing was created. Ask the person which repository, then make the first call again with \`repo\`.`;
}

/**
 * The draft to confirm: `draftId` (kept from a refusal about its repository) is updated in place with
 * every field, as v1 completes a waiting draft; without one, or once the daemon has let it go, a new
 * draft is created. A refusal of the update keeps the draft for the next retry.
 */
async function draftFor(fetcher: DaemonFetcher, session: FlowSession, task: TaskProposal, words: string, draftId: string | undefined): Promise<Outcome<HomeDispatchDraftSummary> & { kept?: string }> {
  const fields = {
    kind: task.kind,
    words,
    ...(task.context === undefined ? {} : { context: task.context }),
    ...(task.repo === null ? {} : { repo: task.repo }),
    ...(task.afterWork === null ? {} : { workflowId: task.afterWork }),
    ...(task.agent === undefined ? {} : { agent: task.agent }),
  };
  if (draftId !== undefined) {
    // The kept draft may hold a model the person has since set back to Default, so the update says so.
    const updated = await updateDraft(fetcher, session, draftId, { ...fields, model: task.model ?? null });
    if (updated.ok || !isNoSuchDraft(updated)) return updated.ok ? updated : { ...updated, kept: draftId };
  }
  return createDraft(fetcher, session, { ...fields, intent: task.when, ...(task.model === undefined ? {} : { model: task.model }) });
}

/**
 * Creates (or updates) the draft with its description and confirms it as `task.when` says.
 * `onProgress` hears `progressLine` once the daemon holds the draft, before it is confirmed.
 * `audience` words a refusal for whoever retries it.
 */
export async function fileTask(
  fetcher: DaemonFetcher,
  session: FlowSession,
  task: TaskProposal,
  words: string,
  draftId?: string,
  onProgress: (line: string) => void = () => undefined,
  audience: RefusalAudience = "chip",
): Promise<Filed> {
  const drafted = await draftFor(fetcher, session, task, words, draftId);
  if (!drafted.ok) return { ok: false, line: refusal(drafted, audience), ...(drafted.kept === undefined ? {} : { draftId: drafted.kept }) };
  const summary = drafted.value;
  const what = { ...(task.title === undefined ? {} : { title: task.title }), kind: summary.kind, repoRoot: summary.repoRoot };
  onProgress(progressLine(task.when, what));
  const confirmed = await confirmDraft(fetcher, session, summary.draftId, task.when === "now" ? "start" : "backlog");
  if (confirmed.ok) return { ok: true, line: receiptLine(confirmed.value.started, what) };
  // The daemon filed the task but could not start it: it exists, shelved, so this is a receipt too.
  if (filedButNotStarted(confirmed) !== null && confirmed.kind === "refused") {
    return { ok: true, line: `${receiptLine(false, what)} It did not start: ${confirmed.error}` };
  }
  // A refusal about the repository keeps the draft, so the retry with another one updates it in place.
  if (isRepoRefusal(confirmed)) return { ok: false, line: refusal(confirmed, audience), draftId: summary.draftId };
  // Nothing was filed: the draft is dropped so a retry starts clean. Best effort; it expires anyway.
  await confirmDraft(fetcher, session, summary.draftId, "cancel").catch(() => undefined);
  return { ok: false, line: refusal(confirmed, audience) };
}
