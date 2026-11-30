import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test, expect } from "../fixtures/test.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";

// The pane extras preview (Workflows and Residents tabs, and chat inside Needs you, in the Claude
// Code mod's Mission Control pane) is a preview flag. A person sees its row in Settings > Feature
// flags, and switching it changes a second window with no reload. This spec also shows the daemon
// side of the same switch: the residents, transcript and send routes and the
// `home-dispatch-pane-extras-v1` health capability appear and disappear with it, and never open
// without headless mode. The pane's own drawing is a terminal surface covered by node:test
// (`test/home-dispatch-mod-*.test.ts`) and `claude plugin test`.

test("headless mode pane extras: its Settings row toggles a second window and gates the extra routes live", async ({ dashboard: page, context, daemon }) => {
  const token = readFileSync(join(daemon.home, "token"), "utf8").trim();
  const capabilities = async () => ((await (await fetch(`${daemon.baseURL}/api/health`)).json()) as { capabilities: string[] }).capabilities;
  const residents = () => fetch(`${daemon.baseURL}/dispatch/residents?repo=${encodeURIComponent(daemon.repo)}`, { headers: { "x-harness-token": token } });

  await page.goto(`${daemon.baseURL}/#/settings/feature-flags`);
  const peer = await context.newPage();
  await peer.goto(page.url());
  let peerNavigations = 0;
  peer.on("framenavigated", frame => { if (frame === peer.mainFrame()) peerNavigations++; });
  const headless = (window: typeof page) => window.getByRole("button", { name: /^Headless mode:/ });
  const extras = (window: typeof page) => window.getByRole("button", { name: /^Headless mode pane extras:/ });

  // Present, described, and off until the person switches it on.
  await expect(extras(page)).toHaveAttribute("aria-pressed", "false");
  await expect(page.getByText("Adds the Workflows and Residents tabs and chat with a worker to the Mission Control pane in a Claude Code session.")).toBeVisible();
  await expect(extras(peer)).toHaveAttribute("aria-pressed", "false");
  expect(await capabilities()).not.toContain("home-dispatch-pane-extras-v1");

  // With headless mode off, the extras flag alone opens nothing.
  await extras(page).click();
  await expect(extras(page)).toHaveAttribute("aria-pressed", "true");
  await expect(extras(peer)).toHaveAttribute("aria-pressed", "true");
  expect(await capabilities()).not.toContain("home-dispatch-pane-extras-v1");
  expect(await residents()).toHaveProperty("status", 404);
  expect(await (await residents()).json()).toEqual({ error: "This feature is disabled.", feature: "headless-mode" });

  // Headless mode on as well: the capability appears and the route answers for itself, not with a flag-off 404.
  await headless(page).click();
  await expect(headless(peer)).toHaveAttribute("aria-pressed", "true");
  await expect.poll(capabilities).toContain("home-dispatch-pane-extras-v1");
  const on = await residents();
  expect(await on.json()).not.toEqual({ error: "This feature is disabled.", feature: "headless-pane-extras" });
  if (process.env.MC_E2E_EVIDENCE) {
    // Both rows enabled, in the window that clicked and in the one that followed without a reload.
    const dir = artifactsDir("headless-pane-extras-flag");
    mkdirSync(dir, { recursive: true });
    await page.screenshot({ path: `${dir}settings-rows-enabled.png` });
    await peer.screenshot({ path: `${dir}second-window-enabled.png` });
  }

  // Switching the extras off closes only the extras: the capability goes, the rest of /dispatch stays.
  await extras(peer).click();
  await expect(extras(page)).toHaveAttribute("aria-pressed", "false");
  await expect.poll(capabilities).not.toContain("home-dispatch-pane-extras-v1");
  expect(await (await residents()).json()).toEqual({ error: "This feature is disabled.", feature: "headless-pane-extras" });
  expect(await capabilities()).toContain("home-dispatch-v1");

  // The choice survives a reload.
  await extras(page).click();
  await page.reload();
  await expect(extras(page)).toHaveAttribute("aria-pressed", "true");
  expect(peerNavigations).toBe(0);
});
