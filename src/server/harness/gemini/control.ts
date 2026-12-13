import type { ControlSpec } from "../types.ts";

/**
 * How a turn would reach an `agy` the operator runs in a terminal: typed into its pane.
 *
 * Mission Control dispatches Gemini on the embedded runtime only (`agy acp`), whose driver is
 * the delivery channel. This pane grammar is the required fallback for a discovered terminal
 * session: the conservative 400ms settle window shared with Codex and Pi, and no paste
 * placeholder until one is measured.
 */
const SETTLE_MS = 400;
const COLLAPSES = (): boolean => false;

export const geminiControl: ControlSpec = {
  kind: "keystroke",
  settleMs: SETTLE_MS,
  pastePlaceholder: null,
  collapses: COLLAPSES,
};
