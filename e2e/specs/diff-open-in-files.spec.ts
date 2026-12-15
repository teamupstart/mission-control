import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { Page } from "@playwright/test";

import { withDaemonDb } from "../fixtures/daemon-db.ts";
import { expect, test } from "../fixtures/test.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { expectContentClearsBorder } from "../fixtures/modal-inset.ts";

/**
 * The Diff tab's route into the Files tab.
 *
 * This is the seam nothing else in the repository can assert. The unit tests prove the
 * path resolver in isolation and the markup tests prove the button is in the markup, but
 * only a browser can show that clicking it changes which tab is selected AND which file
 * the Files tab has open - two pieces of state owned by two different components, joined
 * by a callback that goes up to `App` and back down.
 *
 * The session is a real dispatch into a real git worktree, so the diff under test is one
 * git actually produced rather than a fixture patch.
 */

const TASK = "open a changed file in the files tab";
const EVIDENCE = join(process.cwd(), "e2e", ".artifacts", "diff-keyboard");

async function dispatch(page: Page, daemon: DaemonHandle): Promise<void> {
  await page.getByRole("button", { name: "Dispatch" }).click();
  const dialog = page.getByRole("dialog", { name: "Dispatch an agent" });
  await expect(dialog).toBeVisible();

  await dialog.getByPlaceholder("search repos or type a path…").fill(daemon.repo);
  // The repo combobox portals its listbox over the Task field and reopens on every
  // keystroke; without this the next fill lands on a covered control.
  await page.keyboard.press("Escape");
  await dialog.getByPlaceholder("What should this agent do?").fill(TASK);
  await dialog
    .locator("select")
    .filter({ hasText: "finish without a Workflow" })
    .selectOption("__none");

  await dialog.getByRole("button", { name: "Dispatch now" }).click();
  await expect(dialog).toBeHidden();
}

/**
 * Put the dashboard in the Console layout, which is where the Diff and Files TABS live.
 *
 * Written to the daemon rather than to `localStorage`, because the web store hydrates
 * from `GET /api/ui/config` at boot and overwrites the local cache with the daemon's
 * copy. The reload is what makes it take: the `dashboard` fixture has already loaded the
 * page by the time a test body runs, and a `goto` to the same hash is a same-document
 * navigation that never re-hydrates.
 *
 * Call this AFTER dispatching. An empty fleet renders "No agent sessions detected" in
 * place of the layout view, so on a fleet of zero there is no rail to wait for.
 */
async function selectConsoleLayout(page: Page, daemon: DaemonHandle): Promise<void> {
  const response = await fetch(`${daemon.baseURL}/api/ui/config`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ layout: "console" }),
  });
  const body = (await response.json()) as { config?: { layout?: string } };
  expect(body.config?.layout, "the daemon accepted the Console layout").toBe("console");
  await page.reload();
  await expect(page.getByRole("navigation", { name: "Sessions" })).toBeVisible();
}

/**
 * The worktree the dispatch cut, which is what the Diff and Files tabs both read.
 *
 * Polled: the modal closes as soon as the daemon accepts the dispatch, and the worktree
 * and its session row land a beat later.
 */
async function sessionCwd(daemon: DaemonHandle): Promise<string> {
  await expect
    .poll(async () => {
      const sessions = (await (await fetch(`${daemon.baseURL}/api/sessions`)).json()) as {
        cwd: string | null;
      }[];
      return sessions[0]?.cwd ?? null;
    }, { message: "the dispatched session never reported a working directory" })
    .not.toBeNull();

  const sessions = (await (await fetch(`${daemon.baseURL}/api/sessions`)).json()) as {
    cwd: string | null;
  }[];
  return sessions[0]!.cwd!;
}

test("the default l shortcut opens the displayed HTML diff rendered in Files", async ({
  dashboard,
  daemon,
}) => {
  await dashboard.request.put(`${daemon.baseURL}/api/telemetry/config`, { data: { enabled: true } });
  await dispatch(dashboard, daemon);
  const cwd = await sessionCwd(daemon);

  // Two changed files, so the spec can prove the button acts on the file being READ
  // rather than on the first file in the list.
  writeFileSync(join(cwd, "alpha.txt"), "first change\n");
  writeFileSync(join(cwd, "beta.html"), "<h1>Second change</h1>\n");
  // A name ending in `:<digits>`, which the transcript's href parser would read as a
  // line number and truncate to `notes`. A diff path is exact; see the third case.
  writeFileSync(join(cwd, "notes:12"), "colon named\n");

  await selectConsoleLayout(dashboard, daemon);

  await dashboard
    .getByRole("navigation", { name: "Sessions" })
    .getByRole("button", { name: /Open a Changed File/i })
    .click();

  const tabs = dashboard.getByRole("tablist", { name: "Session detail" });
  // Enter the reader from the selected session, then walk Conversation -> Intent -> Work queue
  // -> Workflows -> Scouts -> Diff. This is the path that used to leave focus on the shared
  // detail body instead of giving the newly selected diff its keyboard controls.
  await dashboard.keyboard.press("Tab");
  await dashboard.keyboard.press("Tab");
  await dashboard.keyboard.press("Tab");
  await dashboard.keyboard.press("Tab");
  await dashboard.keyboard.press("Tab");
  await expect(tabs.getByRole("tab", { name: /Scouts$/ })).toHaveAttribute("aria-selected", "true");
  await dashboard.keyboard.press("Tab");
  await expect(tabs.getByRole("tab", { name: /Diff$/ })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  const diffReader = dashboard.getByRole("region", { name: "Session diff" });
  await expect(diffReader).toBeVisible();
  await expect(diffReader).toBeFocused();

  // Read the second file by default arrow navigation, not by clicking the list.
  const changed = dashboard.getByRole("navigation", { name: "Changed files" });
  await expect(changed.locator('[aria-current="true"]')).toContainText("alpha.txt");
  await dashboard.keyboard.press("ArrowDown");
  await expect(changed.locator('[aria-current="true"]')).toContainText("beta.html");
  if (process.env.MC_E2E_EVIDENCE === "1") {
    mkdirSync(EVIDENCE, { recursive: true });
    await dashboard.getByLabel("Diff pane").screenshot({
      path: join(EVIDENCE, "diff-keyboard-selection.png"),
      animations: "disabled",
    });
  }

  const jump = dashboard.getByRole("button", { name: "Open in Files" });
  await expect(jump).toBeVisible();
  await expect(jump).toHaveAttribute("aria-disabled", "false");
  await dashboard.keyboard.press("l");

  // The tab actually moved...
  await expect(tabs.getByRole("tab", { name: /Files$/ })).toHaveAttribute("aria-selected", "true");
  // ...and it moved to the file that was on screen in the diff, not to a default.
  const files = dashboard.getByRole("listbox", { name: "Session files" });
  await expect(files.getByRole("option", { name: "beta.html" })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  // The file opens rendered on the FIRST visit. Before the regression fix this iframe
  // mounted with an empty srcdoc; an Editor/Preview round trip only appeared to fix it
  // after the delayed preparation had time to land and the iframe mounted again.
  const preview = dashboard.frameLocator('iframe[title="Preview of beta.html"]');
  await expect(preview.getByRole("heading", { name: "Second change" })).toBeVisible();
  const modes = dashboard.getByRole("group", { name: "File view mode" });
  await expect(modes.getByRole("button", { name: "Preview" })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  const facts = () => withDaemonDb(daemon, (db) => db.prepare("SELECT facts_json FROM telemetry_journal WHERE name = 'mission.feature.entry'").all().map((row) => JSON.parse(row.facts_json as string)));
  await expect.poll(() => facts().filter((f) => f.feature === "diff" && f.action === "enter").length).toBe(1);
  await expect.poll(() => facts().filter((f) => f.feature === "files" && f.action === "select").length).toBeGreaterThan(0);
  expect(JSON.stringify(facts())).not.toContain("beta.html");
  expect(JSON.stringify(facts())).not.toContain(cwd);

  const selections = () => facts().filter((f) => f.feature === "files" && f.action === "select").length;
  expect(selections()).toBe(1);
  await files.getByRole("option", { name: "beta.html" }).click();
  // A reset discards the controller's file state while keeping the same session id.
  // Opening the same path afterward is a new selection, not a transport replay.
  await dashboard.locator(".console-detail").getByRole("button", { name: /reset/ }).click();
  const reset = dashboard.getByRole("dialog", { name: "Reset session to origin" });
  await expectContentClearsBorder(reset);
  await reset.getByRole("button", { name: "Reset & clear" }).click();
  await expect(reset).toBeHidden();
  expect(selections()).toBe(1, "reselecting the current file adds no event");
  writeFileSync(join(cwd, "beta.html"), "<h1>Second change after reset</h1>\n");
  await tabs.getByRole("tab", { name: /Diff$/ }).click();
  await changed.getByRole("button", { name: /beta.html/ }).click();
  await jump.click();
  await expect(preview.getByRole("heading", { name: "Second change after reset" })).toBeVisible();
  await expect.poll(selections).toBe(2);
  if (process.env.MC_E2E_EVIDENCE === "1") {
    await dashboard.screenshot({ path: join(EVIDENCE, "files-reopened-after-reset.png"), animations: "disabled" });
  }

});

test("a changed file whose name ends in a line-number suffix opens as itself", async ({
  dashboard,
  daemon,
}) => {
  await dispatch(dashboard, daemon);
  const cwd = await sessionCwd(daemon);
  writeFileSync(join(cwd, "notes:12"), "colon named\n");
  await selectConsoleLayout(dashboard, daemon);

  await dashboard
    .getByRole("navigation", { name: "Sessions" })
    .getByRole("button", { name: /Open a Changed File/i })
    .click();

  const tabs = dashboard.getByRole("tablist", { name: "Session detail" });
  await tabs.getByRole("tab", { name: /Diff$/ }).click();
  await dashboard
    .getByRole("navigation", { name: "Changed files" })
    .getByRole("button", { name: /notes:12/ })
    .click();

  await dashboard.getByRole("button", { name: "Open in Files" }).click();

  // `notes`, not `notes:12`, is what the prose href parser would have selected - and
  // there is no such file, so the pane would have shown an error instead of the diff's
  // subject.
  const files = dashboard.getByRole("listbox", { name: "Session files" });
  await expect(files.getByRole("option", { name: "notes:12" })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await expect(dashboard.getByText("colon named")).toBeVisible();
});

test("a deleted file offers the jump but disables it, and says why", async ({
  dashboard,
  daemon,
}) => {
  await dispatch(dashboard, daemon);
  const cwd = await sessionCwd(daemon);

  // `README.md` is the one file `seedRepo` commits, so deleting it is a real tracked
  // deletion rather than an untracked file disappearing.
  rmSync(join(cwd, "README.md"));

  await selectConsoleLayout(dashboard, daemon);

  await dashboard
    .getByRole("navigation", { name: "Sessions" })
    .getByRole("button", { name: /Open a Changed File/i })
    .click();

  const tabs = dashboard.getByRole("tablist", { name: "Session detail" });
  await tabs.getByRole("tab", { name: /Diff$/ }).click();

  const changed = dashboard.getByRole("navigation", { name: "Changed files" });
  await changed.getByRole("button", { name: /README\.md/ }).click();

  // Present on this file too - a control that disappeared would teach that the diff
  // sometimes has no route to Files at all.
  const jump = dashboard.getByRole("button", { name: "Open in Files" });
  await expect(jump).toBeVisible();
  await expect(jump).toHaveAttribute("aria-disabled", "true");
  // Playwright's own actionability check reads `aria-disabled`, so this is the same
  // answer a screen reader and a pointer both get: the control is off.
  await expect(jump).toBeDisabled();

  // The reason is in the accessibility tree, not only in a hover bubble.
  await expect(
    dashboard.getByText("This file was deleted, so there is nothing to open."),
  ).toBeAttached();

  // Forced past the actionability check, because "a disabled-looking button whose handler
  // still fires" is exactly the bug worth pinning. Nothing happens: the Diff tab holds.
  await jump.click({ force: true });
  await expect(tabs.getByRole("tab", { name: /Diff$/ })).toHaveAttribute("aria-selected", "true");
  await expect(tabs.getByRole("tab", { name: /Files$/ })).toHaveAttribute("aria-selected", "false");
});
