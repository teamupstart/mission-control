import { PANEL_MODS } from "./names.ts";

/**
 * Turns the text of the Herdr app's shipped `layouts/main.json` into the `mission-control`
 * layout: two more children in the `panel-body` stack (Inbox and Sessions), the tab bar pointed at
 * the cloned `mission-control-tabs`, and the thin bottom strip turned into the status bar.
 *
 * Herdr replaces its shipped layouts on every start, so the shape may change under us. Each
 * anchor is checked and a missing one refuses, naming it, so Setup leaves the person's layouts
 * untouched rather than writing a broken window.
 */
export type LayoutPatch =
  /** `resized`: the layout was ours already and only the status bar's height changed. */
  | { ok: true; json: string; resized: boolean }
  | { ok: false; reason: string };

/** The status bar's height in px: one roomy row, the logo, counts, health and the daemon toggle. */
export const STATUS_BAR_PX = 36;

/**
 * Heights earlier builds gave the status bar. A layout that holds the bar at one of them is ours,
 * and is brought to `STATUS_BAR_PX`; any other height is the person's own choice and refuses.
 */
export const EARLIER_STATUS_BAR_PX: readonly number[] = [28];

type Node = Record<string, unknown> & { id?: unknown; children?: unknown };

const isNode = (value: unknown): value is Node => typeof value === "object" && value !== null && !Array.isArray(value);

/** Every node in the tree, depth first. */
function nodes(root: Node): Node[] {
  const out: Node[] = [root];
  if (Array.isArray(root.children)) for (const child of root.children) if (isNode(child)) out.push(...nodes(child));
  return out;
}

const modOf = (node: Node): unknown => (isNode(node.content) ? node.content.mod : undefined);

function inboxBlock(): Node {
  return { id: "inbox", type: "block", content: { mod: PANEL_MODS.inbox } };
}

function sessionsBlock(): Node {
  return { id: "sessions", type: "block", content: { mod: PANEL_MODS.sessions } };
}

const sameJson = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

export function patchLayout(mainJson: string): LayoutPatch {
  let root: unknown;
  try {
    root = JSON.parse(mainJson);
  } catch (error) {
    return { ok: false, reason: `the layout is not JSON (${error instanceof Error ? error.message : String(error)})` };
  }
  if (!isNode(root)) return { ok: false, reason: "the layout is not an object" };

  const all = nodes(root);
  /** The one node with this id, or the sentence that says why there is not one. */
  const find = (id: string): Node | string => {
    const found = all.filter((node) => node.id === id);
    if (found.length > 1) return `the layout has ${found.length} "${id}" blocks`;
    return found[0] ?? `the layout has no "${id}" block`;
  };

  const anchors = ["panel-body", "files", "changes", "tabs", "work-bottom"].map(find);
  const missing = anchors.find((anchor) => typeof anchor === "string");
  if (missing !== undefined) return { ok: false, reason: String(missing) };
  const [panelBody, , , tabsBlock, workBottom] = anchors as [Node, Node, Node, Node, Node];

  if (panelBody.type !== "stack" || !Array.isArray(panelBody.children)) return { ok: false, reason: `"panel-body" is not a stack of blocks` };
  const children = panelBody.children as Node[];
  const ids = children.map((child) => (isNode(child) ? child.id : undefined));
  const inboxAt = ids.indexOf("inbox");
  const sessionsAt = ids.indexOf("sessions");
  const added = inboxAt >= 0 || sessionsAt >= 0;
  if (added) {
    const ok = inboxAt >= 0 && sessionsAt === inboxAt + 1 && sameJson(children[inboxAt], inboxBlock()) && sameJson(children[sessionsAt], sessionsBlock());
    if (!ok) return { ok: false, reason: `"panel-body" already has an inbox or sessions child that is not ours` };
  } else if (ids.indexOf("files") < 0 || ids.indexOf("changes") < 0) {
    return { ok: false, reason: `"panel-body" does not hold the files and changes blocks` };
  }

  const tabsMod = modOf(tabsBlock);
  const tabsDone = tabsMod === PANEL_MODS.tabs;
  if (!tabsDone && tabsMod !== "sheet-tabs") return { ok: false, reason: `the "tabs" block runs ${JSON.stringify(tabsMod)}, not sheet-tabs` };

  const bottomDone = workBottom.type === "block" && modOf(workBottom) === PANEL_MODS.status;
  const earlierBar = EARLIER_STATUS_BAR_PX.find((px) => sameJson(workBottom.size, { px }));
  if (bottomDone) {
    if (!sameJson(workBottom.size, { px: STATUS_BAR_PX }) && earlierBar === undefined) return { ok: false, reason: `"work-bottom" already holds the status bar at another size` };
  } else if (workBottom.type !== "row" || !sameJson(workBottom.children, []) || !isNode(workBottom.size) || workBottom.size.px === undefined) {
    return { ok: false, reason: `"work-bottom" is not the thin empty row it shipped as` };
  }

  // Every anchor holds. Either the layout is ours already (a no-op) or all three edits apply.
  if (added !== tabsDone || added !== bottomDone) return { ok: false, reason: "the layout is already patched, differently" };
  // Ours already, at an earlier build's height: the one edit is the bar's new height.
  const resized = added && earlierBar !== undefined;
  if (resized) workBottom.size = { px: STATUS_BAR_PX };
  if (!added) {
    // After Files and Changes, whichever order they are in.
    children.splice(Math.max(ids.indexOf("files"), ids.indexOf("changes")) + 1, 0, inboxBlock(), sessionsBlock());
    tabsBlock.content = { ...(tabsBlock.content as Node), mod: PANEL_MODS.tabs };
    for (const key of Object.keys(workBottom)) delete workBottom[key];
    Object.assign(workBottom, { id: "work-bottom", type: "block", size: { px: STATUS_BAR_PX }, content: { mod: PANEL_MODS.status } });
  }
  return { ok: true, json: `${JSON.stringify(root, null, 2)}${mainJson.endsWith("\n") ? "\n" : ""}`, resized };
}

/** Whether a layout's text is already the patched layout (the doctor's reading). */
export function layoutIsPatched(json: string): boolean {
  const patched = patchLayout(json);
  // A patched layout patches to itself; an unpatched one comes back changed.
  return patched.ok && JSON.stringify(JSON.parse(patched.json)) === JSON.stringify(JSON.parse(json));
}
