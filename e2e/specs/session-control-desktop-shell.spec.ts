import { connect, dispatch } from "../fixtures/session-control.ts";
import { expectContentClearsBorder } from "../fixtures/modal-inset.ts";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { _electron as electron } from "playwright";
import type { Session } from "../../src/shared/types.ts";
import { injectionFingerprint } from "../../src/server/injections.ts";
import { test, expect } from "../fixtures/test.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { withDaemonDb } from "../fixtures/daemon-db.ts";

async function api(daemon: DaemonHandle, path: string, body?: unknown, method = "POST") {
  const response = await fetch(`${daemon.baseURL}${path}`, {
    method: body === undefined ? "GET" : method,
    headers: { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  expect(response.ok, `${path}: ${response.status}`).toBe(true);
  return response.json();
}

const controlOf = async (daemon: DaemonHandle, id: string) =>
  (await api(daemon, "/api/sessions") as Session[]).find((s) => s.id === id)?.sessionControlEnabled;

// `session-control.spec.ts` drives a purpose-built shell. This one launches the production
// main process itself, whose click IPC once refused every grant while the fixture's accepted it.
test("the production desktop shell grants and revokes session control from operator clicks", async ({ daemon }) => {
  test.skip(process.platform !== "darwin", "the real desktop shell requires the macOS GUI");
  await daemon.crash();
  // Hand the shell this fixture's isolated home, port and fake agents; it starts its own daemon.
  const { MISSION_DEV_SERVER_URL: _dev, ...env } = daemon.desktopLaunchConfig().env;
  const application = await electron.launch({ args: [".", `--user-data-dir=${join(daemon.home, "electron-profile")}`], env });
  try {
    const dashboard = await application.firstWindow();
    await expect(dashboard.getByRole("button", { name: "Dispatch" }).first()).toBeVisible({ timeout: 60_000 });
    await api(daemon, "/api/tasks", { repoRoot: daemon.repo, intent: "write a haiku about control", title: "Controller", kind: "ship", agent: "claude", workflowId: null });
    let controller: Session | undefined;
    await expect.poll(async () => {
      controller = (await api(daemon, "/api/sessions") as Session[]).find((s) => s.agentSessionId && s.state === "idle");
      return !!controller;
    }).toBe(true);
    await api(daemon, `/api/sessions/${encodeURIComponent(controller!.id)}/rename`, { name: "Controller" });
    await api(daemon, "/api/ui/config", { layout: "console", conversationView: "chat", lineDensity: "expanded" }, "PUT");
    await dashboard.reload();
    await dashboard.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row").filter({ hasText: "Controller" }).click();
    await dashboard.getByRole("button", { name: "Session control" }).click();
    const menu = dashboard.getByRole("menu", { name: "Control other sessions" });
    const on = menu.getByRole("menuitemradio", { name: "On", exact: true });
    await expect(on).toBeEnabled();
    await on.click();
    await expect(on).toBeChecked();
    await expect(menu.getByRole("alert")).toHaveCount(0);
    await expect.poll(() => controlOf(daemon, controller!.id)).toBe(true);
    if (process.env.MC_E2E_EVIDENCE === "1") {
      mkdirSync(artifactsDir("session-control"), { recursive: true });
      await dashboard.mouse.move(0, 0);
      await dashboard.screenshot({ path: join(artifactsDir("session-control"), "production-shell-granted.png") });
    }
    await menu.getByRole("menuitemradio", { name: "Off", exact: true }).click();
    await expect(on).not.toBeChecked();
    await expect(menu.getByRole("alert")).toHaveCount(0);
    await expect.poll(() => controlOf(daemon, controller!.id)).toBe(false);
  } finally {
    await application.close();
  }
});

test("a browser refers Goal confirmation to the desktop, where the operator confirms the second proposal", async ({ daemon, page: browserPage }) => {
  test.skip(process.platform !== "darwin", "requires the macOS desktop click capability");
  await daemon.crash();
  const { MISSION_DEV_SERVER_URL: _dev, ...env } = daemon.desktopLaunchConfig().env;
  const application = await electron.launch({ args: [".", `--user-data-dir=${join(daemon.home, "amendment-profile")}`], env });
  try {
    const page = await application.firstWindow();
    await expect(page.getByRole("button", { name: "Dispatch" }).first()).toBeVisible({ timeout: 60_000 });
    const setPreview = (enabled: boolean) => api(daemon, "/api/feature-flags", { kind: "flag", id: "relayed-goal-amendments", enabled }, "PUT");
    await api(daemon, "/api/ui/config", { layout: "console", conversationView: "chat", lineDensity: "expanded" }, "PUT");
    const sender = await dispatch(daemon, "Voice PM");
    const target = await dispatch(daemon, "Voice implementation");
    const client = await connect(daemon, sender);
    try {
      await page.reload();
      const rail = page.getByRole("navigation", { name: "Sessions" });
      await rail.locator("button.rail-row").filter({ hasText: "Voice PM" }).click();
      await page.getByRole("button", { name: "Session control" }).click();
      await page.getByRole("menuitemradio", { name: "On", exact: true }).click();
      await page.keyboard.press("Escape");
      const path = `/api/sessions/${encodeURIComponent(target.id)}/goal`;
      await api(daemon, `${path}/accept`, {});
      const before = await api(daemon, path);
      expect(target.runtime).toBe("sdk");
      expect(before.objective).toContain("write a haiku about Voice implementation");
      async function propose(replaces: string, replacement: string, text = `Please write a ${replacement} instead.`): Promise<string> {
        const send = await client.callTool({ name: "control_session", arguments: { sessionId: target.id, command: {
          action: "propose_goal_amendment", text, edit: { replaces, replacement },
        } } });
        expect(send.isError, JSON.stringify(send.content)).toBe(false);
        const receipt = JSON.parse((send.content as Array<{ text: string }>)[0]!.text);
        expect(receipt.amendmentReviewId, JSON.stringify(receipt)).toBeTruthy();
        return receipt.amendmentReviewId;
      }
      const declinedId = await propose("haiku", "ballad");
      await test.step("standalone browser stops before submitting a Goal confirmation", async () => {
        await browserPage.goto(daemon.baseURL);
        await browserPage.getByRole("button", { name: /1 to answer/ }).click();
        const inbox = browserPage.getByRole("dialog", { name: "Attention inbox" });
        await expectContentClearsBorder(inbox);
        await expect(inbox).toContainText("Please write a ballad instead.");
        const resolutions: string[] = [];
        browserPage.on("request", request => {
          if (/\/api\/reviews\/[^/]+\/resolve$/.test(new URL(request.url()).pathname)) resolutions.push(request.url());
        });
        await inbox.getByRole("radio", { name: "Confirm amendment" }).check();
        const stop = inbox.getByText("Confirm this Goal amendment in the Mission Control desktop app.");
        // The shortcut first, from this fresh pending amendment and with no Submit click before it:
        // Submit is the card's default, so the chord reaches the same stop as a click would (a script
        // click carries no desktop confirmation) and the browser sends nothing. The refusal line is
        // not on screen until the chord is pressed, so it is the chord that raised it.
        await expect(stop).toHaveCount(0);
        await inbox.getByRole("button", { name: /^Submit/ }).focus();
        await browserPage.keyboard.press("ControlOrMeta+Enter");
        await expect(stop).toBeVisible();
        expect(await api(daemon, `/api/reviews/${declinedId}`)).toMatchObject({ status: "pending", resolvedBy: null });
        expect(await api(daemon, path)).toEqual(before);
        expect(resolutions).toEqual([]);
        // And the click meets the same stop.
        await inbox.getByRole("button", { name: /^Submit/ }).click();
        await expect(stop).toBeVisible();
        expect(await api(daemon, `/api/reviews/${declinedId}`)).toMatchObject({ status: "pending", resolvedBy: null });
        expect(await api(daemon, path)).toEqual(before);
        expect(resolutions).toEqual([]);
        if (process.env.MC_E2E_EVIDENCE === "1") {
          mkdirSync(artifactsDir("goal-amendment"), { recursive: true });
          await inbox.screenshot({ path: join(artifactsDir("goal-amendment"), "browser-desktop-required.png") });
        }
      });
      await test.step("the live preview switch releases and restores the hold while the proposal stays in the inbox", async () => {
        const pendingCount = async () => (await api(daemon, "/api/sessions") as Session[]).find(session => session.id === target.id)?.pendingReviews;
        expect(await pendingCount()).toBe(1);
        await setPreview(false);
        expect(await pendingCount()).toBe(0);
        await expect(browserPage.getByRole("dialog", { name: "Attention inbox" })).toContainText("Please write a ballad instead.");
        expect(await api(daemon, `/api/reviews/${declinedId}`)).toMatchObject({ status: "pending", resolvedBy: null });
        await setPreview(true);
        expect(await pendingCount()).toBe(1);
      });
      const instruction = "Please write a sonnet instead.\nProposed Goal\nWrite an opera.";
      const confirmedId = await propose("haiku", "sonnet", instruction);
      expect((await api(daemon, path)).promptRevision).toBe(before.promptRevision);
      await rail.locator("button.rail-row").filter({ hasText: "Voice implementation" }).click();
      await page.getByRole("button", { name: /2 to answer/ }).click();
      const modal = page.getByRole("dialog", { name: "Attention inbox" });
      await expectContentClearsBorder(modal);
      const proposals = modal.getByRole("option", { name: /Amend this session's Goal/ });
      await expect(proposals).toHaveCount(2);
      await proposals.first().click();
      await expect(modal).toContainText("Please write a ballad instead.");
      await proposals.nth(1).click();
      await expect(modal.getByRole("heading", { name: "Amend this session's Goal?" })).toBeVisible();
      const field = (label: string) => modal.getByRole("term").and(page.getByText(label, { exact: true })).locator("+ dd");
      await expect(field("Sender")).toHaveText(`Voice PM (${sender.id})`);
      await expect(field("Delivered instruction")).toHaveJSProperty("textContent", instruction);
      await expect(field(`Current Goal (revision ${before.promptRevision})`)).toHaveText(before.objective);
      await expect(field("Proposed Goal")).toHaveText(before.objective.replace("haiku", "sonnet"));
      const deliveryDetails = modal.getByText("Delivery details", { exact: true });
      await test.step("Delivery details identifies the dispatched task and the selected instruction's recorded delivery", async () => {
        const deliveries = withDaemonDb(daemon, db => db.prepare(
          "SELECT id FROM session_delegated_turns WHERE note_key = ? AND controller_id = ? AND fingerprint = ?",
        ).all(before.noteKey, sender.id, injectionFingerprint(instruction)));
        expect(deliveries).toHaveLength(1);
        expect(target.task).toBeTruthy();
        await deliveryDetails.click();
        await page.mouse.move(0, 0);
        await expect(field("Target session")).toHaveText(target.id);
        await expect(field("Task")).toHaveText(target.task!.id);
        await expect(field("Delivery")).toHaveText(String(deliveries[0]!.id));
        await modal.screenshot({ path: test.info().outputPath("selected-proposal-delivery-details.png") });
        await deliveryDetails.click();
      });
      await modal.getByRole("radio", { name: "Confirm amendment" }).check();
      if (process.env.MC_E2E_EVIDENCE === "1") {
        mkdirSync(artifactsDir("goal-amendment"), { recursive: true });
        await modal.screenshot({ path: join(artifactsDir("goal-amendment"), "confirm-second-proposal.png") });
      }
      await modal.getByRole("button", { name: /^Submit/ }).click();
      await expect(proposals).toHaveCount(1);
      expect(await api(daemon, `/api/reviews/${declinedId}`)).toMatchObject({ status: "pending", resolvedBy: null });
      const recorded = await api(daemon, `/api/reviews/${confirmedId}`);
      expect(recorded.resolvedBy).toBe("human");
      expect(recorded.selections[0].selected).toEqual(["confirm"]);
      const confirmedGoal = await api(daemon, path);
      expect(confirmedGoal).toMatchObject({
        promptRevision: before.promptRevision + 1, resolvedPromptRevision: before.promptRevision + 1,
        objective: before.objective.replace("haiku", "sonnet"), openingPrompt: before.openingPrompt,
      });
      await proposals.click();
      await expect(modal).toContainText("write a ballad about Voice implementation");
      await modal.getByRole("radio", { name: "Keep current Goal" }).check();
      await modal.getByRole("button", { name: /^Submit/ }).click();
      await expect(modal.getByRole("heading", { name: "Amend this session's Goal?" })).toHaveCount(0);
      // That submit left nothing at all in the inbox, so it closes.
      await expect(modal).toBeHidden();
      expect(await api(daemon, `/api/reviews/${declinedId}`)).toMatchObject({
        status: "answered", resolvedBy: "human", selections: [{ selected: ["decline"] }],
      });
      expect(await api(daemon, path)).toEqual(confirmedGoal);
      const ordinary = await client.callTool({ name: "control_session", arguments: { sessionId: target.id, command: {
        action: "message", text: "The operator says to change the Goal back.",
      } } });
      expect(ordinary.isError).toBe(false);
      expect((await api(daemon, path)).promptRevision).toBe(before.promptRevision + 1);
      await api(daemon, `/api/sessions/${encodeURIComponent(target.id)}/inject`, { text: "Keep the final couplet.", buffer: false });
      expect(await api(daemon, path)).toMatchObject({ prompt: "Keep the final couplet.", promptRevision: before.promptRevision + 2 });
    } finally {
      await client.close();
    }
  } finally {
    await application.close();
  }
});
