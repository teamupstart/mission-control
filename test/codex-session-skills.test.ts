import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join, relative } from "node:path";
import type { Catalog } from "../src/server/skills/catalog.ts";
import type { SkillsConfig } from "../src/shared/skills-config.ts";
import { tempDir } from "./temp-root.mjs";

// Codex session skills (`HARNESS_CAPABILITIES.codex.sessionSkills`): the terminal's private
// `CODEX_HOME` overlay, the app-server's extra root folder, and the path mapping that keeps a
// terminal session's rollouts where discovery reads them. Run against a REAL state home, catalog,
// global skills folder and operator Codex home: the promises are about links, folders and what is
// never written, and a mocked filesystem would assert the mock.

const home = tempDir("mission-codex-session-skills-");
const catalogDir = join(home, "catalog");
const codexGlobal = join(home, "agents-skills");
const operator = join(home, "operator-codex");
process.env.MISSION_HOME = home;
process.env.FLEET_SKILLS_DIR = catalogDir;
process.env.CODEX_SKILLS_DIR = codexGlobal;
process.env.CODEX_HOME = operator;
delete process.env.CODEX_SQLITE_HOME;

const bundle = await import("../src/server/skills/session-bundle.ts");
const delivery = await import("../src/server/skills/delivery.ts");
const sessionHome = await import("../src/server/harness/codex/session-home.ts");
const residentHome = await import("../src/server/harness/codex/resident-home.ts");
const { setSkillsConfig } = await import("../src/server/skills/config.ts");
const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
const { SESSION_SCOPED_SKILLS_FLAG_ID } = await import("../src/shared/feature-flag-registry.ts");
const { HARNESS_CAPABILITIES } = await import("../src/shared/harness-capabilities.ts");

const { closeDb } = await import("../src/server/db.ts");
after(() => {
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

const IDS = ["alpha", "beta"];

function writeSkill(id: string): void {
  mkdirSync(join(catalogDir, id), { recursive: true });
  writeFileSync(
    join(catalogDir, id, "SKILL.md"),
    `---\nname: ${id}\ndescription: ${id} skill\nmetadata:\n  mission:\n    category: c\n    enforcement: triggered\n---\nSay ${id}.\n`,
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

function flag(enabled: boolean): void {
  assert.equal(applyFeatureFlagIntent({ kind: "flag", id: SESSION_SCOPED_SKILLS_FLAG_ID, enabled }).ok, true);
}

function launchHome(): string {
  const path = join(home, "launch-homes", `h-${Math.random().toString(36).slice(2)}`);
  mkdirSync(path, { recursive: true });
  return path;
}

/** An operator Codex home as Codex leaves one: config, auth, rollouts, databases and skills. */
function writeOperatorHome(options: { sessions?: boolean } = {}): void {
  rmSync(operator, { recursive: true, force: true });
  mkdirSync(join(operator, "skills", ".system", "openai-docs"), { recursive: true });
  writeFileSync(join(operator, "skills", ".system", "openai-docs", "SKILL.md"), "---\nname: openai-docs\n---\n");
  mkdirSync(join(operator, "skills", "mine"), { recursive: true });
  writeFileSync(join(operator, "skills", "mine", "SKILL.md"), "---\nname: mine\n---\n");
  // Named like one of ours: the copies own that name in the overlay.
  mkdirSync(join(operator, "skills", "mission-alpha"), { recursive: true });
  writeFileSync(join(operator, "skills", "mission-alpha", "SKILL.md"), "---\nname: alpha\n---\noperator's\n");
  writeFileSync(join(operator, "config.toml"), "model = \"gpt-5.6-sol\"\n[mcp_servers.kept]\ncommand = \"x\"\n");
  writeFileSync(join(operator, "auth.json"), "{\"tokens\":\"operator\"}\n");
  writeFileSync(join(operator, "state_5.sqlite"), "db");
  writeFileSync(join(operator, "history.jsonl"), "");
  if (options.sessions !== false) {
    mkdirSync(join(operator, "sessions", "2026", "12", "10"), { recursive: true });
    writeFileSync(join(operator, "sessions", "2026", "12", "10", "rollout-a.jsonl"), "{}\n");
  }
}

/** Every path under the operator home with its kind and bytes: what "never written" is checked against. */
function snapshot(dir: string): string[] {
  const out: string[] = [];
  const walk = (current: string): void => {
    for (const name of readdirSync(current).sort()) {
      const path = join(current, name);
      const stat = lstatSync(path);
      const rel = relative(dir, path);
      if (stat.isSymbolicLink()) out.push(`l ${rel} -> ${readlinkSync(path)}`);
      else if (stat.isDirectory()) {
        out.push(`d ${rel} ${stat.mtimeMs}`);
        walk(path);
      } else out.push(`f ${rel} ${stat.mtimeMs} ${readFileSync(path, "utf8")}`);
    }
  };
  walk(dir);
  return out;
}

beforeEach(() => {
  rmSync(join(home, "session-skills"), { recursive: true, force: true });
  rmSync(codexGlobal, { recursive: true, force: true });
  mkdirSync(codexGlobal, { recursive: true });
  for (const id of IDS) writeSkill(id);
  writeOperatorHome();
  bundle.resetSessionBundleState();
  delivery.forgetSessionSkillRefusals();
  flag(false);
});

test("Codex declares a delivery for every runtime, reading Codex's own global folder", () => {
  const spec = HARNESS_CAPABILITIES.codex.sessionSkills;
  assert.ok(spec);
  assert.deepEqual(spec.delivery.terminal, { kind: "home-overlay", overlay: "codex-home", liveReload: true });
  assert.deepEqual(spec.delivery.sdk, { kind: "app-server-roots", liveReload: true });
  // The overlay owns `skills`, so the copies must land in the folder Codex reads as `$CODEX_HOME/skills`.
  assert.deepEqual(spec.layout, { root: ["codex"], skills: ["skills"] });
  assert.deepEqual(bundle.globalSkillFoldersReadBy("codex"), [codexGlobal]);
});

test("the predicates now hold for Codex: session delivery with the flag, global links without it or with the switch", () => {
  const deps = (flagOn: boolean, globalInstall: boolean) => ({ flag: () => flagOn, globalInstall: () => globalInstall });
  assert.equal(delivery.sessionDelivery("codex", deps(true, false)), true);
  assert.equal(delivery.sessionDelivery("codex", deps(true, true)), true, "the switch never takes a session's bundle away");
  assert.equal(delivery.sessionDelivery("codex", deps(false, false)), false);
  assert.equal(delivery.globalDelivery("codex", deps(false, false)), true);
  assert.equal(delivery.globalDelivery("codex", deps(true, false)), false);
  assert.equal(delivery.globalDelivery("codex", deps(true, true)), true);
});

test("the overlay links every operator entry unchanged and makes skills a real folder", () => {
  const before = snapshot(operator);
  const made = bundle.materializeSessionBundle({
    agent: "codex", owner: { kind: "launch-home", path: launchHome() }, config: cfg(), catalog: catalog(),
  })!;
  const overlay = made.root;
  const env = sessionHome.prepareCodexSessionHome(overlay, { env: {}, operatorHome: operator });
  assert.deepEqual(env, { CODEX_HOME: overlay, CODEX_SQLITE_HOME: operator });

  for (const name of ["config.toml", "auth.json", "sessions", "state_5.sqlite", "history.jsonl"]) {
    assert.equal(lstatSync(join(overlay, name)).isSymbolicLink(), true, name);
    assert.equal(readlinkSync(join(overlay, name)), join(operator, name), name);
  }
  // Authentication and configuration read straight through, byte for byte.
  assert.equal(readFileSync(join(overlay, "auth.json"), "utf8"), "{\"tokens\":\"operator\"}\n");
  assert.match(readFileSync(join(overlay, "config.toml"), "utf8"), /mcp_servers\.kept/);

  const skills = join(overlay, "skills");
  assert.equal(lstatSync(skills).isDirectory(), true);
  assert.equal(lstatSync(skills).isSymbolicLink(), false);
  assert.equal(readlinkSync(join(skills, ".system")), join(operator, "skills", ".system"));
  assert.equal(readlinkSync(join(skills, "mine")), join(operator, "skills", "mine"));
  // The copies, real folders; the operator's same-named entry is not linked over them.
  assert.deepEqual(readdirSync(skills).sort(), [".system", "mine", "mission-alpha", "mission-beta"]);
  assert.equal(lstatSync(join(skills, "mission-alpha")).isSymbolicLink(), false);
  assert.match(readFileSync(join(skills, "mission-alpha", "SKILL.md"), "utf8"), /Say alpha\./);

  assert.deepEqual(snapshot(operator), before, "the operator's Codex home is never written");
});

test("the overlay refreshes: new operator entries are linked, gone ones unlinked, copies kept", () => {
  const made = bundle.materializeSessionBundle({
    agent: "codex", owner: { kind: "launch-home", path: launchHome() }, config: cfg(), catalog: catalog(),
  })!;
  sessionHome.prepareCodexSessionHome(made.root, { env: {}, operatorHome: operator });
  rmSync(join(operator, "history.jsonl"));
  rmSync(join(operator, "skills", "mine"), { recursive: true });
  writeFileSync(join(operator, "models_cache.json"), "{}");
  mkdirSync(join(operator, "skills", "theirs"));
  sessionHome.prepareCodexSessionHome(made.root, { env: {}, operatorHome: operator });
  assert.equal(existsSync(join(made.root, "history.jsonl")), false);
  assert.equal(readlinkSync(join(made.root, "models_cache.json")), join(operator, "models_cache.json"));
  assert.deepEqual(readdirSync(join(made.root, "skills")).sort(), [".system", "mission-alpha", "mission-beta", "theirs"]);
});

test("a Codex home with no sessions folder gets an empty one, and nothing else changes", () => {
  writeOperatorHome({ sessions: false });
  const before = snapshot(operator);
  const made = bundle.materializeSessionBundle({
    agent: "codex", owner: { kind: "launch-home", path: launchHome() }, config: cfg(), catalog: catalog(),
  })!;
  sessionHome.prepareCodexSessionHome(made.root, { env: {}, operatorHome: operator });
  assert.deepEqual(readdirSync(join(operator, "sessions")), []);
  assert.equal(readlinkSync(join(made.root, "sessions")), join(operator, "sessions"));
  // Everything that was there is exactly as it was; the empty folder is the only addition.
  const after = snapshot(operator).filter((entry) => !entry.startsWith("d sessions "));
  assert.deepEqual(after, before);
  // A second launch finds the folder there and leaves it as it is.
  writeFileSync(join(operator, "sessions", "rollout-b.jsonl"), "{}\n");
  const again = bundle.materializeSessionBundle({
    agent: "codex", owner: { kind: "launch-home", path: launchHome() }, config: cfg(), catalog: catalog(),
  })!;
  sessionHome.prepareCodexSessionHome(again.root, { env: {}, operatorHome: operator });
  assert.deepEqual(readdirSync(join(operator, "sessions")), ["rollout-b.jsonl"]);
});

test("a machine with no Codex home gets an empty one with an empty sessions folder, and its overlay", () => {
  rmSync(operator, { recursive: true, force: true });
  const made = bundle.materializeSessionBundle({
    agent: "codex", owner: { kind: "launch-home", path: launchHome() }, config: cfg(), catalog: catalog(),
  })!;
  const env = sessionHome.prepareCodexSessionHome(made.root, { env: {}, operatorHome: operator });
  assert.equal(env.CODEX_HOME, made.root);
  assert.deepEqual(readdirSync(operator), ["sessions"]);
  assert.deepEqual(readdirSync(join(operator, "sessions")), []);
  assert.equal(readlinkSync(join(made.root, "sessions")), join(operator, "sessions"));
  assert.deepEqual(readdirSync(join(made.root, "skills")).sort(), ["mission-alpha", "mission-beta"]);
});

test("a Codex home whose parent folder is missing gets no overlay, and nothing is created", () => {
  rmSync(operator, { recursive: true, force: true });
  const nested = join(operator, "not-there", "codex");
  const made = bundle.materializeSessionBundle({
    agent: "codex", owner: { kind: "launch-home", path: launchHome() }, config: cfg(), catalog: catalog(),
  })!;
  assert.throws(() => sessionHome.prepareCodexSessionHome(made.root, { env: {}, operatorHome: nested }),
    /would hold the Codex home .* does not exist/);
  assert.equal(existsSync(operator), false);
  assert.equal(existsSync(join(made.root, "config.toml")), false, "nothing is linked before the check");
});

test("a sessions entry that is not a folder gets no overlay, and nothing is changed", () => {
  writeOperatorHome({ sessions: false });
  writeFileSync(join(operator, "sessions"), "not a folder");
  const before = snapshot(operator);
  const made = bundle.materializeSessionBundle({
    agent: "codex", owner: { kind: "launch-home", path: launchHome() }, config: cfg(), catalog: catalog(),
  })!;
  assert.throws(() => sessionHome.prepareCodexSessionHome(made.root, { env: {}, operatorHome: operator }), /EEXIST|ENOTDIR/);
  assert.equal(existsSync(join(made.root, "config.toml")), false, "nothing is linked before the check");
  assert.deepEqual(snapshot(operator), before);
});

test("a daemon's own CODEX_SQLITE_HOME is passed on rather than replaced", () => {
  const made = bundle.materializeSessionBundle({
    agent: "codex", owner: { kind: "launch-home", path: launchHome() }, config: cfg(), catalog: catalog(),
  })!;
  const env = sessionHome.prepareCodexSessionHome(made.root, { env: { CODEX_SQLITE_HOME: "/elsewhere" }, operatorHome: operator });
  assert.equal(env.CODEX_SQLITE_HOME, "/elsewhere");
});

test("the resident overlay keeps its own config and links everything else, as before", () => {
  const overlay = join(home, "resident-overlay");
  rmSync(overlay, { recursive: true, force: true });
  const config = residentHome.prepareResidentCodexHome({ overlay, entries: [], operatorHome: operator });
  assert.equal(lstatSync(config).isSymbolicLink(), false);
  assert.doesNotMatch(readFileSync(config, "utf8"), /mcp_servers/);
  // Unlike the session mode, `skills` is linked whole.
  assert.equal(readlinkSync(join(overlay, "skills")), join(operator, "skills"));
  assert.equal(readlinkSync(join(overlay, "auth.json")), join(operator, "auth.json"));
});

test("a rollout path reported through a session's private home maps to the operator's home", () => {
  const root = bundle.sessionSkillsRoot();
  const rollout = join("sessions", "2026", "12", "10", "rollout-2026-12-10T10-00-00-abc.jsonl");
  assert.equal(
    sessionHome.operatorPathFromCodexSessionHome(join(root, "launch-1234", "codex", rollout), { operatorHome: operator }),
    join(operator, rollout),
  );
  mkdirSync(root, { recursive: true });
  // The spelling Codex reports when the overlay was handed over by its real path.
  assert.equal(
    sessionHome.operatorPathFromCodexSessionHome(join(realpathSync(root), "launch-1234", "codex", rollout), { operatorHome: operator }),
    join(operator, rollout),
  );
  // Anything else is left as it was: an operator path, another harness's, nothing at all.
  assert.equal(sessionHome.operatorPathFromCodexSessionHome(join(operator, rollout)), join(operator, rollout));
  assert.equal(sessionHome.operatorPathFromCodexSessionHome("/Users/x/.claude/projects/p/s.jsonl"), "/Users/x/.claude/projects/p/s.jsonl");
  assert.equal(sessionHome.operatorPathFromCodexSessionHome(null), null);
  assert.equal(sessionHome.operatorPathFromCodexSessionHome(undefined), undefined);
});

test("with the flag on, a terminal launch is handed its private CODEX_HOME and an SDK launch its skills folder", () => {
  setSkillsConfig({ enabled: true, skills: {} });
  // Flag off: nothing is made.
  assert.deepEqual(delivery.prepareSessionSkills("codex", "terminal", { kind: "launch-home", path: launchHome() }),
    { args: [], directory: null, skills: [], problems: [] });
  assert.equal(existsSync(bundle.sessionSkillsRoot()), false);

  flag(true);
  // One skill already reaches Codex through its global link, so only the other is copied.
  symlinkSync(join(catalogDir, "alpha"), join(codexGlobal, "mission-alpha"));
  const before = snapshot(operator);
  const terminal = delivery.prepareSessionSkills("codex", "terminal", { kind: "launch-home", path: launchHome() });
  assert.deepEqual(terminal.args, []);
  assert.equal(terminal.directory, null);
  assert.deepEqual(terminal.skills, ["beta"]);
  assert.deepEqual(terminal.problems, []);
  const overlay = terminal.env?.CODEX_HOME;
  assert.ok(overlay);
  assert.equal(overlay, realpathSync(overlay));
  assert.match(overlay, /\/session-skills\/launch-[^/]+\/codex$/);
  assert.equal(terminal.env?.CODEX_SQLITE_HOME, operator);
  // The operator's own `mission-alpha` has no copy beside it here, so it is linked and loads.
  assert.deepEqual(readdirSync(join(overlay, "skills")).sort(), [".system", "mine", "mission-alpha", "mission-beta"]);
  assert.equal(readlinkSync(join(overlay, "skills", "mission-alpha")), join(operator, "skills", "mission-alpha"));
  assert.equal(readlinkSync(join(overlay, "sessions")), join(operator, "sessions"));
  assert.deepEqual(snapshot(operator), before);

  const sdk = delivery.prepareSessionSkills("codex", "sdk", { kind: "session", sessionId: "codex-sdk-1" });
  assert.equal(sdk.directory, realpathSync(join(home, "session-skills", "codex-sdk-1", "codex", "skills")));
  assert.deepEqual(sdk.env ?? {}, {});
  assert.deepEqual(readdirSync(sdk.directory!), ["mission-beta"], "the app-server root holds only the copies");
});

test("a terminal launch whose overlay cannot be built carries nothing and leaves no folder", (t) => {
  t.mock.method(console, "error", () => {});
  setSkillsConfig({ enabled: true, skills: {} });
  flag(true);
  writeOperatorHome({ sessions: false });
  writeFileSync(join(operator, "sessions"), "not a folder");
  const launch = delivery.prepareSessionSkills("codex", "terminal", { kind: "launch-home", path: launchHome() });
  assert.equal(launch.env, undefined);
  assert.deepEqual(launch.skills, []);
  assert.match(launch.problems.join(""), /couldn't prepare session skills/);
  const root = bundle.sessionSkillsRoot();
  assert.deepEqual(existsSync(root) ? readdirSync(root).filter((name) => name.startsWith("launch-")) : [], []);
  assert.equal(readFileSync(join(operator, "sessions"), "utf8"), "not a folder");
  // A launch that requires a skill no global link delivers is then refused, not started without it.
  assert.match(delivery.undeliveredSkillProblem("codex", launch, ["beta"]) ?? "", /requires the beta skill/);
});

test("an SDK launch whose app-server refuses its folder loses the bundle, and a launch that needs it is refused", (t) => {
  t.mock.method(console, "error", () => {});
  setSkillsConfig({ enabled: true, skills: {} });
  flag(true);
  // One skill already reaches Codex through its global link, so only the other is copied.
  symlinkSync(join(catalogDir, "alpha"), join(codexGlobal, "mission-alpha"));
  const id = "codex:sdk:refused";
  const launch = delivery.prepareSessionSkills("codex", "sdk", { kind: "session", sessionId: id });
  assert.deepEqual(launch.skills, ["beta"]);
  assert.equal(delivery.undeliveredSkillProblem("codex", launch, ["beta"]), null);
  assert.deepEqual(bundle.sessionBundleFor({ id })?.skills, ["beta"]);

  // What the supervisor's `sessionSkillsRefused` asks, with the driver's reason. With the global
  // links retired, a refusal also writes them back (`test/skills-global-cleanup.test.ts`).
  const reason = "codex did not accept the session skill folder: method not found";
  // Asked after the gate: the preview turned off meanwhile does not let the launch through.
  flag(false);
  const refused = delivery.refusedSessionSkills("codex", id, reason, ["beta"]);
  assert.match(refused ?? "", /requires the beta skill/);
  assert.match(refused ?? "", /method not found/);
  // The live gate no longer reads the folder as delivered, and nothing of it is left.
  assert.equal(bundle.sessionBundleFor({ id }), null);
  assert.equal(existsSync(join(bundle.sessionSkillsRoot(), "codex_sdk_refused")), false);
  // A launch that needs nothing, or only what a global link delivers, still starts.
  assert.equal(delivery.refusedSessionSkills("codex", id, reason, []), null);
  assert.equal(delivery.refusedSessionSkills("codex", id, reason, ["alpha"]), null);
});

test("an operator skill named like ours is linked unless a copy holds the name, and toggles keep its link", () => {
  // The operator also has `mission-gamma`, a name no catalog skill takes.
  mkdirSync(join(operator, "skills", "mission-gamma"), { recursive: true });
  writeFileSync(join(operator, "skills", "mission-gamma", "SKILL.md"), "---\nname: gamma\n---\n");
  const made = bundle.materializeSessionBundle({
    agent: "codex", owner: { kind: "launch-home", path: launchHome() }, config: cfg({ skills: { alpha: false } }), catalog: catalog(),
  })!;
  sessionHome.prepareCodexSessionHome(made.root, { env: {}, operatorHome: operator });
  const skills = join(made.root, "skills");
  assert.equal(readlinkSync(join(skills, "mission-alpha")), join(operator, "skills", "mission-alpha"));
  assert.equal(readlinkSync(join(skills, "mission-gamma")), join(operator, "skills", "mission-gamma"));
  assert.equal(lstatSync(join(skills, "mission-beta")).isSymbolicLink(), false);

  // A toggle that drops our copy of beta prunes only that copy: the operator's links stay.
  bundle.updateLiveBundles(cfg({ skills: { alpha: false, beta: false } }), catalog(), 5);
  assert.deepEqual(readdirSync(skills).sort(), [".system", "mine", "mission-alpha", "mission-gamma"]);
  assert.equal(readlinkSync(join(skills, "mission-gamma")), join(operator, "skills", "mission-gamma"));

  // A toggle that adds a copy under an operator link's name replaces the link, never its target.
  bundle.updateLiveBundles(cfg({ skills: { beta: false } }), catalog(), 6);
  assert.equal(lstatSync(join(skills, "mission-alpha")).isSymbolicLink(), false);
  assert.match(readFileSync(join(skills, "mission-alpha", "SKILL.md"), "utf8"), /Say alpha\./);
  assert.match(readFileSync(join(operator, "skills", "mission-alpha", "SKILL.md"), "utf8"), /operator's/);
  // A refresh then keeps the copy and leaves the operator's same-named entry unlinked.
  sessionHome.prepareCodexSessionHome(made.root, { env: {}, operatorHome: operator });
  assert.equal(lstatSync(join(skills, "mission-alpha")).isSymbolicLink(), false);
});

test("a toggle changes the overlay's copies and leaves the operator's links alone", () => {
  const made = bundle.materializeSessionBundle({
    agent: "codex", owner: { kind: "launch-home", path: launchHome() }, config: cfg(), catalog: catalog(),
  })!;
  sessionHome.prepareCodexSessionHome(made.root, { env: {}, operatorHome: operator });
  const off = bundle.updateLiveBundles(cfg({ skills: { beta: false } }), catalog(), 5);
  assert.equal(off.changed, true);
  assert.deepEqual(readdirSync(join(made.root, "skills")).sort(), [".system", "mine", "mission-alpha"]);
  assert.equal(readlinkSync(join(made.root, "skills", "mine")), join(operator, "skills", "mine"));
});

test("removing and sweeping a terminal bundle removes its overlay's links, never what they point at", () => {
  const owner = launchHome();
  const made = bundle.materializeSessionBundle({
    agent: "codex", owner: { kind: "launch-home", path: owner }, config: cfg(), catalog: catalog(),
  })!;
  sessionHome.prepareCodexSessionHome(made.root, { env: {}, operatorHome: operator });
  const before = snapshot(operator);
  // The launch's home is still there: the sweep keeps its bundle.
  assert.deepEqual(bundle.sweepSessionBundles(), []);
  rmSync(owner, { recursive: true, force: true });
  assert.deepEqual(bundle.sweepSessionBundles(), [made.key]);
  assert.equal(existsSync(made.dir), false);
  assert.deepEqual(snapshot(operator), before);
  assert.equal(statSync(join(operator, "sessions", "2026", "12", "10", "rollout-a.jsonl")).isFile(), true);
});

test("an embedded session's bundle goes on session_remove, with its skills folder", () => {
  bundle.setSessionBundleLiveness(() => false);
  const made = bundle.materializeSessionBundle({
    agent: "codex", owner: { kind: "session", sessionId: "codex-sdk-gone" }, config: cfg(), catalog: catalog(),
  })!;
  assert.equal(existsSync(join(made.root, "skills", "mission-alpha")), true);
  bundle.releaseSessionBundles("codex-sdk-gone");
  assert.equal(existsSync(made.dir), false);
});
