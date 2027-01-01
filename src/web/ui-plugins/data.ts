import { agentLabel } from "@shared/launcher-choices.ts";
import type { ResidentNameSource } from "@shared/display-name.ts";
import { latestLaunchFailure } from "@shared/launch-failure.ts";
import type {
  PluginData, PluginProject, PluginPullRequest, PluginQuestion, PluginQuestionPart, PluginSession, PluginTask, PluginWorkflowRun,
} from "@shared/plugin-api/v1/data.ts";
import { activePaneDialog } from "@shared/session.ts";
import type { AgentType, PlanDecision, PrState, ReviewItem, Session, SessionState, Task, TaskStatus } from "@shared/types.ts";
import type { WorkflowRunStatus, WorkflowRunSummary } from "@shared/workflow.ts";
import { agentNameView } from "../lib/agent-names.ts";
import type { AttentionItem } from "../lib/attention.ts";
import { repoLeaf } from "../lib/format.ts";
import { itemAt, itemTitle } from "../lib/inbox-split.ts";
import { stateDisplay } from "@shared/inbox/tone.ts";
import { runStatusLabel } from "../workflows/run-model.ts";

/**
 * What the dashboard holds, put into the words of plugin API version 1. The only place a session,
 * task, run or question becomes something a plugin can read. Every field is written out, so a new
 * field in Mission Control stays inside it until somebody adds it here and to the schema.
 */

const agent = (id: AgentType) => ({ id, name: agentLabel(id) });
const project = (path: string | null | undefined): PluginProject | null => (path ? { path, name: repoLeaf(path) } : null);
/** A pull request's state as stored for a task's other repositories is plain text. */
const prState = (state: string | null): PrState | null => (state === "open" || state === "merged" || state === "closed" ? state : null);
const prNumber = (url: string): number | null => {
  const [, digits] = /\/pull\/(\d+)/.exec(url) ?? [];
  return digits ? Number(digits) : null;
};

const SESSION_STATES: Record<SessionState, PluginSession["state"]> = {
  starting: "starting",
  working: "working",
  idle: "idle",
  awaiting_input: "needs-you",
  awaiting_review: "needs-you",
  stopping: "stopping",
  exited: "exited",
};

export function pluginSession(session: Session, residents: readonly ResidentNameSource[], spokenNames: boolean): PluginSession {
  const shown = stateDisplay(session);
  const state = session.state === "exited" || session.state === "stopping" ? session.state
    // The dashboard's reading of "needs you": a question, a menu on its screen, or its own word.
    : shown.tone === "attention" ? "needs-you"
    : session.stateConfirmed ? SESSION_STATES[session.state] : "unknown";
  const pullRequests: PluginPullRequest[] = session.prUrl
    ? [{ url: session.prUrl, number: session.prNumber, state: session.prState, checks: session.prChecks }]
    : [];
  for (const { prUrl, prState: stored } of session.task?.repoPrs ?? []) {
    if (!prUrl || pullRequests.some((known) => known.url === prUrl)) continue;
    pullRequests.push({ url: prUrl, number: prNumber(prUrl), state: prState(stored), checks: null });
  }
  return {
    id: session.id,
    name: agentNameView(session, residents, spokenNames).name,
    agent: agent(session.agent),
    state,
    stateText: shown.label,
    paused: session.pause != null,
    activity: session.activity,
    waitingFor: state === "needs-you" ? shown.label : session.awaiting?.what ?? null,
    blocker: session.blocker && {
      reason: session.blocker.reason,
      waitingOn: session.blocker.waitingOn,
      resumeWhen: session.blocker.resumeWhen,
      url: session.blocker.referenceUrl,
    },
    project: project(session.repoRoot),
    branch: session.gitBranch,
    taskId: session.task?.id ?? null,
    pullRequests,
  };
}

const TASK_STATUSES: Record<TaskStatus, PluginTask["status"]> = {
  backlog: "backlog",
  dispatching: "starting",
  running: "running",
  hibernated: "sleeping",
  done: "done",
  cancelled: "cancelled",
  failed: "failed",
};

export function pluginTask(task: Task): PluginTask {
  return {
    id: task.id,
    title: task.title,
    instructions: task.intent,
    status: TASK_STATUSES[task.status],
    order: task.backlogRank,
    project: { path: task.repoRoot, name: repoLeaf(task.repoRoot) },
    agent: agent(task.agent),
    labels: [...task.labels],
    sessionId: task.sessionId,
  };
}

const RUN_STATUSES: Record<WorkflowRunStatus, PluginWorkflowRun["status"]> = {
  capturing: "running",
  running: "running",
  waiting_for_session: "waiting",
  waiting_for_pr: "waiting",
  waiting_for_inspector: "waiting",
  waiting_for_new_head: "waiting",
  waiting_for_action: "waiting",
  waiting_for_evidence_readiness: "waiting",
  blocked: "blocked",
  completed: "completed",
  cancelled: "cancelled",
  failed: "failed",
};

export function pluginWorkflowRun(run: WorkflowRunSummary): PluginWorkflowRun {
  return {
    id: run.id,
    workflow: run.workflowName,
    sessionId: run.sessionId,
    step: run.phase,
    status: RUN_STATUSES[run.status],
    result: run.label ?? run.attention?.cause ?? runStatusLabel(run.status),
  };
}

const part = (decision: PlanDecision): PluginQuestionPart => ({
  id: decision.id,
  text: decision.question,
  choices: decision.options.map((option) => ({
    id: option.id,
    label: option.label,
    detail: option.detail ?? null,
    recommended: option.recommended === true,
  })),
  multiple: decision.multiSelect === true,
  other: decision.allowOther === true,
});

function pluginReview(review: ReviewItem): PluginQuestion {
  return {
    id: review.id,
    kind: review.kind === "input" || review.kind === "plan-decisions" ? "question" : "approval",
    sessionId: review.sessionId,
    title: review.question ?? review.title,
    text: review.body,
    parts: (review.decisions ?? []).map(part),
    askedAt: review.createdAt,
  };
}

/** The longer text of a row that is not an agent's question, when it has more than its title. */
function noticeText(item: AttentionItem): string {
  switch (item.kind) {
    case "session_control_request": return item.request.reason;
    case "pipeline_commission": return item.attention.detail;
    case "pipeline_halt": return item.runbook;
    case "session_stuck": return item.stall.reason;
    case "session_context": return item.notice.message;
    case "ensemble_decision": return item.summary.title;
    case "system_alert": return item.notification.summary;
    case "launch_failure": return latestLaunchFailure(item.group).title;
    default: return "";
  }
}

/** The questions one inbox row stands for. Reports and voice replies are there to read, not to answer. */
export function pluginQuestions(item: AttentionItem): PluginQuestion[] {
  switch (item.kind) {
    case "agent_reports":
    case "voice_replies":
      return [];
    case "session_reviews":
      return item.reviews.map(pluginReview);
    case "authoring_card":
      return [pluginReview(item.review)];
    case "session_dialog": {
      const dialog = activePaneDialog(item.session);
      // A form from an agent's driver holds several questions. A menu read off a screen is one.
      const asked = dialog?.questions ?? [{ question: itemTitle(item), options: dialog?.options ?? [], multiSelect: dialog?.multiSelect }];
      return [{
        id: item.id,
        kind: "menu",
        sessionId: item.session.id,
        title: itemTitle(item),
        text: item.context ?? "",
        parts: asked.map((question, index) => ({
          id: String(index + 1),
          text: question.question,
          choices: question.options.map((option) => ({
            id: String(option.number), label: option.label, detail: option.detail ?? null, recommended: false,
          })),
          multiple: question.multiSelect === true,
          other: "textInput" in question && question.textInput !== undefined,
        })),
        askedAt: null,
      }];
    }
    default:
      return [{
        id: item.id,
        kind: "notice",
        sessionId: "session" in item ? item.session.id : null,
        title: itemTitle(item),
        text: noticeText(item),
        parts: [],
        askedAt: itemAt(item),
      }];
  }
}

export interface PluginSources {
  sessions: readonly Session[];
  tasks: readonly Task[];
  workflowRuns: readonly WorkflowRunSummary[];
  /** The inbox as the dashboard folds it, with what the operator dismissed or snoozed left out. */
  inbox: readonly AttentionItem[];
  residents: readonly ResidentNameSource[];
  spokenNames: boolean;
}

/** Everything but the view, which differs from one frame to the next. */
export type PluginCollections = Omit<PluginData, "view">;

/**
 * Maps the dashboard's state and keeps each result for as long as the object it came from. The
 * dashboard replaces a session or task only when it changes, so a busy fleet does not remap
 * every task's text four times a second, and an unchanged item keeps its identity for `channel.ts`.
 */
export class PluginDataMapper {
  private sessions = new WeakMap<Session, PluginSession>();
  private readonly tasks = new WeakMap<Task, PluginTask>();
  private readonly runs = new WeakMap<WorkflowRunSummary, PluginWorkflowRun>();
  private residents: readonly ResidentNameSource[] = [];
  private spokenNames = false;

  read(sources: PluginSources): PluginCollections {
    // A session's name also depends on these two.
    if (sources.residents !== this.residents || sources.spokenNames !== this.spokenNames) {
      this.sessions = new WeakMap();
      this.residents = sources.residents;
      this.spokenNames = sources.spokenNames;
    }
    const kept = <Source extends object, Result>(known: WeakMap<Source, Result>, map: (source: Source) => Result) =>
      (source: Source): Result => {
        let result = known.get(source);
        if (result === undefined) known.set(source, result = map(source));
        return result;
      };
    return {
      sessions: sources.sessions.map(kept(this.sessions, (session) => pluginSession(session, this.residents, this.spokenNames))),
      tasks: sources.tasks.map(kept(this.tasks, pluginTask)),
      workflowRuns: sources.workflowRuns.map(kept(this.runs, pluginWorkflowRun)),
      questions: sources.inbox.flatMap(pluginQuestions),
    };
  }
}
