import { ROW_GAP, ROW_KEY, type RepoSetupHomeChoice, type RepoSetupRow } from "./repo-setup-row.ts";

/**
 * The agent setup row's tree, under the banner and the bands: one wrapping flex row holding the
 * daemon's line in the theme's warning role and the three choices as the banner draws its own
 * buttons (`[ s Start agent setup ]`), each pressed by a click, its hotkey while the band holds the
 * focus, or Enter under the focus.
 *
 * The model decides where it wraps from the terminal widths (`repoSetupRowModel`). `beside`: the
 * line then the three buttons on one line. `under`: a full-width break after the line, so all three
 * buttons start the next line together, and another before each button that no longer fits beside
 * the last (`buttonLines`). A break is a zero-height Box as wide as the row, so the flex row wraps
 * exactly where the model says and adds no blank line. The line is whole and wraps on a band
 * narrower than itself; no label is shortened. Pure: the elements and the callback come in, so the
 * markup is tested with a recorder. Colour is a theme key only, and the words carry every meaning,
 * so the row reads the same with `NO_COLOR`.
 */

type Element = (props: Record<string, unknown>) => unknown;
export interface RepoSetupRowElements {
  Box: Element;
  Text: Element;
  Button: Element;
}

/** The key of the break before button line `index` (0 is the break after the daemon's line). */
export const breakKey = (index: number): string => `${ROW_KEY}:break:${index}`;

export function drawRepoSetupRow(ui: RepoSetupRowElements, row: RepoSetupRow, onChoose: (choice: RepoSetupHomeChoice) => void): unknown {
  const brk = (index: number) => ui.Box({ key: breakKey(index), width: "100%", height: 0 });
  const children: unknown[] = [ui.Text({ key: `${ROW_KEY}:line`, color: "warning", wrap: "wrap", children: row.line })];
  row.buttonLines.forEach((line, index) => {
    if (row.layout === "under") children.push(brk(index));
    for (const button of line) {
      children.push(ui.Button({ key: button.key, label: button.label, hotkey: button.hotkey, onPress: () => onChoose(button.choice) }));
    }
  });
  return ui.Box({ key: ROW_KEY, flexDirection: "row", flexWrap: "wrap", columnGap: ROW_GAP, paddingX: 1, children });
}
