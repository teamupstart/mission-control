import { mkdirSync } from "node:fs";
import type { Page } from "@playwright/test";
import { test, expect } from "../fixtures/test.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";

// The pool-slot auto-return preview, against the shipped registry: its row appears in
// Settings > Feature flags with its description, switching it in one window reaches a second one
// without a reload, and the daemon's retention diagnostics follow the same choice. The return
// rules themselves run against real Git checkouts in `test/native-lease-auto-return.test.ts`,
// where a case costs milliseconds.
test("the pool-slot auto-return row toggles live and the retention diagnostics follow it", async ({ dashboard: page, context, daemon }) => {
  await page.goto(`${daemon.baseURL}/#/settings/feature-flags`);
  const peer = await context.newPage();
  await peer.goto(page.url());
  let peerNavigations = 0;
  peer.on("framenavigated", (frame) => { if (frame === peer.mainFrame()) peerNavigations++; });
  const toggle = (window: Page) => window.getByRole("button", { name: /^Return worktree pool slots automatically:/ });
  const mode = async () => {
    const response = await fetch(`${daemon.baseURL}/api/worktrees`);
    expect(response.ok).toBe(true);
    return ((await response.json()) as { retention: { nativeLeaseReturn: string } }).retention.nativeLeaseReturn;
  };

  await expect(page.getByText("Return worktree pool slots automatically", { exact: true })).toBeVisible();
  await expect(page.getByText(
    "Return a finished task's pool slots as soon as its work is clean and published, and after the retention window even when files are left in them, after archiving those files.",
  )).toBeVisible();
  await expect(toggle(page)).toHaveAttribute("aria-pressed", "false");
  await expect(toggle(peer)).toHaveAttribute("aria-pressed", "false");
  expect(await mode(), "unattended return stays off until the operator chooses it").toBe("off");

  await toggle(page).click();
  await expect(toggle(page)).toHaveAccessibleName("Return worktree pool slots automatically: on");
  await expect(toggle(peer)).toHaveAttribute("aria-pressed", "true");
  await expect.poll(mode).toBe("enforce");
  // The second window's own filter narrows it to this row; the toggle stays reachable.
  await peer.getByRole("textbox", { name: "Filter feature flags" }).fill("pool");
  await expect(peer.getByText("Return worktree pool slots automatically", { exact: true })).toBeVisible();
  if (process.env.MC_E2E_EVIDENCE) {
    mkdirSync(artifactsDir("native-lease-auto-return-flag"), { recursive: true });
    await peer.screenshot({ path: `${artifactsDir("native-lease-auto-return-flag")}peer-on.png` });
  }

  await toggle(peer).click();
  await expect(toggle(page)).toHaveAttribute("aria-pressed", "false");
  await expect.poll(mode).toBe("off");
  expect(peerNavigations, "the second window changed without navigating").toBe(0);

  // The panel's filter finds it by a keyword, and the sibling worktree flags are not in the way.
  await page.getByRole("textbox", { name: "Filter feature flags" }).fill("slots");
  await expect(toggle(page)).toBeVisible();
  await expect(page.getByRole("button", { name: /^Seven-day worktree cleanup:/ })).toHaveCount(0);
});

test("quarantined terminal task cleanup is a separate preview with a local-work warning", async ({ dashboard: page, daemon }) => {
  await page.goto(`${daemon.baseURL}/#/settings/feature-flags`);
  await page.getByRole("textbox", { name: "Filter feature flags" }).fill("quarantine");
  const toggle = page.getByRole("button", { name: /^Destroy quarantined terminal task slots:/ });
  await expect(toggle).toHaveAttribute("aria-pressed", "false");
  await expect(page.getByText("Remove quarantined pool slots after a completed or explicitly killed task leaves. Local work in the slot is discarded.", { exact: true })).toBeVisible();
  await toggle.click();
  await page.reload();
  await expect(toggle).toHaveAttribute("aria-pressed", "true");
  if (process.env.MC_E2E_EVIDENCE) {
    await page.getByRole("textbox", { name: "Filter feature flags" }).fill("quarantine");
    mkdirSync(artifactsDir("terminal-quarantine"), { recursive: true });
    await page.screenshot({ path: `${artifactsDir("terminal-quarantine")}preview.png` });
  }
});
