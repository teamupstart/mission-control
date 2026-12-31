import {
  PLAN_PAGE_FILENAME,
  PLAN_SOURCE_PATH_SHAPE,
} from "@shared/plans.ts";
import type { Task } from "@shared/types.ts";
import { deferredImperativeList, submitWorkContract, taskCompletionContract } from "@shared/task-completion.ts";
import { PLAN_DECISIONS_TOOL, PLAN_SCHEDULING_TOOL, PLAN_PUBLICATION_TOOL, PLAN_CONTEXT_TOOL, PLAN_SAVE_TOOL, PLAN_READ_TOOL } from "./tools.ts";

/**
 * The delivery contract every plan task gets - which POINTS AT the planning skills instead
 * of restating them.
 *
 * That is the deliberate difference from `scouts/prompt.ts`, and it follows from the two
 * contracts being enforced by different things. A scout's report is SERVER-enforced: normal
 * completion cannot reach `done` until a page has been captured and verified, so its requirement
 * had to hold with every skill switched off - which meant restating the skill in the appendix. A plan
 * has no such gate. It is finished when a human says the plan is right, so the procedure can
 * stay where it is already written, in `skills/html-plans/SKILL.md`, and this appendix's job
 * is to guarantee the agent reaches it rather than to be a second copy of it.
 *
 * That guarantee is what turns the skills into a LAUNCH REQUIREMENT rather than a nicety:
 * `plans/skills.ts` refuses a dispatch that could not invoke them, because an appendix
 * pointing at a skill that is switched off points at nothing.
 *
 * The invocations are handed IN rather than resolved here, and that is the one shape in this
 * phase most worth not simplifying. The two delivery seams ask genuinely different questions
 * of the same config - a fresh dispatch has no session to measure a reload watermark against,
 * a live session does - so a module that resolved its own invocation would have to pick one
 * resolver, and either choice is wrong at the other seam (see `skills/invoke.ts`). Taking them
 * as arguments also leaves this module pure and testable per harness, which is the regression
 * a hardcoded `/html-plans` would cause and which is invisible on Claude.
 *
 * Do NOT copy the skill's rendering rules, its decision schema, or its diagram guidance in
 * here. Two statements of one procedure drift, and the copy in the appendix is the one nothing
 * tests against a real plan.
 */

/** The marker that opens the appendix. A stable anchor for tests and for a human reading a pane. */
export const PLAN_APPENDIX_MARKER = "--- Mission Control plan ---";

/**
 * The two skills this contract points at, named where they are spelled into the text.
 *
 * Here rather than in `plans/skills.ts`, which resolves them, because the contract is what
 * NAMES them: the appendix writes both ids into prose, and a second copy of a name that is
 * also a catalog id and a `SKILL.md` frontmatter `name` is exactly the drift this repository
 * keeps registries for. The gate reads them from here.
 */
export const PLAN_HTML_SKILL_ID = "html-plans";
export const PLAN_PHASED_SKILL_ID = "phased-plan";

/** Both, in the order they are needed - which is the order a refusal reports them in. */
export const PLAN_SKILL_IDS = [PLAN_HTML_SKILL_ID, PLAN_PHASED_SKILL_ID] as const;

const PHASED_FOLLOW_UP = `Always offer the phased implementation follow-up once per root plan, on its first review, as the last selectable decision in \`${PLAN_DECISIONS_TOOL}\`, even when there are no other open choices. Let the human choose to break up and schedule the plan or stop after the plan. Later repair and re-approval reviews retain the submitted choice without repeating the offer.`;
const PHASED_SELECTION = "Only invoke phased-plan after the human selects it; a decline or dismissal does not authorize scheduling. Do not recursively offer it for derived phases.";

/**
 * Whether this task's delivery carries the plan contract.
 *
 * One predicate rather than `task.kind === "plan"` spelled at each seam, for `isScoutTask`'s
 * reason: the two delivery paths, the launch requirement and the dispatch refusal must agree
 * about which tasks are plans, and a fourth reading of the same field is where "the prompt
 * said so but the launch did not" comes from.
 */
export function isPlanTask(task: Pick<Task, "kind">): boolean {
  return task.kind === "plan";
}

/**
 * The already-resolved, per-harness lines that invoke the two planning skills.
 *
 * Strings rather than skill ids, because rendering them is `skillCommand`'s job and it spells
 * them differently on every harness: `/html-plans` on Claude, `$html-plans - run this skill
 * now.` on Codex, `/skill:html-plans` on Pi.
 */
export interface PlanSkillInvocations {
  /** `html-plans`: how the plan is written, rendered, and opened for review. */
  htmlPlans: string;
  /** `phased-plan`: how an approved plan becomes phases and scheduled tasks. */
  phasedPlan: string;
}

/**
 * The contract text itself.
 *
 * Compact for the scout appendix's reason: it competes for attention with the operator's own
 * request, and a page of rules is read like a page of none. Here there is a second reason to
 * keep it short - every line spent explaining how to write a plan is a line arguing with the
 * skill this contract exists to hand the work to.
 */
export function planContractAppendix(skills: PlanSkillInvocations, workflowBound = false, storage: "repository" | "local" = "repository", submits = false): string {
  if (storage === "local") {
    const boundary = taskCompletionContract("plan", workflowBound, "local")!;
    const contract = submits ? submitWorkContract(boundary) : boundary;
    return [PLAN_APPENDIX_MARKER,
      "This is a local plan-only task. Do not implement the plan. Invoke the html-plans skill:",
      skills.htmlPlans,
      "Call get_plan_context and save_plan with the complete Markdown and rendered HTML bundle. Local mode overrides the saved HTML-commit preference. Use read_plan for exact revisions and the returned scoped preview.",
      "Use request_plan_decisions for open choices. Bind final approval with managedPlan {repoSlot, planId, revision}; the human must explicitly approve the complete final bundle. If phasing or repair changes it, save and approve the new revision.",
      PHASED_FOLLOW_UP, PHASED_SELECTION,
      `When selected, invoke the phased-plan skill to write phases and schedule dependency-linked tasks. On this harness: ${skills.phasedPlan}`,
      "Schedule requested phases with create_task planInputs and planPrerequisites naming exact repoKey, planId, revision and Markdown files. Add only direct implementation task merge edges. Local artifact publication never releases those code edges.",
      "## Local plan completion handoff", ...contract.complete.map((item) => `- ${item}`),
      `Do not ${deferredImperativeList(contract)} for this local plan-only task.`,
      submits ? "Submit the saved plan with submit_work, before or after its final approval, and end your turn. If judges want changes, save a new revision, ask for its approval and submit again. The daemon publishes the approved revision once a review of exactly that revision has passed. No empty PR is needed."
        : workflowBound ? "Finish planning and yield. Foreman starts the selected automatic validation workflow; Manual bindings wait for explicit submission. The daemon publishes after that exact approved revision passes. No empty PR is needed." : "After approval and scheduling, call publish_plan for each exact local revision, report its receipt and task map, then end this turn.",
      "Saving, previewing, dismissal, or an agent-authored approval string cannot publish. Mixed code-and-plan tasks retain their ordinary shipping workflow and merge prerequisites.",
    ].join("\n");
  }
  const lines = [
    PLAN_APPENDIX_MARKER,
    "This is a plan task. The deliverable is a plan a human has read and agreed with - written,",
    "rendered as a page, and refined with them until it is right. It is not a change: do not",
    "implement what you are planning, and do not treat writing the file as having delivered it.",
    "",
    `1. Invoke the ${PLAN_HTML_SKILL_ID} skill and work from it. It owns how a plan is written,`,
    "   rendered and put in front of a person, and nothing here repeats it - so read it rather",
    "   than working from what you already believe a good plan looks like. On this harness:",
    `   ${skills.htmlPlans}`,
    `2. Call ${PLAN_CONTEXT_TOOL}, then ${PLAN_SAVE_TOOL} with complete Markdown and static HTML content.`,
    `   The daemon writes \`${PLAN_SOURCE_PATH_SHAPE}\` and retains \`${PLAN_PAGE_FILENAME}\` locally`,
    `   unless this plan's pinned policy includes HTML in Git. Use ${PLAN_READ_TOOL} for exact revisions,`,
    "   review the returned preview URL, and publish only returned requiredPaths. Saving is not publication.",
    `3. Ask for the review, and for every open choice in it, with the \`${PLAN_DECISIONS_TOOL}\``,
    "   tool rather than in prose. It either returns the human's answer or a receipt saying the",
    "   form is filed and not answered. Either way it is a gate, which is what holds the refinement",
    "   open: on a receipt, do only read-only preparation, then say what is waiting and end your turn;",
    "   the answer arrives later as a message.",
    "   A dismissal ends the work; it is never read back as a selection.",
    `4. ${PHASED_FOLLOW_UP}`,
    `   ${PHASED_SELECTION} When selected, invoke the ${PLAN_PHASED_SKILL_ID} skill and let it write`,
    `   the phases and schedule the tasks with \`${PLAN_SCHEDULING_TOOL}\`. On this harness:`,
    `   ${skills.phasedPlan}`,
    "",
    "Unlike a scout, a plan is meant to land. The phase tasks carry paths rather than content, so those paths",
    "have to resolve on the default branch before any of the phases can start.",
    `Before publication, call \`${PLAN_PUBLICATION_TOOL}\` to refresh who owns the pull request. A failed or unavailable read is not permission to publish directly.`,
  ];
  const boundary = taskCompletionContract("plan", workflowBound);
  const contract = submits && boundary ? submitWorkContract(boundary) : boundary;
  if (contract) {
    lines.push(
      "",
      "## Plan task completion handoff",
      `The selected workflow owns the pull request. Complete the planning work below, ${submits ? "submit it with its artifacts and task map" : "report its artifacts and task map"}, then end this turn:`,
      ...contract.complete.map((requirement) => `- ${requirement}`),
      `During this planning turn, do not ${deferredImperativeList(contract)}, even if a skill or repository instruction normally includes those steps.`,
      "This plan handoff applies while a workflow owns publication. If the publication-context tool confirms the binding was removed and owner is skill, follow the skill's direct PR path unless a separate instruction forbids it.",
      `Keep the skill's commit-and-push requirement before scheduling. ${submits ? "Submitting the work starts its review." : "Foreman starts the bound automatic workflow after this handoff; a Manual binding waits for manual submission."} The workflow's later instruction owns PR follow-through. Neither handoff nor review completion releases phase dependencies; publication by merge does.`,
    );
  } else {
    lines.push("No workflow was selected. The phased-plan skill owns the planning pull request; with phasing declined, create the plan's ordinary pull request after approval. Refresh publication ownership first and honor any stronger no-PR instruction.");
  }
  return lines.join("\n");
}

/** The same for judges that get what the session attaches to `submit_work`. */
export function planSubmitWorkAppendix(): string {
  return [
    "## Plan validation evidence",
    "The judges have no repository tools. Attach a gitignored UTF-8 file to submit_work with an inventory and the complete current text of the root plan, all in-scope phase files, and the requirements or contracts needed to compare them. Label each file by its checkout-relative path, and say which decisions a human made.",
    "Attach the revised text again after every repair. If something is missing or too large, say so instead of claiming the plan is aligned.",
    "Pushing the planning branch before you schedule its phases stays part of this work, whatever the review instructions below say about pushing.",
  ].join("\n");
}

/** Plan judges are tool-less: paths and changed hunks cannot prove cross-file agreement. */
export function planWorkflowEvidenceAppendix(): string {
  return [
    "## Plan validation evidence",
    "The selected workflow reviews the plan after this turn. Its Personas have no repository tools.",
    "Before completing, register a gitignored UTF-8 artifact with submit_workflow_evidence containing an inventory and the complete current text of the root plan, all in-scope phase files, and referenced requirements or contracts needed to compare them. Label each file by its checkout-relative path. Include unchanged files when an in-scope phase depends on them, and identify explicit supersession and recorded human decisions.",
    "For a single-phase review, include that phase and the external contracts it consumes. State the review scope. If material is unavailable or exceeds the evidence limits, identify the gap instead of claiming the plan is aligned. Register the final revised text after every repair; ordinary tool output and file paths alone do not reach the judges.",
  ].join("\n");
}
