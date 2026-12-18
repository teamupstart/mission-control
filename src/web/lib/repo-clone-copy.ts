// Every sentence the clone surfaces say, in one place: the first-run card, the Setup Clone folder
// row and (in later phases) the Repo field's resolve row, the GitHub group and `mctl clone` all read
// from here, so the same failure is worded once. A `Record` over the error codes means a code the
// daemon learns to report fails the typecheck here until it has words.
import { SIGN_IN_WITH_GH_LABEL } from "@shared/setup-catalog.ts";
import {
  type RepoCloneAgentConfig,
  type RepoCloneErrorCode,
  type RepoCloneJob,
  type RepoCloneResolution,
} from "@shared/repo-clone.ts";

/** What a failed row offers beside its sentence. */
export type CloneErrorAction =
  /** Start the job again (a new job). */
  | "retry"
  /** Run `gh auth login --web` through Setup. */
  | "sign-in"
  /** Open gh's SAML authorize link. */
  | "authorize"
  /** Open Setup at the row that repairs the GitHub CLI. */
  | "open-setup"
  /** Choose another clone folder. */
  | "change-folder"
  /** Start it again without the folder trust that was asked for. */
  | "retry-untrusted";

/** The next step for each failure, as one sentence. The daemon's own message says what happened. */
export const CLONE_ERROR_HINTS: Record<RepoCloneErrorCode, string> = {
  unparseable: "Type owner/name, or paste a github.com address.",
  "gh-missing": "Install the GitHub CLI in Setup, then try again.",
  "gh-outdated": "Upgrade the GitHub CLI in Setup, then try again.",
  "gh-auth": "Sign in to GitHub, then retry.",
  "not-found": "Check the spelling and that the signed-in account can read it, then retry.",
  sso: "Authorize the token for that organization, then retry.",
  directory: "Choose another clone folder.",
  "index-managed": "Choose a clone folder inside one of the indexed directories, or change the environment's list and restart the daemon.",
  "index-full": "The index cannot take another folder. Remove one in Setup, then retry.",
  collision: "Choose another folder, or clone it under the other name.",
  "trust-folders-off": "Clone without trusting the folder, or turn Trusted folders on.",
  cancelled: "That request was cancelled before it started. Start it again.",
  network: "Check the connection, then retry.",
  "disk-full": "Free some disk space, then retry.",
  timeout: "GitHub took too long. Retry in a moment.",
  "origin-unread": "Retry once git answers in that checkout. A clone now could duplicate a repository this machine already has.",
  unknown: "Retry. If it keeps failing, run the clone in a terminal to see why.",
};

export const CLONE_ERROR_ACTIONS: Record<RepoCloneErrorCode, readonly CloneErrorAction[]> = {
  unparseable: [],
  // Repaired in Setup, then started again from the same row.
  "gh-missing": ["open-setup", "retry"],
  "gh-outdated": ["open-setup", "retry"],
  "gh-auth": ["sign-in", "retry"],
  "not-found": ["retry"],
  sso: ["authorize", "retry"],
  directory: ["change-folder"],
  "index-managed": ["change-folder"],
  "index-full": ["open-setup", "retry"],
  collision: ["change-folder"],
  "trust-folders-off": ["retry-untrusted", "retry"],
  cancelled: ["retry"],
  network: ["retry"],
  "disk-full": ["retry"],
  timeout: ["retry"],
  "origin-unread": ["retry"],
  unknown: ["retry"],
};

/** Falls back for a code a newer daemon reports that this build has no words for yet. */
export function cloneErrorHint(code: RepoCloneErrorCode): string {
  return CLONE_ERROR_HINTS[code] ?? CLONE_ERROR_HINTS.unknown;
}

export function cloneErrorActions(code: RepoCloneErrorCode): readonly CloneErrorAction[] {
  return CLONE_ERROR_ACTIONS[code] ?? CLONE_ERROR_ACTIONS.unknown;
}

/** Above this size the row says the form can be closed while the clone goes on. */
export const LARGE_CLONE_KB = 1024 * 1024;

export const CLONE_COPY = {
  cardTitle: "Clone your first repository",
  cardLead:
    "Mission Control dispatches agents into a checkout on this machine. Clone one from GitHub, or point at the checkouts you already have.",
  cloneTab: "Clone from GitHub",
  elsewhereTab: "My checkouts are elsewhere",
  repositoryLabel: "GitHub repository",
  repositoryPlaceholder: "owner/name or https://github.com/owner/name",
  folderLabel: "Clone into",
  folderUseThis: "Use this folder",
  folderChange: "change",
  folderSave: "Save folder",
  folderCancel: "Cancel",
  folderInput: "Clone folder",
  folderReadFailed: (reason: string): string => `Could not read the clone folder: ${reason}`,
  folderRequired: "Choose where clones go before cloning. Confirm the suggested folder or pick another.",
  folderSuggestedNote: "suggested, not saved yet",
  folderManagedByEnvironment:
    "The environment sets the indexed directories, so the clone folder must be one of them or inside one.",
  elsewhereLabel: "Folder that holds your checkouts",
  elsewherePlaceholder: "~/code",
  elsewhereAdd: "Index this folder",
  elsewhereHint: "Mission Control finds the git checkouts inside it. Indexing offers them; it grants nothing.",
  cloneButton: "Clone",
  cloneIntoAlternative: (alternative: string): string => `Clone into ${alternative} instead`,
  useExisting: "Already cloned here. Cloning will use that checkout and add it to the index.",
  cancelClone: "Cancel clone",
  retry: "Retry",
  retryInFolder: "Retry in this folder",
  retryUntrusted: "Retry without trusting",
  retryFolderTrustNote: "You chose to trust the previous folder. Trusting this one is a separate choice, and it is not made for you.",
  signIn: SIGN_IN_WITH_GH_LABEL,
  signInOpening: "Opening...",
  openSetup: "Open Setup",
  authorize: "Authorize on GitHub",
  dismiss: "Dismiss",
  closeWhileCloning:
    "This is a large repository. You can close this form: the clone keeps going and is listed in Setup > Repositories.",
  clonesHeading: "Clones",
  cloneFolderHeading: "Clone folder",
  cloneFolderHint: "Repositories cloned from GitHub land here, as <folder>/<name>.",
  trustNotMember: (owner: string): string => `You are not a member of ${owner}`,
  trustFolderLabel: (folder: string): string => `Trust every repository in ${folder} (Trusted folders)`,
  trustRepositoryLabel: "Trust this repository",
  trustHint: "Trust lets Foreman, Workflows and GitHub Inspector act in it. It never turns on YOLO merges.",
  trustedFor: "Trusted for Foreman, Workflows and GitHub Inspector",
  trustedByFolder: (folder: string): string => `Covered by the trusted folder ${folder}`,
  trustedByAFolder: "Covered by a trusted folder",
  notTrusted: "Not trusted. Trust it from Trust when you are ready.",
  trustFailed: (reason: string): string => `The clone landed, but trust was not applied: ${reason}`,
  agentConfigHeading: "This repository configures agents. Read these before the first dispatch:",
  agentConfigNone: "It carries no agent configuration (.claude, .mcp.json, AGENTS.md, CLAUDE.md or .codex).",
  agentConfigHooks: "defines hooks, which run shell commands when an agent starts",
  agentConfigSymlink: "is a symlink, so it was listed and not read",
  handedBack: "It is now the Repo for this dispatch.",
  useIt: "Use it",
} as const;

/**
 * What Dispatch's footer buttons read while the Repo field holds a GitHub repository still to
 * clone (phase 4). The operations themselves (`dispatchOperations`) keep their labels: those are the
 * voice surface's reserved action names, and the clone is a step in front of the same operation.
 */
export const CLONE_OPERATION_LABELS = {
  dispatch: "Clone and dispatch",
  schedule: "Clone and schedule after dependencies",
  backlog: "Clone and add to backlog",
  /** Editing a backlog task, its shelve button reads Save. */
  save: "Clone and save",
  /** Ensemble's Review launch: clone, then review the plan; Launch stays its own press. */
  review: "Clone and review launch",
} as const;

/** The state a job is in, in the words the row's status line uses. */
export function cloneJobStatusText(job: Pick<RepoCloneJob, "state" | "phaseText" | "percent">): string {
  switch (job.state) {
    case "queued":
      return "Waiting to start";
    case "resolving":
      return "Asking GitHub";
    case "cloning": {
      const phase = job.phaseText || "Cloning";
      return job.percent === null ? phase : `${phase} ${job.percent}%`;
    }
    case "finishing":
      return "Indexing and applying trust";
    case "done":
      return "Cloned";
    case "failed":
      return "Failed";
    case "cancelled":
      return "Cancelled";
    case "interrupted":
      return "Interrupted when Mission Control restarted";
  }
}

/** One line of the agent-config notice: the path a person reads, and what is worth knowing about it. */
export function agentConfigLine(entry: RepoCloneAgentConfig): { label: string; path: string; note: string | null } {
  const notes: string[] = [];
  if (entry.definesHooks) notes.push(CLONE_COPY.agentConfigHooks);
  if (entry.symlink) notes.push(CLONE_COPY.agentConfigSymlink);
  return { label: entry.label, path: entry.path, note: notes.length > 0 ? notes.join("; ") : null };
}

export function formatSize(kb: number): string {
  if (kb >= 1024 * 1024) return `${(kb / 1024 / 1024).toFixed(1)} GB`;
  if (kb >= 1024) return `${Math.round(kb / 1024)} MB`;
  return `${kb} KB`;
}

/** The one-line summary of what `gh` proved about a repository, shown before Clone. */
export function resolutionSummary(resolution: RepoCloneResolution): string {
  const parts: string[] = [`${resolution.owner}/${resolution.name}`, resolution.visibility];
  if (resolution.isFork && resolution.parent) parts.push(`fork of ${resolution.parent}`);
  if (resolution.archived) parts.push("archived");
  if (resolution.diskUsageKb > 0) parts.push(formatSize(resolution.diskUsageKb));
  return parts.join(" · ");
}
