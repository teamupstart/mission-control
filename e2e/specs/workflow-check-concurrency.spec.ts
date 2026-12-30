import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "@playwright/test";
import type { WorkflowConfig } from "../../src/shared/workflow.ts";
import { expect, test } from "../fixtures/test.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";

/**
 * The daemon-wide check limit is the operator's to set, and a Command waiting for a slot says so.
 *
 * Real daemon, real run, no model tokens: the session is the fake agent and the Commands are
 * two short `node` timers. With the limit at one, one timer holds the slot while the other
 * shows Queued, and a CodeRabbit gate in the same run settles without waiting for it.
 */
const EVIDENCE = artifactsDir("workflow-check-concurrency");
const HOLD_MS = 25_000;

async function api<T>(daemon: DaemonHandle, path: string, body?: unknown, method?: string): Promise<T> {
  const response = await fetch(`${daemon.baseURL}${path}`, {
    method: method ?? (body === undefined ? "GET" : "POST"),
    headers: { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!response.ok) throw new Error(`${path} answered ${response.status}: ${await response.text()}`);
  return (await response.json()) as T;
}

async function shoot(page: Page, name: string): Promise<void> {
  if (!process.env.MC_E2E_EVIDENCE) return;
  mkdirSync(EVIDENCE, { recursive: true });
  await page.screenshot({ path: `${EVIDENCE}${name}.png` });
}

for (const colorScheme of ["light", "dark"] as const) {
  test(`Settings > Workflows sets how many checks run at once (${colorScheme})`, async ({ dashboard, daemon }) => {
    // The app's own skin decides the theme, not the OS preference: Daylight is the light one.
    await api(daemon, "/api/ui/config", { skin: colorScheme === "light" ? "daylight" : "default" }, "PUT");
    await dashboard.setViewportSize({ width: 1440, height: 1200 });
    await dashboard.goto(`${daemon.baseURL}/#/settings/workflows`);
    const select = dashboard.getByRole("combobox", { name: "Checks at once" });
    await expect(select).toBeEnabled();
    // An untouched install runs the two it always ran.
    await expect(select).toHaveValue("2");
    expect((await api<WorkflowConfig>(daemon, "/api/workflows/config")).checkConcurrency).toBe(2);
    // Only counts the daemon accepts are offered.
    await expect(select.locator("option")).toHaveCount(16);
    await expect(select.locator("option").first()).toHaveText("1");
    await expect(select.locator("option").last()).toHaveText("16");

    await select.hover();
    await expect(dashboard.locator(".tooltip")).toHaveText(
      "How many local checks the daemon runs at once, across every run. Takes effect without a restart.",
    );
    await dashboard.mouse.move(0, 0);

    await select.selectOption("4");
    await expect.poll(async () => (await api<WorkflowConfig>(daemon, "/api/workflows/config")).checkConcurrency).toBe(4);
    await dashboard.reload();
    await expect(dashboard.getByRole("combobox", { name: "Checks at once" })).toHaveValue("4");

    const card = dashboard.locator('[data-anchor="workflows/check-concurrency"]');
    await expect(card).toContainText("CodeRabbit reviews are not counted");
    await card.scrollIntoViewIfNeeded();
    await shoot(dashboard, `settings-${colorScheme}`);

    await dashboard.getByRole("combobox", { name: "Checks at once" }).selectOption("2");
    await expect.poll(async () => (await api<WorkflowConfig>(daemon, "/api/workflows/config")).checkConcurrency).toBe(2);
  });
}

type Detail = { attempts: Array<{ nodeId: string; state: string; output?: { status?: string } | null }> };

/**
 * A Command that exits 0 only once the fake CodeRabbit CLI has recorded a `review` call, and 1
 * if none arrives in 12 seconds. It can therefore only pass if it runs WHILE the review is
 * running, which is what a review that wrongly held the only check slot would prevent.
 */
function waitForReviewScript(record: string): string {
  return `const fs=require("fs");const end=Date.now()+12000;(function w(){let seen=false;`
    + `try{seen=fs.readFileSync(${JSON.stringify(record)},"utf8").includes('"args":["review"')}catch{}`
    + `if(seen)process.exit(0);if(Date.now()>end)process.exit(1);setTimeout(w,100)})()`;
}

/**
 * A run of test, lint and CodeRabbit gates behind ONE check slot, with the two local Commands
 * holding it for `HOLD_MS`. `reviewYaml` commits an enabled `.coderabbit.yaml` into the
 * session's checkout so the gate runs the repository's fake CodeRabbit CLI instead of skipping.
 */
async function startSaturatedRun(
  dashboard: Page,
  daemon: DaemonHandle,
  options: { reviewYaml: boolean; requestId: string; reviewHoldMs?: number; commandHoldMs?: number; commandWaitsForReview?: boolean; awaitSaturation?: boolean },
): Promise<{ runId: string; sessionId: string; states: () => Promise<Record<string, string>>; detail: () => Promise<Detail> }> {
  await dashboard.getByRole("button", { name: "Dispatch" }).click();
  const dialog = dashboard.getByRole("dialog", { name: "Dispatch an agent" });
  await dialog.getByPlaceholder("search repos or type a path…").fill(daemon.repo);
  await dashboard.keyboard.press("Escape");
  await dialog.getByPlaceholder("What should this agent do?").fill("hold a session for the check concurrency spec");
  await dialog.locator("select").filter({ hasText: "finish without a Workflow" }).selectOption("__none");
  await dialog.getByRole("button", { name: "Dispatch now" }).click();
  await expect(dialog).toBeHidden();
  let sessionId = "";
  await expect.poll(async () => {
    const sessions = await api<Array<{ id: string; state: string }>>(daemon, "/api/sessions");
    const live = sessions.find((session) => session.state !== "exited");
    sessionId = live?.id ?? "";
    return live?.state ?? "";
  }).toBe("idle");

  if (options.reviewYaml) {
    // Committed in the dispatched checkout, as the owning session would, so the capture sees it.
    const cwd = (await api<Array<{ id: string; cwd: string }>>(daemon, "/api/sessions")).find((s) => s.id === sessionId)!.cwd;
    writeFileSync(join(cwd, ".coderabbit.yaml"), "reviews: {auto_review: {enabled: true}}\n");
    const git = (...args: string[]) => execFileSync("git", ["-C", cwd, "-c", "user.name=Fixture",
      "-c", "user.email=fixture@example.com", "-c", "commit.gpgsign=false", ...args], { stdio: "pipe" });
    git("add", ".coderabbit.yaml");
    git("commit", "-qm", "Enable the CodeRabbit fixture");
    writeFileSync(join(daemon.home, "coderabbit-script.json"), JSON.stringify({ mode: "clean", holdMs: options.reviewHoldMs ?? 0 }));
  }

  await api(daemon, "/api/workflows/config", {
    liveEnabled: true, checksEnabled: true, repoAllowlist: [daemon.repo], defaultWorkflowId: null,
    checkCommands: [], checkConcurrency: 1,
  }, "PUT");
  for (const slot of ["test", "lint"] as const) {
    const view = await api<{ revision: number; maxRuns: number; timeoutMs: number | null;
      onUnavailable: string; onBudgetExhausted: string }>(daemon, `/api/workflow-commands/${slot}`);
    await api(daemon, `/api/workflow-commands/${slot}`, {
      expectedRevision: view.revision,
      defaultCommand: ["node", "-e", options.commandWaitsForReview
        ? waitForReviewScript(join(daemon.recordDir, "coderabbit.jsonl"))
        : `setTimeout(() => {}, ${options.commandHoldMs ?? HOLD_MS})`],
      overrides: [], maxRuns: view.maxRuns, timeoutMs: view.timeoutMs,
      onUnavailable: view.onUnavailable, onBudgetExhausted: view.onBudgetExhausted,
    }, "PUT");
  }

  const workflow = await api<{ workflow: { id: string } }>(daemon, "/api/workflows", {
    name: "E2E check concurrency",
    draft: {
      nodes: [
        { id: "s", kind: "session", position: { x: 0, y: 0 } },
        { id: "t", kind: "check", slot: "test", position: { x: 220, y: 0 } },
        { id: "l", kind: "check", slot: "lint", position: { x: 220, y: 120 } },
        { id: "c", kind: "check", slot: "coderabbit", position: { x: 220, y: 240 } },
        { id: "j", kind: "all_pass", position: { x: 440, y: 120 } },
        { id: "e", kind: "end", outcome: "Approved", position: { x: 660, y: 120 } },
      ],
      edges: [
        ...["t", "l", "c"].flatMap((id) => [
          { id: `a-${id}`, source: "s", sourcePort: "submitted", target: id, targetPort: "activate" },
          { id: `p-${id}`, source: id, sourcePort: "pass", target: "j", targetPort: "result" },
          { id: `f-${id}`, source: id, sourcePort: "fail", target: "j", targetPort: "result" },
        ]),
        { id: "jp", source: "j", sourcePort: "pass", target: "e", targetPort: "terminal" },
        { id: "jf", source: "j", sourcePort: "fail", target: "s", targetPort: "return_for_changes" },
      ],
    },
  });
  const published = await api<{ version: { id: string } }>(
    daemon, `/api/workflows/${workflow.workflow.id}/publish`, { expectedDraftRevision: 1 });
  const binding = await api<{ id: string }>(daemon, "/api/workflow-bindings", {
    workflowVersionId: published.version.id, sessionId, deliveryMode: "preview",
  });
  const submitted = await api<{ run: { id: string } }>(
    daemon, `/api/workflow-bindings/${binding.id}/submit`, { requestId: options.requestId });
  const runId = submitted.run.id;
  const detail = () => api<Detail>(daemon, `/api/workflow-runs/${runId}`);
  const states = async () => Object.fromEntries((await detail()).attempts.map((a) => [a.nodeId, a.state]));
  if (options.awaitSaturation === false) return { runId, sessionId, states, detail };
  // With one slot, exactly one of the two local Commands runs and the other waits for it.
  await expect.poll(async () => {
    const s = await states();
    return [s.t, s.l].sort().join("+");
  }, { timeout: 40_000, message: "one Command should hold the only slot while the other queues" })
    .toBe("queued+running");
  return { runId, sessionId, states, detail };
}

test("a binding default leaves the current check queued until Disable for this run skips it", async ({ dashboard, daemon }) => {
  await dashboard.setViewportSize({ width: 1500, height: 1000 });
  const run = await startSaturatedRun(dashboard, daemon, { reviewYaml: false, requestId: "check-default" });
  const queued = (await run.states()).t === "queued" ? "t" : "l";
  await dashboard.goto(`${daemon.baseURL}/#/runs/${run.runId}`);
  const row = dashboard.locator("li.wf-pipeline-reviewer.is-check").filter({ hasText: "Queued" });
  await expect.poll(async () => (await run.states()).c).toBe("completed");
  await expect(row).toBeVisible();
  await expect(row.getByText("Disable for new runs on this binding")).toHaveCount(0);
  await api(daemon, "/api/feature-flags", { kind: "flag", id: "workflow-check-controls", enabled: true }, "PUT");
  await row.getByRole("button", { name: /Actions for/ }).click();
  await row.getByRole("menuitem", { name: "Disable for new runs on this binding" }).click();
  await expect(row.getByText("Enable for new runs on this binding")).toBeAttached();
  expect((await run.states())[queued]).toBe("queued");
  await row.getByRole("button", { name: /Actions for/ }).click();
  await shoot(dashboard, "check-default");
  await row.getByRole("menuitem", { name: "Disable for this run" }).click();
  await expect(dashboard.locator("li.wf-pipeline-reviewer.is-check.is-disabled")).toContainText("Disabled");
  expect((await run.states())[queued]).toBe("completed");
  expect((await run.states())[queued === "t" ? "l" : "t"]).toBe("running");
  const skipped = dashboard.locator(".wf-run-worklist-row").filter({ hasText: "Disabled for this run" });
  await expect(skipped).toContainText("Skipped");
  await expect(skipped).toContainText(queued === "t" ? "Command · test" : "Command · lint");
  await skipped.click();
  await expect(dashboard.locator(".wf-run-worklist-detail")).toContainText("auto-passed without running");
  await expect(dashboard.getByText("Missing persona", { exact: true })).toHaveCount(0);
  await shoot(dashboard, "check-skipped");
});

for (const skin of ["default", "daylight"] as const) {
  const scheme = skin === "default" ? "dark" : "light";
  test(`a Command beyond the limit shows why it is Queued for how long, and CodeRabbit never waits for the slot (${scheme})`, async ({ dashboard, daemon }) => {
    await api(daemon, "/api/ui/config", { skin }, "PUT");
    await dashboard.setViewportSize({ width: 1500, height: 1000 });
    const run = await startSaturatedRun(dashboard, daemon, { reviewYaml: false, requestId: `e2e-check-concurrency-${scheme}` });
    // CodeRabbit has no YAML in this repository, so it settles without the slot being free.
    await expect.poll(async () => (await run.states()).c, { timeout: 15_000 }).toBe("completed");

    await dashboard.goto(`${daemon.baseURL}/#/runs/${run.runId}`);
    const queued = dashboard.locator(".wf-status-explained").filter({ hasText: "Queued" }).first();
    await expect(queued).toBeVisible({ timeout: 20_000 });
    await queued.hover();
    await expect(dashboard.locator(".tooltip")).toContainText(/^Queued for \d+s so far\. Waiting for a free check slot/);
    await expect(dashboard.locator(".tooltip")).toContainText("checks that asked earlier start first unless an overdue check is prioritized");
    await expect(dashboard.locator(".tooltip")).toContainText("Settings > Workflows > Check concurrency");
    await shoot(dashboard, `run-queued-tooltip-${scheme}`);
    await dashboard.mouse.move(0, 0);

    // Raising the limit while a Command waits starts it within a second, with no restart.
    await api(daemon, "/api/workflows/config", { checkConcurrency: 2 }, "PATCH");
    await expect.poll(async () => {
      const s = await run.states();
      return [s.t, s.l].sort().join("+");
    }, { timeout: 5_000, message: "the waiting Command should start once the limit rises" }).toBe("running+running");
  });
}

test("an enabled CodeRabbit review runs through the fake CLI while the only check slot is occupied", async ({ dashboard, daemon }) => {
  const run = await startSaturatedRun(dashboard, daemon, { reviewYaml: true, requestId: "e2e-check-concurrency-fake-cli" });
  // The slot is still held by a local Command when the review finishes, so it did not wait for it.
  await expect.poll(async () => (await run.detail()).attempts.find((a) => a.nodeId === "c")?.output?.status, {
    timeout: 45_000, message: "the review should complete through the fake CLI",
  }).toBe("passed");
  const s = await run.states();
  expect([s.t, s.l].sort().join("+")).toBe("queued+running");
  const calls = readFileSync(join(daemon.recordDir, "coderabbit.jsonl"), "utf8").trim().split("\n")
    .map((line) => JSON.parse(line) as { args: string[] });
  const review = calls.find((call) => call.args[0] === "review");
  expect(review, "the fake CodeRabbit CLI was invoked for the review").toBeDefined();
  expect(review!.args).not.toContain("--use-credits");
});

test("a running CodeRabbit review leaves the only check slot free, so local Commands run beside it", async ({ dashboard, daemon }) => {
  // Both local Commands share ONE slot and may only pass once the fake CLI is running the review.
  // If the review counted against the slot, the first Command would hold it while waiting for a
  // review that could not start, and time out.
  const run = await startSaturatedRun(dashboard, daemon, {
    reviewYaml: true, requestId: "e2e-check-concurrency-review-beside", reviewHoldMs: 6_000,
    commandWaitsForReview: true, awaitSaturation: false,
  });
  await expect.poll(async () => {
    const detail = await run.detail();
    const status = (node: string) => detail.attempts.find((a) => a.nodeId === node)?.output?.status;
    return `${status("t")}+${status("l")}+${status("c")}`;
  }, { timeout: 60_000, message: "both local Commands and the review should pass" }).toBe("passed+passed+passed");
});

test("the session ladder's queued wait keeps counting without any data update", async ({ dashboard, daemon }) => {
  await dashboard.setViewportSize({ width: 1500, height: 1000 });
  const run = await startSaturatedRun(dashboard, daemon, { reviewYaml: false, requestId: "e2e-check-concurrency-ladder" });
  await dashboard.goto(`${daemon.baseURL}/#/fleet`);
  await dashboard.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row").first().click();
  await dashboard.locator(".console-detail").getByRole("tab", { name: /^Workflows/ }).click();
  const chip = dashboard.locator(".console-detail .wf-status-explained").filter({ hasText: "Queued" }).first();
  await expect(chip).toBeVisible({ timeout: 20_000 });
  const waited = async (): Promise<number> => {
    await chip.hover();
    const text = (await dashboard.locator(".tooltip").innerText()).trim();
    await dashboard.mouse.move(0, 0);
    const match = /^Queued for (\d+)s so far/.exec(text);
    expect(match, `tooltip text: ${text}`).not.toBeNull();
    return Number(match![1]);
  };
  const first = await waited();
  // Nothing about the run changes in this window: the Commands hold for 25 seconds.
  await dashboard.waitForTimeout(4_000);
  expect(await run.states().then((s) => [s.t, s.l].sort().join("+"))).toBe("queued+running");
  expect(await waited()).toBeGreaterThanOrEqual(first + 3);
});
