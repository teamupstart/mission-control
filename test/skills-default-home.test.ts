import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { Catalog } from "../src/server/skills/catalog.ts";
import type { SkillsConfig } from "../src/shared/skills-config.ts";
import { tempDir } from "./temp-root.mjs";

// Where the reconciler writes skill links and where the session bundle looks for them, run for
// real against a fake account home (`HOME`), so a resolver that picked the wrong folder breaks
// a fixture and never the operator's own folders.
//
// The two cases are the two halves of `skillsDirFor`'s rule. An explicit home that IS the
// default state dir, as the packaged app runs, reconciles the folders the harnesses read, and
// the bundle counts only links there. Any other explicit home, as a second daemon or a test
// daemon runs, keeps every link inside itself and leaves the real install's links alone.

const root = tempDir("mission-skills-default-home-");
after(() => rmSync(root, { recursive: true, force: true }));

const IDS = ["alpha", "beta", "setup"];
const PINS = ["CLAUDE_SKILLS_DIR", "CODEX_SKILLS_DIR", "PI_SKILLS_DIR", "GEMINI_SKILLS_DIR", "PI_EXTENSIONS_DIR", "GEMINI_CLI_HOME"];

function writeSkill(dir: string, id: string): void {
  mkdirSync(join(dir, id), { recursive: true });
  writeFileSync(join(dir, id, "SKILL.md"), `---\nname: ${id}\ndescription: ${id} skill\n---\nSay ${id}.\n`);
}

function link(target: string, path: string): void {
  mkdirSync(join(path, ".."), { recursive: true });
  symlinkSync(target, path, "dir");
}

function list(dir: string): string[] | null {
  return existsSync(dir) ? readdirSync(dir).sort() : null;
}

const catalogDir = join(root, "catalog");
for (const id of IDS) writeSkill(catalogDir, id);

test("a daemon on an explicit default home reconciles the real folders and the bundle counts only those", () => {
  // The packaged app's layout after an older build: `~/.claude/skills` holds what a build from
  // before the explicit home left there (one link to an old copy, one to a skill since deleted),
  // and `~/.mission-control/claude-skills` holds the full set the scoped build kept, which no
  // harness reads.
  const home = join(root, "default-home");
  const state = join(home, ".mission-control");
  const claude = join(home, ".claude", "skills");
  const oldBuild = join(root, "old-build");
  mkdirSync(state, { recursive: true });
  writeSkill(oldBuild, "alpha");
  writeSkill(oldBuild, "gone");
  link(join(oldBuild, "alpha"), join(claude, "mission-alpha"));
  link(join(oldBuild, "gone"), join(claude, "mission-gone"));
  mkdirSync(join(claude, "my-own-skill"), { recursive: true });
  for (const id of IDS) {
    link(join(catalogDir, id), join(state, "claude-skills", `mission-${id}`));
    link(join(catalogDir, id), join(state, "codex-skills", `mission-${id}`));
  }
  // Under our prefix but a real directory: the operator's, in the retired folder as anywhere.
  mkdirSync(join(state, "claude-skills", "mission-mine"), { recursive: true });

  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, MISSION_HOME: state, MISSION_SKILLS_DIR: catalogDir };
  // Out of the test runner, so the reconcile is the daemon's own: its guard refuses any walk
  // over `$HOME/.claude/skills` under the runner, fake home or not. The child checks every path
  // it could write against the fake home itself before it writes anything.
  for (const key of ["NODE_TEST_CONTEXT", "MISSION_TEST_STATE", "FLEET_HOME", "HARNESS_HOME", "FLEET_SKILLS_DIR", "HARNESS_SKILLS_DIR", ...PINS]) {
    delete env[key];
  }
  const out = execFileSync(
    process.execPath,
    ["--import", "tsx", "--input-type=module", "-e", DEFAULT_HOME_PROBE, home],
    { cwd: fileURLToPath(new URL("..", import.meta.url)), env, encoding: "utf8" },
  );
  const result = JSON.parse(out.trim().split("\n").filter(Boolean).at(-1) ?? "{}") as DefaultHomeProbe;

  assert.deepEqual(result.dirs.sort(), [
    join(home, ".agents", "skills"),
    join(home, ".claude", "skills"),
    join(home, ".pi", "agent", "skills"),
  ]);
  assert.deepEqual(result.claudeReads, [claude], "the bundle reads the folder the reconciler fills");

  // Before the reconcile: no link in `~/.claude/skills` delivers this build's copy, and the
  // links in the state home are not delivery. The session carries every skill itself.
  assert.deepEqual(result.deliveredBefore, { alpha: false, beta: false, setup: false });
  assert.deepEqual(result.bundleBefore, IDS);

  // The reconcile: the stale link is pointed at this build, the deleted skill's link goes, the
  // missing ones are linked, and the operator's own entry stays.
  assert.deepEqual(result.reconciledProblems, []);
  assert.deepEqual(list(claude), ["mission-alpha", "mission-beta", "mission-setup", "my-own-skill"]);
  assert.equal(readlinkSync(join(claude, "mission-alpha")), join(catalogDir, "alpha"));
  for (const dir of [join(home, ".agents", "skills"), join(home, ".pi", "agent", "skills")]) {
    assert.deepEqual(list(dir), ["mission-alpha", "mission-beta", "mission-setup"], dir);
  }
  assert.equal(result.setupProblem, null, "the required-skill gate reads the same folder");

  // The retired folders give back our links and nothing else.
  assert.deepEqual(result.clearedProblems, []);
  assert.deepEqual(list(join(state, "claude-skills")), ["mission-mine"]);
  assert.deepEqual(list(join(state, "codex-skills")), []);

  // After it: every skill is delivered by its global link, so the bundle carries none twice.
  assert.deepEqual(result.deliveredAfter, { alpha: true, beta: true, setup: true });
  assert.deepEqual(result.bundleAfter, []);
});

interface DefaultHomeProbe {
  dirs: string[];
  claudeReads: string[];
  deliveredBefore: Record<string, boolean>;
  bundleBefore: string[];
  clearedProblems: string[];
  reconciledProblems: string[];
  setupProblem: string | null;
  deliveredAfter: Record<string, boolean>;
  bundleAfter: string[];
}

/**
 * The daemon's startup order, without the database: clear the folders it no longer fills, then
 * reconcile the ones it does (`reconcileSkills`), with a session bundle on either side.
 */
const DEFAULT_HOME_PROBE = `
import { registerHooks } from "node:module";
import { homedir } from "node:os";
import { sep } from "node:path";
registerHooks({ resolve(specifier, context, nextResolve) {
  const resolved = nextResolve(specifier, context);
  if (resolved.url === "node:sqlite" || resolved.url.endsWith("/src/server/db.ts")) {
    throw new Error("the probe must not load the database: " + resolved.url);
  }
  return resolved;
} });
const expected = process.argv.at(-1);
if (homedir() !== expected) { console.error("HOME was not honoured: " + homedir()); process.exit(3); }
const r = await import("./src/server/skills/reconcile.ts");
const b = await import("./src/server/skills/session-bundle.ts");
const writable = [...r.allSkillsDirs(), ...r.extensionsDirs(), b.sessionSkillsRoot()];
for (const dir of writable) {
  if (!dir.startsWith(expected + sep)) { console.error("refusing to run: " + dir + " is outside the fake home"); process.exit(3); }
}
const IDS = ${JSON.stringify(IDS)};
const cfg = { enabled: true, alwaysDraftPr: false, pullRequestSkillMarkdown: null, commitPlanHtml: false, planStorage: "repository", grillFirstKinds: [],
  defaultSkillEnabled: true, skills: {}, generation: 7, generationAt: 0 };
const catalog = { readable: true, skills: IDS.map((id) => ({ id, name: id, description: id + " skill", category: "c", enforcement: "triggered" })),
  present: new Set(IDS), problems: [] };
const delivered = () => Object.fromEntries(IDS.map((id) => [id, b.globalLinkDelivers("claude", id)]));
const bundle = (sessionId) => b.materializeSessionBundle({ agent: "claude", owner: { kind: "session", sessionId }, config: cfg, catalog }).manifest.skills;
const deliveredBefore = delivered();
const bundleBefore = bundle("before");
const cleared = r.uninstallSkillLinks(r.heldSkillsDirs(false));
const reconciled = r.reconcileSkillLinks(cfg, catalog, r.skillsDirs(false));
console.log(JSON.stringify({
  dirs: r.skillsDirs(false),
  claudeReads: b.globalSkillFoldersReadBy("claude"),
  deliveredBefore,
  bundleBefore,
  clearedProblems: cleared.problems,
  reconciledProblems: reconciled.problems,
  setupProblem: r.skillInstallProblem("setup", r.claudeSkillsDir()),
  deliveredAfter: delivered(),
  bundleAfter: bundle("after"),
}));
`;

const CATALOG: Catalog = {
  readable: true,
  skills: IDS.map((id) => ({ id, name: id, description: `${id} skill`, category: "c", enforcement: "triggered" as const })),
  present: new Set(IDS),
  problems: [],
};

function cfg(over: Partial<SkillsConfig> = {}): SkillsConfig {
  return {
    enabled: true, alwaysDraftPr: false, pullRequestSkillMarkdown: null, commitPlanHtml: false, planStorage: "repository", grillFirstKinds: [],
    defaultSkillEnabled: true, skills: {}, globalInstall: false, generation: 3, generationAt: 0, ...over,
  };
}

test("a daemon on any other explicit home keeps its links inside it and leaves the real install's alone", async () => {
  // In-process and under the runner's guard: should this resolve to the fake home's real
  // folders, the pass is refused rather than performed.
  const home = join(root, "isolated-home");
  const isolated = join(home, "second-daemon-state");
  const claude = join(home, ".claude", "skills");
  const agents = join(home, ".agents", "skills");
  mkdirSync(join(home, ".mission-control"), { recursive: true });
  mkdirSync(isolated, { recursive: true });
  // The real install's live links, which an isolated daemon's empty config must never undo.
  link(join(catalogDir, "alpha"), join(claude, "mission-alpha"));
  link(join(catalogDir, "alpha"), join(agents, "mission-alpha"));

  const saved = Object.fromEntries(["HOME", "MISSION_HOME", "MISSION_SKILLS_DIR", ...PINS].map((key) => [key, process.env[key]]));
  process.env.HOME = home;
  process.env.MISSION_HOME = isolated;
  process.env.MISSION_SKILLS_DIR = catalogDir;
  for (const key of PINS) delete process.env[key];
  try {
    const r = await import("../src/server/skills/reconcile.ts");
    const b = await import("../src/server/skills/session-bundle.ts");

    assert.deepEqual(r.skillsDirs(false).sort(), [
      join(isolated, "claude-skills"),
      join(isolated, "codex-skills"),
      join(isolated, "pi-skills"),
    ]);
    assert.deepEqual(r.heldSkillsDirs(false), [join(isolated, "gemini-skills")], "nothing is retired on an isolated home");
    assert.deepEqual(b.globalSkillFoldersReadBy("claude"), [join(isolated, "claude-skills")]);

    // Teardown with nothing enabled: the shape that once unlinked a live install's skills.
    assert.deepEqual(r.uninstallSkillLinks().problems, []);
    assert.deepEqual(list(claude), ["mission-alpha"]);
    assert.deepEqual(list(agents), ["mission-alpha"]);

    const reconciled = r.reconcileSkillLinks(cfg(), CATALOG, r.skillsDirs(false));
    assert.deepEqual(reconciled.problems, []);
    assert.deepEqual(list(join(isolated, "claude-skills")), ["mission-alpha", "mission-beta", "mission-setup"]);
    assert.deepEqual(list(claude), ["mission-alpha"], "the real folder is not written");

    // The bundle agrees with the reconciler: links in the isolated folder deliver, and a link
    // in the real install's folder does not count for this daemon.
    const bundled = b.materializeSessionBundle({ agent: "claude", owner: { kind: "session", sessionId: "iso-1" }, config: cfg(), catalog: CATALOG });
    assert.deepEqual(bundled?.manifest.skills, []);
    rmSync(join(isolated, "claude-skills", "mission-alpha"));
    assert.equal(b.globalLinkDelivers("claude", "alpha"), false, "the real install's link is not this daemon's delivery");
    const rebundled = b.materializeSessionBundle({ agent: "claude", owner: { kind: "session", sessionId: "iso-2" }, config: cfg(), catalog: CATALOG });
    assert.deepEqual(rebundled?.manifest.skills, ["alpha"]);
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
