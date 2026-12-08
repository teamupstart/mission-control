import type { ControlSpec } from "../types.ts";

/**
 * How a turn reaches a terminal Gemini CLI session: typed/pasted into its pane.
 *
 * Uses the conservative 400ms settle window shared with Codex and Pi, and declares
 * `pastePlaceholder: null` until a live probe confirms whether Gemini CLI collapses
 * multi-line pastes into a verifiable placeholder token.
 */
const SETTLE_MS = 400;
const COLLAPSES = (): boolean => false;

export const geminiControl: ControlSpec = {
  kind: "keystroke",
  settleMs: SETTLE_MS,
  pastePlaceholder: null,
  collapses: COLLAPSES,
};
