import { workflowCommandName, type WorkflowCheckSlot } from "@shared/workflow.ts";

/** The two Commands whose policy in the Library is Block, and which V2 skips all the same. */
const NEVER_BLOCK: ReadonlySet<WorkflowCheckSlot> = new Set(["inspector", "coderabbit"]);

/** The line a V2 workflow shows on a Command it never blocks on, or null for the others. */
export function v2NeverBlocksNote(slot: WorkflowCheckSlot): string | null {
  return NEVER_BLOCK.has(slot)
    ? `${workflowCommandName(slot)} is set to Block, but a V2 workflow never blocks on it. If it can't run, it is skipped with a note.`
    : null;
}
