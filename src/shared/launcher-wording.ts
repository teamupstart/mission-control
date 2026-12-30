import { launcherKindLabel } from "./launcher-menu.ts";
import type { TaskKind } from "./types.ts";

/**
 * The words of the step launcher (modv2): the step names, the key hints, the progress line and the
 * receipt. They live here, once, so the mod's trees, its tests and the later steps of the launcher
 * (trust, Live delivery) draw from one place and never copy a sentence. Browser safe.
 */

/**
 * The key that saves the prompt to the backlog instead of starting it. A control chord that Claude
 * Code binds to nothing by default: its own bindings use ctrl+a b c d e f g h j k l n o p r s t u v w
 * y z and the `ctrl+x` prefix, and ctrl+q is left free (a terminal in raw mode delivers it as a key).
 * `label` is how the hint names it.
 */
export const LAUNCHER_BACKLOG_KEY = { key: "q", label: "ctrl+q" } as const;

/** The key the Prompt takes for the backlog: null under one-press shortcuts, where `ctrl+q` opens the Inbox from the steps too. */
export type BacklogKey = typeof LAUNCHER_BACKLOG_KEY | null;

export const STEP_TITLE = {
  afterWork: "After work",
  model: "Model",
  effort: "Effort",
  repo: "Repo",
  workStream: "Work stream",
  prompt: "Prompt",
} as const;

/** The Repo step's heading above the sibling checkouts of the current repository, or the repositories in the folder. */
export const NEARBY_HEADING = "Nearby";
export const CURRENT_MARK = "current";

export const STEPS_LOADING = "Loading the choices…";
export const NO_REPOS_LINE = "No git repository is here or beside it. Press Esc and start Claude Code in one.";
export const NO_MATCH_LINE = "No repository matches that.";
export const NO_STREAM_MATCH_LINE = "No work stream matches that.";
export const PROMPT_EMPTY_LINE = "Type what the task should do, then press Enter.";

/** One line of keys per step, so the hint names exactly what the step answers to. */
export const STEP_KEYS = {
  afterWork: "↑↓ choose · ⏎ next · ⇥ prompt · esc back",
  model: "↑↓ model · ←→ effort · ⏎ next · ⇥ prompt · esc back",
  repo: "type to filter · ↑↓ choose · ⏎ next · ⇥ prompt · esc back",
  workStream: "↑↓ choose · type to filter · ⏎ next · ⌫ back · esc dismiss",
  prompt: `⏎ start now · ${LAUNCHER_BACKLOG_KEY.label} save to backlog · esc back`,
  /** The Prompt's line where there is no backlog key: saving is the row beside it. */
  promptNoBacklogKey: "⏎ start now · esc back",
  loading: "esc back",
} as const;

/** What the Prompt step asks the person to type, by kind. */
const DESCRIBE: Partial<Record<TaskKind, string>> = {
  ship: "Describe the change below",
  bugfix: "Describe the bug below",
  plan: "Describe what to plan below",
  scout: "Describe what to investigate below",
  document: "Describe the docs to update below",
};
export const describePromptLine = (kind: TaskKind): string => DESCRIBE[kind] ?? "Describe the task below";

/** The progress line while the daemon creates the task, and the receipt once it has. Tasks are named by title, never by id. */
export const startingLine = (kind: TaskKind, repo: string): string => `Starting ${launcherKindLabel(kind)} in ${repo}…`;
export const savingLine = (kind: TaskKind, repo: string): string => `Saving ${launcherKindLabel(kind)} in ${repo} to the backlog…`;
export const startedLine = (title: string): string => `Started: ${title}`;
export const savedLine = (title: string): string => `Saved to the backlog: ${title}`;

/* ------------------------------------------------------------------ trust, Live delivery and the notices */

/** The first progress line after Enter: the chosen repository is checked before anything is created. */
export const CHECKING_TRUST_LINE = "Checking trust…";
/** The progress line once an untrusted repository was trusted, for that repository only. */
export const trustedLine = (repo: string): string => `Trusted ${repo} for workflows`;

/** The one question asked when After work needs Live delivery and it is off for the machine. */
export const LIVE_ASK = {
  question: "This After work needs Live delivery, and it is off on this machine.",
  yes: "Turn on Live delivery and continue",
  back: "Go back to After work",
  keys: "↑↓ choose · ⏎ answer · esc back to After work",
} as const;
/** The line shown on After work when Live delivery could not be turned on. */
export const liveFailedLine = (reason: string): string => `Live delivery was not turned on. ${reason}`;

/** The final notice once the session is confirmed running. A call sign names it, else its title. */
export const runningNotice = (name: string, kind: TaskKind, repo: string): string => `${name} is running · ${launcherKindLabel(kind)} · ${repo}`;
/** The notice for a launch that failed after the task was created, with the daemon's reason as it gave it. */
export const stillStartingNotice = (name: string): string => `${name} is still starting. Check it with \`mctl ls\`.`;
/** Added to a refusal when the daemon never answered: the task may exist already, so Enter again could file it twice. */
export const MAY_HAVE_LANDED = "The task may already have been created: check the backlog or `mctl ls` before pressing Enter again.";
export const failedNotice = (name: string, reason: string): string => `${name} did not start: ${reason}`;

/* ------------------------------------------------------------------ `mctl run`'s receipts, in the same voice */

const calledAs = (callSign: string | undefined): string => (callSign ? ` as ${callSign}` : "");
export const previewHeading = (verb: string, title: string): string => `Preview: would ${verb} "${title}". Nothing was created.`;
export const savedHeading = (title: string, callSign?: string): string => `Saved "${title}" to the backlog${calledAs(callSign)}. Nothing was started`;
export const waitingHeading = (title: string, waitingOn: string, callSign?: string): string => `Created "${title}"${calledAs(callSign)}, waiting on ${waitingOn}. It starts when they finish`;
export const startedHeading = (title: string, callSign?: string): string => `Started "${title}"${calledAs(callSign)}`;
/** What `mctl run` says when the launch was refused after the task existed. */
export const nothingRunningLine = (name: string | null | undefined, state: string): string => `${name ?? "The task"} is ${state}. Nothing is running for it`;
