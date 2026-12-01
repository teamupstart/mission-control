import type { ModBand } from "../host.ts";
import { roleStyle, type PaneSpan } from "./roles.ts";
import type { PaneNode, PaneView } from "./types.ts";

/** The engine's elements, as `$.ui.resolve(e)` gives them. A test passes a recorder. */
export type PaneElements = Record<"Box" | "Text" | "Button" | "Input", (props: Record<string, unknown>) => unknown>;

/** An engine Text's props for a role: a theme key, dim or bold, never a hex value. */
export function textStyle(role: PaneSpan["role"]): Record<string, unknown> {
  return { ...roleStyle(role) };
}

/**
 * The engine elements for a pane view. The tab buttons share one row, consecutive answer buttons
 * share one row, a line with a right-hand part is a `Box` row with `justifyContent: "space-between"`
 * so columns align at any width, and every span is a `Text` whose style comes from its role.
 */
export function drawNodes(ui: PaneElements, drawn: PaneView): unknown[] {
  const out: unknown[] = [];
  let tabs: unknown[] = [];
  let actions: unknown[] = [];
  const flush = (): void => {
    if (tabs.length > 0) out.push(ui.Box({ flexDirection: "row", gap: 2, children: tabs }));
    if (actions.length > 0) out.push(ui.Box({ flexDirection: "row", flexWrap: "wrap", gap: 2, children: actions }));
    tabs = [];
    actions = [];
  };
  const texts = (spans: readonly PaneSpan[], prefix: string): unknown[] => spans.map((part, i) => ui.Text({ key: `${prefix}-${i}`, ...textStyle(part.role), children: part.text }));
  const button = (node: Extract<PaneNode, { kind: "button" }>): unknown => {
    const b = node.button;
    const el = ui.Button({
      key: b.key ?? `${b.group ?? "action"}-${b.label}`,
      label: b.label,
      ...(b.hotkey ? { hotkey: b.hotkey } : {}),
      ...(b.autoFocus ? { autoFocus: true } : {}),
      ...(b.plain ? { plain: true } : {}),
      ...(b.dim ? { dimColor: true } : {}),
      ...(b.primary ? { variant: "primary" } : {}),
      ...(b.spans ? { children: texts(b.spans, "s") } : {}),
      onPress: () => b.press(),
    });
    if (!b.right) return el;
    return ui.Box({ flexDirection: "row", justifyContent: "space-between", children: [el, ui.Box({ flexDirection: "row", children: texts(b.right, "r") })] });
  };
  for (const node of drawn.nodes ?? []) {
    if (node.kind === "button" && node.button.group === "tab") {
      tabs.push(button(node));
      continue;
    }
    if (node.kind === "button" && node.button.group === "action") {
      if (tabs.length > 0) flush();
      actions.push(button(node));
      continue;
    }
    flush();
    if (node.kind === "button") out.push(button(node));
    else if (node.kind === "input") {
      out.push(
        ui.Input({
          key: node.input.key,
          placeholder: node.input.placeholder,
          value: node.input.value,
          submitLabel: node.input.submitLabel,
          onInput: (value: string) => node.input.onInput(value),
          onSubmit: (value: string) => node.input.onSubmit(value),
        }),
      );
    } else {
      const { spans, right } = node.line;
      const left = ui.Box({ flexDirection: "row", children: texts(spans, "l") });
      out.push(right && right.length > 0 ? ui.Box({ flexDirection: "row", justifyContent: "space-between", children: [left, ui.Box({ flexDirection: "row", children: texts(right, "r") })] }) : left);
    }
  }
  flush();
  return out;
}

/**
 * The band above the prompt: the worst-state glyph, the coloured text, then the `1 Open` button, on
 * one row. Colour sits on the text only; no element carries a background.
 */
export function drawBand(ui: PaneElements, band: ModBand, onOpen: () => void): unknown {
  return ui.Box({
    flexDirection: "row",
    gap: 1,
    children: [
      ...(band.glyph ? [ui.Text({ ...textStyle(band.role), children: band.glyph })] : []),
      ui.Box({ flexDirection: "row", children: band.spans.map((part, i) => ui.Text({ key: "band-" + i, ...textStyle(part.role), children: part.text })) }),
      ...(band.button ? [ui.Button({ key: "open-needs-you", label: band.button.label, hotkey: band.button.hotkey, onPress: onOpen })] : []),
    ],
  });
}
