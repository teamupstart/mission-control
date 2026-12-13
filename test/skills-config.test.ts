import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, readdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { APP_CONFIG_ENTRIES } from "../src/shared/app-config-entries.ts";
import { SESSION_SCOPED_SKILLS_FLAG_ID } from "../src/shared/feature-flag-registry.ts";
import { tempDir } from "./temp-root.mjs";

// The generation watermark and the apply transaction. Real db, real filesystem: the
// invariant under test ("the generation moves only when the DISK moves") spans both,
// so mocking either would test the mock.

const home = tempDir("mission-skills-cfg-");
const claudeSkills = join(home, "claude-skills");
// Every harness that declares a skills directory gets reconciled, so every one of them
// has to be pinned somewhere disposable. Left unset, Codex's would resolve under the
// state dir and survive `beforeEach` - stale links there make the NEXT apply unlink them,
// which reads as a spurious generation bump with nothing on screen to explain it.
const codexSkills = join(home, "codex-skills");
const piSkills = join(home, "pi-skills");
const geminiSkills = join(home, "gemini-skills");
const catalogDir = join(home, "catalog");
// Set before importing anything that resolves the state dir / catalog dir.
process.env.HARNESS_HOME = join(home, "state");
process.env.CLAUDE_SKILLS_DIR = claudeSkills;
process.env.CODEX_SKILLS_DIR = codexSkills;
process.env.PI_SKILLS_DIR = piSkills;
process.env.GEMINI_SKILLS_DIR = geminiSkills;
process.env.FLEET_SKILLS_DIR = catalogDir;

const { closeDb, openDb, setAppConfig } = await import("../src/server/db.ts");
const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
const { applySkillsConfig, getSkillsConfig, readPullRequestWritingConfig, readSkillsDeliveryConfig, reconcileSkills, skillsConfigProblem } = await import(
  "../src/server/skills/config.ts"
);
const { skillInvocationForAgent } = await import("../src/server/skills/invoke.ts");
const { skillDrift } = await import("../src/server/skills/reconcile.ts");
const { readCatalog } = await import("../src/server/skills/catalog.ts");

after(() => {
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

const NOW = 5_000_000;

function writeSkill(id: string): void {
  mkdirSync(join(catalogDir, id), { recursive: true });
  writeFileSync(
    join(catalogDir, id, "SKILL.md"),
    `---\nname: ${id}\ndescription: does ${id} things\nmetadata:\n  mission:\n    category: test\n    enforcement: triggered\n---\nbody\n`,
  );
}

beforeEach(() => {
  openDb().exec("DELETE FROM app_config");
  // These cases exercise global link reconciliation and its reload generation.
  assert.equal(applyFeatureFlagIntent({ kind: "flag", id: SESSION_SCOPED_SKILLS_FLAG_ID, enabled: false }).ok, true);
  // Most existing cases exercise a saved legacy configuration. Fresh installs remove
  // this row explicitly, so default-on does not rewrite the meaning of these cases.
  setAppConfig(APP_CONFIG_ENTRIES.skills, { enabled: false, skills: {}, generation: 0, generationAt: 0 });
  rmSync(claudeSkills, { recursive: true, force: true });
  rmSync(codexSkills, { recursive: true, force: true });
  rmSync(piSkills, { recursive: true, force: true });
  rmSync(catalogDir, { recursive: true, force: true });
  writeSkill("alpha");
  writeSkill("beta");
  mkdirSync(claudeSkills, { recursive: true });
});

const links = (): string[] => readdirSync(claudeSkills).sort();

test("a corrupt PR override preserves unrelated skill choices and delivery after preview rollback", () => {
  assert.equal(applyFeatureFlagIntent({ kind: "flag", id: "pull-request-writing", enabled: true }).ok, true);
  const saved = applySkillsConfig({ enabled: true, globalInstall: true, skills: { alpha: true, beta: false } }, NOW).config;
  const corrupt = JSON.stringify({ ...saved, pullRequestSkillMarkdown: "\0" });
  openDb().prepare("UPDATE app_config SET value = ? WHERE key = 'skills'").run(corrupt);
  assert.equal(applyFeatureFlagIntent({ kind: "flag", id: "pull-request-writing", enabled: false }).ok, true);
  const { pullRequestSkillMarkdown: _markdown, alwaysDraftPr: _draft, ...delivery } = saved;
  assert.deepEqual(readSkillsDeliveryConfig(), { config: delivery, problem: null });
  openDb().prepare("UPDATE app_config SET value = ? WHERE key = 'skills'").run(JSON.stringify({ ...saved, alwaysDraftPr: "invalid" }));
  assert.deepEqual(readSkillsDeliveryConfig(), { config: delivery, problem: null });
  openDb().prepare("UPDATE app_config SET value = ? WHERE key = 'skills'").run(corrupt);
  assert.deepEqual(links(), ["mission-alpha"]);
  assert.equal(skillInvocationForAgent("claude", "alpha").ok, true);
  assert.equal(skillInvocationForAgent("claude", "beta").ok, false);
  assert.ok("error" in readPullRequestWritingConfig());
  assert.equal(applySkillsConfig({ skills: { beta: true } }).refused.length, 1);
  assert.equal(openDb().prepare("SELECT value FROM app_config WHERE key = 'skills'").get()?.value, corrupt);
});

test("draft PR preference defaults off, persists both values, and never changes skill links or reload generation", () => {
  assert.equal(getSkillsConfig().alwaysDraftPr, false, "legacy settings keep normal creation");
  openDb().exec("DELETE FROM app_config WHERE key = 'skills'");
  assert.equal(getSkillsConfig().alwaysDraftPr, false, "new installations also default off");
  reconcileSkills(NOW);
  const before = getSkillsConfig();
  const beforeLinks = links();
  // A broken catalog must not prevent saving an independent preference.
  rmSync(catalogDir, { recursive: true, force: true });
  for (const alwaysDraftPr of [true, false]) {
    const result = applySkillsConfig({ alwaysDraftPr }, NOW + 1);
    assert.deepEqual(result.refused, []);
    assert.equal(result.changed, false);
    assert.deepEqual(getSkillsConfig(), { ...before, alwaysDraftPr });
    assert.deepEqual(links(), beforeLinks);
  }
});

test("new and upgraded settings exclude HTML; changing the preference never reconciles skill links", () => {
  openDb().exec("DELETE FROM app_config WHERE key = 'skills'");
  assert.equal(getSkillsConfig().commitPlanHtml, false);
  const legacy = { enabled: true, skills: { alpha: true, beta: false }, generation: 7, generationAt: 123 };
  setAppConfig(APP_CONFIG_ENTRIES.skills, legacy);
  const stored = openDb().prepare("SELECT value FROM app_config WHERE key = 'skills'").get() as { value: string };
  assert.equal(Object.hasOwn(JSON.parse(stored.value), "commitPlanHtml"), false, "the saved legacy record lacks the new preference");
  const before = getSkillsConfig();
  assert.equal(skillsConfigProblem(), null);
  assert.deepEqual(before, { ...legacy, defaultSkillEnabled: false, alwaysDraftPr: false, pullRequestSkillMarkdown: null, commitPlanHtml: false, planStorage: "repository", grillFirstKinds: [], globalInstall: false }, "parsing defaults the new preference and preserves legacy values");
  const changed = applySkillsConfig({ commitPlanHtml: true }, NOW);
  assert.equal(changed.config.commitPlanHtml, true);
  assert.equal(changed.changed, false);
  assert.equal(changed.config.generation, before.generation);
  assert.equal(changed.config.generationAt, before.generationAt);
  assert.deepEqual(links(), []);
});

test("Grill me first is a live preference: toggling it never reconciles skill links or reload generation", () => {
  // The disk is behind the config - alpha is on and not linked - so anything that reconciled
  // would link it and move the watermark, and every running session would owe a reload.
  setAppConfig(APP_CONFIG_ENTRIES.skills, { enabled: true, skills: { alpha: true }, generation: 7, generationAt: 123 });
  const before = getSkillsConfig();
  assert.deepEqual(before.grillFirstKinds, [], "a saved record without the preference starts every kind off");
  for (const grillFirstKinds of [["plan", "ship"], []] as const) {
    const result = applySkillsConfig({ grillFirstKinds: [...grillFirstKinds] }, NOW);
    assert.deepEqual(result.refused, []);
    assert.equal(result.changed, false);
    assert.deepEqual(getSkillsConfig(), { ...before, grillFirstKinds: [...grillFirstKinds] });
    assert.deepEqual(links(), []);
  }
  // The control: the same config with a reconciling patch does link alpha and advance it.
  assert.equal(applySkillsConfig({ skills: { beta: false } }, NOW).changed, true);
  assert.deepEqual(links(), ["mission-alpha"]);
  assert.equal(getSkillsConfig().generation, 8);
});

test("migration's daemon request passes the real patch schema and preserves disabled skill configuration", async () => {
  const {createMigrationIntegrationPorts} = await import('../src/main/migration-integration-ports.ts');
  const {SkillsConfigPatchSchema} = await import('../src/shared/skills-config.ts');
  setSkillsConfigForTest();
  const before = getSkillsConfig();
  let requests = 0;
  const ports = createMigrationIntegrationPorts({} as Parameters<typeof createMigrationIntegrationPorts>[0], {fetch: async (_url, init) => {
    requests++;
    assert.equal(init?.method, 'PUT');
    const patch = SkillsConfigPatchSchema.parse(JSON.parse(String(init?.body)));
    const result = applySkillsConfig(patch, NOW);
    assert.deepEqual(result.refused, []);
    assert.deepEqual(getSkillsConfig(), before);
    return Response.json({blocked: [], problems: result.problems});
  }});
  assert.deepEqual(await ports.skills(), []);
  assert.equal(requests, 1);
  assert.deepEqual(links(), []);
  function setSkillsConfigForTest(): void {
    setAppConfig(APP_CONFIG_ENTRIES.skills, {enabled: false, skills: {alpha: true, beta: false}, generation: 7, generationAt: 123});
  }
});

test("a missing Skills record initializes every valid shipped skill on every harness", () => {
  openDb().exec("DELETE FROM app_config WHERE key = 'skills'");
  const cfg = getSkillsConfig();
  assert.equal(cfg.enabled, true);
  assert.equal(cfg.defaultSkillEnabled, true);
  assert.deepEqual(cfg.skills, {});
  assert.equal(cfg.generation, 0, "generation 0 means nobody is owed a reload");
  const first = reconcileSkills(NOW);
  assert.deepEqual(first.linked.sort(), ["alpha", "beta"]);
  for (const dir of [claudeSkills, codexSkills, piSkills]) {
    assert.deepEqual(readdirSync(dir).sort(), ["mission-alpha", "mission-beta"]);
  }
  assert.equal(first.config.generation, 1);
  const again = reconcileSkills(NOW + 1);
  assert.equal(again.changed, false);
  assert.equal(again.config.generation, 1);
});

test("legacy sparse and explicit off choices remain off", () => {
  const legacy = getSkillsConfig();
  assert.equal(legacy.enabled, false);
  assert.equal(legacy.defaultSkillEnabled, false);
  assert.deepEqual(legacy.skills, {});
  assert.equal(reconcileSkills(NOW).changed, false);
  assert.deepEqual(links(), []);
  applySkillsConfig({ enabled: true, skills: { alpha: false, beta: true } }, NOW + 1);
  assert.deepEqual(links(), ["mission-beta"]);
});

test("a default-on row can be disabled and future valid catalog rows start on", () => {
  openDb().exec("DELETE FROM app_config WHERE key = 'skills'");
  reconcileSkills(NOW);
  applySkillsConfig({ skills: { alpha: false } }, NOW + 1);
  writeSkill("gamma");
  const grown = reconcileSkills(NOW + 2);
  assert.deepEqual(links(), ["mission-beta", "mission-gamma"]);
  assert.equal(grown.config.skills.alpha, false);
  assert.equal(grown.config.defaultSkillEnabled, true);
});

test("a corrupt stored record is never treated as a fresh install", () => {
  for (const raw of ["{broken", JSON.stringify({ enabled: "yes" })]) {
    openDb().prepare("UPDATE app_config SET value = ? WHERE key = 'skills'").run(raw);
    assert.equal(getSkillsConfig().enabled, false);
    assert.match(skillsConfigProblem() ?? "", /invalid/);
    assert.equal(reconcileSkills(NOW).changed, false);
    assert.deepEqual(links(), []);
    assert.equal(applySkillsConfig({ enabled: true }, NOW).refused.length, 1);
    assert.equal((openDb().prepare("SELECT value FROM app_config WHERE key = 'skills'").get() as { value: string }).value, raw);
  }
});

test("an unreadable catalog does not finalize a missing Skills record", () => {
  openDb().exec("DELETE FROM app_config WHERE key = 'skills'");
  const previous = process.env.FLEET_SKILLS_DIR;
  process.env.FLEET_SKILLS_DIR = join(home, "missing-catalog");
  try {
    assert.equal(reconcileSkills(NOW).changed, false);
    assert.equal(openDb().prepare("SELECT 1 FROM app_config WHERE key = 'skills'").get(), undefined);
  } finally {
    if (previous === undefined) delete process.env.FLEET_SKILLS_DIR;
    else process.env.FLEET_SKILLS_DIR = previous;
  }
});

test("enabling a skill links it and bumps the generation once", () => {
  const r = applySkillsConfig({ enabled: true, skills: { alpha: true } }, NOW);

  assert.deepEqual(r.problems, []);
  assert.deepEqual(links(), ["mission-alpha"]);
  assert.equal(r.config.generation, 1);
  assert.equal(r.config.generationAt, NOW);
});

test("THE invariant: a config write that doesn't move the disk doesn't bump", () => {
  applySkillsConfig({ enabled: true, skills: { alpha: true } }, NOW);

  // Re-asserting the same state, and toggling something that changes no symlink.
  const same = applySkillsConfig({ skills: { alpha: true } }, NOW + 1);
  assert.equal(same.config.generation, 1, "re-enabling an enabled skill owes nobody a reload");

  const noop = applySkillsConfig({ skills: { beta: false } }, NOW + 2);
  assert.equal(noop.config.generation, 1, "disabling an already-disabled skill changes no disk");
  // Bumping here would type /reload-skills into every claude on the machine because
  // someone clicked a toggle twice.
});

test("N rapid toggles land at one generation per real change - one reload each", () => {
  applySkillsConfig({ enabled: true }, NOW);
  const a = applySkillsConfig({ skills: { alpha: true } }, NOW + 1);
  const b = applySkillsConfig({ skills: { beta: true } }, NOW + 2);
  const c = applySkillsConfig({ skills: { alpha: false } }, NOW + 3);

  assert.equal(a.config.generation, 1);
  assert.equal(b.config.generation, 2);
  assert.equal(c.config.generation, 3);
  // A session at ack 0 reads generation 3, reloads ONCE, and re-reads the directory as
  // it stands now. The watermark is the whole coalescing story.
  assert.deepEqual(links(), ["mission-beta"]);
});

test("a patch merges per skill - one toggle never clears another", () => {
  applySkillsConfig({ enabled: true, skills: { alpha: true } }, NOW);
  applySkillsConfig({ skills: { beta: true } }, NOW + 1);

  // A replacing patch would make the second click mean "beta on, alpha off", so two
  // open dashboards would silently switch each other's skills off across every session.
  assert.deepEqual(links(), ["mission-alpha", "mission-beta"]);
  assert.deepEqual(getSkillsConfig().skills, { alpha: true, beta: true });
});

test("the master switch off unlinks everything and bumps, so every session drops them", () => {
  applySkillsConfig({ enabled: true, skills: { alpha: true, beta: true } }, NOW);

  const off = applySkillsConfig({ enabled: false }, NOW + 1);

  assert.deepEqual(links(), []);
  assert.equal(off.config.generation, 2, "sessions must be told to DROP the skills");
  // The rows keep their state, so flipping the master back restores the same set.
  assert.deepEqual(off.config.skills, { alpha: true, beta: true });
  const on = applySkillsConfig({ enabled: true }, NOW + 2);
  assert.deepEqual(links(), ["mission-alpha", "mission-beta"]);
  assert.equal(on.config.generation, 3);
});

test("a patch that can't work is refused BEFORE anything is written", () => {
  applySkillsConfig({ enabled: true }, NOW);
  // A real directory wearing our prefix: the reconciler will not replace it.
  mkdirSync(join(claudeSkills, "mission-beta"), { recursive: true });

  const r = applySkillsConfig({ skills: { alpha: true, beta: true } }, NOW + 1);

  assert.equal(r.refused.length, 1, "the caller is told THEIR patch failed");
  assert.match(r.refused[0] ?? "", /isn't ours to replace/);
  // Nothing written at all - not the config, and not alpha's link. Deciding first means
  // there is no half-applied state to undo, and no undo that could quietly heal
  // something else on its way past.
  assert.equal(getSkillsConfig().skills.alpha, undefined, "the config never learned the ask");
  assert.equal(getSkillsConfig().generation, 0, "nothing changed, so nobody is owed a reload");
  assert.deepEqual(links(), ["mission-beta"], "and alpha was never linked");
});

test("one blocked skill does NOT wedge every other toggle in the panel", () => {
  applySkillsConfig({ enabled: true, skills: { beta: true } }, NOW);
  // Someone drops a real directory over beta's link - now permanently blocked.
  unlinkSync(join(claudeSkills, "mission-beta"));
  mkdirSync(join(claudeSkills, "mission-beta"), { recursive: true });

  // Every later pass reports beta's problem, forever. Scoping the refusal to the ids the
  // patch MOVES is what stops that one stuck row refusing every unrelated toggle - with
  // an error naming a skill the operator never touched.
  const r = applySkillsConfig({ skills: { alpha: true } }, NOW + 1);

  assert.deepEqual(r.refused, [], "alpha's toggle was not refused over beta's problem");
  assert.equal(getSkillsConfig().skills.alpha, true, "alpha's toggle stuck");
  assert.ok(links().includes("mission-alpha"), "and alpha is really on disk");
  assert.equal(r.config.generation, 2, "alpha's arrival is a real change every session needs");
});

test("a skill deleted from the catalog does not wedge the master switch", () => {
  applySkillsConfig({ enabled: true, skills: { alpha: true, beta: true } }, NOW);
  // A `git pull` drops beta from the repo. Startup correctly unlinks it - and correctly
  // leaves `beta: true` in the config, because the row is the operator's intent and the
  // skill may come back.
  rmSync(join(catalogDir, "beta"), { recursive: true, force: true });
  reconcileSkills(NOW + 1);
  assert.deepEqual(links(), ["mission-alpha"]);

  // `touchedBy` hands a master flip EVERY enabled id, so the stale `beta: true` rides
  // along on both of these. Refusing over it would wedge the switch permanently: there
  // is no directory to remove and no panel row to clear the flag on, so the operator
  // could never turn the feature back on - and healthy alpha would go down with it.
  const off = applySkillsConfig({ enabled: false }, NOW + 2);
  assert.deepEqual(off.refused, []);
  const on = applySkillsConfig({ enabled: true }, NOW + 3);

  assert.deepEqual(on.refused, [], "a skill nobody can restore must not refuse the switch");
  assert.equal(getSkillsConfig().enabled, true);
  assert.deepEqual(links(), ["mission-alpha"], "and the skills that DO exist come back");
  // Not silence: it's drift, and the panel says so on every poll.
  assert.match(skillDrift(getSkillsConfig(), readCatalog()).join("; "), /beta is switched on but is no longer/);
});

test("a stale enabled flag for a deleted skill doesn't refuse an unrelated toggle", () => {
  applySkillsConfig({ enabled: true, skills: { beta: true } }, NOW);
  rmSync(join(catalogDir, "beta"), { recursive: true, force: true });

  const r = applySkillsConfig({ skills: { alpha: true } }, NOW + 1);

  assert.deepEqual(r.refused, [], "alpha's toggle is not refused over beta's disappearance");
  assert.ok(links().includes("mission-alpha"));
});

test("a patch IS refused when the skill it names is the blocked one", () => {
  applySkillsConfig({ enabled: true }, NOW);
  // Under the OLD prefix: a directory that was in our way before the rename is still in
  // our way after it, and the refusal has to see it rather than link a duplicate past it.
  mkdirSync(join(claudeSkills, "fleet-beta"), { recursive: true });

  const r = applySkillsConfig({ skills: { beta: true } }, NOW + 1);

  assert.equal(r.refused.length, 1);
  assert.equal(getSkillsConfig().skills.beta, undefined, "the config never learned the ask");
  assert.equal(getSkillsConfig().generation, 0);
});

test("the master switch can be turned OFF even when the catalog is unreadable", () => {
  applySkillsConfig({ enabled: true, skills: { alpha: true } }, NOW);
  rmSync(catalogDir, { recursive: true, force: true });

  // Switching off needs no knowledge of what's in the catalog - the desired set is empty
  // either way. Refusing here would wedge the master switch ON at exactly the moment the
  // operator most wants it off.
  const off = applySkillsConfig({ enabled: false }, NOW + 1);

  assert.deepEqual(off.refused, []);
  assert.equal(off.config.enabled, false);
  assert.deepEqual(links(), [], "and the symlinks really are gone");
});

test("an unreadable catalog refuses to turn a skill ON, rather than guessing", () => {
  applySkillsConfig({ enabled: true }, NOW);
  rmSync(catalogDir, { recursive: true, force: true });

  const r = applySkillsConfig({ skills: { alpha: true } }, NOW + 1);

  assert.equal(r.refused.length, 1);
  assert.match(r.refused[0] ?? "", /couldn't read the skills catalog/);
  assert.equal(getSkillsConfig().skills.alpha, undefined);
});

test("an unreadable catalog never unlinks a live skill", () => {
  // THE regression, at the apply layer: every id looks deleted, and the answer to a
  // deleted id is to unlink it.
  applySkillsConfig({ enabled: true, skills: { alpha: true } }, NOW);
  const gen = getSkillsConfig().generation;
  rmSync(catalogDir, { recursive: true, force: true });

  reconcileSkills(NOW + 1);

  assert.deepEqual(links(), ["mission-alpha"], "the skill survives a catalog we can't read");
  assert.equal(getSkillsConfig().generation, gen, "and nobody is told to drop it");
});

test("startup reconcile heals a link deleted by hand, and tells every session", () => {
  applySkillsConfig({ enabled: true, skills: { alpha: true } }, NOW);
  unlinkSync(join(claudeSkills, "mission-alpha"));

  const healed = reconcileSkills(NOW + 1);

  assert.deepEqual(links(), ["mission-alpha"]);
  assert.equal(healed.config.generation, 2, "the disk moved, so every session must re-read");
});

test("startup reconcile on a healthy install writes nothing and reloads nobody", () => {
  applySkillsConfig({ enabled: true, skills: { alpha: true } }, NOW);

  const again = reconcileSkills(NOW + 1);

  // Idempotence is what makes it safe to run on every daemon start. A bump here would
  // reload every session every time the app restarts.
  assert.equal(again.changed, false);
  assert.equal(again.config.generation, 1);
  assert.equal(again.config.generationAt, NOW);
});

test("drift is reported on every read, so a failed startup reconcile isn't invisible", () => {
  // The reconciler's problems are the memory of ONE pass and reach the operator on the
  // PUT that produced them. A startup reconcile has no PUT to answer, so without a fresh
  // look at the disk the panel would render the toggle on while the sessions had nothing.
  applySkillsConfig({ enabled: true, skills: { alpha: true } }, NOW);
  assert.deepEqual(skillDrift(getSkillsConfig(), readCatalog()), [], "healthy: nothing to say");

  unlinkSync(join(claudeSkills, "mission-alpha"));

  const drift = skillDrift(getSkillsConfig(), readCatalog());
  assert.equal(drift.length, 1);
  assert.match(drift[0] ?? "", /alpha is switched on but isn't installed/);
});

test("drift tells a MISSING link apart from a foreign one - they need opposite answers", () => {
  applySkillsConfig({ enabled: true, skills: { alpha: true } }, NOW);
  unlinkSync(join(claudeSkills, "mission-alpha"));
  mkdirSync(join(claudeSkills, "mission-alpha"), { recursive: true });

  // One is ours to repair, the other is the operator's to move. `classify` folds them
  // together, which is right where it's used and wrong here.
  assert.match(skillDrift(getSkillsConfig(), readCatalog())[0] ?? "", /isn't ours to replace/);
});

test("drift says nothing when the catalog can't be read - it knows nothing to report", () => {
  applySkillsConfig({ enabled: true, skills: { alpha: true } }, NOW);
  const blind = { readable: false, skills: [], present: new Set<string>(), problems: ["boom"] };
  // The catalog's own problem is already surfaced by readCatalog; inventing drift on top
  // of it would blame the skills for a failure that is ours.
  assert.deepEqual(skillDrift(getSkillsConfig(), blind), []);
});

test("a config blob from a future build doesn't crash the panel", () => {
  setAppConfig(
    APP_CONFIG_ENTRIES.skills,
    { enabled: true, skills: { alpha: true }, somethingNew: 42 } as never,
  );
  assert.equal(getSkillsConfig().enabled, true);
  assert.equal(getSkillsConfig().skills.alpha, true);
});

test("an unwritable skills dir is reported, never thrown", () => {
  // The reconciler touches the operator's home directory; a daemon that died over it
  // would be worse than one running without a skill.
  // BOTH harnesses' directories, because the generation is a fact about the fleet: one
  // writable directory taking the link is a real change and would - correctly - move the
  // watermark. Locking one and asserting nothing moved would be asserting that the other
  // harness is never reconciled, which is the bug this fold exists to fix.
  const locked = join(home, "locked");
  const lockedCodex = join(home, "locked-codex");
  const lockedPi = join(home, "locked-pi");
  for (const dir of [locked, lockedCodex, lockedPi]) {
    mkdirSync(dir, { recursive: true });
    chmodSync(dir, 0o500);
    after(() => chmodSync(dir, 0o700));
  }
  process.env.CLAUDE_SKILLS_DIR = locked;
  process.env.CODEX_SKILLS_DIR = lockedCodex;
  process.env.PI_SKILLS_DIR = lockedPi;
  try {
    const r = applySkillsConfig({ enabled: true, skills: { alpha: true } }, NOW);
    // One sentence per directory - each is its own thing to fix. THREE harnesses declare a
    // skills dir now (pi joined), and locking one and asserting nothing moved would be
    // asserting the others are never reconciled, which is the bug this fold exists to fix.
    assert.equal(r.problems.length, 3, "one sentence per directory - each is its own thing to fix");
    for (const p of r.problems) assert.match(p, /couldn't enable alpha/);
    assert.equal(getSkillsConfig().generation, 0);
  } finally {
    process.env.CLAUDE_SKILLS_DIR = claudeSkills;
    process.env.CODEX_SKILLS_DIR = codexSkills;
    process.env.PI_SKILLS_DIR = piSkills;
  }
});

test("on the default state home, reconcileSkills clears the link sets an older build left inside it", () => {
  // An older packaged build kept full link sets in `<state>/claude-skills` and its siblings,
  // which no harness reads. Every live folder here stays pinned, so only the retired ones move.
  const state = join(home, "state");
  const retiredClaude = join(state, "claude-skills");
  const retiredCodex = join(state, "codex-skills");
  rmSync(retiredClaude, { recursive: true, force: true });
  rmSync(retiredCodex, { recursive: true, force: true });
  mkdirSync(join(retiredClaude, "mission-mine"), { recursive: true });
  symlinkSync(join(catalogDir, "alpha"), join(retiredClaude, "mission-alpha"), "dir");
  mkdirSync(retiredCodex, { recursive: true });
  symlinkSync(join(catalogDir, "beta"), join(retiredCodex, "mission-beta"), "dir");

  // While this is not the account's default state home, nothing in it is retired.
  assert.equal(reconcileSkills(NOW).changed, false);
  assert.deepEqual(readdirSync(retiredClaude).sort(), ["mission-alpha", "mission-mine"]);
  assert.deepEqual(readdirSync(retiredCodex), ["mission-beta"]);

  // An account home whose `.mission-control` is this state home makes it the default one.
  const account = tempDir("mission-skills-cfg-account-");
  symlinkSync(state, join(account, ".mission-control"), "dir");
  const previousHome = process.env.HOME;
  process.env.HOME = account;
  try {
    const generation = getSkillsConfig().generation;
    const result = reconcileSkills(NOW + 1);
    assert.deepEqual(result.problems, []);
    assert.deepEqual(readdirSync(retiredClaude), ["mission-mine"], "only our links go; the operator's own entry stays");
    assert.deepEqual(readdirSync(retiredCodex), []);
    assert.equal(result.changed, false, "clearing folders no session reads owes no reload");
    assert.equal(getSkillsConfig().generation, generation);
  } finally {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
  }
});
