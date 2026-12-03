import type { MissionReport, ReportItem, Session, Task } from "@shared/types.ts";
import {
  RECENT_TASKS_CAP,
  backlogTasks,
  finishedTasks,
  isBacklogTask,
  isProviderOwnedTask,
  sessionlessRunningTasks,
  needsYouReason,
  reportBucket,
  type ReportBucket,
} from "@shared/session.ts";
import {
  pipelineCommissionAttentionEntries,
  type PipelineCommissionAttention,
  type PipelineCommission,
  type PipelineRun,
} from "@shared/pipeline.ts";

type ReportSnapshot = {
  sessions: Session[];
  tasks: Task[];
  pipelineCommissions?: PipelineCommission[];
  pipelineRuns?: PipelineRun[];
};

/** Count the same buckets the full report renders, with optional visitors for its rows. */
export function reportCounts(snap: ReportSnapshot, rows?: {
  session: (session: Session, bucket: Exclude<ReportBucket, "exited">, attention?: PipelineCommissionAttention) => void;
  commission: (commission: PipelineCommission, attention: PipelineCommissionAttention) => void;
}): MissionReport["counts"] {
  const entries = snap.pipelineCommissions?.length ? pipelineCommissionAttentionEntries({
    commissions: snap.pipelineCommissions,
    tasks: snap.tasks,
    runs: snap.pipelineRuns,
    sessions: snap.sessions,
  }) : [];
  const attentionByTask = new Map(entries.flatMap(({ commission, attention }) =>
    attention ? [[commission.taskId, { commission, attention }] as const] : []));
  const represented = new Set<string>();
  const counts = { sessions: 0, working: 0, idle: 0, needsYou: 0, exited: 0, backlog: 0 };

  for (const session of snap.sessions) {
    const bucket = reportBucket(session, snap.sessions);
    if (bucket === "exited") {
      counts.exited++;
      continue;
    }
    counts.sessions++;
    const pipeline = session.task ? attentionByTask.get(session.task.id) : undefined;
    if (pipeline) represented.add(pipeline.commission.id);
    const effective = pipeline ? "needs-you" : bucket;
    counts[effective === "needs-you" ? "needsYou" : effective]++;
    rows?.session(session, effective, pipeline?.attention);
  }
  for (const { commission, attention } of entries) {
    if (!attention || represented.has(commission.id)) continue;
    counts.needsYou++;
    rows?.commission(commission, attention);
  }
  for (const task of snap.tasks) if (isBacklogTask(task)) counts.backlog++;
  return counts;
}

/**
 * Project live registry data into a roundup report - the `/bearings` analog. Buckets
 * sessions with the SAME shared logic the UI uses, joins each to its dispatched
 * task for intent + branch, and folds tasks into a backlog + recent-outcomes list.
 */
export function buildReport(
  snap: ReportSnapshot,
  now: number = Date.now(),
  presentText: (text: string) => string = (text) => text,
): MissionReport {
  const taskById = new Map(snap.tasks.map((t) => [t.id, t]));

  const toItem = (s: Session, reason = ""): ReportItem => {
    const task = s.task ? taskById.get(s.task.id) : undefined;
    return {
      sessionId: s.id,
      name: s.name,
      kind: s.task?.kind ?? null,
      branch: s.gitBranch ?? task?.branch ?? null,
      activity: s.activity === null ? null : presentText(s.activity),
      reason: reason ? presentText(reason) : reason,
      taskTitle: s.task?.title ?? null,
      outcome: s.task?.outcome ?? null,
      outcomeUrl: s.task?.outcomeUrl ?? null,
    };
  };

  const needsYou: ReportItem[] = [];
  const working: ReportItem[] = [];
  const idle: ReportItem[] = [];
  const counts = reportCounts(snap, {
    session(s, bucket, attention) {
      if (attention) needsYou.push(toItem(s, `${attention.title}: ${attention.detail}`));
      else if (bucket === "needs-you") needsYou.push(toItem(s, needsYouReason(s, snap.sessions) ?? "needs you"));
      else if (bucket === "idle") idle.push(toItem(s));
      else working.push(toItem(s));
    },
    commission(commission, attention) {
      const task = taskById.get(commission.taskId);
      needsYou.push({
        sessionId: `pipeline:${commission.id}`,
        name: commission.handoff?.planSlug ?? `Pipeline commission ${commission.id.slice(0, 8)}`,
        kind: "pipeline",
        branch: commission.authoringBranch,
        activity: null,
        reason: presentText(`${attention.title}: ${attention.detail}`),
        taskTitle: task?.title ?? null,
        outcome: task?.outcome ?? null,
        outcomeUrl: task?.outcomeUrl ?? null,
      });
    },
  });

  const backlog = backlogTasks(snap.tasks);
  const finished = finishedTasks(snap.tasks);
  const recent = finished.slice(0, RECENT_TASKS_CAP);

  return {
    generatedAt: now,
    counts,
    needsYou,
    working,
    idle,
    backlog,
    sessionless: sessionlessRunningTasks(snap.tasks, snap.sessions),
    recent,
    recentTruncated: finished.length > recent.length,
  };
}

/** Render a report as a compact, copy-pasteable markdown digest ("current bearings"). */
export function renderReportMarkdown(r: MissionReport): string {
  const stamp = new Date(r.generatedAt).toISOString().slice(0, 16).replace("T", " ");
  const lines: string[] = [`# Mission bearings - ${stamp}`];

  const branch = (b: string | null) => (b ? `  [${b}]` : "");
  const kind = (k: ReportItem["kind"]) => (k ? ` (${k})` : "");
  const named = (i: ReportItem) => (i.taskTitle ? `"${i.taskTitle}"` : i.name);

  lines.push("", `Needs you (${r.needsYou.length})`);
  for (const i of r.needsYou) lines.push(`- ${named(i)}${kind(i.kind)} - ${i.reason}${branch(i.branch)}`);

  lines.push("", `Working (${r.working.length})`);
  for (const i of r.working) {
    const act = i.activity ? ` - ${i.activity}` : "";
    lines.push(`- ${named(i)}${kind(i.kind)}${act}${branch(i.branch)}`);
  }

  lines.push("", `Idle (${r.idle.length})`);
  for (const i of r.idle) lines.push(`- ${named(i)}${kind(i.kind)}${branch(i.branch)}`);

  // Priority leads the line because the list is already sorted by it - the digest reads
  // top-down as a triage order, and a reader who pastes it elsewhere keeps that order.
  // Both marks are omitted entirely when unset, so an untriaged backlog reads as before.
  // The same split Sitrep draws: lost tasks wait on the operator, provider-owned ones do not.
  const lost = r.sessionless.filter((t) => !isProviderOwnedTask(t));
  const providerOwned = r.sessionless.filter(isProviderOwnedTask);
  if (lost.length > 0) {
    lines.push("", `Lost tasks (${lost.length})`);
    for (const t of lost) lines.push(`- "${t.title}" (${t.kind}) - running; no session is attached, so nothing will finish it`);
  }
  if (providerOwned.length > 0) {
    lines.push("", `Pipeline runs without sessions (${providerOwned.length})`);
    for (const t of providerOwned) lines.push(`- "${t.title}" (${t.kind}) - running; its Pipeline run still owns it`);
  }

  lines.push("", `Backlog (${r.backlog.length})`);
  for (const t of r.backlog) {
    const prio = t.priority ? `[${t.priority}] ` : "";
    const labels = t.labels.length > 0 ? ` {${t.labels.join(", ")}}` : "";
    // Rides in the kind group rather than as a mark of its own: a digest pasted
    // elsewhere is read as a list of what is queued, and a parked item that looks
    // identical to a live one is the one line in it that is not true.
    const kind = t.enabled ? t.kind : `${t.kind}, disabled`;
    lines.push(`- ${prio}"${t.title}" (${kind})${labels} - ${t.repoRoot}`);
  }

  lines.push("", `Recent outcomes (${r.recent.length}${r.recentTruncated ? "+" : ""})`);
  for (const t of r.recent) {
    const tail = t.outcome ? ` - ${t.outcome}` : t.error ? ` - ${t.error}` : "";
    lines.push(`- "${t.title}" ${t.status}${tail}`);
  }
  if (r.recentTruncated) lines.push(`  (older outcomes omitted)`);

  return lines.join("\n") + "\n";
}
