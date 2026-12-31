import type { HomeDispatchReviewer, HomeDispatchWorkflowCheck } from "@shared/home-dispatch.ts";
import type { V2MemberView, V2ResultView, WorkflowV2RunDetails } from "@shared/workflow-v2/details.ts";
import { v2RunIsOpen } from "@shared/workflow-v2/lists.ts";
import type { PipelineStatusTone } from "@shared/workflow-stage-status.ts";
import type { WorkflowRunRows } from "../workflow-engines/port.ts";
import { reviewerFailureClass, reviewerFailureFix } from "./library.ts";

// Where each member of a V2 run stands, from what the run's own page shows.

export interface Shown { name: string; member: V2MemberView; result: V2ResultView | null; tone: PipelineStatusTone; status: string }

/** Where a member stands in one round, in the words and the tone it is drawn with. */
export function shown(details: WorkflowV2RunDetails, member: V2MemberView, round: number): Shown {
  const at = details.rounds.find((item) => item.round === round);
  const result = at?.results.find((row) => row.nodeId === member.nodeId) ?? null;
  const said = (tone: PipelineStatusTone, status: string): Shown => ({ name: member.name, member, result, tone, status });
  const open = v2RunIsOpen(details.state);
  if (!result) {
    if (member.off) return said("skipped", "off");
    // An earlier round went back to the session before it got here.
    if (open || at !== details.rounds[0]) return said("waiting", "not started");
    return details.state === "stopped" ? said("stopped", "stopped") : said("skipped", "not asked");
  }
  switch (result.state) {
    case "running": return open ? said("running", result.tries > 1 ? "trying again" : "running") : said("stopped", "stopped");
    case "retry": return open ? said("running", "trying again") : said("stopped", "stopped");
    case "asking": return open ? said("waiting", "asking you") : said("stopped", "stopped");
    case "done":
      // Only the end of the run closes a result without a time of its own.
      if (result.outcome === "skipped" && result.finishedAt === null) return said("stopped", "stopped");
      if (result.reusedRound !== null) return said("skipped", `passed in round ${result.reusedRound}`);
      if (result.outcome === "failed" && member.off) return said("skipped", "off");
      return said(result.outcome ?? "skipped", result.outcome ?? "skipped");
  }
}

/** Its judges and Commands, in the workflow's order. */
export function v2Rows(details: WorkflowV2RunDetails): WorkflowRunRows {
  const now = details.stages.flat().map((member) => shown(details, member, details.summary.round));
  return {
    reviewers: now.filter(({ member }) => member.kind === "judge").map(({ name, result, tone, status }): HomeDispatchReviewer => {
      // A judge that said no has done its job, as in V1. Failed is one that never got to answer.
      const unavailable = result?.state === "done" && result.outcome === "skipped" && result.error !== null;
      const runner = result?.runner ?? "unknown";
      const failed = unavailable || tone === "stopped";
      const klass = result && failed ? reviewerFailureClass(result.error) : null;
      return {
        name, runner, model: result?.model ?? null,
        state: !result ? "queued" : failed ? "failed" : result.state === "done" ? "passed" : status === "trying again" ? "retrying" : "running",
        attempt: result?.tries ?? 0, startedAt: result?.startedAt ?? null, endedAt: result && (result.finishedAt ?? details.endedAt),
        failure: klass && { class: klass, fix: reviewerFailureFix(klass, runner) },
      };
    }),
    checks: now.filter(({ member }) => member.kind === "command").map(({ name, tone }): HomeDispatchWorkflowCheck => ({
      name, state: tone === "waiting" ? "pending" : tone === "running" ? "running" : tone === "failed" || tone === "stopped" ? "failed" : "passed",
    })),
  };
}
