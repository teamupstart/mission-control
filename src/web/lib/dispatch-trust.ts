// The Dispatch trust card's rules (`components/DispatchTrustCard.tsx`), kept pure so the
// visibility rule and the button names are tested without a browser. The card fixes missing trust
// in place, behind the `trusted-folders` preview, and never blocks a dispatch: it only offers.
import { stripTrailingSlash } from "@shared/allowlist.ts";
import type { TaskKind } from "@shared/types.ts";
import type { TrustedFolderOffer } from "@shared/trusted-folders.ts";
import { backlogTrustHold, type BacklogTrustView } from "./backlog-copy.ts";
import { repoLeaf } from "./format.ts";

/** The draft fields the autopilot hold reads. */
export interface DispatchTrustDraft {
  repoRoot: string;
  extraRepoRoots: readonly string[];
  /** "Allow backlog autopilot". */
  enabled: boolean;
  kind: TaskKind;
}

/**
 * The repositories that would keep this draft from being scheduled by backlog autopilot, in
 * dispatch order, or null when the card has nothing to say before submit.
 *
 * The same rule the backlog's own trust notice applies to a stored task (`backlogTrustHold`),
 * asked of the task this draft would become: Foreman enabled, Live and running with autopilot
 * on, the draft's own "Allow backlog autopilot" on, a kind autopilot may take, and at least one
 * of its repositories outside the Foreman allowlist. `knownRepos` is the form's repository list;
 * a draft naming anything else is not judged yet. `scheduleId` is the edited row's, so an
 * occurrence a schedule filed is judged as the backlog judges it.
 */
export function dispatchAutopilotTrustHold(
  draft: DispatchTrustDraft,
  view: BacklogTrustView | null,
  knownRepos: readonly string[],
  scheduleId: string | null = null,
): string[] | null {
  const repoRoot = draft.repoRoot.trim();
  if (!repoRoot) return null;
  const extraRoots = draft.extraRepoRoots.map((raw) => raw.trim()).filter(Boolean);
  // Only once every repository is one the form already lists. The repository field commits on
  // every keystroke, so without this each partial path typed would raise a card, ask the daemon
  // to run git on it, and offer to trust text that is not a repository. A path outside the index
  // still gets its hold explained after it is filed, by the backlog's own notice.
  const known = new Set(knownRepos.map(stripTrailingSlash));
  if (![repoRoot, ...extraRoots].every((root) => known.has(stripTrailingSlash(root)))) return null;
  return backlogTrustHold({
    status: "backlog",
    enabled: draft.enabled,
    error: null,
    kind: draft.kind,
    scheduleId,
    repoRoot,
    extraRepos: extraRoots.map((root) => ({ repoRoot: root })),
  }, view);
}

/** `1 repository`, `2 repositories`. */
function repositoryCount(count: number): string {
  return count === 1 ? "1 repository" : `${count} repositories`;
}

/**
 * The folder button's whole name, which is also its accessible name: the folder as the operator
 * reads it and how many indexed repositories it would cover. The count is left out only when the
 * daemon could not scan, because an unknown count is not zero.
 */
export function trustFolderButtonLabel(folder: TrustedFolderOffer): string {
  return folder.repoCount === null
    ? `Trust ${folder.displayPath}`
    : `Trust ${folder.displayPath} (${repositoryCount(folder.repoCount)})`;
}

/**
 * The per-repository button's name. "this repository" while the card is about one, and the
 * repository's directory name when the draft names several, so the operator can tell which of
 * them this one trusts.
 */
export function trustRepositoryButtonLabel(repoRoot: string, missingCount: number): string {
  if (missingCount <= 1) return "Trust only this repository";
  return `Trust only ${repoLeaf(repoRoot)}`;
}
