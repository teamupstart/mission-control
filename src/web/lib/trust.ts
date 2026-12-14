// The Trust matrix's row vocabulary, as pure functions the panel and its tests share.
//
// Trust is a VIEW over four existing `repoAllowlist`s (Foreman sends live, Workflows act,
// Inspector posts reviews, YOLO merges) plus the panel's staged list (`UiConfig.trustStaged`,
// the home for a repo in the matrix that holds no grant: one added while none of its default
// grants could be written, or one an older build added ungranted). Turning those five lists
// into one sorted table of repos, and spotting the dangerous combinations, is arithmetic -
// no React, no fetch - so it lives here where a render test can drive it without stubbing anything.

import { TRUSTED_FOLDER_GRANTS } from "@shared/trusted-folders.ts";

/**
 * The four allowlists a row is read from, by the grant each one confers.
 *
 * A named object rather than positional arguments because every member has the same type:
 * five bare `string[]`s in a row is a call site where transposing two of them type-checks
 * and silently attributes one subsystem's grants to another. `grantPatch` already took its
 * lists this way; `trustRows` now matches it.
 */
export interface TrustLists {
  foreman: readonly string[];
  /** Workflows' single allowlist. See `TrustRow.workflows` for what it actually permits. */
  workflows: readonly string[];
  inspector: readonly string[];
  shipping: readonly string[];
  staged: readonly string[];
}

/** One matrix row: a repo and which of the four grants it currently holds. */
export interface TrustRow {
  repo: string;
  /** In Foreman's allowlist: Foreman may answer prompts here without asking. */
  foreman: boolean;
  /**
   * In Workflows' allowlist. ONE cell, TWO capabilities, because it is one stored list:
   * `WorkflowConfig.repoAllowlist` gates Live repair delivery (typed into this repo's live
   * sessions) and Check-node command execution (branch-authored code, run with the daemon's
   * filesystem authority). Each still needs its own switch on the Workflows panel -
   * `liveEnabled` and `checksEnabled` - so this cell is necessary for both and sufficient
   * for neither. Splitting it into two columns would need two stored lists first; two
   * columns over one list would flip together and lie about being separate grants.
   */
  workflows: boolean;
  /** In the Inspector's allowlist: it may post review comments on this repo's PRs. */
  inspector: boolean;
  /** In Shipping's allowlist: clean, soaked PRs here may merge themselves. */
  merge: boolean;
}

/**
 * The sorted union of every repo any of the five lists names, each with its four grants.
 *
 * Staged repos are folded in exactly like allowlist repos, which is what makes an
 * ungranted row survive a reload; a staged repo that has since gained a grant appears once
 * (the union de-duplicates by path) with that grant, and its staged membership is
 * irrelevant to the row - the allowlists win. Sorted by path so the table has a stable
 * order no matter which list a repo entered through.
 */
export function trustRows(lists: TrustLists): TrustRow[] {
  const repos = new Set<string>([
    ...lists.foreman,
    ...lists.workflows,
    ...lists.inspector,
    ...lists.shipping,
    ...lists.staged,
  ]);
  return [...repos].sort().map((repo) => ({
    repo,
    foreman: lists.foreman.includes(repo),
    workflows: lists.workflows.includes(repo),
    inspector: lists.inspector.includes(repo),
    merge: lists.shipping.includes(repo),
  }));
}

/**
 * What a YOLO merge in a repository relies on, for the merge column's explanation.
 *
 * The same rule `mergeVerdict` applies: a Live GitHub Inspector review of the exact push, or,
 * while Local review is on, a passed Local Inspector review whose content and base match it.
 * Local review reads as off while its preview flag is off, so the second clause appears only
 * where the daemon would accept it.
 */
export function mergeGrantTitle(localReview: boolean): string {
  const base = "Clean, soaked PRs in this repo merge themselves to the base branch";
  return localReview
    ? `${base}, on a Live GitHub Inspector review of the exact push or a passed Local Inspector `
      + "review of its exact content and base. Either way GitHub Inspector must be Live here."
    : `${base}, on a Live GitHub Inspector review of the exact push.`;
}

/**
 * The rows where the merge-without-review blind spot is live: YOLO would merge here, but
 * the Inspector may not review here, so nothing will ever qualify and nothing merges.
 *
 * Only meaningful while YOLO is armed - a merge grant with YOLO off is inert, so warning
 * about it would train the operator to ignore the amber. This is the same fact the
 * Shipping panel's `untrustedByInspector` computes and the daemon's `inspectorPosture`
 * gates on, projected onto the matrix's rows.
 */
export function mergeBlindSpots(rows: readonly TrustRow[], yoloArmed: boolean): TrustRow[] {
  if (!yoloArmed) return [];
  return rows.filter((r) => r.merge && !r.inspector);
}

/**
 * The rows where a workflow Check node may execute branch-authored code right now.
 *
 * Not a contradiction like `mergeBlindSpots` - nothing here is trapped, and the grant does
 * exactly what it says. It is flagged because it is the strongest thing any cell in this
 * matrix permits and the *least* legible from the cell itself: the Workflows column reads
 * as one grant, its heavier half is armed by a switch on another page, and the confirm
 * dialog that spelled out "this is not a sandbox" was agreed to once and is never shown
 * again. Trust is where an operator comes months later to ask what is still on, so the
 * answer has to be visible without going and reading `checksEnabled`.
 *
 * Armed-only, on `mergeBlindSpots`' rule: a workflow grant with checks off cannot run a
 * command, and flagging inert grants is what teaches an operator to stop reading amber.
 */
export function checkExecutionGrants(
  rows: readonly TrustRow[],
  checksArmed: boolean,
): TrustRow[] {
  if (!checksArmed) return [];
  return rows.filter((r) => r.workflows);
}

/**
 * Whether check execution is armed, and whether we can currently see that it is.
 *
 * TWO booleans because `null` config has two readings and only one of them is "off".
 * `useWorkflowSettings` deliberately replaces its config with `null` on any failed poll -
 * "a failed read is unknown, and unknown REPLACES the last good reading" - which is right
 * for a switch (never draw a stale posture as the daemon's current answer) and wrong for a
 * safety claim read straight through `?? false`: one missed poll, five seconds after the
 * daemon goes quiet, and the warning that branch-authored code may run retires itself.
 * Nothing about an unreachable daemon disarms the switch it is storing.
 *
 * So a remembered arming SURVIVES the gap and is marked unconfirmed, and the surfaces say
 * which they are looking at. `remembered` defaults to false, so a page that has never seen
 * a config claims nothing - absence of evidence is not evidence of arming either.
 */
export interface ChecksArmedReading {
  /** Branch-authored code may run somewhere: the newest reading that landed said so. */
  armed: boolean;
  /** That reading came from a config we can see now, not one we are remembering. */
  confirmed: boolean;
}

export function checksArmedReading(
  config: { checksEnabled: boolean; repoAllowlist: readonly string[] } | null,
  remembered: boolean,
): ChecksArmedReading {
  if (!config) return { armed: remembered, confirmed: false };
  return {
    // Both halves, because arming needs the switch AND somewhere to run: checks on with an
    // empty grant can execute nothing, and flagging it would be the inert-grant amber this
    // module refuses everywhere else.
    armed: config.checksEnabled && config.repoAllowlist.length > 0,
    confirmed: true,
  };
}

/**
 * Repos worth offering in the add picker: known repos, minus the ones already in the
 * matrix. Moved here from `ForemanSettingsPanel` when the three panels stopped editing
 * repo lists - the Trust add row is its one remaining consumer.
 */
export function candidateRepos(repos: readonly string[], present: readonly string[]): string[] {
  return repos.filter((r) => !present.includes(r));
}

/** Which matrix column a cell belongs to, keyed by the grant it toggles. */
export type GrantColumn = "foreman" | "workflows" | "inspector" | "merge";

/**
 * The grants a repository receives the moment it is added to Trust.
 *
 * Everything except YOLO merges. Foreman, Workflows and the Inspector each act on a repo's
 * sessions or its pull requests, and an operator adding a checkout to Trust is asking for
 * exactly that; a merge is the one grant that lands code on the base branch without a person
 * in the loop, so it stays a deliberate cell click. Every default is still one click to
 * revoke, and the cells say which way each one stands.
 *
 * An alias of the trusted-folder grant set, so adding a repository and trusting a folder can
 * never grant different things.
 */
export const DEFAULT_ADD_GRANTS = TRUSTED_FOLDER_GRANTS satisfies readonly GrantColumn[];

/** One default-granted column's owning allowlist after an add: the full new list. */
export type AddPatch = Record<(typeof DEFAULT_ADD_GRANTS)[number], string[]>;

/**
 * The writes one batch add produces: each default-granted allowlist with every new repo
 * appended once, in the order given. Full lists rather than deltas, because every config
 * route takes the whole list, and a repo the list already names is not appended twice.
 */
export function addRepositoriesPatch(repos: readonly string[], lists: TrustLists): AddPatch {
  const extend = (current: readonly string[]): string[] => [
    ...current,
    ...repos.filter((r, i) => !current.includes(r) && repos.indexOf(r) === i),
  ];
  return {
    foreman: extend(lists.foreman),
    workflows: extend(lists.workflows),
    inspector: extend(lists.inspector),
  };
}

/** What `/api/repos/resolve` said about one requested path, reduced to what an add needs. */
export type ResolvedRepo = { ok: true; repoRoot: string } | { ok: false; error: string };

/** How one batch add sorts its requests before anything is written. */
export interface BatchAddPlan {
  /** The canonical roots to grant, de-duplicated, in request order. */
  roots: string[];
  /** Indexes into the request list that were refused, so they stay in the form to fix. */
  refused: number[];
  /** One sentence per refusal, in request order. */
  errors: string[];
}

/**
 * Sort a batch's resolved requests into what will be written and what was refused.
 *
 * A request is refused when it did not resolve, or when its canonical root is already in the
 * matrix (`present`). Two requests that resolve to the same root are one repository: the
 * second adds nothing and is not an error, since it names a repo that is being added.
 */
export function planBatchAdd(
  asked: readonly string[],
  resolved: readonly ResolvedRepo[],
  present: ReadonlySet<string>,
): BatchAddPlan {
  const plan: BatchAddPlan = { roots: [], refused: [], errors: [] };
  resolved.forEach((res, i) => {
    if (!res.ok) {
      plan.errors.push(`${asked[i]}: ${res.error}`);
      plan.refused.push(i);
    } else if (present.has(res.repoRoot)) {
      plan.errors.push(`${res.repoRoot} is already in the matrix.`);
      plan.refused.push(i);
    } else if (!plan.roots.includes(res.repoRoot)) {
      plan.roots.push(res.repoRoot);
    }
  });
  return plan;
}

/**
 * The sentence an add reports about its grant writes, or null when every one landed.
 *
 * `failed` names the subsystems whose write did not land. Some failing leaves the new rows
 * in the matrix through the grants that did land, so the fix is a cell click. All failing
 * leaves them in no allowlist, so they survive only if staging them worked - and when that
 * failed too, no row exists and the only honest instruction is to add them again.
 */
export function grantFailureMessage(
  failed: readonly string[],
  added: number,
  stagingFailed: boolean,
): string | null {
  const noun = added === 1 ? "repository" : "repositories";
  if (stagingFailed) {
    return `Couldn't add the new ${noun}: the ${failed.join(", ")} grants and the fallback `
      + "row could not be saved. Add again once the daemon answers.";
  }
  if (failed.length === 0) return null;
  return `Couldn't grant ${failed.join(", ")} for the new ${noun} - click a cell to try again.`;
}

/**
 * The write one cell click produces. Kept as data - which subsystem's config route the
 * FULL new list is written to, plus whether the staged list changed - so the component is
 * a thin dispatcher over it and the routing ("exactly the owning subsystem") is a pure
 * function a test can drive without a DOM. This repo renders with `renderToStaticMarkup`
 * and has no jsdom, so a cell click is unassertable any other way.
 */
export interface GrantPatch {
  /** The config route the new list is PUT to. `merge` is Shipping's grant, hence the map. */
  subsystem: "foreman" | "workflows" | "inspector" | "shipping";
  /** The owning allowlist after the toggle - the full new list, never a delta. */
  repoAllowlist: string[];
  /**
   * The staged list after the toggle, or null when it is unchanged. A FIRST grant retires
   * the staged entry (the repo now lives in a real allowlist); a revoke, or a grant on a
   * repo that was never staged, leaves it be.
   */
  trustStaged: string[] | null;
}

/**
 * Which subsystem's allowlist each column IS. A table rather than a ternary chain because
 * only one entry is a rename (`merge` is Shipping's list) and a chain buries that one fact
 * among three identities; this way the exception is a line you can point at.
 */
const COLUMN_OWNER = {
  foreman: "foreman",
  workflows: "workflows",
  inspector: "inspector",
  merge: "shipping",
} as const satisfies Record<GrantColumn, GrantPatch["subsystem"]>;

export function grantPatch(
  column: GrantColumn,
  repo: string,
  currentlyOn: boolean,
  lists: TrustLists,
): GrantPatch {
  const subsystem = COLUMN_OWNER[column];
  const current = lists[subsystem];
  const repoAllowlist = currentlyOn ? current.filter((p) => p !== repo) : [...current, repo];
  const trustStaged =
    !currentlyOn && lists.staged.includes(repo) ? lists.staged.filter((p) => p !== repo) : null;
  return { subsystem, repoAllowlist, trustStaged };
}
