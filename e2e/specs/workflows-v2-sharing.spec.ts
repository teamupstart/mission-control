import { readFile } from "node:fs/promises";
import type { Locator, Page } from "@playwright/test";

import { startDaemon, type DaemonHandle } from "../fixtures/daemon.ts";
import { PERSONA_REPOSITORY_ACCESS_FLAG_ID, WORKFLOWS_V2_FLAG_ID } from "../fixtures/feature-flag-registry.ts";
import { setFeatureFlag } from "../fixtures/feature-flags-advanced.ts";
import { expectKeepsFocus } from "../fixtures/modal-focus.ts";
import { expectContentClearsBorder } from "../fixtures/modal-inset.ts";
import { api, dispatch } from "../fixtures/session-control.ts";
import { expect, test } from "../fixtures/test.ts";
import { V2_FAST, allowV2, askForWork, capturer, openRun, publishV2 } from "../fixtures/workflow-v2.ts";
import type { WorkflowShare } from "../../src/shared/workflow-v2/share.ts";
import type { PersonaView, WorkflowSummary } from "../../src/shared/workflow.ts";

/**
 * A V2 workflow leaves one Mission Control as a file and arrives in another: exported from the
 * builder, looked at before anything is saved, added, bound, and run to its end.
 */

test.use({ daemonEnv: V2_FAST });
const capture = capturer("workflows-v2-sharing");

const shelf = (page: Page): Locator => page.getByRole("region", { name: "What counts as done?" });
const dialog = (page: Page): Locator => page.getByRole("dialog", { name: "Import a workflow" });

async function openLibrary(page: Page, daemon: DaemonHandle): Promise<void> {
  await page.goto(`${daemon.baseURL}/#/library`);
  await expect(shelf(page)).toBeVisible();
}

/** Choose a file as a person does: the button opens the system's own window. */
async function choose(page: Page, within: Locator, file: unknown): Promise<Locator> {
  const [chooser] = await Promise.all([page.waitForEvent("filechooser"), within.getByRole("button", { name: "Import", exact: true }).click()]);
  await chooser.setFiles({
    name: "shared.workflow.json", mimeType: "application/json", buffer: Buffer.from(typeof file === "string" ? file : JSON.stringify(file)),
  });
  await expect(dialog(page)).toBeVisible();
  return dialog(page);
}

/** Add it, and wait for the builder to have it open: that is when the address names it. */
async function add(page: Page, preview: Locator, name: string): Promise<void> {
  await preview.getByRole("button", { name: "Add workflow" }).click();
  await expect(preview).toBeHidden();
  await expect(page.getByRole("heading", { name, exact: true })).toBeVisible();
  await expect(page).toHaveURL(/#\/library\/workflows\/./);
}

const workflows = (daemon: DaemonHandle) => api(daemon, "/api/workflows") as Promise<WorkflowSummary[]>;
const personas = async (daemon: DaemonHandle): Promise<PersonaView[]> =>
  (await api(daemon, "/api/personas") as PersonaView[]).filter((persona) => !persona.builtin);
const share = async (daemon: DaemonHandle, name: string): Promise<WorkflowShare> =>
  api(daemon, `/api/workflows/${(await workflows(daemon)).find((item) => item.name === name)!.id}/share`) as Promise<WorkflowShare>;

test("export from one Mission Control, import into an empty one, bind it and run it", async ({ dashboard: page, daemon }) => {
  test.setTimeout(180_000);
  await allowV2(daemon);
  await publishV2(daemon, {
    name: "Travelling review",
    stages: [
      [{ name: "First judge", marker: "E2E_PASS_VERDICT" }, { name: "Second judge", marker: "E2E_PASS_VERDICT" }],
      [{ slot: "typecheck" }],
      [{ name: "Gather Evidence", action: "builtin:gather-evidence" }],
    ],
  });
  await openLibrary(page, daemon);
  await shelf(page).getByRole("button", { name: /Travelling review/ }).click();
  const exporting = page.getByRole("button", { name: "Export", exact: true });
  await exporting.click();
  const asked = page.getByRole("dialog", { name: "Export workflow" });
  await expectKeepsFocus(asked);
  await page.keyboard.press("Escape");
  await expect(asked).toBeHidden();
  await expect(exporting).toBeFocused();
  await exporting.click();
  await expect(asked).toContainText("It never has your Commands");
  await expectContentClearsBorder(asked);
  await asked.getByLabel("What to export").selectOption({ label: "Published version 1" });
  await capture(page, asked, "export");
  const [saved] = await Promise.all([page.waitForEvent("download"), asked.getByRole("button", { name: "Export", exact: true }).click()]);
  expect(saved.suggestedFilename()).toBe("travelling-review.workflow.json");
  await expect(asked).toBeHidden();
  const file = await readFile(await saved.path(), "utf8");

  const other = await startDaemon(V2_FAST);
  try {
    await allowV2(other);
    await api(other, "/api/ui/config", { showToursOnStartup: false }, "PUT");
    expect(await personas(other)).toEqual([]);
    await openLibrary(page, other);
    const preview = await choose(page, shelf(page), file);
    // The name comes first, whatever the shelf behind it does with its own headings.
    const title = (await preview.getByRole("heading", { name: "Travelling review" }).boundingBox())!;
    expect(title.y).toBeLessThan((await preview.getByText(/^Exported by Mission Control/).boundingBox())!.y);
    await expect(preview.getByRole("region", { name: "What it does" }).getByRole("listitem").first()).toHaveText("First judge, Second judge");
    await expect(preview.getByRole("article", { name: "First judge" })).toContainText("E2E_PASS_VERDICT");
    // Every Mission Control has this one, so it isn't added.
    await expect(preview.getByRole("article", { name: "Gather Evidence" })).toContainText("Yours is used");
    await expect(preview.getByRole("region", { name: "Good to know" })).toContainText("No typecheck Command is configured");
    await expectContentClearsBorder(preview);
    await capture(page, preview, "import");
    await expectKeepsFocus(preview);
    // Looking saved nothing.
    expect(await personas(other)).toEqual([]);

    // It opens where it can be bound, already published.
    await add(page, preview, "Travelling review");
    await expect(page.getByText(/^V2 · Draft revision/)).toBeVisible();
    const added = (await workflows(other)).find((item) => item.name === "Travelling review")!;
    expect(added).toMatchObject({ engine: "v2", publishedVersion: 1 });

    const session = await dispatch(other, "Imported session");
    await api(other, "/api/workflow-bindings", { workflowVersionId: added.currentVersionId, sessionId: session.id });
    await askForWork(other, session);
    const run = await openRun(page, other, "Travelling review");
    await expect(run.getByRole("status")).toHaveText(/^Passed with notes after round 1/, { timeout: 60_000 });
    await expect(run.getByRole("region", { name: "Stages" }).getByRole("listitem").filter({ hasText: "First judge" })).toContainText("Passed");
    await expect(run.getByRole("region", { name: "Stages" }).getByRole("listitem").filter({ hasText: "Gather Evidence" }).first()).toBeVisible();
    await capture(page, page, "imported-run");

    // Again, from the builder this time: another workflow, and no second judge of either name.
    await openLibrary(page, other);
    await shelf(page).getByRole("button", { name: /Travelling review/ }).click();
    const again = await choose(page, page.getByRole("complementary", { name: "Workflow library and node palette" }), file);
    await expect(again.getByRole("heading", { name: "Travelling review (imported)" })).toBeVisible();
    await expect(again.getByText("Yours is used")).toHaveCount(3);
    await capture(page, again, "import-again");
    await add(page, again, "Travelling review (imported)");
    expect((await personas(other)).map((persona) => persona.name).sort()).toEqual(["First judge", "Second judge"]);
  } finally {
    await other.stop();
  }
});

test("a deleted workflow comes back from its file, and its judge gets file access only when the box is ticked", async ({ dashboard: page, daemon }) => {
  await allowV2(daemon);
  await setFeatureFlag(daemon.baseURL, PERSONA_REPOSITORY_ACCESS_FLAG_ID, true);
  await publishV2(daemon, { name: "Source", stages: [[{ name: "Reader", marker: "E2E_PASS_VERDICT" }]] });
  const source = await share(daemon, "Source");
  const asking = (name: string, text: string): WorkflowShare => ({
    ...source,
    workflow: { ...source.workflow, name },
    personas: source.personas.map((item) => ({ ...item, name: `${name} judge`, guidanceMarkdown: text, requests: { repositoryAccess: "read" } })),
  });
  const accessOf = async (name: string) => (await personas(daemon)).find((persona) => persona.name === name)?.repositoryAccess ?? "none";

  await openLibrary(page, daemon);
  let preview = await choose(page, shelf(page), asking("Off", "Text one."));
  // Changed after it was exported, and the words shown are the changed ones.
  await expect(preview.getByRole("region", { name: "Good to know" })).toContainText("This file was edited after it was exported.");
  await expect(preview.getByRole("article", { name: "Off judge" })).toContainText("Text one.");
  let box = preview.getByRole("checkbox", { name: /Give Off judge read-only repository access/ });
  await expect(box).not.toBeChecked();
  await expectContentClearsBorder(preview);
  await capture(page, preview, "file-access");
  await add(page, preview, "Off");
  expect(await accessOf("Off judge")).toBe("none");

  await openLibrary(page, daemon);
  preview = await choose(page, shelf(page), asking("On", "Text two."));
  box = preview.getByRole("checkbox", { name: /Give On judge read-only repository access/ });
  await box.check();
  await add(page, preview, "On");
  expect(await accessOf("On judge")).toBe("read");

  // The one that is here keeps what it has, and there is no box to change that.
  await openLibrary(page, daemon);
  preview = await choose(page, shelf(page), asking("On", "Text two."));
  await expect(preview.getByRole("article", { name: "On judge" })).toContainText("Yours has read-only repository access, and keeps it.");
  await expect(preview.getByRole("checkbox")).toHaveCount(0);
  await preview.getByRole("button", { name: "Cancel" }).click();

  // A workflow that was never published can be deleted, and its file brings it back.
  const { graph } = source.workflow;
  const draft = { edges: graph.edges, nodes: graph.nodes.map((node) => (node.kind === "persona" ? { ...node, personaId: "" } : node)) };
  const [reader] = (await personas(daemon)).filter((persona) => persona.name === "Reader");
  for (const node of draft.nodes) if (node.kind === "persona") node.personaId = reader!.id;
  const { summary: drafted } = await api(daemon, "/api/workflows", { name: "Only a draft", engine: "v2", draft }) as { summary: WorkflowSummary };
  await openLibrary(page, daemon);
  await shelf(page).getByRole("button", { name: /Only a draft/ }).click();
  await page.getByRole("button", { name: "Export", exact: true }).click();
  const [saved] = await Promise.all([
    page.waitForEvent("download"), page.getByRole("dialog", { name: "Export workflow" }).getByRole("button", { name: "Export", exact: true }).click(),
  ]);
  const file = await readFile(await saved.path(), "utf8");
  await page.getByRole("button", { name: "Delete", exact: true }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Delete", exact: true }).click();
  await expect.poll(async () => (await workflows(daemon)).some((item) => item.name === "Only a draft")).toBe(false);
  // The builder moves on to another workflow by itself. Leave once it has.
  await expect(page).not.toHaveURL(new RegExp(drafted.id));
  await openLibrary(page, daemon);
  preview = await choose(page, shelf(page), file);
  await expect(preview.getByRole("region", { name: "Good to know" })).toHaveCount(0);
  await add(page, preview, "Only a draft");
  expect((await workflows(daemon)).find((item) => item.name === "Only a draft")).toMatchObject({ publishedVersion: 1 });
});

test("a file that can't be read says why, and a change since the preview shows it again", async ({ dashboard: page, daemon }) => {
  await allowV2(daemon);
  await publishV2(daemon, { name: "Source", stages: [[{ name: "Reader", marker: "E2E_PASS_VERDICT" }]] });
  const source = await share(daemon, "Source");
  await openLibrary(page, daemon);
  const refused = async (file: unknown, sentence: string): Promise<void> => {
    const shown = await choose(page, shelf(page), file);
    await expect(shown.getByRole("alert")).toHaveText(sentence);
    await expect(shown.getByRole("button", { name: "Add workflow" })).toHaveCount(0);
    await shown.getByRole("button", { name: "Cancel" }).click();
    await expect(shelf(page).getByRole("button", { name: "Import", exact: true })).toBeFocused();
  };
  await refused("not json", "This isn't a workflow file from Mission Control.");
  await refused({ ...source, formatVersion: 2 }, "This file is from a newer Mission Control. Update this one, then import it again.");
  await refused({ ...source, command: ["rm"] }, "This file has a field this Mission Control doesn't know: “command”. Nothing was imported.");

  const preview = await choose(page, shelf(page), source);
  await expect(preview.getByText("Yours is used")).toBeVisible();
  const [reader] = await personas(daemon);
  await api(daemon, `/api/personas/${reader!.id}`, { expectedRevision: reader!.revision, guidanceMarkdown: "Something else." }, "PATCH");
  await preview.getByRole("button", { name: "Add workflow" }).click();
  await expect(preview.getByRole("alert")).toContainText("Something here changed since you looked, so nothing was added.");
  await expect(preview.getByRole("article", { name: "Reader (imported)" })).toContainText("New");
  await capture(page, preview, "changed");
  await add(page, preview, "Source (imported)");

  // No way in while the preview is off, and a workflow you have can still leave.
  await setFeatureFlag(daemon.baseURL, WORKFLOWS_V2_FLAG_ID, false);
  await openLibrary(page, daemon);
  await expect(shelf(page).getByRole("button", { name: "Import", exact: true })).toHaveCount(0);
  await shelf(page).getByRole("button", { name: /Source \(imported\)/ }).click();
  await expect(page.getByRole("button", { name: "Export", exact: true })).toBeEnabled();
});
