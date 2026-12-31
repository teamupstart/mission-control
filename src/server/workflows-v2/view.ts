import type { Session } from "@shared/types.ts";
import { V2_CARD_TITLES } from "@shared/workflow-v2/cards.ts";
import type {
  V2EvidenceView, V2FindingView, V2MemberView, V2ResultView, V2RoundView, V2RunAction, WorkflowV2RunDetails,
} from "@shared/workflow-v2/details.ts";
import { activityField } from "@shared/workflow-activity.ts";
import { V2_RESULT_LABELS, v2RunLabel } from "@shared/workflow-v2/label.ts";
import { isRoundStarter, v2RunIsOpen } from "@shared/workflow-v2/lists.ts";
import { V2_SUMMARY_STATUS } from "@shared/workflow-v2/summary.ts";
import { workflowStages } from "@shared/workflow-v2/walk.ts";
import type { WorkflowBinding, WorkflowBindingSummary, WorkflowRunSummary, WorkflowVersion } from "@shared/workflow.ts";
import { partsOf, slotOfNode } from "./command-rows.ts";
import type { V2Evidence } from "./evidence.ts";
import { outageOf, wasUnavailable } from "./outage.ts";
import type { BindingRow, EventRow, EvidenceRow, ResultRow, RunRow, V2Store } from "./store.ts";
import type { Waiting } from "./tend.ts";

// What the rest of Mission Control and the run page read. Everything here is worked out from the
// tables each time, so it can't disagree with them.

export interface Named { version: WorkflowVersion | null; name: string }

const failedNow = (run: RunRow, rows: readonly ResultRow[]): number =>
  rows.filter((row) => row.round === run.round && row.outcome === "failed").length;

/** What only the engine's memory knows: the copy under way, and the rows whose member is at work. */
export interface AtWork { copying: boolean; rows: ReadonlySet<string> }

/** What the run has at work. A step is the session's own turn, so it is never in it. */
function activityOf(run: RunRow, named: Named, rows: readonly ResultRow[], { copying, rows: working }: AtWork): Pick<WorkflowRunSummary, "activity"> {
  if (!v2RunIsOpen(run.state)) return {};
  const due = rows.filter((row) => row.round === run.round && row.kind !== "step" && (row.state === "running" || row.state === "retry"));
  const running = due.filter((row) => row.state === "running" && working.has(row.id));
  const commands = running.filter((row) =>
    row.kind === "command" && !(named.version && slotOfNode(named.version.graph, row.nodeId) === "inspector")).length;
  return activityField({ reviewers: running.length - commands, commands, waiting: due.length - running.length, preparing: copying });
}

export function runSummary(
  run: RunRow, binding: BindingRow, named: Named, rows: readonly ResultRow[], askedAt: number, atWork: AtWork,
): WorkflowRunSummary {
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
      ? { need: "hard", stopKey: run.cardReviewId ?? run.id, since: askedAt, cause: run.cardKind ? V2_CARD_TITLES[run.cardKind] : "It asks you" }
      : null,
    status: V2_SUMMARY_STATUS[run.state],
    phase: run.state,
    round: run.round,
    deliveryMode: binding.deliveryMode,
    maxRepairRounds: binding.maxRepairRounds + run.extraRounds,
    ...activityOf(run, named, rows, atWork),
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
  /** What the run waits for while the work is with the session, or null. */
  inHand: Waiting | null;
  atWork: AtWork;
}

export function runDetails(input: DetailsInput): WorkflowV2RunDetails {
  const { store, run, binding, named } = input;
  const rows = store.resultsOf(run.id);
  const messages = store.messagesOf(run.id);
  const nameOf = (nodeId: string): string => run.members[nodeId]?.name ?? "A member that was removed";
  const viewOf = (row: ResultRow): V2ResultView => ({
    id: row.id, nodeId: row.nodeId, kind: row.kind, name: nameOf(row.nodeId), state: row.state, outcome: row.outcome,
    note: row.note, summary: row.summary, findings: row.findings, reusedRound: row.reusedRound, tries: row.tries,
    nextAt: row.nextAt, error: row.error, unavailable: wasUnavailable(row), runner: row.runner, model: row.model, exitCode: row.exitCode,
    outputKey: row.outputRef, parts: partsOf(row).repos ?? [], startedAt: row.createdAt, finishedAt: row.finishedAt,
  });
  const now = rows.filter((row) => row.round === run.round);
  const stages: V2MemberView[][] = named.version
    ? workflowStages(named.version.graph).map((stage) => stage.map(({ nodeId, kind }): V2MemberView => {
      const member = run.members[nodeId];
      const row = now.find((item) => item.nodeId === nodeId);
      const node = named.version!.graph.nodes.find((item) => item.id === nodeId);
      return {
        nodeId, kind, name: nameOf(nodeId), limit: member?.limit ?? null, atLimit: member?.limit != null ? member.atLimit : null,
        off: member?.off ?? false, feedback: member?.feedback ?? null,
        completion: node?.kind === "session_action" ? node.action.completion.kind : null, result: row ? viewOf(row) : null,
      };
    }))
    : [];
  const rounds = store.roundsOf(run.id);
  const waiting = waitingOf(input, now);
  return {
    summary: runSummary(run, binding, named, rows, store.askedAt(run), input.atWork),
    state: run.state,
    result: run.result,
    endedAt: run.endedAt,
    sentence: sentenceOf(run, now, waiting?.text ?? null, nameOf),
    waiting,
    stages,
    rounds: rounds.map((round): V2RoundView => ({
      round: round.round,
      // An ensemble is Mission Control too. Its summary says which one it was.
      startedBy: isRoundStarter(round.startedBy) ? round.startedBy : "mission_control",
      summary: round.summary,
      request: round.requestText,
      startedAt: round.createdAt,
      finishedAt: round.outcome ? round.updatedAt : null,
      copies: round.copies.flatMap((copy) => copy.repos.map((repo) => ({
        repoSlot: repo.slot, repoName: repo.name, takenAt: copy.takenAt, commit: repo.commit || null, base: repo.base,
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
    events: store.eventsOf(run.id).map((event) => ({ id: event.id, at: event.createdAt, kind: event.kind, text: eventText(event) })),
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

/** What happened, with the note you wrote when you answered a card or gave more rounds. */
function eventText({ text, data }: EventRow): string {
  const note = (data as { note?: unknown } | null)?.note;
  return typeof note === "string" && note ? `${text} You wrote: ${note}` : text;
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
    notes.push(row.kind === "step" ? `${nameOf(row.nodeId)}: ${row.note}`
      : row.outcome === "skipped" ? `${nameOf(row.nodeId)} was skipped. ${row.note}` : row.note);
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
  if (store.resultsOf(run.id).some((row) => row.round === run.round && row.kind === "step" && row.state !== "done")) actions.push("skip-step");
  if (v2RunIsOpen(run.state)) actions.push("stop", "rounds", "members", "feedback");
  else if (binding.state === "active" && store.latestRunOf(binding.id)?.id === run.id) actions.push("review-again");
  actions.push("download");
  return actions;
}

const list = (names: readonly string[]): string =>
  names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;

function sentenceOf(run: RunRow, now: readonly ResultRow[], waiting: string | null, nameOf: (id: string) => string): string {
  switch (run.state) {
    case "judging": {
      const running = (command: boolean): string[] =>
        now.filter((row) => row.state === "running" && (row.kind === "command") === command).map((row) => nameOf(row.nodeId));
      const judges = running(false);
      const commands = running(true);
      const said = [
        judges.length > 0 ? `Round ${run.round} is being reviewed by ${list(judges)}.` : "",
        commands.length > 0 ? `${list(commands)} ${commands.length === 1 ? "is" : "are"} running${judges.length > 0 ? "" : ` in round ${run.round}`}.` : "",
      ].filter(Boolean).join(" ");
      return said || (waiting ?? `Round ${run.round} is being reviewed.`);
    }
    case "working":
    case "step":
    case "asking":
      return waiting ?? v2RunLabel(run);
    case "finished":
      return [
        run.result === "passed" ? `${now.some((row) => row.kind === "command") ? "Every check passed" : "Every judge passed the work"} in round ${run.round}.`
          : `${run.result ? V2_RESULT_LABELS[run.result] : "Finished"} after round ${run.round}.`,
        run.cardKind ? `${V2_CARD_TITLES[run.cardKind]}. Answer the card in the inbox.` : "",
      ].filter(Boolean).join(" ");
    case "stopped":
      return `The run was stopped. ${run.endedReason ?? ""}`.trim();
  }
}

/** What the run waits for, in words. */
function waitingOf({ run, inHand }: DetailsInput, now: readonly ResultRow[]): Waiting | null {
  const name = (nodeId: string): string => run.members[nodeId]?.name ?? "A judge";
  if (run.state === "asking") {
    return run.cardKind === "no_judge"
      ? { for: "card", until: run.nextAt, text: "No judge could run. One of them is tried again every few minutes, and the review goes on when it answers. You can also answer the card in the inbox." }
      : { for: "card", until: null, text: `${run.cardKind ? V2_CARD_TITLES[run.cardKind] : "The run asks you"}. Answer the card in the inbox.` };
  }
  if (run.state !== "judging") return inHand;
  if (run.waitKind === "copy") {
    const failing = outageOf(run).copy;
    return failing
      ? { for: "copy", until: run.nextAt, text: `The work couldn't be copied for the judges: ${failing.error}. If it still can't be copied after two minutes, they get what there is.` }
      : { for: "copy", until: null, text: "The work is being copied for the judges." };
  }
  const retry = now.filter((row) => row.state === "retry");
  if (retry.length === 0 || now.some((row) => row.state === "running")) return null;
  const until = Math.min(...retry.map((row) => row.nextAt ?? 0));
  return { for: retry.every((row) => row.kind === "command") ? "command" : "judge", until, text: `${list(retry.map((row) => name(row.nodeId)))} couldn't run: ${retry[0]!.error ?? "no reason was given"}. After about an hour of tries it is skipped with a note.` };
}
