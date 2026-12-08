import type { TuiSpec } from "../types.ts";

/**
 * Gemini CLI's screen grammar is explicitly null in Phase 1: neither its permission-mode
 * footer nor its approval-dialog cursor has been captured against a live installation yet.
 * Declaring `null` avoids paying a pane capture every discovery tick for zero parses
 * (`test/harness-tui.test.ts` forbids a non-null `TuiSpec` with both sub-capabilities null).
 */
export const geminiTui: TuiSpec | null = null;
