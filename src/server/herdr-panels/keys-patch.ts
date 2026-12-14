import { PANEL_MODS, PANELS_LAYOUT } from "./names.ts";

/**
 * Adds Mission Control's chords to the Herdr app's `keys.json`, in a `layout:mission-control`
 * section so they apply only while that layout shows. Only what is missing is added: a binding
 * the person already has in that section is theirs, a chord the app already uses elsewhere is
 * reported and skipped, and every other byte of meaning in the file (keys, order) is kept.
 */
export interface KeysPatch {
  json: string;
  /** The chords this call put in the section, as `chord -> action`. */
  added: string[];
  skipped: { command: string; chord: string; why: string }[];
  /** Set when the file is not a JSON object: nothing was changed. */
  error?: string;
}

/** The section's name in `keys.json`. */
export const KEYS_SECTION = `layout:${PANELS_LAYOUT}`;

/** `mission-control-tabs.inbox`: the `<mod>.<command>` form that reaches the tab bar's `nextCommand()`. */
export const tabAction = (command: string): string => `${PANEL_MODS.tabs}.${command}`;

const MODIFIERS = new Set(["cmd", "ctrl", "alt", "shift", "super", "opt", "option", "meta", "win"]);

/** A chord with its modifiers sorted and lowercased, so `alt-cmd-i` and `cmd-alt-i` are one chord. */
function normalize(chord: string): string {
  const parts: string[] = [];
  let rest = chord.toLowerCase();
  for (;;) {
    const at = rest.indexOf("-");
    const head = at > 0 ? rest.slice(0, at) : "";
    if (!MODIFIERS.has(head)) break;
    parts.push(head === "option" ? "opt" : head);
    rest = rest.slice(at + 1);
  }
  return [...parts.sort(), rest].join("-");
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** The section's actions by normalized chord. */
const bindingsOf = (section: unknown): Map<string, unknown> => {
  const out = new Map<string, unknown>();
  if (isObject(section)) for (const [chord, action] of Object.entries(section)) out.set(normalize(chord), action);
  return out;
};

export function patchKeys(keysJson: string, chords: Readonly<Record<string, string>>): KeysPatch {
  const unchanged = (error: string): KeysPatch => ({ json: keysJson, added: [], skipped: [], error });
  let keys: unknown;
  try {
    keys = JSON.parse(keysJson);
  } catch (error) {
    return unchanged(`keys.json is not JSON (${error instanceof Error ? error.message : String(error)})`);
  }
  if (!isObject(keys)) return unchanged("keys.json is not an object");
  if (KEYS_SECTION in keys && !isObject(keys[KEYS_SECTION])) return unchanged(`keys.json's "${KEYS_SECTION}" is not an object`);

  const section: Record<string, unknown> = isObject(keys[KEYS_SECTION]) ? { ...(keys[KEYS_SECTION] as Record<string, unknown>) } : {};
  const own = bindingsOf(section);
  const elsewhere = [bindingsOf(keys.global), bindingsOf(keys.terminal)];
  const added: string[] = [];
  const skipped: KeysPatch["skipped"] = [];

  for (const [command, chord] of Object.entries(chords)) {
    const action = tabAction(command);
    // Bound already, to this chord or one the person moved it to: theirs to keep.
    if ([...own.values()].includes(action)) continue;
    const key = normalize(chord);
    if (own.has(key)) {
      skipped.push({ command, chord, why: `${chord} is already bound in ${KEYS_SECTION}` });
      continue;
    }
    const taken = elsewhere.find((bindings) => bindings.has(key));
    if (taken) {
      skipped.push({ command, chord, why: `${chord} is already bound to ${JSON.stringify(taken.get(key))}` });
      continue;
    }
    section[chord] = action;
    own.set(key, action);
    added.push(`${chord} -> ${action}`);
  }

  if (added.length === 0) return { json: keysJson, added, skipped };
  const next = { ...keys, [KEYS_SECTION]: section };
  return { json: `${JSON.stringify(next, null, 2)}${keysJson.endsWith("\n") ? "\n" : ""}`, added, skipped };
}
