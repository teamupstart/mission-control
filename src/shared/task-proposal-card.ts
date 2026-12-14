/**
 * The one owner of the task proposal card preview's id. While it is on (and Headless mode is), a
 * Claude Code session with the mission-controller plugin draws a `start_dispatch` call as a short
 * sentence and not as the generic MCP row. Display only: the call, its input and its result are the
 * same either way. Kept out of `feature-flag-registry.ts`, which stays data only.
 */
export const TASK_PROPOSAL_CARD_FLAG = "task-proposal-card" as const;
