import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tempDir } from "./temp-root.mjs";

// The session-scoped-skills global cleanup, against REAL folders: the promise is about which
// links leave which folder, in which order relative to the session folders, and a mocked
// filesystem would only assert the mock.

const home = tempDir("mission-skills-cleanup-");
const catalogDir = join(home, "catalog");
const folders = {
  claude: join(home, "claude-skills"),
  codex: join(home, "agents-skills"),
  pi: join(home, "pi-skills"),
  gemini: join(home, "gemini-skills"),
};
process.env.MISSION_HOME = home;
process.env.FLEET_SKILLS_DIR = catalogDir;
process.env.CLAUDE_SKILLS_DIR = folders.claude;
process.env.CODEX_SKILLS_DIR = folders.codex;
process.env.PI_SKILLS_DIR = folders.pi;
process.env.GEMINI_SKILLS_DIR = folders.gemini;
process.env.CLAUDE_CONFIG_DIR = join(home, "claude-config");

const bundle = await import("../src/server/skills/session-bundle.ts");
const delivery = await import("../src/server/skills/delivery.ts");
const notice = await import("../src/server/skills/cleanup-notice.ts");
const skillsConfig = await import("../src/server/skills/config.ts");
const { applySkillsConfig, getSkillsConfig, reconcileSkills, setSkillsConfig, installedSkillsDirs } = skillsConfig;
const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
const { closeDb, openDb } = await import("../src/server/db.ts");
const { APP_CONFIG_ENTRIES } = await import("../src/shared/app-config-entries.ts");
const { SESSION_SCOPED_SKILLS_FLAG_ID } = await import("../src/shared/feature-flag-registry.ts");

after(() => {
  for (const dir of Object.values(folders)) if (existsSync(dir)) chmodSync(dir, 0o755);
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

const IDS = ["alpha", "beta"];
/** The folders the reconciler fills while the Gemini preview is off. */
const FILLED = [folders.claude, folders.codex, folders.pi];

function writeSkill(id: string): void {
  mkdirSync(join(catalogDir, id), { recursive: true });
  writeFileSync(
    join(catalogDir, id, "SKILL.md"),
    `---\nname: ${id}\ndescription: ${id} skill\nmetadata:\n  mission:\n    category: c\n    enforcement: triggered\n---\nSay ${id}.\n`,
  );
}

function flag(enabled: boolean): void {
  assert.equal(applyFeatureFlagIntent({ kind: "flag", id: SESSION_SCOPED_SKILLS_FLAG_ID, enabled }).ok, true);
}

function entries(dir: string): string[] {
  return existsSync(dir) ? readdirSync(dir).sort() : [];
}

function embeddedBundle(sessionId: string) {
  const made = bundle.materializeSessionBundle({
    agent: "claude",
    owner: { kind: "session", sessionId },
    config: getSkillsConfig(),
  });
  assert.ok(made);
  return made;
}

function heldBy(sessionId: string): string[] {
  return bundle.sessionBundleFor({ id: sessionId })?.skills ?? [];
}

let raised: Array<{ title: string; body: string }> = [];

beforeEach(() => {
  for (const dir of Object.values(folders)) {
    if (existsSync(dir)) chmodSync(dir, 0o755);
    rmSync(dir, { recursive: true, force: true });
  }
  rmSync(join(home, "session-skills"), { recursive: true, force: true });
  rmSync(join(home, "own"), { recursive: true, force: true });
  for (const id of IDS) writeSkill(id);
  openDb().prepare("DELETE FROM app_config WHERE key = ?").run(APP_CONFIG_ENTRIES.skillsGlobalCleanupNotice.key);
  bundle.resetSessionBundleState();
  delivery.forgetSessionSkillRefusals();
  raised = [];
  notice.setGlobalSkillCleanupNoticeSink((text) => {
    raised.push(text);
    return true;
  });
  flag(false);
  setSkillsConfig({ enabled: true, skills: {}, globalInstall: false } as Parameters<typeof setSkillsConfig>[0]);
  // Today's machine: the links every harness folder already holds.
  reconcileSkills();
});

test("with the preview off, every folder is filled exactly as before and nothing is retired", () => {
  for (const dir of FILLED) assert.deepEqual(entries(dir), ["mission-alpha", "mission-beta"], dir);
  assert.deepEqual(delivery.globalSkillFolders({ globalInstall: false }).retire, []);
  assert.deepEqual(installedSkillsDirs(), FILLED);
  assert.equal(notice.globalSkillCleanupNotice(), null);
  assert.deepEqual(raised, []);
});

test("the switch reaches globalDelivery only, and each folder follows the harness that owns it", () => {
  const on = { flag: () => true, globalInstall: () => false };
  const switched = { flag: () => true, globalInstall: () => true };
  for (const agent of ["claude", "codex", "pi"] as const) {
    assert.equal(delivery.sessionDelivery(agent, on), true);
    assert.equal(delivery.sessionDelivery(agent, switched), true, `${agent}: the switch never takes a session's bundle away`);
    assert.equal(delivery.globalDelivery(agent, on), false);
    assert.equal(delivery.globalDelivery(agent, switched), true);
  }
  // ~/.agents/skills is Codex's folder: Pi and Gemini CLI read it, but only Codex decides it.
  assert.deepEqual(delivery.globalSkillFolders({ globalInstall: false }, FILLED, { flag: () => true }), { write: [], retire: FILLED });
  assert.deepEqual(delivery.globalSkillFolders({ globalInstall: true }, FILLED, { flag: () => true }), { write: FILLED, retire: [] });
  assert.deepEqual(delivery.globalSkillFolders({ globalInstall: false }, FILLED, { flag: () => false }), { write: FILLED, retire: [] });
});

test("turning the preview on removes only the links Mission Control created", () => {
  // Things that are not ours, each in a folder being cleared.
  mkdirSync(join(folders.claude, "mission-mine"));
  writeFileSync(join(folders.claude, "mission-mine", "SKILL.md"), "---\nname: mine\n---\n");
  mkdirSync(join(home, "own", "elsewhere"), { recursive: true });
  symlinkSync(join(home, "own", "elsewhere"), join(folders.codex, "mission-elsewhere"), "dir");
  // Shaped exactly like one of ours (`skills/<id>`), but the operator's own skill: no
  // Mission Control metadata in its SKILL.md.
  mkdirSync(join(home, "own", "skills", "gamma"), { recursive: true });
  writeFileSync(join(home, "own", "skills", "gamma", "SKILL.md"), "---\nname: gamma\ndescription: mine\n---\nHi.\n");
  symlinkSync(join(home, "own", "skills", "gamma"), join(folders.codex, "mission-gamma"), "dir");
  const catalogSkill = (id: string) =>
    `---\nname: ${id}\ndescription: ${id} skill\nmetadata:\n  mission:\n    category: c\n    enforcement: triggered\n---\nSay ${id}.\n`;
  // An earlier installation at another path, laid out as a packaged build is: `skills/` beside
  // the package.json that names it. The link is ours and goes; the folder it points at stays.
  const earlierApp = join(home, "Earlier Mission Control.app", "Contents", "Resources", "app");
  const earlier = join(earlierApp, "skills");
  mkdirSync(join(earlier, "delta"), { recursive: true });
  writeFileSync(join(earlierApp, "package.json"), JSON.stringify({ name: "fleet-control", version: "1.0.0" }));
  writeFileSync(join(earlier, "delta", "SKILL.md"), catalogSkill("delta"));
  symlinkSync(join(earlier, "delta"), join(folders.claude, "mission-delta"), "dir");
  // A hand-written skill that copied the catalog's metadata block, in the operator's own
  // project: no Mission Control installation holds it, so a prefixed link to it stays.
  const ownProject = join(home, "own-project");
  mkdirSync(join(ownProject, "skills", "zeta"), { recursive: true });
  writeFileSync(join(ownProject, "package.json"), JSON.stringify({ name: "my-skills" }));
  writeFileSync(join(ownProject, "skills", "zeta", "SKILL.md"), catalogSkill("zeta"));
  symlinkSync(join(ownProject, "skills", "zeta"), join(folders.pi, "mission-zeta"), "dir");
  mkdirSync(join(home, "loose", "skills", "eta"), { recursive: true });
  writeFileSync(join(home, "loose", "skills", "eta", "SKILL.md"), catalogSkill("eta"));
  symlinkSync(join(home, "loose", "skills", "eta"), join(folders.claude, "mission-eta"), "dir");
  // A link into an installation that is gone delivers nothing and proves nothing: it stays.
  symlinkSync(join(home, "Deleted.app", "skills", "epsilon"), join(folders.pi, "mission-epsilon"), "dir");
  symlinkSync(join(catalogDir, "alpha"), join(folders.pi, "my-alpha"), "dir");
  mkdirSync(join(folders.pi, "hand-written"));

  flag(true);
  const result = reconcileSkills();

  assert.deepEqual(entries(folders.claude), ["mission-eta", "mission-mine"]);
  assert.ok(!lstatSync(join(folders.claude, "mission-mine")).isSymbolicLink());
  assert.deepEqual(entries(folders.codex), ["mission-elsewhere", "mission-gamma"]);
  assert.equal(readlinkSync(join(folders.codex, "mission-elsewhere")), join(home, "own", "elsewhere"));
  assert.equal(readlinkSync(join(folders.codex, "mission-gamma")), join(home, "own", "skills", "gamma"));
  assert.deepEqual(entries(folders.pi), ["hand-written", "mission-epsilon", "mission-zeta", "my-alpha"]);
  assert.ok(existsSync(join(earlier, "delta", "SKILL.md")), "only the link goes, never what it points at");
  assert.equal(result.changed, true, "the removal owes a reload");
  assert.deepEqual([...new Set(result.unlinked)].sort(), ["alpha", "beta", "delta"]);
  assert.deepEqual(installedSkillsDirs(), [], "a retired folder is not checked for drift");
  assert.deepEqual(bundle.retiringSkillFolders(), [], "the mark is cleared after the removal");
});

test("a live session's folder gains each skill before its link goes", () => {
  flag(true);
  // Launched while the links still deliver: the duplicate rule left both skills out.
  const before = getSkillsConfig().generation;
  embeddedBundle("live-1");
  // The links exist until the reconcile below, so the bundle holds nothing yet.
  assert.deepEqual(heldBy("live-1"), []);

  // Claude's folder refuses the unlink, so its links survive the pass. The bundle can only hold
  // the skills now if it was updated while that folder was marked retiring, before the removal.
  chmodSync(folders.claude, 0o555);
  const result = reconcileSkills();
  chmodSync(folders.claude, 0o755);

  assert.deepEqual(heldBy("live-1"), ["alpha", "beta"]);
  assert.deepEqual(entries(folders.claude), ["mission-alpha", "mission-beta"], "the refused unlinks left the links");
  assert.ok(result.problems.some((p) => p.includes(folders.claude)), "the refusal is reported");
  assert.deepEqual(entries(folders.codex), []);
  assert.ok(getSkillsConfig().generation > before, "the session is owed a reload");
  assert.deepEqual(bundle.retiringSkillFolders(), []);
});

test("an unreadable catalog keeps the links, so a live session that counted on one loses nothing", (t) => {
  t.mock.method(console, "error", () => {});
  flag(true);
  // Launched while the links deliver: the duplicate rule left both skills out of its folder.
  embeddedBundle("live-unreadable");
  assert.deepEqual(heldBy("live-unreadable"), []);

  // The catalog can't be read, so the folder can't gain the copies: the links must stay.
  chmodSync(catalogDir, 0o000);
  let result;
  try {
    result = reconcileSkills();
  } finally {
    chmodSync(catalogDir, 0o755);
  }
  for (const folder of FILLED) assert.deepEqual(entries(folder), ["mission-alpha", "mission-beta"], `${folder} kept its links`);
  assert.deepEqual(heldBy("live-unreadable"), []);
  assert.ok(result.problems.some((p) => p.startsWith("kept Mission Control's skill links in ")), "the skipped removal is reported");
  assert.equal(notice.globalSkillCleanupNotice(), null, "nothing was removed, so there is no notice");
  assert.deepEqual(bundle.retiringSkillFolders(), []);

  // Readable again: the next pass copies the skills in, then removes the links.
  reconcileSkills();
  assert.deepEqual(heldBy("live-unreadable"), ["alpha", "beta"]);
  for (const folder of FILLED) assert.deepEqual(entries(folder), []);
});

test("a Codex app-server that refuses a session's folder after the links were retired gets them back, and the operator is told once", (t) => {
  t.mock.method(console, "error", () => {});
  flag(true);
  reconcileSkills();
  for (const folder of FILLED) assert.deepEqual(entries(folder), []);
  raised = [];
  const id = "codex:sdk:refused";
  const launch = delivery.prepareSessionSkills("codex", "sdk", { kind: "session", sessionId: id });
  assert.deepEqual(launch.skills, ["alpha", "beta"]);

  // What the supervisor's `sessionSkillsRefused` asks before the thread opens, when an older
  // app-server answers `skills/extraRoots/set` with "method not found".
  const reason = "codex did not accept the session skill folder: method not found";
  assert.equal(delivery.refusedSessionSkills("codex", id, reason, ["beta"]), null, "the restored link delivers the required skill");
  assert.equal(bundle.sessionBundleFor({ id }), null, "the refused folder is discarded");
  assert.deepEqual(entries(folders.codex), ["mission-alpha", "mission-beta"], "Codex's folder holds the links again");
  assert.deepEqual(entries(folders.claude), [], "only the refusing harness's folder is written");
  assert.deepEqual(entries(folders.pi), []);
  assert.equal(raised.length, 1);
  assert.equal(raised[0]!.title, "Codex didn't accept a session's own skill folder");
  assert.ok(raised[0]!.body.includes("method not found"));
  assert.ok(raised[0]!.body.includes(folders.codex));
  assert.deepEqual(
    delivery.skillDeliveryRows(undefined, false)?.find((row) => row.agent === "codex"),
    { agent: "codex", session: true, global: true },
    "the panel says Codex is installed globally again",
  );

  // Later passes keep them, and a second refusal raises nothing more.
  reconcileSkills();
  assert.deepEqual(entries(folders.codex), ["mission-alpha", "mission-beta"]);
  assert.equal(delivery.refusedSessionSkills("codex", "codex:sdk:again", reason, []), null);
  assert.equal(raised.length, 1);

  // A restart forgets the refusal, so an updated Codex gets per-session delivery back.
  delivery.forgetSessionSkillRefusals();
  reconcileSkills();
  assert.deepEqual(entries(folders.codex), []);
});

test("a session launched before the preview was on keeps the links it loads, until it ends", () => {
  // A Claude SDK session Mission Control started while the flag was off: no folder of its own,
  // so the links in Claude's folder are the only way it has the skills.
  let running = [{ id: "sdk:pre-flag", agent: "claude" as const, runtime: "sdk" as const, state: "working" as const }];
  bundle.setSessionBundleSessions(() => running);
  assert.equal(bundle.sessionBundleFor({ id: "sdk:pre-flag" }), null);

  flag(true);
  const result = reconcileSkills();
  assert.deepEqual(entries(folders.claude), ["mission-alpha", "mission-beta"], "the running session still loads them");
  assert.deepEqual(entries(folders.codex), [], "a folder no such session reads is cleaned up");
  assert.deepEqual(entries(folders.pi), []);
  assert.ok(
    result.problems.some((p) => p.startsWith(`kept Mission Control's skill links in ${folders.claude}: a running session Mission Control started without a session skill folder`)),
    "the reconcile says why",
  );
  assert.equal(skillsConfig.globalSkillRetirementWaitsOnSessions(), true, "the daemon retries when a session leaves");

  // The session ends: the next pass (the daemon's, on `session_remove`) removes the links.
  running = [];
  reconcileSkills();
  assert.deepEqual(entries(folders.claude), []);
  assert.equal(skillsConfig.globalSkillRetirementWaitsOnSessions(), false);
});

test("before discovery has reported which sessions survived a restart, every folder keeps its links", () => {
  // The daemon's startup pass: the session list isn't known yet, and a terminal session that
  // outlived the restart may still load its skills from these links.
  bundle.setSessionBundleSessions(null);
  flag(true);
  const result = reconcileSkills();
  for (const folder of FILLED) assert.deepEqual(entries(folder), ["mission-alpha", "mission-beta"], `${folder} kept its links`);
  assert.ok(
    result.problems.some((p) => p.includes("the running sessions aren't known until discovery's first pass")),
    "the reconcile says why",
  );
  assert.equal(notice.globalSkillCleanupNotice(), null, "nothing was removed, so there is no notice");
  assert.equal(skillsConfig.globalSkillRetirementWaitsOnSessions(), true, "the daemon reconciles after the first pass");

  // Discovery's first pass found no session of ours without a folder: the next pass cleans up.
  bundle.setSessionBundleSessions(() => []);
  reconcileSkills();
  for (const folder of FILLED) assert.deepEqual(entries(folder), []);
  assert.equal(skillsConfig.globalSkillRetirementWaitsOnSessions(), false);
});

test("a pass that can't update every folder still waits on the session holding the links", (t) => {
  t.mock.method(console, "error", () => {});
  let running = [{ id: "sdk:pre-flag-incomplete", agent: "claude" as const, runtime: "sdk" as const, state: "working" as const }];
  bundle.setSessionBundleSessions(() => running);
  flag(true);
  // The catalog can't be read, so the pass is incomplete and removes nothing anywhere.
  chmodSync(catalogDir, 0o000);
  try {
    reconcileSkills();
  } finally {
    chmodSync(catalogDir, 0o755);
  }
  for (const folder of FILLED) assert.deepEqual(entries(folder), ["mission-alpha", "mission-beta"]);
  assert.equal(skillsConfig.globalSkillRetirementWaitsOnSessions(), true, "the session's exit still triggers a retry");

  // The session ends: the retry the daemon runs on `session_remove` cleans every folder up.
  running = [];
  reconcileSkills();
  for (const folder of FILLED) assert.deepEqual(entries(folder), []);
});

test("a terminal session Mission Control launched holds the links back, and one the operator started does not", () => {
  // Both run Claude in a terminal with no folder of their own. Only the one discovery saw beneath
  // a Mission Control launch home is ours to protect: the operator's own losing the links is the point.
  bundle.setSessionBundleSessions(() => [
    { id: "term:mission", agent: "claude", runtime: "terminal", state: "idle" },
    { id: "term:operator", agent: "claude", runtime: "terminal", state: "idle" },
  ]);
  bundle.bindSessionBundleSighting(join(home, "launch-home-pre-flag"), "term:mission");
  flag(true);
  reconcileSkills();
  assert.deepEqual(entries(folders.claude), ["mission-alpha", "mission-beta"], "kept for the session Mission Control started");

  bundle.setSessionBundleSessions(() => [{ id: "term:operator", agent: "claude", runtime: "terminal", state: "idle" }]);
  reconcileSkills();
  assert.deepEqual(entries(folders.claude), [], "the operator's own session holds nothing back");
});

test("a session with its own folder holds nothing back", () => {
  flag(true);
  bundle.setSessionBundleSessions(() => [{ id: "sdk:own", agent: "claude", runtime: "sdk", state: "working" }]);
  embeddedBundle("sdk:own");
  reconcileSkills();
  assert.deepEqual(heldBy("sdk:own"), ["alpha", "beta"], "its folder took the skills over");
  for (const folder of FILLED) assert.deepEqual(entries(folder), []);
  assert.equal(skillsConfig.globalSkillRetirementWaitsOnSessions(), false);
});

test("a recent session folder with no readable manifest keeps the links until it is settled", (t) => {
  t.mock.method(console, "error", () => {});
  flag(true);
  // A folder the duplicate rule left empty because the links delivered, whose manifest then can't
  // be read: the pass can't bring it up to date, so the links it counts on must stay.
  const made = embeddedBundle("live-unreadable-manifest");
  writeFileSync(join(made.dir, "manifest.json"), "{ not json");
  const result = reconcileSkills();
  for (const folder of FILLED) assert.deepEqual(entries(folder), ["mission-alpha", "mission-beta"], `${folder} kept its links`);
  assert.ok(result.problems.some((p) => p.startsWith("kept Mission Control's skill links in ")), "the deferral is reported");
  assert.equal(notice.globalSkillCleanupNotice(), null, "nothing was removed, so there is no notice");

  // Gone (the sweep removes it once its grace ends): the next pass removes the links.
  rmSync(made.dir, { recursive: true, force: true });
  reconcileSkills();
  for (const folder of FILLED) assert.deepEqual(entries(folder), []);
});

test("a refusal whose restoration fails is logged, and the next refusal tries again without a second notice", (t) => {
  const logged = t.mock.method(console, "error", () => {});
  flag(true);
  reconcileSkills();
  for (const folder of FILLED) assert.deepEqual(entries(folder), []);
  raised = [];
  const reason = "codex did not accept the session skill folder: method not found";

  // Codex's folder can't be written, so the restoring reconcile reports a problem.
  chmodSync(folders.codex, 0o555);
  try {
    assert.equal(delivery.refusedSessionSkills("codex", "codex:sdk:first", reason, []), null);
  } finally {
    chmodSync(folders.codex, 0o755);
  }
  assert.deepEqual(entries(folders.codex), [], "the restoration failed");
  assert.ok(
    logged.mock.calls.some((call) => String(call.arguments[0]).startsWith("[skills] writing the global skill links back after a refused session folder: ")),
    "the restoration's problem is logged",
  );
  assert.equal(raised.length, 1, "the operator is still told about the refusal");

  // Writable again: the next refusal retries the restoration, and raises nothing more.
  assert.equal(delivery.refusedSessionSkills("codex", "codex:sdk:second", reason, []), null);
  assert.deepEqual(entries(folders.codex), ["mission-alpha", "mission-beta"]);
  assert.equal(raised.length, 1);
});

test("a refusal while the links are still written changes nothing and raises no notice", (t) => {
  t.mock.method(console, "error", () => {});
  // Preview off: every folder holds the links already.
  const reason = "codex did not accept the session skill folder: method not found";
  assert.equal(delivery.refusedSessionSkills("codex", "codex:sdk:off", reason, []), null);
  assert.deepEqual(raised, []);
  assert.deepEqual(entries(folders.codex), ["mission-alpha", "mission-beta"]);
});

test("the global switch writes the links back, and turning it off copies them into live sessions first", () => {
  flag(true);
  reconcileSkills();
  embeddedBundle("live-2");
  assert.deepEqual(heldBy("live-2"), ["alpha", "beta"]);

  const on = applySkillsConfig({ globalInstall: true });
  assert.deepEqual(on.refused, []);
  assert.equal(on.config.globalInstall, true);
  for (const dir of FILLED) assert.deepEqual(entries(dir), ["mission-alpha", "mission-beta"], dir);
  assert.deepEqual(heldBy("live-2"), [], "the links deliver now, so the session does not load them twice");

  const off = applySkillsConfig({ globalInstall: false });
  assert.deepEqual(off.refused, []);
  for (const dir of FILLED) assert.deepEqual(entries(dir), [], dir);
  assert.deepEqual(heldBy("live-2"), ["alpha", "beta"]);
});

test("the first removal raises one notice naming the folders and the switch, and never again", () => {
  flag(true);
  reconcileSkills();
  assert.equal(raised.length, 1);
  const [only] = raised;
  assert.equal(only?.title, "Mission Control skills are no longer installed globally");
  for (const dir of FILLED) assert.ok(only?.body.includes(dir), `names ${dir}`);
  assert.ok(only?.body.includes("`mission-alpha`"));
  assert.ok(only?.body.includes("Also install for sessions Mission Control didn't start"));
  const stored = notice.globalSkillCleanupNotice();
  assert.ok(stored && stored.deliveredAt !== null);

  applySkillsConfig({ globalInstall: true });
  applySkillsConfig({ globalInstall: false });
  flag(false);
  reconcileSkills();
  flag(true);
  reconcileSkills();
  assert.equal(raised.length, 1, "a later removal says nothing");
});

test("a removal before the inbox owner is ready is raised when it registers, and a refusal keeps it pending", () => {
  notice.setGlobalSkillCleanupNoticeSink(null);
  flag(true);
  reconcileSkills();
  assert.equal(notice.globalSkillCleanupNotice()?.deliveredAt, null);

  notice.setGlobalSkillCleanupNoticeSink(() => false);
  assert.equal(notice.globalSkillCleanupNotice()?.deliveredAt, null, "not raised, so still owed");

  notice.setGlobalSkillCleanupNoticeSink((text) => {
    raised.push(text);
    return true;
  });
  assert.equal(raised.length, 1);
  assert.notEqual(notice.globalSkillCleanupNotice()?.deliveredAt, null);
  notice.deliverPendingGlobalSkillCleanupNotice();
  assert.equal(raised.length, 1);
});

test("the Skills panel rows say how each visible harness gets the skills, and nothing while the preview is off", () => {
  assert.equal(delivery.skillDeliveryRows({ flag: () => false, globalInstall: () => false }, false), null);
  const rows = delivery.skillDeliveryRows({ flag: () => true, globalInstall: () => false }, false);
  assert.deepEqual(rows, [
    { agent: "claude", session: true, global: false },
    { agent: "codex", session: true, global: false },
    { agent: "pi", session: true, global: false },
  ]);
  const switched = delivery.skillDeliveryRows({ flag: () => true, globalInstall: () => true }, true);
  assert.ok(switched?.every((row) => row.session && row.global));
  assert.ok(switched?.some((row) => row.agent === "gemini"), "a preview harness is listed while its flag is on");
});
