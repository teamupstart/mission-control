import type { ModPanePlacement, ModPaneTab } from "../host.ts";
import { span, spansText, type PaneRole, type PaneSpan } from "./roles.ts";
import type { PaneButton, PaneInput, PaneNode, PaneView } from "./types.ts";

type Spans = string | PaneSpan[];

const toSpans = (value: Spans, role: PaneRole): PaneSpan[] => (typeof value === "string" ? [span(value, role)] : value);

export interface ViewBuilder {
  /** A line of text; a string takes `role` (default plain). */
  text: (text: Spans, role?: PaneRole) => void;
  /** A line with a right-aligned part: the engine's row layout, `justifyContent: space-between`. */
  row: (left: Spans, right: Spans) => void;
  button: (button: PaneButton) => void;
  input: (input: PaneInput) => void;
  /** The footer key hints. Drawn last whatever the call order, so every view ends the same way. */
  hint: (text: string) => void;
  build: () => PaneView;
}

export function viewBuilder(tab: ModPaneTab, placement: ModPanePlacement): ViewBuilder {
  const nodes: PaneNode[] = [];
  let footer: string | null = null;
  return {
    text: (text, role = "plain") => void nodes.push({ kind: "text", line: { spans: toSpans(text, role) } }),
    row: (left, right) => void nodes.push({ kind: "text", line: { spans: toSpans(left, "plain"), right: toSpans(right, "meta") } }),
    button: (button) => void nodes.push({ kind: "button", button }),
    input: (input) => void nodes.push({ kind: "input", input }),
    hint: (text) => void (footer = text),
    build: () => {
      if (footer) nodes.push({ kind: "text", line: { spans: [span(footer, "meta")] } });
      // A primary button (plan approval) takes focus when the pane does, so Enter confirms it and no hotkey is
      // needed. Otherwise the open row does, so focus follows the item the person opened and never falls back to the
      // first one; otherwise the first answer or row. Chrome never takes focus.
      const focusable = (n: PaneNode): boolean => n.kind === "button" && (n.button.group === undefined || n.button.group === "action" || n.button.group === "row");
      const first =
        nodes.find((n) => focusable(n) && n.kind === "button" && n.button.primary) ??
        nodes.find((n) => focusable(n) && n.kind === "button" && n.button.open) ??
        nodes.find(focusable);
      if (first && first.kind === "button") first.button.autoFocus = true;
      const flat = (n: PaneNode): string => {
        if (n.kind === "text") return n.line.right && n.line.right.length > 0 ? `${spansText(n.line.spans)}  ${spansText(n.line.right)}` : spansText(n.line.spans);
        if (n.kind === "input") return `[${n.input.placeholder}]`;
        const label = n.button.spans ? spansText(n.button.spans) : n.button.label;
        return n.button.right && n.button.right.length > 0 ? `[${label}]  ${spansText(n.button.right)}` : `[${label}]`;
      };
      return {
        tab,
        placement,
        nodes,
        lines: nodes.flatMap((n) => (n.kind === "text" ? [flat(n)] : [])),
        text: nodes.map(flat),
        buttons: nodes.flatMap((n) => (n.kind === "button" ? [n.button] : [])),
        inputs: nodes.flatMap((n) => (n.kind === "input" ? [n.input] : [])),
      };
    },
  };
}
