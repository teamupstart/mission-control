import { mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { Locator, Page } from "@playwright/test";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { expectDashboardReady } from "../fixtures/dashboard-ready.ts";
import { test, expect } from "../fixtures/test.ts";

const EVIDENCE = artifactsDir("repo-setup");

/** A capture of the flag's row or page, behind `MC_E2E_EVIDENCE` like every other capture in the suite. */
async function shoot(target: Locator | Page, name: string, page: Page): Promise<void> {
  if (!process.env.MC_E2E_EVIDENCE) return;
  mkdirSync(EVIDENCE, { recursive: true });
  // The switch's tooltip portals a bubble under a resting pointer that outlives the move by its fade.
  await page.mouse.move(0, 0);
  await page.waitForTimeout(600);
  await target.screenshot({ path: `${EVIDENCE}${name}.png` });
  console.log(`CAPTURED e2e/.artifacts/repo-setup/${name}.png`);
}

const REVISION_MOUNT = fileURLToPath(new URL("../fixtures/repo-setup-revision-mount.tsx", import.meta.url));

// Agent setup for a repository (docs/repo-setup.md), phase 1: the `repo-setup` preview row in
// Settings > Feature flags opens the setup check's routes. Off, they answer the disabled 404; on,
// the fixture repository (one commit with only a README) needs setup for both reasons, and a Not
// now recorded through the route hides it. No agent runs and no model is called.

test("turning on Agent setup prompts opens the setup view for a fixture repository", async ({ dashboard: page, daemon }) => {
  const view = () => fetch(`${daemon.baseURL}/api/repos/setup?repo=${encodeURIComponent(daemon.repo)}`);

  await page.goto(`${daemon.baseURL}/#/settings/feature-flags`);
  const row = page.getByRole("button", { name: /^Agent setup prompts:/ });
  await expect(row).toHaveAttribute("aria-pressed", "false");
  // The row says what the preview offers: the check, both surfaces, and the three choices.
  await expect(page.getByText("Turn on agent setup prompts")).toBeVisible();
  await expect(page.getByText("offered in the new-task form and above the Claude Code prompt")).toBeVisible();
  await expect(page.getByText("with Start (which files the setup task), Not now and Never.")).toBeVisible();
  // The row with its label, description and switch, as Settings > Feature flags draws it.
  const card = page.locator("li, [role='listitem'], div").filter({ has: row }).filter({
    hasText: "Turn on agent setup prompts",
  }).last();
  await shoot(card, "feature-flag-off", page);

  const off = await view();
  expect(off.status).toBe(404);
  expect(await off.json()).toEqual({ error: "This feature is disabled.", feature: "repo-setup" });

  await row.click();
  await expect(row).toHaveAttribute("aria-pressed", "true");
  await shoot(card, "feature-flag-on", page);
  await shoot(page, "feature-flags-page-on", page);
  await expect.poll(async () => (await view()).status).toBe(200);
  const answer = await (await view()).json() as {
    repoName: string;
    check: { state: string; reasons?: string[] };
    prompt: { show: boolean; hiddenBecause: string | null };
  };
  expect(answer.repoName).toBe(daemon.repo.split("/").at(-1));
  expect(answer.check.state).toBe("needed");
  expect(answer.check.reasons).toEqual(["no-agents-md", "no-memory-index"]);
  expect(answer.prompt).toMatchObject({ show: true, hiddenBecause: null });

  const later = await fetch(`${daemon.baseURL}/api/repos/setup`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ repoRoot: daemon.repo, choice: "later" }),
  });
  expect(later.status).toBe(200);
  const recorded = await later.json() as { outcome: string; receipt: string; view: { prompt: { show: boolean; hiddenBecause: string } } };
  expect(recorded.outcome).toBe("recorded");
  expect(recorded.receipt).toBe(`Not now: the agent setup note for ${answer.repoName} is hidden for 7 days.`);
  expect(recorded.view.prompt).toMatchObject({ show: false, hiddenBecause: "quiet" });

  // Off again, the routes close at once; the stored Not now is kept.
  await row.click();
  await expect(row).toHaveAttribute("aria-pressed", "false");
  await expect.poll(async () => (await view()).status).toBe(404);
});

// The browser half of `repo_setup_changed`: a choice recorded on the daemon reaches the running
// dashboard as a real server-sent frame, and the app's own event stream (`useEventStream`) bumps
// that repository's revision in `repo-setup-signal.ts`, notifying its subscribers, while another
// repository's revision stays where it was. The development dashboard is used because it serves
// the app as modules, so the page can import the very signal module the app loaded (the same URL,
// so the same instance) and watch it; the production bundle offers no such door, and the product
// carries no test hook for one. This fails if the event-stream branch is removed or forwards the
// wrong repository.
test("a recorded choice reaches the app's event stream and bumps only its repository's revision", async ({ dashboard: page, daemon }) => {
  const { startDevDashboard } = await import("../fixtures/dev-dashboard.ts");
  const dev = await startDevDashboard(daemon);
  try {
    await page.goto(`${dev.origin}/#/settings/feature-flags`);
    // Navigation finishes at the small bootstrap, before Vite's cold transform of the app has
    // loaded. Give startup its own bounded budget; the assertions below keep the ordinary timeout.
    await expectDashboardReady(page, { timeout: 90_000 });
    const row = page.getByRole("button", { name: /^Agent setup prompts:/ });
    await expect(row).toHaveAttribute("aria-pressed", "false");
    await row.click();
    await expect(row).toHaveAttribute("aria-pressed", "true");

    // The keys the daemon announces: each repository's main checkout, as its view names it.
    const keyOf = async (repo: string) => {
      const res = await fetch(`${daemon.baseURL}/api/repos/setup?repo=${encodeURIComponent(repo)}`);
      expect(res.status).toBe(200);
      return ((await res.json()) as { repoRoot: string }).repoRoot;
    };
    const named = await keyOf(daemon.repo);
    const other = await keyOf(daemon.secondRepo);
    expect(named).not.toBe(other);

    // Attach to the signal module the app itself imported. Vite serves `src/web` as its root, so
    // the app's `./lib/repo-setup-signal.ts` is this URL, and importing it again is the same
    // module instance the event stream writes to.
    await page.evaluate(async () => {
      const signal = await import(/* @vite-ignore */ "/lib/repo-setup-signal.ts");
      const w = window as unknown as Record<string, unknown>;
      w.__repoSetupSignal = signal;
      w.__repoSetupNotified = 0;
      signal.subscribeRepoSetupChanged(() => { w.__repoSetupNotified = (w.__repoSetupNotified as number) + 1; });
    });
    // And mount two components that read the real hook, one per repository, beside the app.
    await page.evaluate(async ({ modulePath, named, other }) => {
      const mount = await import(/* @vite-ignore */ `/@fs${modulePath}`);
      mount.mountRepoSetupRevisions([
        { label: "Named repository revision", repoRoot: named },
        { label: "Other repository revision", repoRoot: other },
      ]);
    }, { modulePath: REVISION_MOUNT, named, other });
    const namedShown = page.getByLabel("Named repository revision");
    const otherShown = page.getByLabel("Other repository revision");
    await expect(namedShown).toHaveText("0");
    await expect(otherShown).toHaveText("0");

    const read = () => page.evaluate(({ named, other }) => {
      const w = window as unknown as Record<string, any>;
      return {
        named: w.__repoSetupSignal.repoSetupRevision(named) as number,
        other: w.__repoSetupSignal.repoSetupRevision(other) as number,
        notified: w.__repoSetupNotified as number,
      };
    }, { named, other });
    const before = await read();

    const later = await fetch(`${daemon.baseURL}/api/repos/setup`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ repoRoot: daemon.repo, choice: "later" }),
    });
    expect(later.status).toBe(200);

    await expect.poll(async () => (await read()).named).toBe(before.named + 1);
    const after = await read();
    expect(after.other).toBe(before.other);
    expect(after.notified).toBe(before.notified + 1);
    // The mounted hook re-rendered for its repository, and only for it.
    await expect(namedShown).toHaveText("1");
    await expect(otherShown).toHaveText("0");

    // A change for the other repository moves only the other component.
    const never = await fetch(`${daemon.baseURL}/api/repos/setup`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ repoRoot: daemon.secondRepo, choice: "never" }),
    });
    expect(never.status).toBe(200);
    await expect(otherShown).toHaveText("1");
    await expect(namedShown).toHaveText("1");
  } finally {
    dev.stop();
  }
});
