import type {
  HomeDispatchReviewer, HomeDispatchStage, HomeDispatchStageMember, HomeDispatchWorkflowCheck,
} from "@shared/home-dispatch.ts";
import { workflowBandPullRequest, type HomeDispatchWorkflowBandRow, type HomeDispatchWorkflowBandView } from "@shared/home-dispatch-workflow-band.ts";
import type { V2MemberView, V2ResultView, WorkflowV2RunDetails } from "@shared/workflow-v2/details.ts";
import { v2RunIsOpen } from "@shared/workflow-v2/lists.ts";
import { stageProgressSummary, type PipelineStatusTone } from "@shared/workflow-stage-status.ts";
import type { WorkflowRunRows } from "../workflow-engines/port.ts";
import { reviewerFailureClass, reviewerFailureFix } from "../workflows/round-rows.ts";
import { bandNote, bandText, duration, lastLines, TAIL_LINES } from "./band-text.ts";


// A V2 run as Claude Code draws it: the inbox card's stages and rows, and the workflow band. It is
// drawn from what the run's own page shows, in the shapes V1's runs already have there.

const KINDS: Record<V2MemberView["kind"], HomeDispatchStageMember["kind"]> = { judge: "reviewer", command: "check", step: "action" };

interface Shown { name: string; member: V2MemberView; result: V2ResultView | null; tone: PipelineStatusTone; status: string }

function shown(details: WorkflowV2RunDetails, member: V2MemberView, round: number): Shown {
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
      if (result.reusedRound !== null) return said("skipped", `passed in round ${result.reusedRound}`);
      if (result.outcome === "failed" && member.off) return said("skipped", "off");
      return said(result.outcome ?? "skipped", result.outcome ?? "skipped");
  }
}

function toneOf(members: readonly Shown[]): PipelineStatusTone {
  const tones = members.map((member) => member.tone);
  for (const tone of ["failed", "running", "stopped", "waiting"] as const) if (tones.includes(tone)) return tone;
  return tones.length > 0 && tones.every((tone) => tone === "skipped") ? "skipped" : "passed";
}

function walk(details: WorkflowV2RunDetails, round: number) {
  const stages = details.stages.map((members, index) => {
    const walked = members.map((member) => shown(details, member, round));
    return {
      name: `Stage ${index + 1}`, tone: toneOf(walked), walked,
      members: walked.map(({ name, member, tone }): HomeDispatchStageMember => ({ name, kind: KINDS[member.kind], tone })),
    };
  });
  return { stages, current: stageProgressSummary(stages, v2RunIsOpen(details.state)).current };
}

/** The stages of the round it is in, for the inbox card. Only an open run's still move. */
export function v2Stages(details: WorkflowV2RunDetails): { stages?: HomeDispatchStage[]; stageIndex?: number | null } {
  if (!v2RunIsOpen(details.state) || details.stages.length === 0) return {};
  const { stages, current } = walk(details, details.summary.round);
  return { stages: stages.map(({ name, tone, members }) => ({ name, tone, members })), stageIndex: current };
}

/** Its judges and Commands, in the workflow's order. */
export function v2Rows(details: WorkflowV2RunDetails): WorkflowRunRows {
  const now = details.stages.flat().map((member) => shown(details, member, details.summary.round));
  return {
    reviewers: now.filter(({ member }) => member.kind === "judge").map(({ name, result, status }): HomeDispatchReviewer => {
      // A judge that said no has done its job, as in V1. Failed is one that never got to answer.
      const unavailable = result?.state === "done" && result.outcome === "skipped" && result.error !== null;
      const runner = result?.runner ?? "unknown";
      const klass = unavailable ? reviewerFailureClass(result.error) : null;
      return {
        name, runner, model: result?.model ?? null,
        state: !result ? "queued" : unavailable ? "failed" : result.state === "done" ? "passed" : status === "trying again" ? "retrying" : "running",
        attempt: result?.tries ?? 0, startedAt: result?.startedAt ?? null, endedAt: result?.finishedAt ?? null,
        failure: klass && { class: klass, fix: reviewerFailureFix(klass, runner) },
      };
    }),
    checks: now.filter(({ member }) => member.kind === "command").map(({ name, tone }): HomeDispatchWorkflowCheck => ({
      name, state: tone === "waiting" ? "pending" : tone === "running" ? "running" : tone === "failed" || tone === "stopped" ? "failed" : "passed",
    })),
  };
}

function bandRow({ name, member, result, tone, status }: Shown, now: number): HomeDispatchWorkflowBandRow {
  const ran = result ? duration((result.finishedAt ?? now) - result.startedAt) : "";
  const row = { key: member.nodeId, tone, note: bandNote(result?.note ?? result?.summary ?? result?.error) };
  if (member.kind === "command") {
    const command = result?.parts.length === 1 ? result.parts[0]!.command : null;
    return {
      ...row,
      title: bandText(command ? `$ ${command}` : name),
      meta: [status, result?.exitCode == null ? "" : `exit ${result.exitCode}`, ran].filter(Boolean).join(" · "),
      note: command ? bandText(name) : row.note,
      tail: tone === "failed" ? lastLines(result?.findings[0]?.output ?? "", TAIL_LINES) : [],
    };
  }
  return { ...row, title: bandText(name), meta: [status, result?.model ?? "", ran].filter(Boolean).join(" · "), tail: [] };
}

/** One round of the run for the band. A round it doesn't have shows the newest. */
export function v2BandView(details: WorkflowV2RunDetails, round: number | undefined, now: number): HomeDispatchWorkflowBandView {
  const rounds = details.rounds.map((item) => item.round).sort((a, b) => a - b);
  const pr = details.pullRequests[0];
  const number = round !== undefined && rounds.includes(round) ? round : rounds.at(-1);
  const view: HomeDispatchWorkflowBandView = {
    runId: details.summary.id, rounds, round: null, stages: null, current: null,
    pullRequest: workflowBandPullRequest(pr ? { prKey: null, prUrl: pr.url } : null),
  };
  if (number === undefined) return view;
  const { stages, current } = walk(details, number);
  return {
    ...view, round: { number, inspectorOnly: false }, current,
    stages: stages.length === 0 ? null : stages.map(({ name, tone, members, walked }) => ({
      name, tone, members, rows: walked.map((item) => bandRow(item, now)),
      opensPullRequest: walked.some(({ member }) => member.completion === "pull_request"),
    })),
  };
}
