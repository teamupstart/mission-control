import type { SettingsControl } from "./settings-controls.ts";
import { settingsCategory } from "./settings-registry.ts";
import { settingsForm, type LookupResult, type VoiceLookup } from "./voice-form-targets.ts";
import type { VoiceFormSnapshot } from "./voice-form-fill.ts";

export type SettingDestination = Pick<SettingsControl, "category" | "anchor" | "label"> & { key: string };
export type SettingResult = LookupResult<SettingDestination>;

const words = (s: string) => s.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
const MAX_DESTINATIONS = 12;
const filler = new Set(["the", "for", "and", "how", "can", "please", "show", "setting", "settings", "where", "that", "with"]);

export function destinationLabel(choice: SettingDestination) {
  return settingsCategory(choice.category).label + " / " + choice.label;
}

export function currentDestination(controls: readonly SettingsControl[], choice: { key: string }): choice is SettingDestination {
  return "category" in choice && "anchor" in choice && "label" in choice &&
    controls.some(c => c.id === choice.key && c.category === choice.category &&
      c.label === choice.label && c.anchor === choice.anchor && validAnchor(c));
}

export function currentSettingsResult(controls: readonly SettingsControl[], result: LookupResult): result is SettingResult {
  return result.choices.every(choice => currentDestination(controls, choice));
}

function validAnchor({ category, anchor }: SettingsControl) {
  return anchor?.startsWith(category + "/") && anchor.length > category.length + 1;
}

/** Take only search metadata. Even a bindable toggle is just a location here. */
export function findSettings(controls: readonly SettingsControl[], speech: string): SettingResult | {
  status: "describe"; choices: SettingDestination[];
} {
  const query = words(speech);
  if (!query) return { status: "missing", choices: [] };
  const tokens = new Set(query.split(" ").filter(t => t.length >= 3 && !filler.has(t)));
  const exact: SettingDestination[] = [];
  const related: SettingDestination[] = [];
  const candidates: SettingDestination[] = [];
  for (const control of controls) {
    if (!validAnchor(control)) continue;
    const { id, label, category, anchor, keywords } = control;
    const choice = { key: id, label, category, anchor };
    const group = settingsCategory(category).label;
    const names = [id, label, anchor, group + " " + label].map(words);
    const terms = [...names, words(group), words(category), ...keywords.map(words)];
    if (names.includes(query)) exact.push(choice);
    else if (terms.some(term => (" " + term + " ").includes(" " + query + " "))) related.push(choice);
    else if (terms.some(term => term.split(" ").some(token => tokens.has(token)))) candidates.push(choice);
  }
  const choices = exact.length ? exact : related.length ? related : candidates;
  if (!choices.length) return { status: "missing", choices };
  if (choices.length > MAX_DESTINATIONS) return { status: "narrow", choices: [] };
  if (choices === candidates) return { status: "describe", choices };
  return { status: choices.length === 1 ? "match" : "choose", choices };
}

export function destinationSnapshot(choices: SettingDestination[], version: number): VoiceFormSnapshot {
  return { formId: settingsForm.id, version, fields: [{
    id: "destination", type: "enum", label: "Setting to show", required: false, value: null, version,
    options: choices.map(choice => ({ id: choice.key, label: destinationLabel(choice) })),
  }] };
}

/** Only the live search index can supply provider options or authorize a returned location. */
export function settingsLookup(controls: () => readonly SettingsControl[]): VoiceLookup {
  return {
    choose: /^choose setting (.+)$/i,
    close: /^(?:close|close settings)[.!?]*$/i,
    resolve(text, revision) {
      const found = findSettings(controls(), text);
      if (found.status !== "describe") return found;
      return {
        snapshot: destinationSnapshot(found.choices, revision),
        complete(patch, model) {
          const live = controls();
          if (!found.choices.every(choice => currentDestination(live, choice))) return;
          const choice = patch.unsure.includes("destination") ? undefined
            : found.choices.find(c => c.key === patch.set.destination);
          return choice ? { model, status: "match", choices: [choice] }
            : { model, status: "unsure", choices: found.choices };
        },
      };
    },
  };
}
