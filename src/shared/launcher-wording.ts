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

export const STEP_TITLE = {
  afterWork: "After work",
  model: "Model",
  effort: "Effort",
  repo: "Repo",
  prompt: "Prompt",
} as const;

/** The Repo step's heading above the sibling checkouts of the current repository, or the repositories in the folder. */
export const NEARBY_HEADING = "Nearby";
export const CURRENT_MARK = "current";

export const STEPS_LOADING = "Loading the choices…";
export const NO_REPOS_LINE = "No git repository is here or beside it. Press Esc and start Claude Code in one.";
export const NO_MATCH_LINE = "No repository matches that.";
export const PROMPT_EMPTY_LINE = "Type what the task should do, then press Enter.";

/** One line of keys per step, so the hint names exactly what the step answers to. */
export const STEP_KEYS = {
  afterWork: "↑↓ choose · ⏎ next · ⇥ prompt · esc back",
  model: "↑↓ model · ←→ effort · ⏎ next · ⇥ prompt · esc back",
  repo: "type to filter · ↑↓ choose · ⏎ next · ⇥ prompt · esc back",
  prompt: `⏎ start now · ${LAUNCHER_BACKLOG_KEY.label} save to backlog · esc back`,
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
