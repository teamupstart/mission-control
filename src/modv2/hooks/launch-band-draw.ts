import type { BoxProps, ButtonProps, ElementConstructor, RenderChildren, TextProps } from "claude-code";
import type { HomeDispatchLaunchContextSection } from "@shared/home-dispatch.ts";
import type { PaneSpan } from "../../mod/pane/roles.ts";
import { BRAND } from "./banner.ts";
import { LAUNCH_HEADING, summaryTokens } from "./inbox-launch.ts";

/**
 * The "Added by Mission Control" band under a dispatched worker's task row in the home session: what
 * Mission Control put in front of the worker at launch, in the same words as the inbox card. Display
 * only. The sections are the daemon's own answer (`GET /dispatch/workers/{id}/launch-context`), read
 * once per worker, so nothing here composes text and nothing is shown the worker did not receive.
 *
 * The worker's session id is learned in one place: the confirm result, recorded by the tool run under
 * its `tool_use_id` (`recordWorkerSession`). A row with no record (a task that did not start, an older
 * daemon, a resumed transcript) draws as Claude Code draws it, and so does a row whose read failed.
 */

/**
 * The keyboard way to read the band. A button press needs the mouse, which Claude Code's classic
 * renderer does not take (only fullscreen does), and a row already printed to the terminal's own
 * history cannot be redrawn, so the command prints the details as its own output instead.
 */
export const ADDED_COMMAND = {
  name: "mission-control-added",
  description: "Print what Mission Control added to a task it started",
  argumentHint: "[task number]",
  isTerminalOnly: true,
} as const;
/** The command that opens or closes the band of the nth started task (1 is the oldest still recorded); bare, the newest. */
export const addedCommandFor = (ordinal: number): string => `/${ADDED_COMMAND.name} ${ordinal}`;
export const addedHint = (ordinal: number): string => `  ${addedCommandFor(ordinal)} to read`;

export const SHOW_BAND = "Show what was added";
export const HIDE_BAND = "Hide what was added";

const problem = (section: HomeDispatchLaunchContextSection): boolean => section.state === "skipped" || section.state === "degraded";

/** The sections in the order the open band lists them: those that went wrong first, then the rest as given. */
export function orderedSections(sections: readonly HomeDispatchLaunchContextSection[]): HomeDispatchLaunchContextSection[] {
  return [...sections.filter(problem), ...sections.filter((section) => !problem(section))];
}

/** The collapsed line as plain text (what a test or a screen reader gets); the tokens are the inbox card's own. */
export function collapsedLine(sections: readonly HomeDispatchLaunchContextSection[]): string {
  return LAUNCH_HEADING + summaryTokens(sections).map((part) => part.text).join("");
}

/** Whether the band has anything to say: a section that was sent, or one that went wrong. */
export const hasSomethingToShow = (sections: readonly HomeDispatchLaunchContextSection[]): boolean => summaryTokens(sections).length > 0;

/** The reason line for a section that went wrong: the daemon's own words, never one composed here. */
export function problemLine(section: HomeDispatchLaunchContextSection): string {
  const reason = section.note ?? (section.detail === "" ? null : section.detail);
  return `! ${section.label} (${section.state})${reason === null ? "" : `: ${reason}`}`;
}

/** What the band draws with. `Button` is absent on a surface without buttons: the band then stays collapsed. */
export interface BandElements {
  Box: ElementConstructor<BoxProps>;
  Text: ElementConstructor<TextProps>;
  Button?: ElementConstructor<ButtonProps>;
}

function lineChildren(els: BandElements, sections: readonly HomeDispatchLaunchContextSection[], open: boolean, ordinal: number): RenderChildren[] {
  const tokens: PaneSpan[] = summaryTokens(sections);
  return [
    els.Text({ dimColor: true, children: open ? "▾ " : "▸ " }),
    els.Text({ dimColor: true, bold: true, children: LAUNCH_HEADING }),
    ...tokens.map((part) => els.Text({ ...(part.role === "waiting" ? { color: BRAND.amber } : { dimColor: true }), children: part.text })),
    els.Text({ dimColor: true, children: addedHint(ordinal) }),
  ];
}

/** The band: its line, and under it, when open, the problems and then each section's text word for word and in full: nothing is cut, so the whole launch text can be read. */
export function drawBand(els: BandElements, sections: readonly HomeDispatchLaunchContextSection[], open: boolean, onToggle: () => void, ordinal: number): unknown {
  // Opening needs no button: the keyboard command opens it too, so a surface without buttons can show it.
  const shown = open;
  const line = els.Button !== undefined
    ? els.Button({ key: "launch-band-toggle", label: shown ? HIDE_BAND : SHOW_BAND, onPress: onToggle, children: lineChildren(els, sections, shown, ordinal) })
    : els.Box({ key: "launch-band-line", flexDirection: "row", children: lineChildren(els, sections, shown, ordinal) });
  const lines: RenderChildren[] = [line];
  if (shown) {
    const ordered = orderedSections(sections);
    for (const section of ordered.filter(problem)) lines.push(els.Text({ color: BRAND.amber, children: problemLine(section) }));
    for (const section of ordered) {
      if (section.text === null || section.state === "skipped" || section.state === "absent") continue;
      lines.push(els.Text({ bold: true, dimColor: true, children: section.label }));
      lines.push(els.Text({ dimColor: true, children: section.text }));
    }
  }
  return els.Box({ key: "launch-band", flexDirection: "column", children: lines });
}


/**
 * The command's output is drawn as Markdown, which would turn a link into its label and hide the address the worker
 * received. A fenced block shows the text exactly as sent; the fence is longer than any run of backticks inside it,
 * so the text cannot close it early.
 */
export function literal(text: string): string {
  const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length));
  const fence = "`".repeat(Math.max(3, longest + 1));
  return `${fence}\n${text}\n${fence}`;
}

/** What the command prints: the same content as the open band (problems first, then each text in full), as plain lines. */
export function detailsText(sections: readonly HomeDispatchLaunchContextSection[]): string {
  const ordered = orderedSections(sections);
  const lines = [collapsedLine(sections)];
  for (const section of ordered.filter(problem)) lines.push(problemLine(section));
  for (const section of ordered) {
    if (section.text === null || section.state === "skipped" || section.state === "absent") continue;
    lines.push("", section.label, literal(section.text));
  }
  return lines.join("\n");
}
