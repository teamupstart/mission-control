import type { V2CardKind, V2MemberKind, V2ResultOutcome, V2ResultState, V2RunResult, V2RunState, V2Wait } from "@shared/workflow-v2/lists.ts";
import { walkWorkflow, type WalkGraph, type WalkOutcome } from "@shared/workflow-v2/walk.ts";

// What a run does next, from what is stored and nothing else (plan section 3.1). It is asked again
// after every action and every event, so it returns only what can be done now. It knows members by
// their results, never by what they are.

export interface DecideMember {
  kind: V2MemberKind;
  /** How often it may send the work back. Null: no limit of its own. */
  limit: number | null;
  atLimit: "skip" | "pause";
  mayAsk: boolean;
  /** Recheck after repairs: a pass from an earlier round doesn't count. */
  recheck: boolean;
  off: boolean;
}

export interface DecideResult {
  nodeId: string;
  round: number;
  state: V2ResultState;
  outcome: V2ResultOutcome | null;
  /** Why it asks, while `state` is `asking`. */
  error: string | null;
  finishedAt: number | null;
  /** Skipped because it couldn't run at all, whatever the reason was. */
  unavailable?: boolean;
  /** Its pass from an earlier round still stood, so it wasn't asked. */
  reused?: boolean;
}

export interface DecideFacts {
  graph: WalkGraph;
  state: V2RunState;
  round: number;
  maxRepairRounds: number;
  extraRounds: number;
  accepted: boolean;
  members: Readonly<Record<string, DecideMember>>;
  /** Every result of the run, all rounds. */
  results: readonly DecideResult[];
  /** The step each copy of this round was taken after. Null for the one at its start. */
  copiesAfter: ReadonlyArray<string | null>;
  /** The **Judge passes** setting. */
  skipPassedJudges: boolean;
  /** The first round with the saved plan as judges get it now. A pass from before it was for another text. */
  samePlanSince?: number;
  /** The task's last open pull request was merged. */
  merged: boolean;
  /** You let the run go on although no judge could look at this round. */
  unreviewed?: boolean;
}

export type Action =
  | { do: "take_copy"; after: string | null }
  | { do: "reuse"; nodeId: string; fromRound: number }
  | { do: "start"; nodeId: string }
  | { do: "skip"; nodeId: string; note: string }
  | { do: "switch_off"; nodeId: string; note: string }
  | { do: "open_card"; card: V2CardKind; nodeId: string | null; reason: string | null }
  | { do: "send_findings"; nodeIds: string[] }
  | { do: "finish"; result: V2RunResult; note: string | null }
  | { do: "wait"; state: V2RunState; for: V2Wait };

export const ACCEPTED_NOTE = "Not run, because you accepted the work.";
export const OFF_NOTE = "Switched off for this run.";
export const MERGED_NOTE = "The pull request was merged before the judges had passed the work.";

export function decide(facts: DecideFacts): Action[] {
  if (facts.state === "finished" || facts.state === "stopped") return [];

  const mine = new Map(facts.results.filter((row) => row.round === facts.round).map((row) => [row.nodeId, row]));
  const outcomes = new Map<string, WalkOutcome>();
  for (const [nodeId, row] of mine) outcomes.set(nodeId, row.state === "done" && row.outcome ? row.outcome : "open");
  const member = (nodeId: string): DecideMember | undefined => facts.members[nodeId];
  const walk = walkWorkflow(facts.graph, outcomes, (nodeId) => facts.accepted || member(nodeId)?.off === true);

  if (facts.merged && !facts.accepted && !judged(facts, outcomes)) {
    return [{ do: "finish", result: "not_reviewed", note: MERGED_NOTE }];
  }
  // The session has the work, or you have a card. Only an event moves these.
  if (facts.state === "working" || facts.state === "asking") return [];

  if (walk.due.length > 0) {
    const actions: Action[] = [];
    const starts: string[] = [];
    for (const { nodeId } of walk.due) {
      const passedIn = passedEarlier(facts, nodeId);
      if (facts.accepted) actions.push({ do: "skip", nodeId, note: ACCEPTED_NOTE });
      else if (member(nodeId)?.off) actions.push({ do: "skip", nodeId, note: OFF_NOTE });
      else if (passedIn !== null) actions.push({ do: "reuse", nodeId, fromRound: passedIn });
      else starts.push(nodeId);
    }
    if (starts.length > 0) {
      const after = latestStep(facts, mine);
      // Every judge of a round reads the same copy, until a step may have changed the work.
      const copied = facts.copiesAfter.length > 0 && facts.copiesAfter.at(-1) === after;
      if (!copied) actions.push({ do: "take_copy", after }, { do: "wait", state: "judging", for: "copy" });
      else for (const nodeId of starts) actions.push({ do: "start", nodeId });
    }
    return actions;
  }

  // A member that can't go on without you asks at once. What runs beside it keeps running.
  for (const { nodeId } of walk.open) {
    const row = mine.get(nodeId)!;
    if (row.state === "asking") return [{ do: "open_card", card: "command_cant_run", nodeId, reason: row.error }];
  }

  if (walk.open.length > 0) {
    const waited = walk.open.find(({ kind }) => kind !== "step") ?? walk.open[0]!;
    return [{ do: "wait", state: waited.kind === "step" ? "step" : "judging", for: waited.kind }];
  }

  if (walk.failed.length > 0) return sendBack(facts, walk.failed);

  // The run leaves its judges here. If none of them could look, only you can say that's fine.
  if (!facts.accepted && !facts.unreviewed && noJudgeRan(facts, mine)) {
    return [{ do: "open_card", card: "no_judge", nodeId: null, reason: null }];
  }

  const step = walk.dueSteps[0];
  if (step) return [{ do: "start", nodeId: step.nodeId }];

  if (facts.unreviewed) return [{ do: "finish", result: "not_reviewed", note: null }];
  if (facts.accepted) return [{ do: "finish", result: "accepted", note: null }];
  const noted = walk.setAside.length > 0
    || [...mine.values()].some((row) => row.outcome === "skipped")
    || Object.values(facts.members).some((state) => state.off);
  return [{ do: "finish", result: noted ? "passed_with_notes" : "passed", note: null }];
}

/** The stage is done and something failed. The order of these checks is the plan's section 3.7. */
function sendBack(facts: DecideFacts, failed: string[]): Action[] {
  const pastLimit = failed.filter((nodeId) => {
    const state = facts.members[nodeId];
    return state !== undefined && state.limit !== null && objections(facts, nodeId) > state.limit;
  });
  const switchOff = pastLimit.filter((nodeId) => asksNothing(facts.members[nodeId]!) || facts.members[nodeId]!.atLimit === "skip");
  if (switchOff.length > 0) {
    return switchOff.map((nodeId) => ({
      do: "switch_off", nodeId, note: `Switched itself off after sending the work back ${times(objections(facts, nodeId))}.`,
    }));
  }
  const paused = pastLimit[0];
  if (paused) return [{ do: "open_card", card: "judge_limit", nodeId: paused, reason: null }];

  // The first review isn't a repair, so a limit of 20 allows 21 rounds.
  if (facts.round - 1 >= facts.maxRepairRounds + facts.extraRounds) {
    const silent = failed.filter((nodeId) => facts.members[nodeId] && asksNothing(facts.members[nodeId]!));
    if (silent.length > 0) {
      return silent.map((nodeId) => ({
        do: "switch_off", nodeId, note: "Switched itself off, because no repair round was left for its findings.",
      }));
    }
    return [{ do: "open_card", card: "rounds_used_up", nodeId: null, reason: null }];
  }
  return [{ do: "send_findings", nodeIds: failed }];
}

const asksNothing = (member: DecideMember): boolean => !member.mayAsk;
const times = (count: number): string => (count === 1 ? "once" : `${count} times`);

/** How often this member sent the work back in this run. */
export function objections(facts: Pick<DecideFacts, "results">, nodeId: string): number {
  return facts.results.filter((row) => row.nodeId === nodeId && row.state === "done" && row.outcome === "failed").length;
}

/** The earlier round whose pass still stands for this judge, or null when it is due again. */
function passedEarlier(facts: DecideFacts, nodeId: string): number | null {
  const member = facts.members[nodeId];
  if (!facts.skipPassedJudges || member?.kind !== "judge" || member.recheck) return null;
  const latest = facts.results
    .filter((row) => row.nodeId === nodeId && row.round < facts.round && row.state === "done")
    .sort((a, b) => b.round - a.round)[0];
  return latest?.outcome === "passed" && latest.round >= (facts.samePlanSince ?? 1) ? latest.round : null;
}

/** The step this round finished last, which is what its next judges need a new copy after. */
function latestStep(facts: DecideFacts, mine: ReadonlyMap<string, DecideResult>): string | null {
  const steps = [...mine.values()].filter((row) => row.state === "done" && facts.members[row.nodeId]?.kind === "step");
  steps.sort((a, b) => (b.finishedAt ?? 0) - (a.finishedAt ?? 0));
  return steps[0]?.nodeId ?? null;
}

/** Whether judges were due in this round and not one of them could run. A pass that still stands wasn't due. */
function noJudgeRan(facts: DecideFacts, mine: ReadonlyMap<string, DecideResult>): boolean {
  const due = [...mine.values()].filter((row) => {
    const member = facts.members[row.nodeId];
    return member?.kind === "judge" && member.mayAsk && !member.off && !row.reused;
  });
  return due.length > 0 && due.every((row) => row.unavailable === true);
}

/** Whether every judge of the workflow has had its say in this round without objecting. */
function judged(facts: DecideFacts, outcomes: ReadonlyMap<string, WalkOutcome>): boolean {
  return Object.entries(facts.members).every(([nodeId, member]) => {
    const outcome = outcomes.get(nodeId);
    return member.kind !== "judge" || member.off || outcome === "passed" || outcome === "skipped";
  });
}
