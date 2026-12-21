import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { Locator, Page } from "@playwright/test";

import { REMOTE_CONTROL_FLAG_ID } from "../fixtures/feature-flag-registry.ts";
import { expect, test } from "../fixtures/test.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { setFeatureFlag } from "../fixtures/feature-flags-advanced.ts";
import { expectContentClearsBorder } from "../fixtures/modal-inset.ts";
import { hasTmux, paneSession, PANE_AGENT_DAEMON, startPaneAgent } from "../fixtures/pane-agent.ts";
import { recordsIn } from "../fixtures/records.ts";

/**
 * Remote Control for a running session (`remote-control` preview, Phase 3 of
 * docs/plans/remote-control-sdk-sessions), through the operator's picked mock-ups: the header
 * switch, the confirmation dialog, the band with the link, the card's foot mark, and Send
 * /remote-control on a terminal session.
 *
 * The CLI is the e2e fake (`fake-claude.mjs`): it answers the `remote_control` control request in
 * the real CLI's shape with a fixed fake link and records every request under
 * `claude-remote-control/`, so nothing here reaches claude.ai or spends a token.
 */

const EVIDENCE_TOPIC = "remote-control-session-2";
const EVIDENCE = artifactsDir(EVIDENCE_TOPIC);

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

/** The link as the operator's dashboard reads it: a bare client is given the state only. */
async function dashboardLink(daemon: DaemonHandle): Promise<string | undefined> {
  const response = await fetch(`${daemon.baseURL}/api/sessions`, { headers: { origin: daemon.baseURL } });
  const sessions = await response.json() as Array<{ remoteControl?: { url?: string } }>;
  return sessions[0]?.remoteControl?.url;
}

function remoteRequests(daemon: DaemonHandle): RemoteControlRecord[] {
  return recordsIn<RemoteControlRecord>(join(daemon.recordDir, "claude-remote-control"));
}

async function dispatch(page: Page, daemon: DaemonHandle, task: string): Promise<void> {
  await page.getByRole("button", { name: "Dispatch" }).click();
  const dialog = page.getByRole("dialog", { name: "Dispatch an agent" });
  await expect(dialog).toBeVisible();
  await dialog.getByPlaceholder("search repos or type a path…").fill(daemon.repo);
  await page.keyboard.press("Escape");
  await dialog.getByPlaceholder("What should this agent do?").fill(task);
  await dialog.getByLabel("Kind").selectOption("ship");
  // No post-work Workflow: this repository is not allowlisted for Live delivery.
  await dialog.locator("select").filter({ hasText: "finish without a Workflow" }).selectOption("__none");
  await dialog.getByRole("button", { name: "Dispatch now" }).click();
  await expect(dialog).toBeHidden();
}

/** Source plan 8.2's rows, by the modes each covers. */
const MODE_ROW: Record<string, string> = {
  default: "Manual, Accept edits or Plan mode",
  acceptEdits: "Manual, Accept edits or Plan mode",
  plan: "Manual, Accept edits or Plan mode",
  auto: "Auto",
  bypassPermissions: "Bypass permissions (full access)",
};

test.describe("an Agent SDK task session", () => {
  test("Remote Control turns on after a confirmation, shows the link and the card mark, and turns off", async ({ dashboard: page, daemon }) => {
    test.setTimeout(120_000);
    await setFeatureFlag(daemon.baseURL, REMOTE_CONTROL_FLAG_ID, true);
    await dispatch(page, daemon, "tidy the remote control readme");

    await page.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row").first().click();
    const card = page.locator(".console-detail");
    await expect(card).toContainText("Agent SDK");
    const toggle = card.getByRole("switch", { name: "Remote Control" });
    await expect(toggle).toBeVisible();
    await expect(toggle).toHaveAttribute("aria-checked", "false");
    await capture(card.locator(".detail-head"), "01-header-switch-off");

    // Cancel leaves it off and asks the CLI nothing.
    await toggle.click();
    const dialog = page.getByRole("dialog", { name: /^Turn on Remote Control for .+\?$/ });
    await expect(dialog).toBeVisible();
    await expectContentClearsBorder(dialog);
    await expect(dialog).toContainText("Anyone signed in to your claude.ai account, on any device, can open this session and steer it.");
    await expect(dialog).toContainText("It stays on across restarts until the task ends or you turn it off.");
    await expect(dialog.getByRole("row")).toHaveCount(4);
    const [session] = await api<Array<{ id: string; permissionMode: string | null }>>(daemon, "/api/sessions");
    const currentRow = session?.permissionMode ? MODE_ROW[session.permissionMode] : undefined;
    if (currentRow) {
      await expect(dialog.getByRole("row").filter({ hasText: currentRow })).toContainText("this session");
    }
    await expect(dialog.getByText("this session", { exact: true })).toHaveCount(currentRow ? 1 : 0);
    await capture(dialog, "02-confirm-dialog");
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect(dialog).toBeHidden();
    await expect(toggle).toHaveAttribute("aria-checked", "false");
    expect(remoteRequests(daemon)).toEqual([]);

    // Confirmed: the CLI is asked once, keeping the remote session across exits, and the band
    // carries the link it answered with.
    await toggle.click();
    await dialog.getByRole("button", { name: "Turn on Remote Control" }).click();
    await expect(dialog).toBeHidden();
    const band = card.getByRole("status").filter({ hasText: "Remote Control on" });
    await expect(band).toBeVisible();
    await expect(band).toContainText(/claude\.ai\/code\/session_/);
    await expect(band).toContainText(/since \d\d:\d\d/);
    await expect(band.getByRole("button", { name: "Open" })).toBeVisible();
    await expect(toggle).toHaveAttribute("aria-checked", "true");
    await expect.poll(() => remoteRequests(daemon).length).toBe(1);
    const [enable] = remoteRequests(daemon);
    expect(enable).toMatchObject({ enabled: true, reattach: null, keep: true });
    expect(enable?.name?.length ?? 0).toBeGreaterThan(0);
    await band.getByRole("button", { name: "Copy link" }).click();
    await expect(band.getByRole("button", { name: "Copied" })).toBeVisible();
    await capture(card.locator(".detail-head").locator(".."), "03-band-on");

    // An agent reading the fleet sees the state, never the link.
    const agentView = await fetch(`${daemon.baseURL}/api/sessions`, {
      headers: { "x-harness-token": readFileSync(join(daemon.home, "token"), "utf8").trim() },
    });
    expect(agentView.ok).toBe(true);
    const agentSessions = await agentView.json() as Array<{ remoteControl?: { state: string; url?: string } }>;
    expect(agentSessions[0]?.remoteControl?.state).toBe("on");
    expect(agentSessions[0]?.remoteControl?.url).toBeUndefined();
    // Neither does a bare local client: the link reaches only the operator's dashboard.
    const bare = await api<Array<{ remoteControl?: { state: string; url?: string } }>>(daemon, "/api/sessions");
    expect(bare[0]?.remoteControl?.state).toBe("on");
    expect(bare[0]?.remoteControl?.url).toBeUndefined();
    const dashboardView = await fetch(`${daemon.baseURL}/api/sessions`, { headers: { origin: daemon.baseURL } });
    const fromDashboard = await dashboardView.json() as Array<{ remoteControl?: { state: string; url?: string } }>;
    expect(fromDashboard[0]?.remoteControl).toMatchObject({ state: "on", url: expect.stringMatching(/^https:\/\/claude\.ai\/code\//) });

    // The board card carries the quiet foot mark.
    await api(daemon, "/api/ui/config", { layout: "board" }, "PUT");
    await page.reload();
    await expect(page.locator("main.board")).toBeVisible();
    const tile = page.locator(".tile").filter({ hasText: /tidy the remote control readme/i });
    await expect(tile.locator(".tile-foot")).toContainText("Remote");
    await capture(tile, "04-card-foot-mark");

    // Off from the console: no confirmation, the band leaves, and the CLI is told.
    await api(daemon, "/api/ui/config", { layout: "console" }, "PUT");
    await page.reload();
    await page.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row").first().click();
    const again = page.locator(".console-detail").getByRole("switch", { name: "Remote Control" });
    await expect(again).toHaveAttribute("aria-checked", "true");

    // A refused off is not a failed start: it says so, and Remote Control still reads on.
    const refuseOff = join(daemon.recordDir, "remote-control-refuse-disable");
    writeFileSync(refuseOff, "");
    await again.click();
    const refusedOff = page.locator(".console-detail").getByRole("alert").filter({ hasText: "Remote Control could not be turned off" });
    await expect(refusedOff).toContainText("The bridge did not answer");
    await expect(page.locator(".console-detail").getByText("Remote Control could not start")).toHaveCount(0);
    await expect(again).toHaveAttribute("aria-checked", "true");
    await expect(page.locator(".console-detail").getByRole("status").filter({ hasText: "Remote Control on" })).toBeVisible();
    await capture(page.locator(".console-detail .detail-head").locator(".."), "07-off-refused");
    // Its retry asks for the off again, and this time the CLI accepts it.
    rmSync(refuseOff);
    await refusedOff.getByRole("button", { name: "Try again" }).click();
    await expect(refusedOff).toHaveCount(0);
    await expect(again).toHaveAttribute("aria-checked", "false");
    await expect.poll(() => remoteRequests(daemon).filter((request) => request.enabled === false).length).toBe(2);
    await expect(page.locator(".console-detail").getByRole("status").filter({ hasText: "Remote Control on" })).toHaveCount(0);
    const afterRetry = await api<Array<{ remoteControl?: { state: string } }>>(daemon, "/api/sessions");
    expect(afterRetry[0]?.remoteControl?.state ?? "off").toBe("off");

    // Turned on again, then off from the switch: no confirmation for an off.
    await again.click();
    await page.getByRole("dialog", { name: /^Turn on Remote Control for .+\?$/ }).getByRole("button", { name: "Turn on Remote Control" }).click();
    await expect(again).toHaveAttribute("aria-checked", "true");
    await expect(page.locator(".console-detail").getByRole("status").filter({ hasText: "Remote Control on" })).toBeVisible();
    await again.click();
    await expect(page.getByRole("dialog", { name: /Turn on Remote Control/ })).toHaveCount(0);
    await expect(again).toHaveAttribute("aria-checked", "false");
    await expect(page.locator(".console-detail").getByRole("status").filter({ hasText: "Remote Control on" })).toHaveCount(0);
    await expect.poll(() => remoteRequests(daemon).at(-1)?.enabled).toBe(false);
    const after = await api<Array<{ remoteControl?: { state: string } }>>(daemon, "/api/sessions");
    expect(after[0]?.remoteControl?.state ?? "off").toBe("off");
  });

  test("a restart keeps Remote Control on, and a refused reattach moves it to a new link once (D16)", async ({ dashboard: page, daemon }) => {
    test.setTimeout(180_000);
    await setFeatureFlag(daemon.baseURL, REMOTE_CONTROL_FLAG_ID, true);
    await dispatch(page, daemon, "keep the remote link across a restart");
    await page.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row").first().click();
    const card = page.locator(".console-detail");
    const toggle = card.getByRole("switch", { name: "Remote Control" });
    await toggle.click();
    await page.getByRole("dialog", { name: /^Turn on Remote Control/ }).getByRole("button", { name: "Turn on Remote Control" }).click();
    await expect(card.getByRole("status").filter({ hasText: "Remote Control on" })).toBeVisible();
    await expect.poll(() => remoteRequests(daemon).length).toBe(1);
    const firstLink = await dashboardLink(daemon);
    expect(firstLink).toMatch(/^https:\/\/claude\.ai\/code\/session_/);

    // The CLI will refuse to reattach the old remote session after the restart.
    writeFileSync(join(daemon.recordDir, "remote-control-refuse-reattach"), "");
    // An open event stream would hold the graceful shutdown open.
    await page.goto("about:blank");
    await daemon.shutdown();
    await daemon.restart();
    await page.goto(`${daemon.baseURL}/#/fleet`);
    await page.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row").first().click();
    const reply = card.getByPlaceholder(/^Reply to this session/);
    await reply.fill("carry on after the restart");
    await reply.press("Enter");

    // The relaunch asked to reattach, was refused, and enabled a new remote session without it.
    // The fake records the refused request too: the first enable, the refused reattach, the new one.
    await expect.poll(() => remoteRequests(daemon).filter((r) => r.enabled).length, { timeout: 60_000 }).toBe(3);
    const [, refusedReattach, fresh] = remoteRequests(daemon).filter((r) => r.enabled);
    expect(refusedReattach?.reattach).toMatch(/^cse_e2e_/);
    expect(fresh).toMatchObject({ reattach: null, keep: true });
    await expect.poll(() => dashboardLink(daemon), { timeout: 30_000 }).not.toBe(firstLink);
    const newLink = await dashboardLink(daemon);
    expect(newLink).toMatch(/^https:\/\/claude\.ai\/code\/session_/);

    const band = card.getByRole("status").filter({ hasText: "Remote Control on" });
    await expect(band).toContainText(newLink!.replace(/^https:\/\//, ""));
    await expect(toggle).toHaveAttribute("aria-checked", "true");
    const notice = card.getByRole("status").filter({ hasText: "Remote Control moved to a new link." });
    await expect(notice).toHaveCount(1);
    await capture(card.locator(".detail-head").locator(".."), "07-moved-notice");
    // A status notice: a click hides it, and it does not come back for the same move.
    await notice.click();
    await expect(notice).toHaveCount(0);
    await page.reload();
    await page.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row").first().click();
    await expect(card.getByRole("status").filter({ hasText: "Remote Control on" })).toBeVisible();
    await expect(card.getByRole("status").filter({ hasText: "Remote Control moved to a new link." })).toHaveCount(0);
  });

  test("a reply for the session the pane showed before never lands on the one it shows now", async ({ dashboard: page, daemon }) => {
    test.setTimeout(120_000);
    await setFeatureFlag(daemon.baseURL, REMOTE_CONTROL_FLAG_ID, true);
    await dispatch(page, daemon, "first remote session");
    await dispatch(page, daemon, "second remote session");
    const rail = page.getByRole("navigation", { name: "Sessions" });
    const card = page.locator(".console-detail");
    const open = async (task: RegExp) => {
      await rail.locator("button.rail-row").filter({ hasText: task }).first().click();
      await expect(card).toContainText(task);
    };
    await open(/first remote session/i);
    writeFileSync(join(daemon.recordDir, "remote-control-refuse-enable-slowly"), "");
    await card.getByRole("switch", { name: "Remote Control" }).click();
    await page.getByRole("dialog", { name: /^Turn on Remote Control for .+\?$/ }).getByRole("button", { name: "Turn on Remote Control" }).click();
    // Move to the second session while the first one's enable is still waiting on the CLI.
    await open(/second remote session/i);
    await expect.poll(() => remoteRequests(daemon).length).toBe(1);
    await page.waitForTimeout(2_500);
    await expect(card.getByRole("alert")).toHaveCount(0);
    await expect(card.getByRole("switch", { name: "Remote Control" })).toHaveAttribute("aria-checked", "false");
    // The refusal belongs to the first session, and is shown there.
    await open(/first remote session/i);
    await expect(card.getByRole("alert").filter({ hasText: "Remote Control could not start" })).toContainText("Remote Control is not available right now");
  });

  test("the switch is not drawn while the preview flag is off", async ({ dashboard: page, daemon }) => {
    await setFeatureFlag(daemon.baseURL, REMOTE_CONTROL_FLAG_ID, false);
    await dispatch(page, daemon, "check the flag gate");
    await page.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row").first().click();
    const card = page.locator(".console-detail");
    await expect(card).toContainText("Agent SDK");
    await expect(card.getByRole("switch", { name: "Remote Control" })).toHaveCount(0);
    const [session] = await api<Array<{ id: string }>>(daemon, "/api/sessions");
    const refused = await fetch(`${daemon.baseURL}/api/sessions/${encodeURIComponent(session!.id)}/remote-control`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: daemon.baseURL },
      body: JSON.stringify({ enabled: true }),
    });
    expect(refused.status).toBe(404);
  });
});

test.describe("a terminal session", () => {
  test.use(PANE_AGENT_DAEMON);
  test.skip(!hasTmux(), "tmux is required for terminal pickup");

  test("Send /remote-control types the command only at the prompt and reports in a toast", async ({ dashboard: page, daemon }) => {
    test.setTimeout(90_000);
    await setFeatureFlag(daemon.baseURL, REMOTE_CONTROL_FLAG_ID, true);
    const pane = startPaneAgent(daemon, { turns: true, prefix: "mc-remote-control" });
    try {
      const id = await paneSession(daemon, pane);
      const sessions = await api<Array<{ id: string; name: string }>>(daemon, "/api/sessions");
      const name = sessions.find((s) => s.id === id)!.name;
      await page.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row").filter({ hasText: name }).first().click();
      const card = page.locator(".console-detail");
      const send = card.getByRole("button", { name: "Send /remote-control" });
      await expect(send).toBeEnabled();
      // A terminal session has no switch: Mission Control does not track the terminal's state.
      await expect(card.getByRole("switch", { name: "Remote Control" })).toHaveCount(0);

      // Busy: the agent took a turn, so the button waits for the prompt.
      const token = readFileSync(join(daemon.home, "token"), "utf8").trim();
      const hook = (event: string) => fetch(`${daemon.baseURL}/hooks/${event}`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-harness-token": token },
        body: JSON.stringify({ agent: "claude", cwd: daemon.repo, env: { tmuxPane: pane.id } }),
      });
      await hook("UserPromptSubmit");
      await expect(send).toBeDisabled();
      // The dashboard's own origin, so the refusal is the prompt rule rather than the operator check.
      // Encoded as the dashboard encodes it: a terminal id carries its tty, `pts/3` on Linux.
      const busy = await fetch(`${daemon.baseURL}/api/sessions/${encodeURIComponent(id)}/remote-control/terminal`, { method: "POST", headers: { origin: daemon.baseURL } });
      expect(busy.status, await busy.clone().text()).toBe(409);
      expect(pane.turns()).toEqual([]);
      await capture(card.locator(".detail-head"), "05-terminal-button-busy");
      await hook("Stop");
      await expect(send).toBeEnabled();

      await send.click();
      const toast = card.locator(".rc-toast");
      await expect(toast).toHaveText(/Sent: check the terminal for the link\./);
      await expect.poll(() => pane.turns()).toEqual(["/remote-control"]);
      await capture(card, "06-terminal-toast");
      // A status notice: a click on its words hides it.
      await toast.getByText("Sent: check the terminal for the link.").click();
      await expect(toast).toHaveCount(0);
    } finally {
      pane.cleanup();
    }
  });
});
