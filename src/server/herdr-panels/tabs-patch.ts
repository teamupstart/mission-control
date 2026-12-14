import { PANEL_MODS, TAB_COMMANDS } from "./names.ts";

/**
 * Turns the Herdr app's shipped `mods/sheet-tabs/main.js` into the source of `mission-control-tabs`:
 * Inbox and Sessions buttons beside Files and Changes (the Inbox one with the count of requests
 * waiting), the width arithmetic that counts them, and the three key commands `keys.json` delivers.
 *
 * Herdr rewrites its shipped mods on every start, so the file may change shape under us. Every
 * edit is an exact string that must match exactly once; a miss refuses, naming the anchor, and
 * Setup keeps the plain layout rather than shipping a tab bar that half works.
 */
export type TabsPatch = { ok: true; source: string } | { ok: false; reason: string };

/** The mark a patched file carries on its first line, so a second run knows it has nothing to do. */
export const TABS_PATCH_MARK = "// Mission Control: Inbox and Sessions buttons added to the cloned sheet-tabs (herdr-panels 1).";

/** The `shared` key the Inbox mod keeps the number of waiting requests in. */
const NEEDS_KEY = "mission-control.needs";

interface Edit {
  /** What the edit is for, named when its anchor is missing. */
  name: string;
  before: string;
  after: string;
}

const IMPORT_BEFORE = `import { spaces, panes, checking, run, openOverlay, closeOverlay, props, theme, window, shared, setShared, layout, settings } from "herdr";`;
const WIDTHS_BEFORE = `const panelWidths = (enabled.includes("files") ? 64 : 0) + (enabled.includes("changes") ? 86 : 0);`;
const ICONS_BEFORE = `const iconWidths = enabled.filter(panel => panel === "files" || panel === "changes").length * 32;`;
const CHANGES_BUTTON = `.when(panelIcons && enabled.includes("changes"), el => el.child(panelButton("changes", "Changes", "mods/changes/changes.svg")))`;

const EDITS: readonly Edit[] = [
  {
    name: "the herdr import line",
    before: IMPORT_BEFORE,
    after: IMPORT_BEFORE.replace("settings }", "settings, nextCommand }"),
  },
  {
    // A key command can arrive from `keys.json`: listen for them once, in the tab row's own copy.
    name: "the tab row's init (this.widths = new Map();)",
    before: "    this.widths = new Map();\n",
    after:
      "    this.widths = new Map();\n" +
      "    cx.spawn(async (cx) => { for (;;) { this.command(await nextCommand(), cx); cx.notify(); } });\n",
  },
  {
    name: "the savePanel method",
    before: "  savePanel(space, value) {\n",
    after:
      `  // Key commands from keys.json (mission-control-tabs.<command>): a panel's chord shows it, or hides it when it is the one shown.\n` +
      "  command(name, cx) {\n" +
      `    if (name === ${JSON.stringify(TAB_COMMANDS.newTask)}) {\n` +
      `      openOverlay({ mod: ${JSON.stringify(PANEL_MODS.newTask)}, kind: "dialog", width: 560, height: 520 });\n` +
      "      return;\n" +
      "    }\n" +
      `    if (name !== ${JSON.stringify(TAB_COMMANDS.inbox)} && name !== ${JSON.stringify(TAB_COMMANDS.sessions)}) return;\n` +
      "    const root = layout();\n" +
      `    const shown = shownPanel(findNode(root, "panel"), findNode(root, "panel-body"));\n` +
      "    this.choosePanel(spaces().find(p => p.active), shown === name ? null : name, cx);\n" +
      "  }\n\n" +
      "  savePanel(space, value) {\n",
  },
  {
    // The two panels are this layout's own, so the mod adds them whatever the welcome's list says.
    name: `the enabled panels (shared("workspace.panels"))`,
    before: `const enabled = shared("workspace.panels") ?? ["files", "changes"];`,
    after: `const enabled = [...new Set([...(shared("workspace.panels") ?? ["files", "changes"]), "inbox", "sessions"])];`,
  },
  {
    name: "the panel widths",
    before: WIDTHS_BEFORE,
    after: `const panelWidths = (enabled.includes("files") ? 64 : 0) + (enabled.includes("changes") ? 86 : 0) + (enabled.includes("inbox") ? 82 : 0) + (enabled.includes("sessions") ? 90 : 0);`,
  },
  {
    name: "the panel icon widths",
    before: ICONS_BEFORE,
    after: `const iconWidths = enabled.filter(panel => panel === "files" || panel === "changes" || panel === "inbox" || panel === "sessions").length * 32;`,
  },
  {
    name: "the panelButton helper",
    before: "    const panelButton = (id, label, icon) => {\n",
    after:
      `    const needs = Number(shared(${JSON.stringify(NEEDS_KEY)})) || 0;\n` +
      "    const panelButton = (id, label, icon, badge = 0) => {\n",
  },
  {
    name: "the panel button's label",
    before: ".child(svg(icon).size(14)).when(panelLabels, el => el.child(label));",
    after:
      ".child(svg(icon).size(14)).when(panelLabels, el => el.child(label))\n" +
      "        .when(badge > 0, el => el.child(div().h(16).min_w(16).px(4).rounded(8).flex_none().flex().items_center().justify_center()" +
      `.bg(t.blocked).text_color("#ffffff").text_size(10.5).font_medium().child(String(badge))));`,
  },
  {
    name: "the Changes button",
    before: CHANGES_BUTTON,
    after:
      `${CHANGES_BUTTON}\n` +
      `        .when(panelIcons && enabled.includes("inbox"), el => el.child(panelButton("inbox", "Inbox", "mods/${PANEL_MODS.tabs}/inbox.svg", needs)))\n` +
      `        .when(panelIcons && enabled.includes("sessions"), el => el.child(panelButton("sessions", "Sessions", "mods/${PANEL_MODS.tabs}/sessions.svg")))`,
  },
  {
    name: "the hidden-tabs popup's own name",
    before: `openOverlay({ mod: "sheet-tabs", kind: "popup"`,
    after: `openOverlay({ mod: ${JSON.stringify(PANEL_MODS.tabs)}, kind: "popup"`,
  },
  {
    name: "the foot svg path",
    before: "svg(`mods/sheet-tabs/foot-${side}.svg`)",
    after: `svg(\`mods/${PANEL_MODS.tabs}/foot-\${side}.svg\`)`,
  },
];

const count = (text: string, part: string): number => (part ? text.split(part).length - 1 : 0);

export function patchTabs(sheetTabsMain: string): TabsPatch {
  if (sheetTabsMain.startsWith(TABS_PATCH_MARK)) {
    // Ours already: every edit must still be in, once. Anything else is a hand edit to refuse.
    for (const edit of EDITS) {
      if (count(sheetTabsMain, edit.after) !== 1) return { ok: false, reason: `the cloned tab bar is already patched, but ${edit.name} is not as we wrote it` };
    }
    return { ok: true, source: sheetTabsMain };
  }
  let source = sheetTabsMain;
  for (const edit of EDITS) {
    const found = count(source, edit.before);
    if (found !== 1) {
      return { ok: false, reason: `${found === 0 ? "cannot find" : `found ${found} times`} ${edit.name} in sheet-tabs/main.js: Herdr changed the file` };
    }
    source = source.replace(edit.before, () => edit.after);
  }
  return { ok: true, source: `${TABS_PATCH_MARK}\n${source}` };
}

/** Whether a tab bar's source is the patched one (the doctor's reading). */
export function tabsArePatched(source: string): boolean {
  const patched = patchTabs(source);
  return patched.ok && patched.source === source;
}
