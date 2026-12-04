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
  /** The agents the task may run on, and the one it gets unless another is picked; empty from an older daemon. */
  agents: PickOption[];
  defaultAgent: AgentType | null;
}

export const NO_FACTS: ChipFacts = { afterWork: [], repos: [], agents: [], defaultAgent: null };

/** The options for every field after a question's pages, flattened by id in the daemon's order. */
export function chipFactsFrom(response: HomeDispatchOptionsResponse): ChipFacts {
  const optionsOf = (id: "after-work" | "repo"): PickOption[] =>
    response.questions
      .filter((question) => question.id === id)
      .flatMap((question) => question.options)
      .filter((option) => option.value !== "more" && option.value !== "other")
      .map((option) => ({ value: option.value, label: option.label }));
  return {
    afterWork: optionsOf("after-work"),
    repos: optionsOf("repo"),
    agents: response.agents?.options.map((option) => ({ value: option.value, label: option.label })) ?? [],
    defaultAgent: response.agents?.default ?? null,
  };
}

export async function loadChipFacts(fetcher: DaemonFetcher, session: FlowSession, kind: TaskKind): Promise<ChipFacts> {
  const answer = await fetchOptions(fetcher, session, { entry: "command", kind });
  return answer.ok ? chipFactsFrom(answer.value) : NO_FACTS;
}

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

type Failure = Extract<Outcome<unknown>, { ok: false }>;

/** A refusal about the repository: missing, unknown, not a repository, or matching several. */
export function isRepoRefusal(outcome: Failure): boolean {
  return outcome.kind === "refused" && (outcome.error === "the task needs a repo" || isRepoSelectorRefusal(outcome));
}

function refusal(outcome: Failure): string {
  if (outcome.kind !== "refused") return unreachableLine(outcome);
  if (outcome.error === "the task needs a repo") return NEEDS_REPO_LINE;
  return isRepoSelectorRefusal(outcome) ? `${outcome.error}. Press Tab to type another repo.` : unreachableLine(outcome);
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
    ...(task.agent ? { agent: task.agent } : {}),
    ...(task.afterWork === null ? {} : { workflowId: task.afterWork }),
  };
  if (draftId !== undefined) {
    const updated = await updateDraft(fetcher, session, draftId, fields);
    if (updated.ok || !isNoSuchDraft(updated)) return updated.ok ? updated : { ...updated, kept: draftId };
  }
  return createDraft(fetcher, session, { ...fields, intent: task.when });
}

/**
 * Creates (or updates) the draft with its description and confirms it as `task.when` says.
 * `onProgress` hears `progressLine` once the daemon holds the draft, before it is confirmed.
 */
export async function fileTask(
  fetcher: DaemonFetcher,
  session: FlowSession,
  task: TaskProposal,
  words: string,
  draftId?: string,
  onProgress: (line: string) => void = () => undefined,
): Promise<Filed> {
  const drafted = await draftFor(fetcher, session, task, words, draftId);
  if (!drafted.ok) return { ok: false, line: refusal(drafted), ...(drafted.kept === undefined ? {} : { draftId: drafted.kept }) };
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
  if (isRepoRefusal(confirmed)) return { ok: false, line: refusal(confirmed), draftId: summary.draftId };
  // Nothing was filed: the draft is dropped so a retry starts clean. Best effort; it expires anyway.
  await confirmDraft(fetcher, session, summary.draftId, "cancel").catch(() => undefined);
  return { ok: false, line: refusal(confirmed) };
}
