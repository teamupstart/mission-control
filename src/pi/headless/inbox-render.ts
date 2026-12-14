import type { PaneButton, PaneInput, PaneNode, PaneSpan } from "../../mod/pane/types.ts";
import type { InboxCard } from "../../modv2/hooks/inbox-card.ts";
import type { LaunchCard } from "../../modv2/hooks/inbox-launch.ts";
import type { TranscriptBlock } from "../../modv2/hooks/inbox-transcript.ts";
import type { InboxNode } from "../../modv2/hooks/inbox-view.ts";
import { cells, fit, spread } from "./text.ts";
import type { PiTheme } from "./types.ts";

/**
 * Draws modv2's inbox nodes (`inboxNodes`, the same tabs, cards, answers and followed conversation)
 * as Pi lines, and keeps the one focus that keys act on. What the inbox says is modv2's; this module
 * only lays it out in a width and tells which line holds the focused control.
 */

/** Something a key can act on: a button, a field, or a card that follows its session. */
export type Focusable =
  | { kind: "button"; button: PaneButton }
  | { kind: "input"; input: PaneInput }
  | { kind: "card"; card: InboxCard; press: () => void };

export interface Drawn {
  lines: string[];
  focusables: Focusable[];
  /** The line each focusable starts on, so the view can scroll it into sight. */
  lineOf: number[];
}

/** Pane roles in Pi's theme tokens (the plan's theme table). */
const ROLE_TOKEN: Record<PaneSpan["role"], string | null> = {
  plain: null,
  strong: null,
  waiting: "warning",
  blocked: "error",
  running: "accent",
  ready: "success",
  workflow: "muted",
  meta: "dim",
};

export function spans(theme: PiTheme, list: readonly PaneSpan[]): string {
  return list.map((s) => {
    if (s.role === "strong") return theme.bold(s.text);
    const token = ROLE_TOKEN[s.role];
    return token ? theme.fg(token, s.text) : s.text;
  }).join("");
}

/** Words of `text` wrapped to `width` cells, each paragraph on its own lines. */
export function wrap(text: string, width: number): string[] {
  const out: string[] = [];
  for (const paragraph of text.split("\n")) {
    let line = "";
    for (const word of paragraph.split(/\s+/).filter(Boolean)) {
      if (line === "") line = word;
      else if (cells(line) + 1 + cells(word) <= width) line += ` ${word}`;
      else {
        out.push(line);
        line = word;
      }
      while (cells(line) > width) {
        out.push([...line].slice(0, width).join(""));
        line = [...line].slice(width).join("");
      }
    }
    out.push(line);
  }
  return out;
}

const isFocused = (drawn: Drawn, focus: number) => drawn.focusables.length - 1 >= focus && focus >= 0;

class Builder {
  readonly drawn: Drawn = { lines: [], focusables: [], lineOf: [] };
  constructor(readonly theme: PiTheme, readonly width: number, readonly focus: number) {}

  private take(item: Focusable): boolean {
    this.drawn.lineOf.push(this.drawn.lines.length);
    this.drawn.focusables.push(item);
    return this.drawn.focusables.length - 1 === this.focus;
  }

  line(text: string): void {
    this.drawn.lines.push(fit(text, this.width));
  }

  buttonLabel(button: PaneButton, lit: boolean): string {
    const { theme } = this;
    const body = button.spans ? spans(theme, button.spans) : button.label;
    const right = button.right ? ` ${spans(theme, button.right)}` : "";
    if (button.plain) return `${lit ? theme.fg("accent", "› ") : "  "}${lit ? theme.bold(body) : body}${right}`;
    const framed = button.primary ? theme.bold(`[ ${body} ]`) : `[ ${body} ]`;
    const shown = lit ? theme.fg("accent", framed) : button.dim ? theme.fg("dim", framed) : framed;
    return `${shown}${right}`;
  }

  /** A run of tab or action buttons sits on one row; any other button has a row to itself. */
  buttons(run: PaneButton[]): void {
    const parts = run.map((button) => this.buttonLabel(button, this.take({ kind: "button", button })));
    // `take` recorded each button's line before the row was written, which is the row's line.
    this.line(parts.join(" "));
  }

  input(input: PaneInput, prefix = ""): void {
    const lit = this.take({ kind: "input", input });
    const { theme } = this;
    const value = input.value === "" ? theme.fg("dim", input.placeholder) : input.value;
    const cursor = lit ? theme.fg("accent", "█") : "";
    const hint = lit ? theme.fg("dim", ` ⏎ ${input.submitLabel}`) : "";
    this.line(`${prefix}${lit ? theme.fg("accent", "› ") : "  "}${value}${cursor}${hint}`);
  }

  node(node: PaneNode): void {
    switch (node.kind) {
      case "text":
        this.line(node.line.right ? spread(spans(this.theme, node.line.spans), spans(this.theme, node.line.right), this.width) : spans(this.theme, node.line.spans));
        return;
      case "button":
        this.buttons([node.button]);
        return;
      case "input":
        this.input(node.input);
    }
  }

  card(card: InboxCard, press: (() => void) | null, controls: readonly PaneNode[] | undefined): void {
    const { theme } = this;
    const lit = press ? this.take({ kind: "card", card, press }) : false;
    const token = lit ? "accent" : card.attention ? "warning" : "borderMuted";
    const border = (text: string) => theme.fg(token, text);
    const inner = this.width - 4;
    const row = (text: string) => this.drawn.lines.push(`${border("│")} ${fit(text, inner)} ${border("│")}`);
    this.drawn.lines.push(border(`╭${"─".repeat(this.width - 2)}╮`));
    row(spans(theme, card.heading));
    for (const line of card.lines) row(spans(theme, line));
    if (controls?.length) {
      // The controls draw inside the border: one inner builder at the card's width, sharing the focus.
      const nested = new Builder(theme, inner, this.focus - this.drawn.focusables.length);
      drawNodes(nested, controls);
      nested.drawn.focusables.forEach((item, i) => {
        this.drawn.focusables.push(item);
        this.drawn.lineOf.push(this.drawn.lines.length + nested.drawn.lineOf[i]!);
      });
      for (const line of nested.drawn.lines) row(line);
    }
    this.drawn.lines.push(border(`╰${"─".repeat(this.width - 2)}╯`));
  }

  /**
   * The launch card (`launchCard`): its summary row is a button that opens it, and an opened section's
   * text sits under its row, indented, with its note dim after it, as modv2 draws it.
   */
  launch(card: LaunchCard): void {
    this.buttons([card.summary]);
    for (const part of card.parts) {
      if (part.kind === "row") {
        this.node(part.node);
        continue;
      }
      const { body } = part;
      for (const line of body.text ? wrap(body.text, this.width - 2) : []) this.line(`  ${line}`);
      if (body.note) this.line(this.theme.fg("dim", `  ${body.note}`));
      this.line("");
    }
  }

  block(block: TranscriptBlock, agent: string): void {
    const { theme } = this;
    const inner = this.width - 2;
    switch (block.kind) {
      case "prompt":
        this.line(`${theme.fg("accent", "┃ ")}${theme.bold(block.author ?? "You")}`);
        for (const line of wrap(block.text, inner)) this.line(`${theme.fg("accent", "┃ ")}${line}`);
        return;
      case "reply":
        this.line(`${theme.fg("dim", "┃ ")}${theme.bold(agent)}`);
        for (const line of wrap(block.markdown, inner)) this.line(`${theme.fg("dim", "┃ ")}${line}`);
        return;
      case "tool":
        this.line(`${theme.fg("dim", "┃ ")}  ${theme.fg("muted", `▸ ${block.name}`)}${block.target ? ` ${block.target}` : ""}`);
        return;
      case "more":
        this.line(theme.fg("dim", `┃   … ${block.count} more`));
        return;
      case "earlier":
        this.line(theme.fg("dim", `${block.count} earlier turn${block.count === 1 ? "" : "s"} not shown`));
        return;
      case "launch":
        // Placed by the view as a `launch` node, which `launch` draws; never drawn as a block.
        return;
    }
  }
}

function drawNodes(builder: Builder, nodes: readonly (InboxNode | PaneNode)[]): void {
  for (let i = 0; i < nodes.length; i += 1) {
    const node = nodes[i]!;
    if (node.kind === "button" && (node.button.group === "tab" || node.button.group === "action")) {
      const run: PaneButton[] = [];
      const group = node.button.group;
      while (i < nodes.length && nodes[i]!.kind === "button" && (nodes[i] as { button: PaneButton }).button.group === group) {
        run.push((nodes[i] as { button: PaneButton }).button);
        i += 1;
      }
      i -= 1;
      builder.buttons(run);
      continue;
    }
    switch (node.kind) {
      case "link":
        // The label already ends in its arrow. Pi draws no clickable link, so the address follows, as
        // modv2 draws a link on a surface without one.
        builder.line(`${builder.theme.fg("accent", node.label)} ${builder.theme.fg("dim", node.href)}`);
        break;
      case "card":
        builder.card(node.card, node.press, node.controls);
        break;
      case "block":
        builder.block(node.block, node.agent);
        break;
      case "activity":
        builder.line(spans(builder.theme, node.spans));
        break;
      case "launch":
        builder.launch(node.card);
        break;
      case "composer":
        builder.line("");
        builder.input(node.input);
        break;
      default:
        builder.node(node);
    }
  }
}

/** The nodes as lines at `width`, with the focusable controls in order and `focus` drawn lit. */
export function drawInboxNodes(nodes: readonly InboxNode[], width: number, theme: PiTheme, focus: number): Drawn {
  const builder = new Builder(theme, width, focus);
  drawNodes(builder, nodes);
  return builder.drawn;
}

/** The lines of `drawn` that fit `height` rows, scrolled so the focused control is in sight. */
export function windowed(drawn: Drawn, height: number, focus: number, stickToEnd: boolean): string[] {
  const total = drawn.lines.length;
  if (total <= height) return drawn.lines;
  let start = stickToEnd ? total - height : 0;
  if (isFocused(drawn, focus)) {
    const at = drawn.lineOf[focus]!;
    if (at < start) start = at;
    // Keep a little of what follows the focused control in sight too.
    if (at >= start + height - 1) start = at - height + 3;
  }
  start = Math.max(0, Math.min(total - height, start));
  return drawn.lines.slice(start, start + height);
}
