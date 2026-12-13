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
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { SkillsConfig } from "../src/shared/protocol.ts";
import { tempDir } from "./temp-root.mjs";

// Session-scoped skills for Pi (terminal `--skill`, SDK `additionalSkillPaths`) and Gemini CLI
// (both runtimes through the launch's private `GEMINI_CLI_HOME`). Real folders throughout: the
// promises are about which links and copies exist where, and the operator's own folders.

const home = tempDir("mission-session-skills-pg-");
const catalogDir = join(home, "catalog");
const piGlobal = join(home, "pi-skills");
// The operator's Gemini CLI home, which the overlay mirrors. Never the host's `~/.gemini`. As in
// production, the folders the reconciler links into are the ones that home holds: Gemini's own
// and `.agents/skills`, Codex's, which Gemini and Pi also read.
const operatorGemini = join(home, "operator-gemini");
const geminiGlobal = join(operatorGemini, ".gemini", "skills");
const codexGlobal = join(operatorGemini, ".agents", "skills");
process.env.MISSION_HOME = home;
process.env.FLEET_SKILLS_DIR = catalogDir;
process.env.PI_SKILLS_DIR = piGlobal;
process.env.CODEX_SKILLS_DIR = codexGlobal;
process.env.GEMINI_SKILLS_DIR = geminiGlobal;
process.env.CLAUDE_SKILLS_DIR = join(home, "claude-skills");
process.env.GEMINI_CLI_HOME = operatorGemini;

const bundle = await import("../src/server/skills/session-bundle.ts");
const delivery = await import("../src/server/skills/delivery.ts");
const overlays = await import("../src/server/skills/session-overlays.ts");
const { syncOverlaySkillsFolder } = await import("../src/server/skills/overlay-skills.ts");
const { setSkillsConfig, applySkillsConfig } = await import("../src/server/skills/config.ts");
const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
const { SESSION_SCOPED_SKILLS_FLAG_ID } = await import("../src/shared/feature-flag-registry.ts");
const { HARNESS_CAPABILITIES } = await import("../src/shared/harness-capabilities.ts");
const { GEMINI_HOME_OVERLAY_DIR, prepareGeminiHomeOverlay } = await import("../src/server/harness/gemini/home-overlay.ts");
const { geminiTerminalMissionLaunch } = await import("../src/server/harness/gemini/launch.ts");
const { geminiResumeStandingInstructions } = await import("../src/server/harness/resume-tools.ts");
const { closeDb } = await import("../src/server/db.ts");

// Skill toggles here write the skills config, so the database is open: close it before removing
// its home, or the checkpoint worker can still be writing the WAL there (ENOTEMPTY).
after(() => {
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

const IDS = ["alpha", "beta"];

function writeSkill(id: string, body = `Say ${id}.`): void {
  mkdirSync(join(catalogDir, id), { recursive: true });
  writeFileSync(
    join(catalogDir, id, "SKILL.md"),
    `---\nname: ${id}\ndescription: ${id} skill\nmetadata:\n  mission:\n    category: c\n    enforcement: triggered\n---\n${body}\n`,
  );
}

function launchHome(): string {
  const path = join(home, "launch-homes", `h-${Math.random().toString(36).slice(2)}`);
  mkdirSync(path, { recursive: true });
  return path;
}

function flag(enabled: boolean): void {
  assert.equal(applyFeatureFlagIntent({ kind: "flag", id: SESSION_SCOPED_SKILLS_FLAG_ID, enabled }).ok, true);
}

function listed(dir: string): string[] {
  return existsSync(dir) ? readdirSync(dir).sort() : [];
}

function enableAll(): void {
  setSkillsConfig({ enabled: true, defaultSkillEnabled: true, globalInstall: false, skills: { alpha: true, beta: true } } as Parameters<typeof setSkillsConfig>[0]);
}

beforeEach(() => {
  for (const dir of [join(home, "session-skills"), piGlobal, operatorGemini, catalogDir]) {
    rmSync(dir, { recursive: true, force: true });
  }
  for (const dir of [piGlobal, codexGlobal, geminiGlobal]) mkdirSync(dir, { recursive: true });
  for (const id of IDS) writeSkill(id);
  bundle.resetSessionBundleState();
  enableAll();
  flag(false);
});

// ---- Capability --------------------------------------------------------------------------

test("Pi and Gemini declare a delivery for every runtime they have, and the folders they read", () => {
  for (const agent of ["pi", "gemini"] as const) {
    const caps = HARNESS_CAPABILITIES[agent];
    const spec = caps.sessionSkills;
    assert.ok(spec, agent);
    for (const runtime of caps.runtimes) assert.ok(spec.delivery[runtime], `${agent} ${runtime}`);
    assert.deepEqual(spec.readsGlobalSkillsOf, [agent, "codex"], `${agent} also reads ~/.agents/skills`);
  }
  const pi = HARNESS_CAPABILITIES.pi.sessionSkills!;
  assert.equal(pi.delivery.terminal?.kind, "launch-args");
  if (pi.delivery.terminal?.kind === "launch-args") {
    assert.deepEqual(pi.delivery.terminal.args("/b/pi"), ["--skill", "/b/pi"]);
    assert.equal(pi.delivery.terminal.folderTrust, null, "Pi asks no trust question for a --skill folder");
  }
  assert.deepEqual(pi.delivery.sdk, { kind: "sdk-option", option: "additionalSkillPaths", liveReload: false });
  const gemini = HARNESS_CAPABILITIES.gemini.sessionSkills!;
  assert.deepEqual(gemini.delivery.terminal, { kind: "home-overlay", overlay: "gemini-cli-home", liveReload: true });
  assert.deepEqual(gemini.delivery.sdk, { kind: "home-overlay", overlay: "gemini-cli-home", liveReload: false });
  // The reload each live runtime relies on is the harness's existing one.
  assert.equal(HARNESS_CAPABILITIES.pi.skills?.reloadCommand, "/reload");
  assert.equal(HARNESS_CAPABILITIES.gemini.skills?.reloadCommand, "/skills reload");
});

test("the predicates: Pi and Gemini get session delivery with the flag, and global links stay until the switch lifts them", () => {
  const deps = (flagOn: boolean, globalInstall: boolean) => ({ flag: () => flagOn, globalInstall: () => globalInstall });
  for (const agent of ["pi", "gemini"] as const) {
    for (const sw of [false, true]) {
      assert.equal(delivery.sessionDelivery(agent, deps(true, sw)), true, agent);
      assert.equal(delivery.sessionDelivery(agent, deps(false, sw)), false, agent);
      // Flag off: links as before. Flag on: the switch decides (the reconciler adopts this later).
      assert.equal(delivery.globalDelivery(agent, deps(false, sw)), true, agent);
      assert.equal(delivery.globalDelivery(agent, deps(true, sw)), sw, agent);
    }
  }
});

// ---- Pi --------------------------------------------------------------------------------

test("with the preview off, Pi and Gemini launches carry nothing and no folder is made", () => {
  for (const agent of ["pi", "gemini"] as const) {
    for (const runtime of ["terminal", "sdk"] as const) {
      const launch = delivery.prepareSessionSkills(agent, runtime, runtime === "sdk"
        ? { kind: "session", sessionId: `${agent}-off` }
        : { kind: "launch-home", path: launchHome() });
      assert.deepEqual(launch, { args: [], directory: null, skills: [], problems: [] }, `${agent} ${runtime}`);
    }
  }
  assert.equal(existsSync(join(home, "session-skills")), false);
});

test("a Pi terminal launch is handed its folder with --skill; the SDK gets the same folder as a path", () => {
  flag(true);
  const terminal = delivery.prepareSessionSkills("pi", "terminal", { kind: "launch-home", path: launchHome() });
  assert.equal(terminal.args.length, 2);
  assert.equal(terminal.args[0], "--skill");
  const root = terminal.args[1]!;
  assert.ok(root.startsWith(realpathSync(join(home, "session-skills"))));
  assert.ok(root.endsWith("/pi"));
  assert.equal(terminal.directory, null);
  // Pi's layout: the copies sit directly in the folder Pi is pointed at, which it walks.
  assert.deepEqual(listed(root), ["mission-alpha", "mission-beta"]);
  assert.match(readFileSync(join(root, "mission-alpha", "SKILL.md"), "utf8"), /name: alpha/);
  assert.deepEqual(terminal.skills, IDS);

  const sdk = delivery.prepareSessionSkills("pi", "sdk", { kind: "session", sessionId: "pi-sdk-1" });
  assert.deepEqual(sdk.args, []);
  assert.equal(sdk.directory, realpathSync(join(home, "session-skills", "pi-sdk-1", "pi")));
  assert.deepEqual(listed(sdk.directory!), ["mission-alpha", "mission-beta"]);
});

test("Pi's duplicate rule counts its own folder and Codex's ~/.agents/skills", () => {
  flag(true);
  symlinkSync(join(catalogDir, "alpha"), join(piGlobal, "mission-alpha"), "dir");
  symlinkSync(join(catalogDir, "beta"), join(codexGlobal, "mission-beta"), "dir");
  const launch = delivery.prepareSessionSkills("pi", "terminal", { kind: "launch-home", path: launchHome() });
  assert.deepEqual(launch.skills, []);
  assert.deepEqual(listed(launch.args[1]!), []);
  // A required skill a global link provides is still delivered.
  assert.equal(delivery.undeliveredSkillProblem("pi", launch, ["alpha", "beta"]), null);
});

// ---- Gemini overlay ----------------------------------------------------------------------

test("a Gemini launch prepares a folder its private home carries, and adds no argv", () => {
  flag(true);
  const launch = delivery.prepareSessionSkills("gemini", "terminal", { kind: "launch-home", path: launchHome() });
  assert.deepEqual(launch.args, []);
  assert.ok(launch.directory?.endsWith("/gemini"));
  assert.deepEqual(listed(launch.directory!), ["mission-alpha", "mission-beta"]);
  // Gemini also reads Codex's folder: a link there keeps the skill out.
  symlinkSync(join(catalogDir, "alpha"), join(codexGlobal, "mission-alpha"), "dir");
  const second = delivery.prepareSessionSkills("gemini", "sdk", { kind: "session", sessionId: "gemini-acp-1" });
  assert.deepEqual(second.skills, ["beta"]);
});

test("the overlay's skills folder lists the operator's skills and the session's, and leaves the operator's untouched", () => {
  const operatorSkills = join(operatorGemini, ".gemini", "skills");
  mkdirSync(join(operatorSkills, "my-own"), { recursive: true });
  writeFileSync(join(operatorSkills, "my-own", "SKILL.md"), "---\nname: my-own\n---\n");
  // One of our global links, in the operator's own Gemini folder.
  symlinkSync(join(catalogDir, "beta"), join(operatorSkills, "mission-beta"), "dir");
  const before = listed(operatorSkills);

  flag(true);
  const stateHome = launchHome();
  const launch = delivery.prepareSessionSkills("gemini", "terminal", { kind: "launch-home", path: stateHome });
  const carried = geminiTerminalMissionLaunch({ cwd: "/work/repo", descriptor: null, standingInstructions: "", sessionSkills: launch.directory, stateHome });
  const overlayHome = join(stateHome, GEMINI_HOME_OVERLAY_DIR);
  // Skills alone: the private home and nothing else, no trust or policy argv.
  assert.deepEqual(carried, { args: [], env: { GEMINI_CLI_HOME: overlayHome }, missionMcp: false });

  const skills = join(overlayHome, ".gemini", "skills");
  const stat = lstatSync(skills);
  assert.ok(stat.isDirectory() && !stat.isSymbolicLink(), "a real folder, not the operator's");
  assert.deepEqual(listed(skills), ["mission-alpha", "mission-beta", "my-own"]);
  assert.equal(readlinkSync(join(skills, "my-own")), join(operatorSkills, "my-own"));
  // beta reaches Gemini through the operator's global link, so the bundle left it out and the
  // session sees it once, through the mirror of that link.
  assert.deepEqual(launch.skills, ["alpha"]);
  assert.equal(readlinkSync(join(skills, "mission-beta")), join(operatorSkills, "mission-beta"));
  assert.equal(readlinkSync(join(skills, "mission-alpha")), join(launch.directory!, "mission-alpha"));
  assert.match(readFileSync(join(skills, "mission-alpha", "SKILL.md"), "utf8"), /name: alpha/);
  // `.agents` and everything else stays the operator's own.
  assert.equal(readlinkSync(join(overlayHome, ".agents")), join(operatorGemini, ".agents"));
  assert.deepEqual(listed(operatorSkills), before, "the operator's real skills folder is untouched");
  assert.equal(lstatSync(join(operatorSkills, "mission-beta")).isSymbolicLink(), true);
});

test("without a folder the overlay links the operator's skills whole, as before, even over an earlier real folder", () => {
  const stateHome = launchHome();
  const bundleRoot = join(home, "a-bundle");
  mkdirSync(join(bundleRoot, "mission-alpha"), { recursive: true });
  prepareGeminiHomeOverlay({ stateHome, standingInstructions: "Lint.", sessionSkills: bundleRoot });
  const skills = join(stateHome, GEMINI_HOME_OVERLAY_DIR, ".gemini", "skills");
  assert.equal(lstatSync(skills).isSymbolicLink(), false);
  // The next launch from the same home carries no folder: the operator's whole folder again.
  prepareGeminiHomeOverlay({ stateHome, standingInstructions: "Lint." });
  assert.equal(readlinkSync(skills), join(operatorGemini, ".gemini", "skills"));
  assert.ok(existsSync(join(bundleRoot, "mission-alpha")), "removing the overlay's folder removes links, never their targets");
  // And back: a link left by the earlier launch becomes the real folder.
  prepareGeminiHomeOverlay({ stateHome, standingInstructions: "Lint.", sessionSkills: bundleRoot });
  assert.equal(lstatSync(skills).isSymbolicLink(), false);
  assert.deepEqual(listed(skills), ["mission-alpha"]);
  assert.ok(existsSync(join(operatorGemini, ".gemini", "skills")), "the operator's folder survives");
});

test("syncing never removes what the harness wrote itself, and a bundle copy takes a clashing name", () => {
  const folder = join(home, "sync", "skills");
  const operator = join(home, "sync", "operator");
  const bundleRoot = join(home, "sync", "bundle");
  mkdirSync(join(operator, "mission-alpha"), { recursive: true });
  mkdirSync(join(operator, "theirs"), { recursive: true });
  mkdirSync(join(bundleRoot, "mission-alpha"), { recursive: true });
  mkdirSync(join(bundleRoot, "not-ours"), { recursive: true });
  assert.equal(syncOverlaySkillsFolder(folder, operator, bundleRoot), true);
  assert.deepEqual(listed(folder), ["mission-alpha", "theirs"], "only our copies come from the bundle");
  assert.equal(readlinkSync(join(folder, "mission-alpha")), join(bundleRoot, "mission-alpha"));
  // Gemini installed a skill into the overlay while it ran: left alone.
  mkdirSync(join(folder, "installed-here"));
  rmSync(join(operator, "theirs"), { recursive: true });
  assert.equal(syncOverlaySkillsFolder(folder, operator, bundleRoot), true);
  assert.deepEqual(listed(folder), ["installed-here", "mission-alpha"]);
  assert.equal(syncOverlaySkillsFolder(folder, operator, bundleRoot), false, "nothing moved");
});

test("a skills change reaches a running Gemini terminal session's private home before its reload", () => {
  const operatorSkills = join(operatorGemini, ".gemini", "skills");
  flag(true);
  // The global links this phase still writes would leave every copy out. Retiring their folders,
  // as the later cleanup does, makes the bundle carry them so the change has copies to move.
  bundle.markRetiringSkillFolders([geminiGlobal, codexGlobal]);
  const stateHome = launchHome();
  const launch = delivery.prepareSessionSkills("gemini", "terminal", { kind: "launch-home", path: stateHome });
  prepareGeminiHomeOverlay({ stateHome, sessionSkills: launch.directory });
  const skills = join(stateHome, GEMINI_HOME_OVERLAY_DIR, ".gemini", "skills");
  assert.deepEqual(listed(skills), ["mission-alpha", "mission-beta"]);

  // The operator added a skill by hand, then turned alpha off in Mission Control.
  mkdirSync(join(operatorSkills, "hand-made"), { recursive: true });
  const before = (JSON.parse(readFileSync(join(launch.directory!, "..", "manifest.json"), "utf8")) as { generation: number }).generation;
  const result = applySkillsConfig({ skills: { alpha: false } });
  assert.deepEqual(result.problems.filter((p) => p.includes("session home")), []);
  assert.deepEqual(listed(launch.directory!), ["mission-beta"]);
  // Whatever global links the reconciler wrote in the operator's folder share the copies' names,
  // and the copy takes the name: the session sees each skill once, from its own folder.
  assert.deepEqual(listed(skills).filter((name) => !name.startsWith("mission-")), ["hand-made"]);
  assert.equal(readlinkSync(join(skills, "hand-made")), join(operatorSkills, "hand-made"));
  assert.equal(readlinkSync(join(skills, "mission-beta")), join(launch.directory!, "mission-beta"));
  if (existsSync(join(skills, "mission-alpha"))) {
    assert.equal(readlinkSync(join(skills, "mission-alpha")), join(operatorSkills, "mission-alpha"), "only an operator link can remain");
  }
  // The bundle moved, so the generation moved and the session is owed `/skills reload`.
  assert.ok(result.config.generation > before);

  // Back on: the copy and its link return.
  applySkillsConfig({ skills: { alpha: true } });
  assert.equal(readlinkSync(join(skills, "mission-alpha")), join(launch.directory!, "mission-alpha"));
  assert.match(readFileSync(join(skills, "mission-alpha", "SKILL.md"), "utf8"), /name: alpha/);
});

test("an embedded Gemini session's home is not refreshed: it reads its folder at its next launch", () => {
  flag(true);
  const stateHome = launchHome();
  const launch = delivery.prepareSessionSkills("gemini", "sdk", { kind: "session", sessionId: "gemini-acp-refresh" });
  prepareGeminiHomeOverlay({ stateHome, sessionSkills: launch.directory });
  const skills = join(stateHome, GEMINI_HOME_OVERLAY_DIR, ".gemini", "skills");
  const config: SkillsConfig = {
    enabled: true, alwaysDraftPr: false, pullRequestSkillMarkdown: null, commitPlanHtml: false, planStorage: "repository", grillFirstKinds: [],
    defaultSkillEnabled: true, globalInstall: false, skills: { alpha: false }, generation: 9, generationAt: 0,
  };
  const catalog = {
    readable: true,
    skills: IDS.map((id) => ({ id, name: id, description: id, category: "c", enforcement: "triggered" as const })),
    present: new Set(IDS),
    problems: [],
  };
  bundle.updateLiveBundles(config, catalog, 9);
  assert.deepEqual(overlays.refreshSessionSkillOverlays(), []);
  // The copy went; the link stays until the next launch rebuilds the home. Gemini ACP already
  // read its skills at launch, and has no command that would read them again.
  assert.deepEqual(listed(launch.directory!), ["mission-beta"]);
  assert.deepEqual(listed(skills), ["mission-alpha", "mission-beta"]);
});

test("the terminal home goes with its launch, and the folder with it", () => {
  flag(true);
  const stateHome = launchHome();
  const launch = delivery.prepareSessionSkills("gemini", "terminal", { kind: "launch-home", path: stateHome });
  prepareGeminiHomeOverlay({ stateHome, sessionSkills: launch.directory });
  const bundleDir = join(launch.directory!, "..");
  // The launch wrapper removes its state home once the agent exits; the sweep follows.
  rmSync(stateHome, { recursive: true, force: true });
  bundle.sweepSessionBundles();
  assert.equal(existsSync(bundleDir), false);
  assert.ok(existsSync(join(operatorGemini, ".gemini", "skills")), "the operator's folder survives");
  assert.deepEqual(overlays.refreshSessionSkillOverlays(), []);
});

test("a Gemini resume with only a skill folder still builds the private home", async () => {
  flag(true);
  const stateHome = launchHome();
  const launch = delivery.prepareSessionSkills("gemini", "terminal", { kind: "launch-home", path: stateHome });
  const rendered = await geminiResumeStandingInstructions({ stateHome, cwd: "/work/repo", standingInstructions: "", sessionSkillsDir: launch.directory });
  const overlayHome = join(stateHome, GEMINI_HOME_OVERLAY_DIR);
  assert.deepEqual(rendered, { args: [], env: { GEMINI_CLI_HOME: overlayHome }, instrumented: false });
  assert.deepEqual(listed(join(overlayHome, ".gemini", "skills")), ["mission-alpha", "mission-beta"]);
  // Nothing to carry: nothing built, as before.
  const none = await geminiResumeStandingInstructions({ stateHome: launchHome(), cwd: "/work/repo", standingInstructions: "" });
  assert.deepEqual(none, { args: [], instrumented: false });
});
