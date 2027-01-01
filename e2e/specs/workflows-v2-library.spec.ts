import type { Locator, Page } from "@playwright/test";

import { expect, test } from "../fixtures/test.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { WORKFLOWS_V2_FLAG_ID } from "../fixtures/feature-flag-registry.ts";
import { setFeatureFlag } from "../fixtures/feature-flags-advanced.ts";
import { expectKeepsFocus } from "../fixtures/modal-focus.ts";
import { expectContentClearsBorder } from "../fixtures/modal-inset.ts";
import { api } from "../fixtures/session-control.ts";
import { allowV2, capturer, publishV2 } from "../fixtures/workflow-v2.ts";

/**
 * V2 workflows in the Library and the builder, next to V1's: made, edited, filtered and published
 * by hand, without the settings V2 doesn't have. And, with the preview off, a Library that looks as
 * it always did unless you made a V2 workflow before.
 */

const capture = capturer("workflows-v2-library");
const engines = (page: Page): Locator => page.getByRole("group", { name: "Workflow engine" });
/** The builder's settings beside the pipeline. */
const settings = (page: Page): Locator => page.locator("section.workflow-policy-fields");
const V1_ONLY = [/Final gate/, /Evidence preflight/i, /Repair resumption/i];

async function openLibrary(page: Page, daemon: DaemonHandle): Promise<void> {
  await page.goto(`${daemon.baseURL}/#/library`);
  await expect(page.getByRole("region", { name: "What counts as done?" })).toBeVisible();
}

test("make a V2 workflow by hand, without V1's settings, publish it, and find it with the filter", async ({ dashboard: page, daemon }) => {
  await setFeatureFlag(daemon.baseURL, WORKFLOWS_V2_FLAG_ID, true);
  await api(daemon, "/api/personas", { name: "Careful judge", guidanceMarkdown: "# Careful judge\n\nRead it all." });
  await openLibrary(page, daemon);
  const shelf = page.getByRole("region", { name: "What counts as done?" });
  // The built-ins are there for both engines, V1's first.
  await expect(shelf.getByRole("button", { name: /No-Mistakes Review/ })).toContainText(["V1", "V2"]);

  // New workflow asks which engine, because it can't be changed later.
  await shelf.getByRole("button", { name: /New workflow/ }).click();
  const asked = page.getByRole("dialog", { name: "New workflow" });
  await expectContentClearsBorder(asked);
  await capture(page, asked, "new-workflow");
  await asked.getByRole("button", { name: /^V2 workflow/ }).click();
  await expect(asked).toBeHidden();
  await expect(page.getByText(/^V2 · Draft revision/)).toBeVisible();

  const name = settings(page).getByLabel("Name");
  await name.fill("Second engine");
  await page.getByRole("combobox", { name: "Add the first stage" }).selectOption({ label: "Careful judge" });
  await expect(page.getByText("Careful judge").first()).toBeVisible();
  for (const setting of V1_ONLY) await expect(settings(page).getByText(setting)).toHaveCount(0);
  await expect(page.getByLabel(/^Optional after execution error/)).toHaveCount(0);
  await expect(settings(page).getByRole("option", { name: "When the session submits its work" })).toHaveCount(1);
  await expect(settings(page).getByRole("option", { name: /Foreman/ })).toHaveCount(0);
  await capture(page, page, "builder");

  const publish = page.getByRole("button", { name: "Publish", exact: true });
  await expect(publish).toBeEnabled({ timeout: 20_000 });
  await publish.click();
  await expect.poll(async () => (await api(daemon, "/api/workflows") as Array<{ name: string; engine?: string; publishedVersion: number | null }>)
    .find((workflow) => workflow.name === "Second engine")).toMatchObject({ engine: "v2", publishedVersion: 1 });

  // The same three choices beside the list of workflows, and on the Library's shelf.
  await engines(page).getByRole("button", { name: "V1", exact: true }).click();
  await expect(page.getByRole("button", { name: /Second engine/ })).toHaveCount(0);
  await engines(page).getByRole("button", { name: "V2", exact: true }).click();
  await expect(page.getByRole("button", { name: /Second engine/ })).toBeVisible();
  await expect(page.getByRole("button", { name: /No-Mistakes Review/ })).toHaveCount(1);

  await openLibrary(page, daemon);
  await engines(page).getByRole("button", { name: "V2", exact: true }).click();
  await expect(engines(page).getByRole("button", { name: "V2", exact: true })).toHaveAttribute("aria-pressed", "true");
  await expect(shelf.getByRole("button", { name: /Second engine/ })).toContainText("V2");
  await expect(shelf.getByRole("button", { name: /No-Mistakes Review/ })).toContainText(["V2"]);
  await capture(page, page, "library");

  await shelf.getByRole("button", { name: /Second engine/ }).click();

  // The question keeps the keyboard until it is answered or closed.
  const again = page.getByRole("button", { name: "New", exact: true });
  await again.click();
  await expectKeepsFocus(asked);
  await page.keyboard.press("Escape");
  await expect(asked).toBeHidden();
  await expect(again).toBeFocused();

  // A copy stays on its engine.
  await page.getByRole("button", { name: "Duplicate", exact: true }).click();
  await expect(settings(page).getByLabel("Name")).toHaveValue("Second engine copy");
  await expect(page.getByText(/^V2 · Draft revision/)).toBeVisible();
  await expect.poll(async () => (await api(daemon, "/api/workflows") as Array<{ name: string; engine?: string }>)
    .find((workflow) => workflow.name === "Second engine copy")).toMatchObject({ engine: "v2" });
});

test("a Command V2 never blocks on says so, in both views", async ({ dashboard: page, daemon }) => {
  await setFeatureFlag(daemon.baseURL, WORKFLOWS_V2_FLAG_ID, true);
  const draft = (engine: string) => ({
    name: `CodeRabbit on ${engine}`, engine,
    draft: {
      nodes: [
        { id: "session", kind: "session", position: { x: 0, y: 0 } },
        { id: "rabbit", kind: "check", slot: "coderabbit", position: { x: 220, y: 0 } },
        { id: "end", kind: "end", outcome: "Approved", position: { x: 440, y: 0 } },
      ],
      edges: [
        { id: "a", source: "session", sourcePort: "submitted", target: "rabbit", targetPort: "activate" },
        { id: "b", source: "rabbit", sourcePort: "pass", target: "end", targetPort: "terminal" },
        { id: "c", source: "rabbit", sourcePort: "fail", target: "session", targetPort: "return_for_changes" },
      ],
    },
  });
  const note = page.getByText("CodeRabbit is set to Block, but a V2 workflow never blocks on it.", { exact: false });
  for (const [engine, count] of [["v2", 1], ["v1", 0]] as const) {
    const { workflow } = await api(daemon, "/api/workflows", draft(engine)) as { workflow: { id: string } };
    await page.goto(`${daemon.baseURL}/#/library/workflows/${workflow.id}`);
    // An open builder keeps its workflow, so load the page as a link would.
    await page.reload();
    await expect(settings(page).getByLabel("Name")).toHaveValue(`CodeRabbit on ${engine}`);
    await expect(note, engine).toHaveCount(count);
    for (const setting of V1_ONLY.slice(0, 1)) await expect(settings(page).getByText(setting).first()).toBeVisible({ visible: engine === "v1" });
  }
});

test("a step only V2 can run is offered to a V2 workflow and to no other", async ({ dashboard: page, daemon }) => {
  await setFeatureFlag(daemon.baseURL, WORKFLOWS_V2_FLAG_ID, true);
  const builder = async (engine: string): Promise<Locator> => {
    const { workflow } = await api(daemon, "/api/workflows", { name: `Steps on ${engine}`, engine }) as { workflow: { id: string } };
    await page.goto(`${daemon.baseURL}/#/library/workflows/${workflow.id}`);
    await page.reload();
    await expect(settings(page).getByLabel("Name")).toHaveValue(`Steps on ${engine}`);
    const add = page.getByRole("combobox", { name: "Add the first stage" });
    await expect(add.getByRole("option", { name: "Pull Request" })).toHaveCount(1);
    return add;
  };
  await expect((await builder("v1")).getByRole("option", { name: "Gather Evidence" })).toHaveCount(0);
  const add = await builder("v2");
  await add.selectOption({ label: "Gather Evidence" });
  await expect(page.getByText("Gather Evidence").first()).toBeVisible();
  await expect(page.getByText(/^V2 · Draft revision [2-9]/)).toBeVisible({ timeout: 20_000 });
  await expect(page.getByText("Only a V2 workflow can run this session action.")).toHaveCount(0);

  // Without the preview the workflow you made still names its step.
  await setFeatureFlag(daemon.baseURL, WORKFLOWS_V2_FLAG_ID, false);
  await page.reload();
  await expect(settings(page).getByLabel("Name")).toHaveValue("Steps on v2");
  await expect(page.getByText("Gather Evidence").first()).toBeVisible();
});

test("with the preview off the Library is V1's, and a V2 workflow you made stays listed", async ({ dashboard: page, daemon }) => {
  await openLibrary(page, daemon);
  const shelf = page.getByRole("region", { name: "What counts as done?" });
  await expect(shelf.getByRole("button", { name: /No-Mistakes Review/ })).not.toContainText("V1");
  await expect(engines(page)).toHaveCount(0);

  // Nothing is asked: a new workflow is V1's, as it always was.
  await shelf.getByRole("button", { name: /New workflow/ }).click();
  await expect(settings(page).getByLabel("Name")).toHaveValue(/Untitled workflow/);
  await expect(page.getByRole("dialog", { name: "New workflow" })).toHaveCount(0);
  await expect(page.getByText(/^Draft revision/)).toBeVisible();
  await expect(settings(page).getByText("Final gate").first()).toBeVisible();

  await allowV2(daemon);
  await publishV2(daemon, { name: "Made before", stages: [[{ name: "Easy judge", marker: "E2E_PASS_VERDICT" }]] });
  // A V2 built-in stays listed too while a kind of task uses it, and the others don't.
  await api(daemon, "/api/workflows/config", { kindWorkflowDefaults: { bugfix: "builtin-workflow-v2:bug-fix-review" } }, "PATCH");
  await setFeatureFlag(daemon.baseURL, WORKFLOWS_V2_FLAG_ID, false);
  await openLibrary(page, daemon);
  await expect(shelf.getByRole("button", { name: /Made before/ })).toContainText("V2");
  await expect(shelf.getByRole("button", { name: /Bug Fix Review/ }).filter({ hasText: "V2" })).toHaveCount(1);
  await expect(shelf.getByRole("button", { name: /Documentation Review/ })).toHaveCount(1);
  await shelf.getByRole("button", { name: /Made before/ }).click();
  await expect(settings(page).getByLabel("Name")).toHaveValue("Made before");
  await expect(page.getByRole("button", { name: "Bind to a session…" })).toBeDisabled();
  await expect(page.getByRole("button", { name: "Duplicate", exact: true })).toBeDisabled();
});
