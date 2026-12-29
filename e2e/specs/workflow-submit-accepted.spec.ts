import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { Page } from "@playwright/test";

import { expect, test } from "../fixtures/test.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { expectContentClearsBorder } from "../fixtures/modal-inset.ts";

const EVIDENCE = artifactsDir("workflow-submit-accepted");
import type { DaemonHandle } from "../fixtures/daemon.ts";

async function api<T>(daemon: DaemonHandle, path: string, body?: unknown): Promise<T> {
  const response = await fetch(`${daemon.baseURL}${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!response.ok) {
    throw new Error(`${path} answered ${response.status}: ${await response.text()}`);
  }
  return await response.json() as T;
}

async function createPublishedWorkflow(
  daemon: DaemonHandle,
  name: string,
): Promise<{ workflowId: string; versionId: string }> {
  const created = await api<{ workflow: { id: string } }>(daemon, "/api/workflows", {
    name,
    // Preview, stated rather than inherited: a new draft now defaults to Live, which needs a
    // Trust grant this fixture's repository does not have.
    bindingDefaults: { triggerMode: "foreman_complete", deliveryMode: "preview", maxRepairRounds: 5 },
    draft: {
      nodes: [
        { id: "session", kind: "session", position: { x: 0, y: 0 } },
        { id: "end", kind: "end", outcome: "Complete", position: { x: 220, y: 0 } },
      ],
      edges: [
        {
          id: "complete",
          source: "session",
          sourcePort: "submitted",
          target: "end",
          targetPort: "terminal",
        },
      ],
    },
  });
  const published = await api<{ version: { id: string } }>(
    daemon,
    `/api/workflows/${created.workflow.id}/publish`,
    { expectedDraftRevision: 1 },
  );
  return { workflowId: created.workflow.id, versionId: published.version.id };
}

async function dispatchSlowContextSession(
  page: Page,
  daemon: DaemonHandle,
): Promise<string> {
  await page.getByRole("button", { name: "Dispatch" }).click();
  const dialog = page.getByRole("dialog", { name: "Dispatch an agent" });
  await dialog.getByPlaceholder("search repos or type a path…").fill(daemon.repo);
  await page.keyboard.press("Escape");
  await dialog.getByPlaceholder("What should this agent do?").fill(
    "E2E_SLOW_WORKFLOW_CONTEXT hold a session for accepted workflow submission",
  );
  await dialog.locator("select").filter({ hasText: "finish without a Workflow" }).selectOption("__none");
  await dialog.getByRole("button", { name: "Dispatch now" }).click();
  await expect(dialog).toBeHidden();

  let sessionId = "";
  await expect.poll(async () => {
    const sessions = await api<Array<{ id: string; state: string }>>(daemon, "/api/sessions");
    const session = sessions.find((item) => item.state !== "exited");
    sessionId = session?.id ?? "";
    return session?.state ?? "";
  }, { message: "the bindable session should settle before capture" }).toBe("idle");
  return sessionId;
}

test("Cmd+Enter respects Workflow Binding validation and evidence guards then submits a durable run", async ({
  dashboard,
  daemon,
}) => {
  const sessionId = await dispatchSlowContextSession(dashboard, daemon);
  const published = await createPublishedWorkflow(daemon, "E2E accepted submission");

  // Reload after API seeding so the browser's SSE snapshot includes the published version.
  await dashboard.goto(`${daemon.baseURL}/#/runs`);
  await dashboard.reload();
  await dashboard.getByRole("button", { name: "Bind to a session…" }).click();
  const dialog = dashboard.getByRole("dialog", { name: "Bind workflow" });
  await expect(dialog).toBeVisible();
  await dialog.getByLabel("Session").selectOption(sessionId);
  await dialog.getByLabel("Published workflow").selectOption(published.versionId);
  await expectContentClearsBorder(dialog);
  const bindingWrites: string[] = [];
  dashboard.on("request", (request) => {
    if (request.method() === "POST" && /\/api\/workflow-bindings(?:\/[^/]+\/submit)?$/.test(new URL(request.url()).pathname)) {
      bindingWrites.push(new URL(request.url()).pathname);
    }
  });
  await dialog.getByLabel("Maximum repair rounds").fill("0");
  await expect(dialog.getByRole("button", { name: "Bind and submit" })).toBeDisabled();
  await dashboard.keyboard.press("Meta+Enter");
  await expect(dialog).toBeVisible();
  expect(bindingWrites).toHaveLength(0);
  await dialog.getByLabel("Maximum repair rounds").fill("5");
  await dialog.getByLabel("Choose workflow evidence images").setInputFiles({
    name: "shortcut-proof.png", mimeType: "image/png",
    buffer: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64"),
  });
  // A staged image with no caption is incomplete evidence, even though the binding
  // fields themselves are now valid. The shortcut must not fall back to Bind only.
  await expect(dialog.getByRole("button", { name: "Bind and submit" })).toBeDisabled();
  await dialog.getByRole("button", { name: "Bind only" }).focus();
  await dashboard.keyboard.press("Meta+Enter");
  await expect(dialog).toBeVisible();
  expect(bindingWrites).toHaveLength(0);
  if (process.env.MC_E2E_EVIDENCE) {
    mkdirSync(EVIDENCE, { recursive: true });
    await dashboard.screenshot({ path: `${EVIDENCE}cmd-enter-incomplete-evidence.png` });
  }
  // This preview-only workflow has no Persona evidence consumer. Remove the incomplete
  // optional image, restoring a valid submission without changing the workflow's policy.
  await dialog.getByRole("button", { name: "Remove shortcut-proof.png" }).click();
  await expect(dialog.getByRole("button", { name: "Bind and submit" })).toBeEnabled();

  const submitResponse = dashboard.waitForResponse((response) =>
    response.request().method() === "POST"
    && /\/api\/workflow-bindings\/[^/]+\/submit$/.test(new URL(response.url()).pathname));
  await dashboard.keyboard.press("Meta+Enter");
  const response = await submitResponse;
  expect(response.status()).toBe(202);
  const accepted = await response.json() as { run: { id: string; status: string } };
  expect(accepted.run.status).toBe("capturing");
  expect(bindingWrites).toHaveLength(2);
  if (process.env.MC_E2E_EVIDENCE) {
    mkdirSync(EVIDENCE, { recursive: true });
    console.log("OBSERVED bind-and-submit returned 202 with a durable capturing run");
  }

  await expect(dialog).toBeHidden();
  await expect(dashboard).toHaveURL(new RegExp(`#/runs/${accepted.run.id}$`));

  // The provider fake is still holding compaction open. This API read proves the visible
  // run is the durable in-progress row, not a completed run rendered after a long request.
  const detail = await api<{ run: { status: string } }>(
    daemon,
    `/api/workflow-runs/${accepted.run.id}`,
  );
  expect(detail.run.status).toBe("capturing");
  await expect(dashboard.locator(".wf-run-facts .workflow-chip")).toHaveText(
    "Capturing evidence",
    { timeout: 6_000 },
  );

  if (process.env.MC_E2E_EVIDENCE) {
    console.log('OBSERVED the accepted run detail page says "Capturing evidence"');
    await dashboard.screenshot({
      path: `${EVIDENCE}workflow-submit-accepted.png`,
      fullPage: true,
    });
    console.log("CAPTURED e2e/.artifacts/workflow-submit-accepted/workflow-submit-accepted.png");
  }
});

for (const changed of [false, true]) {
  test(`restart ${changed ? "shows why a working tree edit blocked the capture" : "resumes the same capture without a click"}`, async ({ dashboard, daemon }) => {
    test.setTimeout(90_000);
    const sessionId = await dispatchSlowContextSession(dashboard, daemon);
    const { versionId } = await createPublishedWorkflow(daemon, "Restart during evidence capture");
    await dashboard.goto(`${daemon.baseURL}/#/runs`);
    await dashboard.reload();
    await dashboard.getByRole("button", { name: "Bind to a session…" }).click();
    const dialog = dashboard.getByRole("dialog", { name: "Bind workflow" });
    await dialog.getByLabel("Session").selectOption(sessionId);
    await dialog.getByLabel("Published workflow").selectOption(versionId);
    await expectContentClearsBorder(dialog);
    const accepted = dashboard.waitForResponse(response => response.status() === 202 && response.url().endsWith("/submit"));
    await dialog.getByRole("button", { name: "Bind and submit" }).click();
    const { run } = await (await accepted).json() as { run: { id: string } };
    const path = `/api/workflow-runs/${run.id}`;
    const detail = () => api<{
      run: { status: string };
      submissions: { id: string; round: number; segment: number;
        context: { session?: { cwd: string }; evidence?: { contentTreeOid?: string } } }[];
    }>(daemon, path);
    await expect.poll(async () => (await detail()).submissions[0]?.context.evidence?.contentTreeOid,
      { intervals: [100] }).toBeTruthy();
    const before = await detail();
    expect(before.run.status).toBe("capturing");
    await daemon.crash();
    if (changed) writeFileSync(join(before.submissions[0]!.context.session!.cwd, "downtime.txt"), "new work");
    await daemon.restart();
    await dashboard.goto(`${daemon.baseURL}/#/runs/${run.id}`);
    await dashboard.reload();
    if (changed) {
      await expect(dashboard.locator(".wf-run-row.active .wf-run-row-why")).toHaveText("Working tree changed", { timeout: 30_000 });
      await expect(dashboard.locator(".wf-run-head .wf-run-refused")).toContainText("Working tree changed");
    } else {
      await expect(dashboard.locator(".wf-run-facts .workflow-chip")).toHaveText("Completed", { timeout: 30_000 });
    }
    const after = await detail();
    expect(after.run.status).toBe(changed ? "blocked" : "completed");
    expect(after.submissions).toMatchObject([{ id: before.submissions[0]!.id, round: 1, segment: 0 }]);
    if (process.env.MC_E2E_EVIDENCE) {
      mkdirSync(EVIDENCE, { recursive: true });
      await dashboard.screenshot({ path: `${EVIDENCE}restart-${changed ? "tree-changed" : "completed"}.png` });
    }
  });
}

test("binding overrides survive unrelated live workflow updates", async ({ dashboard, daemon }) => {
  const sessionId = await dispatchSlowContextSession(dashboard, daemon);
  const selected = await createPublishedWorkflow(daemon, "E2E selected binding");

  await dashboard.goto(`${daemon.baseURL}/#/runs`);
  await dashboard.reload();
  let releaseVersionDetail!: () => void;
  const versionDetailGate = new Promise<void>((resolve) => { releaseVersionDetail = resolve; });
  let heldVersionDetail = false;
  await dashboard.route(`**/api/workflows/${selected.workflowId}`, async (route) => {
    if (route.request().method() === "GET" && !heldVersionDetail) {
      heldVersionDetail = true;
      await versionDetailGate;
    }
    await route.continue();
  });
  await dashboard.getByRole("button", { name: "Bind to a session…" }).click();
  const dialog = dashboard.getByRole("dialog", { name: "Bind workflow" });
  await dialog.getByLabel("Session").selectOption(sessionId);
  await dialog.getByLabel("Published workflow").selectOption(selected.versionId);

  const repairRounds = dialog.getByLabel("Maximum repair rounds");
  await repairRounds.fill("8");
  await expect(repairRounds).toHaveValue("8");

  // A person can edit while immutable-version defaults are still loading. Their edit wins
  // when that older request eventually completes.
  const versionDetailResponse = dashboard.waitForResponse((response) =>
    response.request().method() === "GET"
    && new URL(response.url()).pathname === `/api/workflows/${selected.workflowId}`);
  releaseVersionDetail();
  await versionDetailResponse;
  await expect(repairRounds).toHaveValue("8");

  // Publishing another workflow arrives through SSE and rerenders the open dialog. That live
  // collection change must not reapply the selected version's defaults over this binding-only
  // override.
  const unrelated = await createPublishedWorkflow(daemon, "E2E unrelated workflow");
  await expect(dialog.getByLabel("Published workflow").locator(`option[value="${unrelated.versionId}"]`))
    .toHaveCount(1);
  await expect(repairRounds).toHaveValue("8");
  if (process.env.MC_E2E_EVIDENCE) {
    mkdirSync(EVIDENCE, { recursive: true });
    await dashboard.screenshot({
      path: `${EVIDENCE}workflow-binding-repair-rounds.png`,
      fullPage: true,
    });
  }

  await dialog.getByRole("button", { name: "Bind only" }).click();
  await expect(dialog).toBeHidden();
  const bindings = await api<Array<{ workflowVersionId: string; maxRepairRounds: number }>>(
    daemon,
    "/api/workflow-bindings",
  );
  expect(bindings.find((binding) => binding.workflowVersionId === selected.versionId)?.maxRepairRounds)
    .toBe(8);
});
