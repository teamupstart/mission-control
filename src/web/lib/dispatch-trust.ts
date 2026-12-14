// The Dispatch trust card's rules (`components/DispatchTrustCard.tsx`), kept pure so the
// visibility rule and the button names are tested without a browser. The card fixes missing trust
// in place, behind the `trusted-folders` preview, and never blocks a dispatch: it only offers.
import { stripTrailingSlash } from "@shared/allowlist.ts";
import type { TaskKind } from "@shared/types.ts";
import type { TrustedFolderOffer, TrustedRepositoryOffer } from "@shared/trusted-folders.ts";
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
 * of its repositories outside the Foreman allowlist. `scheduleId` is the edited row's, so an
 * occurrence a schedule filed is judged as the backlog judges it.
 */
export function dispatchAutopilotTrustHold(
  draft: DispatchTrustDraft,
  view: BacklogTrustView | null,
  scheduleId: string | null = null,
): string[] | null {
  const repoRoot = draft.repoRoot.trim();
  if (!repoRoot) return null;
  const extraRoots = draftExtraRoots(draft);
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

/**
 * Whether Foreman's posture and the draft would put it in front of backlog autopilot at all, with
 * trust left out: `dispatchAutopilotTrustHold` asked against an empty allowlist, where every
 * repository is missing exactly when the rest of the rule holds. The form asks the daemon to
 * resolve the draft's repositories only then, so a draft autopilot would never take sends nothing.
 */
export function autopilotWouldJudge(
  draft: DispatchTrustDraft,
  view: BacklogTrustView | null,
  scheduleId: string | null = null,
): boolean {
  return view !== null && dispatchAutopilotTrustHold(draft, { ...view, repoAllowlist: [] }, scheduleId) !== null;
}

function draftExtraRoots(draft: Pick<DispatchTrustDraft, "extraRepoRoots">): string[] {
  return draft.extraRepoRoots.map((raw) => raw.trim()).filter(Boolean);
}

/**
 * Whether every repository the draft names is one the form's repository picker lists. A listed
 * repository is judged at once; any other path may still be being typed (the field commits on
 * every keystroke), so the form waits for it to settle and the card asks the daemon whether it
 * is a repository before it draws anything.
 */
export function draftReposListed(
  draft: Pick<DispatchTrustDraft, "repoRoot" | "extraRepoRoots">,
  knownRepos: readonly string[],
): boolean {
  const known = new Set(knownRepos.map(stripTrailingSlash));
  return [draft.repoRoot.trim(), ...draftExtraRoots(draft)].every((root) => known.has(stripTrailingSlash(root)));
}

/**
 * One path's trust offer read: still being read, the daemon's offer, a refusal (the path is not a
 * repository), or unavailable (the read failed without a verdict, and is being retried).
 */
export type RepositoryTrustOfferRead =
  | { status: "pending" }
  | { status: "ok"; offer: TrustedRepositoryOffer }
  | { status: "refused" }
  | { status: "unavailable" };

/** A draft whose repositories are the main checkouts the daemon resolved them to. */
export interface ResolvedTrustDraft<T extends DispatchTrustDraft> {
  draft: T;
  /** Each resolved main checkout's offer, for the card that offers trust for it. */
  offers: ReadonlyMap<string, TrustedRepositoryOffer>;
}

/**
 * `draft` with its repositories replaced by the main checkouts the daemon resolved them to, or
 * null when there is nothing to judge yet. The resolved root is what a trust grant names and what
 * a filed task carries, so judging the hold on it means a grant the card writes always clears the
 * card: a linked worktree outside its main checkout is otherwise never covered by the grant on
 * that checkout.
 *
 * - Any path still `pending` (never answered): null, so the card does not reshuffle as reads land.
 * - Any path `refused`: null. It is not a repository, so the draft cannot be filed as it stands
 *   and there is no hold to explain.
 * - A path `unavailable` (failed, being retried) is left out, so one read the daemon could not
 *   answer does not hide the offer for the repositories it did resolve. Null when none resolved.
 */
export function resolveTrustDraft<T extends DispatchTrustDraft>(
  draft: T,
  reads: ReadonlyMap<string, RepositoryTrustOfferRead>,
): ResolvedTrustDraft<T> | null {
  const offers = new Map<string, TrustedRepositoryOffer>();
  const resolved: string[] = [];
  for (const path of [draft.repoRoot.trim(), ...draftExtraRoots(draft)]) {
    const read = reads.get(path) ?? { status: "pending" };
    if (read.status === "pending" || read.status === "refused") return null;
    if (read.status === "unavailable") continue;
    offers.set(read.offer.repoRoot, read.offer);
    resolved.push(read.offer.repoRoot);
  }
  const [repoRoot, ...extraRepoRoots] = resolved;
  if (repoRoot === undefined) return null;
  return { draft: { ...draft, repoRoot, extraRepoRoots }, offers };
}

/** The press-time fresh offer read, as `fetchRepositoryTrustOffer` answers it. */
export type FolderPressRead =
  | { ok: true; view: TrustedRepositoryOffer }
  | { ok: false; error: string; status?: number };

/**
 * What pressing a folder button does, decided from the folder the card showed and the fresh read
 * taken at the press. A folder grant trusts everything under the folder, so it is made only for
 * the folder and count the operator was shown:
 *
 * - `trust`: the fresh read names the same folder with the same count (both unknown included:
 *   the card offered no count, so there is none to contradict).
 * - `unconfirmed`: the read failed, or the fresh scan could not count a folder the card showed a
 *   count for. Nothing is trusted and the shown offer stays. `reason` is the read's own error, or
 *   null when the read answered but could not count. `transient` says whether pressing again
 *   could plausibly succeed.
 * - `changed`: a different folder or count. Nothing is trusted; the card shows `offer` instead.
 * - `withdrawn`: no folder is offered any more. Nothing is trusted; the card shows `offer`, which
 *   has no folder button.
 */
export type FolderPressOutcome =
  | { kind: "trust" }
  | { kind: "unconfirmed"; reason: string | null; transient: boolean; reachedDaemon: boolean }
  | { kind: "changed"; offer: TrustedRepositoryOffer }
  | { kind: "withdrawn"; offer: TrustedRepositoryOffer };

export function folderPressOutcome(shown: TrustedFolderOffer | null, fresh: FolderPressRead): FolderPressOutcome {
  if (!fresh.ok) {
    return {
      kind: "unconfirmed",
      reason: fresh.error,
      transient: transientReadFailure(fresh.status),
      reachedDaemon: fresh.status !== undefined,
    };
  }
  const now = fresh.view.folder;
  if (now === null) return { kind: "withdrawn", offer: fresh.view };
  const shownCounted = shown !== null && shown.repoCount !== null;
  if (now.repoCount === null && shownCounted) {
    return { kind: "unconfirmed", reason: null, transient: true, reachedDaemon: true };
  }
  if (shown === null || now.path !== shown.path || now.repoCount !== shown.repoCount) {
    return { kind: "changed", offer: fresh.view };
  }
  return { kind: "trust" };
}

/**
 * Whether a failed read could clear on its own: no answer at all (a dropped connection or a
 * timeout), the daemon busy or unable to ask git (5xx), or a timeout or rate limit it reported.
 * A refusal about the path or the feature (400, 403, 404) answers the same way on every press.
 */
function transientReadFailure(status: number | undefined): boolean {
  return status === undefined || status >= 500 || status === 408 || status === 429;
}

/**
 * The sentence the card shows for a press that trusted nothing, or null for `trust`. `shownName`
 * is the folder as the card named it. A failure carries its own reason, so a refusal that will
 * not clear on a retry says why instead of asking the operator to keep pressing.
 */
export function folderPressMessage(outcome: FolderPressOutcome, shownName: string | null): string | null {
  switch (outcome.kind) {
    case "trust":
      return null;
    case "withdrawn":
      return "That folder can no longer be offered, so nothing was trusted.";
    case "changed": {
      const now = outcome.offer.folder!;
      const count = now.repoCount === null ? "an unknown number of" : String(now.repoCount);
      const noun = now.repoCount === 1 ? "repository" : "repositories";
      return `${now.displayPath} now covers ${count} ${noun}, so nothing was trusted yet. Press the folder button again to trust it.`;
    }
    case "unconfirmed": {
      const lead = `Could not confirm what ${shownName ?? "the folder"} covers right now, so nothing was trusted.`;
      const detail = outcome.reason === null
        ? " The folder could not be counted."
        : outcome.reachedDaemon
          ? ` The daemon answered: ${withoutTrailingPeriod(outcome.reason)}.`
          : ` The request did not reach the daemon (${withoutTrailingPeriod(outcome.reason)}).`;
      return `${lead}${detail}${outcome.transient ? " Try again." : ""}`;
    }
  }
}

function withoutTrailingPeriod(text: string): string {
  return text.trim().replace(/\.+$/, "");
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
