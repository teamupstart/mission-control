import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "@playwright/test";
import type { Session } from "../../src/shared/types.ts";
import { resumeLeaseRootPath } from "../../src/server/terminal/resume-lease.ts";
import { expect, test } from "../fixtures/test.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { recordsIn } from "../fixtures/records.ts";
import { keepGlobalSkillLinks, waitForSessionScopedSkills } from "../fixtures/skills-global-install.ts";

// Session-scoped skills (preview), Codex.
//
// The operator turns the preview on in Settings and dispatches a Codex task. An embedded session
// adds its private skill folder as a skill root of its own app-server before any thread opens; a
// terminal session runs with a private `CODEX_HOME` that links back to the operator's Codex home
// and holds the copies in its `skills` folder. Only this layer connects the switch in the
// browser, the route that stores it, the launch the daemon builds, and the folder the agent is
// pointed at. No model tokens: fake-codex records the call and the home it was started with, and
// the scripted terminal boundary records the wrapper a real terminal would run.
//
// These cases keep the machine-wide links by turning the global install switch on first, so the
// duplicate rule leaves every skill they deliver out of the folder. Each case then removes one link,
// after the preview is on, because turning either on reconciles and would write the link back; the
// folder carries that skill.

const EVIDENCE = artifactsDir("codex-session-scoped-skills");

interface SkillsView { skills: Array<{ id: string; name: string }> }
interface ExtraRootsRecord { extraRoots: string[] | null; threadOpened: boolean; codexHome: string | null }

async function turnOnPreview(page: Page, daemon: DaemonHandle): Promise<void> {
  await keepGlobalSkillLinks(daemon);
  await page.goto(`${daemon.baseURL}/#/settings/feature-flags`);
  const flags = page.getByRole("region", { name: "Feature flags", exact: true });
  await flags.getByRole("textbox", { name: "Filter feature flags" }).fill("session-scoped");
  await expect(flags.getByText("Give each Claude, Codex, Pi and Gemini CLI session Mission Control starts or resumes its enabled skills from a private folder of its own.", { exact: false })).toBeVisible();
  const row = flags.getByRole("button", { name: /^Session-scoped skills:/ });
  await expect(row).toHaveAttribute("aria-pressed", "false");
  await row.click();
  await expect(flags.getByRole("button", { name: "Session-scoped skills: on" })).toHaveAttribute("aria-pressed", "true");
  if (process.env.MC_E2E_EVIDENCE) {
    mkdirSync(EVIDENCE, { recursive: true });
    await page.screenshot({ path: join(EVIDENCE, "flag-row-on.png") });
  }
  await waitForSessionScopedSkills(daemon);
  await page.goto(`${daemon.baseURL}/#/`);
}

async function useRuntime(daemon: DaemonHandle, runtime: "sdk" | "terminal"): Promise<void> {
  const response = await fetch(`${daemon.baseURL}/api/harnesses/config`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ sessionRuntime: { codex: runtime } }),
  });
  expect(response.ok, await response.text()).toBe(true);
}

async function dispatchCodex(page: Page, daemon: DaemonHandle, task: string): Promise<void> {
  await page.getByRole("button", { name: "Dispatch" }).click();
  const dialog = page.getByRole("dialog", { name: "Dispatch an agent" });
  await expect(dialog).toBeVisible();
  await dialog.getByPlaceholder("search repos or type a path…").fill(daemon.repo);
  await page.keyboard.press("Escape");
  await dialog.getByPlaceholder("What should this agent do?").fill(task);
  await dialog.getByRole("combobox", { name: /^Agent/ }).selectOption("codex");
  await dialog.locator("select").filter({ hasText: "finish without a Workflow" }).selectOption("__none");
  const go = dialog.getByRole("button", { name: "Dispatch now" });
  await expect(go).toBeEnabled();
  await go.click();
  await expect(dialog).toBeHidden();
}

/** The operator's Codex home in this daemon's throwaway HOME, as a machine where Codex has run. */
function codexHome(daemon: DaemonHandle): string {
  const operator = join(daemon.home, ".codex");
  mkdirSync(join(operator, "sessions"), { recursive: true });
  return operator;
}

/** Remove one skill's link from the isolated `~/.agents/skills`, so the session folder carries it. */
async function unlinkOneSkill(daemon: DaemonHandle): Promise<{ id: string; name: string }> {
  const view = await (await fetch(`${daemon.baseURL}/api/skills`)).json() as SkillsView;
  const skill = view.skills[0]!;
  const link = join(daemon.home, "codex-skills", `mission-${skill.id}`);
  await expect.poll(() => existsSync(link), { message: "the shipped reconciler links every enabled skill" }).toBe(true);
  // The daemon is not told, as when an operator deletes the link by hand.
  rmSync(link);
  return skill;
}

function extraRootsRecords(daemon: DaemonHandle): ExtraRootsRecord[] {
  return recordsIn<ExtraRootsRecord>(join(daemon.recordDir, "codex"), (file) => file.startsWith("skills-extra-roots-"));
}

function sessionSkillsRoot(daemon: DaemonHandle): string {
  return realpathSync(join(daemon.home, "session-skills"));
}

function manifestOf(folder: string): { agent: string; skills: string[]; owner: { kind: string } } {
  return JSON.parse(readFileSync(join(folder, "..", "manifest.json"), "utf8"));
}

test.describe("terminal launches", () => {
  test.use({
    daemonEnv: {
      MC_E2E_TERMINAL_BOUNDARY: "1",
      MC_E2E_TERMINAL_AGENT: "codex",
      MISSION_POLL_MS: "100",
      MISSION_DISPATCH_HOOK_READY_MS: "50",
      MISSION_DISPATCH_SETTLE_MS: "0",
    },
  });

  /** The wrapper the scripted terminal boundary was handed: what a real terminal would run. */
  function terminalLaunchText(daemon: DaemonHandle): string {
    const state = join(daemon.home, "terminal-boundary.json");
    if (!existsSync(state)) return "";
    const wrapper = (JSON.parse(readFileSync(state, "utf8")) as { argv: string[] }).argv[1];
    return wrapper && existsSync(wrapper) ? readFileSync(wrapper, "utf8") : "";
  }

  function exported(text: string, name: string): string | null {
    return text.match(new RegExp(`^export ${name}='([^']*)'$`, "m"))?.[1] ?? null;
  }

  test("with the preview on, a dispatched Codex terminal session runs with its own CODEX_HOME", async ({ dashboard, daemon }) => {
    await useRuntime(daemon, "terminal");
    const operator = codexHome(daemon);
    await turnOnPreview(dashboard, daemon);
    const skill = await unlinkOneSkill(daemon);
    const before = readdirSync(operator).sort();

    await dispatchCodex(dashboard, daemon, "Summarize the readme");
    await expect(dashboard.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row").first()).toBeVisible();
    await expect.poll(() => exported(terminalLaunchText(daemon), "CODEX_HOME"), {
      message: "the launched codex is handed a private CODEX_HOME",
    }).not.toBeNull();

    const overlay = exported(terminalLaunchText(daemon), "CODEX_HOME")!;
    expect(overlay).toMatch(new RegExp(`^${sessionSkillsRoot(daemon).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/launch-[^/]+/codex$`));
    expect(exported(terminalLaunchText(daemon), "CODEX_SQLITE_HOME")).toBe(operator);
    // It reads and writes the operator's own state through links: rollouts land where discovery
    // and `codex resume` read them.
    expect(readlinkSync(join(overlay, "sessions"))).toBe(join(operator, "sessions"));
    // Its `skills` is its own folder, with the copy of the skill no global link delivers.
    expect(lstatSync(join(overlay, "skills")).isSymbolicLink()).toBe(false);
    expect(readdirSync(join(overlay, "skills"))).toEqual([`mission-${skill.id}`]);
    expect(readFileSync(join(overlay, "skills", `mission-${skill.id}`, "SKILL.md"), "utf8")).toContain(`name: ${skill.name}`);
    const manifest = manifestOf(overlay);
    expect(manifest).toMatchObject({ agent: "codex", skills: [skill.id], owner: { kind: "launch-home" } });
    // Nothing was written into the operator's Codex home.
    expect(readdirSync(operator).sort()).toEqual(before);
    expect(existsSync(join(operator, "skills"))).toBe(false);

    if (process.env.MC_E2E_EVIDENCE) {
      mkdirSync(EVIDENCE, { recursive: true });
      writeFileSync(join(EVIDENCE, "terminal-launch.json"), JSON.stringify({
        codexHome: overlay,
        codexSqliteHome: exported(terminalLaunchText(daemon), "CODEX_SQLITE_HOME"),
        overlay: readdirSync(overlay).sort().map((name) => {
          const path = join(overlay, name);
          return lstatSync(path).isSymbolicLink() ? `${name} -> ${readlinkSync(path)}` : `${name}/ (${readdirSync(path).join(", ")})`;
        }),
        manifest,
        operatorHomeBefore: before,
        operatorHomeAfter: readdirSync(operator).sort(),
      }, null, 2));
    }
  });

  test("with the preview on, a Codex home that has never recorded a session gets an empty sessions folder and the skills", async ({ dashboard, daemon }) => {
    await useRuntime(daemon, "terminal");
    // A machine where Codex has never recorded a session: no `sessions` folder in its home.
    const operator = join(daemon.home, ".codex");
    rmSync(join(operator, "sessions"), { recursive: true, force: true });
    await turnOnPreview(dashboard, daemon);
    const skill = await unlinkOneSkill(daemon);
    const before = existsSync(operator) ? readdirSync(operator).sort() : [];

    await dispatchCodex(dashboard, daemon, "Describe the layout");
    await expect(dashboard.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row").first()).toBeVisible();
    await expect.poll(() => exported(terminalLaunchText(daemon), "CODEX_HOME"), {
      message: "the launch still gets its private CODEX_HOME",
    }).not.toBeNull();

    const overlay = exported(terminalLaunchText(daemon), "CODEX_HOME")!;
    expect(readdirSync(join(overlay, "skills"))).toEqual([`mission-${skill.id}`]);
    // The one thing made in the operator's home: the folder the rollouts are linked to, a real
    // folder there (fake-codex may already have written its rollout into it).
    expect(lstatSync(join(operator, "sessions")).isDirectory()).toBe(true);
    expect(readlinkSync(join(overlay, "sessions"))).toBe(join(operator, "sessions"));
    expect(readdirSync(operator).sort()).toEqual([...new Set([...before, "sessions"])].sort());
    expect(existsSync(join(operator, "skills"))).toBe(false);
  });

  test("with the preview on, a machine where Codex has never run gets an empty Codex home and the skills", async ({ dashboard, daemon }) => {
    await useRuntime(daemon, "terminal");
    const operator = join(daemon.home, ".codex");
    await turnOnPreview(dashboard, daemon);
    const skill = await unlinkOneSkill(daemon);
    // Removed last: the daemon's own setup (MCP trust, for one) writes into this home on its way up.
    rmSync(operator, { recursive: true, force: true });

    await dispatchCodex(dashboard, daemon, "Name the entry point");
    await expect(dashboard.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row").first()).toBeVisible();
    await expect.poll(() => exported(terminalLaunchText(daemon), "CODEX_HOME"), {
      message: "the launch still gets its private CODEX_HOME",
    }).not.toBeNull();

    const overlay = exported(terminalLaunchText(daemon), "CODEX_HOME")!;
    expect(readdirSync(join(overlay, "skills"))).toEqual([`mission-${skill.id}`]);
    expect(exported(terminalLaunchText(daemon), "CODEX_SQLITE_HOME")).toBe(operator);
    // The home is made with the folder the rollouts are linked to, and nothing else of ours.
    expect(lstatSync(operator).isDirectory()).toBe(true);
    expect(lstatSync(join(operator, "sessions")).isDirectory()).toBe(true);
    expect(readlinkSync(join(overlay, "sessions"))).toBe(join(operator, "sessions"));
    expect(existsSync(join(operator, "skills"))).toBe(false);
  });

  test("with the preview off, a dispatched Codex terminal session keeps the operator's CODEX_HOME", async ({ dashboard, daemon }) => {
    await useRuntime(daemon, "terminal");
    codexHome(daemon);
    await dashboard.goto(`${daemon.baseURL}/#/`);
    await dispatchCodex(dashboard, daemon, "Count the files");
    await expect(dashboard.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row").first()).toBeVisible();
    await expect.poll(() => terminalLaunchText(daemon).length).toBeGreaterThan(0);
    expect(exported(terminalLaunchText(daemon), "CODEX_HOME")).toBeNull();
    expect(existsSync(join(daemon.home, "session-skills"))).toBe(false);
  });
});

test.describe("embedded launches", () => {
  test.use({ daemonEnv: { MC_E2E_CODEX_ON_DAEMON_PATH_ONLY: "1" } });

  test("with the preview on, a Codex SDK session adds its folder as a skill root before its thread, on launch and restore", async ({ dashboard, daemon }) => {
    await useRuntime(daemon, "sdk");
    const operator = codexHome(daemon);
    await turnOnPreview(dashboard, daemon);
    const skill = await unlinkOneSkill(daemon);
    await dispatchCodex(dashboard, daemon, "Draft release notes");

    const live = async (): Promise<Session | undefined> =>
      (await (await dashboard.request.get(`${daemon.baseURL}/api/sessions`)).json())[0];
    await expect.poll(async () => (await live())?.state).toBe("idle");
    const session = (await live())!;
    await expect.poll(() => extraRootsRecords(daemon).length).toBe(1);
    // Keyed by the session id, spelled as a folder name.
    const root = join(sessionSkillsRoot(daemon), session.id.replace(/[^A-Za-z0-9._-]/g, "_"), "codex", "skills");
    const [launched] = extraRootsRecords(daemon);
    // Before any thread opened, on an app-server that keeps the operator's own home.
    expect(launched).toEqual({ extraRoots: [root], threadOpened: false, codexHome: operator });
    expect(readdirSync(root)).toEqual([`mission-${skill.id}`]);
    expect(manifestOf(join(root, ".."))).toMatchObject({ agent: "codex", skills: [skill.id], owner: { kind: "session" } });

    // A daemon restart restores the session on a new app-server, which is handed the folder again
    // before it resumes the thread.
    await dashboard.goto("about:blank");
    await daemon.shutdown();
    await daemon.restart();
    await expect.poll(() => extraRootsRecords(daemon).length, { timeout: 30_000 }).toBe(2);
    const restored = extraRootsRecords(daemon)[1]!;
    expect(restored).toEqual({ extraRoots: [root], threadOpened: false, codexHome: operator });
    await expect.poll(() => existsSync(join(daemon.recordDir, "codex", "resume-started.json"))).toBe(true);
    await expect.poll(async () => [(await live())?.id, (await live())?.state]).toEqual([session.id, "idle"]);
    // The restarted daemon's reconcile put the removed link back, so the restored folder leaves
    // that skill to it: one source, never two.
    expect(existsSync(join(daemon.home, "codex-skills", `mission-${skill.id}`))).toBe(true);
    expect(readdirSync(root)).toEqual([]);

    if (process.env.MC_E2E_EVIDENCE) {
      mkdirSync(EVIDENCE, { recursive: true });
      writeFileSync(join(EVIDENCE, "sdk-launch-and-restore.json"), JSON.stringify({ launched, restored, held: readdirSync(root) }, null, 2));
    }
  });

  test("continuing a Codex SDK session in a terminal resumes it with its own CODEX_HOME", async ({ dashboard, daemon }) => {
    await useRuntime(daemon, "sdk");
    const operator = codexHome(daemon);
    await turnOnPreview(dashboard, daemon);
    const skill = await unlinkOneSkill(daemon);
    await dispatchCodex(dashboard, daemon, "continue this codex conversation in a terminal");

    await dashboard.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row").first().click();
    const card = dashboard.locator(".console-detail");
    const chooser = card.locator(".conv-launch").getByRole("button", { name: /Codex/ });
    await expect(chooser).toBeEnabled();
    const [{ agentSessionId }] = await (await fetch(`${daemon.baseURL}/api/sessions`)).json() as Array<{ agentSessionId: string }>;
    await chooser.click();
    const menu = card.getByRole("menu", { name: /resume this conversation in/ });
    await menu.getByRole("menuitem").filter({ hasText: "cmux" }).click();
    await expect(menu).toBeHidden();

    // The managed resume's launch record: the argv and environment its guard starts the agent with.
    const homes = join(resumeLeaseRootPath(daemon.home), "homes");
    const resumeLaunch = (): { argv: string[]; env: Record<string, string> } | null => {
      if (!existsSync(homes)) return null;
      for (const lease of readdirSync(homes)) {
        const path = join(homes, lease, "launch.json");
        if (existsSync(path)) return JSON.parse(readFileSync(path, "utf8"));
      }
      return null;
    };
    await expect.poll(() => resumeLaunch()?.env.CODEX_HOME ?? null, { timeout: 15_000 }).not.toBeNull();
    const { argv, env } = resumeLaunch()!;
    expect(argv).toContain("resume");
    expect(argv).toContain(agentSessionId);
    const overlay = env.CODEX_HOME!;
    expect(overlay.startsWith(`${sessionSkillsRoot(daemon)}/launch-`)).toBe(true);
    expect(env.CODEX_SQLITE_HOME).toBe(operator);
    // The resumed conversation's rollout is the operator's, reached through the linked folder.
    expect(readlinkSync(join(overlay, "sessions"))).toBe(join(operator, "sessions"));
    expect(readdirSync(join(overlay, "skills"))).toEqual([`mission-${skill.id}`]);
    expect(manifestOf(overlay)).toMatchObject({ agent: "codex", skills: [skill.id], owner: { kind: "launch-home" } });

    if (process.env.MC_E2E_EVIDENCE) {
      mkdirSync(EVIDENCE, { recursive: true });
      writeFileSync(join(EVIDENCE, "terminal-resume.json"), JSON.stringify({
        argv, codexHome: env.CODEX_HOME, codexSqliteHome: env.CODEX_SQLITE_HOME, held: readdirSync(join(overlay, "skills")),
      }, null, 2));
    }
  });

  test("with the preview off, a Codex SDK session adds no skill root", async ({ dashboard, daemon }) => {
    await useRuntime(daemon, "sdk");
    await dispatchCodex(dashboard, daemon, "List the scripts");
    const live = async (): Promise<Session | undefined> =>
      (await (await dashboard.request.get(`${daemon.baseURL}/api/sessions`)).json())[0];
    await expect.poll(async () => (await live())?.state).toBe("idle");
    expect(extraRootsRecords(daemon)).toEqual([]);
    expect(existsSync(join(daemon.home, "session-skills"))).toBe(false);
  });
});
