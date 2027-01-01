import type { Locator, Page } from "@playwright/test";

import { expect, test } from "../fixtures/test.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { WORKFLOWS_V2_FLAG_ID } from "../fixtures/feature-flag-registry.ts";
import { setFeatureFlag } from "../fixtures/feature-flags-advanced.ts";
import { expectContentClearsBorder } from "../fixtures/modal-inset.ts";
import { api } from "../fixtures/session-control.ts";
import { capturer } from "../fixtures/workflow-v2.ts";
import type { WorkflowSummary } from "../../src/shared/workflow.ts";

/** **Copy to V2** in the Library: a V1 workflow of yours as a V2 one, with a list of what it goes without. */

const capture = capturer("workflows-v2-copy");
const settings = (page: Page): Locator => page.locator("section.workflow-policy-fields");
const copy = (page: Page): Locator => page.getByRole("button", { name: "Copy to V2", exact: true });

async function openWorkflow(page: Page, daemon: DaemonHandle, id: string): Promise<void> {
  await page.goto(`${daemon.baseURL}/#/library/workflows/${encodeURIComponent(id)}`);
  await page.reload();
  await expect(settings(page).getByLabel("Name")).toBeVisible();
}

test("copy a V1 workflow to V2, see what was left out, and find the copy published", async ({ dashboard: page, daemon }) => {
  const persona = await api(daemon, "/api/personas", { name: "Careful judge", guidanceMarkdown: "# Careful judge\n\nRead it all." }) as { id: string };
  const { workflow } = await api(daemon, "/api/workflows", {
    name: "Release review", evidenceReadinessPolicy: "criterion_mapped_v1", resumptionPolicy: "manual",
    completionPolicy: { kind: "inspector", onFindings: "restart_workflow", missingPrAction: "wait" },
    draft: {
      nodes: [
        { id: "session", kind: "session", position: { x: 0, y: 0 } },
        { id: "judge", kind: "persona", personaId: persona.id, optionalForRecovery: true, position: { x: 220, y: 0 } },
        { id: "end", kind: "end", outcome: "Approved", position: { x: 440, y: 0 } },
      ],
      edges: [
        { id: "a", source: "session", sourcePort: "submitted", target: "judge", targetPort: "activate" },
        { id: "b", source: "judge", sourcePort: "pass", target: "end", targetPort: "terminal" },
        { id: "c", source: "judge", sourcePort: "fail", target: "session", targetPort: "return_for_changes" },
      ],
    },
  }) as { workflow: { id: string } };
  await api(daemon, `/api/workflows/${workflow.id}/publish`, { expectedDraftRevision: 1 });
  await api(daemon, `/api/personas/${persona.id}`, { expectedRevision: 1, guidanceMarkdown: "# Careful judge\n\nRead it twice." }, "PATCH");

  // Without the preview there is no V2 to copy to.
  await openWorkflow(page, daemon, workflow.id);
  await expect(copy(page)).toHaveCount(0);
  await setFeatureFlag(daemon.baseURL, WORKFLOWS_V2_FLAG_ID, true);
  await openWorkflow(page, daemon, workflow.id);
  await copy(page).click();

  const copied = page.getByRole("dialog", { name: "Copied to V2" });
  await expect(copied).toContainText("Release review is published as a V2 workflow. The V1 workflow stays as it is.");
  await expect(copied.getByRole("listitem")).toHaveText([
    /^Final gate/, /^Evidence preflight/, /^Repair resumption was Manual/, /^Optional after execution error \(Careful judge\)/,
  ]);
  await expect(copied).toContainText("Edited since the V1 workflow was published, and in the copy as now: Careful judge.");
  await expectContentClearsBorder(copied);
  await capture(page, copied, "copied");
  await copied.getByRole("button", { name: "Open the copy" }).click();
  await expect(copied).toBeHidden();
  // The button that opened it is gone, so the keyboard goes on from one that is there.
  await expect(page.getByRole("button", { name: "Export", exact: true })).toBeFocused();

  // The builder is on the copy: the same name, V2, and nothing to copy again.
  await expect(page.getByText(/^V2 · Draft revision/)).toBeVisible();
  await expect(settings(page).getByLabel("Name")).toHaveValue("Release review");
  await expect(copy(page)).toHaveCount(0);
  await capture(page, page, "the-copy");
  const named = (await api(daemon, "/api/workflows") as WorkflowSummary[]).filter(({ name }) => name === "Release review");
  expect(named.map(({ engine, publishedVersion }) => [engine, publishedVersion]).sort()).toEqual([["v1", 1], ["v2", 1]]);
});

test("a built-in opens the V2 version that ships next to it", async ({ dashboard: page, daemon }) => {
  await setFeatureFlag(daemon.baseURL, WORKFLOWS_V2_FLAG_ID, true);
  await openWorkflow(page, daemon, "builtin-workflow:bug-fix-review");
  await expect(copy(page)).toHaveCount(0);
  await page.getByRole("button", { name: "Open V2 version" }).click();
  await expect(page.getByText(/^V2 · /)).toBeVisible();
  await expect(settings(page).getByLabel("Name")).toHaveValue("Bug Fix Review");
  await expect(page.getByRole("dialog", { name: "Copied to V2" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Open V2 version" })).toHaveCount(0);
  await capture(page, page, "built-in");
});
