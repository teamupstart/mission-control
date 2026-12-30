import type { Session } from "@shared/types.ts";
import { V2_CARD_TITLES } from "@shared/workflow-v2/cards.ts";
import type {
  V2EvidenceView, V2FindingView, V2MemberView, V2ResultView, V2RoundView, V2RunAction, WorkflowV2RunDetails,
} from "@shared/workflow-v2/details.ts";
import { V2_RESULT_LABELS, v2RunLabel } from "@shared/workflow-v2/label.ts";
import { v2RunIsOpen, type V2Wait } from "@shared/workflow-v2/lists.ts";
import { V2_SUMMARY_STATUS } from "@shared/workflow-v2/summary.ts";
import { workflowStages } from "@shared/workflow-v2/walk.ts";
import type { WorkflowBinding, WorkflowBindingSummary, WorkflowRunSummary, WorkflowVersion } from "@shared/workflow.ts";
import type { V2Evidence } from "./evidence.ts";
import type { BindingRow, EvidenceRow, MessageRow, ResultRow, RunRow, V2Store } from "./store.ts";

// What the rest of Mission Control and the run page read. Everything here is worked out from the
// tables each time, so it can't disagree with them.

export interface Named { version: WorkflowVersion | null; name: string }

const failedNow = (run: RunRow, rows: readonly ResultRow[]): number =>
  rows.filter((row) => row.round === run.round && row.outcome === "failed").length;

export function runSummary(run: RunRow, binding: BindingRow, named: Named, rows: readonly ResultRow[]): WorkflowRunSummary {
  const active = rows.filter((row) => row.round === run.round && row.kind === "judge" && row.state !== "done")
    .map((row) => run.members[row.nodeId]?.name ?? "A judge");
  const pr = run.prs[0];
  return {
    id: run.id,
    engine: "v2",
    label: v2RunLabel(run),
    bindingId: binding.id,
    workflowId: named.version?.workflowId ?? run.workflowVersionId,
    workflowName: named.name,
    workflowVersion: named.version?.version ?? 0,
    sessionId: binding.sessionLeftAt === null ? binding.sessionId : null,
    noteKey: binding.noteKey,
    ...(binding.sessionName ? { sessionName: binding.sessionName } : {}),
    bindingState: bindingState(binding, run),
    wakeAt: run.nextAt,
    attention: run.state === "asking"
      ? { need: "hard", stopKey: run.cardReviewId ?? run.id, since: run.updatedAt, cause: run.cardKind ? V2_CARD_TITLES[run.cardKind] : "It asks you" }
      : null,
    status: V2_SUMMARY_STATUS[run.state],
    phase: run.state,
    round: run.round,
    deliveryMode: binding.deliveryMode,
    maxRepairRounds: binding.maxRepairRounds + run.extraRounds,
    activePersonaNames: active,
    failedPersonaCount: failedNow(run, rows),
    bypassedPersonaReview: run.result === "accepted" || run.result === "not_reviewed",
    gate: "none",
    gatePrNumber: pr?.number ?? null,
    gateHeadShort: null,
    reviewPosture: null,
    startedAt: run.createdAt,
    updatedAt: run.updatedAt,
  };
}

/** A binding owns its session until a run of it finishes. A run you stopped leaves it in charge. */
export function bindingState(binding: BindingRow, latest: RunRow | null): WorkflowBinding["state"] {
  if (binding.state === "archived") return "archived";
  return latest?.state === "finished" ? "paused" : "active";
}

export function bindingSummary(binding: BindingRow, latest: RunRow | null, named: Named): WorkflowBindingSummary {
  return {
    id: binding.id,
    workflowVersionId: binding.workflowVersionId,
    workflowId: named.version?.workflowId ?? binding.workflowVersionId,
    workflowName: named.name,
    workflowVersion: named.version?.version ?? 0,
    noteKey: binding.noteKey,
    sessionId: binding.sessionLeftAt === null ? binding.sessionId : null,
    repoRoot: null,
    triggerMode: binding.triggerMode,
    deliveryMode: binding.deliveryMode,
    state: bindingState(binding, latest),
    updatedAt: binding.updatedAt,
  };
}

export function wireBinding(binding: BindingRow, latest: RunRow | null, session: Session | null): WorkflowBinding {
  return {
    id: binding.id,
    workflowVersionId: binding.workflowVersionId,
    noteKey: binding.noteKey,
    sessionId: binding.sessionLeftAt === null ? binding.sessionId : null,
    ...(binding.taskId ? { ownerTaskId: binding.taskId } : {}),
    // One binding covers every repository of its task.
    repoRoot: "",
    sessionAgent: binding.sessionAgent,
    sessionName: binding.sessionName,
    sessionCwd: binding.sessionCwd,
    sessionRepoRoot: session?.repoRoot ?? null,
    triggerMode: binding.triggerMode,
    deliveryMode: binding.deliveryMode,
    state: bindingState(binding, latest),
    maxRepairRounds: binding.maxRepairRounds,
    judgeRepairPolicy: { maxRounds: binding.judgeLimitRounds, exhaustion: binding.judgeLimitThen },
    createdAt: binding.createdAt,
    updatedAt: binding.updatedAt,
  };
}

export interface DetailsInput {
  store: V2Store;
  evidence: V2Evidence;
  run: RunRow;
  binding: BindingRow;
  named: Named;
  session: Session | null;
  /** Why nothing can be typed into the session now, or null. */
  held: V2Wait | null;
}

export function runDetails(input: DetailsInput): WorkflowV2RunDetails {
  const { store, run, binding, named } = input;
  const rows = store.resultsOf(run.id);
  const messages = store.messagesOf(run.id);
  const nameOf = (nodeId: string): string => run.members[nodeId]?.name ?? "A member that was removed";
  const viewOf = (row: ResultRow): V2ResultView => ({
    nodeId: row.nodeId, kind: row.kind, name: nameOf(row.nodeId), state: row.state, outcome: row.outcome,
    note: row.note, summary: row.summary, findings: row.findings, reusedRound: row.reusedRound, tries: row.tries,
    nextAt: row.nextAt, error: row.error, runner: row.runner, model: row.model, exitCode: row.exitCode,
    outputKey: row.outputRef, startedAt: row.createdAt, finishedAt: row.finishedAt,
  });
  const now = rows.filter((row) => row.round === run.round);
  const stages: V2MemberView[][] = named.version
    ? workflowStages(named.version.graph).map((stage) => stage.map(({ nodeId, kind }): V2MemberView => {
      const member = run.members[nodeId];
      const row = now.find((item) => item.nodeId === nodeId);
      return {
        nodeId, kind, name: nameOf(nodeId), limit: member?.limit ?? null, atLimit: member?.limit != null ? member.atLimit : null,
        off: member?.off ?? false, feedback: member?.feedback ?? null, result: row ? viewOf(row) : null,
      };
    }))
    : [];
  const rounds = store.roundsOf(run.id);
  const waiting = waitingOf(input, now, messages);
  return {
    summary: runSummary(run, binding, named, rows),
    state: run.state,
    result: run.result,
    sentence: sentenceOf(run, now, waiting?.text ?? null, nameOf),
    waiting,
    stages,
    rounds: rounds.map((round): V2RoundView => ({
      round: round.round,
      startedBy: round.startedBy,
      summary: round.summary,
      request: round.requestText,
      startedAt: round.createdAt,
      finishedAt: round.outcome ? round.updatedAt : null,
      copies: round.copies.flatMap((copy) => copy.repos.map((repo) => ({
        repoSlot: repo.slot, repoName: repo.name, takenAt: copy.takenAt, commit: repo.commit, base: repo.base,
        note: repo.note, filesChanged: repo.files.length, insertions: repo.insertions, deletions: repo.deletions,
        files: repo.files.map((file) => file.path), diffKey: repo.diffSha,
      }))),
      results: rows.filter((row) => row.round === round.round).map(viewOf),
    })).reverse(),
    findings: openFindings(rows, nameOf),
    evidence: input.evidence.latest(run, run.round).map((row) => evidenceView(row, run.id)),
    messages: messages.map((message) => ({
      id: message.id, kind: message.kind, state: message.state, round: message.round, text: message.text,
      createdAt: message.createdAt, sentAt: message.sentAt,
    })),
    notes: run.state === "finished" ? run.notes : notesOf(run, rows, rounds.at(-1)?.copies.at(-1)?.repos ?? []),
    pullRequests: run.prs,
    events: store.eventsOf(run.id).map((event) => ({ id: event.id, at: event.createdAt, kind: event.kind, text: event.text })),
    card: run.cardReviewId && run.cardKind
      ? { reviewId: run.cardReviewId, kind: run.cardKind, title: V2_CARD_TITLES[run.cardKind], nodeId: run.cardNodeId }
      : null,
    actions: actionsOf(run, binding, store),
    binding: {
      id: binding.id, sessionId: binding.sessionLeftAt === null ? binding.sessionId : null,
      sessionName: binding.sessionName, deliveryMode: binding.deliveryMode,
    },
    limits: { maxRepairRounds: binding.maxRepairRounds, extraRounds: run.extraRounds },
  };
}

function evidenceView(row: EvidenceRow, runId: string): V2EvidenceView {
  return {
    id: row.id, kind: row.kind, caption: row.caption, label: row.path, round: row.round, earlier: row.runId !== runId,
    bytes: row.bytes, mime: row.mime, exitCode: row.exitCode, fileKey: row.droppedReason ? null : row.sha256,
    dropped: row.droppedReason ?? (row.sha256 ? null : "Its content isn't kept any more."),
  };
}

/** What each judge or Command last said, where that was a no. */
export function openFindings(rows: readonly ResultRow[], nameOf: (nodeId: string) => string): V2FindingView[] {
  const latest = new Map<string, ResultRow>();
  for (const row of rows) {
    if (row.state === "done" && row.outcome !== "skipped" && row.round >= (latest.get(row.nodeId)?.round ?? 0)) latest.set(row.nodeId, row);
  }
  return [...latest.values()].filter((row) => row.outcome === "failed").flatMap((row) =>
    row.findings.map((finding) => ({ ...finding, nodeId: row.nodeId, judge: nameOf(row.nodeId), round: row.round })));
}

/** What a reader of the result should know that the result itself doesn't say. */
export function notesOf(run: RunRow, rows: readonly ResultRow[], repos: ReadonlyArray<{ name: string; note: string | null }>): string[] {
  const notes: string[] = [];
  const nameOf = (nodeId: string): string => run.members[nodeId]?.name ?? "A member";
  for (const member of Object.values(run.members)) if (member.off && member.offNote) notes.push(`${member.name}: ${member.offNote}`);
  for (const row of rows) {
    if (row.round !== run.round || row.state !== "done" || !row.note || run.members[row.nodeId]?.off) continue;
    notes.push(row.outcome === "skipped" ? `${nameOf(row.nodeId)} was skipped. ${row.note}` : row.note);
  }
  const open = openFindings(rows, nameOf);
  if (open.length > 0) notes.push(`${open.length === 1 ? "One finding is" : `${open.length} findings are`} still open.`);
  for (const repo of repos) if (repo.note) notes.push(`${repo.name}: ${repo.note}`);
  return [...new Set(notes)];
}

/** The buttons that do something right now. */
export function actionsOf(run: RunRow, binding: BindingRow, store: V2Store): V2RunAction[] {
  const actions: V2RunAction[] = [];
  if (run.state === "working") actions.push("submit");
  if (v2RunIsOpen(run.state)) actions.push("stop", "rounds", "members", "feedback");
  else if (binding.state === "active" && store.latestRunOf(binding.id)?.id === run.id) actions.push("review-again");
  return actions;
}

const list = (names: readonly string[]): string =>
  names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;

function sentenceOf(run: RunRow, now: readonly ResultRow[], waiting: string | null, nameOf: (id: string) => string): string {
  switch (run.state) {
    case "judging": {
      const running = now.filter((row) => row.state === "running").map((row) => nameOf(row.nodeId));
      return running.length > 0 ? `Round ${run.round} is being reviewed by ${list(running)}.` : waiting ?? `Round ${run.round} is being reviewed.`;
    }
    case "working":
    case "step":
    case "asking":
      return waiting ?? v2RunLabel(run);
    case "finished":
      return run.result === "passed" ? `Every judge passed the work in round ${run.round}.`
        : `${run.result ? V2_RESULT_LABELS[run.result] : "Finished"} after round ${run.round}.`;
    case "stopped":
      return `The run was stopped. ${run.endedReason ?? ""}`.trim();
  }
}

/** What the run waits for, in words. The states that aren't in this phase have none yet. */
function waitingOf(input: DetailsInput, now: readonly ResultRow[], messages: readonly MessageRow[]): WorkflowV2RunDetails["waiting"] {
  const { run, held } = input;
  const name = (nodeId: string): string => run.members[nodeId]?.name ?? "A judge";
  if (run.state === "asking") {
    return { for: "card", until: null, text: `${run.cardKind ? V2_CARD_TITLES[run.cardKind] : "The run asks you"}. Answer the card in the inbox.` };
  }
  if (run.state === "judging") {
    if (run.waitKind === "copy") {
      const error = copyError(run);
      return error
        ? { for: "copy", until: run.nextAt, text: `The work couldn't be copied for the judges: ${error}. It is tried again every few seconds.` }
        : { for: "copy", until: null, text: "The work is being copied for the judges." };
    }
    const retry = now.filter((row) => row.state === "retry");
    if (retry.length > 0 && !now.some((row) => row.state === "running")) {
      const until = Math.min(...retry.map((row) => row.nextAt ?? 0));
      return { for: "judge", until, text: `${list(retry.map((row) => name(row.nodeId)))} couldn't run: ${retry[0]!.error ?? "no reason was given"}. It is tried again every 10 minutes, and the work isn't passed without it.` };
    }
    return null;
  }
  if (run.state !== "working") return null;
  const message = messages.filter((item) => item.kind === "findings" && item.round === run.round).at(-1);
  switch (message?.state) {
    case "preview":
      return { for: "preview_delivery", until: null, text: "The findings are ready below. Nothing is typed into the session, so copy them to it yourself." };
    case "unsure":
      return { for: "message", until: null, text: "The findings may not have reached the session. Check it, and send them yourself if they aren't there." };
    case "waiting":
    case "sending":
      return { for: held ?? "message", until: message.nextAt, text: HELD_TEXT[held ?? "message"] ?? HELD_TEXT.message! };
    default:
      return held === "no_session" || held === "session_paused" || held === "session_question"
        ? { for: held, until: null, text: WORK_TEXT[held]! }
        : { for: "session_work", until: null, text: `The session is making the changes from round ${run.round}. It submits when it is done, or you can submit for it.` };
  }
}

const HELD_TEXT: Partial<Record<V2Wait, string>> = {
  no_session: "The findings are waiting, because the session is gone.",
  session_paused: "The findings are waiting, because you paused the session.",
  session_question: "The findings are waiting until you have answered the session's question.",
  message: "The findings are sent as soon as the session is idle.",
};
const WORK_TEXT: Partial<Record<V2Wait, string>> = {
  no_session: "The session is gone, so nobody is making the changes. You can still submit the work or stop the run.",
  session_paused: "You paused the session while it was making the changes.",
  session_question: "The session is waiting for your answer to its question.",
};

export function copyError(run: RunRow): string | null {
  const outage = run.outage as { copy?: string } | null;
  return outage?.copy ?? null;
}
