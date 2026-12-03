import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildSync } from "esbuild";
import { _electron as electron } from "playwright";
import { test, expect } from "../fixtures/test.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { api, dispatch } from "../fixtures/session-control.ts";

test("a trusted desktop click records the exact workflow decision once", async ({ daemon }) => {
  test.skip(process.platform !== "darwin", "the sandboxed desktop fixture requires the macOS GUI");
  await daemon.crash();
  const authorizationModule = join(daemon.home, "workflow-decision-authorization.cjs");
  buildSync({
    stdin: {
      contents: 'export * from "./src/main/session-control-authorization.ts"; export * from "./src/main/dashboard-click-ipc.ts";',
      resolveDir: process.cwd(), loader: "ts",
    },
    outfile: authorizationModule, bundle: true, platform: "node", format: "cjs",
  });
  const app = await electron.launch({
    args: [fileURLToPath(new URL("../fixtures/desktop-session-control.cjs", import.meta.url)), authorizationModule],
  });
  try {
    const page = await app.firstWindow();
    const daemonPid = await app.evaluate(async (_electron, config) =>
      (globalThis as unknown as { startControlDaemon(config: unknown): Promise<number> }).startControlDaemon(config),
    daemon.desktopLaunchConfig());
    await expect.poll(async () => {
      const response = await fetch(`${daemon.baseURL}/api/health`).catch(() => null);
      return response?.ok ? (await response.json()).pid : null;
    }).toBe(daemonPid);
    const session = await dispatch(daemon, "Hand-back verification");
    const reviewer = await api(daemon, "/api/personas", {
      name: "Hand-back reviewer", guidanceMarkdown: "# Review\n\nE2E_FAIL_VERDICT",
    });
    const { workflow } = await api(daemon, "/api/workflows", {
      name: "Hand-back review",
      draft: {
        nodes: [
          { id: "session", kind: "session", position: { x: 0, y: 0 } },
          { id: "judge", kind: "persona", personaId: reviewer.id, position: { x: 220, y: 0 } },
          { id: "end", kind: "end", outcome: "Approved", position: { x: 440, y: 0 } },
        ],
        edges: [
          { id: "submit", source: "session", sourcePort: "submitted", target: "judge", targetPort: "activate" },
          { id: "accept", source: "judge", sourcePort: "pass", target: "end", targetPort: "terminal" },
          { id: "repair", source: "judge", sourcePort: "fail", target: "session", targetPort: "return_for_changes" },
        ],
      },
    });
    const { version } = await api(daemon, `/api/workflows/${workflow.id}/publish`, { expectedDraftRevision: 1 });
    const binding = await api(daemon, "/api/workflow-bindings", {
      workflowVersionId: version.id, sessionId: session.id, deliveryMode: "preview",
    });
    const { run } = await api(daemon, `/api/workflow-bindings/${binding.id}/submit`, { requestId: "hand-back-initial" });
    const runPath = `/api/workflow-runs/${run.id}`;
    await expect.poll(async () => (await api(daemon, runPath)).run.status).toBe("waiting_for_session");
    const decision = "Recover the pre-upgrade non-empty remnant manually. Keep automatic recovery for new leases.";
    const endpoint = `${daemon.baseURL}${runPath}/record-decision`;
    const direct = (body: unknown) => fetch(endpoint, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    });
    const entries = async () => (await api(daemon, runPath)).events.filter((event: { kind: string }) =>
      event.kind === "operator_decision_recorded");
    expect((await direct({ requestId: crypto.randomUUID(), decision })).status).toBe(403);
    expect(await entries()).toHaveLength(0);

    await page.goto(`${daemon.baseURL}/#/runs/${run.id}`);
    await page.getByRole("tab", { name: /^Intent/ }).click();
    await page.getByRole("textbox", { name: "Decision for this run" }).fill(decision);
    const record = page.getByRole("button", { name: "Record decision", exact: true });
    await record.evaluate((button: HTMLButtonElement) => button.click());
    await expect(page.getByRole("alert").filter({ hasText: "Record this decision from" })).toBeVisible();
    expect(await entries()).toHaveLength(0);

    await page.route(endpoint, route => route.continue({
      postData: { ...route.request().postDataJSON(), decision: "Change the decision text" },
    }), { times: 1 });
    const tamperedResponse = page.waitForResponse(response => response.url() === endpoint);
    await record.click();
    expect((await tamperedResponse).status()).toBe(403);
    await expect(page.getByRole("alert").filter({ hasText: "Record this decision from" })).toBeVisible();
    expect(await entries()).toHaveLength(0);

    const posted = page.waitForRequest(request => request.url() === endpoint && request.method() === "POST");
    await record.click();
    await expect(page.getByRole("status").filter({ hasText: "Decision recorded." })).toBeVisible();
    const request = (await posted).postDataJSON();
    expect((await direct(request)).status).toBe(403);
    const events = await entries();
    expect(events).toHaveLength(1);
    expect(events[0].payload).toMatchObject({ decisionId: request.requestId, answer: decision, scope: { runId: run.id } });
    if (process.env.MC_E2E_EVIDENCE === "1") {
      const directory = artifactsDir("workflow-operator-decision");
      mkdirSync(directory, { recursive: true });
      await page.getByRole("tabpanel", { name: /^Intent/ })
        .screenshot({ path: join(directory, "recorded-decision.png") });
    }
  } finally {
    await app.close();
  }
});
