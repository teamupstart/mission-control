// Clone from Dispatch's Repo field (`repository-clone` preview): the rules, pure so they are read
// once and tested without a browser. When the field offers a clone, what the footer's buttons read
// while it does, whether they may be pressed, what a landed clone does next, and which job a form
// that reopens picks up again. The row draws `CloneJobRow`; the clone and the submit sequence that
// follows it live in `DispatchModal`, so a phase 5 GitHub row only has to fill the field.
import { parseGitHubRepositoryReference } from "@shared/github-repository.mjs";
import type { DispatchOperation } from "@shared/voice-form-targets.ts";
import { REPO_CLONE_TERMINAL_STATES, type RepoCloneJob, type RepoCloneResolution } from "@shared/repo-clone.ts";
import { newestJobFor } from "../useCloneJobs.ts";

/**
 * The `owner/name` the Repo field names, when the field should offer to clone it: the preview is
 * on, the form sends what it holds (a Single or Ensemble dispatch, or a backlog edit; not the
 * tour's demo form), and the text parses as a GitHub repository that is not itself an indexed
 * checkout. Null otherwise, and then
 * the field behaves as before. A first run is no exception: the first-run card stays beside the
 * field for the folder choice and the checkouts-elsewhere path, and a name typed into the Repo
 * field itself is cloned and dispatched from the field in the same one action as on any install.
 *
 * The entry point is the reference string, whoever wrote it - typed, pasted, or a phase 5 GitHub
 * row filling the field - so nothing here knows where it came from.
 */
export function repoFieldCloneReference(input: {
  flagOn: boolean;
  sends: boolean;
  value: string;
  repos: readonly string[];
}): string | null {
  if (!input.flagOn || !input.sends) return null;
  const typed = input.value.trim();
  if (!typed || input.repos.includes(typed)) return null;
  const parsed = parseGitHubRepositoryReference(typed);
  return parsed ? `${parsed.owner}/${parsed.name}` : null;
}

/**
 * What follows a clone started from the footer once it lands: one of the form's own operations,
 * or, in Ensemble, the plan review (`review`). An Ensemble's Launch is always a second press on a
 * reviewed plan, so a clone never launches one by itself.
 */
export type CloneFollowUp = DispatchOperation | "review";

/** The state of the Repo field's clone, as far as the footer cares. */
export type RepoFieldCloneReadiness =
  /** The field names no repository to clone: the form behaves as it always has. */
  | { kind: "none" }
  /** `gh` resolved it and a clone could start: the buttons read Clone and ... and may be pressed. */
  | { kind: "ready" }
  /** Still asking `gh`, refused, blocked by a taken folder, or a clone is running: nothing may be sent. */
  | { kind: "blocked"; reason: string };

/**
 * Whether a footer button may start the clone in front of its operation. A resolved row with no
 * clone running satisfies the Repo field (the clone lands before `submit` runs, so no task is ever
 * filed against a reference); anything else holds every button, because the only thing the form
 * could send is the reference itself, which the daemon refuses as "not a git repository".
 */
export function repoFieldCloneReadiness(input: {
  reference: string | null;
  resolving: boolean;
  resolution: RepoCloneResolution | null;
  /** The resolve was refused (not found, signed out, SSO): the row says why. */
  refused: boolean;
  /** The `<owner>-<name>` folder was chosen for a taken destination. */
  alternativeChosen: boolean;
  /** The clone the field is following, if any. */
  job: Pick<RepoCloneJob, "state"> | null;
  /** The clone folder is being edited or saved. */
  editingFolder: boolean;
  /** A start request is on its way and the daemon has not answered yet. */
  starting?: boolean;
}): RepoFieldCloneReadiness {
  if (input.reference === null) return { kind: "none" };
  if (input.starting) return { kind: "blocked", reason: "The clone is starting" };
  if (input.job && !TERMINAL.has(input.job.state)) return { kind: "blocked", reason: "The clone is still running" };
  if (input.editingFolder) return { kind: "blocked", reason: "Save or cancel the clone folder first" };
  if (input.resolving || (!input.resolution && !input.refused)) return { kind: "blocked", reason: "Asking GitHub about this repository" };
  if (!input.resolution) return { kind: "blocked", reason: "GitHub could not resolve this repository; the row under Repo says why" };
  const { destination, onDisk } = input.resolution;
  if (onDisk) return { kind: "blocked", reason: "It is already on this machine: press Use it under Repo" };
  if (destination.collision === "other" && !input.alternativeChosen) {
    return { kind: "blocked", reason: "The clone folder already holds something else there; choose the other name or another folder" };
  }
  return { kind: "ready" };
}

/**
 * What one footer submission does while the Repo field may name a repository to clone, decided in
 * one place for every door: the buttons, ⌘↵, Guided's final submit and voice.
 *
 * - `submit`: nothing to clone; the operation goes as it always has.
 * - `clone`: start the clone; the operation follows once it lands (`afterCloneLanded`).
 * - `hold`: send nothing. The row is still being resolved, a clone is running or was refused, or
 *   the request is voice's: a voice claim is a digest of the draft as it is, with the GitHub name
 *   in it, so it can never authorize the checkout the clone lands, and the clone is the form's own.
 *
 * `canSubmit` asks it for voice's projection of the buttons and `submit` asks it for the press in
 * hand, so voice is refused even where the voice form's own repository check would let a draft by.
 */
export function cloneSubmitRoute(readiness: RepoFieldCloneReadiness, voice: boolean): "submit" | "clone" | "hold" {
  if (readiness.kind === "none") return "submit";
  if (readiness.kind === "blocked" || voice) return "hold";
  return "clone";
}

const TERMINAL = new Set<RepoCloneJob["state"]>(REPO_CLONE_TERMINAL_STATES);

/**
 * A clone that has ended without a checkout: failed, cancelled, or interrupted by a restart. Read
 * from the shared terminal states, so a state added there is classified here without a second list.
 */
export function cloneEndedWithoutCheckout(state: RepoCloneJob["state"]): boolean {
  return TERMINAL.has(state) && state !== "done";
}

/**
 * What a clone started by a footer button does once it is done (G6). With no agent configuration
 * in it, the operation the button named goes ahead at once. With any, it stops at the done row so
 * the agent-config notice is read before the first agent loads the repository's own settings:
 * a pause, not a gate - the button then reads the operation's own label, and one click continues.
 */
export function afterCloneLanded(job: Pick<RepoCloneJob, "agentConfig">): "submit" | "pause" {
  return job.agentConfig.length === 0 ? "submit" : "pause";
}

/**
 * The job a form that opens again should pick up for the reference its draft still holds: a clone
 * still running shows its progress, and one that finished makes its destination the Repo value and
 * shows the done row. A failed, cancelled or interrupted one is not brought back; the field resolves
 * afresh and its Clone and dispatch starts a new job. Read only when the form opens, so a reference
 * typed later is judged by `gh` (an earlier clone of it resolves as already on disk, with Use it).
 */
export function reopenedCloneJob(jobs: readonly RepoCloneJob[], reference: string | null): RepoCloneJob | null {
  if (reference === null) return null;
  const job = newestJobFor(jobs, reference);
  if (!job) return null;
  return cloneEndedWithoutCheckout(job.state) ? null : job;
}

function withoutTrailingSlash(path: string): string {
  return path.length > 1 ? path.replace(/\/+$/, "") : path;
}

/**
 * Whether a finished clone picked up on reopen is still what is on disk where it landed, judged
 * from a fresh resolution of the same reference. A clone job is history: since it finished, its
 * checkout may have been removed, or another repository put in its place, and handing its old
 * destination to the Repo field then would dispatch into whatever is there now. It is taken back
 * only when the daemon, asked again, places this repository at exactly that path - as the indexed
 * checkout it found, or as the folder there holding this same repository. Anything else, and the
 * field resolves the name afresh like any other.
 */
export function doneCloneStillThere(
  job: Pick<RepoCloneJob, "destination">,
  resolution: Pick<RepoCloneResolution, "onDisk" | "destination">,
): boolean {
  const landed = withoutTrailingSlash(job.destination);
  if (resolution.onDisk) return withoutTrailingSlash(resolution.onDisk.path) === landed;
  return resolution.destination.collision === "same-repository" && withoutTrailingSlash(resolution.destination.path) === landed;
}
