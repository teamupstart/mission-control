import type { HomeDispatchOptionsResponse } from "@shared/home-dispatch.ts";
import { launcherKindLabel } from "@shared/launcher-menu.ts";
import type { TaskKind } from "@shared/types.ts";
import { filedButNotStarted, unreachableLine } from "../../mod/flows/dispatch.ts";
import { confirmDraft, createDraft, fetchOptions, type FlowSession, type Outcome } from "../../mod/flows/routes.ts";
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
}

export const NO_FACTS: ChipFacts = { afterWork: [], repos: [] };

/** The options for every field after a question's pages, flattened by id in the daemon's order. */
export function chipFactsFrom(response: HomeDispatchOptionsResponse): ChipFacts {
  const optionsOf = (id: "after-work" | "repo"): PickOption[] =>
    response.questions
      .filter((question) => question.id === id)
      .flatMap((question) => question.options)
      .filter((option) => option.value !== "more" && option.value !== "other")
      .map((option) => ({ value: option.value, label: option.label }));
  return { afterWork: optionsOf("after-work"), repos: optionsOf("repo") };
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

export type Filed = { ok: true; line: string } | { ok: false; line: string };

const refusal = (outcome: Extract<Outcome<unknown>, { ok: false }>): string =>
  outcome.kind === "refused" && outcome.error === "the task needs a repo"
    ? "This task needs a repo. Press Tab to choose one."
    : unreachableLine(outcome);

/** Creates the draft with its description and confirms it as `task.when` says. */
export async function fileTask(fetcher: DaemonFetcher, session: FlowSession, task: TaskProposal, words: string): Promise<Filed> {
  const created = await createDraft(fetcher, session, {
    kind: task.kind,
    words,
    intent: task.when,
    ...(task.context === undefined ? {} : { context: task.context }),
    ...(task.repo === null ? {} : { repo: task.repo }),
    ...(task.afterWork === null ? {} : { workflowId: task.afterWork }),
  });
  if (!created.ok) return { ok: false, line: refusal(created) };
  const summary = created.value;
  const confirmed = await confirmDraft(fetcher, session, summary.draftId, task.when === "now" ? "start" : "backlog");
  const what = { ...(task.title === undefined ? {} : { title: task.title }), kind: summary.kind, repoRoot: summary.repoRoot };
  if (confirmed.ok) return { ok: true, line: receiptLine(confirmed.value.started, what) };
  // The daemon filed the task but could not start it: it exists, shelved, so this is a receipt too.
  if (filedButNotStarted(confirmed) !== null && confirmed.kind === "refused") {
    return { ok: true, line: `${receiptLine(false, what)} It did not start: ${confirmed.error}` };
  }
  // Nothing was filed: the draft is dropped so a retry starts clean. Best effort; it expires anyway.
  await confirmDraft(fetcher, session, summary.draftId, "cancel").catch(() => undefined);
  return { ok: false, line: refusal(confirmed) };
}
