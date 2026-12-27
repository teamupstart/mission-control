import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test, expect } from "../fixtures/test.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";

// The first real preview flag owes the browser assertion `docs/feature-flags.md` asks for: its
// Settings row appears, and switching it changes a second window without a reload. This spec
// also shows the daemon side of the same switch: the `/dispatch/*` routes and the health
// capability appear and disappear with it, with no restart.

test("headless mode: its Settings row toggles a second window and gates the daemon live", async ({ dashboard: page, context, daemon }) => {
  const token = readFileSync(join(daemon.home, "token"), "utf8").trim();
  const capabilities = async () => ((await (await fetch(`${daemon.baseURL}/api/health`)).json()) as { capabilities: string[] }).capabilities;
  const inbox = () => fetch(`${daemon.baseURL}/dispatch/inbox?repo=${encodeURIComponent(daemon.repo)}`, { headers: { "x-harness-token": token } });

  await page.goto(`${daemon.baseURL}/#/settings/feature-flags`);
  const peer = await context.newPage();
  await peer.goto(page.url());
  let peerNavigations = 0;
  peer.on("framenavigated", frame => { if (frame === peer.mainFrame()) peerNavigations++; });
  const row = (window: typeof page) => window.getByRole("button", { name: /^Headless mode:/ });

  // Present, described, and off until the person switches it on.
  await expect(row(page)).toHaveAttribute("aria-pressed", "false");
  await expect(page.getByText("Dispatch from a terminal and optionally install the background service. Turning this off removes both login jobs.")).toBeVisible();
  await expect(page.getByRole("button", { name: /^Background service:/ })).toHaveCount(0);
  await expect(row(peer)).toBeEnabled();
  await expect(row(peer)).toHaveAttribute("aria-pressed", "false");
  // Headless mode is the one flag for the launcher and the keyboard shortcuts too: neither has a row.
  await expect(page.getByRole("button", { name: /^Claude Code launcher:/ })).toHaveCount(0);
  await expect(page.getByRole("button", { name: /^Claude Code keyboard shortcuts:/ })).toHaveCount(0);
  expect(await capabilities()).not.toContain("home-dispatch-v1");
  const off = await inbox();
  expect(off.status).toBe(404);
  expect(await off.json()).toEqual({ error: "This feature is disabled.", feature: "headless-mode" });

  // On: the second window follows with no reload, and the daemon gates open.
  await row(page).click();
  await expect(row(page)).toHaveAttribute("aria-pressed", "true");
  await expect(row(peer)).toHaveAttribute("aria-pressed", "true");
  await expect.poll(capabilities).toContain("home-dispatch-v1");
  // Open means the route answers for itself (a stub's 501, or a real route's own status), never the
  // flag-off 404, so this keeps holding as each phase fills its route.
  const on = await inbox();
  expect(on.status).not.toBe(404);
  expect(await on.json()).not.toEqual({ error: "This feature is disabled.", feature: "headless-mode" });
  expect((await fetch(`${daemon.baseURL}/dispatch/inbox`)).status).toBe(401);
  if (process.env.MC_E2E_EVIDENCE) {
    // The enabled row, in the window that clicked and in the one that followed without a reload.
    const dir = artifactsDir("headless-mode-flag");
    mkdirSync(dir, { recursive: true });
    await page.screenshot({ path: `${dir}settings-row-enabled.png` });
    await peer.screenshot({ path: `${dir}second-window-enabled.png` });
  }

  // The choice survives a reload, and the peer can switch it back off.
  await page.reload();
  await expect(row(page)).toHaveAttribute("aria-pressed", "true");
  await row(peer).click();
  await expect(row(peer)).toHaveAttribute("aria-pressed", "false");
  await expect(row(page)).toHaveAttribute("aria-pressed", "false");
  await expect.poll(capabilities).not.toContain("home-dispatch-v1");
  expect((await inbox()).status).toBe(404);
  expect(peerNavigations).toBe(0);
});
