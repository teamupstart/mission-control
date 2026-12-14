import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { daemonEntry, readDaemonsText, upsertDaemon } from "./daemons.ts";
import { KEYS_SECTION, patchKeys } from "./keys-patch.ts";
import { patchLayout } from "./layout-patch.ts";
import type { PanelMod } from "./mods.ts";
import { DEFAULT_CHORDS, PANELS_LAYOUT, PANEL_MODS, daemonsPath } from "./names.ts";
import { herdrAppHome } from "./status.ts";
import { patchTabs } from "./tabs-patch.ts";
import { missionControlNames } from "./labels.ts";

/** What the installer needs from outside, so a test points it at a temp home with fakes. */
export interface HerdrPanelsDeps {
  env: NodeJS.ProcessEnv;
  home: string;
  mctlArgv(): readonly string[] | null;
  /** The board key the panels answer with (`board-key.ts`), made the first time. */
  boardKey(): string;
  /** The four panel mods' files (`mods.ts`). */
  panelMods(): readonly PanelMod[];
}

export interface HerdrPanelsInstall {
  ok: boolean;
  home: string;
  /** What is in place after this run, as paths under the Herdr app's home. */
  installed: string[];
  /** What was left undone and why. A warning never undoes the mods and the daemon profile. */
  warnings: string[];
}

/** The shipped tab bar the panels' own is cloned from, and the layout's. */
export const SHIPPED = { tabs: "sheet-tabs", layout: "main" } as const;

/** The first line of the earlier build's board mod: the mark that its folder is ours to remove. */
export const OLD_BOARD_MARK = "// Mission Control's board: Needs you above Sessions";

/** Files of a shipped mod folder the app writes itself: not part of what a clone carries. */
const APP_WRITTEN = new Set(["gpui-kit.d.ts", "jsconfig.json"]);

/** The panel icons the cloned tab bar draws, in the folder beside its code. */
const ICON_STROKE = `xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"`;
const ICONS: Readonly<Record<string, string>> = {
  "inbox.svg": `<svg ${ICON_STROKE}><path d="M3 13l3-8h12l3 8"/><path d="M3 13v5a1 1 0 0 0 1 1h16a1 1 0 0 0 1-1v-5h-5a4 4 0 0 1-8 0Z"/></svg>\n`,
  "sessions.svg": `<svg ${ICON_STROKE}><path d="M4 6h16M4 12h16M4 18h10"/></svg>\n`,
};

const same = (a: Buffer, b: Buffer): boolean => a.length === b.length && a.equals(b);

/**
 * Write a file whole and only when it changes: a reader never sees half of it, and the app, which
 * reloads a mod or layout on every save, is not woken by a rerun that changes nothing.
 */
function writeIfChanged(path: string, content: string | Buffer): boolean {
  const next = typeof content === "string" ? Buffer.from(content) : content;
  try {
    if (same(readFileSync(path), next)) return false;
  } catch {
    /* not there yet */
  }
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.mission-control-${process.pid}`;
  writeFileSync(temp, next);
  renameSync(temp, path);
  return true;
}

const readText = (path: string): string | null => {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
};

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * The earlier build's sidebar layout, removed when it is that build's: it names this daemon's board
 * mod. Any other file of that name is the operator's and is left alone.
 */
function removeOldLayout(home: string, env: NodeJS.ProcessEnv): void {
  const names = missionControlNames(env);
  const path = join(home, "layouts", `${names.layout}.json`);
  try {
    if (readFileSync(path, "utf8").includes(`"mod": "${names.mod}"`)) rmSync(path);
  } catch {
    /* none there */
  }
}

/** The earlier build's docked board mod, removed only when its first line says it is ours. */
function removeOldBoard(home: string, env: NodeJS.ProcessEnv): boolean {
  const folder = join(home, "mods", missionControlNames(env).mod);
  const main = readText(join(folder, "main.js"));
  if (main === null || !main.startsWith(OLD_BOARD_MARK)) return false;
  rmSync(folder, { recursive: true, force: true });
  return true;
}

/** Clone the shipped tab bar into `mission-control-tabs`, patched; the reason it could not, else null. */
function installTabs(home: string, installed: string[]): string | null {
  const shipped = join(home, "mods", SHIPPED.tabs);
  const main = readText(join(shipped, "main.js"));
  if (main === null) return `the Herdr app has no ${SHIPPED.tabs} mod to clone, so the Inbox and Sessions buttons were not added`;
  const patched = patchTabs(main);
  if (!patched.ok) return `the Inbox and Sessions buttons were not added: ${patched.reason}`;

  const target = join(home, "mods", PANEL_MODS.tabs);
  for (const name of readdirSync(shipped)) {
    if (name.startsWith(".") || APP_WRITTEN.has(name) || name === "node_modules" || name === "main.js" || name === "mod.json") continue;
    const path = join(shipped, name);
    if (statSync(path).isFile()) writeIfChanged(join(target, name), readFileSync(path));
  }
  for (const [name, svg] of Object.entries(ICONS)) writeIfChanged(join(target, name), svg);
  writeIfChanged(join(target, "main.js"), patched.source);

  let modJson: Record<string, unknown> = { place: "none" };
  try {
    modJson = JSON.parse(readText(join(shipped, "mod.json")) ?? "{}") as Record<string, unknown>;
  } catch {
    /* a plain mod.json is enough */
  }
  writeIfChanged(join(target, "mod.json"), `${JSON.stringify({ ...modJson, place: "none", title: "Mission Control tabs" }, null, 2)}\n`);
  installed.push(`mods/${PANEL_MODS.tabs}`);
  return null;
}

/**
 * Make `layouts/mission-control.json` from the shipped `main`, as `layout.clone` then the patch
 * would. A layout of that name that is ours already is left as it is (the person may have moved
 * things); one that is not ours is never overwritten.
 */
function installLayout(home: string, installed: string[]): string | null {
  const shipped = readText(join(home, "layouts", `${SHIPPED.layout}.json`));
  if (shipped === null) return `the Herdr app has no ${SHIPPED.layout} layout to clone, so the ${PANELS_LAYOUT} layout was not made`;
  const patched = patchLayout(shipped);
  if (!patched.ok) return `the ${PANELS_LAYOUT} layout was not made: ${patched.reason}`;

  const path = join(home, "layouts", `${PANELS_LAYOUT}.json`);
  const existing = readText(path);
  if (existing !== null) {
    const ours = patchLayout(existing);
    const alreadyOurs = ours.ok && JSON.stringify(JSON.parse(ours.json)) === JSON.stringify(JSON.parse(existing));
    // An earlier build's layout differs only in the bar's height: that one edit is written, and
    // whatever else the person moved stays as they left it.
    if (ours.ok && ours.resized) writeIfChanged(path, ours.json);
    else if (!alreadyOurs) return `layouts/${PANELS_LAYOUT}.json exists and is not the Mission Control layout, so it was left alone`;
    installed.push(`layouts/${PANELS_LAYOUT}.json`);
    return null;
  }
  // `layout.clone` records what it was cloned from. Herdr's shipped layouts carry no version.
  const layout = { ...(JSON.parse(patched.json) as Record<string, unknown>), cloned_from: { name: SHIPPED.layout, version: "unknown" } };
  writeIfChanged(path, `${JSON.stringify(layout, null, 2)}\n`);
  installed.push(`layouts/${PANELS_LAYOUT}.json`);
  return null;
}

/** Add the chords to `keys.json`; every reason it did not, as warnings. */
function installKeys(home: string, installed: string[], warnings: string[]): void {
  const path = join(home, "keys.json");
  const text = readText(path);
  // Herdr gives an untouched keys file its defaults on upgrade; a file made here would hold only ours.
  if (text === null) {
    warnings.push("keys.json does not exist yet, so the chords were not added. Open the Herdr app once, then add the panels again from Setup.");
    return;
  }
  const patched = patchKeys(text, DEFAULT_CHORDS);
  if (patched.error) {
    warnings.push(`the chords were not added: ${patched.error}`);
    return;
  }
  writeIfChanged(path, patched.json);
  installed.push(`keys.json (${KEYS_SECTION})`);
  for (const skip of patched.skipped) warnings.push(`no chord for ${skip.command}: ${skip.why}. Bind one in keys.json under ${KEYS_SECTION}.`);
}

/**
 * Put Mission Control's panels into the Herdr app's home: the four panel mods, this daemon's profile
 * in `daemons.json`, a cloned tab bar with the Inbox and Sessions buttons, the `mission-control`
 * layout that uses them, and the chords. Everything is written whole and only when it changed, so
 * a rerun is silent.
 *
 * The person's own layouts, mods and keys are never touched beyond the keys section. When the
 * shipped layout or tab bar no longer has the shape the patch expects, the mods and the profile
 * are still installed, the clone and the layout are skipped, and `warnings` says which and why.
 */
export function installHerdrPanels(deps: HerdrPanelsDeps): HerdrPanelsInstall {
  const home = herdrAppHome(deps);
  const failed = (why: string): HerdrPanelsInstall => ({ ok: false, home, installed: [], warnings: [why] });
  const mctl = deps.mctlArgv();
  if (!mctl) return failed("Mission Control cannot find mctl for the Herdr app to run. Run mctl setup, then try again.");
  let key: string;
  try {
    key = deps.boardKey();
  } catch (error) {
    return failed(`Could not make the panels' key: ${message(error)}`);
  }

  const installed: string[] = [];
  const warnings: string[] = [];
  try {
    // The profile first: a mod that starts reads it.
    writeIfChanged(daemonsPath(home), upsertDaemon(readDaemonsText(home), daemonEntry(deps.env, mctl, key)));
    installed.push(`mods/${PANEL_MODS.data}/daemons.json`);
    for (const mod of deps.panelMods()) {
      writeIfChanged(join(home, "mods", mod.name, "mod.json"), mod.modJson);
      writeIfChanged(join(home, "mods", mod.name, "main.js"), mod.main);
      for (const [name, text] of Object.entries(mod.files ?? {})) writeIfChanged(join(home, "mods", mod.name, name), text);
      installed.push(`mods/${mod.name}`);
    }
  } catch (error) {
    return failed(`Could not write into ${home}: ${message(error)}`);
  }

  try {
    // The earlier layout had this name: it goes first, so the new one can take it.
    removeOldLayout(home, deps.env);
    const tabs = installTabs(home, installed);
    if (tabs) warnings.push(tabs);
    // The layout names the cloned tab bar, so it is made only when the clone is.
    const layout = tabs ? `the ${PANELS_LAYOUT} layout was not made or updated: it needs the cloned tab bar` : installLayout(home, installed);
    if (layout) warnings.push(layout);
    // The chords reach the cloned tab bar and apply while its layout shows: without them they would do nothing.
    if (!tabs && !layout) installKeys(home, installed, warnings);
    removeOldBoard(home, deps.env);
  } catch (error) {
    warnings.push(`the layout, tab bar and chords were not finished: ${message(error)}`);
  }
  return { ok: true, home, installed, warnings };
}
