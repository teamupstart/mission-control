import { mkdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import type { Locator, Page } from "@playwright/test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { PlanDecision, Session } from "../../src/shared/types.ts";

import { expect, test } from "../fixtures/test.ts";
import { expectContentClearsBorder } from "../fixtures/modal-inset.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";

const EVIDENCE = artifactsDir("plan-contract");

/**
 * What a dispatched `plan` task is actually told, and what happens when it cannot be told it.
 *
 * `plan-kind.spec.ts` covers the kind being OFFERED. This file covers what choosing it does,
 * which is the half no other layer can reach: the daemon composes a contract onto the intent,
 * hands it to a launched agent, and that agent's own conversation is the only place the
 * delivered text can be read back. The unit layer can assert the string the composer returns
 * and the HTTP layer can assert a 409 body, but neither can say the prompt made it out of the
 * daemon and into a session, or that the refusal reaches the form a person is standing in.
 *
 * Two things this proves that are invisible on a green suite otherwise:
 *
 * - The contract POINTS AT the `html-plans` skill instead of restating it, so the skill's
 *   invocation has to arrive rendered for THIS harness. A hardcoded `/html-plans` is exactly
 *   right on Claude and reaches nothing on Codex or Pi.
 * - Pointing at a skill makes it a launch requirement, so a dispatch that cannot invoke it is
 *   refused - and a refusal an operator cannot act on reads as a bug rather than as a setting.
 *
 * Every agent binary is the fake (`e2e/fixtures/fake-agents.ts`), which echoes the prompt it
 * received. No model tokens are spent, and the echo is what carries the delivered contract
 * back into the DOM.
 */

/**
 * One sentence, dispatched under two Kinds.
 *
 * Deliberately the SAME words in both tests, because the negative control at the bottom of
 * this file is only worth anything if the Kind is the one thing that differs.
 */
const TASK = "Plan how the archives library should be read from the dashboard";

/** By accessible name. Each select is wrapped in a `Tooltip`, which `getByLabel` walks past. */
const kindSelect = (dialog: Locator): Locator =>
  dialog.getByRole("combobox", { name: "Kind", exact: true });

/** A frame of the state the assertion beside it just proved, behind `MC_E2E_EVIDENCE`. */
async function shoot(page: Page, name: string, target?: Locator): Promise<void> {
  if (!process.env.MC_E2E_EVIDENCE) return;
  mkdirSync(EVIDENCE, { recursive: true });
  await page.mouse.move(0, 0);
  await (target ?? page).screenshot({ path: `${EVIDENCE}${name}.png`, animations: "disabled" });
  console.log(`CAPTURED e2e/.artifacts/plan-contract/${name}.png`);
}

/**
 * Switch the two planning skills on BEFORE anything is dispatched.
 *
 * Set the precondition explicitly so this contract does not depend on the shipped default.
 */
async function enablePlanningSkills(daemon: DaemonHandle): Promise<void> {
  const res = await fetch(`${daemon.baseURL}/api/skills/config`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ enabled: true, skills: { "html-plans": true, "phased-plan": true } }),
  });
  expect(res.ok, "the skills panel should accept being switched on").toBeTruthy();
  const view = (await res.json()) as { skills: Array<{ id: string; enabled: boolean }> };
  for (const id of ["html-plans", "phased-plan"]) {
    // A build that stopped shipping one of these would otherwise fail later and obscurely,
    // as a refusal on a form this spec expected to submit cleanly.
    expect(
      view.skills.find((skill) => skill.id === id)?.enabled,
      `the ${id} skill has to be installable for this spec to mean anything`,
    ).toBe(true);
  }
}

/** Open Dispatch, fill everything except Kind, and hand back the dialog. */
async function openDispatch(page: Page, daemon: DaemonHandle, task: string): Promise<Locator> {
  await page.getByRole("button", { name: "Dispatch" }).click();
  const dialog = page.getByRole("dialog", { name: "Dispatch an agent" });
  await expect(dialog).toBeVisible();
  await dialog.getByPlaceholder("search repos or type a path…").fill(daemon.repo);
  // The repo combobox portals its listbox directly over the Task field below it.
  await page.keyboard.press("Escape");
  await dialog.getByPlaceholder("What should this agent do?").fill(task);
  // Pinned rather than left on the dispatch default: this repo is not allowlisted for Live
  // delivery, so the default would refuse the dispatch for a reason this spec is not about.
  await dialog.locator("select").filter({ hasText: "finish without a Workflow" }).selectOption("__none");
  return dialog;
}

async function submit(dialog: Locator): Promise<void> {
  const go = dialog.getByRole("button", { name: "Dispatch now" });
  await expect(go).toBeEnabled();
  await go.click();
}

for (const storage of ["repository", "local"] as const) {
  test(`a dispatched ${storage} plan always offers phasing and scheduling through the planning skill`, async ({
    dashboard,
    daemon,
  }) => {
    await enablePlanningSkills(daemon);
    const policy = await fetch(`${daemon.baseURL}/api/skills/config`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ planStorage: storage }),
    });
    expect(policy.ok).toBe(true);

    const dialog = await openDispatch(dashboard, daemon, TASK);
    await kindSelect(dialog).selectOption("plan");
    // Plan selects its review; opt out here to isolate the planning-skill contract.
    await dialog.getByRole("combobox", { name: "After work", exact: true }).selectOption("__none");
    await submit(dialog);
    await expect(dialog).toBeHidden();

    await dashboard.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row").first().click();
    const card = dashboard.locator(".console-detail");
    await expect(card).toBeVisible();
    // Expanded rather than read from the card face: a card shows an ACTIVITY line while a turn
    // runs and drops it when the turn ends, so an assertion there races the turn boundary. The
    // conversation is read from the real transcript by the real SSE stream, and the fake echoes
    // the prompt it was handed - so the delivered contract arrives back here verbatim.

    // The operator's own words, unmodified. Nothing about the contract rewrites the request.
    await expect(card).toContainText(TASK, { timeout: 30_000 });
    // And the contract behind them. `toContainText` reads the card's whole text rather than one
    // element, so a marker split across rendered nodes still counts.
    await expect(card).toContainText("Mission Control plan");
    // THE assertion this file exists for: the invocation is rendered through the harness
    // registry, not hardcoded. Claude spells it `/html-plans`; Codex and Pi spell it differently
    // and a literal would be inert on both.
    await expect(card).toContainText("/html-plans");
    await expect(card).toContainText("/phased-plan");
    // The review is asked with the tool, not in prose - and the launch pre-approved that tool,
    // which is the drift that turns into an agent sitting on a permission prompt.
    await expect(card).toContainText("request_plan_decisions");
    await expect(card).toContainText("Always offer the phased implementation follow-up");
    await expect(card).toContainText("even when there are no other open choices");
    await expect(card).toContainText("once per root plan, on its first review");
    await expect(card).toContainText("Later repair and re-approval reviews retain the submitted choice without repeating the offer");
    await expect(card).toContainText("Only invoke phased-plan after the human selects it");
    // Where the artifacts belong, so the plan lands somewhere the phase tasks can point at.
    // The directory rather than the whole shape: `<name>` is the skill's own placeholder and
    // this assertion should not turn into a claim about how a renderer treats angle brackets.
    if (storage === "repository") await expect(card).toContainText("docs/plans/");
    // And a plan is not handed a scout's contract.
    await expect(card).not.toContainText("submit_scout_artifacts");
    await expect(card).not.toContainText("Plan validation evidence");

    await card.getByText(/Always offer the phased implementation follow-up/).first().scrollIntoViewIfNeeded();
    await shoot(dashboard, `${storage}-plan-contract-delivered`, card);
  });

  for (const selectedId of ["phased-plan", "stop"] as const) {
    test(`a ${storage} plan with no other open choices presents and returns ${selectedId}`, async ({ dashboard, daemon }) => {
      await enablePlanningSkills(daemon);
      const policy = await fetch(`${daemon.baseURL}/api/skills/config`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ planStorage: storage }),
      });
      expect(policy.ok).toBe(true);
      const dialog = await openDispatch(dashboard, daemon, TASK);
      await kindSelect(dialog).selectOption("plan");
      await dialog.getByRole("combobox", { name: "After work", exact: true }).selectOption("__none");
      await expectContentClearsBorder(dialog);
      await submit(dialog);
      await expect(dialog).toBeHidden();

      let session!: Session;
      await expect.poll(async () => {
        const snapshot = await (await fetch(`${daemon.baseURL}/api/sessions`)).json() as Session[];
        const matching = snapshot.find((candidate) => candidate.task?.kind === "plan" && candidate.goal?.text === TASK);
        if (!matching) return false;
        session = matching;
        return Boolean(session?.agentSessionId && session.state === "idle");
      }).toBe(true);
      await dashboard.getByRole("navigation", { name: "Sessions" }).getByRole("button").filter({
        has: dashboard.getByText(session.name, { exact: true }),
      }).click();

      // Use the shipped skill's actual decision, with no extra questions. The real built MCP
      // server files the form and returns its receipt at once; the browser supplies the answer,
      // which reaches the agent as a message. No model runs.
      const skill = readFileSync(new URL("../../skills/html-plans/SKILL.md", import.meta.url), "utf8");
      const example = skill.match(/```json\n(\{\s*"id":\s*"implementation-follow-up"[\s\S]*?)\n```/);
      expect(example, "html-plans must publish the standalone implementation-follow-up decision as JSON").not.toBeNull();
      const followUp = JSON.parse(example![1]!) as PlanDecision;
      expect(followUp.id).toBe("implementation-follow-up");
      const client = new Client({ name: "plan-follow-up-browser", version: "1" });
      try {
        await client.connect(new StdioClientTransport({
          command: process.execPath,
          args: [fileURLToPath(new URL("../../dist/mcp/server.mjs", import.meta.url))],
          cwd: session.cwd ?? undefined,
          env: {
            MISSION_HOME: daemon.home,
            MISSION_PORT: new URL(daemon.baseURL).port,
            MISSION_SESSION_ID: session.id,
            MISSION_API_TOKEN: readFileSync(`${daemon.home}/token`, "utf8").trim(),
          },
          stderr: "pipe",
        }));
        // Each storage/answer pair gets its own fresh session and one root-plan follow-up.
        // A filed plan form: the call returns the receipt at once, and the form is still a gate.
        const filed = await client.callTool({ name: "request_plan_decisions", arguments: {
          title: "Archives library plan",
          plan: "# Archives library plan\n\nKeep the existing archive reader and add its entry to the dashboard. The plan has no unresolved design choices. Review the implementation follow-up below.",
          decisions: [followUp],
        } });
        expect(filed.isError).not.toBe(true);
        const receipt = JSON.stringify(filed.content);
        expect(receipt).toContain("Filed, not answered: your plan");
        expect(receipt).toContain("This is still a gate.");
        const reviewId = receipt.match(/\(review ([^)]+)\)/)?.[1];
        expect(reviewId, "the receipt names the filed review").toBeTruthy();
        const detail = dashboard.locator(".console-detail");
        await detail.getByRole("button", { name: "to review" }).click();
        const form = dashboard.locator(".review-modal");
        await expect(form).toContainText(followUp.question);
        // The two follow-up options, plus the "Chat about it" row every question carries.
        await expect(form.getByRole("radio")).toHaveCount(3);
        await expect(form.getByRole("radio", { name: "Chat about it" })).not.toBeChecked();
        const phase = form.getByRole("radio", { name: /Create phased implementation plan/ });
        const stop = form.getByRole("radio", { name: /Stop after this plan/ });
        await expect(phase).not.toBeChecked();
        await expect(stop).not.toBeChecked();
        await expect(form.getByRole("button", { name: "Submit" })).toBeDisabled();
        await expectContentClearsBorder(form);
        await (selectedId === "phased-plan" ? phase : stop).check();
        await shoot(dashboard, `${storage}-phasing-choice-${selectedId}`, form);
        await form.getByRole("button", { name: "Submit" }).click();
        await expect(form).toBeHidden();
        // The answer reaches the agent as one message, and the fake replies with the prompt it
        // received, so its reply is the delivered answer: the chosen option and not the other.
        const reply = detail.locator(".turn-assistant", { hasText: `answer to your filed plan ${reviewId}` });
        await expect(reply).toHaveCount(1, { timeout: 30_000 });
        const delivered = await reply.innerText();
        const chosen = followUp.options.find((option) => option.id === selectedId)!;
        const declined = followUp.options.find((option) => option.id !== selectedId)!;
        expect(delivered).toContain(chosen.label);
        expect(delivered).not.toContain(declined.label);
      } finally {
        await client.close();
      }
    });
  }
}

test("a plan dispatched with its default review receives the frozen plan evidence contract", async ({
  dashboard,
  daemon,
}) => {
  await enablePlanningSkills(daemon);
  const config = await fetch(`${daemon.baseURL}/api/workflows/config`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ liveEnabled: true, repoAllowlist: [daemon.repo] }),
  });
  expect(config.ok).toBe(true);

  const dialog = await openDispatch(dashboard, daemon, TASK);
  await kindSelect(dialog).selectOption("plan");
  const afterWork = dialog.getByRole("combobox", { name: "After work", exact: true });
  await expect(afterWork).toHaveValue("__default");
  await expect(afterWork.locator("option:checked")).toContainText("Plan Validation");
  await submit(dialog);
  await expect(dialog).toBeHidden();

  await dashboard.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row").first().click();
  const card = dashboard.locator(".console-detail");
  await expect(card).toContainText("Plan validation evidence", { timeout: 30_000 });
  await expect(card).toContainText("complete current text of the root plan, all in-scope phase files");
  await expect(card).toContainText("Include unchanged files");
  await expect(card).toContainText("submit_workflow_evidence");
});

test("a plan dispatch with the planning skills off is refused on the form, naming the toggle", async ({
  dashboard,
  daemon,
}) => {
  const disabled = await fetch(`${daemon.baseURL}/api/skills/config`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ enabled: false }),
  });
  expect(disabled.ok).toBe(true);
  const dialog = await openDispatch(dashboard, daemon, TASK);
  await kindSelect(dialog).selectOption("plan");
  // Plan selects its review; opt out here to isolate the planning-skill contract.
  await dialog.getByRole("combobox", { name: "After work", exact: true }).selectOption("__none");
  await submit(dialog);

  // The daemon's own sentence, where every other refusal from this form lands.
  const refusal = dialog.locator(".dispatch-error");
  await expect(refusal).toContainText("Enable Skills and the html-plans skill");
  // Naming the toggle is not enough on its own - a refusal an operator cannot act on reads
  // as a bug - so it also says where the toggle lives and why a dispatch failed over it.
  await expect(refusal).toContainText("Settings → Skills");
  await expect(refusal).toContainText("invokes the planning skills");

  await shoot(dashboard, "plan-dispatch-refused", dialog);

  // Refused UP FRONT: the form is still open with the same words in it, and no task, worktree
  // or agent was created for work that could not have been done.
  await expect(dialog).toBeVisible();
  await expect(dialog.getByPlaceholder("What should this agent do?")).toHaveValue(TASK);
  await expect(dashboard.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row")).toHaveCount(0);

  // The negative control, and the reason it is in the same test: same form, same repository,
  // same words, one field different. A gate written as a dispatch-wide check rather than a
  // per-kind one would refuse this too, and every ship dispatch on a machine with skills
  // switched off would stop working.
  await kindSelect(dialog).selectOption("ship");
  await submit(dialog);
  await expect(dialog).toBeHidden();

  await dashboard.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row").first().click();
  const shipCard = dashboard.locator(".console-detail");
  await expect(shipCard).toBeVisible({ timeout: 30_000 });
  await expect(shipCard).toContainText(TASK, { timeout: 30_000 });
  // And its intent is the operator's words and nothing else. The kind decides whether a
  // contract is composed at all, so a ship task on the same sentence carries none of it.
  await expect(shipCard).not.toContainText("Mission Control plan");
  await expect(shipCard).not.toContainText("/html-plans");
});

test("Pi required tools are refused before dispatch with the integration reason", async ({
  dashboard,
  daemon,
}, testInfo) => {
  await enablePlanningSkills(daemon);
  const dialog = await openDispatch(dashboard, daemon, "Inspect the Pi integration");
  await dialog.getByLabel("Agent").selectOption("pi");
  for (const kind of ["plan", "scout"]) {
    await kindSelect(dialog).selectOption(kind);
    await submit(dialog);
    const refusal = dialog.locator(".dispatch-error");
    await expect(refusal).toContainText("The Mission Control integration for Pi is not installed on this machine");
    await expect(refusal).not.toContainText("bundle");
    await expect(refusal).not.toContainText("npm run build");
    await expect(dialog).toBeVisible();
    const tasks = await fetch(`${daemon.baseURL}/api/tasks`);
    expect(await tasks.json()).toEqual([]);
  }
  await expectContentClearsBorder(dialog);
  await dashboard.screenshot({ path: testInfo.outputPath("pi-tools-refusal.png") });
});
