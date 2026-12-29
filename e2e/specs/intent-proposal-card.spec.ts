import { mkdirSync } from "node:fs";
import { expect, test } from "../fixtures/test.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { expectContentClearsBorder } from "../fixtures/modal-inset.ts";
import { api, dispatch, intentRead, openIntentCards, sendReplace, setFlag } from "../fixtures/intent.ts";

// The intent card (docs/plans/editable-intent, phase 2), behind the `editable-intent` flag.
// In a judged session (a dispatched SDK session is Foreman-invited by construction) a message the
// classifier reads as a `replace` does not move the intent: it opens one card in the review
// modal, lights the Intent tab's pip, holds the bound workflow's submit, and waits for the
// operator. Accepting an edited proposal writes the operator's text, tagged "your click".

const OBJECTIVE = "Ship the intent card";
const PROPOSED = "Rewrite the release notes instead";
const EDITED = "Rewrite the release notes and the upgrade guide instead";
test.use({ daemonEnv: { MISSION_GOAL_POLL_MS: "20", MISSION_GOAL_REFRESH_MS: "20" } });

test("a replace opens one intent card that holds the workflow, and Accept writes the edited text with a click", async ({ dashboard, daemon }) => {
  // The banner and the refusal open the review modal, not the title-bar Inbox.
  await setFlag(dashboard, daemon, "inbox-title-bar", false);
  const sessionId = await dispatch(dashboard, daemon, OBJECTIVE);

  // A preview binding, so the workflow's submit has something to hold.
  const workflow = await api<{ workflow: { id: string } }>(daemon, "/api/workflows", {
    name: "Intent card hold",
    draft: {
      nodes: [
        { id: "session", kind: "session", position: { x: 0, y: 0 } },
        { id: "end", kind: "end", outcome: "Approved", position: { x: 220, y: 0 } },
      ],
      edges: [{ id: "done", source: "session", sourcePort: "submitted", target: "end", targetPort: "terminal" }],
    },
  });
  const published = await api<{ version: { id: string } }>(
    daemon, `/api/workflows/${workflow.workflow.id}/publish`, { expectedDraftRevision: 1 });
  await api(daemon, "/api/workflow-bindings", {
    workflowVersionId: published.version.id,
    sessionId,
    triggerMode: "manual",
    deliveryMode: "preview",
  });

  await dashboard.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row").first().click();
  const detail = dashboard.locator(".console-detail");
  const intentTab = detail.getByRole("tablist", { name: "Session detail" }).getByRole("tab").nth(1);
  await expect(intentTab).toContainText("Intent");
  await expect(intentTab.locator(".detail-pip")).toHaveCount(0);

  await sendReplace(dashboard, daemon, sessionId, PROPOSED);
  await expect.poll(async () => (await intentRead(daemon, sessionId)).proposal?.proposed ?? null,
    { message: "the replace should open a card instead of moving the intent" }).toBe(PROPOSED);
  expect(await openIntentCards(daemon, sessionId)).toBe(1);
  expect((await intentRead(daemon, sessionId)).goal.objective).toBe(OBJECTIVE);

  // The pip says a card waits; the tab's banner says what for, and the plain accept is gone.
  await expect(intentTab.locator(".detail-pip")).toHaveText("1");
  await intentTab.click();
  const banner = detail.getByRole("status").filter({ hasText: "A proposed change to this intent is waiting for you" });
  await expect(banner).toBeVisible();
  await expect(detail.getByRole("button", { name: "Accept intent as is" })).toHaveCount(0);
  await expect(detail.getByRole("region", { name: "Intent" }).locator(".intent-doc-body")).toContainText(OBJECTIVE);

  // Submitting the bound workflow is refused while the card is open, and the refusal opens it.
  await dashboard.keyboard.press("Meta+k");
  await dashboard.getByRole("combobox", { name: "Search everything" }).fill("bind a workflow");
  await dashboard.getByRole("option", { name: /Bind a workflow to a session…, command/ }).click();
  const bind = dashboard.getByRole("dialog", { name: "Bind workflow" });
  await expect(bind).toBeVisible();
  await bind.getByRole("combobox", { name: "Session", exact: true }).selectOption(sessionId);
  await expect(bind.getByRole("combobox", { name: "Published workflow" })).toHaveValue(published.version.id);
  await bind.getByRole("button", { name: "Submit bound version" }).click();
  await expect(bind.getByRole("alert")).toContainText("An intent card is waiting for you");
  await bind.getByRole("button", { name: "Open the intent card" }).click();
  await expect(bind).toBeHidden();

  const modal = dashboard.getByRole("dialog", { name: "Review request" });
  await expect(modal).toBeVisible();
  await expect(modal.locator(".review-intent")).toHaveCount(1);
  // The fake model gives no summary here, so the card describes the change from the two texts.
  await expect(modal.getByText("What changes · AI summary unavailable")).toBeVisible();
  await modal.getByText("Advanced", { exact: true }).click();
  await expect(modal.getByText("Your message", { exact: true })).toBeVisible();
  await expect(modal.getByRole("group", { name: "Current intent" })).toContainText(OBJECTIVE);
  const box = modal.getByLabel("Proposed intent");
  await expect(box).toHaveValue(PROPOSED);
  await expect(modal.getByLabel("Stop asking about intent changes for this task")).not.toBeChecked();
  await expectContentClearsBorder(modal);
  if (process.env.MC_E2E_EVIDENCE) {
    const dir = artifactsDir("intent-proposal-card");
    mkdirSync(dir, { recursive: true });
    await dashboard.mouse.move(0, 0);
    await modal.screenshot({ path: `${dir}card.png` });
  }

  // Edit the proposal and accept it: the operator's text is the new intent, with a click.
  await box.fill(EDITED);
  await modal.getByRole("button", { name: "Approve change" }).click();
  await expect(modal).toBeHidden();
  await expect.poll(async () => (await intentRead(daemon, sessionId)).goal.objective).toBe(EDITED);
  expect(await openIntentCards(daemon, sessionId)).toBe(0);

  await expect(intentTab.locator(".detail-pip")).toHaveCount(0);
  await intentTab.click();
  await expect(banner).toHaveCount(0);
  const intent = detail.getByRole("region", { name: "Intent" });
  await expect(intent.locator(".intent-doc-body")).toContainText(EDITED);
  await expect(intent.locator(".intent-version")).toHaveText("v2");
  const accepted = detail.getByRole("region", { name: "History" }).locator(".intent-change").first();
  await expect(accepted).toContainText("Proposal accepted");
  await expect(accepted).toContainText("your click");
  await accepted.getByRole("button", { name: "Diff" }).click();
  await expect(accepted.locator(".intent-diff-added")).toContainText(EDITED);
});
