import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { Page } from "@playwright/test";
import { expect, test } from "../fixtures/test.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { recordsIn } from "../fixtures/records.ts";
import { keepGlobalSkillLinks, waitForSessionScopedSkills } from "../fixtures/skills-global-install.ts";

// Session-scoped skills (preview), Pi and Gemini CLI.
//
// The operator turns the preview on in Settings and dispatches a Pi or Gemini CLI task; the
// launched agent is handed its own skill folder by the mechanism its harness declares: Pi's
// `--skill` on the terminal and `additionalSkillPaths` in the SDK, Gemini's private
// `GEMINI_CLI_HOME` on both runtimes. No model tokens: the fake Pi SDK and fake Gemini record
// what they were given, and a terminal launch is read off the wrapper the scripted terminal
// boundary was handed.
//
// These cases keep the machine-wide links by turning the global install switch on first, so the
// duplicate rule leaves every skill they deliver out of a folder. Each case removes one skill's
// links from every folder that harness reads, as an operator deleting them by hand would, so the
// folder carries that skill.

const EVIDENCE = artifactsDir("session-scoped-skills-pi-gemini");

type Skill = { id: string; name: string };

async function firstSkill(daemon: DaemonHandle): Promise<Skill> {
  const view = await (await fetch(`${daemon.baseURL}/api/skills`)).json() as { skills: Skill[] };
  return view.skills[0]!;
}

/** Flip a feature flag from its row in Settings > Feature flags. */
async function turnOn(page: Page, daemon: DaemonHandle, filter: string, label: RegExp, onName: string): Promise<void> {
  await page.goto(`${daemon.baseURL}/#/settings/feature-flags`);
  const flags = page.getByRole("region", { name: "Feature flags", exact: true });
  await flags.getByRole("textbox", { name: "Filter feature flags" }).fill(filter);
  const row = flags.getByRole("button", { name: label });
  await expect(row).toHaveAttribute("aria-pressed", "false");
  await row.click();
  await expect(flags.getByRole("button", { name: onName })).toHaveAttribute("aria-pressed", "true");
}

async function turnOnPreview(page: Page, daemon: DaemonHandle): Promise<void> {
  await keepGlobalSkillLinks(daemon);
  await page.goto(`${daemon.baseURL}/#/settings/feature-flags`);
  const flags = page.getByRole("region", { name: "Feature flags", exact: true });
  await flags.getByRole("textbox", { name: "Filter feature flags" }).fill("session-scoped");
  await expect(flags.getByText("Give each Claude, Codex, Pi and Gemini CLI session Mission Control starts or resumes its enabled skills from a private folder of its own.", { exact: false })).toBeVisible();
  await turnOn(page, daemon, "session-scoped", /^Session-scoped skills:/, "Session-scoped skills: on");
  if (process.env.MC_E2E_EVIDENCE) {
    mkdirSync(EVIDENCE, { recursive: true });
    await page.screenshot({ path: join(EVIDENCE, "flag-row-on.png") });
  }
  await waitForSessionScopedSkills(daemon);
}

async function useRuntime(daemon: DaemonHandle, agent: "pi" | "gemini", runtime: "sdk" | "terminal"): Promise<void> {
  const response = await fetch(`${daemon.baseURL}/api/harnesses/config`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ sessionRuntime: { [agent]: runtime } }),
  });
  expect(response.ok, await response.text()).toBe(true);
}

/** Remove one skill's global links from the folders a harness reads, as an operator would. */
async function dropLinks(daemon: DaemonHandle, skill: Skill, folders: readonly string[]): Promise<void> {
  for (const folder of folders) {
    const link = join(daemon.home, folder, `mission-${skill.id}`);
    await expect.poll(() => existsSync(link), { message: `the reconciler links ${skill.id} into ${folder}` }).toBe(true);
    rmSync(link);
  }
}

async function dispatch(page: Page, daemon: DaemonHandle, agent: "pi" | "gemini", intent: string, model?: string): Promise<void> {
  await page.goto(`${daemon.baseURL}/#/`);
  await page.getByRole("button", { name: "Dispatch" }).click();
  const dialog = page.getByRole("dialog", { name: "Dispatch an agent" });
  await expect(dialog).toBeVisible();
  await dialog.getByPlaceholder("search repos or type a path…").fill(daemon.repo);
  await page.keyboard.press("Escape");
  await dialog.getByLabel("Agent").selectOption(agent);
  await dialog.getByPlaceholder("What should this agent do?").fill(intent);
  if (model) await dialog.getByRole("combobox", { name: /^Model/ }).selectOption(model);
  await dialog.getByLabel("Kind").selectOption("ship");
  await dialog.locator("select").filter({ hasText: "finish without a Workflow" }).selectOption("__none");
  const go = dialog.getByRole("button", { name: "Dispatch now" });
  await expect(go).toBeEnabled();
  await go.click();
  await expect(dialog).toBeHidden();
}

/** The wrapper the scripted terminal boundary was handed: what would exec the agent. */
function terminalWrapper(daemon: DaemonHandle): { path: string; text: string } | null {
  const state = join(daemon.home, "terminal-boundary.json");
  if (!existsSync(state)) return null;
  const argv = (JSON.parse(readFileSync(state, "utf8")) as { argv: string[] }).argv;
  const path = argv.find((arg) => arg.endsWith("launch-and-cleanup.sh")) ?? argv[1];
  return path && existsSync(path) ? { path, text: readFileSync(path, "utf8") } : null;
}

function sessionSkillsRoot(daemon: DaemonHandle): string {
  return realpathSync(join(daemon.home, "session-skills"));
}

function manifestOf(folder: string): { agent: string; skills: string[]; owner: { kind: string } } {
  return JSON.parse(readFileSync(join(dirname(folder), "manifest.json"), "utf8"));
}

function listed(dir: string): string[] {
  return existsSync(dir) ? readdirSync(dir).sort() : [];
}

async function evidence(name: string, body: unknown): Promise<void> {
  if (!process.env.MC_E2E_EVIDENCE) return;
  mkdirSync(EVIDENCE, { recursive: true });
  writeFileSync(join(EVIDENCE, `${name}.json`), JSON.stringify(body, null, 2));
}

test.describe("Pi", () => {
  test.use({
    daemonEnv: {
      MC_E2E_TERMINAL_BOUNDARY: "1",
      MC_E2E_TERMINAL_AGENT: "pi",
      MISSION_PI_EXTENSION: resolve("dist/pi-integration/extension.js"),
      MISSION_POLL_MS: "100",
      MISSION_DISPATCH_HOOK_READY_MS: "50",
      MISSION_DISPATCH_SETTLE_MS: "0",
    },
  });

  async function installPiIntegration(page: Page, daemon: DaemonHandle): Promise<void> {
    const installed = await page.request.post(`${daemon.baseURL}/api/setup/install`, { data: { id: "pi-integration" } });
    expect(installed.ok(), await installed.text()).toBe(true);
  }

  type CreateRuntime = { additionalSkillPaths: string[] | null; additionalSkills: Array<{ path: string; skills: string[] }> };
  const runtimes = (daemon: DaemonHandle) =>
    recordsIn<CreateRuntime>(join(daemon.recordDir, "pi-sdk"), (file) => file.startsWith("create-runtime-"));

  test("with the preview on, a dispatched Pi SDK session's loader is handed its own skill folder", async ({ dashboard, daemon }) => {
    await installPiIntegration(dashboard, daemon);
    await useRuntime(daemon, "pi", "sdk");
    const skill = await firstSkill(daemon);
    await turnOnPreview(dashboard, daemon);
    await dropLinks(daemon, skill, ["pi-skills", "codex-skills"]);
    await dispatch(dashboard, daemon, "pi", "Summarize the readme", "amazon-bedrock/deepseek.v3.2");

    await expect.poll(() => runtimes(daemon).length, { message: "the fake Pi SDK built a runtime" }).toBeGreaterThan(0);
    const created = runtimes(daemon)[0]!;
    expect(created.additionalSkillPaths).toHaveLength(1);
    const folder = created.additionalSkillPaths![0]!;
    expect(folder.startsWith(sessionSkillsRoot(daemon))).toBe(true);
    expect(folder.endsWith(join("", "pi"))).toBe(true);
    // Pi's loader would find the skill the global links no longer deliver, and only that one.
    expect(created.additionalSkills).toEqual([{ path: folder, skills: [`mission-${skill.id}`] }]);
    expect(readFileSync(join(folder, `mission-${skill.id}`, "SKILL.md"), "utf8")).toContain(`name: ${skill.name}`);
    const manifest = manifestOf(folder);
    expect([manifest.agent, manifest.owner.kind, manifest.skills]).toEqual(["pi", "session", [skill.id]]);
    await evidence("pi-sdk", { created, manifest });
  });

  test("with the preview on, a dispatched Pi terminal is launched with --skill on its own folder", async ({ dashboard, daemon }) => {
    await installPiIntegration(dashboard, daemon);
    await useRuntime(daemon, "pi", "terminal");
    const skill = await firstSkill(daemon);
    await turnOnPreview(dashboard, daemon);
    await dropLinks(daemon, skill, ["pi-skills", "codex-skills"]);
    await dispatch(dashboard, daemon, "pi", "Draft release notes");

    await expect.poll(() => terminalWrapper(daemon)?.text.length ?? 0).toBeGreaterThan(0);
    const escaped = sessionSkillsRoot(daemon).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const wrapper = terminalWrapper(daemon)!;
    const match = new RegExp(`--skill'? '?(${escaped}/[^'"\\s]+)`).exec(wrapper.text);
    expect(match, "the Pi argv names the session skill folder with --skill").not.toBeNull();
    const folder = match![1]!;
    expect(folder.endsWith(join("", "pi"))).toBe(true);
    expect(listed(folder)).toEqual([`mission-${skill.id}`]);
    const manifest = manifestOf(folder);
    expect([manifest.agent, manifest.owner.kind]).toEqual(["pi", "launch-home"]);
    await evidence("pi-terminal", { folder, held: listed(folder), manifest });
  });

  test("with the preview off, a Pi SDK session is handed no skill folder", async ({ dashboard, daemon }) => {
    await installPiIntegration(dashboard, daemon);
    await useRuntime(daemon, "pi", "sdk");
    await dispatch(dashboard, daemon, "pi", "Count the files", "amazon-bedrock/deepseek.v3.2");
    await expect.poll(() => runtimes(daemon).length).toBeGreaterThan(0);
    expect(runtimes(daemon)[0]!.additionalSkillPaths).toBeNull();
    expect(existsSync(join(daemon.home, "session-skills"))).toBe(false);
  });
});

test.describe("Gemini CLI", () => {
  test.use({
    daemonEnv: {
      MC_E2E_TERMINAL_BOUNDARY: "1",
      MC_E2E_TERMINAL_AGENT: "gemini",
      GEMINI_API_KEY: "e2e-mock-key",
      MISSION_POLL_MS: "100",
      MISSION_DISPATCH_HOOK_READY_MS: "50",
      MISSION_DISPATCH_SETTLE_MS: "0",
    },
  });

  type Invocation = { argv: string[]; envHome: string | null; skills: { gemini: string[]; agents: string[] } };
  const acpLaunches = (daemon: DaemonHandle) =>
    recordsIn<Invocation>(join(daemon.recordDir, "gemini")).filter((r) => r.argv.includes("--acp"));

  /** A skill of the operator's own, in the operator's Gemini home: it must still load. */
  function operatorSkill(daemon: DaemonHandle): string {
    const dir = join(daemon.home, "gemini-home", ".gemini", "skills", "operator-own");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "SKILL.md"), "---\nname: operator-own\ndescription: The operator's own skill.\n---\nSay hi.\n");
    return dirname(dir);
  }

  async function turnOnGemini(page: Page, daemon: DaemonHandle): Promise<void> {
    await turnOn(page, daemon, "gemini", /^Gemini CLI and SDK:/, "Gemini CLI and SDK: on");
  }

  test("with the preview on, a dispatched Gemini ACP session loads its own skills beside the operator's", async ({ dashboard, daemon }) => {
    const operatorSkills = operatorSkill(daemon);
    await turnOnGemini(dashboard, daemon);
    const skill = await firstSkill(daemon);
    await turnOnPreview(dashboard, daemon);
    await dropLinks(daemon, skill, ["gemini-skills", "codex-skills"]);
    await dispatch(dashboard, daemon, "gemini", "Summarize the readme");

    await expect.poll(() => acpLaunches(daemon).length, { message: "the fake Gemini started over ACP" }).toBeGreaterThan(0);
    const launched = acpLaunches(daemon)[0]!;
    // The private home, with the session's copy and the operator's own skill both loadable.
    expect(launched.envHome).toMatch(/gemini-home$/);
    expect(launched.envHome).not.toBe(join(daemon.home, "gemini-home"));
    expect(launched.skills.gemini).toEqual([`mission-${skill.id}`, "operator-own"].sort());
    const overlaySkills = join(launched.envHome!, ".gemini", "skills");
    const folder = dirname(realpathSync(join(overlaySkills, `mission-${skill.id}`, "SKILL.md")));
    expect(dirname(folder).startsWith(sessionSkillsRoot(daemon))).toBe(true);
    const manifest = manifestOf(dirname(folder));
    expect([manifest.agent, manifest.owner.kind, manifest.skills]).toEqual(["gemini", "session", [skill.id]]);
    // The operator's own folder is untouched: no copy, no link of ours.
    expect(listed(operatorSkills)).toEqual(["operator-own"]);
    await evidence("gemini-acp", { launched, manifest });
  });

  test("a Gemini terminal session's private home carries its folder, and a toggle reaches it", async ({ dashboard, daemon }) => {
    const operatorSkills = operatorSkill(daemon);
    await turnOnGemini(dashboard, daemon);
    await useRuntime(daemon, "gemini", "terminal");
    const skill = await firstSkill(daemon);
    await turnOnPreview(dashboard, daemon);
    await dropLinks(daemon, skill, ["gemini-skills", "codex-skills"]);
    await dispatch(dashboard, daemon, "gemini", "Draft release notes");

    await expect.poll(() => terminalWrapper(daemon)?.text.length ?? 0).toBeGreaterThan(0);
    const wrapper = terminalWrapper(daemon)!;
    const home = join(dirname(wrapper.path), "gemini-home");
    expect(wrapper.text).toContain("GEMINI_CLI_HOME");
    expect(wrapper.text).toContain(home);
    // Skills alone ask for no trust: no Mission server rides a ship task without a Workflow.
    const skills = join(home, ".gemini", "skills");
    const stat = lstatSync(skills);
    expect(stat.isDirectory() && !stat.isSymbolicLink()).toBe(true);
    expect(listed(skills)).toContain(`mission-${skill.id}`);
    expect(listed(skills)).toContain("operator-own");
    expect(readlinkSync(join(skills, "operator-own"))).toBe(join(operatorSkills, "operator-own"));
    const folder = dirname(readlinkSync(join(skills, `mission-${skill.id}`)));
    expect(manifestOf(folder).owner.kind).toBe("launch-home");
    expect(listed(operatorSkills)).toEqual(["operator-own"]);

    // The operator turns the skill off in Settings > Skills: the copy and its link both go.
    await dashboard.goto(`${daemon.baseURL}/#/settings/skills`);
    const row = dashboard.getByRole("checkbox", { name: new RegExp(`^Enable /${skill.name} in every`) });
    await expect(row).toBeChecked();
    await row.uncheck();
    await expect.poll(() => listed(skills).includes(`mission-${skill.id}`), { message: "the toggle reached the session's home" }).toBe(false);
    expect(listed(folder)).not.toContain(`mission-${skill.id}`);
    expect(listed(skills)).toContain("operator-own");
    await evidence("gemini-terminal", { home, skills: listed(skills), folder, manifest: manifestOf(folder) });
    // Back on: the reconciler links it machine-wide again, and the duplicate rule keeps it out of
    // the folder. (This daemon's link folders are its own, apart from the operator's Gemini
    // home; on a real machine they are the same folder, which the private home mirrors.)
    await row.check();
    await expect.poll(() => existsSync(join(daemon.home, "gemini-skills", `mission-${skill.id}`))).toBe(true);
    await expect.poll(() => manifestOf(folder).skills.includes(skill.id)).toBe(false);
    expect(listed(folder)).not.toContain(`mission-${skill.id}`);
  });

  test("with the preview off, a Gemini ACP session loads the operator's skills as before and no folder is made", async ({ dashboard, daemon }) => {
    operatorSkill(daemon);
    await turnOnGemini(dashboard, daemon);
    await dispatch(dashboard, daemon, "gemini", "Count the files");
    await expect.poll(() => acpLaunches(daemon).length).toBeGreaterThan(0);
    const launched = acpLaunches(daemon)[0]!;
    // No standing instructions and no folder: no private home at all, the operator's own applies.
    expect(launched.envHome).toBe(join(daemon.home, "gemini-home"));
    expect(launched.skills.gemini).toEqual(["operator-own"]);
    expect(existsSync(join(daemon.home, "session-skills"))).toBe(false);
  });
});
