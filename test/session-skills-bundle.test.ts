import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type { Catalog } from "../src/server/skills/catalog.ts";
import type { SkillsConfig } from "../src/shared/skills-config.ts";
import { tempDir } from "./temp-root.mjs";
import { mkSession } from "./helpers/session-fixture.ts";

// The session skill bundle runs against a REAL state home, catalog and global skills folder:
// what it promises is about copies, renames, links and folders that come and go, and a mocked
// filesystem would assert the mock.

const home = tempDir("mission-session-skills-");
const catalogDir = join(home, "catalog");
const claudeGlobal = join(home, "claude-skills");
const claudeConfigDir = join(home, "claude-config");
process.env.MISSION_HOME = home;
process.env.FLEET_SKILLS_DIR = catalogDir;
process.env.CLAUDE_SKILLS_DIR = claudeGlobal;
process.env.CLAUDE_CONFIG_DIR = claudeConfigDir;

const bundle = await import("../src/server/skills/session-bundle.ts");
const delivery = await import("../src/server/skills/delivery.ts");
const invoke = await import("../src/server/skills/invoke.ts");
const { setSkillsConfig, reconcileSkills } = await import("../src/server/skills/config.ts");
const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
const { resetClaudeSessionSkillsTrust, trustClaudeSessionSkillsRoot } = await import("../src/server/harness/claude/session-skills-trust.ts");
const { SESSION_SCOPED_SKILLS_FLAG_ID } = await import("../src/shared/feature-flag-registry.ts");
const { HARNESS_CAPABILITIES } = await import("../src/shared/harness-capabilities.ts");
const { AGENT_TYPES } = await import("../src/shared/types.ts");

// Every harness has declared its slot by now; read from the table, so a harness added without one
// is held to the no-slot rules below without editing these tests.
const UNSLOTTED = AGENT_TYPES.filter((agent) => HARNESS_CAPABILITIES[agent].sessionSkills === null);

const { closeDb } = await import("../src/server/db.ts");
after(() => {
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

const IDS = ["alpha", "beta", "pull-request"];

function writeSkill(id: string, body = `Say ${id}.`): void {
  mkdirSync(join(catalogDir, id), { recursive: true });
  writeFileSync(
    join(catalogDir, id, "SKILL.md"),
    `---\nname: ${id}\ndescription: ${id} skill\nmetadata:\n  mission:\n    category: c\n    enforcement: triggered\n---\n${body}\n`,
  );
}

function catalog(): Catalog {
  return {
    readable: true,
    skills: IDS.map((id) => ({ id, name: id, description: `${id} skill`, category: "c", enforcement: "triggered" as const })),
    present: new Set(IDS),
    problems: [],
  };
}

function cfg(over: Partial<SkillsConfig> = {}): SkillsConfig {
  return {
    enabled: true, alwaysDraftPr: false, pullRequestSkillMarkdown: null, commitPlanHtml: false, planStorage: "repository", grillFirstKinds: [],
    defaultSkillEnabled: true, globalInstall: false, skills: {}, generation: 4, generationAt: 0, ...over,
  };
}

function launchHome(): string {
  const path = join(home, "launch-homes", `h-${Math.random().toString(36).slice(2)}`);
  mkdirSync(path, { recursive: true });
  return path;
}

function heldIn(root: string): string[] {
  const dir = join(root, ".claude", "skills");
  return existsSync(dir) ? readdirSync(dir).sort() : [];
}

function flag(enabled: boolean): void {
  const result = applyFeatureFlagIntent({ kind: "flag", id: SESSION_SCOPED_SKILLS_FLAG_ID, enabled });
  assert.equal(result.ok, true);
}

beforeEach(() => {
  rmSync(join(home, "session-skills"), { recursive: true, force: true });
  rmSync(claudeGlobal, { recursive: true, force: true });
  rmSync(claudeConfigDir, { recursive: true, force: true });
  mkdirSync(claudeGlobal, { recursive: true });
  for (const id of IDS) writeSkill(id);
  bundle.resetSessionBundleState();
  resetClaudeSessionSkillsTrust();
  flag(false);
});

test("a bundle holds copies of the enabled skills in Claude's layout, with a manifest", () => {
  const made = bundle.materializeSessionBundle({
    agent: "claude",
    owner: { kind: "launch-home", path: launchHome() },
    config: cfg({ skills: { beta: false } }),
    catalog: catalog(),
  });
  assert.ok(made);
  assert.equal(made.root, join(made.dir, "claude"));
  assert.ok(made.dir.startsWith(join(home, "session-skills")), "the bundle lives under the state home");
  assert.deepEqual(heldIn(made.root), ["mission-alpha", "mission-pull-request"]);
  assert.deepEqual(made.manifest.skills, ["alpha", "pull-request"]);
  assert.equal(made.manifest.generation, 4);

  // Copies, not links: editing the session's copy cannot reach the catalog.
  const copy = join(made.root, ".claude", "skills", "mission-alpha", "SKILL.md");
  assert.equal(statSync(join(made.root, ".claude", "skills", "mission-alpha")).isDirectory(), true);
  writeFileSync(copy, "edited by a session");
  assert.match(readFileSync(join(catalogDir, "alpha", "SKILL.md"), "utf8"), /Say alpha/);

  const manifest = JSON.parse(readFileSync(join(made.dir, "manifest.json"), "utf8"));
  assert.deepEqual(manifest.skills, ["alpha", "pull-request"]);
  assert.equal(manifest.generation, 4);
});

test("personal pull request writing refuses an old native copy until the bundle refreshes", () => {
  setSkillsConfig({ enabled: true, skills: { "pull-request": true } });
  const session = mkSession({ id: "sdk:writing-copy", agent: "claude" });
  const input = {
    agent: session.agent, owner: { kind: "session" as const, sessionId: session.id },
    config: cfg(), catalog: catalog(),
  };
  assert.ok(bundle.materializeSessionBundle(input));
  assert.equal(invoke.pullRequestWrapperProblem(session), null);
  writeSkill("pull-request", "Use the version 1 scoped reader.");
  assert.match(invoke.pullRequestWrapperProblem(session)!, /Refresh or restart/);
  assert.ok(bundle.materializeSessionBundle(input));
  assert.equal(invoke.pullRequestWrapperProblem(session), null);
});

test("the duplicate rule leaves out a skill one of our live global links already delivers", () => {
  symlinkSync(join(catalogDir, "alpha"), join(claudeGlobal, "mission-alpha"), "dir");
  // A dangling link delivers nothing, so the bundle carries that skill itself.
  symlinkSync(join(home, "gone"), join(claudeGlobal, "mission-beta"), "dir");
  // Somebody's own directory under our prefix is not one of our links.
  mkdirSync(join(claudeGlobal, "mission-pull-request"));
  const made = bundle.materializeSessionBundle({
    agent: "claude", owner: { kind: "launch-home", path: launchHome() }, config: cfg(), catalog: catalog(),
  });
  assert.deepEqual(made?.manifest.skills, ["beta", "pull-request"]);
  assert.equal(bundle.globalLinkDelivers("claude", "alpha"), true);
  assert.equal(bundle.globalLinkDelivers("claude", "beta"), false);
});

test("a global link delivers only when it points at this build's copy of the skill and that holds SKILL.md", () => {
  // Somewhere else, even a folder that looks like a skill: not ours to count.
  const elsewhere = join(home, "elsewhere", "alpha");
  mkdirSync(elsewhere, { recursive: true });
  writeFileSync(join(elsewhere, "SKILL.md"), "---\nname: alpha\n---\n");
  symlinkSync(elsewhere, join(claudeGlobal, "mission-alpha"), "dir");
  // The right target, emptied after the link was made: nothing to load.
  rmSync(join(catalogDir, "beta", "SKILL.md"));
  symlinkSync(join(catalogDir, "beta"), join(claudeGlobal, "fleet-beta"), "dir");
  // The right target, under the legacy prefix: delivers.
  symlinkSync(join(catalogDir, "pull-request"), join(claudeGlobal, "fleet-pull-request"), "dir");
  assert.equal(bundle.globalLinkDelivers("claude", "alpha"), false);
  assert.equal(bundle.globalLinkDelivers("claude", "beta"), false);
  assert.equal(bundle.globalLinkDelivers("claude", "pull-request"), true);
  const made = bundle.materializeSessionBundle({
    agent: "claude", owner: { kind: "launch-home", path: launchHome() }, config: cfg(), catalog: catalog(),
  })!;
  // alpha is copied in; pull-request is left to its link.
  assert.ok(made.manifest.skills.includes("alpha"));
  assert.ok(!made.manifest.skills.includes("pull-request"));
});

test("a link in a retiring folder does not count, so the bundle takes the skill over first", () => {
  symlinkSync(join(catalogDir, "alpha"), join(claudeGlobal, "mission-alpha"), "dir");
  bundle.markRetiringSkillFolders([claudeGlobal]);
  assert.equal(bundle.globalLinkDelivers("claude", "alpha"), false);
  const made = bundle.materializeSessionBundle({
    agent: "claude", owner: { kind: "launch-home", path: launchHome() }, config: cfg(), catalog: catalog(),
  });
  assert.deepEqual(made?.manifest.skills, IDS);
  bundle.clearRetiringSkillFolders([claudeGlobal]);
  assert.equal(bundle.globalLinkDelivers("claude", "alpha"), true);
});

test("a harness without a sessionSkills slot gets no bundle", () => {
  for (const agent of UNSLOTTED) {
    assert.equal(bundle.materializeSessionBundle({
      agent, owner: { kind: "launch-home", path: launchHome() }, config: cfg(), catalog: catalog(),
    }), null, agent);
  }
});

test("a toggle updates live bundles in place, stamps the generation, and leaves unchanged copies alone", () => {
  const made = bundle.materializeSessionBundle({
    agent: "claude", owner: { kind: "launch-home", path: launchHome() }, config: cfg(), catalog: catalog(),
  })!;
  const untouched = statSync(join(made.root, ".claude", "skills", "mission-pull-request")).ino;

  const off = bundle.updateLiveBundles(cfg({ skills: { alpha: false } }), catalog(), 5);
  assert.equal(off.changed, true);
  assert.deepEqual(heldIn(made.root), ["mission-beta", "mission-pull-request"]);
  assert.equal(statSync(join(made.root, ".claude", "skills", "mission-pull-request")).ino, untouched);
  const manifest = JSON.parse(readFileSync(join(made.dir, "manifest.json"), "utf8"));
  assert.deepEqual([manifest.skills, manifest.generation], [["beta", "pull-request"], 5]);

  // Nothing moved: nothing rewritten, generation kept.
  assert.equal(bundle.updateLiveBundles(cfg({ skills: { alpha: false } }), catalog(), 6).changed, false);
  assert.equal(JSON.parse(readFileSync(join(made.dir, "manifest.json"), "utf8")).generation, 5);

  // A catalog edit reaches the copy, published by rename with no staging left among the skills.
  writeSkill("beta", "Say beta, revised.");
  assert.equal(bundle.updateLiveBundles(cfg({ skills: { alpha: false } }), catalog(), 7).changed, true);
  assert.match(readFileSync(join(made.root, ".claude", "skills", "mission-beta", "SKILL.md"), "utf8"), /revised/);
  assert.deepEqual(heldIn(made.root), ["mission-beta", "mission-pull-request"]);
  assert.deepEqual(readdirSync(join(made.dir, ".staging")), []);

  // The master switch off empties it.
  bundle.updateLiveBundles(cfg({ enabled: false }), catalog(), 8);
  assert.deepEqual(heldIn(made.root), []);
});

test("an update that moved a copy still reports the change when the manifest cannot be recorded", (t) => {
  const made = bundle.materializeSessionBundle({
    agent: "claude", owner: { kind: "launch-home", path: launchHome() }, config: cfg(), catalog: catalog(),
  })!;
  // The bundle folder refuses new files, so the manifest's temp file cannot be written; the
  // skills folder beneath it still accepts the removal.
  chmodSync(made.dir, 0o500);
  t.after(() => chmodSync(made.dir, 0o700));
  const off = bundle.updateLiveBundles(cfg({ skills: { alpha: false } }), catalog(), 5);
  assert.equal(off.changed, true, "the removed copy still owes live sessions a reload");
  assert.deepEqual(heldIn(made.root), ["mission-beta", "mission-pull-request"]);
  assert.ok(off.problems.some((problem) => problem.includes("couldn't record the manifest")));
});

test("a dead bundle that cannot be removed does not hide another bundle's change", (t) => {
  const live = bundle.materializeSessionBundle({
    agent: "claude", owner: { kind: "launch-home", path: launchHome() }, config: cfg(), catalog: catalog(),
  })!;
  const goneHome = launchHome();
  const dead = bundle.materializeSessionBundle({
    agent: "claude", owner: { kind: "launch-home", path: goneHome }, config: cfg(), catalog: catalog(),
  })!;
  rmSync(goneHome, { recursive: true, force: true });
  // The root refuses the dead bundle's own removal; each bundle's contents stay writable.
  const root = join(home, "session-skills");
  chmodSync(root, 0o500);
  t.after(() => chmodSync(root, 0o700));
  const off = bundle.updateLiveBundles(cfg({ skills: { alpha: false } }), catalog(), 5);
  assert.equal(off.changed, true);
  assert.deepEqual(heldIn(live.root), ["mission-beta", "mission-pull-request"]);
  assert.ok(off.problems.some((problem) => problem.includes(`couldn't remove the session skill folder ${dead.dir}`)));
});

test("an unreadable catalog changes no live bundle", () => {
  const made = bundle.materializeSessionBundle({
    agent: "claude", owner: { kind: "launch-home", path: launchHome() }, config: cfg(), catalog: catalog(),
  })!;
  const result = bundle.updateLiveBundles(cfg(), { readable: false, skills: [], present: new Set(), problems: ["x"] }, 5);
  assert.equal(result.changed, false);
  assert.deepEqual(heldIn(made.root), ["mission-alpha", "mission-beta", "mission-pull-request"]);
});

test("a terminal bundle lives exactly as long as its launch home", () => {
  const owner = launchHome();
  const made = bundle.materializeSessionBundle({
    agent: "claude", owner: { kind: "launch-home", path: owner }, config: cfg(), catalog: catalog(),
  })!;
  assert.deepEqual(bundle.sweepSessionBundles(), []);
  rmSync(owner, { recursive: true });
  assert.deepEqual(bundle.sweepSessionBundles(), [made.key]);
  assert.equal(existsSync(made.dir), false);
});

test("an embedded bundle is keyed by its session, kept through the launch grace, and released on session_remove", () => {
  let live = false;
  bundle.setSessionBundleLiveness(() => live);
  const made = bundle.materializeSessionBundle({
    agent: "claude", owner: { kind: "session", sessionId: "sdk-abc" }, config: cfg(), catalog: catalog(), now: 1_000,
  })!;
  assert.equal(made.key, "sdk-abc");
  // Not registered yet, but inside the launch grace: the driver may still be starting.
  assert.deepEqual(bundle.sweepSessionBundles(1_000 + 1), []);
  live = true;
  assert.deepEqual(bundle.sweepSessionBundles(1_000 + bundle.SESSION_BUNDLE_LAUNCH_GRACE_MS + 1), []);
  assert.deepEqual(bundle.sessionBundleFor({ id: "sdk-abc" })?.skills, IDS);
  // Removed while the registry still holds it: kept.
  bundle.releaseSessionBundles("sdk-abc");
  assert.equal(existsSync(made.dir), true);
  live = false;
  bundle.releaseSessionBundles("sdk-abc");
  assert.equal(existsSync(made.dir), false);
});

test("a restarted daemon sweeps embedded bundles whose session is gone past the grace", () => {
  bundle.setSessionBundleLiveness(() => false);
  const made = bundle.materializeSessionBundle({
    agent: "claude", owner: { kind: "session", sessionId: "sdk-old" }, config: cfg(), catalog: catalog(), now: 1_000,
  })!;
  assert.deepEqual(bundle.sweepSessionBundles(1_000 + bundle.SESSION_BUNDLE_LAUNCH_GRACE_MS), [made.key]);
});

test("discovery ties a terminal session to its launch's bundle, after a restart too", () => {
  const owner = launchHome();
  bundle.materializeSessionBundle({
    agent: "claude", owner: { kind: "launch-home", path: owner }, config: cfg({ skills: { beta: false } }), catalog: catalog(),
  });
  assert.equal(bundle.sessionBundleFor({ id: "proc:tty:1:2" }), null);
  bundle.resetSessionBundleState(); // a new daemon: nothing in memory
  bundle.bindSessionBundleSighting(owner, "proc:tty:1:2");
  assert.deepEqual(bundle.sessionBundleFor({ id: "proc:tty:1:2" })?.skills, ["alpha", "pull-request"]);
  bundle.bindSessionBundleSighting(launchHome(), "proc:tty:3:4");
  assert.equal(bundle.sessionBundleFor({ id: "proc:tty:3:4" }), null);
});

test("the predicates: sessionDelivery reads the flag and slot only; globalDelivery also the switch", () => {
  const deps = (flagOn: boolean, globalInstall: boolean) => ({ flag: () => flagOn, globalInstall: () => globalInstall });
  for (const sw of [false, true]) {
    assert.equal(delivery.sessionDelivery("claude", deps(true, sw)), true);
    assert.equal(delivery.sessionDelivery("claude", deps(false, sw)), false);
    for (const agent of AGENT_TYPES.filter((a) => !UNSLOTTED.includes(a))) {
      assert.equal(delivery.sessionDelivery(agent, deps(true, sw)), true, agent);
      assert.equal(delivery.sessionDelivery(agent, deps(false, sw)), false, agent);
    }
    for (const agent of UNSLOTTED) {
      assert.equal(delivery.sessionDelivery(agent, deps(true, sw)), false, agent);
      // Only harnesses with a global skills directory can retain links without a session mechanism.
      assert.equal(delivery.globalDelivery(agent, deps(true, sw)), HARNESS_CAPABILITIES[agent].skills !== null, agent);
    }
  }
  assert.equal(delivery.globalDelivery("claude", deps(false, false)), true);
  assert.equal(delivery.globalDelivery("claude", deps(true, false)), false);
  assert.equal(delivery.globalDelivery("claude", deps(true, true)), true, "both hold with the switch on");
});

test("with the flag off a launch carries nothing and writes nothing", () => {
  const launch = delivery.prepareSessionSkills("claude", "terminal", { kind: "launch-home", path: launchHome() });
  assert.deepEqual(launch, { args: [], directory: null, skills: [], problems: [] });
  assert.equal(existsSync(join(home, "session-skills")), false);
  assert.equal(existsSync(join(claudeConfigDir, ".claude.json")), false);
});

test("with the flag on a terminal launch gets --add-dir and the bundle root is recorded as trusted", () => {
  flag(true);
  mkdirSync(claudeConfigDir, { recursive: true });
  const before = JSON.stringify({ numStartups: 3, projects: { "/somewhere": { hasTrustDialogAccepted: true } } }, null, 2);
  writeFileSync(join(claudeConfigDir, ".claude.json"), before);

  const terminal = delivery.prepareSessionSkills("claude", "terminal", { kind: "launch-home", path: launchHome() });
  assert.equal(terminal.args[0], "--add-dir");
  const root = terminal.args[1]!;
  assert.equal(root, realpathSync(root));
  assert.ok(root.endsWith(join("", "claude")));
  assert.deepEqual(heldIn(root), ["mission-alpha", "mission-beta", "mission-pull-request"]);

  const config = JSON.parse(readFileSync(join(claudeConfigDir, ".claude.json"), "utf8"));
  assert.equal(config.numStartups, 3, "the rest of Claude's config is preserved");
  assert.equal(config.projects["/somewhere"].hasTrustDialogAccepted, true);
  assert.equal(config.projects[realpathSync(join(home, "session-skills"))].hasTrustDialogAccepted, true);

  // The SDK path passes the folder as an option and needs no trust record.
  const sdk = delivery.prepareSessionSkills("claude", "sdk", { kind: "session", sessionId: "sdk-1" });
  assert.deepEqual(sdk.args, []);
  assert.equal(sdk.directory, realpathSync(join(home, "session-skills", "sdk-1", "claude")));

  // Not a harness with a slot: nothing.
  assert.deepEqual(delivery.prepareSessionSkills("codex", "terminal", { kind: "launch-home", path: launchHome() }).args, []);
});

test("a launch whose bundle cannot be written goes on with nothing, and says why", (t) => {
  flag(true);
  const errors = t.mock.method(console, "error", () => {});
  // A file where the bundle root belongs: every materialization below it fails.
  writeFileSync(join(home, "session-skills"), "not a folder");
  for (const [runtime, owner] of [
    ["terminal", { kind: "launch-home", path: launchHome() }],
    ["sdk", { kind: "session", sessionId: "sdk-unwritable" }],
  ] as const) {
    const launch = delivery.prepareSessionSkills("claude", runtime, owner);
    assert.deepEqual(launch.args, []);
    assert.equal(launch.directory, null);
    assert.equal(launch.problems.length, 1);
    assert.match(launch.problems[0]!, /couldn't prepare session skills for this claude launch/);
  }
  assert.equal(errors.mock.callCount(), 2, "each failure is logged");
  assert.equal(readFileSync(join(home, "session-skills"), "utf8"), "not a folder");
});

test("a terminal launch whose trust record cannot be written starts without its folder, and says why", (t) => {
  flag(true);
  const warnings = t.mock.method(console, "warn", () => {});
  // No Claude config yet: the record cannot be written, so handing over the folder would stop
  // an interactive launch on Claude's trust question. The launch carries nothing instead.
  const launch = delivery.prepareSessionSkills("claude", "terminal", { kind: "launch-home", path: launchHome() });
  assert.deepEqual(launch.args, []);
  assert.equal(launch.directory, null);
  assert.equal(launch.problems.length, 1);
  assert.match(launch.problems[0]!, /does not exist yet, so .* was not recorded as trusted; this launch starts without its session skill folder/);
  assert.equal(existsSync(join(claudeConfigDir, ".claude.json")), false);
  assert.ok(warnings.mock.calls.some(({ arguments: args }) => String(args[1]).includes("starts without its session skill folder")));
  // And nothing was written for it, so discovery has no manifest to bind and the live gate
  // cannot read skills this session never received as delivered.
  const root = join(home, "session-skills");
  assert.deepEqual(existsSync(root) ? readdirSync(root).filter((name) => name.startsWith("launch-")) : [], []);
  // The SDK delivery needs no trust record, so the same missing config costs it nothing.
  const sdk = delivery.prepareSessionSkills("claude", "sdk", { kind: "session", sessionId: "sdk-no-config" });
  assert.equal(sdk.directory, realpathSync(join(home, "session-skills", "sdk-no-config", "claude")));
  assert.deepEqual(sdk.problems, []);
});

test("after a trust failure the required-skill gate refuses a skill no global link delivers", (t) => {
  flag(true);
  t.mock.method(console, "warn", () => {});
  setSkillsConfig({ enabled: true, skills: { "pull-request": true } });
  // No Claude config, so the terminal launch carries no folder; no global link for pull-request.
  const owner = launchHome();
  const launch = delivery.prepareSessionSkills("claude", "terminal", { kind: "launch-home", path: owner });
  assert.deepEqual(launch.args, []);
  // Discovery's first sighting of the agent beneath that launch home binds nothing.
  bundle.bindSessionBundleSighting(owner, "proc:trust-failed");
  assert.equal(bundle.sessionBundleFor({ id: "proc:trust-failed" }), null);
  const session = mkSession({ id: "proc:trust-failed", agent: "claude", startedAt: Date.now() });
  const refused = invoke.requiredSkillCommand(session, "pull-request");
  assert.equal(refused.ok, false);
  assert.match(refused.ok ? "" : refused.message, /neither in its own skill folder nor from a global link/);
  // And the launch-time check refuses to start a launch that requires it.
  assert.match(delivery.undeliveredSkillProblem("claude", launch, ["pull-request"]) ?? "",
    /requires the pull-request skill, but its session skill folder could not be delivered \(.*not recorded as trusted.*\) and no global link provides it/);
});

test("the launch-time delivery check: bundle or global link satisfies it, the flag off asks nothing", () => {
  const nothing = { args: [], directory: null, skills: [], problems: ["it failed"] };
  // Flag off: the launch gate already required the machine-wide link.
  assert.equal(delivery.undeliveredSkillProblem("claude", nothing, ["alpha"]), null);
  flag(true);
  assert.equal(delivery.undeliveredSkillProblem("claude", nothing, []), null);
  assert.match(delivery.undeliveredSkillProblem("claude", nothing, ["alpha", "beta"]) ?? "", /requires the alpha, beta skills/);
  // The delivered bundle holds it.
  assert.equal(delivery.undeliveredSkillProblem("claude", { ...nothing, args: ["--add-dir", "/x"], skills: ["alpha"] }, ["alpha"]), null);
  // One of our global links delivers it.
  symlinkSync(join(catalogDir, "beta"), join(claudeGlobal, "mission-beta"), "dir");
  assert.equal(delivery.undeliveredSkillProblem("claude", nothing, ["beta"]), null);
});

test("trust is recorded in the config the launched Claude reads, even when the agent environment forwards it", async (t) => {
  const { claudeLaunchConfigPath } = await import("../src/server/harness/claude/session-skills-trust.ts");
  const { saveAgentEnvironment } = await import("../src/server/agent-environment.ts");
  const daemonPath = join(claudeConfigDir, ".claude.json");
  // Not forwarded: the daemon's own location, as before.
  assert.deepEqual(await claudeLaunchConfigPath(async () => ({ saved: false })), { configPath: daemonPath });
  // Forwarded with a login-shell value the daemon does not have: that location.
  const forwarded = join(home, "forwarded-claude");
  assert.deepEqual(await claudeLaunchConfigPath(async () => ({ saved: true, value: forwarded })),
    { configPath: join(forwarded, ".claude.json") });
  // Forwarded but unreadable: never a guess.
  const unread = await claudeLaunchConfigPath(async () => ({ saved: true, value: null, unread: true }));
  assert.ok("problem" in unread && /login shell could not be read/.test(unread.problem));

  // Through the real selection: the daemon has CLAUDE_CONFIG_DIR here, and a launch resolves the
  // saved name to the daemon's value first, so the target is the daemon's config.
  saveAgentEnvironment(["CLAUDE_CONFIG_DIR"]);
  t.after(() => saveAgentEnvironment([]));
  flag(true);
  assert.deepEqual(await delivery.sessionSkillsTrustTarget("claude", "terminal", { forwardsAgentEnvironment: true }), { configPath: daemonPath });
  assert.equal(await delivery.sessionSkillsTrustTarget("claude", "sdk", { forwardsAgentEnvironment: true }), null, "the SDK needs no record");

  // The launch records trust where the target says, and nowhere else.
  mkdirSync(forwarded, { recursive: true });
  writeFileSync(join(forwarded, ".claude.json"), "{}");
  const launch = delivery.prepareSessionSkills("claude", "terminal", { kind: "launch-home", path: launchHome() },
    { trustTarget: { configPath: join(forwarded, ".claude.json") } });
  assert.equal(launch.args[0], "--add-dir");
  const recorded = JSON.parse(readFileSync(join(forwarded, ".claude.json"), "utf8"));
  assert.equal(recorded.projects[realpathSync(join(home, "session-skills"))].hasTrustDialogAccepted, true);
  assert.equal(existsSync(daemonPath), false);
  // An unknown target carries nothing, as any trust failure does.
  t.mock.method(console, "warn", () => {});
  const unknown = delivery.prepareSessionSkills("claude", "terminal", { kind: "launch-home", path: launchHome() },
    { trustTarget: { problem: "unknown config" } });
  assert.deepEqual([unknown.args, unknown.problems], [[], ["unknown config; this launch starts without its session skill folder"]]);
});

test("a launch that does not forward the agent environment trusts the default config, whatever the selection says", async (t) => {
  const { saveAgentEnvironment } = await import("../src/server/agent-environment.ts");
  const { resumeContext } = await import("../src/server/resume-context.ts");
  const { homedir } = await import("node:os");
  // The selection forwards CLAUDE_CONFIG_DIR, the daemon does not have it, and the login shell
  // cannot be read, so a forwarding launch cannot know its agent's config.
  const saved = { config: process.env.CLAUDE_CONFIG_DIR, shell: process.env.SHELL };
  delete process.env.CLAUDE_CONFIG_DIR;
  const failing = join(home, "failing-shell");
  writeFileSync(failing, "#!/bin/sh\nexit 1\n", { mode: 0o700 });
  process.env.SHELL = failing;
  saveAgentEnvironment(["CLAUDE_CONFIG_DIR"]);
  t.after(() => {
    saveAgentEnvironment([]);
    process.env.CLAUDE_CONFIG_DIR = saved.config;
    if (saved.shell === undefined) delete process.env.SHELL; else process.env.SHELL = saved.shell;
  });
  t.mock.method(console, "warn", () => {});
  flag(true);
  const forwarded = await delivery.sessionSkillsTrustTarget("claude", "terminal", { forwardsAgentEnvironment: true });
  assert.ok(forwarded && "problem" in forwarded && /login shell could not be read/.test(forwarded.problem));
  // Not forwarded (an unmanaged or resident launch): the pane's default location.
  assert.deepEqual(await delivery.sessionSkillsTrustTarget("claude", "terminal", { forwardsAgentEnvironment: false }),
    { configPath: join(homedir(), ".claude.json") });

  // The resume context makes the same decision its environment resolver does.
  const source = { id: "terminal-source", agentSessionId: "native", agent: "claude", cwd: home, runtime: "terminal", permissionMode: null } as const;
  assert.equal(resumeContext(source, null, false, false).forwardsAgentEnvironment, false, "unmanaged: nothing forwarded");
  assert.equal(resumeContext(source, null, false, false, true).forwardsAgentEnvironment, true, "managed: forwarded");
});

test("the trust writer: missing config, already trusted, unreadable config, memo, and the test-runner refusal", () => {
  const root = join(home, "session-skills");
  mkdirSync(claudeConfigDir, { recursive: true });
  const configPath = join(claudeConfigDir, ".claude.json");

  // Missing: a problem, and nothing is created.
  assert.match(trustClaudeSessionSkillsRoot(root, configPath) ?? "", /does not exist yet/);
  assert.equal(existsSync(configPath), false);

  // Already trusted: no rewrite, so the file keeps its bytes and its inode.
  mkdirSync(root, { recursive: true });
  const key = realpathSync(root);
  const trustedText = JSON.stringify({ projects: { [key]: { hasTrustDialogAccepted: true } }, keep: 1 }, null, 4);
  writeFileSync(configPath, trustedText);
  const inode = statSync(configPath).ino;
  assert.equal(trustClaudeSessionSkillsRoot(root, configPath), null);
  assert.equal(readFileSync(configPath, "utf8"), trustedText);
  assert.equal(statSync(configPath).ino, inode);

  // Memoized per process: once recorded, a later call does not touch the file again.
  writeFileSync(configPath, "{}");
  assert.equal(trustClaudeSessionSkillsRoot(root, configPath), null);
  assert.equal(readFileSync(configPath, "utf8"), "{}");
  resetClaudeSessionSkillsTrust();

  // Unreadable (a folder where the file belongs): a problem, and the folder is left as it was.
  const unreadable = join(claudeConfigDir, "unreadable.json");
  mkdirSync(unreadable);
  assert.match(trustClaudeSessionSkillsRoot(root, unreadable) ?? "", /couldn't record .* as a trusted Claude folder in .*unreadable\.json/);
  assert.deepEqual(readdirSync(unreadable), []);

  // Under the test runner a config outside the temp dir is refused before it is read.
  const outside = join(process.cwd(), "never-written-claude-config", ".claude.json");
  assert.match(trustClaudeSessionSkillsRoot(root, outside) ?? "", /refusing to record Claude folder trust/);
  assert.equal(existsSync(dirname(outside)), false);
});

test("the launch gate answers from the catalog under session delivery", () => {
  // No global link exists at all, which the shipped gate would refuse.
  assert.match(invoke.launchInstallProblem("claude", "pull-request") ?? "", /isn't installed/);
  flag(true);
  assert.equal(invoke.launchInstallProblem("claude", "pull-request"), null);
  assert.match(invoke.launchInstallProblem("claude", "missing-skill") ?? "", /unavailable in this build/);
});

test("the live-session gate accepts the bundle or a global link, and refuses only when neither delivers", () => {
  flag(true);
  bundle.setSessionBundleLiveness(() => true);
  // In the manifest.
  bundle.materializeSessionBundle({
    agent: "claude", owner: { kind: "session", sessionId: "sdk-in-bundle" }, config: cfg(), catalog: catalog(),
  });
  assert.equal(invoke.liveSessionInstallProblem({ id: "sdk-in-bundle", agent: "claude" }, "pull-request"), null);

  // Not in the manifest, because a global link delivers it: accepted.
  symlinkSync(join(catalogDir, "pull-request"), join(claudeGlobal, "mission-pull-request"), "dir");
  const linked = bundle.materializeSessionBundle({
    agent: "claude", owner: { kind: "session", sessionId: "sdk-linked" }, config: cfg(), catalog: catalog(),
  })!;
  assert.equal(linked.manifest.skills.includes("pull-request"), false);
  assert.equal(invoke.liveSessionInstallProblem({ id: "sdk-linked", agent: "claude" }, "pull-request"), null);

  // In neither: refused.
  rmSync(join(claudeGlobal, "mission-pull-request"));
  assert.match(
    invoke.liveSessionInstallProblem({ id: "sdk-linked", agent: "claude" }, "pull-request") ?? "",
    /neither in its own skill folder nor from a global link/,
  );

  // And through the whole ladder: a started-current session with the skill in its bundle.
  setSkillsConfig({ enabled: true, skills: { "pull-request": true } });
  const session = mkSession({ id: "sdk-in-bundle", agent: "claude", startedAt: Date.now() });
  assert.deepEqual(invoke.requiredSkillCommand(session, "pull-request"), { ok: true, command: "/pull-request" });
});

test("with the flag off and no bundle, the live gate is the machine-wide check it always was", () => {
  assert.match(invoke.liveSessionInstallProblem({ id: "proc:x", agent: "claude" }, "pull-request") ?? "", /isn't installed/);
  symlinkSync(join(catalogDir, "pull-request"), join(claudeGlobal, "mission-pull-request"), "dir");
  assert.equal(invoke.liveSessionInstallProblem({ id: "proc:x", agent: "claude" }, "pull-request"), null);
});

test("a change that moves only a bundle still bumps the generation, so live sessions are owed a reload", () => {
  // The patch type has no generation fields; the merge parses the whole stored config, so seed them here.
  setSkillsConfig({ enabled: true, defaultSkillEnabled: true, globalInstall: false, skills: {}, generation: 10, generationAt: 1 } as Parameters<typeof setSkillsConfig>[0]);
  // Global links for every skill, as the shipped reconciler keeps them.
  assert.equal(reconcileSkills(1).config.generation, 11);
  // Retiring, so the bundle carries copies while the links stay.
  bundle.markRetiringSkillFolders([claudeGlobal]);
  const made = bundle.materializeSessionBundle({
    agent: "claude", owner: { kind: "launch-home", path: launchHome() }, config: cfg(), catalog: catalog(),
  })!;
  assert.deepEqual(made.manifest.skills, IDS);
  // Nothing moved anywhere: no bump.
  assert.equal(reconcileSkills(2).config.generation, 11);
  // A catalog edit moves no link (links read through to the catalog) but does move the copy.
  writeSkill("alpha", "Say alpha, revised.");
  const after = reconcileSkills(3);
  assert.deepEqual([after.changed, after.config.generation], [false, 12]);
  assert.equal(JSON.parse(readFileSync(join(made.dir, "manifest.json"), "utf8")).generation, 12);
});
