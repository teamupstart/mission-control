import type { TuiSpec } from "../types.ts";

/**
 * No screen grammar: Gemini runs on `agy acp`, with no terminal runtime (decision D5), and agy's
 * terminal UI has not been measured. Declaring `null` avoids paying a pane capture every
 * discovery tick for zero parses.
 */
export const geminiTui: TuiSpec | null = null;
