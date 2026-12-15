import { AGENT_IDENTITY } from "./agent.ts";
import type { ResidentRosterEntry } from "./home-dispatch-resident-profiles.ts";
import type { HomeDispatchInbox, HomeDispatchInboxItem, InboxState } from "./home-dispatch.ts";
import type {
  HerdrTaskLabel,
  HerdrTree,
  HerdrTreeGroup,
  HerdrTreeNeed,
  HerdrTreePullRequest,
  HerdrTreeResident,
  HerdrTreeRequest,
  HerdrTreeRounds,
  HerdrTreeSession,
  HerdrTreeStage,
  HerdrTreeStatus,
  HerdrTreeTask,
} from "./herdr-tree.ts";
import { TASK_KIND_INFO } from "./task.ts";
import type { Session, SessionState } from "./types.ts";
import { workflowRunIsOpen } from "./workflow.ts";

/** How a panel shows a session: its own Herdr app terminal, or what a new terminal runs. */
export type TreeSessionShow = { terminal: string } | { argv: readonly string[] };

/** What the tree needs to know that the registry's records do not say. */
export interface TreeFacts {
  /** How the session can be shown, or null when it cannot be opened at all. */
  show(session: Session): TreeSessionShow | null;
  /** When the request was asked, or null when the review is gone. */
  waitingSince(reviewId: string): number | null;
}

/** A task's label by its inbox state, so the Sessions panel's sections and the dashboard agree. */
const STATE_LABEL: Record<InboxState, HerdrTaskLabel> = {
  waiting: "Needs you",
  blocked: "Blocked",
  failed: "Failed",
  running: "Running",
  ready: "Ready",
  queued: "Backlog",
  shelved: "Backlog",
};

/** A label's colour in the Herdr app's status words: what needs the operator is `blocked`. */
const LABEL_STATUS: Record<HerdrTaskLabel, HerdrTreeStatus> = {
  Running: "working",
  Ready: "done",
  Backlog: "idle",
  "Needs you": "blocked",
  Blocked: "blocked",
  Failed: "blocked",
};

const SESSION_STATUS: Record<SessionState, HerdrTreeStatus> = {
  starting: "working",
  working: "working",
  awaiting_input: "blocked",
  awaiting_review: "blocked",
  idle: "idle",
  stopping: "done",
  exited: "done",
};

const SESSION_WORDS: Record<SessionState, string> = {
  starting: "starting",
  working: "working",
  awaiting_input: "waiting for input",
  awaiting_review: "waiting for review",
  idle: "idle",
  stopping: "stopping",
  exited: "ended",
};

const PENDING_WORDS: Record<NonNullable<HomeDispatchInboxItem["pending"]>["kind"], string> = {
  question: "question",
  plan: "approve plan",
  "plan-decisions": "plan decisions",
  diff: "review changes",
  "plan-review": "plan review",
  "resident-request": "request",
};

const STATE_WORDS: Record<InboxState, string> = {
  waiting: "waiting on you",
  blocked: "blocked",
  failed: "failed",
  running: "running",
  ready: "ready",
  queued: "queued",
  shelved: "shelved",
};

/** The second line of a Needs you row: what it is waiting on, else its run, else its PR, else its state. */
export function needLine(item: HomeDispatchInboxItem): string {
  if (item.pending) return `waiting on you: ${PENDING_WORDS[item.pending.kind]}`;
  if (item.run?.blockedReason) return item.run.blockedReason;
  if (item.pr) {
    const checks = item.pr.checks === "failing" ? " · CI failing" : item.pr.checks === "pending" ? " · CI running" : "";
    return `PR #${item.pr.number}${checks}`;
  }
  if (item.run?.phase) return item.run.phase;
  return STATE_WORDS[item.state];
}

/** The second line of a Sessions row: the task's kind, its agent and its model. */
export function taskLine(item: HomeDispatchInboxItem): string {
  const kind = TASK_KIND_INFO[item.kind].label;
  return [
    kind.charAt(0).toUpperCase() + kind.slice(1),
    AGENT_IDENTITY[item.agent].label,
    item.model ?? "default model",
  ].join(" · ");
}

/**
 * The third line of a Sessions row: the after-work Workflow and its round, "Round 1 of 15", out of the
 * repair budget as the dashboard's round line counts it. Round 1 is shown too: it is the number
 * that says how much of the budget a run has left.
 */
export function afterWorkLine(item: HomeDispatchInboxItem): string {
  const run = item.run;
  const name = run?.slug ? run.slug : "No after-work";
  if (!run?.step) return name;
  return [name, run.of ? `Round ${run.step} of ${run.of}` : `Round ${run.step}`].join(" · ");
}

/** The after-work run's stages for the row's pipeline; none until a run with a stage list starts. */
export function taskStages(item: HomeDispatchInboxItem): HerdrTreeStage[] {
  const run = item.run;
  if (!run?.stages) return [];
  return run.stages.map((stage, index) => ({
    name: stage.name,
    tone: stage.tone,
    current: index === run.stageIndex,
    steps: stage.steps ?? [],
  }));
}

/**
 * The after-work run's place in its repair budget, counted as the dashboard's round line is: the
 * denominator is the budget itself ("Round 1 of 15"), since a run is blocked once its round passes it,
 * so the last round it can spend is that number.
 */
export function taskRounds(item: HomeDispatchInboxItem): HerdrTreeRounds | null {
  const run = item.run;
  if (!run) return null;
  const current = run.step ?? 0;
  return { current, total: Math.max(run.of ?? 0, current, 1) };
}

/**
 * The pull requests a row lists. An older daemon sends only the primary's, without its state, so
 * that one is listed as unknown rather than not at all.
 */
export function taskPullRequests(item: HomeDispatchInboxItem): HerdrTreePullRequest[] {
  if (item.prs) {
    return item.prs.map((pr) => ({ number: pr.number, url: pr.url, repo: pr.repoName, state: pr.state, checks: pr.checks }));
  }
  if (!item.pr) return [];
  return [{ number: item.pr.number, url: item.pr.url, repo: item.repoName ?? "", state: null, checks: item.pr.checks }];
}

/** What a session is to its task, as its row names it. */
function sessionLabel(session: Session): string {
  const ensemble = session.task?.ensemble;
  if (ensemble) return ensemble.role;
  if (session.task?.kind === "resident") return "resident";
  return "worker";
}

function sessionRow(session: Session, facts: TreeFacts): HerdrTreeSession {
  const where = session.runtime === "sdk" ? "Agent SDK" : "terminal";
  const show = facts.show(session);
  return {
    id: session.id,
    label: sessionLabel(session),
    line: `${SESSION_WORDS[session.state]} · ${where}`,
    status: SESSION_STATUS[session.state],
    terminal: show && "terminal" in show ? show.terminal : null,
    argv: show && "argv" in show ? [...show.argv] : null,
  };
}

/**
 * A running task's colour: `working` while its worker works or its after-work run is open, `idle`
 * when its worker waits at the prompt with nothing else running. Every other label has one colour.
 */
function taskStatus(item: HomeDispatchInboxItem, label: HerdrTaskLabel, live: readonly Session[]): HerdrTreeStatus {
  if (label !== "Running") return LABEL_STATUS[label];
  if (item.run && workflowRunIsOpen(item.run.status)) return "working";
  if (live.length > 0 && live.every((session) => session.state === "idle")) return "idle";
  return "working";
}

/** The revision a toast is keyed by: a new request, or a new revision of one, alerts again. */
function needRevision(item: HomeDispatchInboxItem): string {
  return item.pending?.revisionHash ?? item.pending?.reviewId ?? `${item.state}:${item.changedAt}`;
}

/** What a Needs you row offers inline, from the inbox's pending request. */
export function requestOf(item: HomeDispatchInboxItem, waitingSince: number): HerdrTreeRequest | null {
  const pending = item.pending;
  if (!pending) return null;
  const kind: HerdrTreeRequest["kind"] = pending.dashboardOnly
    ? "dashboard"
    : pending.kind === "question" || pending.kind === "resident-request"
      ? "question"
      : pending.kind === "plan"
        ? "plan"
        : pending.kind === "plan-review" || pending.kind === "diff"
          ? "review"
          : "dashboard";
  return {
    reviewId: pending.reviewId,
    kind,
    question: pending.question ?? null,
    options: kind === "question" ? [...(pending.options ?? [])] : [],
    allowsText: kind === "dashboard" ? false : pending.allowsText,
    revisionHash: pending.revisionHash ?? null,
    summary: pending.summary ?? null,
    waitingSince,
  };
}

/** The roster entry's fields the Residents tab reads. */
export type ResidentRosterLike = Pick<ResidentRosterEntry, "id" | "name" | "agent" | "model" | "status" | "nextWakeAt">;

/** The resident workers as the tree lists them, in the roster's own order. */
export function treeResidents(roster: readonly ResidentRosterLike[]): HerdrTreeResident[] {
  return roster.map(({ id, name, agent, model, status, nextWakeAt }) => ({ id, name, agent, model, status, nextWakeAt }));
}

/** Where the tree is read from: the change it is at, and the dashboard. */
export interface TreeContext {
  seq: number;
  dashboardUrl: string;
  /** The resident workers, which the inbox does not list until one has a request open. */
  residents?: readonly HerdrTreeResident[];
  /** False for a daemon that cannot launch a resident. Absent means it can. */
  canStartResidents?: boolean;
}

/**
 * The session tree, from one inbox and the registry's sessions.
 *
 * The inbox is the authority on which tasks exist and what they wait on, so the tree is that list
 * regrouped, never a second reading of the task store. `needsYou` is the inbox's own list in the
 * inbox's own order, so the panels, the badge and the banner cannot disagree about what a person
 * owes; ordering by age or by repository is a panel's job, from `waitingSince` and `repoRoot`.
 * Each task lists the live sessions bound to it; an ended one has nothing to open and stays out.
 */
export function buildHerdrTree(
  inbox: HomeDispatchInbox,
  sessions: readonly Session[],
  facts: TreeFacts,
  { seq, dashboardUrl, residents = [], canStartResidents = true }: TreeContext,
): HerdrTree {
  const byTask = new Map<string, Session[]>();
  for (const session of sessions) {
    const taskId = session.task?.id;
    if (!taskId || session.state === "exited") continue;
    byTask.set(taskId, [...(byTask.get(taskId) ?? []), session]);
  }

  const groups = new Map<string, HerdrTreeGroup>();
  const groupOf = (item: HomeDispatchInboxItem): HerdrTreeGroup => {
    const key = item.kind === "resident" ? "residents" : item.repoRoot ? `repo:${item.repoRoot}` : "other";
    let group = groups.get(key);
    if (!group) {
      group = key === "residents"
        ? { kind: "residents", id: key, name: "Residents", root: null, tasks: [] }
        : key === "other"
          ? { kind: "other", id: key, name: "No repository", root: null, tasks: [] }
          : { kind: "repo", id: key, name: item.repoName ?? item.repoRoot ?? key, root: item.repoRoot ?? null, tasks: [] };
      groups.set(key, group);
    }
    return group;
  };

  // Most recently changed first inside a group, ties by id, so the order never depends on the
  // daemon's incidental one: what moved is what the operator looks for.
  const byChange = (a: HomeDispatchInboxItem, b: HomeDispatchInboxItem): number =>
    b.changedAt - a.changedAt || (a.taskId < b.taskId ? -1 : a.taskId > b.taskId ? 1 : 0);
  for (const item of [...inbox.items].sort(byChange)) {
    const label = STATE_LABEL[item.state];
    const live = byTask.get(item.taskId) ?? [];
    const task: HerdrTreeTask = {
      id: item.taskId,
      title: item.title,
      line: taskLine(item),
      afterWork: afterWorkLine(item),
      stages: taskStages(item),
      workflow: item.run?.slug || null,
      rounds: taskRounds(item),
      prs: taskPullRequests(item),
      label,
      status: taskStatus(item, label, live),
      state: item.state,
      changedAt: item.changedAt,
      branch: live.find((session) => session.gitBranch)?.gitBranch ?? null,
      agent: item.agent,
      costUsd: item.costUsd ?? null,
      startedAt: item.startedAt ?? null,
      sessions: live.map((session) => sessionRow(session, facts)),
    };
    groupOf(item).tasks.push(task);
  }

  // Repositories by name, then the ones without a repository, then residents.
  const rank = { repo: 0, other: 1, residents: 2 } as const;
  const ordered = [...groups.values()].sort((a, b) => rank[a.kind] - rank[b.kind] || a.name.localeCompare(b.name) || (a.id < b.id ? -1 : 1));

  const itemsById = new Map(inbox.items.map((item) => [item.taskId, item]));
  const needsYou: HerdrTreeNeed[] = inbox.needsYou.flatMap((taskId) => {
    const item = itemsById.get(taskId);
    if (!item) return [];
    const request = item.pending ? requestOf(item, facts.waitingSince(item.pending.reviewId) ?? item.changedAt) : null;
    return [{
      taskId,
      revision: needRevision(item),
      title: item.title,
      line: needLine(item),
      link: item.pending?.link ?? null,
      alert: request !== null,
      repoRoot: item.repoRoot ?? null,
      request,
    }];
  });

  return { seq, needsYou, groups: ordered, residents: [...residents], canStartResidents, dashboardUrl };
}
