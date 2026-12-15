/**
 * How many questions one `plan-decisions` review carries, and how many options one question
 * offers. Shared with the MCP tool that asks them, so an agent and the daemon refuse the same
 * request. Each is far above anything a person could work through on one card; the bound is
 * what lets Zod refuse an oversized list before it parses a single element.
 *
 * A leaf module, so the headless mod's bundle can read the limit without pulling in `protocol.ts`.
 */
export const PLAN_DECISION_LIMITS = {
  decisions: 100,
  options: 50,
} as const;
