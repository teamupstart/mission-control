import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { tempDir } from "./temp-root.mjs";

// Sidekick: the built-in project manager on call. Installed at daemon start beside Agent Shepherd
// and Bug Fix Inspector, read-only with Duplicate to edit, reserved by name, answering to the
// reference name "Sidekick", and offered out of the box with no flag, like Agent Shepherd.

const home = tempDir("mission-residents-sidekick-");
process.env.HARNESS_HOME = join(home, "state");
process.env.CLAUDE_SETTINGS_PATH = join(home, "claude-settings.json");

const root = resolve(import.meta.dirname, "..");

const { openDb } = await import("../src/server/db.ts");
const { Registry } = await import("../src/server/registry.ts");
const { ResidentManager } = await import("../src/server/residents/manager.ts");
const store = await import("../src/server/residents/store.ts");
const { BUILTIN_RESIDENTS, builtinResidentProfileId, builtinResidentsFrom } = await import("../src/server/residents/builtin-residents.ts");
const { ResidentProfileRevisionSchema, residentProfileChoiceName } = await import("../src/shared/residents.ts");
const { FEATURE_FLAGS } = await import("../src/shared/feature-flag-registry.ts");
const { computeVoiceRoster } = await import("../src/server/voice/names.ts");
const { routeUtterance, VoiceUtteranceSchema } = await import("../src/shared/voice-routing.ts");
const { validateSpokenName } = await import("../src/shared/voice-names.ts");

const db = openDb();
after(() => rmSync(home, { recursive: true, force: true }));
beforeEach(() => {
  db.exec("DELETE FROM resident_runs; DELETE FROM resident_profile_revisions; DELETE FROM resident_profiles;");
});

const SIDEKICK = builtinResidentProfileId("sidekick");
const DOCUMENT = readFileSync(join(root, "residents", "sidekick.md"), "utf8");

/** The operator-supplied seed: the whole document, and so the whole of the profile instructions. */
const SEED = [
  "You are the project manager on call. Your responsibility is to be aware of what work is currently in process and what's in the backlog, and also to help the operator, the human, plan and schedule new work for Mission Control. You should be apprised of the status of everything so you can answer questions. You have permission to control other sessions, and you may schedule work autonomously if it is necessary to achieve a desired outcome specified by the operator. Whenever you interact with the operator, prefer using the request input MCP, so your responses and reports show up in their inbox. If you need to gather information, be aware of your context and feel free to spawn sub-agents or run your own scouts directly through Mission Control to gather or share the information you need. If you run your own scout, please don't forget to complete the session when it's done. You should run a scout if you intend to share the report with the operator; otherwise you may also run sub-agents if you're just trying to get information for yourself. Also look at the MCP servers that you have available to yourself and use them whenever they may be relevant to get more information or coordinate tasks across systems or groups of humans or other agents. Proactively communicate updates with the operator through Mission Control, and with other stakeholders through the MCP servers that the operator has authorized you to communicate through.",
  "If the operator has not authorized you to communicate directly on their behalf before, be sure to use request input first to get authorization. Follow up as well if you do not have ongoing authorization saved in your notes, asking whether you can have ongoing authorization to proactively contribute updates and communicate with others on the operator's behalf.",
].join("\n\n");

function settings(name: string, instructions = "Do the thing.") {
  return ResidentProfileRevisionSchema.parse({ identity: { name }, instructions: { markdown: instructions } });
}

function manager() {
  return new ResidentManager({
    registry: new Registry(),
    createTask: () => { throw new Error("no launches here"); },
    persona: () => null,
  });
}

test("Sidekick ships as a launchable built-in whose instructions are its seed, verbatim", () => {
  assert.equal(SIDEKICK, "builtin:sidekick");
  const sidekick = BUILTIN_RESIDENTS.find((builtin) => builtin.id === SIDEKICK);
  assert.ok(sidekick, "Sidekick is in the catalog");
  const { identity, persona, instructions, execution, authority, loop, mcp } = sidekick.settings;
  assert.equal(identity.name, "Sidekick");
  assert.equal(identity.referenceName, "Sidekick");
  assert.match(identity.description, /^The project manager on call\./);
  assert.equal(persona.personaId, "", "no Persona: the document is the whole role");
  assert.equal(instructions.markdown, DOCUMENT);
  assert.equal(instructions.markdown, SEED, "the instructions are the seed, verbatim, and nothing else");
  assert.deepEqual(execution, { agent: "claude", model: "claude-sonnet-5-5", effort: "xhigh" });
  assert.equal(authority.controlOtherSessions, true, "the same desktop-Launch grant as Agent Shepherd");
  assert.notEqual(authority.inspectOtherSessions, true, "control, not the inspector's read-only grant");
  assert.equal(loop.spendCapUsd, 40, "a rolling 24-hour cap, as Agent Shepherd");
  assert.equal(mcp.nativeSources, "all", "all native sources: the harness loads its own servers and connectors");
  assert.equal(manager().settingsProblem(sidekick.settings), null, "the shipped settings are launchable");
});

test("a built-in states its name and description in settings only as a pair", () => {
  const source = [{ slug: "solo", instructionsMarkdown: "Exact operator text." }];
  const built = builtinResidentsFrom(source, { solo: { identity: { name: "Solo", description: "Stated here." } } });
  assert.equal(built[0]!.settings.identity.name, "Solo");
  assert.equal(built[0]!.settings.identity.description, "Stated here.");
  assert.equal(built[0]!.settings.instructions.markdown, "Exact operator text.");
  assert.throws(() => builtinResidentsFrom(source, { solo: { identity: { name: "Solo" } } }), /only one of identity\.name and identity\.description/);
  assert.throws(() => builtinResidentsFrom(source, { solo: { identity: { description: "Stated here." } } }), /only one of identity\.name and identity\.description/);
});

test("Sidekick's instructions, name and description name no person: the human is only ever the operator", () => {
  const { identity } = BUILTIN_RESIDENTS.find((builtin) => builtin.id === SIDEKICK)!.settings;
  const text = [identity.name, identity.description, identity.referenceName ?? "", DOCUMENT].join("\n\n");
  assert.doesNotMatch(text, /[\w.+-]+@[\w-]+\.[\w.]+/, "no email address");
  assert.doesNotMatch(text, /(^|\s)@[\w-]+/, "no handle");
  assert.doesNotMatch(text, /https?:\/\//, "no link to a person's page");
  // Every capitalized word is one of these. A person's name added later fails here.
  const allowed = new Set(["Also", "Control", "Follow", "If", "Knows", "MCP", "Mission", "Proactively", "Sidekick", "The", "Whenever", "You", "Your"]);
  const capitalized = new Set(text.match(/\b[A-Z][A-Za-z']*\b/g) ?? []);
  assert.deepEqual([...capitalized].filter((word) => !allowed.has(word)), []);
  assert.match(DOCUMENT, /the operator/);
  assert.match(identity.description, /the operator/);
  // Outside communication stays opt-in: the instructions ask the operator first.
  assert.match(DOCUMENT, /use request input first to get authorization/);
});

test("daemon start installs Sidekick, and a changed build writes the next revision while the pinned one stays", () => {
  assert.ok(store.reconcileBuiltinResidentProfiles(BUILTIN_RESIDENTS, 1).length >= 3);
  const installed = store.getResidentProfile(SIDEKICK)!;
  assert.equal(installed.builtin, true);
  assert.equal(installed.revision, 1);
  assert.equal(installed.name, "Sidekick");
  assert.deepEqual(store.reconcileBuiltinResidentProfiles(BUILTIN_RESIDENTS, 2), [], "an unchanged restart writes nothing");

  const current = BUILTIN_RESIDENTS.find((builtin) => builtin.id === SIDEKICK)!;
  const next = { ...current, settings: { ...current.settings, loop: { ...current.settings.loop, spendCapUsd: 41 } } };
  store.reconcileBuiltinResidentProfiles([next], 3);
  const upgraded = store.getResidentProfile(SIDEKICK)!;
  assert.equal(upgraded.revision, 2, "an upgrade is a new revision, never an edit in place");
  assert.equal(upgraded.settings.loop.spendCapUsd, 41);
  assert.equal(store.residentProfileRevision(SIDEKICK, 1)?.loop.spendCapUsd, 40, "a running Sidekick keeps what it launched with");
});

test("Sidekick is read-only, its duplicate is an ordinary profile, and its name is reserved", () => {
  store.reconcileBuiltinResidentProfiles(BUILTIN_RESIDENTS, 1);
  assert.equal(store.updateResidentProfile({ id: SIDEKICK, expectedRevision: 1, settings: settings("Sidekick", "mine"), at: 2 }).status, "builtin");
  assert.equal(store.archiveResidentProfile({ id: SIDEKICK, expectedRevision: 1, at: 2 }).status, "builtin");

  const residents = manager();
  const refused = residents.updateProfile(SIDEKICK, 1, settings("Sidekick", "mine"));
  assert.equal(refused.ok, false);
  if (!refused.ok) assert.match(refused.error, /ships with Mission Control and cannot be edited; duplicate it/);

  const sidekick = store.getResidentProfile(SIDEKICK)!;
  const copy = residents.createProfile({ ...sidekick.settings, identity: { ...sidekick.settings.identity, name: "Sidekick copy" } });
  assert.equal(copy.ok, true);
  if (!copy.ok) return;
  assert.equal(copy.profile.builtin, undefined);
  assert.equal(copy.profile.settings.instructions.markdown, DOCUMENT);
  assert.equal(copy.profile.settings.identity.referenceName, "Sidekick", "Duplicate keeps every setting, the reference name included");
  assert.equal(residents.updateProfile(copy.profile.id, 1, { ...copy.profile.settings, instructions: { markdown: "Mine now." } }).ok, true);

  const taken = residents.createProfile(settings("  SIDEKICK "));
  assert.equal(taken.ok, false);
  if (!taken.ok) assert.match(taken.error, /built-in resident's name/);
  assert.equal(residents.updateProfile(copy.profile.id, 2, settings("Sidekick")).ok, false, "renaming into Sidekick is refused");
});

test("a custom Project Manager profile keeps working beside Sidekick, and a Sidekick authored before it shipped stays", () => {
  store.createResidentProfile({ id: "pm", settings: settings("Project Manager", "my brief"), at: 1 });
  store.createResidentProfile({ id: "mine", settings: settings("Sidekick", "older brief"), at: 1 });
  store.reconcileBuiltinResidentProfiles(BUILTIN_RESIDENTS, 2);

  const live = store.listLiveResidentProfiles();
  assert.ok(live.some((profile) => profile.id === SIDEKICK));
  const pm = live.find((profile) => profile.id === "pm")!;
  assert.equal(pm.settings.instructions.markdown, "my brief");
  assert.equal(store.updateResidentProfile({ id: "pm", expectedRevision: 1, settings: settings("Project Manager", "edited"), at: 3 }).status, "ok");
  assert.equal(manager().createProfile(settings("Project Manager 2")).ok, true, "Sidekick reserves only its own name");

  const mine = live.find((profile) => profile.id === "mine")!;
  assert.equal(mine.builtin, undefined);
  assert.equal(residentProfileChoiceName(mine), "Sidekick");
  assert.equal(residentProfileChoiceName(store.getResidentProfile(SIDEKICK)!), "Sidekick (built-in)");
});

test("Sidekick is offered out of the box: no feature flag gates it", () => {
  store.reconcileBuiltinResidentProfiles(BUILTIN_RESIDENTS, 1);
  assert.ok(store.listLiveResidentProfiles().some((profile) => profile.id === SIDEKICK), "listed with no flag switched on");
  assert.ok(store.getAvailableResidentProfile(SIDEKICK), "and launchable");
  assert.ok(!FEATURE_FLAGS.some((flag) => /sidekick/i.test(flag.id)), "like Agent Shepherd, it has no flag");
});

test("Sidekick answers to its reference name on the Voice roster and in routing", () => {
  store.reconcileBuiltinResidentProfiles(BUILTIN_RESIDENTS, 1);
  const profiles = store.listLiveResidentProfiles();
  const { roster } = computeVoiceRoster({ profiles, runs: [], tasks: [], liveSessions: [], stoppedAt: () => 0, now: 1 });
  const entry = roster.find((name) => name.key === `resident:${SIDEKICK}`);
  assert.ok(entry, "Sidekick is on the roster");
  assert.equal(entry.name, "Sidekick");
  assert.equal(entry.isReferenceName, true);
  assert.equal(entry.agent, "claude");

  // Distinct from every other default name, so the editor and Dispatch show no warning for it.
  const others = roster.filter((name) => name.key !== entry.key);
  assert.deepEqual(validateSpokenName("Sidekick", others), []);

  const decision = routeUtterance(
    VoiceUtteranceSchema.parse({ id: "u", capturedAt: 1, text: "Sidekick, what is in the backlog?", words: [], backend: "fluidaudio" }),
    { roster },
  );
  assert.equal(decision.kind, "addressed");
  if (decision.kind === "addressed") {
    assert.equal(decision.target.key, `resident:${SIDEKICK}`);
    assert.equal(decision.text, "what is in the backlog?");
  }
});
