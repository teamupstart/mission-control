import { drawNodes, textStyle, type PaneElements } from "../../mod/pane/draw.ts";
import { span, type PaneSpan } from "../../mod/pane/roles.ts";
import type { PaneInput, PaneNode } from "../../mod/pane/types.ts";
import { RUNNING_GLYPH, RUNNING_STILL, type InboxCard } from "./inbox-card.ts";
import type { LaunchBody, LaunchCard } from "./inbox-launch.ts";
import type { TranscriptBlock } from "./inbox-transcript.ts";
import type { InboxNode } from "./inbox-view.ts";

/**
 * The one place the inbox's nodes become engine elements. Every colour is a theme key, so the
 * person's Claude Code theme decides what each looks like; a glyph or a word carries each meaning
 * too, so the pane reads the same on a monochrome terminal.
 */

type Element = (props: Record<string, unknown>) => unknown;
/** `Client` is absent on a surface without surface modules: the working glyph is then drawn still. */
export type InboxElements = PaneElements & { Link?: Element; Markdown?: Element; Client?: Element };

/**
 * A glyph that turns while an agent works, where the surface can run a module, else the still glyph
 * in its role. The engine reads `module` off this source as a literal, relative to the bundled hooks
 * module, as the banner's breathing dot is.
 */
function workingGlyph(ui: InboxElements, key: string, still: PaneSpan): unknown {
  if (ui.Client) return ui.Client({ key, module: "./working-glyph.js", props: {} });
  return ui.Text({ key, ...textStyle(still.role), children: still.text });
}

/** A line of spans as one Text, each span its own nested Text in its role's style. */
function line(ui: InboxElements, key: string, spans: readonly PaneSpan[], wrap: "wrap" | "truncate-end" = "truncate-end"): unknown {
  // A running glyph embedded in a longer span (`+2 more ●1`, a count) is always still: only a span
  // that is the glyph alone can be swapped for a module.
  const still = (part: PaneSpan): string => (part.text === RUNNING_GLYPH ? part.text : part.text.replaceAll(RUNNING_GLYPH, RUNNING_STILL));
  const text = (part: PaneSpan): string => (ui.Client || part.text !== RUNNING_GLYPH ? still(part) : RUNNING_STILL);
  if (!ui.Client || !spans.some((part) => part.text === RUNNING_GLYPH)) {
    return ui.Text({ key, wrap, children: spans.map((part, i) => ui.Text({ key: `${key}:${i}`, ...textStyle(part.role), children: text(part) })) });
  }
  // A line with running glyphs is a row: each run of text beside a one-cell slot per glyph, so a glyph
  // can turn as its own module. Every frame of the module is one cell wide (`working-glyph.ts`), so
  // the slot, and with it every column of the stage block, keeps its width as the glyph turns.
  const parts: unknown[] = [];
  let run: PaneSpan[] = [];
  const flush = (): void => {
    if (run.length === 0) return;
    const at = parts.length;
    parts.push(ui.Text({ key: `${key}:t${at}`, wrap: "truncate-end", children: run.map((part, i) => ui.Text({ key: `${key}:t${at}:${i}`, ...textStyle(part.role), children: still(part) })) }));
    run = [];
  };
  for (const part of spans) {
    if (part.text !== RUNNING_GLYPH) {
      run.push(part);
      continue;
    }
    flush();
    parts.push(ui.Box({ key: `${key}:g${parts.length}`, width: 1, flexShrink: 0, children: workingGlyph(ui, `${key}:working${parts.length}`, span(RUNNING_STILL, part.role)) }));
  }
  flush();
  return ui.Box({ key, flexDirection: "row", children: parts });
}

/**
 * A card: a rounded border (amber when it waits on the person), its heading, then its lines. In the
 * list the heading is the card's button, so pressing or focusing it follows the session; as a
 * followed session's header it is plain text. A question answered in place draws its controls
 * under its lines, inside the border, so they read as the card's own.
 */
function drawCard(ui: InboxElements, card: InboxCard, press: (() => void) | null, controls: readonly PaneNode[]): unknown {
  // A working card's glyph turns beside its heading: a Button holds only text, so it sits outside it.
  const [glyph, ...rest] = card.heading;
  const turning = card.working && glyph ? glyph : null;
  const spans = turning ? rest : card.heading;
  const title = press
    ? ui.Button({
        key: card.key,
        label: card.label,
        plain: true,
        onPress: press,
        children: spans.map((part, i) => ui.Text({ key: `${card.key}:h${i}`, ...textStyle(part.role), children: part.text })),
      })
    : line(ui, `${card.key}:heading`, spans);
  const heading = turning ? ui.Box({ key: `${card.key}:row`, flexDirection: "row", children: [workingGlyph(ui, `${card.key}:working`, turning), title] }) : title;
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
    case "launch":
      // Placed by the view as a `launch` node, which `drawLaunch` draws; never drawn as a block.
      return null;
  }
}

/** An opened section: its text as the worker received it, indented under its row, then its note. */
function drawLaunchBody(ui: InboxElements, body: LaunchBody): unknown {
  const text = body.text
    ? body.format === "markdown" && ui.Markdown
      ? ui.Markdown({ key: `${body.key}:text`, text: body.text })
      : ui.Text({ key: `${body.key}:text`, children: body.text })
    : null;
  const note = body.note ? ui.Text({ key: `${body.key}:note`, dimColor: true, children: body.note }) : null;
  return ui.Box({ key: body.key, flexDirection: "column", paddingLeft: 2, marginBottom: 1, children: [text, note].filter((el) => el !== null) });
}

/**
 * "Added by Mission Control" on a neutral rail: neither the person's accent nor the agent's grey,
 * because neither of them wrote it. The summary line is its button; opened, each section's row is a
 * button too, so the engine's focus ring and Enter reach them like any other control.
 */
function drawLaunch(ui: InboxElements, card: LaunchCard): unknown {
  const [summary] = paneNodes(ui, [{ kind: "button", button: card.summary }]);
  const parts = card.parts.flatMap((part) => (part.kind === "row" ? paneNodes(ui, [part.node]) : [drawLaunchBody(ui, part.body)]));
  return railed(ui, `card:${card.key}`, "subtle", summary, ui.Box({ key: `${card.key}:parts`, flexDirection: "column", children: parts }));
}

/**
 * What a followed agent is doing now, at the conversation's live edge: one truncated line, its glyph
 * turning while a turn is under way.
 */
function drawActivity(ui: InboxElements, spans: readonly PaneSpan[], working: boolean): unknown {
  const [glyph, ...rest] = spans;
  if (!working || !glyph) return ui.Box({ key: "activity", marginTop: 1, children: [line(ui, "activity:line", spans)] });
  return ui.Box({ key: "activity", flexDirection: "row", marginTop: 1, children: [workingGlyph(ui, "activity:working", glyph), line(ui, "activity:line", rest)] });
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
      case "activity":
        flush();
        out.push(drawActivity(ui, node.spans, node.working));
        break;
      case "launch":
        flush();
        out.push(drawLaunch(ui, node.card));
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
