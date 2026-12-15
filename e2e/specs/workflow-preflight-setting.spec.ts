import { mkdirSync } from "node:fs";
import type { WorkflowDetail, WorkflowSummary } from "../../src/shared/workflow.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { expect, test } from "../fixtures/test.ts";

const name = "No-Mistakes Review Codex";

test("a policy-only edit on a published custom workflow saves and publishes a new version", async ({
  dashboard, daemon,
}) => {
  await dashboard.setViewportSize({ width: 1540, height: 1060 });
  const api = async <T>(url: string, data?: unknown, method = data ? "POST" : "GET"): Promise<T> => {
    const response = await dashboard.request.fetch(url, { method, data });
    expect(response.ok(), await response.text()).toBe(true);
    return await response.json() as T;
  };
  // Reproduce a custom copy with both its current draft and published version 2 set to Off.
  const catalog = daemon.baseURL + "/api/workflows";
  const summaries = await api<WorkflowSummary[]>(catalog);
  const source = summaries.find(row => row.builtin && row.name === "No-Mistakes Review (High Rigor)")!;
  const { workflow: { draft, completionPolicy, bindingDefaults } } = await api<WorkflowDetail>(catalog + "/" + source.id);
  const { workflow } = await api<Pick<WorkflowDetail, "workflow">>(catalog, {
    name, draft, completionPolicy, bindingDefaults, evidenceReadinessPolicy: "off",
  });
  const url = catalog + "/" + workflow.id;
  await api(url + "/publish", { expectedDraftRevision: 1 });
  await api(url, { expectedDraftRevision: 1, description: "Custom Codex review" }, "PATCH");
  await api(url + "/publish", { expectedDraftRevision: 2 });
  const before = await api<WorkflowDetail>(url);
  expect(before.workflow).toMatchObject({ builtin: false, archivedAt: null, evidenceReadinessPolicy: "off" });
  expect(before.versions.find(v => v.id === before.workflow.currentVersionId))
    .toMatchObject({ version: 2, evidenceReadinessPolicy: "off" });

  await dashboard.goto(daemon.baseURL + "/#/library/workflows/" + workflow.id);
  await expect(dashboard.getByRole("textbox", { name: "Name", exact: true })).toHaveValue(name);
  const publish = dashboard.getByRole("button", { name: "Publish", exact: true });
  await expect(publish).toBeDisabled();
  const capture = async (state: string) => {
    if (!process.env.MC_E2E_EVIDENCE) return;
    const dir = artifactsDir("workflow-preflight-setting");
    mkdirSync(dir, { recursive: true });
    await dashboard.mouse.move(0, 0);
    await dashboard.screenshot({ path: dir + state + ".png" });
  };
  const group = dashboard.getByRole("group", { name: "Evidence preflight" });
  const off = group.getByRole("radio", { name: "Off", exact: true });
  const mapped = group.getByRole("radio", { name: "Criterion mapped", exact: true });
  await expect(off).toBeChecked();
  await expect(off).toBeEnabled();
  await expect(mapped).toBeEnabled();
  await expect(off).toHaveAccessibleDescription(/advisory/i);
  await expect(mapped).toHaveAccessibleDescription(/before.*Persona or Check/);
  const save = () => dashboard.waitForResponse(response =>
    response.url() === url && response.request().method() === "PATCH");
  const saved = save();
  await mapped.check();
  await expect(mapped).toBeChecked();
  await expect(off).not.toBeChecked();
  await expect(dashboard.getByRole("radio", { name: "Skip this judge and continue" })).toBeChecked();
  const patch = await saved;
  expect(patch.ok()).toBe(true);
  expect(patch.request().postDataJSON()).toMatchObject({
    expectedDraftRevision: 2, evidenceReadinessPolicy: "criterion_mapped_v1",
  });
  await expect(publish).toBeEnabled();
  await dashboard.reload();
  await expect(mapped).toBeChecked();
  await expect(publish).toBeEnabled();
  const edited = await api<WorkflowDetail>(url);
  expect(edited.workflow).toMatchObject({
    draftRevision: 3, evidenceReadinessPolicy: "criterion_mapped_v1",
    currentVersionId: before.workflow.currentVersionId, bindingDefaults: before.workflow.bindingDefaults,
  });
  expect(edited.versions).toEqual(before.versions);
  await capture("draft");

  // Hold the real publish request to exercise the temporary read-only state.
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  await dashboard.route(url + "/publish", async route => {
    await held;
    await route.continue();
  });
  const published = dashboard.waitForResponse(response => response.url() === url + "/publish");
  await publish.click();
  try {
    await expect(dashboard.getByText("Working…", { exact: true })).toBeVisible();
    await expect(off).toBeDisabled();
    await expect(mapped).toBeDisabled();
  } finally {
    release();
  }
  expect((await published).ok()).toBe(true);
  await expect(off).toBeEnabled();
  await expect(publish).toBeDisabled();
  await dashboard.reload();
  await expect(mapped).toBeChecked();
  await expect(publish).toBeDisabled();
  const after = await api<WorkflowDetail>(url);
  expect(after.versions).toHaveLength(3);
  expect(after.versions).toEqual(expect.arrayContaining(before.versions));
  expect(after.versions.find(v => v.id === after.workflow.currentVersionId))
    .toMatchObject({ version: 3, sourceDraftRevision: 3, evidenceReadinessPolicy: "criterion_mapped_v1" });

  await dashboard.getByRole("button", { name: "Graph", exact: true }).click();
  await expect(mapped).toBeChecked();
  const reverted = save();
  await mapped.press("ArrowLeft");
  await expect(off).toBeChecked();
  expect((await reverted).ok()).toBe(true);
  await expect(publish).toBeEnabled();
  await dashboard.reload();
  await expect(off).toBeChecked();
  expect((await api<WorkflowDetail>(url)).versions).toEqual(after.versions);

  await api(url, { expectedDraftRevision: 4 }, "DELETE");
  await dashboard.reload();
  await expect(dashboard.getByText(/Archived - this workflow is read-only/)).toBeVisible();
  await expect(off).toBeChecked();
  await expect(off).toBeDisabled();
  await expect(mapped).toBeDisabled();
  await expect(publish).toBeDisabled();
  await capture("archived");
});
