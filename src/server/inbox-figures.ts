// The Inbox's figures, computed by the daemon from the same shared fold the dashboard renders
// (`@shared/inbox`), so the desktop tray and dock show the number of asks owed even with no
// dashboard window open. This is the daemon's one assembler: it builds `AttentionInput` the way
// `App.tsx` builds it under the `inbox-title-bar` flag and hands it to `foldAttention`. Never
// fork a second daemon-side fold; give this one an option instead.
//
// Pure over its injected inputs, so a test can feed it a fixture and compare it with the
// browser's assembly of the same fixture (`test/inbox-figures.test.ts`).

import { titleBarBubbles, workflowNeedYou } from "@shared/inbox/figures.ts";
import {
  foldAttention,
  foldWhileDismissalsUnknown,
  inboxFigures,
  inboxStalls,
  orderBoard,
  stalledInOrder,
  stalledSessions,
  stateDisplay,
  type AttentionFold,
  type BoardOrderInputs,
} from "@shared/inbox/index.ts";
import type { EnsembleSummary } from "@shared/ensemble.ts";
import type { PipelineCommission, PipelineRun } from "@shared/pipeline.ts";
import { pipelineRunKeyOf } from "@shared/pipeline.ts";
import type { AttentionDismissal, AttentionSnooze, UiConfig } from "@shared/protocol.ts";
import type { ReportItem } from "@shared/reports.ts";
import type { ReplyMute, VoiceReplyItem } from "@shared/voice-replies.ts";
import { residentMarker, type ResidentRunSummary } from "@shared/residents.ts";
import { isAwaiting } from "@shared/session.ts";
import type { Stall } from "@shared/stall.ts";
import type { SystemNotification } from "@shared/system-notifications.ts";
import type { MissionReport, ReviewItem, Session, Task } from "@shared/types.ts";
import type { WorktreeCleanupAttentionState } from "@shared/worktree-automatic-cleanup.ts";
import { workflowRunIsOpen, type WorkflowRunSummary } from "@shared/workflow.ts";

/** The figures `MissionReport.counts.inbox` publishes. */
export type DaemonInboxFigures = NonNullable<MissionReport["counts"]["inbox"]>;

/** Everything the assembler reads, injected so it stays pure. */
export interface InboxFiguresInputs {
  /** The fleet, shaped as the dashboard receives it (`Registry.sessionList`). */
  sessions: readonly Session[];
  tasks: readonly Task[];
  /** Every review the daemon holds. The fold joins pending reviews to their live sessions. */
  reviews: readonly ReviewItem[];
  ensembles: readonly EnsembleSummary[];
  residentRuns: readonly ResidentRunSummary[];
  /** Workflow runs, for the sessions an open run holds (the Board's `held` input). */
  workflowRuns: readonly WorkflowRunSummary[];
  pipelineRuns: readonly PipelineRun[];
  pipelineCommissions: readonly PipelineCommission[];
  /** Agent reports waiting to be read. */
  reports: readonly ReportItem[];
  /** Filed voice Replies not yet handled; empty while that feature is off. Optional for older callers. */
  voiceReplies?: readonly VoiceReplyItem[];
  /** Speakers whose Replies are muted. */
  replyMutes?: readonly ReplyMute[];
  /** Whether the `focused-inbox` preview is enabled (groups Replies by verified conversation). */
  focusedInbox?: boolean;
  /** The daemon's current stalls. Absent means not detected yet: no Stuck rows. */
  stalls?: readonly Stall[];
  /** Live automatic worktree cleanup attention state. Absent means no worktree cleanup row. */
  worktreeCleanupAttention?: WorktreeCleanupAttentionState;
  /** Open Mission Control system alerts; empty while `system-notifications` is off. */
  systemNotifications?: readonly SystemNotification[];
  /** The UI config fields the fold and the Board order read. */
  ui: Pick<UiConfig, "inbox" | "residentPlacement" | "groupBoardByRepo" | "blockedPlacement">;
  /** The stored dismissals (`attention_dismissals`). A throw folds held. */
  readDismissals: () => readonly AttentionDismissal[];
  /** The stored Stuck snoozes (`attention_snoozes`). A throw folds held. */
  readSnoozes: () => readonly AttentionSnooze[];
  now: number;
}

/**
 * The sessions an open workflow run holds: the join `heldSessionIds` (`src/web/lib/held.ts`)
 * spells for the dashboard, over every run rather than the newest per session.
 */
function heldSessions(runs: readonly WorkflowRunSummary[]): ReadonlySet<string> {
  const held = new Set<string>();
  for (const run of runs) if (run.sessionId && workflowRunIsOpen(run.status)) held.add(run.sessionId);
  return held;
}

/**
 * The live resident run of each session, joined through the session's task, as
 * `residentMarksBySession` (`src/web/residents/marker.ts`) joins it.
 */
function residentRunsBySession(
  sessions: readonly Session[],
  runs: readonly ResidentRunSummary[],
): ReadonlyMap<string, ResidentRunSummary> {
  const out = new Map<string, ResidentRunSummary>();
  if (runs.length === 0) return out;
  const runByTask = new Map(runs.map((run) => [run.taskId, run]));
  for (const session of sessions) {
    const run = session.task?.id ? runByTask.get(session.task.id) : undefined;
    if (run) out.set(session.id, run);
  }
  return out;
}

/**
 * The placed fleet: every session except the residents the Residents drawer keeps off the fleet
 * (`residentPlacement` in `src/web/lib/resident-placement.ts`). In Drawer placement a resident
 * that does not need you leaves the fleet. One that needs you stays in Needs you whichever way the
 * dashboard's drawer and detail stand, so the daemon, which has neither, reads them as closed.
 * Either way the Idle column, and so the Stalled section the Stuck rows step around, is the same.
 */
function placedFleet(
  sessions: readonly Session[],
  residents: ReadonlyMap<string, ResidentRunSummary>,
  placement: UiConfig["residentPlacement"],
): readonly Session[] {
  if (placement === "fleet" || residents.size === 0) return sessions;
  return sessions.filter((session) => !residents.has(session.id) || stateDisplay(session).tone === "attention");
}

/**
 * The Inbox's figures as the dashboard would compute them under the `inbox-title-bar` flag,
 * plus the Needs you and Working columns' session counts over the whole fleet. `held` is true only
 * when this daemon's own dismissals or snoozes read failed, and then the figures are the held
 * fold's, as the browser's are while its read fails.
 */
export function computeInboxFigures(inputs: InboxFiguresInputs): DaemonInboxFigures {
  const { fold, held, orderInputs } = foldInbox(inputs);
  const figures = inboxFigures(fold);
  // Whole-fleet columns, drawer residents included, as the title bar's bubbles count them.
  const bubbles = titleBarBubbles(inputs.sessions, orderInputs);
  return {
    asks: figures.asks,
    blocking: figures.blocking,
    stillWorking: figures.stillWorking,
    unreadReports: figures.unreadReports,
    held,
    needYou: workflowNeedYou(fold, bubbles.needYouIds),
    working: bubbles.working,
  };
}

/**
 * The ids of the sessions holding at least one open attention-inbox item, read from the same fold
 * and the same dismissals and snoozes `computeInboxFigures` counts, so `mctl ls` marks exactly the
 * sessions the Inbox lists. A row with no session of its own (an ensemble gate, a pipeline halt)
 * marks none.
 */
export function sessionsHoldingAsks(inputs: InboxFiguresInputs): ReadonlySet<string> {
  return new Set(inboxFigures(foldInbox(inputs).fold).bySession.keys());
}

function foldInbox(inputs: InboxFiguresInputs): { fold: AttentionFold; held: boolean; orderInputs: BoardOrderInputs } {
  const { sessions, ui, now } = inputs;
  const categories = ui.inbox.categories;

  let dismissed: ReadonlyMap<string, string> | null = null;
  let snoozes: ReadonlyMap<string, { rule: string; until: number }> | null = null;
  try {
    dismissed = new Map(inputs.readDismissals().map((entry) => [entry.itemId, entry.occurrence]));
    snoozes = new Map(inputs.readSnoozes().map((snooze) => [snooze.itemId, { rule: snooze.rule, until: snooze.until }]));
  } catch (error) {
    console.warn(
      `[inbox] could not read the Inbox's dismissals or snoozes; the tray holds its figure: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    dismissed = null;
  }

  // The Board order inputs, built from daemon state the way `App.tsx` builds them.
  const residents = residentRunsBySession(sessions, inputs.residentRuns);
  const pinned = new Set<string>();
  for (const [sessionId, run] of residents) if (residentMarker(run.settings).pin) pinned.add(sessionId);
  const awaiting = new Set<string>();
  for (const session of sessions) if (isAwaiting(session, now)) awaiting.add(session.id);
  const orderInputs: BoardOrderInputs = {
    held: heldSessions(inputs.workflowRuns),
    pinnedResidents: pinned,
    awaiting,
    stalls: stalledSessions(inputs.stalls, dismissed, true),
    pipelineCommissionById: new Map(inputs.pipelineCommissions.map((commission) => [commission.id, commission])),
    pipelineRunByKey: new Map(inputs.pipelineRuns.map((run) => [pipelineRunKeyOf(run), run])),
    blockedPlacement: ui.blockedPlacement,
    groupByRepo: ui.groupBoardByRepo,
  };

  // Replies count toward to read here as they do on the dashboard; mutes leave them out.
  const replies = inputs.voiceReplies?.length
    ? { voiceReplies: inputs.voiceReplies, mutedReplySpeakers: new Set((inputs.replyMutes ?? []).map((mute) => mute.sourceKey)) }
    : {};
  const focusedInbox = inputs.focusedInbox === true;
  let fold: AttentionFold;
  if (dismissed === null || snoozes === null) {
    fold = foldWhileDismissalsUnknown(inputs.reports, sessions, undefined, { categories, inboxRules: true, focusedInbox, ...replies });
  } else {
    // Idle's Stalled section, ordered over the placed fleet with no search filter: the stalls
    // the Stuck rows leave to it (`stalledDrawn` in `App.tsx`).
    const stalledDrawn = stalledInOrder(orderBoard(placedFleet(sessions, residents, ui.residentPlacement), orderInputs).groups);
    fold = foldAttention({
      sessions,
      workflowRuns: inputs.workflowRuns,
      reviews: inputs.reviews,
      residentRuns: inputs.residentRuns,
      ensembles: inputs.ensembles,
      pipelineRuns: inputs.pipelineRuns,
      pipelineCommissions: inputs.pipelineCommissions,
      tasks: inputs.tasks,
      dismissed,
      reports: inputs.reports,
      ...replies,
      categories,
      inboxRules: true,
      focusedInbox,
      snoozes,
      now,
      ...(inputs.stalls ? { stalls: inboxStalls(inputs.stalls, stalledDrawn) } : {}),
      ...(inputs.worktreeCleanupAttention ? { worktreeCleanupAttention: inputs.worktreeCleanupAttention } : {}),
      ...(inputs.systemNotifications ? { systemNotifications: inputs.systemNotifications } : {}),
    });
  }

  return { fold, held: dismissed === null || snoozes === null, orderInputs };
}
