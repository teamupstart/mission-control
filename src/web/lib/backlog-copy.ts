import type { BacklogBlocker } from "@shared/backlog.ts";
import { missingTaskRepoRoots } from "@shared/allowlist.ts";
import { PRIORITY_LABELS, priorityRank, taskAllowsBacklogAutopilot } from "@shared/task.ts";
import { isWorkDependency } from "@shared/task-dependency.ts";
import type { ForemanStatus, Task } from "@shared/types.ts";
import { relativeTime, repoLeaf } from "./format.ts";
import { effectiveEdgeMode, stackCandidate, stackEligibility, stackPrNumber, stackStartEdge, type StackingMode } from "@shared/stacking.ts";

/**
 * How a blocked backlog item's state is SAID, in one place.
 *
 * `src/shared/backlog.ts` decides what blocks what; this decides what a reader is told about
 * it. The two halves are separate because only one of them is a wire contract - but the copy
 * half needs a single owner just as badly, and for the same reason the predicates do. The
 * backlog is drawn on the board column, in the Sitrep, and now in the Line's Backlog drawer,
 * and a task that reads `after Persist verdicts` on one surface and `blocked` on the next is
 * two facts as far as anybody reading them is concerned.
 *
 * Browser-side rather than in `@shared/`: the daemon never renders a sentence about a
 * blocker, and a wire module is not the place to keep words that only a component says.
 */

/**
 * One line naming what an item is waiting on. Two by name, then a count, because the
 * chip has to stay a chip - and the full list is in the shared tooltip either way.
 *
 * The two "this will never clear on its own" states lead, and they lead in that order
 * because they ask for different things: a dependency that failed needs looking at,
 * while a disabled one needs one click on a toggle somebody already knows they turned
 * off. Both beat "after X", which promises a queue that is not moving.
 */
export function blockedLabel(blockers: BacklogBlocker[]): string {
  const stopped = blockers.filter((b) => b.state === "stopped");
  // A dependency that was cancelled or failed will never clear on its own, so it is a
  // different message from "wait your turn" - it is the one that needs you.
  if (stopped.length > 0) return `needs you - ${stopped[0]!.title} didn't finish`;
  const off = blockers.filter((b) => b.state === "disabled");
  if (off.length > 0) return `${off[0]!.title} is disabled`;
  if (blockers.length === 1) return `after ${blockers[0]!.title}`;
  return `after ${blockers[0]!.title} +${blockers.length - 1}`;
}

/**
 * "Stacked on #N" for a backlog item the daemon released to start on its prerequisite's open
 * pull request, or null. The same `stackStartEdge` the blocker predicate reads, so the card
 * says "stacked" exactly when its blocker chip for that prerequisite has gone.
 */
export function stackedStartLabel(task: Task, byId: ReadonlyMap<string, Task>): string | null {
  if (task.status !== "backlog") return null;
  const edge = stackStartEdge(task, byId);
  return edge ? stackEdgeLabel(edge) : null;
}

export function stackEdgeLabel(edge: Extract<Task["dependencies"][number], { type: "task" }>): string {
  const number = stackPrNumber(edge.stackPrUrl);
  return number === null ? `Stacked on ${edge.title}` : `Stacked on #${number}`;
}

/** The Shipping facts the board has for Stacked pull requests, from the settings status. */
export interface StackShipping {
  /** The effective Stacked pull requests default; absent from a daemon that predates it. */
  stacking?: StackingMode;
  /** The depth cap; absent from a daemon that predates it. */
  maxStackDepth?: number;
}

/**
 * Why an item whose dependency stacks is still waiting, in place of the plain "after X" - or
 * null when it has no Stack edge, or is already released.
 *
 * With `shipping` known, an edge stacks by its effective mode: its own Stack / After merge
 * choice, or the Shipping default it inherits. The full eligibility rule then decides, so a
 * parent already at the depth cap reads "can't stack yet - the stack under X is already N
 * deep" whether the edge chose Stack or inherited it. Without the default (a daemon that
 * predates it) only an explicit Stack choice counts, and without the cap only the structural
 * rule can be checked.
 */
export function stackWaitLabel(task: Task, byId: ReadonlyMap<string, Task>, shipping: StackShipping = {}): string | null {
  if (task.status !== "backlog") return null;
  const modeOf = (edge: Task["dependencies"][number]): StackingMode | undefined =>
    !isWorkDependency(edge) ? "merge" : shipping.stacking ? effectiveEdgeMode(edge, { stacking: shipping.stacking }) : edge.mode;
  const wantsStack = task.dependencies.some(
    (edge) => edge.type === "task" && edge.satisfiedAt === null && modeOf(edge) === "stack",
  );
  if (!wantsStack || stackStartEdge(task, byId)) return null;
  const candidate = stackCandidate(task, byId);
  if (!candidate.ok) return `can't stack yet - ${candidate.reason}`;
  if (modeOf(candidate.edge) !== "stack") return null;
  if (shipping.maxStackDepth !== undefined) {
    // Explicit Stack, or the inherited default: either way this edge stacks.
    const eligible = stackEligibility(task, byId, { stacking: "stack", maxStackDepth: shipping.maxStackDepth });
    if (!eligible.ok) return `can't stack yet - ${eligible.reason}`;
  }
  return `stacks on ${candidate.parent.title} once its pull request is open and its agent is done`;
}

/**
 * True while a blocker means "nothing will move this until you act".
 *
 * The tone predicate behind the sentence above, and the reason both live together: a surface
 * that toned a row from its own reading of the blockers could go amber on a row whose words
 * say "after X", which is the queue working exactly as intended.
 */
export function blockersNeedYou(blockers: BacklogBlocker[]): boolean {
  return blockers.some((b) => b.state === "stopped" || b.state === "disabled");
}

/** The loaded Foreman posture needed to explain one task-level repository hold. */
export interface BacklogTrustView {
  enabled: boolean;
  mode: ForemanStatus["mode"];
  running: boolean;
  autoBacklog: boolean;
  repoAllowlist: readonly string[];
}

/**
 * Missing repository grants for one backlog task, or null when trust is not its current
 * task-local explanation.
 *
 * Queue-wide posture stays on Foreman's own controls. Parked tasks and launch failures also
 * stay with the more specific explanation already printed on their row. Dependencies are
 * deliberately absent from this gate: finishing upstream work cannot grant repository trust.
 */
export function backlogTrustHold(
  // Only each attached repository's root is read, so a draft that is not a task yet (the
  // Dispatch trust card's pre-submit check) can be asked the same question.
  task: Pick<Task, "status" | "enabled" | "error" | "kind" | "scheduleId" | "repoRoot"> & {
    extraRepos: readonly { repoRoot: string }[];
  },
  view: BacklogTrustView | null,
): string[] | null {
  if (
    view === null
    || !view.enabled
    || view.mode !== "live"
    || !view.running
    || !view.autoBacklog
    || task.status !== "backlog"
    || !task.enabled
    || task.error !== null
    || !taskAllowsBacklogAutopilot(task)
  ) {
    return null;
  }
  const missing = missingTaskRepoRoots(task, view.repoAllowlist);
  return missing.length > 0 ? missing : null;
}

/** The one task-local explanation shown in backlog status slots. */
export type BacklogTaskNoticeView =
  | { kind: "error"; message: string; missingRoots: null }
  | { kind: "source-close"; status: "in_progress" | "failed" | "unknown"; message: string; missingRoots: null }
  | { kind: "trust"; message: string; missingRoots: string[] };

function readableList(items: string[]): string {
  if (items.length <= 1) return items[0] ?? "";
  if (items.length === 2) return `${items[0]} and ${items[1]}`;
  return `${items.slice(0, -1).join(", ")}, and ${items.at(-1)}`;
}

/** The repository clause shared by every backlog task surface. */
export function backlogTrustSummary(missingRoots: readonly string[]): string {
  const names = missingRoots.map(repoLeaf);
  return names.length === 1
    ? `${names[0]} is not trusted for Foreman`
    : `${readableList(names)} are not trusted for Foreman`;
}

/** Persistent inline copy for a trust hold. Manual launch is deliberately still offered. */
export function backlogTrustNoticeText(missingRoots: readonly string[]): string {
  return `Autopilot cannot schedule this task: ${backlogTrustSummary(missingRoots)}. Manual launch still works.`;
}

/**
 * Resolve status-slot precedence once for Board, Backlog drawer, and Sitrep.
 *
 * An active or pending source-close recovery takes precedence over launch errors so a task with
 * a prior launch error never hides its "Finish or retry…" recovery control (while preserving the
 * launch error text alongside it). Otherwise a persisted launch error wins over derived trust.
 */
export function backlogTaskNotice(
  task: Pick<Task, "status" | "enabled" | "error" | "kind" | "scheduleId" | "repoRoot" | "extraRepos" | "sourceClose">,
  view: BacklogTrustView | null,
): BacklogTaskNoticeView | null {
  if (task.status === "backlog" && task.sourceClose) {
    const label = task.sourceClose.externalId;
    const base =
      task.sourceClose.status === "in_progress"
        ? `Closing ${label} upstream…`
        : task.sourceClose.status === "unknown"
          ? `Source close outcome unknown for ${label}. Check upstream, then retry or finish deleting.`
          : `Could not close ${label} upstream: ${task.sourceClose.lastError ?? "write refused"}. Task kept in backlog.`;
    const message = task.error ? `${base} (Launch error: ${task.error})` : base;
    return { kind: "source-close", status: task.sourceClose.status, message, missingRoots: null };
  }
  if (task.error !== null) {
    return { kind: "error", message: task.error, missingRoots: null };
  }
  const missingRoots = backlogTrustHold(task, view);
  return missingRoots
    ? { kind: "trust", message: backlogTrustNoticeText(missingRoots), missingRoots }
    : null;
}

/**
 * One computed line in the planner's "why this one" list.
 *
 * `yes` is a fact that put this task at the front - drawn with a tick. `soft` is a
 * consequence of taking it rather than a reason for it (what finishes downstream), and is
 * drawn quietly, because a bullet list where everything looks like evidence stops being
 * read as evidence.
 */
export interface PlannerFact {
  tone: "yes" | "soft";
  text: string;
}

/**
 * What is true about the head of the ready band, in facts a reader can check against the
 * rows underneath.
 *
 * These are deliberately NOT a justification of the position. The head is the head because
 * that is where the OPERATOR put it (`backlogRank`), which needs no defending and admits
 * of no argument - so what these lines owe the reader is the data they would use to decide
 * whether to move it, stated honestly enough to disagree with the arrangement. That is why
 * the priority line reports how many ready items carry a higher priority rather than
 * asserting this one is the most important: priority is annotation and does not decide
 * position, so "first" and "highest priority" are routinely different tasks, and a panel
 * that only ever printed the flattering half would be the reason somebody stopped trusting
 * it.
 *
 * Pure, and given everything it needs: the drawer already holds the ordered ready band and
 * the backlog index `dependentsIn` reads, so nothing here re-derives what it just computed
 * - which is also what stops this file from having a second opinion about either.
 */
export function plannerFacts({
  task,
  ready,
  unblocks,
  now,
}: {
  task: Task;
  /** The whole ready band, in the order autopilot would take it. Includes `task`. */
  ready: Task[];
  /** What this task's completion releases (`dependentsIn`). */
  unblocks: Task[];
  now: number;
}): PlannerFact[] {
  const facts: PlannerFact[] = [];
  const band = `the ${ready.length} ready`;
  // With one ready item there is nothing to compare it against, and every comparative
  // clause below degenerates into a joke at the panel's expense: "the oldest of the 1
  // ready" is a superlative over a set of one. State the facts and stop.
  const alone = ready.length <= 1;

  // Unset ranks between `low` and `med` (see `priorityRank`). This is a comparison of the
  // ANNOTATION and not of the queue: priority no longer sorts anything, so a "3 rank
  // higher" line is a prompt to consider moving this row, never a claim that it is
  // misplaced.
  const rank = priorityRank(task.priority);
  const higher = ready.filter((t) => priorityRank(t.priority) > rank).length;
  // Lowercased: `PRIORITY_LABELS` is written for a chip, where the word stands alone, and
  // these lines are prose. "Blocker priority - nothing ready outranks it" reads as a
  // proper noun that has wandered in from the picker.
  const stated = task.priority
    ? `${PRIORITY_LABELS[task.priority].toLowerCase()} priority`
    : "no priority set";
  facts.push({
    tone: "yes",
    text: alone
      ? stated
      : higher === 0
        ? `${stated} - nothing ready outranks it`
        : `${stated} - ${higher} of ${band} rank${higher === 1 ? "s" : ""} higher`,
  });

  // Age no longer orders the backlog either, but it is the fact a reader reaches for
  // second - "has this been sitting here?" - so it is worth a line whether or not this
  // task wins it.
  const older = ready.filter((t) => t.createdAt < task.createdAt).length;
  const filed = `filed ${relativeTime(task.createdAt, now)}`;
  facts.push({
    tone: "yes",
    text: !alone && older === 0 ? `${filed} - the oldest of ${band}` : filed,
  });

  // True by construction - `readyBacklog` filters on exactly this - and said anyway,
  // because it is the condition the whole band is selected by and the one a reader is
  // most likely to be checking when they open this popover at all.
  facts.push({ tone: "yes", text: "no blockers - nothing upstream is holding it" });

  if (unblocks.length > 0) {
    const first = unblocks[0]!.title;
    facts.push({
      tone: "soft",
      text:
        unblocks.length === 1
          ? `unblocks 1 task: ${first}`
          : `unblocks ${unblocks.length} tasks: ${first} +${unblocks.length - 1}`,
    });
  }
  return facts;
}

/**
 * Whether an armed autopilot can launch anything at all, and if not, which half of the gate
 * is shut.
 *
 * `not-live` is the worker's own short-circuit (`cfg.enabled && mode === "live"`,
 * `worker.ts`). `untrusted` is the other half: Foreman ships Live, but its repository
 * allowlist ships empty, and an unattended launch needs a granted repository. An empty
 * allowlist therefore launches nothing anywhere, which is a fresh install's state - and a
 * footer that read "takes the top row on its own" there would be promising work no machine
 * is going to do. A non-empty allowlist that misses one task's repository is that task's
 * own explanation (`backlogTrustHold`), not the queue's.
 */
export type AutopilotGate = "launches" | "not-live" | "untrusted";

export function autopilotGate(
  config: { enabled: boolean; mode: ForemanStatus["mode"]; repoAllowlist: readonly string[] } | null,
): AutopilotGate {
  if (!config || !config.enabled || config.mode !== "live") return "not-live";
  return config.repoAllowlist.length === 0 ? "untrusted" : "launches";
}

/**
 * The autopilot's own state, as the drawer's footer says it.
 *
 * Three facts and no more: is it armed, how much of the agent budget is spent, and what
 * that combination means for the queue above. The ready/blocked/parked split is
 * deliberately NOT repeated here even though `status.autopilot` carries it - the drawer's
 * header counts exactly those three numbers, forty pixels up the same panel, in the
 * drawer's own vocabulary ("parked", where the status object says "disabled"). One fact
 * printed twice in two dialects is how a panel teaches people to stop reading it.
 *
 * `gate` is `autopilotGate` above. An armed autopilot behind a shut gate takes nothing, so a
 * footer that read a plain "on" would be the one sentence sending somebody to hunt for why
 * nothing is being picked up. Each shut gate names its own fix, because the two are granted
 * on different screens.
 */
export function autopilotReadout({
  on,
  status,
  gate,
}: {
  /** `ForemanConfig.autoBacklog`, read optimistically so the switch and the words agree. */
  on: boolean;
  /** The daemon's derived counts, or null before the first poll answers. */
  status: ForemanStatus["autopilot"] | null;
  gate: AutopilotGate;
}): string {
  if (!on) return "Autopilot off - nothing starts unless you start it";
  const agents = status ? ` · ${status.active}/${status.max} agents` : "";
  if (gate === "not-live") return `Autopilot on${agents} · nothing launches until Foreman is live`;
  if (gate === "untrusted") {
    return `Autopilot on${agents} · nothing launches until a repository is trusted for Foreman`;
  }
  if (!status) return "Autopilot on";
  if (status.ready === 0) return `Autopilot on${agents} · nothing ready to take`;
  if (status.active >= status.max) return `Autopilot on${agents} · full, waiting for one to free up`;
  return `Autopilot on${agents} · takes the top row on its own`;
}
