import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import type { Locator, Page } from "@playwright/test";
import { expect, test } from "../fixtures/test.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { disableSessionScopedSkills } from "../fixtures/skills-global-install.ts";
import { withDaemonDb } from "../fixtures/daemon-db.ts";

// Session-scoped skills, the global cleanup and its switch.
//
// The operator turns the flag on in Settings. Mission Control stops filling the machine-wide
// skills folders and removes the links it created there, every Mission Control session gets its
// skills from its own folder, and Settings > Skills offers one switch that puts the links back.
// Only this layer connects the flag in the browser, the reconcile it triggers, the folders on
// disk and the panel that reports them. Each daemon's skills folders are its own isolated ones
// (`claude-skills`, `codex-skills`, `pi-skills` in its home). No model tokens: fake agents.

test.use({
  daemonEnv: {
    MC_E2E_TERMINAL_BOUNDARY: "1",
    MISSION_POLL_MS: "100",
    MISSION_DISPATCH_HOOK_READY_MS: "50",
    MISSION_DISPATCH_SETTLE_MS: "0",
  },
});

const EVIDENCE = artifactsDir("skills-global-install");
const FOLDERS = ["claude-skills", "codex-skills", "pi-skills"] as const;

/** Mission Control's links in one of this daemon's isolated global skills folders. */
function ours(daemon: DaemonHandle, folder: string): string[] {
  const dir = join(daemon.home, folder);
  return existsSync(dir) ? readdirSync(dir).filter((name) => name.startsWith("mission-")).sort() : [];
}

async function screenshot(page: Page, name: string): Promise<void> {
  if (!process.env.MC_E2E_EVIDENCE) return;
  mkdirSync(EVIDENCE, { recursive: true });
  await page.screenshot({ path: join(EVIDENCE, `${name}.png`) });
}

async function turnOnSessionScopedSkills(page: Page, daemon: DaemonHandle): Promise<void> {
  await page.goto(`${daemon.baseURL}/#/settings/feature-flags`);
  const flags = page.getByRole("region", { name: "Feature flags", exact: true });
  await flags.getByRole("textbox", { name: "Filter feature flags" }).fill("session-scoped");
  const row = flags.getByRole("button", { name: /^Session-scoped skills:/ });
  await expect(row).toHaveAttribute("aria-pressed", "false");
  // The flag says what turning it on does to the global folders before the operator clicks.
  await expect(flags.getByText(
    "Mission Control stops installing them for every session on this machine unless Settings > Skills keeps them installed.",
    { exact: false },
  )).toBeVisible();
  await row.click();
  await expect(flags.getByRole("button", { name: "Session-scoped skills: on" })).toHaveAttribute("aria-pressed", "true");
}

test("turning on session-scoped delivery removes Mission Control's global links, and the Skills switch puts them back", async ({ dashboard, daemon }) => {
  await disableSessionScopedSkills(daemon);
  const view = await (await fetch(`${daemon.baseURL}/api/skills`)).json() as { skills: Array<{ id: string; name: string }> };
  const linked = view.skills.map((skill) => `mission-${skill.id}`).sort();
  for (const folder of FOLDERS) {
    await expect.poll(() => ours(daemon, folder), { message: `the shipped reconciler fills ${folder}` }).toEqual(linked);
  }

  // Flag off: the panel is the one that shipped. No switch, the global copy, the Writes ~/ badge.
  await dashboard.goto(`${daemon.baseURL}/#/settings/skills`);
  const head = dashboard.locator(".settings-panel-head");
  await expect(head.getByRole("heading", { name: "Skills" })).toBeVisible();
  await expect(head.getByText("Writes ~/", { exact: true })).toBeVisible();
  await expect(dashboard.getByText("so they reach every", { exact: false })).toBeVisible();
  await expect(dashboard.getByRole("checkbox", { name: "Also install for sessions Mission Control didn't start" })).toHaveCount(0);

  // Turning the flag back on removes Mission Control's links.
  await turnOnSessionScopedSkills(dashboard, daemon);
  for (const folder of FOLDERS) {
    await expect.poll(() => ours(daemon, folder), { message: `session-scoped delivery cleared ${folder}` }).toEqual([]);
  }

  await dashboard.goto(`${daemon.baseURL}/#/settings/skills`);
  const globalSwitch = dashboard.getByRole("checkbox", { name: "Also install for sessions Mission Control didn't start" });
  await expect(globalSwitch).toBeVisible();
  await expect(globalSwitch).not.toBeChecked();
  await expect(dashboard.getByText("sessions Mission Control starts", { exact: true })).toBeVisible();
  for (const dir of ["~/.claude/skills", "~/.agents/skills", "~/.pi/agent/skills"]) {
    await expect(dashboard.locator("[data-anchor='skills/global-install'] code", { hasText: dir })).toBeVisible();
  }
  const delivery = dashboard.getByRole("list", { name: "Skill delivery by harness" });
  for (const harness of ["Claude Code", "Codex", "Pi"]) {
    await expect(delivery.getByRole("listitem").filter({ hasText: harness })).toContainText("Loaded per session");
  }
  await expect(delivery.getByText("installed globally", { exact: false })).toHaveCount(0);
  // Nothing in the home folders is written while the switch is off, so the badge stops saying so.
  await expect(head.getByText("This machine", { exact: true })).toBeVisible();
  await expect(head.getByText("Writes ~/", { exact: true })).toHaveCount(0);
  await expect(dashboard.getByRole("checkbox", { name: new RegExp(`^Enable /${view.skills[0]!.name} in every .* session Mission Control starts$`) })).toBeChecked();
  await screenshot(dashboard, "switch-off");

  // On: every folder is filled again and the panel says where the skills now go.
  await globalSwitch.check();
  for (const folder of FOLDERS) {
    await expect.poll(() => ours(daemon, folder), { message: `the switch refilled ${folder}` }).toEqual(linked);
  }
  await expect(globalSwitch).toBeChecked();
  for (const harness of ["Claude Code", "Codex", "Pi"]) {
    await expect(delivery.getByRole("listitem").filter({ hasText: harness })).toContainText("Loaded per session, and installed globally");
  }
  await expect(head.getByText("Writes ~/", { exact: true })).toBeVisible();
  await expect(dashboard.getByText("They are also installed globally", { exact: false })).toBeVisible();
  await screenshot(dashboard, "switch-on");

  // Off again: the links go, and the choice survives a reload.
  await globalSwitch.uncheck();
  for (const folder of FOLDERS) await expect.poll(() => ours(daemon, folder)).toEqual([]);
  await dashboard.reload();
  await expect(dashboard.getByRole("checkbox", { name: "Also install for sessions Mission Control didn't start" })).not.toBeChecked();
});

test("a skill folder the operator wrote survives the cleanup", async ({ dashboard, daemon }) => {
  await disableSessionScopedSkills(daemon);
  const view = await (await fetch(`${daemon.baseURL}/api/skills`)).json() as { skills: Array<{ id: string }> };
  await expect.poll(() => ours(daemon, "claude-skills").length).toBe(view.skills.length);
  // A real folder under our prefix: somebody's own work, never a link of ours.
  const own = join(daemon.home, "claude-skills", "mission-hand-written");
  mkdirSync(own);
  await turnOnSessionScopedSkills(dashboard, daemon);
  await expect.poll(() => ours(daemon, "claude-skills")).toEqual(["mission-hand-written"]);
  expect(existsSync(own)).toBe(true);
});

test("Claude and Codex launches get private skills and write no global links by default", async ({ dashboard, daemon }) => {
  const runtime = await fetch(`${daemon.baseURL}/api/harnesses/config`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ sessionRuntime: { claude: "sdk", codex: "sdk" } }),
  });
  expect(runtime.ok, await runtime.text()).toBe(true);
  mkdirSync(join(daemon.home, ".codex", "sessions"), { recursive: true });
  for (const folder of FOLDERS) await expect.poll(() => ours(daemon, folder)).toEqual([]);

  for (const [agent, task] of [["claude", "Summarize the readme"], ["codex", "Count the files"]] as const) {
    await dashboard.goto(`${daemon.baseURL}/#/`);
    await dashboard.getByRole("button", { name: "Dispatch" }).click();
    const dialog = dashboard.getByRole("dialog", { name: "Dispatch an agent" });
    await expect(dialog).toBeVisible();
    await dialog.getByPlaceholder("search repos or type a path…").fill(daemon.repo);
    await dashboard.keyboard.press("Escape");
    await dialog.getByRole("combobox", { name: /^Agent/ }).selectOption(agent);
    await dialog.getByPlaceholder("What should this agent do?").fill(task);
    await dialog.locator("select").filter({ hasText: "finish without a Workflow" }).selectOption("__none");
    const go = dialog.getByRole("button", { name: "Dispatch now" });
    await expect(go).toBeEnabled();
    await go.click();
    await expect(dialog).toBeHidden();
  }

  // One private folder per launch, each holding every enabled skill: no link delivers any of them.
  const view = await (await fetch(`${daemon.baseURL}/api/skills`)).json() as { skills: Array<{ id: string }> };
  const root = join(daemon.home, "session-skills");
  const manifests = (): Array<{ agent: string; skills: string[] }> => existsSync(root)
    ? readdirSync(realpathSync(root))
      .map((key) => join(root, key, "manifest.json"))
      .filter((path) => existsSync(path))
      .map((path) => JSON.parse(readFileSync(path, "utf8")) as { agent: string; skills: string[] })
    : [];
  await expect.poll(() => manifests().map((m) => m.agent).sort(), { message: "each launch made its own folder" }).toEqual(["claude", "codex"]);
  for (const manifest of manifests()) expect(manifest.skills).toEqual(view.skills.map((skill) => skill.id).sort());
  for (const folder of FOLDERS) expect(ours(daemon, folder), folder).toEqual([]);
});

const NOTICE = "Mission Control skills are no longer installed globally";

/** Every notice row Mission Control has posted, read or not. */
function notices(daemon: DaemonHandle): number {
  return withDaemonDb(daemon, (db) =>
    (db.prepare("SELECT COUNT(*) AS n FROM reports WHERE author_key = 'mission-control'").get() as { n: number }).n);
}

async function openInbox(page: Page): Promise<Locator> {
  const inbox = page.getByRole("dialog", { name: "Attention inbox" });
  await expect(async () => {
    if (!(await inbox.isVisible())) await page.locator("button.pulse-seg", { hasText: "to read" }).click({ timeout: 3000 });
    await expect(inbox).toBeVisible({ timeout: 3000 });
  }).toPass({ timeout: 45_000 });
  return inbox;
}

test("the first removal raises one inbox notice from Mission Control, and later removals raise none", async ({ dashboard, daemon }) => {
  await disableSessionScopedSkills(daemon);
  await expect.poll(() => ours(daemon, "claude-skills").length).toBeGreaterThan(0);
  expect(notices(daemon)).toBe(0);
  await turnOnSessionScopedSkills(dashboard, daemon);
  await expect.poll(() => notices(daemon), { message: "the cleanup posted its notice" }).toBe(1);

  await dashboard.goto(`${daemon.baseURL}/#/`);
  const inbox = await openInbox(dashboard);
  await inbox.getByRole("listbox", { name: "Inbox items" }).getByRole("option", { name: new RegExp(NOTICE) }).click();
  const card = inbox.getByRole("region", { name: "Selected item" }).getByRole("article", { name: `Report: ${NOTICE}` });
  await expect(card.getByText("Mission Control", { exact: true })).toBeVisible();
  for (const folder of FOLDERS) await expect(card.getByText(folder, { exact: false }).first()).toBeVisible();
  await expect(card.getByText("mission-", { exact: false }).first()).toBeVisible();
  await expect(card.getByText("Also install for sessions Mission Control didn't start", { exact: false })).toBeVisible();
  // Nobody to answer: no reply box and no follow-up, only Mark read.
  await expect(card.getByText("Mission Control posted this notice. There is no one to reply to.")).toBeVisible();
  await expect(card.getByRole("textbox")).toHaveCount(0);
  await screenshot(dashboard, "inbox-notice");
  await card.getByRole("button", { name: "Mark read" }).click();
  await expect(inbox.getByRole("listbox", { name: "Inbox items" }).getByRole("option", { name: new RegExp(NOTICE) })).toHaveCount(0);

  // The switch on and off again removes the links a second time, and says nothing.
  for (const globalInstall of [true, false]) {
    const response = await fetch(`${daemon.baseURL}/api/skills/config`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ globalInstall }),
    });
    expect(response.ok, await response.text()).toBe(true);
  }
  for (const folder of FOLDERS) expect(ours(daemon, folder)).toEqual([]);
  expect(notices(daemon)).toBe(1);
});
