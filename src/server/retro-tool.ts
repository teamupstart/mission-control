/** The narrow no-change settlement capability granted only to post-merge retro launches. */
export const COMPLETE_RETRO_NO_CHANGE_TOOL = "complete_retro_no_change" as const;

/**
 * The narrow capability a retro uses to tell the outcome ledger what it produced. Granted
 * wherever `request_plan_decisions` is, because any session can be given a retro.
 */
export const REPORT_RETRO_OUTCOME_TOOL = "report_retro_outcome" as const;

/**
 * The outcome a post-merge retro follow-up completes with when no memory change was approved.
 * Here rather than in `tasks.ts` so the outcome ledger, which both writers of `done` call, can
 * read it without importing the task manager.
 */
export const RETRO_NO_CHANGE_OUTCOME = "Retro complete: no memory changes approved";
