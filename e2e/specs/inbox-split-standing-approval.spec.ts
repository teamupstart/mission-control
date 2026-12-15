import { api, finalBundle } from "../fixtures/final-bundle.ts";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Locator, Page } from "@playwright/test";
import { expect, test } from "../fixtures/test.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";

/**
 * What is at stake: a managed plan's final bundle, answered from the split inbox's pane, offers
 * "Approve all future bundles for this task" exactly as the per-session review modal does, and
 * ticking it there grants the standing approval, so the task's next bundle is approved without a
 * prompt. A `request_input` approval question and a plan form bound to no managed plan never
 * offer it: the daemon does not mark them eligible.
 */

const EVIDENCE = artifactsDir("inbox-split-standing-approval");
const STANDING = "Approve all future bundles for this task";

async function openInbox(page: Page): Promise<Locator> {
  const inbox = page.getByRole("dialog", { name: "Attention inbox" });
  const toAnswer = page.locator("button.pulse-seg", { hasText: "to answer" });
  await expect(async () => {
    if (!(await inbox.isVisible())) await toAnswer.click({ timeout: 3000 });
    await expect(inbox).toBeVisible({ timeout: 3000 });
  }).toPass({ timeout: 45_000 });
  return inbox;
}

test("the split inbox offers and grants approve all future bundles on a managed final bundle, and only there", async ({ dashboard: page, daemon }) => {
  test.setTimeout(150_000);
  await page.setViewportSize({ width: 1400, height: 900 });
  const { post, save, ask } = await finalBundle(daemon);

  // Two questions that read like a bundle approval but cannot carry a standing grant: a
  // `request_input` question asking for an approval, and a plan form with the final-bundle question
  // that is bound to no managed plan. The box is offered only on the task-bound final bundle.
  const approvalQuestion = "Will you approve the current commit of the docs pull request?";
  const input = await post("/mcp/reviews", { kind: "input", title: approvalQuestion, body: approvalQuestion, snoozable: true });
  expect(input.status, await input.clone().text()).toBe(200);
  const unbound = await post("/mcp/reviews", { kind: "plan-decisions", title: "Unbound bundle question", body: "Not a managed plan.",
    decisions: [{ id: "approve-final-bundle", question: "Approve this bundle?", options: [{ id: "approve", label: "Approve" }] }] });
  expect(unbound.status, await unbound.clone().text()).toBe(200);
  const first = await save(0, "Documentation plan");
  await ask(first.manifest.planId, 1);
  // The daemon's own marking, which the pane reads: only the task-bound final bundle is eligible.
  const pending = await api<{ kind: string; title: string; standingApprovalEligible?: boolean }[]>(daemon, "/api/reviews");
  expect(pending.map((r) => [r.kind, r.title, r.standingApprovalEligible === true]).sort()).toEqual([
    ["input", approvalQuestion, false],
    ["plan-decisions", "Approve documentation plan revision 1", true],
    ["plan-decisions", "Unbound bundle question", false],
  ]);

  const inbox = await openInbox(page);
  const list = inbox.getByRole("listbox", { name: "Inbox items" });
  const pane = inbox.getByRole("region", { name: "Selected item" });
  const standing = pane.getByRole("checkbox", { name: STANDING });

  const inputRow = list.getByRole("option", { name: new RegExp(approvalQuestion.replace(/[?.]/g, "\\$&")) });
  await expect(inputRow).toHaveAttribute("aria-selected", "true");
  await expect(pane.getByRole("button", { name: "Send answer" })).toBeVisible();
  await expect(standing).toHaveCount(0);
  if (process.env.MC_E2E_EVIDENCE === "1") {
    mkdirSync(EVIDENCE, { recursive: true });
    await page.mouse.move(0, 0);
    await inbox.screenshot({ path: join(EVIDENCE, "split-pane-input-approval-no-standing.png") });
    console.log("CAPTURED e2e/.artifacts/inbox-split-standing-approval/split-pane-input-approval-no-standing.png");
  }
  await list.getByRole("option", { name: /Unbound bundle question/ }).click();
  await expect(pane.getByRole("radio", { name: "Approve", exact: true })).toBeVisible();
  await expect(standing).toHaveCount(0);

  await list.getByRole("option", { name: /Approve documentation plan revision 1/ }).click();
  await expect(list.getByRole("option", { name: /Approve documentation plan revision 1/ })).toHaveAttribute("aria-selected", "true");
  await expect(standing).toBeVisible();
  await expect(standing).not.toBeChecked();

  await pane.getByRole("radio", { name: "Approve final bundle", exact: true }).check();
  await standing.check();
  if (process.env.MC_E2E_EVIDENCE === "1") {
    mkdirSync(EVIDENCE, { recursive: true });
    await page.mouse.move(0, 0);
    await inbox.screenshot({ path: join(EVIDENCE, "split-pane-standing-approval.png") });
    console.log("CAPTURED e2e/.artifacts/inbox-split-standing-approval/split-pane-standing-approval.png");
  }
  const resolved = page.waitForResponse((response) => /\/api\/reviews\/[^/]+\/resolve$/.test(response.url()));
  await pane.getByRole("button", { name: "Submit", exact: true }).click();
  const resolution = await resolved;
  expect(resolution.ok()).toBe(true);
  expect(resolution.request().postDataJSON().approveFutureBundles).toBe(true);
  await expect(list.getByRole("option", { name: /Approve documentation plan revision 1/ })).toHaveCount(0);

  // The grant holds: the task's next bundle is approved without reaching the inbox.
  await save(1, "Documentation plan, revised", first.manifest.planId);
  const later = await ask(first.manifest.planId, 2);
  expect(later.wait).toBe("call");
  const approved = await api<{ status: string; resolvedBy?: string | null }>(daemon, `/api/reviews/${encodeURIComponent(later.id)}`);
  expect(approved.resolvedBy).toBe("standing-approval");
  await expect(list.getByRole("option", { name: /Approve documentation plan revision 2/ })).toHaveCount(0);
});
