import { AGENT_IDENTITY } from "@shared/agent.ts";
import { TASK_KIND_INFO } from "@shared/task.ts";
import { WORKFLOW_RUN_STATUSES, workflowRunIsOpen } from "@shared/workflow.ts";

/**
 * The session tree the Sessions and Inbox panels draw, built in the Status mod from what the daemon
 * already serves its other clients: `GET /dispatch/inbox?repo=*` (the inbox `mctl` and the Claude
 * Code mod read, which decides every task's state and what it waits on), `GET /api/sessions` (the
 * dashboard's sessions, for each task's live sessions and where they run) and
 * `GET /dispatch/residents/profiles` (the resident roster). The daemon decides; this only regroups
 * and words what it said, so no rule about a task's state lives here.
 *
 * Plain JavaScript in a raw string; no backticks and no template placeholders. The label tables
 * are written from the TypeScript sources, so a new agent or kind needs no edit here.
 */

const labels = (table: Record<string, { label: string }>): Record<string, string> =>
  Object.fromEntries(Object.entries(table).map(([id, info]) => [id, info.label]));

/** A workflow run's statuses the daemon counts as open (`workflowRunIsOpen`). */
const openRuns = Object.fromEntries(WORKFLOW_RUN_STATUSES.filter(workflowRunIsOpen).map((status) => [status, true]));

const TABLES_JS = [
  `const AGENT_LABELS = ${JSON.stringify(labels(AGENT_IDENTITY))};`,
  `const KIND_LABELS = ${JSON.stringify(labels(TASK_KIND_INFO))};`,
  `const OPEN_RUN = ${JSON.stringify(openRuns)};`,
  "",
].join("\n");

export const TREE_JS = TABLES_JS + String.raw`
// ---- The tree, from the inbox, the sessions and the roster

// A task's label by its inbox state, so the Sessions panel's sections and the dashboard agree.
const STATE_LABEL = { waiting: "Needs you", blocked: "Blocked", failed: "Failed", running: "Running", ready: "Ready", queued: "Backlog", shelved: "Backlog" };

// A label's colour in the Herdr app's status words: what needs the operator is "blocked".
const LABEL_STATUS = { Running: "working", Ready: "done", Backlog: "idle", "Needs you": "blocked", Blocked: "blocked", Failed: "blocked" };

const SESSION_STATUS = { starting: "working", working: "working", awaiting_input: "blocked", awaiting_review: "blocked", idle: "idle", stopping: "done", exited: "done" };
const SESSION_WORDS = { starting: "starting", working: "working", awaiting_input: "waiting for input", awaiting_review: "waiting for review", idle: "idle", stopping: "stopping", exited: "ended" };
const PENDING_WORDS = { question: "question", plan: "approve plan", "plan-decisions": "plan decisions", diff: "review changes", "plan-review": "plan review", "resident-request": "request" };
const STATE_WORDS = { waiting: "waiting on you", blocked: "blocked", failed: "failed", running: "running", ready: "ready", queued: "queued", shelved: "shelved" };

// The second line of a Needs you row: what it is waiting on, else its run, else its PR, else its state.
function needLine(item) {
  if (item.pending) return "waiting on you: " + (PENDING_WORDS[item.pending.kind] || item.pending.kind);
  if (item.run && item.run.blockedReason) return item.run.blockedReason;
  if (item.pr) {
    const checks = item.pr.checks === "failing" ? " · CI failing" : item.pr.checks === "pending" ? " · CI running" : "";
    return "PR #" + item.pr.number + checks;
  }
  if (item.run && item.run.phase) return item.run.phase;
  return STATE_WORDS[item.state] || item.state;
}

// The second line of a Sessions row: the task's kind, its agent and its model.
function taskLine(item) {
  const kind = KIND_LABELS[item.kind] || item.kind;
  return [kind.charAt(0).toUpperCase() + kind.slice(1), AGENT_LABELS[item.agent] || item.agent, item.model || "default model"].join(" · ");
}

// The after-work run's stages for the row's pipeline; none until a run with a stage list starts.
function taskStages(item) {
  const run = item.run;
  if (!run || !Array.isArray(run.stages)) return [];
  return run.stages.map((stage, index) => ({ name: stage.name, tone: stage.tone, current: index === run.stageIndex, steps: stage.steps || [] }));
}

// The run's place in its repair budget, "Round 1 of 15" as the dashboard counts it.
function taskRounds(item) {
  const run = item.run;
  if (!run) return null;
  const current = run.step || 0;
  return { current: current, total: Math.max(run.of || 0, current, 1) };
}

// Every pull request a row lists. An older daemon sends only the primary's, without its state.
function taskPullRequests(item) {
  if (Array.isArray(item.prs)) return item.prs.map((pr) => ({ number: pr.number, url: pr.url, repo: pr.repoName, state: pr.state, checks: pr.checks }));
  if (!item.pr) return [];
  return [{ number: item.pr.number, url: item.pr.url, repo: item.repoName || "", state: null, checks: item.pr.checks }];
}

// Where a session runs, from the dashboard's own record of its terminals: a Herdr app terminal the
// panel focuses itself, or another terminal the daemon brings forward (POST /api/sessions/:id/focus).
function sessionPlace(session) {
  const terminals = Array.isArray(session.terminals) ? session.terminals : [];
  const mux = terminals.find((handle) => handle && handle.kind === "multiplexer");
  if (mux && mux.backend === "herdr-app" && mux.paneId) return { terminal: mux.paneId, openable: true };
  return { terminal: null, openable: terminals.length > 0 };
}

function sessionLabel(session) {
  const task = session.task || {};
  if (task.ensemble && task.ensemble.role) return task.ensemble.role;
  if (task.kind === "resident") return "resident";
  return "worker";
}

function sessionRow(session) {
  const place = sessionPlace(session);
  return {
    id: session.id,
    label: sessionLabel(session),
    line: (SESSION_WORDS[session.state] || session.state) + " · " + (session.runtime === "sdk" ? "Agent SDK" : "terminal"),
    status: SESSION_STATUS[session.state] || "idle",
    terminal: place.terminal,
    openable: session.state !== "exited" && place.openable,
  };
}

// A running task's colour: working while its worker works or its run is open, idle when every
// live session waits at the prompt. Every other label has one colour.
function taskStatus(item, label, live) {
  if (label !== "Running") return LABEL_STATUS[label];
  if (item.run && OPEN_RUN[item.run.status]) return "working";
  if (live.length > 0 && live.every((session) => session.state === "idle")) return "idle";
  return "working";
}

// What a Needs you row offers inline, from the inbox's pending request.
function requestOf(item) {
  const pending = item.pending;
  if (!pending) return null;
  const kind = pending.dashboardOnly ? "dashboard"
    : pending.kind === "question" || pending.kind === "resident-request" ? "question"
    : pending.kind === "plan" ? "plan"
    : pending.kind === "plan-review" || pending.kind === "diff" ? "review"
    : "dashboard";
  return {
    reviewId: pending.reviewId,
    kind: kind,
    question: pending.question || null,
    options: kind === "question" && Array.isArray(pending.options) ? pending.options.slice() : [],
    allowsText: kind === "dashboard" ? false : pending.allowsText === true,
    revisionHash: pending.revisionHash || null,
    summary: pending.summary || null,
    waitingSince: item.changedAt,
  };
}

// The revision a toast is keyed by: a new request, or a new revision of one, alerts again.
function needRevision(item) {
  const pending = item.pending;
  return (pending && (pending.revisionHash || pending.reviewId)) || item.state + ":" + item.changedAt;
}

// The resident workers as the Residents tab lists them, in the roster's own order. The run id
// addresses Pause, Resume and Run now; the mode says whether there is a loop to control at all.
function treeResidents(roster) {
  const profiles = roster && Array.isArray(roster.profiles) ? roster.profiles : [];
  return profiles.map((p) => ({
    id: p.id, name: p.name, agent: p.agent, model: p.model || null, status: p.status, nextWakeAt: p.nextWakeAt || null,
    runId: p.runId || null, mode: p.mode === "loop" ? "loop" : "on-call",
  }));
}

const byText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

// The tree: the inbox regrouped by repository, each task with its live sessions. needsYou is the
// inbox's own list in its own order, so the panels, the badge and the banner cannot disagree.
function buildTree(inbox, sessions, roster, dashboard) {
  const items = Array.isArray(inbox.items) ? inbox.items : [];
  const byTask = new Map();
  for (const session of Array.isArray(sessions) ? sessions : []) {
    const taskId = session.task && session.task.id;
    if (!taskId || session.state === "exited") continue;
    byTask.set(taskId, (byTask.get(taskId) || []).concat([session]));
  }

  const groups = new Map();
  const groupOf = (item) => {
    const key = item.kind === "resident" ? "residents" : item.repoRoot ? "repo:" + item.repoRoot : "other";
    if (!groups.has(key)) {
      groups.set(key, key === "residents" ? { kind: "residents", id: key, name: "Residents", root: null, tasks: [] }
        : key === "other" ? { kind: "other", id: key, name: "No repository", root: null, tasks: [] }
        : { kind: "repo", id: key, name: item.repoName || item.repoRoot, root: item.repoRoot, tasks: [] });
    }
    return groups.get(key);
  };

  // Most recently changed first inside a group, ties by id: what moved is what the person looks for.
  const sorted = items.slice().sort((a, b) => b.changedAt - a.changedAt || byText(a.taskId, b.taskId));
  for (const item of sorted) {
    const label = STATE_LABEL[item.state] || "Backlog";
    const live = byTask.get(item.taskId) || [];
    const branched = live.find((session) => session.gitBranch);
    groupOf(item).tasks.push({
      id: item.taskId,
      title: item.title,
      line: taskLine(item),
      stages: taskStages(item),
      workflow: (item.run && item.run.slug) || null,
      // The run's own id, which opens its board; null on a daemon that does not send it.
      runId: (item.run && typeof item.run.runId === "string" && item.run.runId) || null,
      rounds: taskRounds(item),
      prs: taskPullRequests(item),
      label: label,
      status: taskStatus(item, label, live),
      state: item.state,
      changedAt: item.changedAt,
      branch: branched ? branched.gitBranch : null,
      agent: item.agent,
      costUsd: typeof item.costUsd === "number" ? item.costUsd : null,
      startedAt: typeof item.startedAt === "number" ? item.startedAt : null,
      sessions: live.map(sessionRow),
    });
  }

  // Repositories by name, then the ones without a repository, then residents.
  const rank = { repo: 0, other: 1, residents: 2 };
  const ordered = Array.from(groups.values()).sort((a, b) => rank[a.kind] - rank[b.kind] || a.name.localeCompare(b.name) || byText(a.id, b.id));

  const itemsById = new Map(items.map((item) => [item.taskId, item]));
  const needsYou = [];
  for (const taskId of Array.isArray(inbox.needsYou) ? inbox.needsYou : []) {
    const item = itemsById.get(taskId);
    if (!item) continue;
    const request = requestOf(item);
    needsYou.push({
      taskId: taskId,
      revision: needRevision(item),
      title: item.title,
      line: needLine(item),
      link: (item.pending && item.pending.link) || null,
      alert: request !== null,
      repoRoot: item.repoRoot || null,
      request: request,
    });
  }

  return { needsYou: needsYou, groups: ordered, residents: treeResidents(roster), dashboardUrl: dashboard };
}
`;
