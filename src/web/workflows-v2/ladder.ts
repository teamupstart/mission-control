import type { V2MemberView, WorkflowV2RunDetails } from "@shared/workflow-v2/details.ts";
import { v2RunIsOpen } from "@shared/workflow-v2/lists.ts";
import type { PipelineStatus } from "../workflows/pipeline-bits.tsx";
import {
  peekPriority, stagePeekView, type StagePeek, type WorkflowLadderProjection,
} from "../workflows/WorkflowLadderPeek.tsx";

/** What a member's row says in the newest round. */
export function memberStatus(member: Pick<V2MemberView, "kind" | "off" | "result">, open: boolean): PipelineStatus {
  const { result } = member;
  const command = member.kind === "command";
  if (member.off) return { tone: "stopped", label: "Switched off" };
  if (!result) return open ? { tone: "waiting", label: "Not yet" } : { tone: "stopped", label: "Didn't run" };
  switch (result.state) {
    case "running": return { tone: "running", label: command ? "Running" : member.kind === "step" ? "In progress" : "Reviewing" };
    case "retry": return { tone: "waiting", label: "Trying again" };
    case "asking": return { tone: "waiting", label: "Asking you" };
    case "done": break;
  }
  if (result.outcome === "failed") return { tone: "failed", label: command ? "Failed" : "Changes asked" };
  if (result.outcome === "skipped") return { tone: "stopped", label: "Skipped" };
  return { tone: "passed", label: result.reusedRound ? `Passed in round ${result.reusedRound}` : member.kind === "step" ? "Done" : "Passed" };
}

/** What a member said in one line: why it couldn't run, what was done about it, or its verdict. */
export function memberSaid(member: Pick<V2MemberView, "result">): string | null {
  const { result } = member;
  return result?.error ?? result?.note ?? result?.summary ?? null;
}

/** A stage's members in one word: the worst that is going on, or that it is through. */
export function stageStatus(members: readonly PipelineStatus[]): PipelineStatus {
  const first = (tone: PipelineStatus["tone"]): PipelineStatus | undefined => members.find((status) => status.tone === tone);
  const status = first("failed") ?? first("running") ?? first("waiting");
  if (status) return status;
  const passed = members.filter((item) => item.tone === "passed");
  if (passed.length === 0) return members[0] ?? { tone: "stopped", label: "Empty" };
  return new Set(passed.map((item) => item.label)).size === 1 ? passed[0]! : { tone: "passed", label: "Passed" };
}

const KIND_WORDS = { judge: ["judge", "judges"], command: ["Command", "Commands"], step: ["step", "steps"] } as const;

function stageHolds(members: readonly V2MemberView[]): string {
  return (["judge", "command", "step"] as const).flatMap((kind) => {
    const count = members.filter((member) => member.kind === kind).length;
    return count === 0 ? [] : [`${count} ${KIND_WORDS[kind][count === 1 ? 0 : 1]}`];
  }).join(", ");
}

export function v2Stages(details: Pick<WorkflowV2RunDetails, "stages" | "state">): StagePeek[] {
  const open = v2RunIsOpen(details.state);
  return details.stages.map((stage, index): StagePeek => {
    const members = stage.map((member) => ({ key: member.nodeId, name: member.name, status: memberStatus(member, open) }));
    const status = stageStatus(members.map((member) => member.status));
    const speaker = stage.find((_, at) => members[at]!.status === status);
    const said = speaker && status.tone !== "passed" ? memberSaid(speaker) : null;
    return {
      index, name: `Stage ${index + 1}`, sub: stageHolds(stage), status, members,
      sentence: said ? `${speaker!.name}: ${said}` : null, degradedSentence: null,
    };
  });
}

/** The stages and the one worth a Board tile's height, in V2's own words. */
export function v2LadderProjection(details: WorkflowV2RunDetails): WorkflowLadderProjection {
  const stages = v2Stages(details);
  const active = stages.toSorted((left, right) => peekPriority(left) - peekPriority(right) || left.index - right.index)[0];
  if (!active) return { view: null, stages: null };
  const shown = peekPriority(active) < 4 ? active : stages.at(-1)!;
  // A card is open: what it asks matters more than what the judge said.
  const sentence = details.state === "asking" ? details.sentence : shown.sentence;
  return { view: stagePeekView({ ...shown, sentence }, null), stages };
}
