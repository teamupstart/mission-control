import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "@playwright/test";
import { expect, test } from "../fixtures/test.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { recordsIn } from "../fixtures/records.ts";
import { keepGlobalSkillLinks, waitForSessionScopedSkills } from "../fixtures/skills-global-install.ts";

// The scripted terminal boundary, so a terminal launch is observable without a real terminal;
// the SDK fake stays a real subprocess either way.
test.use({
  daemonEnv: {
    MC_E2E_TERMINAL_BOUNDARY: "1",
    MISSION_POLL_MS: "100",
    MISSION_DISPATCH_HOOK_READY_MS: "50",
    MISSION_DISPATCH_SETTLE_MS: "0",
  },
});

// Session-scoped skills (preview), Claude.
//
// The operator turns the preview on in Settings, dispatches a Claude task, and the launched
// agent is handed its own skill folder by `--add-dir`. Only this layer connects those: a
// switch in the browser, a route that stores it, a launch the daemon builds, and a folder on
// disk the agent process is pointed at. No model tokens: the fake claude records its argv.
//
// These cases keep the machine-wide links by turning the global install switch on first, so the
// duplicate rule leaves every skill they deliver out of the bundle. The second case removes one
// link and the bundle carries it. With the switch off the preview removes the links
// (`skills-global-install.spec.ts`).

const EVIDENCE = artifactsDir("session-scoped-skills");

function launchArgvs(daemon: DaemonHandle): string[][] {
  return recordsIn<{ argv?: string[] }>(join(daemon.recordDir, "claude")).map((r) => r.argv ?? []);
}

/**
 * The terminal agent's command line. The scripted terminal boundary records the wrapper it was
 * handed; the wrapper script in the launch's private home is what would exec the agent.
 */
function terminalLaunchText(daemon: DaemonHandle): string {
  const state = join(daemon.home, "terminal-boundary.json");
  if (!existsSync(state)) return "";
  const argv = (JSON.parse(readFileSync(state, "utf8")) as { argv: string[] }).argv;
  const wrapper = argv[1];
  return wrapper && existsSync(wrapper) ? readFileSync(wrapper, "utf8") : "";
}

/** The `--add-dir` values that name a session skill folder, across every recorded launch. */
function skillFolders(daemon: DaemonHandle): string[] {
  if (!existsSync(join(daemon.home, "session-skills"))) return [];
  const root = realpathSync(join(daemon.home, "session-skills"));
  const escaped = root.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const terminal = [...terminalLaunchText(daemon).matchAll(new RegExp(`--add-dir'? '?(${escaped}/[^'"\\s]+)`, "g"))]
    .map((match) => match[1]!);
  if (terminal.length > 0) return terminal;
  // Both spellings: the terminal renders `--add-dir <dir>`, the Agent SDK `--add-dir=<dir>`.
  return launchArgvs(daemon).flatMap((argv) =>
    argv.flatMap((value, index) => {
      const dir = argv[index - 1] === "--add-dir" ? value : value.startsWith("--add-dir=") ? value.slice("--add-dir=".length) : null;
      return dir !== null && dir.startsWith(root) ? [dir] : [];
    }));
}

function heldIn(folder: string): string[] {
  const dir = join(folder, ".claude", "skills");
  return existsSync(dir) ? readdirSync(dir).sort() : [];
}

async function turnOnPreview(page: Page, daemon: DaemonHandle): Promise<void> {
  await keepGlobalSkillLinks(daemon);
  await page.goto(`${daemon.baseURL}/#/settings/feature-flags`);
  const flags = page.getByRole("region", { name: "Feature flags", exact: true });
  await flags.getByRole("textbox", { name: "Filter feature flags" }).fill("session-scoped");
  const row = flags.getByRole("button", { name: /^Session-scoped skills:/ });
  await expect(row).toHaveAttribute("aria-pressed", "false");
  await expect(flags.getByText("Give each Claude, Codex, Pi and Gemini CLI session Mission Control starts or resumes its enabled skills from a private folder of its own.", { exact: false })).toBeVisible();
  if (process.env.MC_E2E_EVIDENCE) {
    mkdirSync(EVIDENCE, { recursive: true });
    await page.screenshot({ path: join(EVIDENCE, "flag-row-off.png") });
  }
  await row.click();
  await expect(flags.getByRole("button", { name: "Session-scoped skills: on" })).toHaveAttribute("aria-pressed", "true");
  if (process.env.MC_E2E_EVIDENCE) await page.screenshot({ path: join(EVIDENCE, "flag-row-on.png") });
  await waitForSessionScopedSkills(daemon);
  await page.goto(`${daemon.baseURL}/#/`);
}

async function dispatchClaude(page: Page, daemon: DaemonHandle, task: string): Promise<void> {
  await page.getByRole("button", { name: "Dispatch" }).click();
  const dialog = page.getByRole("dialog", { name: "Dispatch an agent" });
  await expect(dialog).toBeVisible();
  await dialog.getByPlaceholder("search repos or type a path…").fill(daemon.repo);
  await page.keyboard.press("Escape");
  await dialog.getByPlaceholder("What should this agent do?").fill(task);
  await dialog.getByLabel("Kind").selectOption("ship");
  await dialog.locator("select").filter({ hasText: "finish without a Workflow" }).selectOption("__none");
  const go = dialog.getByRole("button", { name: "Dispatch now" });
  await expect(go).toBeEnabled();
  await go.click();
  await expect(dialog).toBeHidden();
}

async function useRuntime(daemon: DaemonHandle, runtime: "sdk" | "terminal"): Promise<void> {
  const response = await fetch(`${daemon.baseURL}/api/harnesses/config`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ sessionRuntime: { claude: runtime } }),
  });
  expect(response.ok, await response.text()).toBe(true);
}

// The terminal bundle is owned by its launch's private state home; the embedded one by its
// session id, minted before the driver starts.
const RUNTIMES = [
  { runtime: "sdk", owner: "session" },
  { runtime: "terminal", owner: "launch-home" },
] as const;

for (const { runtime, owner } of RUNTIMES) {
test(`with the preview on, a dispatched Claude ${runtime} session is handed its own skill folder`, async ({ dashboard, daemon }) => {
  await useRuntime(daemon, runtime);
  // Claude Code's user config, in this daemon's throwaway HOME. The launch records the skill
  // root as trusted here, so a real terminal would not stop on its add-dir trust question.
  const claudeConfig = join(daemon.home, ".claude.json");
  writeFileSync(claudeConfig, JSON.stringify({ numStartups: 1, projects: {} }, null, 2));

  await turnOnPreview(dashboard, daemon);
  await dispatchClaude(dashboard, daemon, "Summarize the readme");
  await expect(dashboard.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row").first()).toBeVisible();

  await expect.poll(() => skillFolders(daemon).length, {
    message: "the launched claude was handed a session skill folder with --add-dir",
  }).toBe(1);
  const folder = skillFolders(daemon)[0]!;
  expect(folder.endsWith(join("", "claude"))).toBe(true);
  const bundleDir = join(folder, "..");
  const manifest = JSON.parse(readFileSync(join(bundleDir, "manifest.json"), "utf8")) as {
    agent: string;
    skills: string[];
    owner: { kind: string };
  };
  expect(manifest.agent).toBe("claude");
  expect(manifest.owner.kind).toBe(owner);
  // Every shipped skill already reaches Claude through its link in the isolated global folder,
  // so none is copied twice.
  expect(readdirSync(join(daemon.home, "claude-skills")).filter((name) => name.startsWith("mission-")).length).toBeGreaterThan(0);
  expect(manifest.skills).toEqual([]);
  expect(heldIn(folder)).toEqual([]);

  const trusted = JSON.parse(readFileSync(claudeConfig, "utf8")) as { numStartups: number; projects: Record<string, { hasTrustDialogAccepted?: boolean }> };
  expect(trusted.numStartups).toBe(1);
  // Only a terminal is asked; the SDK runs without a TTY, where Claude skips trust dialogs.
  expect(trusted.projects[realpathSync(join(daemon.home, "session-skills"))]?.hasTrustDialogAccepted)
    .toBe(runtime === "terminal" ? true : undefined);
});
}

for (const { runtime } of RUNTIMES) {
test(`a skill with no global link reaches a Claude ${runtime} session through its folder`, async ({ dashboard, daemon }) => {
  await useRuntime(daemon, runtime);
  const view = await (await fetch(`${daemon.baseURL}/api/skills`)).json() as { skills: Array<{ id: string; name: string }> };
  const skill = view.skills[0]!;
  const link = join(daemon.home, "claude-skills", `mission-${skill.id}`);
  await expect.poll(() => existsSync(link), { message: "the shipped reconciler links every enabled skill" }).toBe(true);

  // A machine where Claude Code has run: the terminal launch needs its config to record trust.
  writeFileSync(join(daemon.home, ".claude.json"), JSON.stringify({ projects: {} }));
  await turnOnPreview(dashboard, daemon);
  // The global link fixture goes; the daemon is not told, as when an operator deletes it by hand.
  rmSync(link);
  await dispatchClaude(dashboard, daemon, "Draft release notes");
  await expect(dashboard.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row").first()).toBeVisible();

  await expect.poll(() => skillFolders(daemon).length).toBe(1);
  const folder = skillFolders(daemon)[0]!;
  expect(heldIn(folder)).toEqual([`mission-${skill.id}`]);
  const copied = join(folder, ".claude", "skills", `mission-${skill.id}`, "SKILL.md");
  expect(readFileSync(copied, "utf8")).toContain(`name: ${skill.name}`);
  const manifest = JSON.parse(readFileSync(join(folder, "..", "manifest.json"), "utf8")) as { skills: string[] };
  expect(manifest.skills).toEqual([skill.id]);

  if (process.env.MC_E2E_EVIDENCE) {
    mkdirSync(EVIDENCE, { recursive: true });
    writeFileSync(join(EVIDENCE, `bundle-${runtime}.json`), JSON.stringify({
      argv: launchArgvs(daemon).find((argv) => argv.includes(folder) || argv.includes(`--add-dir=${folder}`)),
      folder,
      held: heldIn(folder),
      manifest,
    }, null, 2));
  }
});
}

test("with the preview off, a dispatched Claude terminal session is handed no skill folder", async ({ dashboard, daemon }) => {
  await useRuntime(daemon, "terminal");
  await dashboard.goto(`${daemon.baseURL}/#/`);
  await dispatchClaude(dashboard, daemon, "Count the files");
  await expect(dashboard.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row").first()).toBeVisible();
  await expect.poll(() => terminalLaunchText(daemon).length).toBeGreaterThan(0);
  expect(terminalLaunchText(daemon)).not.toContain("--add-dir");
  expect(existsSync(join(daemon.home, "session-skills"))).toBe(false);
});

test("with no Claude config to record trust in, a terminal launch starts without its folder instead of stalling", async ({ dashboard, daemon }) => {
  await useRuntime(daemon, "terminal");
  // No ~/.claude.json in this daemon's HOME. Handing the folder over would stop a real terminal
  // on Claude's trust question with "start without it" preselected; the launch carries nothing.
  expect(existsSync(join(daemon.home, ".claude.json"))).toBe(false);
  await turnOnPreview(dashboard, daemon);
  await dispatchClaude(dashboard, daemon, "List the scripts");
  await expect(dashboard.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row").first()).toBeVisible();
  await expect.poll(() => terminalLaunchText(daemon).length).toBeGreaterThan(0);
  expect(terminalLaunchText(daemon)).not.toContain("--add-dir");
  expect(existsSync(join(daemon.home, ".claude.json"))).toBe(false);
});
