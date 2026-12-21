import assert from "node:assert/strict";
import test from "node:test";
import {
  applyProfileOverrides,
  compactProfileOverrides,
  overriddenResidentFields,
  resolveProfileOverrides,
  residentOverridesFromDraft,
  ResidentProfileOverridesSchema,
} from "../src/shared/resident-overrides.ts";
import { BUILTIN_RESIDENTS } from "../src/server/residents/builtin-residents.ts";
import { COPILOT_PROFILE_ID } from "../src/server/copilot/supervisor.ts";

// C5: overrides on a system resident's shipped defaults, as the Residents page computes them from
// an edited draft and the daemon merges them. Pure: no database.

const defaults = BUILTIN_RESIDENTS.find((builtin) => builtin.id === COPILOT_PROFILE_ID)!.settings;

test("a draft's overrides hold only the fields that differ from the defaults", () => {
  assert.deepEqual(residentOverridesFromDraft(defaults, defaults), {});
  const draft = { ...defaults, loop: { ...defaults.loop, spendCapUsd: 3 } };
  assert.deepEqual(residentOverridesFromDraft(defaults, draft), { loop: { spendCapUsd: 3 } });
  // A field set back to its default is no longer an override.
  assert.deepEqual(residentOverridesFromDraft(defaults, { ...draft, loop: { ...draft.loop, spendCapUsd: defaults.loop.spendCapUsd } }), {});
  // An edit outside the overridable fields is not an override at all.
  assert.deepEqual(residentOverridesFromDraft(defaults, { ...defaults, loop: { ...defaults.loop, prompt: "Do more." } }), {});
});

test("an effort edit stores the effort alone; a model edit stores its harness with it", () => {
  assert.deepEqual(
    residentOverridesFromDraft(defaults, { ...defaults, execution: { ...defaults.execution, effort: "high" } }),
    { execution: { effort: "high" } },
  );
  assert.deepEqual(
    residentOverridesFromDraft(defaults, { ...defaults, execution: { ...defaults.execution, model: "claude-haiku-5-5" } }),
    { execution: { model: "claude-haiku-5-5", agent: "claude" } },
  );
});

test("overrides merge field by field over the defaults, and the merged settings are validated", () => {
  const merged = applyProfileOverrides(defaults, { loop: { spendCapUsd: 2 }, identity: { referenceName: "Guide" } });
  assert.equal(merged.loop.spendCapUsd, 2);
  assert.equal(merged.loop.delaySeconds, defaults.loop.delaySeconds);
  assert.equal(merged.identity.referenceName, "Guide");
  assert.equal(merged.identity.name, defaults.identity.name);
  assert.equal(merged.identity.system, true);
  assert.equal(resolveProfileOverrides(defaults, { loop: { delaySeconds: 60 } }).ok, false, "below the shipped minimum cadence");
  assert.equal(resolveProfileOverrides(defaults, { loop: { spendCapUsd: 4 } }).ok, true);
});

test("the schema states only overridable fields and fills in no defaults", () => {
  assert.deepEqual(ResidentProfileOverridesSchema.parse({ execution: { effort: "low" } }), { execution: { effort: "low" } });
  for (const refused of [{ loop: { prompt: "x" } }, { loop: { minDelaySeconds: 60 } }, { persona: {} }, { workspace: {} }, { identity: { system: false } }]) {
    assert.equal(ResidentProfileOverridesSchema.safeParse(refused).success, false, JSON.stringify(refused));
  }
  assert.deepEqual(compactProfileOverrides({ loop: {}, identity: { referenceName: "Guide" } }), { identity: { referenceName: "Guide" } });
});

test("the editor marks each overridden field", () => {
  assert.deepEqual(
    [...overriddenResidentFields({ loop: { spendCapUsd: 1, iterationCap: 5 }, execution: { model: "m", agent: "claude" } })].sort(),
    ["execution.agent", "execution.model", "loop.iterationCap", "loop.spendCapUsd"],
  );
});

test("Copilot's own settings (Phase 4) are override keys only: validated, kept by compact, and never a revision section", async () => {
  const { copilotSettingsOverride, COPILOT_SETTINGS_OVERRIDE_KEYS } = await import("../src/shared/resident-overrides.ts");
  const overrides = { tips: { enabled: false, perDay: 1 as const }, dailyWake: { time: "08:30" }, teachingLevel: "advanced" as const };
  assert.equal(ResidentProfileOverridesSchema.safeParse(overrides).success, true);
  for (const bad of [{ tips: { perDay: 3 } }, { dailyWake: { time: "8:30" } }, { dailyWake: { time: "24:00" } }, { teachingLevel: "guru" }, { tips: { quiet: true } }]) {
    assert.equal(ResidentProfileOverridesSchema.safeParse(bad).success, false, JSON.stringify(bad));
  }
  assert.deepEqual(compactProfileOverrides({ ...overrides, tips: { enabled: false, perDay: undefined } }), {
    tips: { enabled: false }, dailyWake: { time: "08:30" }, teachingLevel: "advanced",
  });
  assert.deepEqual(copilotSettingsOverride({ loop: { enabled: false }, ...overrides }), overrides);
  assert.deepEqual([...COPILOT_SETTINGS_OVERRIDE_KEYS], ["tips", "dailyWake", "teachingLevel"]);
  // None of them changes the settings a run launches with, so none restarts Copilot.
  assert.deepEqual(applyProfileOverrides(defaults, overrides), defaults);
});

test("a custom server added under the native default stays native when the draft is saved", () => {
  const selected = [{ source: "custom" as const, id: "00000000-0000-4000-8000-000000000001" }];
  const draft = { ...defaults, mcp: { ...defaults.mcp, selected } };
  const overrides = residentOverridesFromDraft(defaults, draft);
  assert.deepEqual(overrides.mcp, { nativeSources: "all", selected });
  assert.deepEqual(applyProfileOverrides(defaults, overrides), draft);
});

test("a draft changing only MCP inheritance saves the edited value and the draft's source mode", () => {
  const inheritDefaults = !defaults.mcp.inheritDefaults;
  const draft = { ...defaults, mcp: { ...defaults.mcp, inheritDefaults } };
  const overrides = residentOverridesFromDraft(defaults, draft);
  assert.deepEqual(overrides, { mcp: { inheritDefaults, nativeSources: draft.mcp.nativeSources } });
  assert.deepEqual(applyProfileOverrides(defaults, overrides), draft);
});

for (const id of ["builtin:sidekick", "builtin:agent-shepherd"]) {
  test(`${id} keeps native sources for selection and inheritance overrides without a source mode`, () => {
    const native = BUILTIN_RESIDENTS.find(builtin => builtin.id === id)!.settings;
    const selected = [{ source: "custom" as const, id: "00000000-0000-4000-8000-000000000001" }];
    for (const mcp of [{ selected }, { inheritDefaults: false }]) {
      const expected = { ...native, mcp: { ...native.mcp, ...mcp, nativeSources: "all" } };
      assert.deepEqual(applyProfileOverrides(native, { mcp }), expected);
      assert.deepEqual(resolveProfileOverrides(native, { mcp }), { ok: true, settings: expected });
    }
  });
}
