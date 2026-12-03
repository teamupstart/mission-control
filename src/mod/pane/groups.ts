import type { HomeDispatchInbox } from "@shared/home-dispatch.ts";
import type { ViewBuilder } from "./builder.ts";
import { plain } from "./text.ts";
import { span } from "./roles.ts";

/**
 * Repository grouping for the four tabs (spec 7.22). The pane is global: every task, question,
 * workflow and resident across all repositories, this repository's first and the rest after, each
 * under a labelled group. Which repository is "this" is the daemon's answer (`inThisRepo`), never
 * recomputed here. An older daemon omits the flag; its rows were always this repository's, so a
 * missing flag reads as "this repo" and the other group stays empty.
 */
export interface RepoScoped {
  inThisRepo?: boolean;
  repoName?: string | null;
}

export interface RepoGroups<T> {
  here: T[];
  other: T[];
}

export const NOTHING_HERE = "Nothing waiting here";
const NO_REPOSITORY = "no repository";

/** Splits rows into this repository's and the rest, each keeping the order it came in. */
export function partitionByRepo<T extends RepoScoped>(rows: readonly T[]): RepoGroups<T> {
  const here: T[] = [];
  const other: T[] = [];
  for (const row of rows) (row.inThisRepo === false ? other : here).push(row);
  return { here, other };
}

/** Grouped order as one list: the order the rows draw in, and so the order focus walks them. */
export function groupedOrder<T extends RepoScoped>(rows: readonly T[]): T[] {
  const { here, other } = partitionByRepo(rows);
  return [...here, ...other];
}

/** The name an other-repos row carries. */
export function repoTag(row: RepoScoped): string {
  return plain(row.repoName ?? "") || NO_REPOSITORY;
}

/**
 * This repository's short name: from its own rows, else from any inbox item the daemon marked as this
 * repository's, else the session's own repository (its registration), so the header keeps its name while
 * this repository is idle and only other repositories have work. Which rows are "this" is still the
 * daemon's `inThisRepo`; this only names the group.
 */
export function thisRepoName(
  source: { inbox: () => Pick<HomeDispatchInbox, "items"> | null; sessionRepoName: () => string | null } | undefined,
  rows: readonly RepoScoped[],
): string | null {
  const own = rows.find((r) => r.inThisRepo !== false && r.repoName)?.repoName;
  if (own) return own;
  const fromInbox = source?.inbox()?.items.find((i) => i.inThisRepo === true && i.repoName)?.repoName;
  return fromInbox ?? source?.sessionRepoName() ?? null;
}

/** At most `budget` rows; the rest are counted by the caller's "+N more" line. */
export const capped = <T>(rows: readonly T[], budget: number): T[] => rows.slice(0, Math.max(budget, 0));

export function moreLine(b: ViewBuilder, hidden: number): void {
  if (hidden > 0) b.text(`+${hidden} more in the dashboard`, "meta");
}

/**
 * Draws the two groups. `THIS REPO  name · n` comes first (emphasised), then, after a blank line,
 * `OTHER REPOS · n` (dim). An empty group is omitted, except that an empty this-repo group says
 * `Nothing waiting here` while other repositories have rows, so the person knows it is not missing.
 * `drawRows` draws one group's rows (and its own cap and "+N more"). The labels are words, so they
 * read the same with NO_COLOR.
 */
export function drawRepoGroups<T extends RepoScoped>(
  b: ViewBuilder,
  groups: RepoGroups<T>,
  hereName: string | null,
  drawRows: (rows: T[], other: boolean) => void,
): void {
  if (groups.here.length > 0 || groups.other.length > 0) {
    const label = plain(hereName ?? "");
    b.row([span("THIS REPO", "strong"), ...(label ? [span(`  ${label}`, "strong")] : []), span(` · ${groups.here.length}`, "meta")], []);
    if (groups.here.length === 0) b.text(NOTHING_HERE, "meta");
    else drawRows(groups.here, false);
  }
  if (groups.other.length > 0) {
    // A blank line and the dim label set the other repositories apart from this one.
    b.text(" ");
    b.row([span("OTHER REPOS", "meta"), span(` · ${groups.other.length}`, "meta")], []);
    drawRows(groups.other, true);
  }
}
