import { expect, test } from "../fixtures/test.ts";
import { api, dispatch, intentRead, openIntentCards, sendReplace, setFlag } from "../fixtures/intent.ts";

// Stop asking (docs/plans/editable-intent, phase 2). Ticking the card's checkbox with Keep turns
// on the task's grant: the Intent tab's switch reads on, and the next `replace` applies with no
// card and is tagged "no click". Turning the switch off revokes the grant.

const OBJECTIVE = "Ship the stop-asking switch";
const FIRST = "Write the migration guide instead";
const SECOND = "Write the upgrade checklist instead";
test.use({ daemonEnv: { MISSION_GOAL_POLL_MS: "20", MISSION_GOAL_REFRESH_MS: "20" } });

test("Keep with the stop-asking box ticked turns the switch on, the next replace applies with no card, and the switch turns off", async ({ dashboard, daemon }) => {
  await setFlag(dashboard, daemon, "editable-intent", true);
  await setFlag(dashboard, daemon, "inbox-title-bar", false);
  const sessionId = await dispatch(dashboard, daemon, OBJECTIVE);
  expect((await intentRead(daemon, sessionId)).stopAsking).toMatchObject({ enabled: false });
  expect((await intentRead(daemon, sessionId)).stopAsking.taskId, "a dispatched session belongs to a task").not.toBeNull();

  await dashboard.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row").first().click();
  const detail = dashboard.locator(".console-detail");
  const intentTab = detail.getByRole("tablist", { name: "Session detail" }).getByRole("tab").nth(1);
  await intentTab.click();
  const toggle = detail.getByRole("switch", { name: "Stop asking about intent changes for this task" });
  await expect(toggle).not.toBeChecked();

  // A replace opens a card; the banner opens it in the review modal.
  await sendReplace(dashboard, daemon, sessionId, FIRST);
  await expect.poll(async () => (await intentRead(daemon, sessionId)).proposal?.proposed ?? null).toBe(FIRST);
  await intentTab.click();
  await detail.getByRole("button", { name: "Open the intent card" }).click();
  const modal = dashboard.getByRole("dialog", { name: "Review request" });
  await expect(modal).toBeVisible();
  await modal.getByLabel("Stop asking about intent changes for this task").check();
  await modal.getByRole("button", { name: "Keep current intent" }).click();
  await expect(modal).toBeHidden();

  // The intent stands, and the grant is on.
  await expect.poll(async () => (await intentRead(daemon, sessionId)).stopAsking.enabled).toBe(true);
  const kept = await intentRead(daemon, sessionId);
  expect(kept.goal.objective).toBe(OBJECTIVE);
  expect(kept.proposal).toBeNull();
  await intentTab.click();
  await expect(toggle).toBeChecked();
  const history = detail.getByRole("region", { name: "History" });
  await expect(history.locator(".intent-change").first()).toContainText("Stop asking turned on");

  // The next replace applies at once: no card, and no click.
  await sendReplace(dashboard, daemon, sessionId, SECOND);
  await expect.poll(async () => (await intentRead(daemon, sessionId)).goal.objective).toBe(SECOND);
  expect(await openIntentCards(daemon, sessionId)).toBe(0);
  expect((await intentRead(daemon, sessionId)).proposal).toBeNull();
  await intentTab.click();
  await expect(detail.getByRole("button", { name: "Open the intent card" })).toHaveCount(0);
  const intent = detail.getByRole("region", { name: "Intent" });
  await expect(intent.locator(".intent-doc-body")).toContainText(SECOND);
  const applied = history.locator(".intent-change").first();
  await expect(applied).toContainText("no click");
  await expect(applied).not.toContainText("Stop asking");
  await applied.getByRole("button", { name: "Diff" }).click();
  await expect(applied.locator(".intent-diff-added")).toContainText(SECOND);

  // Off again: the switch reads off and the grant is revoked.
  await toggle.uncheck();
  await expect(toggle).not.toBeChecked();
  await expect.poll(async () => (await intentRead(daemon, sessionId)).stopAsking.enabled).toBe(false);
  await expect(history.locator(".intent-change").first()).toContainText("Stop asking turned off");

  // Turned on elsewhere (another window, or `mctl`): the open tab's switch follows without a
  // reopen, because the task's sessions republish and the tab rereads.
  const { taskId } = (await intentRead(daemon, sessionId)).stopAsking;
  await api(daemon, `/api/tasks/${taskId}/intent-stop-asking`, { enabled: true, sessionId }, "PUT");
  await expect(toggle).toBeChecked();
  await expect(history.locator(".intent-change").first()).toContainText("Stop asking turned on");
});
