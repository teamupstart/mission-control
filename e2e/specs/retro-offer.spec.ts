import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import type { Page } from "@playwright/test";

import { expect, test } from "../fixtures/test.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { withDaemonDb } from "../fixtures/daemon-db.ts";
import { writeGhPullRequests, type FakePullRequest } from "../fixtures/fake-agents.ts";

/**
 * The retro OFFER: when the dashboard proposes a retrospective, and what one click delivers.
 *
 * Phase 2 already made the retro runnable over HTTP, so nothing shipped in this phase is the
 * retro itself - it is the answer to "is now the moment", and that answer is only checkable
 * here. `test/retro-offer.test.ts` pins the predicate and the markup, but a predicate that is
 * right and never reaches the Console detail is the exact defect this layer exists to catch:
 * the signal has to be computed by the daemon, ride `session_upsert`, condition a control,
 * and that control has to POST to a route that types into a real session.
 *
 * What is real here: the dispatched SDK session, the correction typed into its conversation,
 * the daemon's own transcript scan that notices it, the `prCreated` hook that adopts the pull
 * request, the offer appearing over SSE, the click, the route, and the instruction landing in
 * the conversation the browser is rendering.
 *
 * Worthiness has TWO evidence sources and both are covered, because they are one signal and a
 * change that swapped one for the other would look identical from either case alone: a typed
 * correction the transcript scanner reads, and a review the human settled - the last case in
 * this file, where the agent's own `AskUserQuestion` is answered from the dashboard and no
 * correction is typed at all.
 *
 * Stood in for, and only ever the PROVIDER's answer: what the Inspector's poll saw on GitHub.
 * A review ROUND is written straight into the ledger the way the poller would, exactly as
 * `ship-log.spec.ts` and `workflow-pull-request-mismatch.spec.ts` do - e2e reaches no network,
 * and a real review would be a real model call.
 *
 * No model tokens: the session runs against the fake agent.
 */

const EVIDENCE = artifactsDir("retro-offer");
const TASK = "hold a session worth retrospecting";
const CORRECTION = "no - reproduce it in docker first, it never fails on the Mac";
/** The prompt `fake-claude.mjs` answers by asking a real question and blocking on it. */
const ASK_TURN = "ask me which linter to use";
const HELD_TURN = "hold the current turn open";

/**
 * Photograph a state this spec has already asserted on.
 *
 * Behind `MC_E2E_EVIDENCE`, like every other capture here: the detail carries a relative
 * timestamp and a fresh worktree uuid, so an unconditional shoot would rewrite a binary on
 * every run for no added signal. Inside the regression rather than in a staged capture spec,
 * so the picture is of a run whose assertions passed.
 */
async function shoot(
  target: { screenshot: (options: { path: string }) => Promise<unknown> },
  page: Page,
  name: string,
): Promise<void> {
  if (!process.env.MC_E2E_EVIDENCE) return;
  mkdirSync(EVIDENCE, { recursive: true });
  // Off every control first: `Tooltip` portals a bubble under a resting pointer, and this
  // row is a line of adjacent buttons.
  await page.mouse.move(0, 0);
  await target.screenshot({ path: `${EVIDENCE}${name}.png` });
  console.log(`CAPTURED e2e/.artifacts/retro-offer/${name}.png`);
}

/** Say what just held, after it held - so the transcript cannot narrate a step that did not. */
function observed(line: string): void {
  if (!process.env.MC_E2E_EVIDENCE) return;
  console.log(`OBSERVED ${line}`);
}

async function api<T>(daemon: DaemonHandle, path: string, body?: unknown, method?: string): Promise<T> {
  const response = await fetch(`${daemon.baseURL}${path}`, {
    method: method ?? (body === undefined ? "GET" : "POST"),
    headers: { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!response.ok) throw new Error(`${path} answered ${response.status}: ${await response.text()}`);
  return await response.json() as T;
}

test.beforeEach(async ({ daemon }) => {
  // These specs seed review observations. Keep the Inspector worker off so it cannot race the fixture.
  await api(daemon, "/api/inspector/config", { enabled: false, mode: "dry-run" }, "PUT");
});

interface SessionRow {
  id: string;
  agent: string;
  cwd: string;
  state: string;
  agentSessionId: string | null;
  retro?: { reasons: string[] };
  inspector: { round: number; open: number } | null;
}

interface TaskRow {
  id: string;
  title: string;
  intent: string;
  status: string;
  sessionId: string | null;
  repoRoot: string;
  worktreePath: string | null;
}

const sessions = (daemon: DaemonHandle): Promise<SessionRow[]> =>
  api<SessionRow[]>(daemon, "/api/sessions");

const tasks = (daemon: DaemonHandle): Promise<TaskRow[]> =>
  api<TaskRow[]>(daemon, "/api/tasks");

/**
 * Switch the retro skill on BEFORE anything is dispatched, which is not incidental ordering.
 *
 * `requiredSkillCommand` fails closed on a reload watermark: a conversation that started
 * before the current skills generation has to acknowledge a `/reload-skills` before the
 * daemon will type a skill-backed instruction into it. A session launched AFTER the toggle
 * is current by construction, so enabling first is what makes this spec about the offer
 * rather than about the reload it would otherwise be waiting on.
 */
async function enableRetroSkill(daemon: DaemonHandle): Promise<void> {
  const view = await api<{ skills: Array<{ id: string; enabled: boolean }> }>(
    daemon,
    "/api/skills/config",
    { enabled: true, skills: { retro: true, "pull-request": true } },
    "PUT",
  );
  const retro = view.skills.find((skill) => skill.id === "retro");
  // A build that stopped shipping `skills/retro` would otherwise fail later and obscurely,
  // as a 409 from the route with the offer already on screen.
  expect(retro?.enabled, "the retro skill has to be installable for this spec to mean anything")
    .toBe(true);
  expect(view.skills.find((skill) => skill.id === "pull-request")?.enabled).toBe(true);
}

async function dispatch(page: Page, daemon: DaemonHandle): Promise<SessionRow> {
  await page.getByRole("button", { name: "Dispatch" }).click();
  const dialog = page.getByRole("dialog", { name: "Dispatch an agent" });
  await expect(dialog).toBeVisible();
  await dialog.getByPlaceholder("search repos or type a path…").fill(daemon.repo);
  await page.keyboard.press("Escape");
  await dialog.getByPlaceholder("What should this agent do?").fill(TASK);
  await dialog.locator("select").filter({ hasText: "finish without a Workflow" }).selectOption("__none");
  await dialog.getByRole("button", { name: "Dispatch now" }).click();
  await expect(dialog).toBeHidden();

  let live: SessionRow | undefined;
  await expect
    .poll(async () => {
      live = (await sessions(daemon)).find((session) => session.state !== "exited");
      return live?.state ?? "";
    }, { timeout: 60_000, message: "the dispatched session should settle before it is driven" })
    .toBe("idle");
  return live!;
}

/** The daemon's own adoption signal: the hook a harness fires when `gh pr create` returns. */
async function announcePullRequest(daemon: DaemonHandle, session: SessionRow, url: string): Promise<void> {
  const token = readFileSync(join(daemon.home, "token"), "utf8").trim();
  const response = await fetch(`${daemon.baseURL}/hooks/Stop`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-harness-token": token },
    // The AGENT's session id, not the dashboard row's - a hook naming the wrong one lands on no
    // session at all, and this spec would then pass by never adopting anything.
    body: JSON.stringify({
      agent: session.agent,
      sessionId: session.agentSessionId ?? session.id,
      cwd: session.cwd,
      prCreated: true,
      prUrl: url,
    }),
  });
  if (!response.ok) throw new Error(`hook answered ${response.status}: ${await response.text()}`);
}

/**
 * Write a current review: one round, nothing outstanding. Publication is a separate fact.
 *
 * The same lever `ship-log.spec.ts` uses for the columns only a `gh` call can fill. A real
 * round is a real model call against a real GitHub, and this suite reaches neither.
 */
function observeCleanReview(daemon: DaemonHandle): void {
  withDaemonDb(daemon, (db) => {
    db.prepare(
      `UPDATE inspector_prs
          SET round = 1, last_reviewed_at = ?, observed_state = 'OPEN', observed_at = ?,
              head_sha = 'abcdef1234567890', observed_head_sha = 'abcdef1234567890'
        WHERE state = 'open'`,
    ).run(Date.now(), Date.now());
  });
}

/**
 * Make the daemon re-read the ledger it did not write, through a route that already does it.
 *
 * `registry.refreshInspections` is what denormalizes a review round onto every session, and
 * the daemon calls it on adoption and once per Inspector sweep. Neither fires for a row this
 * spec wrote behind its back, so the config route - which re-reads for its own reason, the
 * chip baking `mode` in - is the public trigger. The patch writes the mode back unchanged, so
 * nothing about the daemon's behaviour is altered by the poke.
 */
async function refreshInspections(daemon: DaemonHandle): Promise<void> {
  const config = await api<{ mode: string }>(daemon, "/api/inspector/config");
  await api(daemon, "/api/inspector/config", { mode: config.mode }, "PUT");
}

/**
 * Assert this detail's action row is on screen and carries no retro offer.
 *
 * Two things make this more than `toHaveCount(0)`, and both were found by breaking the
 * predicate on purpose and watching the naive version stay green:
 *
 *  - The row is anchored first. The detail drops the whole ActionBar once a session
 *    exits, so a detail that has merely gone quiet satisfies "no Run retro" trivially, and
 *    the fake agent does exit, about twenty seconds in. Complete is the neighbour the offer
 *    renders beside, so its presence is what makes the absence next to it mean something.
 *  - The count is READ ONCE rather than asserted with a retrying matcher. `toHaveCount(0)`
 *    polls for the whole timeout and passes on the first moment the control is gone, so on a
 *    build that offers the retro wrongly it passes anyway - the moment being the unmount
 *    above. This is trap 6 in e2e/README.md: retry for something becoming true, read once
 *    for something that must never have become true.
 */
async function expectNoRetroOffer(card: ReturnType<Page["locator"]>): Promise<void> {
  await expect(card.getByRole("button", { name: "Complete" })).toBeVisible();
  expect(
    await card.getByRole("button", { name: "retro", exact: true }).count(),
    "the retro must not be offered here",
  ).toBe(0);
}

test("a corrected session is offered a retro once its review is clean, and one click delivers it", async ({
  dashboard,
  daemon,
}) => {
  await enableRetroSkill(daemon);
  const session = await dispatch(dashboard, daemon);

  await dashboard.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row").first().click();
  const card = dashboard.locator(".console-detail");
  // Nothing yet: one human turn (the dispatched brief) and no pull request. This assertion is
  // the reason the whole spec is not decoration - it establishes that the control is ABSENT
  // before the conditions hold, so its later appearance is caused rather than coincidental.
  await expectNoRetroOffer(card);
  observed("a fresh session's action row carries no Retro");
  await shoot(card, dashboard, "01-no-offer-yet");

  // The correction. A second human turn is what makes this session worth retrospecting, and
  // it is typed through the composer rather than seeded, so the daemon's scan reads the same
  // bytes a person's message would leave.
  const reply = card.getByPlaceholder(/^Reply to this session/);
  await expect(reply).toBeEnabled();
  await reply.fill(CORRECTION);
  await reply.press("Enter");
  await expect(card.getByText(`Mock reply to: ${CORRECTION}`)).toBeVisible();

  // The daemon notices, and says so on the session payload. Polled off the route rather than
  // off the DOM because the offer needs the review too - this is the half that is ready first.
  await expect
    .poll(async () => (await sessions(daemon)).find((s) => s.id === session.id)?.retro?.reasons, {
      timeout: 30_000,
      message: "the transcript scan should see the human turn beyond the opening brief",
    })
    .toEqual(["corrections"]);

  // Worthy, but the moment has not arrived: no pull request, so no offer. The conditioning is
  // two independent halves and this is what proves the second one is load-bearing.
  await expectNoRetroOffer(card);

  await announcePullRequest(daemon, session, "https://github.com/mancej-cyc/ai-harness/pull/477");
  await expect.poll(async () => (await api<unknown[]>(daemon, "/api/inspector/prs")).length).toBe(1);
  observeCleanReview(daemon);
  await refreshInspections(daemon);
  await expect
    .poll(async () => (await sessions(daemon)).find((s) => s.id === session.id)?.inspector?.round)
    .toBe(1);

  // Now. The offer reached the card over SSE with no reload, which is the claim.
  const retro = card.getByRole("button", { name: "retro", exact: true });
  await expect(retro).toBeVisible();
  // It says what it does and why it is being offered, in the accessible description the
  // tooltip renders - a button that spends a session's turn must not be a bare verb.
  //
  // Located on the PAGE and by the description's own class, not inside the card and not by
  // text: `Tooltip` portals its screen-reader copy to `document.body` (see trap 2 in
  // e2e/README.md), so a card-scoped locator never sees it and a page-scoped `getByText`
  // matches the visible bubble as well.
  await expect(
    dashboard.locator(".tt-desc", {
      hasText: "Offered because you steered it during the work, by correcting it or answering its question",
    }),
  ).toBeAttached();
  observed("the offer reached the card over SSE, naming the reason it is being made");
  await shoot(card, dashboard, "02-offer-on-the-card");

  // The Complete dialog's backstop offers the same retro while it is still on offer, so the
  // absence checked after the retro starts is a withdrawal and not a dialog that never had it.
  await card.getByRole("button", { name: "Complete" }).click();
  const completeBefore = dashboard.getByRole("dialog", { name: "Complete task and close session" });
  await expect(completeBefore.getByRole("button", { name: "Run a retro first" })).toBeVisible();
  await dashboard.keyboard.press("Escape");
  await expect(completeBefore).toBeHidden();

  await retro.click();

  // The instruction is in the conversation the browser is rendering. This is the whole
  // click-to-route-to-subprocess-to-SSE-to-DOM path in one assertion: the daemon rendered the
  // packet, typed it into a real SDK session, the fake wrote it to a real transcript, and the
  // stream brought it back.
  //
  // `.first()` because the string legitimately appears TWICE: the delivered user turn, and
  // the fake agent's reply, which echoes the prompt it received. That second copy is itself
  // evidence the packet reached the subprocess rather than only the transcript file, so it
  // is narrowed past rather than engineered away.
  await expect(card.getByText("Mission Control session action: Retro").first()).toBeVisible({
    timeout: 30_000,
  });
  // Addressed to THIS session, which is the only way the skill can read its own transcript.
  await expect(card.getByText(`Session: ${session.id}`).first()).toBeVisible();
  observed("one click delivered the retro instruction into the session's own conversation");
  await shoot(card, dashboard, "03-delivered-into-the-conversation");

  // A retro that has started is not offered again. The daemon withdraws the reason from the
  // session payload, so the same signal that lit the control puts it out - no reload, and the
  // packet it just typed (a user turn on disk exactly like a person's) cannot re-arm it.
  await expect
    .poll(async () => (await sessions(daemon)).find((s) => s.id === session.id)?.retro)
    .toBeUndefined();
  await expect(retro).toBeHidden();
  observed("once the retro started, the card stopped offering one");
  await shoot(card, dashboard, "04-offer-withdrawn-once-started");

  // The Complete dialog's backstop is the same offer, so it is withdrawn too. Completion itself
  // is still there; only the retro it would have run first is not.
  await card.getByRole("button", { name: "Complete" }).click();
  const complete = dashboard.getByRole("dialog", { name: "Complete task and close session" });
  await expect(complete).toBeVisible();
  await expect(complete.getByRole("button", { name: "Run a retro first" })).toHaveCount(0);
  await dashboard.keyboard.press("Escape");
  await expect(complete).toBeHidden();
});

test("completing merged work retires its owned session and withdraws the retro offer", async ({
  dashboard,
  daemon,
}) => {
  await enableRetroSkill(daemon);
  const session = await dispatch(dashboard, daemon);
  await dashboard.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row").first().click();
  const card = dashboard.locator(".console-detail");

  const reply = card.getByPlaceholder(/^Reply to this session/);
  await reply.fill(CORRECTION);
  await reply.press("Enter");
  await expect(card.getByText(`Mock reply to: ${CORRECTION}`)).toBeVisible();
  await expect
    .poll(async () => (await sessions(daemon)).find((row) => row.id === session.id)?.retro?.reasons)
    .toEqual(["corrections"]);

  const pr: FakePullRequest = {
    cwd: session.cwd,
    url: "https://github.com/mancej-cyc/ai-harness/pull/479",
    number: 479,
    state: "OPEN",
    createdAt: new Date().toISOString(),
    mergedAt: null,
    headRefOid: "0".repeat(40),
  };
  writeGhPullRequests(daemon.home, [pr]);
  await announcePullRequest(daemon, session, pr.url);
  await expect.poll(async () => (await api<unknown[]>(daemon, "/api/inspector/prs")).length).toBe(1);
  observeCleanReview(daemon);
  await refreshInspections(daemon);
  const retro = card.getByRole("button", { name: "retro", exact: true });
  await expect(retro).toBeVisible({ timeout: 30_000 });

  let source: TaskRow | undefined;
  await expect
    .poll(async () => {
      source = (await tasks(daemon)).find((task) => task.sessionId === session.id);
      return source?.status ?? "";
    })
    .toBe("running");
  // A working agent can survive an intermediate merge. Explicit final completion still
  // retires its owned session, even if that turn has not finished yet.
  await reply.fill(HELD_TURN);
  await reply.press("Enter");
  await expect
    .poll(async () => (await sessions(daemon)).find((row) => row.id === session.id)?.state)
    .toBe("working");
  // Complete through the public task route, which owns durable closure.
  if ((await tasks(daemon)).find((task) => task.id === source!.id)?.status !== "done") {
    await api(
      daemon,
      `/api/tasks/${source!.id}/complete`,
      { outcome: "source work complete" },
      "POST",
    );
  }
  expect((await tasks(daemon)).find((task) => task.id === source!.id)?.status).toBe("done");

  // Stand in only for what the provider poll observed, as the clean Inspector round above
  // does. Production's merge recorder stamps these two durable projections together. Both
  // matter here: the task binding preserves merge attribution, while the episode prevents the next
  // ordinary Registry upsert from truthfully restoring an open observation over a DB-only
  // shortcut. Written after task completion because that public lifecycle emits its own
  // final binding upsert first. No live Registry object is seeded by the fixture.
  withDaemonDb(daemon, (db) => {
    const mergedAt = Date.now();
    const episode = db.prepare(
      `UPDATE session_work_episodes
       SET pr_url = ?, pr_head_sha = ?, merged_at = ?, updated_at = ?
       WHERE session_id = ?
         AND episode_id = (SELECT episode_id FROM task_work_episode_bindings WHERE task_id = ?)`,
    ).run(pr.url, pr.headRefOid, mergedAt, mergedAt, session.id, source!.id);
    const binding = db.prepare(
      `UPDATE task_work_episode_bindings
       SET pr_url = ?, pr_head_sha = ?, merged_at = ?, updated_at = ? WHERE task_id = ?`,
    ).run(pr.url, pr.headRefOid, mergedAt, mergedAt, source!.id);
    expect(Number(episode.changes)).toBe(1);
    expect(Number(binding.changes)).toBe(1);
  });
  // A completed managed task no longer leaves its source agent available for a post-merge
  // retro. The separate follow-up path for retained assigned sessions remains covered by
  // retro-http.test.ts. The checkout stays under retention after the session closes.
  await expect(retro).toBeHidden();
  await expect.poll(async () => (await sessions(daemon)).some((row) => row.id === session.id))
    .toBe(false);
  await expect.poll(async () => (await tasks(daemon)).find((task) => task.id === source!.id), {
    timeout: 60_000,
  }).toMatchObject({ status: "done", worktreePath: source!.worktreePath });
  expect((await tasks(daemon)).filter((task) => task.title === `Retro: ${source!.title}`)).toEqual([]);
  observed("completion withdrew the retro offer, retired the owned session, and retained its checkout");
  await shoot(dashboard, dashboard, "06-completed-owned-session-retired");
});

test("a dry-run Inspector check requires a review of the current PR commit", async ({ dashboard, daemon }) => {
  await api(daemon, "/api/inspector/config", { mode: "dry-run" }, "PUT");
  const session = await dispatch(dashboard, daemon);
  await announcePullRequest(daemon, session, "https://github.com/mancej-cyc/ai-harness/pull/478");
  await expect.poll(async () => (await api<unknown[]>(daemon, "/api/inspector/prs")).length).toBe(1);
  observeCleanReview(daemon);
  withDaemonDb(daemon, (db) => {
    db.prepare(`UPDATE inspector_prs SET head_sha = ?, observed_head_sha = ?,
      review_posture = 'dry-run', clean_review_head_sha = NULL WHERE state = 'open'`)
      .run("a".repeat(40), "b".repeat(40));
  });
  await refreshInspections(daemon);
  await dashboard.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row").first().click();
  const inspector = dashboard.locator(".console-detail").getByRole("link", { name: /^GitHub Inspector: no open findings/ });
  await expect(inspector).toBeVisible();
  await expect(inspector).toContainText("…");
  await expect(inspector).toHaveClass(/insp-queued/);
  await expect(inspector).toHaveAccessibleName(/dry run - nothing was posted.*Waiting for the current PR commit/);
  await shoot(inspector, dashboard, "10-inspector-stale-dry-run");

  withDaemonDb(daemon, (db) => {
    db.prepare("UPDATE inspector_prs SET head_sha = observed_head_sha WHERE state = 'open'").run();
  });
  await refreshInspections(daemon);
  await expect(inspector).toHaveAccessibleName(/no open findings at bbbbbbbb.*dry run - nothing was posted/);
  await expect(inspector).not.toHaveAccessibleName(/Final clean review|Waiting for the current PR commit/);
  await expect(inspector).toContainText("✓");
  await expect(inspector).toHaveClass(/insp-clean/);
  await shoot(inspector, dashboard, "11-inspector-current-dry-run");
});

test("a session nobody corrected is never offered a retro, however clean its review", async ({
  dashboard,
  daemon,
}) => {
  await enableRetroSkill(daemon);
  await api(daemon, "/api/inspector/config", { mode: "live" }, "PUT");
  const session = await dispatch(dashboard, daemon);

  await announcePullRequest(daemon, session, "https://github.com/mancej-cyc/ai-harness/pull/478");
  await expect.poll(async () => (await api<unknown[]>(daemon, "/api/inspector/prs")).length).toBe(1);
  observeCleanReview(daemon);
  await refreshInspections(daemon);

  // Wait for the timing half to actually hold, so the absence below is a real refusal rather
  // than a test that finished before the conditions could arrive. Asserting "not there" on a
  // state that never became reachable is the trap `e2e/README.md` names.
  await expect
    .poll(async () => (await sessions(daemon)).find((s) => s.id === session.id)?.inspector?.round)
    .toBe(1);
  const current = (await sessions(daemon)).find((s) => s.id === session.id);
  expect(current?.retro, "an uncorrected session carries no worthiness signal").toBeUndefined();

  await dashboard.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row").first().click();
  const card = dashboard.locator(".console-detail");
  // Wait for the clean review to reach the DOM before asserting the offer did not.
  //
  // This barrier is the whole test, and it was missing: the poll above reads the ROUTE, and a
  // `toHaveCount(0)` evaluated before the matching `session_upsert` has been rendered passes
  // instantly - on a build whose offer ignores worthiness entirely. Verified by breaking the
  // predicate exactly that way: without this line the case stayed green. The chip carries the
  // same push the offer would have ridden, so once it is on screen the absence is a refusal.
  await expect(
    card.getByRole("link", { name: /^GitHub Inspector: no open findings/ }),
  ).toBeVisible({ timeout: 30_000 });
  const inspector = card.getByRole("link", { name: /^GitHub Inspector: no open findings/ });
  await expect(inspector).toContainText("…");
  await expect(inspector).toHaveAccessibleName(/Workflow completion is separate/);
  await shoot(inspector, dashboard, "08-inspector-publication-pending");
  withDaemonDb(daemon, (db) => {
    db.prepare(`UPDATE inspector_prs SET head_sha = 'abcdef1234567890',
      observed_head_sha = 'abcdef1234567890', clean_review_head_sha = 'abcdef1234567890'
      WHERE state = 'open'`).run();
  });
  await refreshInspections(daemon);
  await expect(inspector).toHaveAccessibleName(/no open findings at abcdef12.*Final clean review published/);
  await expect(inspector).toContainText("✓");
  await shoot(inspector, dashboard, "09-inspector-publication-confirmed");
  await expectNoRetroOffer(card);
  // The Complete backstop is conditioned on the same worthiness, so it is absent too - the
  // dialog that offers it is the one place the timing condition is dropped, and dropping the
  // timing condition must not drop the other one with it.
  await card.getByRole("button", { name: "Complete" }).click();
  const dialog = dashboard.getByRole("dialog", { name: "Complete task and close session" });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Complete & close" })).toBeVisible();
  expect(
    await dialog.getByRole("button", { name: "Run a retro first" }).count(),
    "the Complete backstop keeps the worthiness condition",
  ).toBe(0);
  observed("the Complete dialog offers no retro for a session nobody corrected");
  await shoot(dialog, dashboard, "04-complete-without-a-backstop");
});

/**
 * The OTHER way a human steers a session, and the one no transcript can carry.
 *
 * A dispatched task asks through `request_input`, which files the question, and the answer
 * reaches the agent as Mission Control's own message rather than as anything the operator
 * typed. The observed failure predates filing - the answer then landed in the JSONL as a pure
 * `tool_result`, which every harness parser drops as machine noise - and was a finished session
 * ("Add keybinding for To review button") whose operator answered two dashboard questions,
 * whose pull request the Inspector reviewed clean, and whose card offered no retro at all.
 *
 * `MISSION_RETRO_SCAN_MS: "0"` switches transcript scanning OFF for this daemon, which is
 * what makes the case airtight rather than merely plausible. The prompt that makes the fake
 * CLI ask is itself typed into the composer - it has to be, since that is how a real ask is
 * provoked - so with the scanner running, a green result would prove nothing about the review
 * feed. With it off, the durable human-resolved review is the only thing that can possibly
 * light the offer.
 */
test.describe("steered by answering, not by typing a correction", () => {
  test.use({ daemonEnv: { MISSION_RETRO_SCAN_MS: "0" } });

  test("answering the agent's own question earns the retro offer once the review is clean", async ({
    dashboard,
    daemon,
  }) => {
    await enableRetroSkill(daemon);
    const session = await dispatch(dashboard, daemon);
    await dashboard.getByRole("navigation", { name: "Sessions" })
      .locator("button.rail-row")
      .first()
      .click();
    const detail = dashboard.locator(".console-detail");
    await expectNoRetroOffer(detail);

    // Provoke the real `request_input` call and answer the real review form the dashboard
    // draws for it, through the same route a person's click takes.
    const composer = detail.getByPlaceholder(/^Reply to this session/);
    await expect(composer).toBeEnabled();
    await composer.fill(ASK_TURN);
    await composer.press("Enter");
    // The question is filed: the agent ends its turn on it and the badge says it waits.
    await detail.getByRole("button", { name: /waiting on your answer/ }).click({ timeout: 30_000 });
    const form = dashboard.locator(".review-modal");
    await expect(form).toContainText("Which linter?");
    // Deliberately not the first option: a spec that picks the default passes just as well
    // against a form that ignores the click.
    await form.getByRole("radio", { name: /eslint/ }).check();
    await form.getByRole("button", { name: "Submit" }).click();
    await expect(form).toBeHidden({ timeout: 30_000 });
    observed("the agent's own question was answered from the dashboard");

    // The claim: worthiness with no transcript scan running at all, so the durable
    // human-resolved review is the only thing that can have produced it.
    await expect
      .poll(async () => (await sessions(daemon)).find((s) => s.id === session.id)?.retro?.reasons, {
        timeout: 30_000,
        message: "answering the question is steering, and rides the session payload",
      })
      .toEqual(["corrections"]);

    // Worthy, but the timing half has not arrived - the same independence the typed case
    // proves, on the other evidence source.
    await expectNoRetroOffer(detail);
    observed("a steered session with no pull request is still not offered a retro");

    await announcePullRequest(daemon, session, "https://github.com/mancej-cyc/ai-harness/pull/480");
    await expect.poll(async () => (await api<unknown[]>(daemon, "/api/inspector/prs")).length).toBe(1);
    observeCleanReview(daemon);
    await refreshInspections(daemon);
    await expect
      .poll(async () => (await sessions(daemon)).find((s) => s.id === session.id)?.inspector?.round)
      .toBe(1);

    const retro = detail.getByRole("button", { name: "retro", exact: true });
    await expect(retro).toBeVisible({ timeout: 30_000 });
    // And it explains itself in language that is true of what this operator actually did.
    // "You corrected it" was a sentence about a turn they never typed.
    await expect(
      dashboard.locator(".tt-desc", {
        hasText: "Offered because you steered it during the work, by correcting it or answering its question",
      }),
    ).toBeAttached();
    observed("the offer reached the Console detail, earned by an answered question alone");
    await shoot(detail, dashboard, "07-offer-earned-by-answering-a-question");
  });
});
