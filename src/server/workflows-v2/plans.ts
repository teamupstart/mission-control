import type { PlanIdentity } from "@shared/managed-plans.ts";
import type { Task } from "@shared/types.ts";
import { v2RunIsOpen } from "@shared/workflow-v2/lists.ts";
import { WORKFLOW_TEXT_EVIDENCE_LIMITS, type WorkflowBinding } from "@shared/workflow.ts";
import { taskPlanAuthority } from "../plans/authority.ts";
import { localPlansOf, readPlanFile, readPlanRevision } from "../plans/store.ts";
import type { Registry } from "../registry.ts";
import type { LocalPlanReview, LocalPlanValidationStore } from "../workflow-engines/port.ts";
import type { V2Engine } from "./engine.ts";
import type { JudgeParts } from "./members/member.ts";

// A plan kept in Mission Control's own store is in no diff, so V2 gives judges its saved text
// itself. That also says which revision a round had, so nothing is recorded beside the evidence.

/** One piece of a saved plan's Markdown, as a judge gets it. */
export interface PlanText { itemKey: string; label: string; caption: string; text: string }

export const isLocalPlanTask = (task: Pick<Task, "kind" | "planPolicy"> | null | undefined): boolean =>
  task?.kind === "plan" && task.planPolicy?.storage === "local";

/** Every Markdown file of one revision. A long file comes in parts, because nothing of it may be cut. */
export function planTexts(plan: Pick<PlanIdentity, "planId" | "revision">): PlanText[] {
  const { manifest } = readPlanRevision(plan.planId, plan.revision);
  return manifest.files.filter((file) => file.name.endsWith(".md")).flatMap((file) => {
    const parts = inParts(readPlanFile(plan.planId, plan.revision, file.name), WORKFLOW_TEXT_EVIDENCE_LIMITS.maxBytesPerArtifact);
    return parts.map((text, index) => ({
      itemKey: `${planKey(plan.planId)}${plan.revision}:${file.name}#${index + 1}`,
      label: `${manifest.slug}/${file.name}, revision ${plan.revision}${parts.length > 1 ? `, part ${index + 1} of ${parts.length}` : ""}`,
      caption: `The plan as it was saved, revision ${plan.revision}. Mission Control attached it.`,
      text,
    }));
  });
}

/** What every item of one plan starts with, whatever its revision. */
const planKey = (planId: string): string => `plan:${planId}@`;

/** The plan and the revision an evidence item belongs to, or null when it isn't a plan's. */
export function planOfItem(itemKey: string): { plan: string; revision: string } | null {
  const [, plan, revision] = /^(plan:[^@]+@)(\d+:)/.exec(itemKey) ?? [];
  return plan && revision ? { plan, revision: plan + revision } : null;
}

/** The current text of every local plan this task has saved. */
export function savedPlanTexts(registry: Registry, task: Task | null): PlanText[] {
  if (!task || !isLocalPlanTask(task)) return [];
  return localPlansOf(taskPlanAuthority(registry, task.id, "repo-01")).flatMap(planTexts);
}

/** Cut between lines where there is one, and never inside a character. */
function inParts(data: Buffer, max: number): string[] {
  const parts: string[] = [];
  let from = 0;
  while (data.byteLength - from > max) {
    let to = data.lastIndexOf(0x0a, from + max - 1) + 1;
    if (to <= from) {
      to = from + max;
      while ((data[to]! & 0xc0) === 0x80) to -= 1;
    }
    parts.push(data.toString("utf8", from, to));
    from = to;
  }
  return [...parts, data.toString("utf8", from)];
}

/** What local plan publication reads of V2. */
export function localPlanStore(engine: V2Engine, wire: (bindingId: string) => WorkflowBinding): LocalPlanValidationStore {
  const { store, deps: { workflows } } = engine;
  return {
    getWorkflow: (id) => workflows.getWorkflow(id),
    getWorkflowVersionById: (id) => workflows.getWorkflowVersionById(id),
    activeBindingForNote: (noteKey) => {
      const binding = store.activeBindingFor(noteKey);
      return binding && wire(binding.id);
    },
    review: (bindingId, plan) => reviewOf(engine, bindingId, plan),
  };
}

const AGAIN = "Press Review again on the run's page to have it reviewed.";

/** The round that had exactly this revision, in a run that passes or can still pass. */
function reviewOf({ store, deps }: V2Engine, bindingId: string, plan: PlanIdentity): LocalPlanReview {
  const run = store.latestRunOf(bindingId);
  const round = run && store.roundOf(run.id, run.round);
  if (!run || !round) return { waiting: "Its review hasn't started yet. It starts when the session submits its work, or when you do." };
  if (run.state === "stopped") return { waiting: `The run was stopped before this revision passed. ${AGAIN}` };
  const had = new Map(deps.evidence.latest(run, run.round).map((row) => [row.itemKey, row]));
  const texts = planTexts(plan);
  const open = v2RunIsOpen(run.state);
  if (texts.some((text) => !had.has(text.itemKey))) {
    return { waiting: open
      ? `Round ${run.round} started without this revision. The next round gets it.`
      : `This revision is newer than the one that was reviewed. ${AGAIN}` };
  }
  if (texts.some((text) => had.get(text.itemKey)!.droppedReason !== null)) {
    return { waiting: `Judges get at most ${WORKFLOW_TEXT_EVIDENCE_LIMITS.maxAggregateBytes / 1_024} KB of text, and this revision didn't fit. Save a shorter one and submit it again.` };
  }
  const cut = store.resultsOf(run.id).find((row) => row.round === run.round && row.kind === "judge" && row.outcome === "passed"
    && (row.parts as JudgeParts | null)?.planCut);
  if (cut) return { waiting: `${run.members[cut.nodeId]?.name ?? "A judge"} couldn't be given all of this revision. Save a shorter one and submit it again.` };
  if (run.state === "working") return { waiting: `Round ${run.round} wants changes, so it needs another round.` };
  if (run.result === "not_reviewed") return { waiting: `The run went on without a review, so nobody has checked this revision. ${AGAIN}` };
  return { submissionId: round.id, passed: !open };
}
