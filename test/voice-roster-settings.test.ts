import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { SpokenName } from "../src/shared/voice-names.ts";
import type { VoiceState } from "../src/shared/voice.ts";
import { VoiceSettingsPanel } from "../src/web/components/VoiceSettingsPanel.tsx";
import { rosterShownInSettings, VOICE_ROSTER_VISIBLE_ROWS } from "../src/web/lib/voice-roster.ts";
import type { VoiceConfigState } from "../src/web/useVoiceConfig.ts";

function entry(key: string, name: string, kind: SpokenName["kind"], state: SpokenName["state"]): SpokenName {
  return { key, name, kind, taskId: null, sessionId: null, role: `${name} role`, colorId: null, agent: "claude", state };
}

const ROSTER: SpokenName[] = [
  entry("resident:a", "Atlas", "resident", "running"),
  entry("resident:b", "Birch", "resident", "not-running"),
  entry("task:1", "Cedar", "session", "running"),
  entry("task:2", "Dune", "session", "hibernated"),
  entry("task:3", "Ember", "session", "not-running"),
];

test("Settings lists every resident and only the sessions running now", () => {
  assert.deepEqual(rosterShownInSettings(ROSTER).map((shown) => shown.name), ["Atlas", "Birch", "Cedar"]);
  assert.deepEqual(rosterShownInSettings([]), []);
  assert.equal(VOICE_ROSTER_VISIBLE_ROWS, 20);
});

const state = {
  config: null,
  error: null,
  update: async () => true,
  confirmedDecisionProvider: undefined,
  pendingDecisionProvider: undefined,
  keyReportVersion: "",
  observeProvider: () => true,
  clock: { observe: () => {} },
} as unknown as VoiceConfigState;

function renderRouting(roster: readonly SpokenName[]): string {
  const voice = { mode: "off", reasons: [], capabilities: {}, roster } as unknown as VoiceState;
  return renderToStaticMarkup(createElement(VoiceSettingsPanel, {
    state, voice, onNavigate: () => {}, jumpAnchor: "voice/roster", jumpRequestId: 1,
  }));
}

test("Names & routing puts the unclear-sentence settings above the roster, which leaves out stopped sessions", () => {
  const html = renderRouting(ROSTER);
  const unclear = html.indexOf("When a sentence is unclear");
  const keys = html.indexOf("Jev key");
  const roster = html.indexOf("Who you can address");
  assert.ok(unclear >= 0 && keys > unclear && roster > keys, "every other setting renders above the roster");
  const table = html.slice(html.indexOf('aria-label="Agents that answer to a spoken name"'));
  for (const name of ["Atlas", "Birch", "Cedar"]) assert.ok(table.includes(`>${name}<`), `${name} is listed`);
  for (const name of ["Dune", "Ember"]) assert.ok(!table.includes(name), `${name} is not running, so it is left out`);
  assert.ok(!html.includes("is-capped"), "five rows do not scroll");
});

test("the roster table scrolls only past twenty rows", () => {
  const residents = (count: number) => Array.from({ length: count }, (_, index) =>
    entry(`resident:${index}`, `Resident ${index}`, "resident", "not-running"));
  const atCap = renderRouting(residents(VOICE_ROSTER_VISIBLE_ROWS));
  assert.ok(!atCap.includes("is-capped"), "twenty rows fit without a scroll bar");
  const overCap = renderRouting(residents(VOICE_ROSTER_VISIBLE_ROWS + 1));
  assert.match(overCap, /class="voice-roster-scroll is-capped"[^>]*role="region"[^>]*aria-label="Who you can address"[^>]*tabindex="0"/);
});

test("an empty table says no resident or running session answers to a name", () => {
  const html = renderRouting([entry("task:9", "Fjord", "session", "not-running")]);
  assert.ok(html.includes("No resident or running session answers to a name yet."));
  assert.ok(!html.includes("Agents that answer to a spoken name"));
});
