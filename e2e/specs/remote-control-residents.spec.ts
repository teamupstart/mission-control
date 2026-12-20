import { mkdirSync } from "node:fs";
import { join } from "node:path";

import type { Locator, Page } from "@playwright/test";

import { REMOTE_CONTROL_FLAG_ID } from "../fixtures/feature-flag-registry.ts";
import { expect, test } from "../fixtures/test.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { withDaemonDb } from "../fixtures/daemon-db.ts";
import { setFeatureFlag } from "../fixtures/feature-flags-advanced.ts";
import { expectContentClearsBorder } from "../fixtures/modal-inset.ts";
import { recordsIn } from "../fixtures/records.ts";
import type { ResidentProfile } from "../../src/shared/residents.ts";

/**
 * Remote Control for residents (`remote-control` preview, Phase 6 of
 * docs/plans/remote-control-sdk-sessions), through the operator's picked mock-up view 4: the
 * "Remote Control on while running" checkbox in the Authority card, the confirmation a save that
 * newly turns it on opens, a run that starts with it on (the card's Remote mark, the band and its
 * link), and the run's own switch turning it off without asking.
 *
 * The CLI is the e2e fake (`fake-claude.mjs`): it answers the `remote_control` control request in
 * the real CLI's shape with a fixed fake link and records every request under
 * `claude-remote-control/`, so nothing here reaches claude.ai or spends a token.
 */

const EVIDENCE_TOPIC = "remote-control-residents";
const EVIDENCE = artifactsDir(EVIDENCE_TOPIC);
const NAME = "Phone desk";
const CHECKBOX = "Remote Control on while running";

interface RemoteControlRecord {
  enabled: boolean;
  name: string | null;
  reattach: string | null;
  keep: boolean | null;
}

async function capture(target: Page | Locator, name: string): Promise<void> {
  if (!process.env.MC_E2E_EVIDENCE) return;
  mkdirSync(EVIDENCE, { recursive: true });
  await target.screenshot({ path: join(EVIDENCE, `${name}.png`) });
  console.log(`CAPTURED e2e/.artifacts/${EVIDENCE_TOPIC}/${name}.png`);
}

async function api<T>(daemon: DaemonHandle, path: string, body?: unknown, method?: string): Promise<T> {
  const response = await fetch(`${daemon.baseURL}${path}`, {
    method: method ?? (body === undefined ? "GET" : "POST"),
    headers: { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!response.ok) throw new Error(`${path} answered ${response.status}: ${await response.text()}`);
  return await response.json() as T;
}

function remoteRequests(daemon: DaemonHandle): RemoteControlRecord[] {
  return recordsIn<RemoteControlRecord>(join(daemon.recordDir, "claude-remote-control"));
}

type Run = { id: string; loop_state: string; task_id: string; profile_revision: number };
function live(daemon: DaemonHandle): Run | undefined {
  return withDaemonDb(daemon, (db) => db.prepare("SELECT * FROM resident_runs WHERE ended_at IS NULL AND launch_state = 'launched'").get() as Run | undefined);
}

/** A Claude Code resident on call, created through the API with Remote Control off. */
async function createProfile(daemon: DaemonHandle): Promise<ResidentProfile> {
  const personas = await api<Array<{ id: string; name: string }>>(daemon, "/api/personas");
  return api<ResidentProfile>(daemon, "/api/residents/profiles", { settings: {
    identity: { name: NAME },
    persona: { personaId: personas.find((p) => p.name === "Code Risk Reviewer")!.id },
    workspace: { defaultRepoRoot: daemon.repo },
    execution: { model: "claude-fable-5" },
  } });
}

test("a resident saved with Remote Control on starts each run with it on, and the run's switch turns it off", async ({ dashboard: page, daemon }) => {
  test.setTimeout(150_000);
  await setFeatureFlag(daemon.baseURL, REMOTE_CONTROL_FLAG_ID, true);
  const created = await createProfile(daemon);
  expect(created.settings.remoteControl.onWhileRunning, "a new profile starts with Remote Control off").toBe(false);

  // The Authority card offers it after Control other sessions, off.
  await page.goto(`${daemon.baseURL}/#/residents/${created.id}`);
  const editor = page.getByRole("region", { name: `Resident profile ${NAME}` });
  const checkbox = editor.getByRole("checkbox", { name: CHECKBOX });
  await expect(checkbox).toBeVisible();
  await expect(checkbox).toBeEnabled();
  await expect(checkbox).not.toBeChecked();
  await expect(editor).toContainText("Anyone signed in to your claude.ai account can open and steer each run of this resident.");
  await expect(editor).toContainText("Turning it off on a running session lasts until that run ends.");

  // Saving it newly on asks first; Cancel leaves the saved profile as it was.
  await checkbox.check();
  await checkbox.scrollIntoViewIfNeeded();
  await capture(page, "01-authority-checkbox");
  await editor.getByRole("button", { name: "Save", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: `Save ${NAME} with Remote Control on?` });
  await expect(dialog).toBeVisible();
  await expectContentClearsBorder(dialog);
  await expect(dialog).toContainText("Every run of this profile will turn on Remote Control when it starts.");
  await expect(dialog).toContainText("Anyone signed in to your claude.ai account can open and steer each run of this resident.");
  await expect(dialog).toContainText("It applies at the next launch.");
  await capture(dialog, "02-save-confirm");
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toBeHidden();
  const unchanged = await api<ResidentProfile[]>(daemon, "/api/residents/profiles");
  expect(unchanged.find((p) => p.id === created.id)?.settings.remoteControl.onWhileRunning).toBe(false);

  // Confirmed: the dashboard's save stores it on a new revision.
  await editor.getByRole("button", { name: "Save", exact: true }).click();
  await dialog.getByRole("button", { name: "Save", exact: true }).click();
  await expect(dialog).toBeHidden();
  await expect(editor).toContainText("Revision 2");
  await expect.poll(async () => {
    const profiles = await api<ResidentProfile[]>(daemon, "/api/residents/profiles");
    return profiles.find((p) => p.id === created.id)?.settings.remoteControl.onWhileRunning;
  }).toBe(true);

  // A launch turns it on as the run starts, named after the resident, with no confirmation.
  expect(remoteRequests(daemon)).toEqual([]);
  await api(daemon, `/api/residents/profiles/${created.id}/launch`, { repoRoot: daemon.repo, requestId: "remote-control-launch" });
  await expect.poll(() => live(daemon)?.loop_state, { timeout: 60_000 }).toBe("waiting");
  await expect.poll(() => remoteRequests(daemon).length, { timeout: 30_000 }).toBe(1);
  expect(remoteRequests(daemon)[0]).toEqual({ enabled: true, name: NAME, reattach: null, keep: true });

  // The board card carries the Remote mark.
  await api(daemon, "/api/ui/config", { layout: "board", residentPlacement: "fleet" }, "PUT");
  await page.goto(`${daemon.baseURL}/#/fleet`);
  await page.reload();
  const tile = page.locator(".tile.is-resident");
  await expect(tile.locator(".tile-foot")).toContainText("Remote", { timeout: 30_000 });
  await capture(tile, "03-card-remote-mark");

  // The run's session shows the band with the link and the switch on.
  await page.getByRole("button", { name: "Residents - 1 live", exact: true }).click();
  const dock = page.getByRole("dialog", { name: "Residents", exact: true });
  await dock.getByRole("button", { name: `Open ${NAME}` }).click();
  const toggle = page.getByRole("switch", { name: "Remote Control" });
  await expect(toggle).toHaveAttribute("aria-checked", "true");
  const band = page.getByRole("status").filter({ hasText: "Remote Control on" });
  await expect(band).toBeVisible();
  await expect(band).toContainText(/claude\.ai\/code\/session_/);
  await capture(page, "04-run-band-on");

  // The per-run switch turns it off without asking, and the CLI is told.
  await toggle.click();
  await expect(page.getByRole("dialog", { name: /Turn on Remote Control/ })).toHaveCount(0);
  await expect(toggle).toHaveAttribute("aria-checked", "false");
  await expect(band).toHaveCount(0);
  await expect.poll(() => remoteRequests(daemon).at(-1)?.enabled).toBe(false);
  const sessions = await api<Array<{ remoteControl?: { state: string } }>>(daemon, "/api/sessions");
  expect(sessions.every((session) => (session.remoteControl?.state ?? "off") === "off")).toBe(true);
  // The profile keeps it on for the next run.
  const after = await api<ResidentProfile[]>(daemon, "/api/residents/profiles");
  expect(after.find((p) => p.id === created.id)?.settings.remoteControl.onWhileRunning).toBe(true);
  await capture(page, "05-run-switch-off");
});

test("a restart carries Remote Control to the new run on the same link, and completing the old session leaves it on", async ({ dashboard: page, daemon }) => {
  test.setTimeout(180_000);
  await setFeatureFlag(daemon.baseURL, REMOTE_CONTROL_FLAG_ID, true);
  const created = await createProfile(daemon);
  await api(daemon, `/api/residents/profiles/${created.id}/launch`, { repoRoot: daemon.repo, requestId: "remote-control-restart" });
  await expect.poll(() => live(daemon)?.loop_state, { timeout: 60_000 }).toBe("waiting");
  expect(remoteRequests(daemon)).toEqual([]);

  // Turned on with a run live: the dialog says the run keeps its revision and offers a restart.
  await page.goto(`${daemon.baseURL}/#/residents/${created.id}`);
  const editor = page.getByRole("region", { name: `Resident profile ${NAME}` });
  await editor.getByRole("checkbox", { name: CHECKBOX }).check();
  await editor.getByRole("button", { name: "Save", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: `Save ${NAME} with Remote Control on?` });
  await expect(dialog.getByRole("note")).toContainText("1 run of this profile is live and keeps the revision it launched with.");
  await expect(dialog.getByRole("button", { name: "Save only" })).toBeVisible();
  await expectContentClearsBorder(dialog);
  await capture(dialog, "07-save-confirm-live-run");
  await dialog.getByRole("button", { name: "Save and restart 1 run" }).click();
  await expect(dialog).toHaveCount(0);
  // The replaced session stays open until the operator completes it; keep it for now.
  const keepOpen = page.getByRole("dialog", { name: "Complete task and close session" });
  await expect(keepOpen).toBeVisible();
  await keepOpen.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(keepOpen).toHaveCount(0);

  // The replacement starts on revision 2 with Remote Control on: a new remote session, nothing to
  // reattach, since the run it replaced never had one.
  await expect.poll(() => live(daemon)?.profile_revision, { timeout: 60_000 }).toBe(2);
  await expect.poll(() => remoteRequests(daemon).length, { timeout: 30_000 }).toBe(1);
  expect(remoteRequests(daemon)[0]).toEqual({ enabled: true, name: NAME, reattach: null, keep: true });
  const second = live(daemon)!;
  const bridgeOf = (taskId: string): string | null => withDaemonDb(daemon, (db) =>
    (db.prepare("SELECT remote_control_bridge_id AS bridge FROM sdk_sessions WHERE task_id = ?").get(taskId) as { bridge: string | null } | undefined)?.bridge ?? null);
  await expect.poll(() => bridgeOf(second.task_id), { timeout: 30_000 }).toMatch(/^cse_e2e_/);
  const bridge = bridgeOf(second.task_id)!;

  // Restart on new profile from the band: the next run reattaches the same remote session, so the
  // phone keeps one link, and the run it replaced hands it over instead of closing it.
  const current = (await api<ResidentProfile[]>(daemon, "/api/residents/profiles")).find((p) => p.id === created.id)!;
  await api(daemon, `/api/residents/profiles/${created.id}`, {
    expectedRevision: current.revision,
    settings: { ...current.settings, instructions: { markdown: "Keep watching the release." } },
  }, "PATCH");
  await page.goto(`${daemon.baseURL}/#/fleet`);
  await page.getByRole("button", { name: "Residents - 1 live", exact: true }).click();
  await page.getByRole("dialog", { name: "Residents", exact: true }).getByRole("button", { name: `Open ${NAME}` }).click();
  const host = page.getByRole("group", { name: `Resident ${NAME}` });
  await expect(host).toContainText("revision 2");
  await host.getByRole("button", { name: "Restart on new profile", exact: true }).click();
  const complete = page.getByRole("dialog", { name: "Complete task and close session" });
  await expect(complete).toBeVisible();
  await expect.poll(() => live(daemon)?.profile_revision, { timeout: 60_000 }).toBe(3);
  await expect.poll(() => remoteRequests(daemon).length, { timeout: 30_000 }).toBe(2);
  expect(remoteRequests(daemon)[1]).toEqual({ enabled: true, name: NAME, reattach: bridge, keep: true });
  await expect.poll(() => withDaemonDb(daemon, (db) =>
    (db.prepare("SELECT remote_control_wanted AS wanted FROM sdk_sessions WHERE task_id = ?").get(second.task_id) as { wanted: number }).wanted), { timeout: 30_000 }).toBe(0);

  // Completing the replaced session does not close the remote session the new run now holds.
  await complete.getByRole("button", { name: "Complete & close" }).click();
  await expect(complete).toHaveCount(0);
  await expect.poll(() => withDaemonDb(daemon, (db) =>
    (db.prepare("SELECT status FROM tasks WHERE id = ?").get(second.task_id) as { status: string }).status), { timeout: 30_000 }).not.toBe("running");
  await page.waitForTimeout(1_000);
  expect(remoteRequests(daemon).filter((request) => !request.enabled)).toEqual([]);
  expect(bridgeOf(live(daemon)!.task_id)).toBe(bridge);
  // The resident's live session still shows the same link.
  await page.getByRole("button", { name: "Residents - 1 live", exact: true }).click();
  await page.getByRole("dialog", { name: "Residents", exact: true }).getByRole("button", { name: `Open ${NAME}` }).click();
  await expect(host).toContainText("revision 3");
  const band = page.getByRole("status").filter({ hasText: "Remote Control on" });
  await expect(band).toContainText(`claude.ai/code/session_${bridge.slice(4)}`);
  await expect(page.getByRole("switch", { name: "Remote Control" })).toHaveAttribute("aria-checked", "true");
  await capture(page, "08-restart-kept-link");
});

test("the checkbox is a preview, absent from the system resident, and unavailable on a Codex resident", async ({ dashboard: page, daemon }) => {
  // Off with the preview off.
  await setFeatureFlag(daemon.baseURL, REMOTE_CONTROL_FLAG_ID, false);
  await page.goto(`${daemon.baseURL}/#/residents`);
  await page.getByRole("complementary", { name: "Resident profiles" }).getByRole("button", { name: "New" }).click();
  const draft = page.getByRole("region", { name: "New resident profile" });
  await expect(draft.getByRole("checkbox", { name: "Control other sessions" })).toBeVisible();
  await expect(draft.getByRole("checkbox", { name: CHECKBOX })).toHaveCount(0);

  // The system resident never offers it (D27). Its own flag seeds it.
  await setFeatureFlag(daemon.baseURL, REMOTE_CONTROL_FLAG_ID, true);
  await api(daemon, "/api/feature-flags", { kind: "flag", id: "copilot", enabled: true }, "PUT");
  await page.goto(`${daemon.baseURL}/#/residents/${encodeURIComponent("builtin:copilot")}`);
  const leave = page.getByRole("dialog", { name: "Leave with unsaved changes" });
  if (await leave.isVisible().catch(() => false)) await leave.getByRole("button", { name: "Discard and leave" }).click();
  const systemEditor = page.getByRole("region", { name: "Resident profile Copilot" });
  await expect(systemEditor).toBeVisible();
  await expect(page.getByRole("checkbox", { name: CHECKBOX })).toHaveCount(0);
  await api(daemon, "/api/feature-flags", { kind: "flag", id: "copilot", enabled: false }, "PUT");

  // A Codex resident shows it disabled with the reason, and switching harness clears a checked box.
  await page.goto(`${daemon.baseURL}/#/residents`);
  await page.getByRole("complementary", { name: "Resident profiles" }).getByRole("button", { name: "New" }).click();
  const editor = page.getByRole("region", { name: "New resident profile" });
  const checkbox = editor.getByRole("checkbox", { name: CHECKBOX });
  await expect(checkbox).toBeEnabled();
  await checkbox.check();
  await editor.getByRole("combobox", { name: "Harness" }).selectOption({ label: "Codex" });
  await expect(checkbox).toBeDisabled();
  await expect(checkbox).not.toBeChecked();
  await expect(editor).toContainText("Remote Control is available for Claude Code residents only.");
  await checkbox.scrollIntoViewIfNeeded();
  await capture(page, "06-codex-unavailable");
  // Back on Claude Code it is offered again, still off.
  await editor.getByRole("combobox", { name: "Harness" }).selectOption({ label: "Claude Code" });
  await expect(checkbox).toBeEnabled();
  await expect(checkbox).not.toBeChecked();
});
