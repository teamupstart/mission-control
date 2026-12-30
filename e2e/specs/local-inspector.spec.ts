import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Locator, Page } from "@playwright/test";
import type { WorkflowCommandView, WorkflowRunDetail } from "../../src/shared/workflow.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { withDaemonDb } from "../fixtures/daemon-db.ts";
import { expectContentClearsBorder } from "../fixtures/modal-inset.ts";
import { expect, test } from "../fixtures/test.ts";

test.use({ daemonEnv: { OPENAI_API_KEY: "fixture", ANTHROPIC_API_KEY: "fixture" } });

async function api<T>(daemon: DaemonHandle, path: string, data?: unknown, method = data === undefined ? "GET" : "POST"): Promise<T> {
  const response = await fetch(daemon.baseURL + path, {
    method, ...(data === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(data) }),
  });
  expect(response.ok, `${path} ${response.status}`).toBe(true);
  return response.json();
}

function git(cwd: string, ...args: string[]) {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

async function screenshot(locator: Locator, name: string) {
  if (!process.env.MC_E2E_EVIDENCE) return;
  const directory = artifactsDir("local-inspector");
  mkdirSync(directory, { recursive: true });
  await locator.screenshot({ path: join(directory, name + ".png") });
}

const prGraph = {
  nodes: [
    { id: "session", kind: "session", position: { x: 0, y: 0 } },
    { id: "pull-request", kind: "session_action", sessionActionId: "builtin:pull-request", position: { x: 400, y: 0 } },
    { id: "end", kind: "end", outcome: "Complete", position: { x: 600, y: 0 } },
  ],
  edges: [
    { id: "submit", source: "session", sourcePort: "submitted", target: "pull-request", targetPort: "activate" },
    { id: "publish", source: "pull-request", sourcePort: "complete", target: "end", targetPort: "terminal" },
  ],
};

const inspectorGraph = {
  nodes: [...prGraph.nodes, { id: "inspect", kind: "check", slot: "inspector", position: { x: 200, y: 0 } }],
  edges: [
    { ...prGraph.edges[0], target: "inspect" }, prGraph.edges[1],
    { id: "pass", source: "inspect", sourcePort: "pass", target: "pull-request", targetPort: "activate" },
    { id: "repair", source: "inspect", sourcePort: "fail", target: "session", targetPort: "return_for_changes" },
  ],
};

const flag = (daemon: DaemonHandle, enabled: boolean) =>
  api(daemon, "/api/feature-flags", { kind: "flag", id: "local-inspector-opt-in", enabled }, "PUT");
const setting = "Review in the workflow before the pull request opens";
const commandUrl = "/api/workflow-commands/inspector";

test("preview exposes the setting, tuning and stage picker before Pull Request", async ({ dashboard, daemon }) => {
  await dashboard.goto(daemon.baseURL + "/#/settings/inspector");
  const control = dashboard.getByRole("checkbox", { name: setting });
  await expect(dashboard.getByRole("checkbox", { name: "Run GitHub Inspector" })).toBeVisible();
  await expect(control).toHaveCount(0);
  await flag(daemon, true);
  await expect(control).toBeEnabled();
  await expect(control).not.toBeChecked();
  await control.press("Space");
  await expect.poll(async () => (await api<{ localReview: boolean }>(daemon, "/api/inspector/config")).localReview).toBe(true);
  await screenshot(dashboard.locator(".sc-card").filter({ has: control }), "settings");

  await dashboard.goto(daemon.baseURL + "/#/library/commands/inspector");
  await expect(dashboard.getByRole("heading", { name: "Local Inspector", exact: true })).toBeVisible();
  await expect(dashboard.getByLabel("Blocking severity")).toHaveValue("major");
  await expect(dashboard.getByLabel("Blocking severity")).toHaveAccessibleDescription(
    "Choose the lowest severity that blocks the Pull Request action",
  );
  await expect(dashboard.getByLabel("How often this Command may run")).toHaveValue("10");
  await expect(dashboard.getByLabel("Timeout in minutes")).toHaveValue("20");
  const exhaustion = dashboard.getByLabel("When the run budget is exhausted");
  await expect(exhaustion).toHaveValue("block");
  await dashboard.getByLabel("Blocking severity").selectOption("minor");
  await exhaustion.selectOption("skip");
  const save = dashboard.getByRole("button", { name: "Save Command" });
  await save.click();
  await expect(save).toBeDisabled();
  await dashboard.reload();
  await expect(dashboard.getByLabel("Blocking severity")).toHaveValue("minor");
  await expect(exhaustion).toHaveValue("skip");
  await screenshot(dashboard.locator(".wf-command-editor"), "library");

  await api(daemon, "/api/workflows", { name: "Review before publication", draft: prGraph });
  await dashboard.goto(daemon.baseURL + "/#/workflows");
  await dashboard.getByRole("button", { name: /Review before publication/ }).click();
  await dashboard.getByRole("button", { name: "Insert a stage before Stage 1" }).click();
  const picker = dashboard.getByRole("combobox", { name: "Insert a stage before Stage 1" });
  await picker.selectOption({ label: "Command · Local Inspector" });
  const cards = dashboard.locator(".wf-pipeline-stage-name");
  await expect(cards).toHaveText(["Command · Local Inspector", "Pull Request"]);
  await screenshot(dashboard.locator(".wf-pipeline-strip"), "pipeline");

  // Wait for the inserted stage to autosave before switching off the preview.
  // Otherwise navigation races the save and only sometimes needs a discard dialog.
  await expect(dashboard.getByText("Saved", { exact: true })).toBeVisible();
  await flag(daemon, false);
  await expect.poll(async () => (await api<{ localReview: boolean }>(daemon, "/api/inspector/config")).localReview).toBe(false);
  await dashboard.goto(daemon.baseURL + "/#/library/commands");
  const library = dashboard.getByRole("complementary", { name: "Command library" });
  await expect(library.getByRole("heading", { name: "Commands" })).toBeVisible();
  await expect(library.getByRole("button", { name: /Local Inspector/ })).toHaveCount(0);
});

test("the Graph palette adds the visible Command after the Local Inspector preview turns off", async ({ dashboard, daemon }) => {
  await flag(daemon, true);
  const command = await api<WorkflowCommandView>(daemon, commandUrl);
  await api(daemon, commandUrl, { ...command, expectedRevision: command.revision, inspectorSeverity: "minor" }, "PUT");
  const { workflow } = await api<{ workflow: { id: string } }>(daemon, "/api/workflows", { name: "Local Inspector palette fixture" });
  await dashboard.goto(`${daemon.baseURL}/#/library/workflows/${workflow.id}`);
  await dashboard.getByRole("button", { name: "Graph", exact: true }).click();
  const palette = dashboard.getByRole("complementary", { name: "Workflow library and node palette" });
  const paletteControls = palette.locator(".workflow-palette");
  const picker = palette.getByLabel("Slot for new Command node");
  await picker.selectOption("inspector");
  await expect(palette.getByRole("link", { name: /Configure inspector in Library/ })).toBeVisible();
  await expect(palette.getByText(/reviews the submitted worktree/)).toContainText("blocks on findings at minor severity or above");
  await expect(palette.getByText(/reviews the submitted worktree/)).toContainText("skips if Local review is off");
  await screenshot(paletteControls, "palette-inspector-threshold-coderabbit");

  await flag(daemon, false);
  await expect(picker.getByRole("option", { name: "Local Inspector" })).toHaveCount(0);
  await expect(picker).toHaveValue("test");
  await expect(palette.getByRole("link", { name: /Configure test in Library/ })).toBeVisible();
  await palette.getByRole("button", { name: "＋ Command" }).click();
  await expect(dashboard.getByLabel("Workflow graph")).toContainText("Command · test");
  await expect(dashboard.getByLabel("Workflow graph")).not.toContainText("Command · inspector");
  await screenshot(paletteControls, "palette-preview-off-inspector-coderabbit");
});

async function start(page: Page, daemon: DaemonHandle, options: {
  provider?: "claude" | "codex"; marker?: string; maxRuns?: number; maxRepairRounds?: number; exhaustion?: "skip" | "block";
  allowCommands?: boolean; workflowName?: string; upstreamCheck?: boolean;
} = {}) {
  await flag(daemon, true);
  await api(daemon, "/api/inspector/config", {
    enabled: true, localReview: true, runner: options.provider ?? "codex",
    model: options.provider === "claude" ? "claude-sonnet-4-6" : "gpt-5.6-sol",
  }, "PUT");
  await api(daemon, "/api/workflows/config", {
    liveEnabled: true, checksEnabled: true, repoAllowlist: options.allowCommands === false ? [] : [daemon.repo],
    defaultWorkflowId: null, checkCommands: [],
  }, "PUT");
  if (options.upstreamCheck) {
    const url = "/api/workflow-commands/test";
    const command = await api<WorkflowCommandView>(daemon, url);
    await api(daemon, url, { ...command, expectedRevision: command.revision,
      defaultCommand: ["sh", "-c", "echo upstream-passed"], maxRuns: 2 }, "PUT");
  }
  if (options.maxRuns !== undefined) {
    const command = await api<WorkflowCommandView>(daemon, commandUrl);
    await api(daemon, commandUrl, { ...command, expectedRevision: command.revision, maxRuns: options.maxRuns,
      onBudgetExhausted: options.exhaustion ?? "block" }, "PUT");
  }
  const origin = git(daemon.repo, "remote", "get-url", "origin");
  const refs = () => git(origin, "for-each-ref", "--format=%(refname) %(objectname)", "refs/heads");
  const originalRefs = refs();
  await page.getByRole("button", { name: "Dispatch", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Dispatch an agent" });
  await dialog.getByPlaceholder("search repos or type a path…").fill(daemon.repo);
  await page.keyboard.press("Escape");
  await dialog.getByPlaceholder("What should this agent do?").fill("Review the local change. " + (options.marker ?? ""));
  await dialog.locator("select").filter({ hasText: "finish without a Workflow" }).selectOption("__none");
  await expectContentClearsBorder(dialog);
  await dialog.getByRole("button", { name: "Dispatch now" }).click();
  await expect(dialog).toBeHidden();
  let session: { id: string; cwd: string; state: string } | undefined;
  await expect.poll(async () => {
    session = (await api<Array<NonNullable<typeof session>>>(daemon, "/api/sessions")).find(s => s.state === "idle");
    return Boolean(session);
  }).toBe(true);
  const file = join(session!.cwd, "submitted.txt");
  if (options.marker?.startsWith("E2E_RECOVERY")) {
    // The reviewer searches for callers of a removed declaration.
    writeFileSync(file, "function callerAlias() {}\n");
    git(session!.cwd, "add", "submitted.txt");
    git(session!.cwd, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false",
      "commit", "-qm", "Declare callerAlias in the fixture base");
    git(session!.cwd, "update-ref", "refs/remotes/origin/main", git(session!.cwd, "rev-parse", "HEAD"));
  }
  writeFileSync(file, "submitted placeholder\n");
  git(daemon.repo, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  const draft = options.upstreamCheck ? {
    nodes: [...inspectorGraph.nodes, { id: "tests", kind: "check", slot: "test", position: { x: 100, y: 0 } }],
    edges: [
      ...inspectorGraph.edges.map(edge => edge.id === "submit" ? { ...edge, target: "tests" } : edge),
      { id: "tested", source: "tests", sourcePort: "pass", target: "inspect", targetPort: "activate" },
      { id: "test-repair", source: "tests", sourcePort: "fail", target: "session", targetPort: "return_for_changes" },
    ],
  } : inspectorGraph;
  const { workflow } = await api<{ workflow: { id: string } }>(daemon, "/api/workflows", { name: options.workflowName ?? "Local Inspector fixture", draft });
  const { version } = await api<{ version: { id: string } }>(daemon, `/api/workflows/${workflow.id}/publish`, { expectedDraftRevision: 1 });
  const binding = await api<{ id: string }>(daemon, "/api/workflow-bindings", {
    workflowVersionId: version.id, sessionId: session!.id, deliveryMode: "preview", maxRepairRounds: options.maxRepairRounds ?? 5,
  });
  const { run } = await api<{ run: { id: string } }>(daemon, `/api/workflow-bindings/${binding.id}/submit`, { requestId: "local-inspector-first" });
  const url = `/api/workflow-runs/${run.id}`;
  const detail = () => api<WorkflowRunDetail>(daemon, url);
  const resubmit = (round: number) => api(daemon, url + "/resubmit", { requestId: `local-round-${round}` });
  const assertUnpublished = async () => {
    expect((await detail()).attempts.some(a => a.nodeId === "pull-request")).toBe(false);
    expect(refs()).toBe(originalRefs);
  };
  return { run, file, detail, resubmit, assertUnpublished, refs, originalRefs, url };
}

test("Codex reads outside the diff, returns a repair packet, then releases the Pull Request action", async ({ dashboard, daemon }) => {
  test.setTimeout(120_000);
  const run = await start(dashboard, daemon, { marker: "E2E_LOCAL_INSPECTOR_OPTIONAL_GUIDANCE", maxRuns: 1 });
  // Mutating the session checkout after capture must not change either the diff or the MCP view.
  await expect.poll(async () => (await run.detail()).events.some(event => event.kind === "submission_captured")).toBe(true);
  writeFileSync(run.file, "fixed after capture\n");
  writeFileSync(join(daemon.home, "repository-review-ready"), "ready");
  await expect.poll(async () => (await run.detail()).run.status, { timeout: 30_000 }).toBe("waiting_for_session");
  await run.assertUnpublished();
  const result = await run.detail();
  expect(result.attempts.find(a => a.nodeId === "inspect")?.output).toMatchObject({
    status: "failed", localInspector: { status: "failed", blockingSeverity: "major", findingCount: 1,
      publicationTree: expect.stringMatching(/^[a-f0-9]{40}$/), baseRef: "refs/remotes/origin/main", mergeBase: expect.stringMatching(/^[a-f0-9]{40}$/) },
  });
  expect(result.llmCalls.find(call => call.purpose === "inspector_review")?.runner).toBe("codex");
  await expect.poll(() => withDaemonDb(daemon, db => db.prepare(
    "SELECT payload FROM workflow_deliveries WHERE run_id=? AND kind='persona_feedback'",
  ).get(run.run.id)?.payload)).toContain("Replace the local placeholder");
  const audits = withDaemonDb(daemon, db => db.prepare("SELECT audit_json FROM workflow_repository_queries").all());
  expect(JSON.stringify(audits)).toContain("README.md");
  const absentGuidance = audits.flatMap(row => {
    const audit = JSON.parse(String(row.audit_json));
    return audit.absentWorktreePath ? [audit.absentWorktreePath] : [];
  });
  expect(absentGuidance).toEqual(expect.arrayContaining(["personas/INSPECTOR.md", "INSPECTOR.md", "AGENTS.md", "CLAUDE.md"]));

  await dashboard.goto(daemon.baseURL + `/#/runs/${run.run.id}`);
  const card = dashboard.getByRole("article").filter({ hasText: "Reviewed the submitted worktree with read-only repository access." });
  await expect(card.getByText("Command · Local Inspector", { exact: true })).toBeVisible();
  await expect(card).toContainText("Replace the local placeholder");
  await card.getByRole("button", { name: "Load findings" }).click();
  await expect(card.locator(".wf-run-command-artifact pre")).toContainText("The submitted worktree still contains the placeholder.");
  await dashboard.mouse.move(0, 0);
  await screenshot(card, "run-findings");
  await run.resubmit(2);
  await expect.poll(async () => (await run.detail()).attempts.find(a => a.nodeId === "pull-request")?.state, { timeout: 30_000 }).toBe("waiting");
  expect((await run.detail()).attempts.filter(a => a.nodeId === "inspect").at(-1)?.output)
    .toMatchObject({ localInspector: { status: "passed", findingCount: 0 } });
  expect(run.refs()).toBe(run.originalRefs);
});

test("Mock Up Tours in Settings starts Local Inspector on a fresh submission", async ({ dashboard, daemon }) => {
  const title = "Mock Up Tours in Settings";
  const cli = process.env.MC_E2E_CODEX_INVENTORY_CLI;
  if (cli) {
    symlinkSync(cli, join(daemon.home, "codex-inventory-cli"));
    console.log("Repository startup CLI:", execFileSync(cli, ["--version"], { encoding: "utf8" }).trim());
  }
  await flag(daemon, true);
  await dashboard.goto(daemon.baseURL + "/#/settings/inspector");
  const localReview = dashboard.getByRole("checkbox", { name: setting });
  await expect(localReview).toBeEnabled();
  await localReview.press("Space");
  await expect.poll(async () => (await api<{ localReview: boolean }>(daemon, "/api/inspector/config")).localReview).toBe(true);
  await dashboard.goto(daemon.baseURL + "/#/fleet");
  const run = await start(dashboard, daemon, { workflowName: title, marker: title });
  writeFileSync(join(daemon.home, "repository-review-ready"), "ready");
  await expect.poll(async () => (await run.detail()).run.status, { timeout: 30_000 }).toBe("waiting_for_session");
  await run.assertUnpublished();
  writeFileSync(run.file, "fixed Tours settings placeholder\n");
  await dashboard.goto(daemon.baseURL + `/#/runs/${run.run.id}`);
  await dashboard.locator("header.wf-run-head").getByRole("button", { name: "Preview fresh evidence" }).click();
  const confirm = dashboard.getByRole("dialog", { name: "Preview fresh evidence" });
  await expectContentClearsBorder(confirm);
  await confirm.getByRole("button", { name: "Preview fresh evidence" }).click();
  await expect.poll(async () => {
    const detail = await run.detail();
    const fresh = detail.submissions.find(s => s.round === 2);
    return detail.attempts.find(a => a.nodeId === "inspect" && a.submissionId === fresh?.id)?.output;
  }, { timeout: 30_000 }).toMatchObject({ localInspector: { status: "passed", findingCount: 0 } });
  const card = dashboard.getByRole("article").filter({ hasText: "Command · Local Inspector" })
    .filter({ hasText: "0 unresolved findings" });
  await expect(card).toContainText("Reviewed the submitted worktree with read-only repository access.");
  await screenshot(card, "tours-fresh-submission");
});

test("an off-diff finding keeps Pull Request unreached until its file removal is verified", async ({ dashboard, daemon }) => {
  const run = await start(dashboard, daemon, { marker: "E2E_LOCAL_INSPECTOR_CARRY_OFF_DIFF" });
  writeFileSync(join(daemon.home, "repository-review-ready"), "ready");
  await expect.poll(async () => (await run.detail()).run.status, { timeout: 30_000 }).toBe("waiting_for_session");

  const checkout = dirname(run.file);
  const originalBase = git(checkout, "rev-parse", "refs/remotes/origin/main");
  git(checkout, "add", "submitted.txt");
  git(checkout, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false",
    "commit", "-qm", "Base advances and still contains the placeholder");
  git(checkout, "update-ref", "refs/remotes/origin/main", git(checkout, "rev-parse", "HEAD"));
  writeFileSync(join(checkout, "unrelated.txt"), "unrelated work\n");
  await run.resubmit(2);

  await expect.poll(async () => {
    const detail = await run.detail();
    const second = detail.submissions.find(submission => submission.round === 2);
    return detail.attempts.find(attempt => attempt.submissionId === second?.id && attempt.nodeId === "inspect")?.output;
  }, { timeout: 30_000 }).toMatchObject({ localInspector: { status: "failed", findingCount: 1 } });
  await run.assertUnpublished();
  await dashboard.goto(daemon.baseURL + `/#/runs/${run.run.id}`);
  const card = dashboard.getByRole("article").filter({ hasText: "Reviewed the submitted worktree with read-only repository access." });
  await expect(card).toContainText("Replace the local placeholder");
  await card.getByRole("button", { name: "Load findings" }).click();
  await expect(card.locator(".wf-run-command-artifact pre")).toContainText("The submitted worktree still contains the placeholder.");
  await screenshot(card, "carried-finding-round5");

  git(checkout, "rm", "submitted.txt");
  git(checkout, "update-ref", "refs/remotes/origin/main", originalBase);
  await run.resubmit(3);
  await expect.poll(async () => (await run.detail()).attempts.find(a => a.nodeId === "pull-request")?.state,
    { timeout: 30_000 }).toBe("waiting");
  expect((await run.detail()).attempts.filter(a => a.nodeId === "inspect").at(-1)?.output)
    .toMatchObject({ localInspector: { status: "passed", findingCount: 0 } });
  expect(run.refs()).toBe(run.originalRefs);
});

test("a provider verdict without a repository query blocks without a repair or PR action", async ({ dashboard, daemon }) => {
  const run = await start(dashboard, daemon, { provider: "claude", marker: "E2E_LOCAL_INSPECTOR_NO_QUERY" });
  writeFileSync(join(daemon.home, "repository-review-ready"), "ready");
  await expect.poll(async () => (await run.detail()).run.currentPhase, { timeout: 30_000 }).toBe("command_action_required");
  await run.assertUnpublished();
  const detail = await run.detail();
  expect(detail.submissions).toHaveLength(1);
  expect(detail.attempts.find(a => a.nodeId === "inspect")).toMatchObject({
    state: "error", verdict: null, output: { localInspector: { status: "blocked" } },
  });
  await dashboard.goto(daemon.baseURL + `/#/runs/${run.run.id}`);
  await expect(dashboard.getByRole("main")).toContainText("did not complete a verified repository query");
  await expect(dashboard.getByText(/Reviewed the submitted worktree/)).toHaveCount(0);
});

test("an enabled Local Inspector blocks before review when the repository is denied Commands", async ({ dashboard, daemon }) => {
  const run = await start(dashboard, daemon, { allowCommands: false });
  await expect.poll(async () => (await run.detail()).run.currentPhase, { timeout: 30_000 }).toBe("command_action_required");
  await run.assertUnpublished();
  const detail = await run.detail();
  expect(detail.submissions).toHaveLength(1);
  expect(detail.submissions[0]?.evidence).toMatchObject({ localInspectorEnabled: true });
  expect(detail.llmCalls.filter(call => call.purpose === "inspector_review")).toHaveLength(0);
  expect(detail.attempts.find(a => a.nodeId === "inspect")).toMatchObject({
    state: "error", verdict: null, output: { localInspector: { status: "blocked" } },
  });

  await dashboard.goto(daemon.baseURL + `/#/runs/${run.run.id}`);
  const card = dashboard.getByRole("article").filter({ hasText: "Command · Local Inspector" });
  await expect(card).toContainText("This repository is not on the workflow allowlist");
  await expect(card.getByText(/Reviewed the submitted worktree/)).toHaveCount(0);
  await screenshot(card, "permission-denied-round1");
});

test("after a restart, Claude reopens the captured worktree and a spent allowance blocks the same checkout", async ({ dashboard, daemon }) => {
  test.setTimeout(120_000);
  const run = await start(dashboard, daemon, { provider: "claude", maxRuns: 1, exhaustion: "skip", marker: "E2E_LOCAL_INSPECTOR_RESTART" });
  const started = join(daemon.home, "repository-provider-started");
  await expect.poll(() => existsSync(started), { timeout: 25_000 }).toBe(true);
  const oldPid = readFileSync(started, "utf8");
  await daemon.crash();
  await daemon.restart();
  await expect.poll(() => readFileSync(started, "utf8"), { timeout: 25_000 }).not.toBe(oldPid);
  const newPid = readFileSync(started, "utf8");
  writeFileSync(join(daemon.home, `repository-review-ready-${newPid}`), "ready");
  await expect.poll(async () => (await run.detail()).run.status, { timeout: 30_000 }).toBe("waiting_for_session");
  expect((await run.detail()).llmCalls.filter(call => call.purpose === "inspector_review").map(call => call.state))
    .toEqual(["interrupted", "succeeded"]);
  await api(daemon, run.url + "/resubmit", { requestId: "same-checkout", resubmitUnchanged: true });
  await expect.poll(async () => (await run.detail()).run.currentPhase).toBe("command_action_required");
  await run.assertUnpublished();
  const blocked = await run.detail();
  const repair = blocked.submissions.find(submission => submission.round === 2);
  expect(repair).toBeDefined();
  expect(blocked.attempts).toContainEqual(expect.objectContaining({
    submissionId: repair!.id,
    nodeId: "inspect",
    state: "error",
    error: expect.stringContaining("blocking findings remain unresolved"),
    output: expect.objectContaining({ localInspector: expect.objectContaining({ status: "blocked", findingCount: 1 }) }),
  }));
  expect(blocked.llmCalls.filter(call => call.purpose === "inspector_review")).toHaveLength(2);
});

test("unresolved findings stop at the workflow repair limit with no push", async ({ dashboard, daemon }) => {
  test.setTimeout(90_000);
  const run = await start(dashboard, daemon, { maxRepairRounds: 1 });
  writeFileSync(join(daemon.home, "repository-review-ready"), "ready");
  await expect.poll(async () => (await run.detail()).run.status, { timeout: 30_000 }).toBe("waiting_for_session");
  writeFileSync(run.file, "submitted placeholder with cosmetic change\n");
  await run.resubmit(2);
  await expect.poll(async () => {
    const detail = await run.detail();
    return [detail.submissions.length, detail.run.status];
  }, { timeout: 30_000 }).toEqual([2, "waiting_for_session"]);
  const response = await fetch(daemon.baseURL + run.url + "/resubmit", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ requestId: "over-limit", resubmitUnchanged: true }),
  });
  expect(response.status).toBe(409);
  await expect.poll(async () => (await run.detail()).run.currentPhase).toBe("round_limit");
  await run.assertUnpublished();
});

test.describe("credential repair", () => {
  test.use({ daemonEnv: { OPENAI_API_KEY: "" } });
  test("a missing Codex login blocks before launching repository review", async ({ dashboard, daemon }) => {
    const run = await start(dashboard, daemon);
    await expect.poll(async () => (await run.detail()).run.status).toBe("blocked");
    await dashboard.goto(daemon.baseURL + `/#/runs/${run.run.id}`);
    const card = dashboard.getByRole("article").filter({ hasText: "Command · Local Inspector" });
    await expect(card).toContainText("Sign in to Codex or configure OPENAI_API_KEY");
    expect((await run.detail()).llmCalls.find(call => call.purpose === "inspector_review")?.errorCode)
      .toBe("provider_authentication_required");
    const { recovery } = (await run.detail()).summary;
    expect(recovery.operations).toContain("retry");
    expect(recovery.primary).toBeNull();
    expect(recovery.triage).toBeNull();
    await screenshot(card, "credential-repair");
    expect(existsSync(join(daemon.home, "repository-provider-invoked"))).toBe(false);
  });

  test("a Codex login rotated during the review is read again, and the review completes with a timeline note", async ({ dashboard, daemon }) => {
    test.setTimeout(90_000);
    const login = join(daemon.home, ".codex", "auth.json");
    mkdirSync(dirname(login), { recursive: true });
    writeFileSync(login, JSON.stringify({ tokens: { access_token: "fixture-stale-login", id_token: "fixture-id", account_id: "fixture-account" } }));
    writeFileSync(join(daemon.home, "repository-review-ready"), "ready");
    const run = await start(dashboard, daemon, { marker: "E2E_INSPECTOR_ROTATED_LOGIN" });
    await expect.poll(async () => (await run.detail()).run.status, { timeout: 30_000 }).toBe("waiting_for_session");
    const detail = await run.detail();
    expect(detail.llmCalls.filter(c => c.purpose === "inspector_review").map(c => [c.attempt, c.state, c.errorCode]).sort())
      .toEqual([[1, "failed", "provider_authentication_required"], [2, "succeeded", null]]);
    expect(JSON.parse(readFileSync(login, "utf8")).tokens.access_token).toBe("fixture-fresh-login");
    expect(JSON.stringify(detail)).not.toContain("fixture-stale-login");
    expect(JSON.stringify(detail)).not.toContain("fixture-fresh-login");

    await dashboard.goto(daemon.baseURL + "/#/runs/" + run.run.id);
    const card = dashboard.getByRole("article").filter({ hasText: "Command · Local Inspector" });
    await expect(card).toContainText("Replace the local placeholder");
    await expect(card).not.toContainText("Sign in to Codex");
    const timeline = dashboard.locator("section").filter({ has: dashboard.getByRole("heading", { name: "Timeline", exact: true }) });
    const note = timeline.getByRole("listitem").filter({ hasText: "Local inspector login refreshed" });
    await expect(note).toContainText("reason the provider rejected the login this review copied, so the review read the login again and completed");
    // The review summary reads at the card's prose size, not the page's larger default.
    await expect(card.getByText(/^Blocking severity:/)).toHaveCSS("font-size", "12px");
    await screenshot(note, "login-refreshed-note");
  });
});

for (const provider of ["claude", "codex"] as const) {
  test(`${provider} login rejected after launch blocks for repair, then a transient retry restores primary retry`, async ({ dashboard, daemon }) => {
    const run = await start(dashboard, daemon, { provider, marker: "E2E_INSPECTOR_REJECT_LOGIN" });
    await expect.poll(async () => (await run.detail()).run.currentPhase).toBe("command_action_required");
    const blocked = await run.detail();
    const call = blocked.llmCalls.find(c => c.purpose === "inspector_review")!;
    expect(call).toMatchObject({ runner: provider, state: "failed", errorCode: "provider_authentication_required" });
    const workload = withDaemonDb(daemon, db => db.prepare(
      "SELECT error_code FROM workflow_repository_workloads WHERE id=?",
    ).get(call.id));
    expect(workload?.error_code).toBe("provider_authentication_required");
    const card = dashboard.getByRole("article").filter({ hasText: "Command · Local Inspector" });
    await dashboard.goto(daemon.baseURL + "/#/runs/" + run.run.id);
    await expect(card).toContainText(provider === "claude" ? "Not logged in" : "401 Unauthorized");
    // The automatic retry read the daemon's key again, found the refused one, and did not relaunch.
    await expect(card).toContainText(provider === "claude"
      ? "Claude rejected the ANTHROPIC_API_KEY configured for the daemon"
      : "Codex rejected the OPENAI_API_KEY configured for the daemon");
    expect(blocked.llmCalls.filter(c => c.purpose === "inspector_review").map(c => [c.attempt, c.errorCode]).sort())
      .toEqual([[1, "provider_authentication_required"], [2, "provider_authentication_required"]]);
    expect(readFileSync(join(daemon.home, "repository-provider-invoked"), "utf8")).toBe(provider);
    expect(blocked.summary.recovery.operations).toContain("retry");
    expect(blocked.summary.recovery.primary).toBeNull();
    expect(blocked.summary.recovery.triage).toBeNull();
    await screenshot(card, provider + "-post-launch-auth");

    writeFileSync(join(daemon.home, "repository-login-repaired"), "ready");
    await api(daemon, run.url + "/retry", { requestId: "fixture-retry-after-sign-in" });
    await expect.poll(async () => (await run.detail()).summary.recovery.primary).toBe("retry");
    const retried = await run.detail();
    expect(retried.summary.recovery.triage).toBe("retry");
    expect(retried.attempts.find(a => a.nodeId === "inspect" && a.attempt === 2)?.error)
      .toContain("Service temporarily unavailable");
    expect(retried.llmCalls.filter(c => c.purpose === "inspector_review").map(c => c.errorCode))
      .toEqual(expect.arrayContaining(["provider_authentication_required", "inspector_review_unavailable"]));
  });
}

const recoveryFlag = (daemon: DaemonHandle, enabled: boolean) =>
  api(daemon, "/api/feature-flags", { kind: "flag", id: "local-inspector-recovery", enabled }, "PUT");

test("Local Inspector owns a rejected closure after one reviewer retry", async ({ dashboard, daemon }) => {
  test.setTimeout(120_000);
  await recoveryFlag(daemon, true);
  const run = await start(dashboard, daemon, { marker: "E2E_RECOVERY_RESOLUTION", maxRuns: 2 });
  writeFileSync(join(daemon.home, "repository-review-ready"), "ready");
  await expect.poll(async () => (await run.detail()).run.status, { timeout: 30_000 }).toBe("waiting_for_session");
  writeFileSync(run.file, "callerAlias();\n");
  await dashboard.goto(daemon.baseURL + "/#/runs/" + run.run.id);
  await dashboard.locator("header.wf-run-head").getByRole("button", { name: "Preview fresh evidence" }).click();
  const confirm = dashboard.getByRole("dialog", { name: "Preview fresh evidence" });
  await expectContentClearsBorder(confirm);
  await confirm.getByRole("button", { name: "Preview fresh evidence" }).click();
  const progress = dashboard.getByRole("region", { name: "Local Inspector progress" });
  await expect(progress).toContainText("Local Inspector must verify", { timeout: 60_000 });
  await expect(progress).toContainText("The implementing session cannot supply");
  await expect(progress).not.toContainText("submit a fresh snapshot");
  expect((await run.detail()).inspectorProgress).toMatchObject({ calls: 2, retries: 1, complete: false });
  await run.assertUnpublished();
  await screenshot(progress, "rejected-closure");
});

test("a rejected Inspector insert shows a blocked run and a fresh review can reach Inspector", async ({ dashboard, daemon }) => {
  test.setTimeout(120_000);
  await recoveryFlag(daemon, true);
  withDaemonDb(daemon, db => db.exec(`CREATE TRIGGER reject_inspector AFTER INSERT ON workflow_node_attempts
    WHEN NEW.node_id = 'inspect'
    BEGIN UPDATE workflow_node_attempts SET operator_directive_json = '{}' WHERE id = NEW.id; END`));
  const run = await start(dashboard, daemon, { marker: "E2E_RECOVERY", upstreamCheck: true });
  await dashboard.goto(daemon.baseURL + "/#/runs/" + run.run.id);
  // Capture and the upstream check both run first, which outlasts the default 20 s on a busy CI shard.
  await expect.poll(async () => (await run.detail()).run.currentPhase, { timeout: 45_000 }).toBe("infrastructure_error");
  const blocked = await run.detail();
  expect(blocked.run.status).toBe("blocked");
  expect(blocked.attempts.some(a => a.nodeId === "inspect")).toBe(false);
  await expect(dashboard.getByText("review execution failed", { exact: true }).first()).toBeVisible();
  await expect(dashboard.locator("header.wf-run-head")).toContainText("Mission Control could not advance this review");
  await expect(dashboard.locator("header.wf-run-head")).toContainText("only a Persona attempt may carry an operator directive");
  const resubmit = dashboard.locator("header.wf-run-head").getByRole("button", { name: "Preview fresh evidence" });
  await expect(resubmit).toBeVisible();
  await screenshot(dashboard.locator("header.wf-run-head"), "blocked-insert");
  withDaemonDb(daemon, db => db.exec("DROP TRIGGER reject_inspector"));
  await resubmit.click();
  const confirm = dashboard.getByRole("dialog", { name: "Preview fresh evidence" });
  await expectContentClearsBorder(confirm);
  await confirm.getByRole("button", { name: "Preview fresh evidence" }).click();
  const progress = dashboard.getByRole("region", { name: "Local Inspector progress" });
  await expect(progress).toContainText("Reviewing", { timeout: 30_000 });
  writeFileSync(join(daemon.home, "repository-review-ready"), "ready");
  await expect(progress).toContainText("Review complete", { timeout: 60_000 });
  const fresh = await run.detail();
  const check = fresh.attempts.find(a => a.nodeId === "inspect")!;
  expect(fresh.submissions.find(s => s.id === check.submissionId)?.round).toBe(2);
  expect(check.checkEvidence).toMatchObject([{ slot: "test", status: "passed", outputTail: expect.stringContaining("upstream-passed") }]);
  await screenshot(progress, "resubmitted-inspector");
});

for (const gap of [false, true]) test("automatic evidence recovery " + (gap ? "returns a material gap to the session" : "finishes unattended"), async ({ dashboard, daemon }) => {
  test.setTimeout(120_000);
  await recoveryFlag(daemon, true);
  const run = await start(dashboard, daemon, { marker: gap ? "E2E_RECOVERY_GAP" : "E2E_RECOVERY", maxRuns: 1 });
  await dashboard.goto(daemon.baseURL + "/#/runs/" + run.run.id);
  const progress = dashboard.getByRole("region", { name: "Local Inspector progress" });
  await expect(progress).toContainText("0 of 1 unit reviewed", { timeout: 30_000 });
  await dashboard.reload();
  await expect(progress).toContainText("Reviewing");
  writeFileSync(join(daemon.home, "repository-review-ready"), "ready");
  await expect(progress).toContainText(gap ? "Merge on hold" : "Review complete", { timeout: 60_000 });
  const detail = await run.detail();
  expect(detail.inspectorProgress).toMatchObject({ calls: 1, retries: 0, complete: !gap, gaps: gap ? 1 : 0 });
  expect(detail.events.filter(e => e.kind === "command_action_required")).toHaveLength(0);
  const inspections = detail.attempts.filter(a => a.nodeId === "inspect");
  expect(inspections).toHaveLength(1);
  expect(detail.submissions).toHaveLength(1);
  expect(detail.llmCalls.filter(c => c.purpose === "inspector_review")).toHaveLength(1);
  if (gap) {
    await run.assertUnpublished();
    await expect(progress).toContainText("1 open gap");
    await expect(progress).toContainText("needs more evidence from the implementing session");
    expect(detail.run.status).toBe("waiting_for_session");
    expect(inspections[0]?.output).toMatchObject({ status: "failed", localInspector: { status: "blocked" },
      output: expect.stringContaining("Show the compatibility test for dynamic callers") });
  } else {
    expect(inspections[0]?.output).toMatchObject({ status: "passed", localInspector: { status: "passed" } });
    await expect.poll(async () => (await run.detail()).attempts.some(a => a.nodeId === "pull-request")).toBe(true);
  }
  await dashboard.setViewportSize({ width: 640, height: 800 });
  await expect(progress).toBeVisible();
  expect(await progress.evaluate(el => el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().right <= innerWidth)).toBe(true);
  await screenshot(progress, gap ? "hold" : "complete");
});

test.describe("Claude Code login recovery", () => {
  test.use({ daemonEnv: async ({ daemonEnv }, provide) => {
    const { bundleDaemon } = await import("../fixtures/feature-flags-build.ts");
    const bundle = join(process.cwd(), "dist/server", `e2e-login-${process.pid}.mjs`);
    try {
      // Replace only the OS boundary in this fixture's daemon. No real CLI or Keychain access.
      await bundleDaemon(bundle, { name: "isolated-login", setup(plugin) {
        plugin.onLoad({ filter: /persona-workload[/]claude-refresh[.]ts$/ }, () => ({
          contents: `
            import { existsSync } from "node:fs";
            import { join } from "node:path";
            export const standardClaudeHome = () => true;
            export const refreshClaudeLogin = async () => {};
            export async function readClaudeLogin() {
              const ready = existsSync(join(process.env.MISSION_HOME, "repository-review-ready"));
              return JSON.stringify({ claudeAiOauth: { accessToken: String(Number(ready)), expiresAt: ready ? Date.now() + 3600000 : 1 } });
            }`,
        }));
      } });
      await provide({ ...daemonEnv, MC_E2E_FEATURE_FLAGS_BUNDLE: bundle, ANTHROPIC_API_KEY: "", CLAUDE_CODE_OAUTH_TOKEN: "" });
    } finally {
      rmSync(bundle, { force: true });
    }
  } });

  test("Runs explains the Claude login wait and resumes without a resubmission", async ({ dashboard, daemon }) => {
    test.setTimeout(120_000);
    await recoveryFlag(daemon, true);
    const run = await start(dashboard, daemon, { provider: "claude", maxRuns: 1 });
    await dashboard.goto(daemon.baseURL + "/#/runs/" + run.run.id);
    const progress = dashboard.getByRole("region", { name: "Local Inspector progress" });
    await expect(progress).toContainText("waiting for Claude Code to renew its login", { timeout: 40_000 });
    await expect(progress).toContainText("Checking every minute for up to 25 minutes");
    await expect(progress).toContainText("Merge remains on hold");
    await run.assertUnpublished();
    const waiting = (await run.detail()).attempts.find(a => a.nodeId === "inspect")!;
    await screenshot(progress, "claude-login-wait");
    writeFileSync(join(daemon.home, "repository-review-ready"), "ready");
    // Bring only the next probe forward. The daemon sweep still owns all transitions.
    withDaemonDb(daemon, db => db.prepare("UPDATE workflow_node_attempts SET retry_at=? WHERE id=?")
      .run(Date.now(), waiting.id));
    await expect(progress).toContainText("Review complete", { timeout: 60_000 });
    await expect(progress).not.toContainText("waiting for Claude Code");
    const detail = await run.detail();
    expect(detail.submissions).toHaveLength(1);
    expect(detail.attempts.filter(a => a.nodeId === "inspect")).toMatchObject([{ id: waiting.id, state: "completed" }]);
    await screenshot(progress, "claude-login-resumed");
  });
});

test("automatic Local Inspector restarts once then holds the same unit for Resubmit", async ({ dashboard, daemon }) => {
  test.setTimeout(120_000);
  await recoveryFlag(daemon, true);
  const run = await start(dashboard, daemon, { marker: "E2E_LOCAL_INSPECTOR_RESTART", maxRuns: 2 });
  const started = join(daemon.home, "repository-provider-started");
  await expect.poll(() => existsSync(started), { timeout: 30_000 }).toBe(true);
  const original = readFileSync(started, "utf8");
  await daemon.crash();
  await daemon.restart();
  await expect.poll(() => readFileSync(started, "utf8"), { timeout: 30_000 }).not.toBe(original);
  await dashboard.goto(daemon.baseURL + "/#/runs/" + run.run.id);
  const progress = dashboard.getByRole("region", { name: "Local Inspector progress" });
  await expect(progress).toContainText("2 calls · 1 retry");
  await run.assertUnpublished();
  await daemon.crash();
  await daemon.restart();
  await dashboard.reload();
  await expect(progress).toContainText("already retried this interrupted unit once on this snapshot", { timeout: 30_000 });
  await expect(progress).toContainText("Merge remains on hold");
  await expect(progress).toContainText("Use Resubmit to continue");
  await screenshot(progress, "restart-limit");
  const detail = await run.detail();
  expect(detail.run.currentPhase).toBe("command_action_required");
  expect(detail.attempts.filter(a => a.nodeId === "inspect")).toHaveLength(1);
  expect(detail.llmCalls.filter(c => c.purpose === "inspector_review")).toHaveLength(2);
  await run.assertUnpublished();
});

test("automatic recovery shows the persisted next attempt in Runs until the same attempt resumes", async ({ dashboard, daemon }) => {
  test.setTimeout(90_000);
  await recoveryFlag(daemon, true);
  const run = await start(dashboard, daemon, { marker: "E2E_INSPECTOR_BACKOFF", maxRuns: 1 });
  await dashboard.goto(daemon.baseURL + "/#/runs/" + run.run.id);
  const progress = dashboard.getByRole("region", { name: "Local Inspector progress" });
  await expect(progress).toContainText("Waiting to retry", { timeout: 30_000 });
  const waiting = await run.detail();
  const attempt = waiting.attempts.find(a => a.nodeId === "inspect")!;
  expect(attempt.state).toBe("retry_wait");
  const wake = attempt.retryAt!;
  expect(wake).toBeGreaterThan(Date.now());
  expect(waiting.inspectorProgress).toMatchObject({ retryAt: wake, calls: 1 });
  const next = "Next attempt " + await dashboard.evaluate(time => new Date(time).toLocaleString(), wake);
  await expect(progress).toContainText(next);
  await dashboard.reload();
  await expect(progress).toContainText(next);
  await expect(progress).toContainText("1 call · 1 retry");
  await screenshot(progress, "backoff");
  expect((await run.detail()).inspectorProgress).toMatchObject({ retryAt: wake, calls: 1 });

  // The replacement waits at the fixture barrier while the dashboard updates.
  await expect(progress).toContainText("Reviewing", { timeout: Math.max(0, wake - Date.now()) + 30_000 });
  await expect(progress).toContainText("2 calls · 1 retry");
  await expect(progress).not.toContainText(/Waiting to retry|Next attempt/);
  const running = await run.detail();
  expect(running.attempts.filter(a => a.nodeId === "inspect")).toMatchObject([{ id: attempt.id, state: "running" }]);
  expect(running.inspectorProgress).toMatchObject({ retryAt: null, calls: 2 });
  expect(running.llmCalls?.find(c => c.nodeAttemptId === attempt.id && c.attempt === 2)?.startedAt).toBeGreaterThanOrEqual(wake);
  await screenshot(progress, "backoff-resumed");
  writeFileSync(join(daemon.home, "repository-review-ready"), "ready");
  await expect(progress).toContainText("Review complete", { timeout: 30_000 });
  expect((await run.detail()).inspectorProgress).toMatchObject({ retryAt: null, calls: 2, complete: true });
});

test("turning off automatic review holds partial work until the grant is restored", async ({ dashboard, daemon }) => {
  test.setTimeout(120_000);
  await recoveryFlag(daemon, true);
  const run = await start(dashboard, daemon, { maxRuns: 1 });
  await expect.poll(async () => (await run.detail()).inspectorProgress?.calls, { timeout: 30_000 }).toBe(1);
  await recoveryFlag(daemon, false);
  await expect.poll(async () => (await run.detail()).run.status, { timeout: 30_000 }).toBe("blocked");
  await run.assertUnpublished();
  const denied = await fetch(daemon.baseURL + run.url + "/retry", { method: "POST",
    headers: { "content-type": "application/json" }, body: JSON.stringify({ requestId: "still-disabled" }) });
  expect(denied.ok).toBe(false);
  await recoveryFlag(daemon, true);
  writeFileSync(join(daemon.home, "repository-review-ready"), "ready");
  await api(daemon, run.url + "/retry", { requestId: "restored-grant" });
  await expect.poll(async () => (await run.detail()).inspectorProgress?.complete, { timeout: 30_000 }).toBe(true);
  expect((await run.detail()).attempts.filter(a => a.nodeId === "inspect")).toHaveLength(1);
});
