import type { CodeRabbitFollowup, CodeRabbitSummary } from "@shared/code-rabbit.ts";
import { resolvedSessionIntent } from "@shared/goal.ts";
import { reportBucket } from "@shared/session.ts";
import { taskRepoRefs } from "@shared/task-repos.ts";
import { codeRabbitSummary, getInspectorPr, loadInspectorComments, readCodeRabbit } from "../db.ts";
import { getForemanConfig } from "../foreman/config.ts";
import { activeWorkflowOwnsSession, buildPayload, decideReviewFollowup, followupPrs } from "../foreman/review-followup.ts";
import { foremanMayActLive } from "../foreman/verdict.ts";
import { orderInspectorFindings } from "@shared/inspector-findings.ts";
import { noteKeyFor, type Registry } from "../registry.ts";
import { codeRabbitEnabled } from "../shipping/config.ts";
import { gitInfo } from "../util/git.ts";

/** Rebuilt at claim AND inside the runtime's write lock. No worker boolean is authority. */
export function codeRabbitCandidate(registry: Registry, sessionId: string, request: CodeRabbitFollowup, claimed = false) {
  const session = registry.getSession(sessionId);
  const row = getInspectorPr(request.prKey);
  if (!session || !row || row.state !== "open") return { error: "PR or owning session is unavailable" } as const;
  const sessions = registry.liveSessions();
  const owners = sessions.filter((s) => followupPrs(s).some((p) => p.prKey === row.key));
  if (owners.length !== 1 || owners[0]!.id !== sessionId) return { error: "PR ownership is unknown or changed" } as const;
  const pr = followupPrs(session).find((p) => p.prKey === row.key);
  const episodeKey = resolvedSessionIntent(registry.getGoal(sessionId))?.episodeKey;
  if (!pr || !episodeKey) return { error: "Current PR intent episode is unknown" } as const;
  const owner = { noteKey: noteKeyFor(session), episodeKey };
  const task = session.task ? registry.getTask(session.task.id) : null;
  const target = task ? taskRepoRefs(task).find((r) => r.repoRoot === (pr.repoRoot ?? session.repoRoot)) : null;
  const checkout = target?.worktreePath ?? (pr.repoRoot === null || pr.repoRoot === session.repoRoot ? session.cwd : null);
  // The branch the work is on now. A task's record holds the one it started on, which the agent
  // usually leaves for a branch it names before opening its pull request.
  const primary = !target || target.role === "primary";
  const live = primary ? session.gitBranch : gitInfo(checkout).branch;
  const branch = live ?? target?.branch ?? session.gitBranch;
  if (!checkout || checkout !== row.cwd || (pr.repoRoot ?? session.repoRoot) !== row.repoRoot || branch !== row.headRefName) {
    return { error: "PR checkout or branch ownership changed" } as const;
  }
  const record = readCodeRabbit(row.key);
  const summary = codeRabbitSummary(row.key, owner);
  if (summary.status !== "complete" || record?.observationId !== request.observationId
    || record.headSha !== row.observedHeadSha || record.state !== "OPEN" || record.draft) {
    return { error: "CodeRabbit observation is stale, incomplete, closed or draft" } as const;
  }
  if (!codeRabbitEnabled()) return { error: "CodeRabbit follow-up is off or unavailable" } as const;
  if (session.pendingTurns?.length) return { error: "Queued conversation turns own this session" } as const;
  const cfg = getForemanConfig();
  const workflowOwnsSession = activeWorkflowOwnsSession(registry.workflowRunSummaries().filter((r) => r.noteKey === owner.noteKey || r.sessionId === sessionId));
  const currentPr = { ...pr, inspector: { ...pr.inspector!, codeRabbit: { ...summary, pending: claimed ? 1 : summary.pending } } };
  const decision = decideReviewFollowup({
    session, pr: currentPr, mark: null, now: Date.now(), bucket: reportBucket(session, sessions),
    mayActLive: foremanMayActLive(cfg, session.cwd, session.repoRoot) && foremanMayActLive(cfg, checkout, row.repoRoot),
    workflowOwnsSession,
    cfg: { trackReviewComments: false, trackCiFailures: false, codeRabbitAutoResolve: true,
      settleMs: Number(process.env.FOREMAN_QUEUE_SETTLE_MS || 10_000) },
  });
  if (decision.kind === "skip") return { error: decision.why } as const;
  // This payload replaces Foreman's, so it carries what Foreman's would have: the unresolved
  // findings' text, not a count.
  const findings = cfg.trackReviewFeedback
    ? orderInspectorFindings(loadInspectorComments(row.key).filter((finding) => finding.status !== "resolved"))
    : [];
  const payload = buildPayload({ ...currentPr, repoRoot: checkout }, {
    findings: findings.length > 0,
    ciFailing: cfg.trackCiFailures && pr.checks === "failing", codeRabbit: true,
  }, findings);
  return { owner, session, payload, summary, checkout } as const;
}

/** Settings uses the same live eligibility explanation as delivery. */
export function codeRabbitStanding(registry: Registry, prKey: string): CodeRabbitSummary {
  const sessions = registry.liveSessions().filter((s) => followupPrs(s).some((p) => p.prKey === prKey));
  const session = sessions.length === 1 ? sessions[0] : undefined;
  const episodeKey = session && resolvedSessionIntent(registry.getGoal(session.id))?.episodeKey;
  const summary = codeRabbitSummary(prKey, session && episodeKey ? { noteKey: noteKeyFor(session), episodeKey } : undefined);
  if (!session || !summary.observationId || !summary.pending) return summary;
  try {
    const candidate = codeRabbitCandidate(registry, session.id, { prKey, observationId: summary.observationId });
    if (candidate.error !== undefined) return { ...summary, delivery: candidate.error };
  } catch { return { ...summary, delivery: "Delivery prerequisites are unavailable" }; }
  return summary;
}
