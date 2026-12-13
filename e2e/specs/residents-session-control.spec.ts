import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import type { Locator, Page } from "@playwright/test";
import { _electron as electron } from "playwright";
import { buildSync } from "esbuild";

import { expect, test } from "../fixtures/test.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { withDaemonDb } from "../fixtures/daemon-db.ts";
import { expectContentClearsBorder } from "../fixtures/modal-inset.ts";
import type { ResidentProfile } from "../../src/shared/residents.ts";

// A resident profile with Control other sessions on gets the existing session-control grant only
// from the operator's Launch or Restart on new profile click in the desktop app: the shell arms
// that one launch, the daemon consumes it over its private channel, and the grant survives a
// daemon restart for the same conversation. A standalone browser launch starts without control and says so, in
// Dispatch, in the dock and in the Console band. No model tokens are spent: every agent binary is
// the fake from `fixtures/fake-agents.ts`.

const PERSONA = "Code Risk Reviewer";
const PERSONA_ID = "builtin:code-risk-reviewer";
const PROFILE = "Fleet Steward";
const EVIDENCE = artifactsDir("residents-session-control");

test.use({ daemonEnv: { MC_E2E_RESIDENT_WORKSPACE: "1" } });

async function capture(target: Page | Locator, name: string): Promise<void> {
  if (!process.env.MC_E2E_EVIDENCE) return;
  mkdirSync(EVIDENCE, { recursive: true });
  if ("mouse" in target) await target.mouse.move(0, 0);
  await target.screenshot({ path: `${EVIDENCE}${name}.png` });
  console.log(`CAPTURED e2e/.artifacts/residents-session-control/${name}.png`);
}

async function api<T>(daemon: DaemonHandle, path: string, body?: unknown, method = "POST"): Promise<T> {
  const response = await fetch(`${daemon.baseURL}${path}`, {
    method: body === undefined ? "GET" : method,
    headers: { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!response.ok) throw new Error(`${path} answered ${response.status}: ${await response.text()}`);
  return await response.json() as T;
}

interface LiveSession {
  id: string;
  agent: string;
  state: string;
  sessionControlEnabled?: boolean;
  sessionInspectionOnly?: boolean;
  task: { id: string; kind: string } | null;
}

async function residentSessions(daemon: DaemonHandle): Promise<LiveSession[]> {
  return (await api<LiveSession[]>(daemon, "/api/sessions")).filter((s) => s.task?.kind === "resident");
}

/** Wait for the one resident session to settle idle, and return it. */
async function idleResident(daemon: DaemonHandle, count = 1): Promise<LiveSession> {
  let found: LiveSession[] = [];
  await expect.poll(async () => {
    found = await residentSessions(daemon);
    return found.length === count && found.every((s) => s.state === "idle");
  }, { timeout: 60_000 }).toBe(true);
  return found.at(-1)!;
}

/** Open the resident in the Console and return its band. */
async function band(page: Page, daemon: DaemonHandle): Promise<Locator> {
  await page.goto(`${daemon.baseURL}/#/fleet`);
  await page.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row").filter({ hasText: PROFILE }).first().click();
  const found = page.getByRole("group", { name: `Resident ${PROFILE}` });
  await expect(found).toBeVisible();
  return found;
}

/**
 * The real sandboxed desktop shell with the production preload, registering the resident Launch
 * click through the same `serveDashboardClick` registrar main uses.
 */
async function launchDesktop(daemon: DaemonHandle) {
  const authorizationModule = join(daemon.home, "session-control-authorization.cjs");
  buildSync({
    stdin: {
      contents: 'export * from "./src/main/session-control-authorization.ts"; export * from "./src/main/dashboard-click-ipc.ts";',
      resolveDir: process.cwd(),
      loader: "ts",
    },
    outfile: authorizationModule,
    bundle: true,
    platform: "node",
    format: "cjs",
  });
  return electron.launch({
    args: [fileURLToPath(new URL("../fixtures/desktop-session-control.cjs", import.meta.url)), authorizationModule],
  });
}

async function startDesktopDaemon(application: Awaited<ReturnType<typeof launchDesktop>>, daemon: DaemonHandle): Promise<void> {
  const pid = await application.evaluate(async (_electron, config) =>
    (globalThis as unknown as { startControlDaemon(config: unknown): Promise<number> }).startControlDaemon(config),
  daemon.desktopLaunchConfig());
  await expect.poll(async () => {
    const response = await fetch(`${daemon.baseURL}/api/health`).catch(() => null);
    return response?.ok ? (await response.json() as { pid: number }).pid : null;
  }, { timeout: 60_000 }).toBe(pid);
}

/** A profile with Control other sessions on and a default repository, authored over HTTP. */
function createControlProfile(daemon: DaemonHandle): Promise<{ id: string; revision: number }> {
  return api(daemon, "/api/residents/profiles", {
    settings: { loop: { enabled: true },
      identity: { name: PROFILE },
      persona: { personaId: PERSONA_ID },
      workspace: { defaultRepoRoot: daemon.repo },
      authority: { controlOtherSessions: true },
    },
  });
}

async function restartOnNewProfile(page: Page, daemon: DaemonHandle, profileId: string, granted: boolean) {
  const profile = (await api<ResidentProfile[]>(daemon, "/api/residents/profiles")).find((entry) => entry.id === profileId)!;
  await api(daemon, `/api/residents/profiles/${profileId}`, {
    expectedRevision: profile.revision,
    settings: { ...profile.settings, instructions: { markdown: "Watch the updated fleet." } },
  }, "PATCH");
  const residentBand = await band(page, daemon);
  await residentBand.getByRole("button", { name: "Restart on new profile", exact: true }).click();
  const prompt = page.getByRole("dialog", { name: "Complete task and close session" });
  await expect(prompt).toBeVisible();
  await expectContentClearsBorder(prompt);
  await prompt.getByRole("button", { name: "Cancel", exact: true }).click();
  await page.getByRole("button", { name: "Open new session", exact: true }).click();
  await idleResident(daemon, 2);
  await expect(residentBand).toContainText("revision 2");
  await expect(residentBand.getByRole("status").filter({ hasText: granted ? "control granted" : "control not granted" })).toBeVisible();
  await expect(page.locator(".console-detail").getByRole("button", { name: granted ? "Session control: On" : "Session control: Off" }).first()).toBeVisible();
  await capture(page, granted ? "11-upgraded-resident-control-granted" : "12-browser-upgraded-resident-no-control");
}

test("a browser Restart on new profile does not grant session control", async ({ dashboard, daemon }) => {
  await api(daemon, "/api/ui/config", { layout: "console", conversationView: "chat", residentPlacement: "fleet" }, "PUT");
  const profile = await createControlProfile(daemon);
  await api(daemon, `/api/residents/profiles/${profile.id}/launch`, { repoRoot: daemon.repo, requestId: "browser-original" });
  await idleResident(daemon);
  await restartOnNewProfile(dashboard, daemon, profile.id, false);
  for (const session of await residentSessions(daemon)) expect(session.sessionControlEnabled).toBe(false);
});

test("a resident launched from the standalone browser starts without session control, and every launch surface says so", async ({
  dashboard,
  daemon,
}) => {
  await api(daemon, "/api/ui/config", { layout: "console", conversationView: "chat", residentPlacement: "fleet" }, "PUT");

  // The editor's Authority section: off by default, and explicit about the one way it is granted.
  await dashboard.goto(`${daemon.baseURL}/#/residents`);
  await dashboard.getByRole("complementary", { name: "Resident profiles" }).getByRole("button", { name: "New" }).click();
  const editor = dashboard.getByRole("region", { name: "New resident profile" });
  await editor.getByLabel("Name").fill(PROFILE);
  await editor.getByRole("combobox", { name: "Persona" }).selectOption({ label: `${PERSONA} · built-in` });
  await editor.getByLabel("Default repository").fill(daemon.repo);
  await dashboard.keyboard.press("Escape");
  const control = editor.getByRole("checkbox", { name: "Control other sessions" });
  await expect(control).not.toBeChecked();
  await expect(editor).toContainText("Only your Launch click in the Mission Control desktop app grants it");
  await control.check();
  await control.scrollIntoViewIfNeeded();
  await capture(dashboard, "01-authority-section");
  await editor.getByRole("button", { name: "Save" }).click();
  const saved = dashboard.getByRole("region", { name: `Resident profile ${PROFILE}` });
  await expect(saved).toContainText("Revision 1");

  // Dispatch says, before anything is sent, that this launch will not carry control.
  await saved.getByRole("button", { name: "Launch" }).click();
  const dialog = dashboard.getByRole("dialog", { name: "Dispatch an agent" });
  await expect(dialog).toContainText("control: on");
  const note = dialog.getByRole("note");
  await expect(note).toContainText("only a Launch click in the Mission Control desktop app grants it");
  await expect(note).toContainText("this resident starts without session control");
  await capture(dialog, "02-dispatch-browser-note");
  await dialog.getByRole("button", { name: "Launch resident" }).click();
  await expect(dialog).toBeHidden({ timeout: 60_000 });

  const first = await idleResident(daemon);
  expect(first.sessionControlEnabled).toBe(false);

  // The Console band: "control not granted", beside the existing menu, which the browser cannot use.
  const residentBand = await band(dashboard, daemon);
  await expect(residentBand.getByRole("status").filter({ hasText: "control not granted" })).toBeVisible();
  await residentBand.getByRole("button", { name: "Session control: Off" }).click();
  const menu = dashboard.getByRole("menu", { name: "Control other sessions" });
  await expect(menu).toContainText("Open the desktop app to change session control.");
  await expect(menu.getByRole("menuitemradio", { name: "On", exact: true })).toBeDisabled();
  await capture(dashboard, "03-band-control-not-granted");
  await dashboard.keyboard.press("Escape");
  await expect(menu).toBeHidden();

  // The dock's Launch says so too, once its resident is running, and its live rows carry the status.
  await dashboard.getByRole("button", { name: /^Residents - \d+ live$/ }).click();
  const dock = dashboard.getByRole("dialog", { name: "Residents" });
  await dock.getByRole("button", { name: `Launch ${PROFILE}` }).click();
  await expect(dock.getByRole("status").filter({ hasText: "Started without session control" })).toBeVisible({ timeout: 60_000 });
  await idleResident(daemon, 2);
  // Each live card's footer badge: one word, named by the band's full sentence.
  const badges = dock.getByRole("status", { name: "control not granted", exact: true });
  await expect(badges).toHaveCount(2);
  await expect(badges).toHaveText(["No control", "No control"]);
  await capture(dashboard, "04-dock-control-not-granted");
  for (const session of await residentSessions(daemon)) expect(session.sessionControlEnabled).toBe(false);
});

test("a launch whose session control is still pending closes Dispatch at once, and the dock says so", async ({ dashboard, daemon }) => {
  await api(daemon, "/api/ui/config", { layout: "console", conversationView: "chat", residentPlacement: "fleet" }, "PUT");
  const profile = await createControlProfile(daemon);
  // A launch that answered before its session had a full identity: the daemon consumed the click
  // and the grant still waits. Only a desktop click can be consumed, so the launch's real answer is
  // amended here into that state; the daemon producing it, then applying the grant once the session
  // binds, is covered in test/residents-session-control.test.ts.
  await dashboard.route("**/api/residents/profiles/*/launch", async (route) => {
    const response = await route.fetch();
    const body = await response.json() as { state: string; run?: { control: Record<string, unknown> } };
    if ((body.state === "launched" || body.state === "pending") && body.run) {
      body.run.control = { ...body.run.control, authorizedAt: Date.now() };
    }
    await route.fulfill({ response, json: body });
  });

  await dashboard.goto(`${daemon.baseURL}/#/residents/${encodeURIComponent(profile.id)}`);
  await dashboard.getByRole("region", { name: `Resident profile ${PROFILE}` }).getByRole("button", { name: "Launch" }).click();
  const dialog = dashboard.getByRole("dialog", { name: "Dispatch an agent" });
  // A consumed click whose grant still waits on the session is the expected path, so Dispatch
  // closes on acceptance like any launch; the Console band reads control granted once applied.
  await dialog.getByRole("button", { name: "Launch resident" }).click();
  await expect(dialog).toBeHidden();
  await idleResident(daemon);

  // The dock's Launch reports the same pending state.
  await dashboard.getByRole("button", { name: /^Residents - \d+ live$/ }).click();
  const dock = dashboard.getByRole("dialog", { name: "Residents" });
  await dock.getByRole("button", { name: `Launch ${PROFILE}` }).click();
  await expect(dock.getByRole("status").filter({ hasText: "session control is not granted yet" })).toBeVisible({ timeout: 60_000 });
  await capture(dashboard, "10-dock-control-pending");
});

test("desktop Launch and Restart on new profile clicks grant session control, and daemon restart keeps it", async ({ daemon }) => {
  test.skip(process.platform !== "darwin", "the real sandboxed desktop fixture requires the macOS GUI");
  // Hand this fixture's isolated state to a real Electron-owned utility process, so the daemon
  // has the private shell channel a Launch click is consumed over. No HTTP or environment
  // bypass exists for it.
  await daemon.crash();
  const application = await launchDesktop(daemon);
  try {
    const dashboard = await application.firstWindow();
    await startDesktopDaemon(application, daemon);
    await api(daemon, "/api/ui/config", { layout: "console", conversationView: "chat", residentPlacement: "fleet" }, "PUT");
    const profile = await createControlProfile(daemon);

    // A page script cannot arm a launch: the capability is already claimed, and a forged one is
    // refused. Asked once the dock has rendered, because the module that claims it is the one
    // every Launch affordance imports.
    await dashboard.goto(`${daemon.baseURL}/#/residents/${encodeURIComponent(profile.id)}`);
    await expect(dashboard.getByRole("button", { name: /^Residents - \d+ live$/ })).toBeVisible();
    await expect(dashboard.getByRole("region", { name: `Resident profile ${PROFILE}` })).toBeVisible();
    expect(await dashboard.evaluate((profileId) => {
      const bridge = window.missionDesktop!;
      return [
        bridge.claimSessionControlAuthorization?.(),
        bridge.authorizeResidentLaunch?.("forged", { requestId: crypto.randomUUID(), profileId, revision: 1 }),
      ];
    }, profile.id)).toEqual([null, false]);

    await dashboard.getByRole("region", { name: `Resident profile ${PROFILE}` }).getByRole("button", { name: "Launch" }).click();
    const dialog = dashboard.getByRole("dialog", { name: "Dispatch an agent" });
    await expect(dialog.getByRole("note")).toContainText("this Launch click asks for session control for this run");
    await capture(dialog, "05-dispatch-desktop-note");
    await dialog.getByRole("button", { name: "Launch resident" }).click();
    await expect(dialog).toBeHidden({ timeout: 60_000 });

    const resident = await idleResident(daemon);
    await expect.poll(async () => (await residentSessions(daemon))[0]?.sessionControlEnabled, { timeout: 30_000 }).toBe(true);
    let residentBand = await band(dashboard, daemon);
    await expect(residentBand.getByRole("status").filter({ hasText: "control granted" })).toBeVisible();
    await expect(residentBand.getByRole("button", { name: "Session control: Off" })).toHaveCount(0);
    // The session's own menu reads the same grant, because it is the same grant.
    const toolbarControl = dashboard.locator(".console-detail").getByRole("button", { name: "Session control: On" });
    await expect(toolbarControl).toBeVisible();
    await capture(dashboard, "06-band-control-granted");
    // The dock's live card reads the same grant on its footer badge, with no menu beside it.
    await dashboard.getByRole("button", { name: "Residents - 1 live", exact: true }).click();
    const dock = dashboard.getByRole("dialog", { name: "Residents", exact: true });
    await expect(dock.getByRole("status", { name: "control granted", exact: true })).toHaveText("Control");
    await expect(dock.getByRole("button", { name: "Session control: Off" })).toHaveCount(0);
    await dashboard.mouse.move(0, 0);
    await capture(dock, "06b-dock-control-granted");
    await dashboard.keyboard.press("Escape");
    await expect(dock).toBeHidden();

    // Restart the daemon. The same conversation comes back through SDK restore, and its grant with it.
    await application.evaluate(() => (globalThis as unknown as { stopControlDaemon(): Promise<void> }).stopControlDaemon());
    await startDesktopDaemon(application, daemon);
    await expect.poll(async () => {
      const sessions = await residentSessions(daemon);
      return sessions.length === 1 && sessions[0]!.id === resident.id ? sessions[0]!.sessionControlEnabled : null;
    }, { timeout: 60_000 }).toBe(true);
    await dashboard.reload();
    residentBand = await band(dashboard, daemon);
    await expect(residentBand.getByRole("status").filter({ hasText: "control granted" })).toBeVisible();
    await capture(dashboard, "07-band-control-granted-after-restart");
    await restartOnNewProfile(dashboard, daemon, profile.id, true);
    const replacement = (await residentSessions(daemon)).find((session) => session.id !== resident.id)!;
    expect(replacement.sessionControlEnabled).toBe(true);
  } finally {
    await application.evaluate(() => (globalThis as unknown as { stopControlDaemon(): Promise<void> }).stopControlDaemon());
    await application.close();
  }
});

test("a desktop app attached to a daemon it did not start launches without session control: Dispatch closes at once, and the Console band says so", async ({ daemon }) => {
  test.skip(process.platform !== "darwin", "the real sandboxed desktop fixture requires the macOS GUI");
  // The desktop shell and its preload, pointed at the fixture's ordinary standalone daemon: the
  // page holds the click capability, but the daemon has no private channel to consume it over.
  const application = await launchDesktop(daemon);
  try {
    const dashboard = await application.firstWindow();
    await api(daemon, "/api/ui/config", { layout: "console", conversationView: "chat", residentPlacement: "fleet" }, "PUT");
    const profile = await createControlProfile(daemon);
    await dashboard.goto(`${daemon.baseURL}/#/residents/${encodeURIComponent(profile.id)}`);
    await dashboard.getByRole("region", { name: `Resident profile ${PROFILE}` }).getByRole("button", { name: "Launch" }).click();
    const dialog = dashboard.getByRole("dialog", { name: "Dispatch an agent" });
    // Before launch the form cannot know which daemon will answer, so it promises nothing.
    await expect(dialog.getByRole("note")).toContainText("or control not granted if it cannot be");
    await dialog.getByRole("button", { name: "Launch resident" }).click();

    // The click could not be consumed, and the launch was still accepted: Dispatch closes like any
    // launch rather than waiting to be read, and what happened is read on the Console band.
    await expect(dialog).toBeHidden();

    const resident = await idleResident(daemon);
    expect(resident.sessionControlEnabled).toBe(false);
    const residentBand = await band(dashboard, daemon);
    await expect(residentBand.getByRole("status").filter({ hasText: "control not granted" })).toBeVisible();
    await capture(dashboard, "08-band-adopted-daemon-control-not-granted");
  } finally {
    await application.close();
  }
});

test("desktop Launch grants Bug Fix Inspector read-only inspection and Off revokes it", async ({ daemon }) => {
  test.skip(process.platform !== "darwin", "the real sandboxed desktop fixture requires the macOS GUI");
  await daemon.crash();
  const application = await launchDesktop(daemon);
  try {
    const dashboard = await application.firstWindow();
    await startDesktopDaemon(application, daemon);
    await api(daemon, "/api/ui/config", { layout: "console", residentPlacement: "fleet" }, "PUT");
    await api(daemon, "/api/feature-flags", { kind: "flag", id: "bug-fix-inspector", enabled: true }, "PUT");
    await dashboard.goto(`${daemon.baseURL}/#/residents/builtin%3Abug-fix-inspector`);
    await dashboard.getByRole("region", { name: "Resident profile Bug Fix Inspector" }).getByRole("button", { name: "Launch" }).click();
    const dialog = dashboard.getByRole("dialog", { name: "Dispatch an agent" });
    await expect(dialog.getByRole("note")).toContainText("Launch grants read-only access");
    await dialog.getByRole("button", { name: "Launch resident" }).click();
    await expect(dialog).toBeHidden();
    await idleResident(daemon);
    await dashboard.goto(`${daemon.baseURL}/#/fleet`);
    await dashboard.getByRole("navigation", { name: "Sessions" }).getByRole("button", { name: /Bug Fix Inspector/ }).first().click();
    const detail = dashboard.locator(".console-detail");
    await expect(detail.getByRole("status").filter({ hasText: "Read-only inspection" })).toBeVisible();
    const live = async () => (await residentSessions(daemon))[0];
    expect(await live()).toMatchObject({ sessionInspectionOnly: true, sessionControlEnabled: false });
    await capture(detail, "13-inspector-read-only");
    const inspectorId = (await live())!.id;
    await application.evaluate(() => (globalThis as unknown as { stopControlDaemon(): Promise<void> }).stopControlDaemon());
    await startDesktopDaemon(application, daemon);
    await expect.poll(live, { timeout: 60_000 }).toMatchObject({ id: inspectorId, sessionInspectionOnly: true, sessionControlEnabled: false });
    await dashboard.goto(`${daemon.baseURL}/#/fleet`);
    await dashboard.getByRole("navigation", { name: "Sessions" }).getByRole("button", { name: /Bug Fix Inspector/ }).first().click();
    await detail.getByRole("button", { name: "Session control: Read-only", exact: true }).click();
    const menu = dashboard.getByRole("menu", { name: "Control other sessions" });
    await expect(menu).toContainText("A launch grant can resume after a restart with the same resident run and conversation.");
    await expect(menu).toContainText("Choose Off to revoke inspection.");
    await capture(menu, "15-inspector-restored-menu");
    await menu.getByRole("menuitemradio", { name: "Off", exact: true }).click();
    await expect.poll(live).toMatchObject({ sessionInspectionOnly: false, sessionControlEnabled: false });
    await expect(detail.getByRole("group", { name: "Resident Bug Fix Inspector" }).getByRole("button", { name: "Session control: Off", exact: true })).toBeVisible();
    await capture(detail, "14-inspector-revoked");
  } finally {
    await application.evaluate(() => (globalThis as unknown as { stopControlDaemon(): Promise<void> }).stopControlDaemon());
    await application.close();
  }
});

for (const { name, slug, option, inspection } of [
  { name: "Agent Shepherd", slug: "agent-shepherd", option: "On", inspection: false },
  { name: "Bug Fix Inspector", slug: "bug-fix-inspector", option: "Read-only", inspection: true },
]) {
  test(`desktop reauthorizes ${name} ${inspection ? "on Codex and after returning to Claude" : "on its Codex fallback"}`, async ({ daemon }) => {
    test.skip(process.platform !== "darwin", "the real sandboxed desktop fixture requires the macOS GUI");
    const codexHome = join(daemon.home, ".codex");
    mkdirSync(codexHome, { recursive: true });
    writeFileSync(join(codexHome, "models_cache.json"), JSON.stringify({ models: [
      { slug: "gpt-6.1-terra", context_window: 272_000, effective_context_window_percent: 95 },
    ] }));
    await daemon.crash();
    const application = await launchDesktop(daemon);
    try {
      const page = await application.firstWindow();
      await startDesktopDaemon(application, daemon);
      await api(daemon, "/api/ui/config", { layout: "console", conversationView: "chat", residentPlacement: "fleet" }, "PUT");
      await api(daemon, "/api/feature-flags", { kind: "flag", id: "resident-model-fallback", enabled: true }, "PUT");
      if (inspection) await api(daemon, "/api/feature-flags", { kind: "flag", id: "bug-fix-inspector", enabled: true }, "PUT");
      await page.goto(`${daemon.baseURL}/#/residents/builtin%3A${slug}`);
      await page.getByRole("region", { name: `Resident profile ${name}` }).getByRole("button", { name: "Launch" }).click();
      const dispatch = page.getByRole("dialog", { name: "Dispatch an agent" });
      await dispatch.getByLabel("Repository").fill(daemon.repo);
      await page.keyboard.press("Escape");
      await dispatch.getByRole("button", { name: "Launch resident" }).click();
      await expect(dispatch).toBeHidden({ timeout: 60_000 });

      const primary = await idleResident(daemon);
      const grant = { sessionInspectionOnly: inspection, sessionControlEnabled: !inspection };
      const sessionById = async (id: string) => (await residentSessions(daemon)).find((candidate) => candidate.id === id);
      await expect.poll(() => sessionById(primary.id)).toMatchObject(grant);
      const openResident = async () => {
        await page.goto(`${daemon.baseURL}/#/fleet`);
        await page.getByRole("navigation", { name: "Sessions" }).getByRole("button", { name: new RegExp(name) }).first().click();
      };
      await openResident();
      const reply = page.locator(".console-detail").getByPlaceholder(/^Reply to this session/);
      await expect(reply).toBeEnabled();
      await reply.fill("E2E_CLAUDE_USAGE_LIMIT");
      await reply.press("Enter");

      const replacement = async () => (await residentSessions(daemon)).find((session) => session.id !== primary.id);
      await expect.poll(replacement, { timeout: 60_000 }).toMatchObject({ state: "idle", ...grant });
      const codex = (await replacement())!;
      const replacementId = codex.id;
      const grantRoute = `${daemon.baseURL}/api/sessions/${encodeURIComponent(replacementId)}/session-control`;
      expect((await fetch(grantRoute, {
        method: "PUT", headers: { "content-type": "application/json" },
        body: JSON.stringify({ enabled: true, requestId: crypto.randomUUID() }),
      })).status).toBe(403);

      await openResident();
      const resident = page.getByRole("group", { name: `Resident ${name}` });
      await expect(resident.getByText("On fallback: GPT-6.1 Terra, Claude Code usage limit")).toBeVisible();
      const menu = page.getByRole("menu", { name: "Control other sessions" });
      const withoutAccess = { sessionInspectionOnly: false, sessionControlEnabled: false };
      const revoke = async (sessionId: string) => {
        await page.getByRole("tablist", { name: "Session detail" }).getByRole("button", { name: `Session control: ${option}`, exact: true }).click();
        await menu.getByRole("menuitemradio", { name: "Off", exact: true }).click();
        await expect.poll(() => sessionById(sessionId)).toMatchObject(withoutAccess);
        await page.keyboard.press("Escape");
      };
      await revoke(replacementId);
      await resident.getByRole("button", { name: "Session control: Off", exact: true }).click();
      if (inspection) await capture(menu, "inspector-fallback-read-only-menu");
      await menu.getByRole("menuitemradio", { name: option, exact: true }).click();
      await expect.poll(() => sessionById(replacementId)).toMatchObject(grant);
      await expect(resident.getByRole("status").filter({ hasText: inspection ? "Read-only inspection" : "control granted" })).toBeVisible();
      await capture(resident, `${slug}-authorized-on-fallback`);

      if (inspection) {
        await expect(page.locator(".console-detail .turn").getByText("Mock reply to: E2E_CLAUDE_USAGE_LIMIT")).toBeVisible();
        await revoke(replacementId);
        const nextWake = () => withDaemonDb(daemon, (db) => (db.prepare(`SELECT next_wake_at FROM resident_runs
          WHERE task_id = ? AND loop_state = 'waiting' AND consumed_generation IS NOT NULL`).get(codex.task!.id) as
          { next_wake_at: number | null } | undefined)?.next_wake_at ?? 0);
        await expect.poll(nextWake).toBeGreaterThan(Date.now());
        // Hold the session's wake timer while simulating elapsed time and a fresh Claude
        // usage reading. Resuming the session re-arms the overdue wake on the same daemon.
        const codexSession = `/api/sessions/${encodeURIComponent(codex.id)}`;
        await api(daemon, `${codexSession}/pause`, { mode: "now" });
        await expect.poll(() => sessionById(codex.id)).toMatchObject({ pause: { phase: "frozen" } });
        const now = Date.now();
        withDaemonDb(daemon, (db) => {
          db.prepare(`INSERT INTO claude_rate_limit_cache (id, reading_json) VALUES (1, ?)
            ON CONFLICT(id) DO UPDATE SET reading_json = excluded.reading_json`).run(JSON.stringify({
              fiveHour: { usedPercentage: 0, resetsAt: Math.floor(now / 1000) + 3600, recordedAt: now },
              sevenDay: null,
              updatedAt: now,
            }));
          expect(db.prepare(`UPDATE resident_runs SET next_wake_at = ?
            WHERE task_id = ? AND ended_at IS NULL AND execution_slot = 'fallback'`).run(now - 1, codex.task!.id).changes).toBe(1);
        });
        await api(daemon, `${codexSession}/resume`, {});

        const returned = async () => (await residentSessions(daemon))
          .find((session) => session.agent === "claude" && session.id !== primary.id);
        await expect.poll(returned, { timeout: 30_000 }).toMatchObject({
          state: "idle", ...withoutAccess,
        });
        const returnedId = (await returned())!.id;
        await openResident();
        await resident.getByRole("button", { name: "Session control: Off", exact: true }).click();
        await expect(menu.getByRole("menuitemradio")).toHaveCount(2);
        await expect(menu.getByRole("menuitemradio", { name: "Off", exact: true })).toHaveAttribute("aria-checked", "true");
        await capture(menu, "inspector-returned-to-claude-read-only-menu");
        await menu.getByRole("menuitemradio", { name: "Read-only", exact: true }).click();
        await expect.poll(() => sessionById(returnedId)).toMatchObject(grant);
        await expect(resident.getByRole("status").filter({ hasText: "Read-only inspection" })).toBeVisible();
        await capture(resident, "inspector-read-only-after-return");
      }
    } finally {
      await application.evaluate(() => (globalThis as unknown as { stopControlDaemon(): Promise<void> }).stopControlDaemon());
      await application.close();
    }
  });
}
