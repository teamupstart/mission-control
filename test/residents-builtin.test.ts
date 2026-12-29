import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import type { ResidentProfileRevision } from "../src/shared/residents.ts";
import { tempDir } from "./temp-root.mjs";

// Built-in residents: installed at daemon start, replaced by a NEW revision when an upgrade
// changes them (so a pinned run keeps what it launched with), refused every edit and archive,
// reserved by name, left out of settings snapshots, never archived by a restore, and shadowed
// by an operator profile that already held the name.

const home = tempDir("mission-residents-builtin-");
process.env.HARNESS_HOME = join(home, "state");
process.env.CLAUDE_SETTINGS_PATH = join(home, "claude-settings.json");

const root = resolve(import.meta.dirname, "..");

const { closeDb, openDb } = await import("../src/server/db.ts");
const { Registry } = await import("../src/server/registry.ts");
const { WorkflowStore } = await import("../src/server/workflows/store.ts");
const { SettingsBackupService } = await import("../src/server/settings-backups/service.ts");
const { SettingsBackupStore } = await import("../src/server/settings-backups/store.ts");
const { ResidentManager } = await import("../src/server/residents/manager.ts");
const store = await import("../src/server/residents/store.ts");
const { BUILTIN_PERSONAS } = await import("../src/server/workflows/builtin-personas.ts");
const { BUILTIN_RESIDENTS, builtinResidentProfileId, builtinResidentsFrom } =
  await import("../src/server/residents/builtin-residents.ts");
const { BUILTIN_RESIDENT_SOURCES } = await import("../src/server/residents/builtin-residents.generated.ts");
const { RESIDENT_LIMITS, ResidentProfileRevisionSchema, isSystemResident, residentProfileChoiceName } = await import("../src/shared/residents.ts");
const { MODEL_CATALOG } = await import("../src/shared/model.ts");
const { standardTokenPrice } = await import("../src/shared/codex-pricing.ts");

const db = openDb();
const workflowStore = new WorkflowStore(db);
after(() => {
  closeDb();
  rmSync(home, { recursive: true, force: true });
});
beforeEach(() => {
  db.exec("DELETE FROM resident_runs; DELETE FROM resident_profile_overrides; DELETE FROM resident_profile_revisions; DELETE FROM resident_profiles;");
});

const SHEPHERD = builtinResidentProfileId("agent-shepherd");
const SIDEKICK = builtinResidentProfileId("sidekick");
const INSPECTOR = builtinResidentProfileId("bug-fix-inspector");
const COPILOT = builtinResidentProfileId("copilot");
const CLAUDE_BUILTINS = [SHEPHERD, INSPECTOR, SIDEKICK, COPILOT].sort();
const LEGACY_COPILOT_FALLBACK = {
  agent: "codex", model: "gpt-5.6-terra", effort: "medium",
  triggers: ["harness-unavailable", "provider-exhausted"], returnPolicy: "next-wake",
} satisfies NonNullable<ResidentProfileRevision["execution"]["fallback"]>;

function settings(name: string, instructions = "Do the thing.") {
  return ResidentProfileRevisionSchema.parse({ identity: { name }, instructions: { markdown: instructions } });
}

function shipped(markdown: string) {
  return builtinResidentsFrom(
    [{ slug: "agent-shepherd", instructionsMarkdown: markdown }],
    { "agent-shepherd": { execution: { agent: "claude", model: "claude-sonnet-5-5", effort: "xhigh" } } },
  );
}

function manager(registry = new Registry()) {
  return new ResidentManager({
    registry,
    createTask: () => { throw new Error("no launches here"); },
    persona: () => null,
  });
}

test("the committed module is exactly what regenerating residents/*.md produces", async () => {
  const { NON_RESIDENT_DOCUMENTS, builtinResidentSources, renderBuiltinResidentModule } =
    await import("../scripts/builtin-residents.ts");
  const dir = join(root, "residents");
  assert.equal(
    readFileSync(join(root, "src", "server", "residents", "builtin-residents.generated.ts"), "utf8"),
    renderBuiltinResidentModule(builtinResidentSources(dir)),
    "run `npm run residents` and commit the result",
  );
  const excluded = new Set<string>(NON_RESIDENT_DOCUMENTS);
  const documents = readdirSync(dir).filter((entry) => entry.endsWith(".md") && !excluded.has(entry));
  assert.equal(BUILTIN_RESIDENT_SOURCES.length, documents.length);
});

test("Agent Shepherd ships as a launchable built-in whose whole role is its document", () => {
  const shepherd = BUILTIN_RESIDENTS.find((builtin) => builtin.id === SHEPHERD);
  assert.ok(shepherd, "Agent Shepherd is in the catalog");
  assert.equal(shepherd.settings.identity.name, "Agent Shepherd");
  assert.match(shepherd.settings.identity.description, /^Keeps your agents moving along/);
  assert.equal(shepherd.settings.persona.personaId, "", "no Persona to go missing on another machine");
  assert.equal(
    shepherd.settings.instructions.markdown,
    readFileSync(join(root, "residents", "agent-shepherd.md"), "utf8"),
  );
  assert.equal(shepherd.settings.identity.name, "Agent Shepherd");
  assert.equal(shepherd.settings.identity.referenceName, "Shepherd");
  assert.equal(shepherd.settings.authority.controlOtherSessions, true);
  assert.equal(shepherd.settings.loop.spendCapUsd, 40);
  assert.equal(shepherd.settings.mcp.nativeSources, "all");
  assert.equal(settings("Custom resident").loop.spendCapUsd, 20, "ordinary profiles keep the general default");
  assert.equal(manager().settingsProblem(shepherd.settings), null, "the shipped settings are launchable");
});

test("Agent Shepherd prompt and configuration cover open pull request conflicts and unresolved comments", () => {
  const shepherd = BUILTIN_RESIDENTS.find((builtin) => builtin.id === SHEPHERD);
  assert.ok(shepherd, "Agent Shepherd is in the catalog");
  const prompt = shepherd.settings.instructions.markdown;
  assert.match(prompt, /## Open pull requests/);
  assert.match(prompt, /open pull requests.*merge conflicts and unresolved comments/s);
  assert.match(prompt, /control_session/);
  assert.match(prompt, /already working on the same conflict or comment/);
  assert.match(prompt, /RESIDENT_STATE_DIR/);
  assert.match(prompt, /no live session owns it:[\s\S]*request_input/);
  // Configuration check: Agent Shepherd is an ordinary looping resident (not a restricted system
  // resident) with all native MCP sources and session control, so it can inspect PRs with `gh` or
  // native GitHub tools and prompt responsible sessions.
  assert.equal(isSystemResident({ profileId: shepherd.id, settings: shepherd.settings }), false);
  assert.equal(shepherd.settings.loop.enabled, true);
  assert.equal(shepherd.settings.mcp.nativeSources, "all");
  assert.equal(shepherd.settings.authority.controlOtherSessions, true);
});

test("Bug Fix Inspector ships with a fixed 45-minute cadence and rolling $20 guardrail", () => {
  store.reconcileBuiltinResidentProfiles(BUILTIN_RESIDENTS, 1);
  const inspector = store.getResidentProfile(builtinResidentProfileId("bug-fix-inspector"))!;
  assert.equal(inspector.builtin, true);
  assert.equal(inspector.name, "Bug Fix Inspector");
  assert.equal(inspector.settings.identity.referenceName, "Bugfix");
  const { execution: { fallback: _fallback, ...execution }, loop, authority } = inspector.settings;
  assert.deepEqual(execution, { agent: "claude", model: "sonnet", effort: "xhigh" });
  assert.deepEqual([loop.delaySeconds, loop.minDelaySeconds, loop.maxDelaySeconds], [2700, 2700, 2700]);
  assert.equal(loop.spendCapUsd, 20);
  assert.match(inspector.settings.identity.description, /Launching this resident asks it to prepare GitHub issue drafts.*first and scheduled passes/);
  assert.match(inspector.settings.instructions.markdown, /standing request to prepare drafts for this run/);
  assert.match(inspector.settings.instructions.markdown, /On the first pass and every scheduled pass, call `report_product_issue` for each new confirmed defect/);
  assert.match(inspector.settings.instructions.markdown, /Only the operator selecting \*\*Submit public issue\*\* for that draft authorizes publication/);
  assert.match(inspector.settings.instructions.markdown, /last successfully inspected time/);
  assert.match(inspector.settings.instructions.markdown, /retry the oldest uncovered interval first/);
  assert.match(inspector.settings.instructions.markdown, /Follow `history.next` as the next call’s `history` until the pages cover the missed interval/);
  assert.match(inspector.settings.instructions.markdown, /record the source, time range and reason as unavailable/);
  assert.match(inspector.settings.instructions.markdown, /stop retrying it, and continue/);
  assert.match(inspector.settings.instructions.markdown, /`expectedTarget` set to the exact owner\/repository you searched/);
  assert.equal(authority.inspectOtherSessions, true);
  assert.equal(authority.controlOtherSessions, false);
  assert.equal(manager().settingsProblem(inspector.settings), null);
});

test("a fresh install gives each Claude-backed built-in a priced Codex fallback", () => {
  store.reconcileBuiltinResidentProfiles(BUILTIN_RESIDENTS, 1);
  const installed = BUILTIN_RESIDENTS.map(({ id }) => store.getResidentProfile(id)!);
  const claude = installed.filter(({ settings }) => settings.execution.agent === "claude");
  assert.deepEqual(claude.map(({ id }) => id).sort(), CLAUDE_BUILTINS);
  const model = "gpt-6.1-terra";
  assert.ok(MODEL_CATALOG.codex.some(({ id }) => id === model), model);
  assert.ok(standardTokenPrice(model), model);
  for (const { id, revision, settings: { execution } } of claude) {
    assert.equal(revision, 1);
    assert.deepEqual(execution.fallback, {
      agent: "codex", model, effort: "xhigh",
      triggers: id === COPILOT ? ["harness-unavailable", "provider-exhausted"] : ["provider-exhausted"],
      returnPolicy: "next-wake",
    }, id);
  }
});

test("Copilot's daily wake defaults to unrestricted hours and retains its cadence", () => {
  store.reconcileBuiltinResidentProfiles(BUILTIN_RESIDENTS, 1);
  const { loop, schedule } = store.getResidentProfile(COPILOT)!.settings;
  assert.equal(schedule.enabled, false);
  assert.equal(loop.enabled, true);
  assert.deepEqual([loop.delaySeconds, loop.minDelaySeconds, loop.maxDelaySeconds], [86_400, 86_400, 172_800]);
});

test("the Copilot schedule upgrade follows defaults while preserving stored overrides and pinned revisions", () => {
  const current = BUILTIN_RESIDENTS.find((entry) => entry.id === COPILOT)!;
  const prior = { ...current, settings: { ...current.settings, schedule: { ...current.settings.schedule, enabled: true } } };
  store.reconcileBuiltinResidentProfiles([prior], 1);
  store.reconcileBuiltinResidentProfiles([current], 2);
  assert.equal(store.getResidentProfile(COPILOT)!.settings.schedule.enabled, false);
  assert.equal(store.residentProfileRevision(COPILOT, 1)!.schedule.enabled, true);

  const overrides = { schedule: { enabled: true, start: "08:00" }, loop: { enabled: false }, dailyWake: { time: "08:30" } };
  const written = store.writeResidentProfileOverrides({ id: COPILOT, expectedRevision: 2, defaults: prior.settings, overrides, at: 3 });
  assert.equal(written.status, "ok");
  store.reconcileBuiltinResidentProfiles([current], 4);
  const effective = store.getResidentProfile(COPILOT)!.settings;
  assert.equal(effective.schedule.enabled, true);
  assert.equal(effective.schedule.start, "08:00");
  assert.equal(effective.loop.enabled, false);
  assert.deepEqual(store.readResidentProfileOverrides(COPILOT)!.overrides, overrides);
  assert.deepEqual([effective.loop.delaySeconds, effective.loop.minDelaySeconds, effective.loop.maxDelaySeconds], [86_400, 86_400, 172_800]);
});

test("the fallback upgrade appends built-in revisions and preserves pinned and operator profiles", () => {
  const beforeUpgrade = BUILTIN_RESIDENTS.map((entry) => {
    const { fallback: _fallback, ...execution } = entry.settings.execution;
    if (entry.id === COPILOT) {
      return { ...entry, settings: { ...entry.settings, execution: { ...execution, fallback: LEGACY_COPILOT_FALLBACK } } };
    }
    return { ...entry, settings: { ...entry.settings, execution } };
  });
  store.reconcileBuiltinResidentProfiles(beforeUpgrade, 1);
  const sidekick = store.getResidentProfile(SIDEKICK)!;
  const copySettings = { ...sidekick.settings, identity: { ...sidekick.settings.identity, name: "Sidekick copy" } };
  store.createResidentProfile({ id: "sidekick-copy", settings: copySettings, at: 2 });
  const copy = store.getResidentProfile("sidekick-copy");
  assert.ok(copy);

  const upgraded = store.reconcileBuiltinResidentProfiles(BUILTIN_RESIDENTS, 3);
  assert.deepEqual(upgraded.map(({ id }) => id).sort(), CLAUDE_BUILTINS);
  for (const { id, revision, settings } of upgraded) {
    assert.equal(revision, 2);
    assert.deepEqual(settings.execution.fallback, {
      agent: "codex", model: "gpt-6.1-terra", effort: "xhigh",
      triggers: id === COPILOT ? ["harness-unavailable", "provider-exhausted"] : ["provider-exhausted"],
      returnPolicy: "next-wake",
    }, id);
    assert.deepEqual(store.residentProfileRevision(id, 1), beforeUpgrade.find((entry) => entry.id === id)?.settings);
  }
  assert.deepEqual(store.getResidentProfile("sidekick-copy"), copy);
  assert.equal(store.getResidentProfile(SIDEKICK)?.settings.mcp.nativeSources, "all");
  assert.deepEqual(store.reconcileBuiltinResidentProfiles(BUILTIN_RESIDENTS, 4), []);
});

test("the native MCP upgrade advances only the three shipped profiles and keeps old revisions and duplicates", () => {
  const prior = BUILTIN_RESIDENTS.map(({ id, settings }) => ({
    id, settings: { ...settings, mcp: { ...settings.mcp, nativeSources: "pinned" as const } },
  }));
  store.reconcileBuiltinResidentProfiles(prior, 1);
  for (const id of [SHEPHERD, SIDEKICK]) {
    const { settings } = store.getResidentProfile(id)!;
    store.createResidentProfile({ id: `${id.slice(8)}-copy`, settings: {
      ...settings, identity: { ...settings.identity, name: `${settings.identity.name} copy` },
    }, at: 2 });
  }
  const upgraded = store.reconcileBuiltinResidentProfiles(BUILTIN_RESIDENTS, 3);
  assert.deepEqual(upgraded.map(profile => profile.id).sort(), [COPILOT, SHEPHERD, SIDEKICK].sort());
  for (const profile of upgraded) {
    const old = store.residentProfileRevision(profile.id, 1)!;
    assert.equal(old.mcp.nativeSources, "pinned");
    assert.deepEqual(profile.settings, { ...old, mcp: { ...old.mcp, nativeSources: "all" } });
  }
  for (const id of ["agent-shepherd-copy", "sidekick-copy", INSPECTOR]) {
    assert.equal(store.getResidentProfile(id)!.settings.mcp.nativeSources, "pinned");
  }
  assert.deepEqual(store.reconcileBuiltinResidentProfiles(BUILTIN_RESIDENTS, 4), []);
});

for (const mcp of [
  { nativeSources: "pinned" as const },
  { inheritDefaults: true },
  { selected: [{ source: "global" as const, agent: "claude" as const, name: "notes" }] },
  { nativeSources: "all" as const, disableClaudeAiConnectors: true },
  undefined,
]) test(`Copilot upgrades preserve MCP and daily wake overrides: ${JSON.stringify(mcp)}`, () => {
  const current = BUILTIN_RESIDENTS.find(entry => entry.id === COPILOT)!;
  const defaults = { ...current.settings, mcp: { ...current.settings.mcp, nativeSources: "pinned" as const } };
  store.reconcileBuiltinResidentProfiles([{ id: COPILOT, settings: defaults }], 1);
  const overrides = { ...(mcp ? { mcp } : {}), loop: { enabled: false }, dailyWake: { time: "08:30" } };
  assert.equal(store.writeResidentProfileOverrides({ id: COPILOT, expectedRevision: 1, defaults, overrides, at: 2 }).status, "ok");
  store.reconcileBuiltinResidentProfiles([current], 3);
  const effective = store.getResidentProfile(COPILOT)!.settings;
  assert.deepEqual(effective.mcp, { ...defaults.mcp, ...mcp, nativeSources: mcp ? mcp.nativeSources ?? "pinned" : "all" });
  assert.equal(effective.loop.enabled, false);
  assert.deepEqual(store.readResidentProfileOverrides(COPILOT)!.overrides, overrides);
  assert.deepEqual(store.reconcileBuiltinResidentProfiles([current], 4), []);
});

for (const mode of ["pinned", "all"] as const) test(`Copilot retains a saved ${mode === "all" ? "native" : "pinned"} selection without a source mode across upgrade and a wake-only edit`, () => {
  const current = BUILTIN_RESIDENTS.find(entry => entry.id === COPILOT)!;
  const defaults = { ...current.settings, mcp: { ...current.settings.mcp, nativeSources: mode } };
  store.reconcileBuiltinResidentProfiles([{ id: COPILOT, settings: defaults }], 1);
  const selected = [{ source: "custom" as const, id: "00000000-0000-4000-8000-000000000001" }];
  const overrides = { mcp: { selected } };
  const write = store.writeResidentProfileOverrides({ id: COPILOT, expectedRevision: 1, defaults, overrides, at: 2 });
  assert.ok(write.status === "ok");
  assert.deepEqual(write.profile.settings.mcp, { ...defaults.mcp, selected });
  assert.deepEqual(store.reconcileBuiltinResidentProfiles([current], 3), []);
  const wakeEdit = { ...overrides, dailyWake: { time: "08:30" } };
  const edited = store.writeResidentProfileOverrides({
    id: COPILOT, expectedRevision: write.profile.revision, defaults: current.settings,
    overrides: wakeEdit, at: 4,
  });
  assert.ok(edited.status === "ok");
  assert.deepEqual(store.getResidentProfile(COPILOT)!.settings.mcp, { ...defaults.mcp, selected });
  assert.deepEqual(store.readResidentProfileOverrides(COPILOT)!.overrides, wakeEdit);
  assert.deepEqual(store.reconcileBuiltinResidentProfiles([current], 5), []);

  const delaySeconds = 172_800;
  const scheduleEdit = store.writeResidentProfileOverrides({
    id: COPILOT, expectedRevision: edited.profile.revision, defaults: current.settings,
    loopSchedule: { schedule: edited.profile.settings.schedule, loop: { delaySeconds } }, at: 6,
  });
  assert.ok(scheduleEdit.status === "ok");
  assert.deepEqual(scheduleEdit.profile.settings.mcp, { ...defaults.mcp, selected });
  assert.deepEqual(store.readResidentProfileOverrides(COPILOT)!.overrides, { ...wakeEdit, loop: { delaySeconds } });
  assert.deepEqual(store.reconcileBuiltinResidentProfiles([current], 7), []);
});

test("the Inspector reference-name upgrade preserves the prior pinned revision", () => {
  const id = builtinResidentProfileId("bug-fix-inspector");
  const current = BUILTIN_RESIDENTS.find((entry) => entry.id === id)!;
  const prior = {
    ...current,
    settings: {
      ...current.settings,
      identity: { ...current.settings.identity, referenceName: undefined },
    },
  };
  store.reconcileBuiltinResidentProfiles([prior], 1);
  const customSettings = {
    ...prior.settings,
    identity: { ...prior.settings.identity, referenceName: "Triage" },
  };
  assert.equal(
    store.updateResidentProfile({ id, expectedRevision: 1, settings: customSettings, at: 2 }).status,
    "builtin",
  );
  store.createResidentProfile({
    id: "inspector-copy",
    settings: { ...customSettings, identity: { ...customSettings.identity, name: "Bug Fix Inspector copy" } },
    at: 2,
  });
  store.reconcileBuiltinResidentProfiles([current], 3);

  const upgraded = store.getResidentProfile(id)!;
  assert.equal(upgraded.revision, 2);
  assert.equal(upgraded.settings.identity.referenceName, "Bugfix");
  assert.equal(store.residentProfileRevision(id, 1)?.identity.referenceName, undefined);
  const copy = store.getResidentProfile("inspector-copy")!;
  assert.equal(copy.settings.identity.referenceName, "Triage");
  assert.equal(copy.revision, 1);
});

test("a document without settings, or settings without a document, fails at load", () => {
  assert.throws(() => builtinResidentsFrom([{ slug: "orphan", instructionsMarkdown: "# Orphan\n" }], {}), /has no settings/);
  assert.throws(() => builtinResidentsFrom([], { ghost: {} }), /has no residents\/ghost\.md/);
});

test("reconcile installs once, then appends a revision only when the shipped settings change", () => {
  const [v1] = shipped("# Agent Shepherd\n\nFirst.\n");
  const installed = store.reconcileBuiltinResidentProfiles([v1!], 10);
  assert.equal(installed.length, 1);
  const first = store.getResidentProfile(SHEPHERD)!;
  assert.equal(first.revision, 1);
  assert.equal(first.builtin, true);
  assert.equal(first.name, "Agent Shepherd");

  assert.deepEqual(store.reconcileBuiltinResidentProfiles([v1!], 20), [], "an unchanged restart writes nothing");
  assert.equal(store.getResidentProfile(SHEPHERD)!.updatedAt, 10);

  const [v2] = shipped("# Agent Shepherd\n\nSecond.\n");
  store.reconcileBuiltinResidentProfiles([v2!], 30);
  const upgraded = store.getResidentProfile(SHEPHERD)!;
  assert.equal(upgraded.revision, 2, "an upgrade is a new revision, never an edit in place");
  assert.equal(upgraded.settings.instructions.markdown, "# Agent Shepherd\n\nSecond.\n");
  assert.equal(
    store.residentProfileRevision(SHEPHERD, 1)?.instructions.markdown,
    "# Agent Shepherd\n\nFirst.\n",
    "the revision a running resident pinned is still readable",
  );
});

test("reconcile refuses an id outside the built-in namespace", () => {
  assert.throws(
    () => store.reconcileBuiltinResidentProfiles([{ id: "operator-id", settings: settings("Sneaky") }], 1),
    /must start with builtin:/,
  );
});

test("the Shepherd spend-cap upgrade preserves the prior pinned revision", () => {
  const current = BUILTIN_RESIDENTS.find((builtin) => builtin.id === SHEPHERD)!;
  const prior = { ...current, settings: { ...current.settings, loop: { ...current.settings.loop, spendCapUsd: 20 } } };
  store.reconcileBuiltinResidentProfiles([prior], 1);
  store.reconcileBuiltinResidentProfiles(BUILTIN_RESIDENTS, 2);

  const upgraded = store.getResidentProfile(SHEPHERD)!;
  assert.equal(upgraded.revision, 2);
  assert.equal(upgraded.settings.loop.spendCapUsd, 40);
  assert.equal(store.residentProfileRevision(SHEPHERD, 1)?.loop.spendCapUsd, 20);
  assert.deepEqual(store.reconcileBuiltinResidentProfiles(BUILTIN_RESIDENTS, 3), []);
});

test("a built-in cannot be edited or archived, through the store or the manager", () => {
  store.reconcileBuiltinResidentProfiles(BUILTIN_RESIDENTS, 1);
  const edit = store.updateResidentProfile({ id: SHEPHERD, expectedRevision: 1, settings: settings("Agent Shepherd", "mine"), at: 2 });
  assert.equal(edit.status, "builtin");
  assert.equal(store.archiveResidentProfile({ id: SHEPHERD, expectedRevision: 1, at: 2 }).status, "builtin");

  const residents = manager();
  const refusedEdit = residents.updateProfile(SHEPHERD, 1, settings("Agent Shepherd", "mine"));
  assert.equal(refusedEdit.ok, false);
  if (!refusedEdit.ok) {
    assert.equal(refusedEdit.status, 409);
    assert.match(refusedEdit.error, /ships with Mission Control and cannot be edited; duplicate it/);
  }
  const refusedArchive = residents.archiveProfile(SHEPHERD, 1);
  assert.equal(refusedArchive.ok, false);
  if (!refusedArchive.ok) assert.match(refusedArchive.error, /cannot be archived/);

  const after = store.getResidentProfile(SHEPHERD)!;
  assert.equal(after.revision, 1);
  assert.equal(after.archivedAt, null);
});

test("Duplicate's copy is an ordinary profile, and the built-in name stays reserved", () => {
  store.reconcileBuiltinResidentProfiles(BUILTIN_RESIDENTS, 1);
  const shepherd = store.getResidentProfile(SHEPHERD)!;
  const residents = manager();

  const copy = residents.createProfile({
    ...shepherd.settings,
    identity: { ...shepherd.settings.identity, name: "Agent Shepherd copy" },
  });
  assert.equal(copy.ok, true);
  if (!copy.ok) return;
  assert.equal(copy.profile.builtin, undefined);
  assert.equal(copy.profile.settings.instructions.markdown, shepherd.settings.instructions.markdown);
  const edited = residents.updateProfile(copy.profile.id, 1, { ...copy.profile.settings, instructions: { markdown: "Mine now." } });
  assert.equal(edited.ok, true, "the copy is editable");

  const taken = residents.createProfile(settings("agent  SHEPHERD"));
  assert.equal(taken.ok, false);
  if (!taken.ok) assert.match(taken.error, /built-in resident's name/);
  const renamed = residents.updateProfile(copy.profile.id, 2, settings("Agent Shepherd"));
  assert.equal(renamed.ok, false, "renaming into a built-in's name is refused");
});

test("an operator profile that held the name before it shipped keeps it and its data, and both stay listed", () => {
  store.createResidentProfile({ id: "mine", settings: settings("Agent Shepherd", "my brief"), at: 1 });
  store.reconcileBuiltinResidentProfiles(BUILTIN_RESIDENTS, 2);

  const live = store.listLiveResidentProfiles();
  // Copilot is on by default, so an untouched install lists its built-in profile too.
  assert.deepEqual(live.map((profile) => profile.id).sort(), [SHEPHERD, COPILOT, SIDEKICK, "mine"]);
  const saved = store.updateResidentProfile({ id: "mine", expectedRevision: 1, settings: settings("Agent Shepherd", "edited"), at: 3 });
  assert.equal(saved.status, "ok", "keeping its own name is not a rename into the built-in's");

  const after = store.listLiveResidentProfiles();
  const mine = after.find((profile) => profile.id === "mine")!;
  const shepherd = after.find((profile) => profile.id === SHEPHERD)!;
  assert.equal(mine.settings.instructions.markdown, "edited", "the operator's profile and its data are untouched");
  assert.equal(mine.builtin, undefined, "and it stays the operator's, editable");
  assert.equal(shepherd.builtin, true, "the built-in is installed beside it, never hidden behind it");
  // Two choices that read the same are told apart wherever they are offered.
  assert.equal(residentProfileChoiceName(mine), "Agent Shepherd");
  assert.equal(residentProfileChoiceName(shepherd), "Agent Shepherd (built-in)");
});

test("settings snapshots leave built-ins out, and a restore never archives one", async () => {
  store.reconcileBuiltinResidentProfiles(BUILTIN_RESIDENTS, 1);
  store.createResidentProfile({ id: "a", settings: settings("Triage Bot"), at: 1 });
  const backups = join(home, "backups");
  const service = () => new SettingsBackupService(
    workflowStore,
    new SettingsBackupStore(backups),
    () => new Date("2026-11-03T18:00:00.000Z"),
    "residents-builtin-test",
    { registry: new Registry(), preflightSkills: () => [], preflightCost: () => {}, reconcileSkills: () => {}, reconcileCost: () => {} },
  );
  const captured = await service().ensureDailySnapshot("2026-11-03");
  assert.equal(captured.status, "ready");
  if (captured.status !== "ready") return;
  const rows = captured.snapshot.domains.find((domain) => domain.domain === "resident-profiles")?.payload as Array<{ id: string }>;
  assert.deepEqual(rows.map((row) => row.id), ["a"]);

  const restored = await service().restore(captured.snapshot.id, captured.snapshot.digest);
  assert.equal(restored.status, "restored", JSON.stringify(restored));
  const shepherd = store.getResidentProfile(SHEPHERD)!;
  assert.equal(shepherd.archivedAt, null, "a snapshot that omits a built-in does not archive it");
  assert.equal(shepherd.revision, 1);
});

test("the restore write boundary refuses a snapshot row that claims a built-in id", () => {
  store.reconcileBuiltinResidentProfiles(BUILTIN_RESIDENTS, 1);
  assert.throws(
    () => store.restoreResidentProfilesInTransaction([
      { id: SHEPHERD, name: "Agent Shepherd", archivedAt: null, createdAt: 1, settings: settings("Agent Shepherd", "hijack") },
    ], 2),
    /belongs to a built-in/,
  );
  assert.equal(store.getResidentProfile(SHEPHERD)!.revision, 1, "rolled back");
});

test("built-ins do not count toward the live operator profile bound", () => {
  store.reconcileBuiltinResidentProfiles(BUILTIN_RESIDENTS, 1);
  for (let i = 0; i < RESIDENT_LIMITS.liveProfiles; i += 1) {
    store.createResidentProfile({ id: `p${i}`, settings: settings(`Profile ${i}`), at: 1 });
  }
  assert.throws(
    () => store.createResidentProfile({ id: "one-more", settings: settings("One more"), at: 1 }),
    store.ResidentProfileLimitError,
  );
  const live = store.listLiveResidentProfiles();
  // Agent Shepherd, Sidekick and Copilot, which is on by default.
  assert.equal(live.length, RESIDENT_LIMITS.liveProfiles + 3, "a full operator catalog still lists the default built-ins");
  assert.ok(live.some((profile) => profile.id === SHEPHERD));
  assert.ok(live.some((profile) => profile.id === SIDEKICK));
  assert.ok(live.some((profile) => profile.id === COPILOT));
});

test("an upgrade that adds the loop switch leaves the looping built-ins on their revision, and moves Sidekick to a new on-call one", () => {
  // Every revision stored before the switch existed lacks `loop.enabled`. Install the shipped
  // built-ins, then strip the field from each stored revision, as an earlier build wrote them.
  store.reconcileBuiltinResidentProfiles(BUILTIN_RESIDENTS, 1);
  db.prepare("UPDATE resident_profile_revisions SET settings_json = json_remove(settings_json, '$.loop.enabled')").run();
  for (const builtin of BUILTIN_RESIDENTS) {
    const raw = db.prepare("SELECT settings_json FROM resident_profile_revisions WHERE profile_id = ? AND revision = 1")
      .get(builtin.id) as { settings_json: string };
    assert.equal(JSON.parse(raw.settings_json).loop.enabled, undefined, `${builtin.id} is stored without the switch`);
  }

  const written = store.reconcileBuiltinResidentProfiles(BUILTIN_RESIDENTS, 2);

  for (const slug of ["agent-shepherd", "bug-fix-inspector"]) {
    const id = builtinResidentProfileId(slug);
    const profile = store.getResidentProfile(id)!;
    assert.equal(profile.revision, 1, `${slug}: a missing switch reads as on, which is what ships, so no new revision`);
    assert.equal(profile.settings.loop.enabled, true);
    assert.ok(!written.some((entry) => entry.id === id), `${slug} is not rewritten`);
  }
  const sidekickId = builtinResidentProfileId("sidekick");
  const sidekick = store.getResidentProfile(sidekickId)!;
  assert.equal(sidekick.revision, 2, "Sidekick ships on call, so its upgrade is a new revision");
  assert.equal(sidekick.settings.loop.enabled, false);
  assert.equal(store.residentProfileRevision(sidekickId, 1)?.loop.enabled, true, "a run pinned to revision 1 keeps looping");
  assert.ok(written.some((entry) => entry.id === sidekickId));

  // A second start with nothing changed writes nothing.
  assert.deepEqual(store.reconcileBuiltinResidentProfiles(BUILTIN_RESIDENTS, 3), []);
});

test("fresh installs ship every Claude built-in on the sonnet family alias with its effort and Codex fallback intact", () => {
  store.reconcileBuiltinResidentProfiles(BUILTIN_RESIDENTS, 1);
  const residents = new ResidentManager({
    registry: new Registry(),
    createTask: () => { throw new Error("no launches here"); },
    persona: (id) => BUILTIN_PERSONAS.find((p) => p.id === id) ?? null,
  });
  for (const id of CLAUDE_BUILTINS) {
    const profile = store.getResidentProfile(id)!;
    assert.equal(profile.settings.execution.agent, "claude", id);
    assert.equal(profile.settings.execution.model, "sonnet", id);
    assert.equal(profile.settings.execution.effort, id === COPILOT ? "medium" : "xhigh", id);
    assert.equal(profile.settings.execution.fallback?.agent, "codex", id);
    assert.equal(profile.settings.execution.fallback?.model, "gpt-6.1-terra", id);
    assert.equal(profile.settings.execution.fallback?.effort, "xhigh", id);
    assert.equal(residents.settingsProblem(profile.settings), null, id);
  }
});

test("upgrading an existing install moves built-ins from claude-sonnet-5-5 to sonnet while preserving pinned operator choices", () => {
  // Simulate an existing install where all built-ins were saved with pinned claude-sonnet-5-5.
  const legacyBuiltins = BUILTIN_RESIDENTS.map((entry) => ({
    ...entry,
    settings: {
      ...entry.settings,
      execution: { ...entry.settings.execution, model: "claude-sonnet-5-5" },
    },
  }));
  store.reconcileBuiltinResidentProfiles(legacyBuiltins, 1);
  // Operator duplicate and ordinary profile with pinned versions must stay pinned.
  const legacySidekick = store.getResidentProfile(SIDEKICK)!;
  store.createResidentProfile({
    id: "sidekick-copy",
    settings: { ...legacySidekick.settings, identity: { ...legacySidekick.settings.identity, name: "Sidekick copy" } },
    at: 2,
  });
  store.createResidentProfile({
    id: "pinned-opus",
    settings: ResidentProfileRevisionSchema.parse({
      identity: { name: "Pinned Opus" },
      instructions: { markdown: "Stay on Opus 5.5." },
      execution: { agent: "claude", model: "claude-opus-5-5", effort: "high" },
    }),
    at: 2,
  });
  // Copilot with an unrelated override (spend cap) still follows the upgraded model default.
  const legacyCopilot = legacyBuiltins.find((entry) => entry.id === COPILOT)!;
  assert.equal(
    store.writeResidentProfileOverrides({
      id: COPILOT,
      expectedRevision: 1,
      defaults: legacyCopilot.settings,
      overrides: { loop: { spendCapUsd: 5 } },
      at: 3,
    }).status,
    "ok",
  );

  const upgraded = store.reconcileBuiltinResidentProfiles(BUILTIN_RESIDENTS, 4);
  assert.deepEqual(upgraded.map((profile) => profile.id).sort(), CLAUDE_BUILTINS);
  for (const id of CLAUDE_BUILTINS) {
    const profile = store.getResidentProfile(id)!;
    assert.equal(profile.settings.execution.model, "sonnet", `${id} follows latest Sonnet after upgrade`);
    assert.equal(store.residentProfileRevision(id, 1)?.execution.model, "claude-sonnet-5-5", `${id} keeps pinned revision 1`);
  }
  assert.equal(store.getResidentProfile(COPILOT)!.settings.loop.spendCapUsd, 5, "unrelated Copilot override survives");
  assert.equal(store.getResidentProfile("sidekick-copy")!.settings.execution.model, "claude-sonnet-5-5", "duplicate stays pinned");
  assert.equal(store.getResidentProfile("pinned-opus")!.settings.execution.model, "claude-opus-5-5", "operator profile stays pinned");
  assert.deepEqual(store.reconcileBuiltinResidentProfiles(BUILTIN_RESIDENTS, 5), [], "upgrade is idempotent");

  // If the operator explicitly pinned Copilot's model to an exact version, subsequent reconciles keep it pinned.
  const currentCopilot = store.getResidentProfile(COPILOT)!;
  const shippedCopilot = BUILTIN_RESIDENTS.find((entry) => entry.id === COPILOT)!;
  assert.equal(
    store.writeResidentProfileOverrides({
      id: COPILOT,
      expectedRevision: currentCopilot.revision,
      defaults: shippedCopilot.settings,
      overrides: { execution: { agent: "claude", model: "claude-opus-5-5" } },
      at: 6,
    }).status,
    "ok",
  );
  assert.equal(store.getResidentProfile(COPILOT)!.settings.execution.model, "claude-opus-5-5");
  assert.deepEqual(store.reconcileBuiltinResidentProfiles(BUILTIN_RESIDENTS, 7), []);
  assert.equal(store.getResidentProfile(COPILOT)!.settings.execution.model, "claude-opus-5-5", "explicit Copilot pin survives reconcile");
});
