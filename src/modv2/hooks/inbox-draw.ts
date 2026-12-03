import { drawNodes, textStyle, type PaneElements } from "../../mod/pane/draw.ts";
import type { PaneSpan } from "../../mod/pane/roles.ts";
import type { PaneInput, PaneNode } from "../../mod/pane/types.ts";
import type { InboxCard } from "./inbox-card.ts";
import type { TranscriptBlock } from "./inbox-transcript.ts";
import type { InboxNode } from "./inbox-view.ts";

/**
 * The one place the inbox's nodes become engine elements. Every colour is a theme key, so the
 * person's Claude Code theme decides what each looks like; a glyph or a word carries each meaning
 * too, so the pane reads the same on a monochrome terminal.
 */

type Element = (props: Record<string, unknown>) => unknown;
export type InboxElements = PaneElements & { Link?: Element; Markdown?: Element };

/** A line of spans as one Text, each span its own nested Text in its role's style. */
function line(ui: InboxElements, key: string, spans: readonly PaneSpan[], wrap: "wrap" | "truncate-end" = "truncate-end"): unknown {
  return ui.Text({ key, wrap, children: spans.map((part, i) => ui.Text({ key: `${key}:${i}`, ...textStyle(part.role), children: part.text })) });
}

/**
 * A card: a rounded border (amber when it waits on the person), its heading, then its lines. In the
 * list the heading is the card's button, so pressing or focusing it follows the session; as a
 * followed session's header it is plain text. A question answered in place draws its controls
 * under its lines, inside the border, so they read as the card's own.
 */
function drawCard(ui: InboxElements, card: InboxCard, press: (() => void) | null, controls: readonly PaneNode[]): unknown {
  const heading = press
    ? ui.Button({
        key: card.key,
        label: card.label,
        plain: true,
        onPress: press,
        children: card.heading.map((part, i) => ui.Text({ key: `${card.key}:h${i}`, ...textStyle(part.role), children: part.text })),
      })
    : line(ui, `${card.key}:heading`, card.heading);
  return ui.Box({
    key: `card:${card.key}`,
    flexDirection: "column",
    borderStyle: "round",
    borderColor: card.attention ? "warning" : "subtle",
    paddingX: 1,
    children: [
      heading,
      ...card.lines.map((spans, i) => line(ui, `${card.key}:l${i}`, spans, i === card.lines.length - 1 ? "wrap" : "truncate-end")),
      ...paneNodes(ui, controls),
    ],
  });
}

/**
 * A turn on its rail: a one-column strip in the speaker's colour down the turn's left edge, then the
 * speaker's name and the turn. The person's rail is Claude's accent; another author's is subtle.
 */
function railed(ui: InboxElements, key: string, rail: string, header: unknown, body: unknown): unknown {
  return ui.Box({
    key,
    flexDirection: "row",
    marginTop: 1,
    children: [
      ui.Box({ width: 1, flexShrink: 0, backgroundColor: rail }),
      ui.Box({ flexDirection: "column", flexGrow: 1, flexShrink: 1, paddingLeft: 1, children: [header, body] }),
    ],
  });
}

/**
 * One block of a followed conversation. A prompt and a reply each sit on their speaker's rail; a
 * tool call hangs beneath its turn behind `⎿`, in the tool colour, its name bold and its target dim.
 */
function drawBlock(ui: InboxElements, block: TranscriptBlock, agent: string): unknown {
  switch (block.kind) {
    case "prompt":
      return railed(
        ui,
        `b:${block.id}`,
        block.author ? "subtle" : "claude",
        block.author ? ui.Text({ bold: true, dimColor: true, children: block.author }) : ui.Text({ bold: true, color: "claude", children: "You" }),
        ui.Text({ ...(block.author ? { dimColor: true } : {}), children: block.text }),
      );
    case "reply":
      return railed(
        ui,
        `b:${block.id}`,
        "inactive",
        ui.Text({ bold: true, children: agent }),
        ui.Markdown ? ui.Markdown({ text: block.markdown }) : ui.Text({ children: block.markdown }),
      );
    case "tool":
      return ui.Box({
        key: `b:${block.id}`,
        flexDirection: "row",
        paddingLeft: 2,
        children: [
          ui.Text({ color: "suggestion", children: "⎿ " }),
          ui.Text({
            wrap: "truncate-end",
            children: [ui.Text({ bold: true, color: "suggestion", children: block.name }), ...(block.target ? [ui.Text({ dimColor: true, children: ` ${block.target}` })] : [])],
          }),
        ],
      });
    case "more":
      return ui.Text({ key: `b:${block.id}`, dimColor: true, children: `  ⎿ … ${block.count} more tool call${block.count === 1 ? "" : "s"}` });
    case "earlier":
      return ui.Text({ key: `b:${block.id}`, dimColor: true, children: `… ${block.count} earlier turn${block.count === 1 ? "" : "s"} in Mission Control` });
  }
}

/** The composer in a prompt box like Claude Code's own: a rounded border in the theme's prompt colour. */
function drawComposer(ui: InboxElements, input: PaneInput): unknown {
  return ui.Box({
    key: `composer:${input.key}`,
    flexDirection: "row",
    marginTop: 1,
    borderStyle: "round",
    borderColor: "promptBorder",
    paddingX: 1,
    children: [
      ui.Text({ children: "> " }),
      ui.Box({
        flexGrow: 1,
        children: [
          ui.Input({
            key: input.key,
            placeholder: input.placeholder,
            value: input.value,
            submitLabel: input.submitLabel,
            onInput: (value: string) => input.onInput(value),
            onSubmit: (value: string) => input.onSubmit(value),
          }),
        ],
      }),
    ],
  });
}

/** v1's pane nodes as v1 draws them: answer buttons share one wrapping row, a field is an Input. */
function paneNodes(ui: InboxElements, nodes: readonly PaneNode[]): unknown[] {
  return nodes.length > 0 ? drawNodes(ui, { tab: "tasks", placement: "dock", lines: [], text: [], buttons: [], nodes: [...nodes] }) : [];
}

/** v1's `drawNodes` for runs of pane nodes; the inbox's own drawing for links, cards, blocks and the composer. */
export function drawInbox(ui: InboxElements, nodes: readonly InboxNode[]): unknown[] {
  const out: unknown[] = [];
  let run: PaneNode[] = [];
  const flush = (): void => {
    out.push(...paneNodes(ui, run));
    run = [];
  };
  for (const node of nodes) {
    switch (node.kind) {
      case "link":
        flush();
        out.push(ui.Link ? ui.Link({ key: `link:${node.label}`, href: node.href, label: node.label }) : ui.Text({ dimColor: true, children: `${node.label} ${node.href}` }));
        break;
      case "card":
        flush();
        out.push(drawCard(ui, node.card, node.press, node.controls ?? []));
        break;
      case "block":
        flush();
        out.push(drawBlock(ui, node.block, node.agent));
        break;
      case "composer":
        flush();
        out.push(drawComposer(ui, node.input));
        break;
      default:
        run.push(node);
    }
  }
  flush();
  return out;
}
