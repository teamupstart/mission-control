import type { LauncherMenuRow } from "@shared/launcher-menu.ts";

/**
 * The launcher's first menu and the progress line, drawn in the band under the banner. The step launcher draws itself in `launcher-steps-draw.ts`. Pure: the elements
 * and the callbacks come in, so the markup is tested with a recorder. Every colour is a theme key, and
 * a glyph or a word carries each meaning too.
 */

type Element = (props: Record<string, unknown>) => unknown;
export interface LauncherElements {
  Box: Element;
  Text: Element;
  Button: Element;
  Select: Element;
  Input: Element;
  /** Absent on a surface without surface modules: the working glyph is then drawn still. */
  Client?: Element;
}

export const MENU_TITLE = "Mission Control · What's next?";
export const MENU_HINT = "↑↓ choose · ⏎ select · or hit esc or just start typing to dismiss";
/**
 * The reason the launcher gives when a submission reaches `prompt.submit` (a collapsed paste) and it
 * takes the text from there. The engine prints it after `Prompt dropped by a hook:`.
 */
export const CHIP_TAKEN = "taken as the Mission Control task's description.";
/** The reason a submission gets while the last task is still on its way to the daemon. */
export const CHIP_BUSY = "Mission Control is still taking the last task. Try again in a moment.";
/** Claude Code's working mark at rest, drawn where a surface cannot turn it (`working-glyph.ts`). */
export const WORKING_STILL = "✻";

/** The band key of a menu row's button, stable across redraws. */
export const rowKey = (row: LauncherMenuRow): string => (row.id === "kind" ? `launcher:kind:${row.kind}` : `launcher:${row.id}`);

export function drawMenu(ui: LauncherElements, rows: readonly LauncherMenuRow[], highlight: number, onPick: (row: LauncherMenuRow, index: number) => void, chord?: string): unknown {
  const width = Math.max(...rows.map((row) => row.label.length));
  const drawn: unknown[] = [ui.Text({ key: "launcher:title", bold: true, children: chord ? `${MENU_TITLE}  ${chord}` : MENU_TITLE })];
  rows.forEach((row, i) => {
    // Just chat is not a task: a rule sets it apart from the kinds above it.
    if (row.id === "chat") drawn.push(ui.Text({ key: "launcher:rule", dimColor: true, children: "─".repeat(width + 4) }));
    const lit = i === highlight;
    drawn.push(ui.Button({
      key: rowKey(row),
      label: row.label,
      plain: true,
      hotkey: String(i + 1),
      onPress: () => onPick(row, i),
      children: [
        ui.Text({ key: `${rowKey(row)}:mark`, color: "claude", children: lit ? "› " : "  " }),
        ui.Text({ key: `${rowKey(row)}:label`, bold: lit, children: row.label.padEnd(width + 2) }),
        ui.Text({ key: `${rowKey(row)}:about`, dimColor: true, children: row.description }),
      ],
    }));
  });
  drawn.push(ui.Text({ key: "launcher:hint", dimColor: true, children: MENU_HINT }));
  return ui.Box({ key: "launcher", flexDirection: "column", paddingX: 1, marginTop: 1, children: drawn });
}

/**
 * A progress line, as Claude Code shows its own work after a prompt: its working glyph, turning where
 * the surface runs a module (still `✻` where it cannot), then what is under way. The engine reads
 * `module` off this source as a literal, relative to the bundled hooks module.
 */
export function drawProgress(ui: LauncherElements, text: string): unknown {
  const glyph = ui.Client
    ? ui.Client({ key: "launcher:working", module: "./working-glyph.js", props: {} })
    : ui.Text({ key: "launcher:working", color: "claude", children: WORKING_STILL });
  return ui.Box({
    key: "launcher:progress",
    flexDirection: "row",
    children: [ui.Text({ key: "launcher:progress:pad", children: "  " }), glyph, ui.Text({ key: "launcher:progress:text", children: ` ${text}` })],
  });
}
