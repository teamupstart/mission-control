import { after, test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { isWorkflowItemId, isWorkflowSnoozeId, workflowItemId, workflowSnoozeId } from "../src/shared/inbox/workflow-keys.ts";
import type { ServerEvent } from "../src/shared/types.ts";
import type { ReviewManager as ReviewManagerType } from "../src/server/reviews.ts";
import type { QueueManager } from "../src/server/queue.ts";
import type { TaskManager } from "../src/server/tasks.ts";
import { tempDir } from "./temp-root.mjs";

// Stuck rows set aside with Remind me later, under the `inbox-title-bar` flag: where the
// decision is kept (`attention_snoozes`), the routes that write it, the sweep that brings a row
// back, and what an evicted session takes with it.

const home = tempDir("mission-attention-snoozes-");
process.env.HARNESS_HOME = home;

// A database the previous release wrote: schema 112, no `attention_snoozes` table.
const raw = new DatabaseSync(join(home, "harness.db"));
raw.exec("PRAGMA user_version = 112;");
raw.close();

const { closeDb, openDb, CURRENT_DATABASE_SCHEMA_VERSION } = await import("../src/server/db.ts");
const { Registry } = await import("../src/server/registry.ts");
const { ReviewManager } = await import("../src/server/reviews.ts");
const { buildApp } = await import("../src/server/routes.ts");
const snoozes = await import("../src/server/attention-snoozes.ts");
const dismissals = await import("../src/server/attention-dismissals.ts");
const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
const { INBOX_TITLE_BAR_FLAG_ID, WORKFLOW_INBOX_CARDS_FLAG_ID } = await import("../src/shared/feature-flag-registry.ts");
const { SnoozeAttentionItemSchema } = await import("../src/shared/protocol.ts");
const { reviewSnoozeDelay } = await import("../src/shared/review-snooze.ts");
const { stallRuleDismissalKey } = await import("../src/shared/inbox/index.ts");

after(() => {
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

const HOUR = 60 * 60_000;
const clear = () => {
  openDb().exec("DELETE FROM attention_snoozes");
  openDb().exec("DELETE FROM attention_dismissals");
};
const flag = (enabled: boolean) => {
  const result = applyFeatureFlagIntent({ kind: "flag", id: INBOX_TITLE_BAR_FLAG_ID, enabled });
  assert.ok(result.ok);
};
const workflowFlag = (enabled: boolean) => {
  assert.ok(applyFeatureFlagIntent({ kind: "flag", id: WORKFLOW_INBOX_CARDS_FLAG_ID, enabled }).ok);
};

function setup() {
  const registry = new Registry();
  const events: ServerEvent[] = [];
  registry.subscribe((event) => events.push(event));
  const app = buildApp({
    registry,
    reviews: {} as unknown as ReviewManagerType,
    tasks: {} as unknown as TaskManager,
    queues: {} as unknown as QueueManager,
  });
  const call = async (
    method: "GET" | "POST" | "DELETE",
    path = "/api/attention/snoozes",
    body?: unknown,
    headers: Record<string, string> = {},
  ) => {
    const res = await app.request(path, {
      method,
      headers: { host: "127.0.0.1:7317", "content-type": "application/json", ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
  const changes = () => events.filter((event) => event.type === "attention_dismissals_changed").length;
  return { registry, events, call, changes };
}

test("a database from before snoozes gains the empty table on open", () => {
  const d = openDb();
  const table = d
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'attention_snoozes'")
    .get() as { name: string } | undefined;
  assert.equal(table?.name, "attention_snoozes");
  assert.equal((d.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, CURRENT_DATABASE_SCHEMA_VERSION);
  assert.ok(CURRENT_DATABASE_SCHEMA_VERSION >= 113);
  assert.deepEqual(snoozes.listAttentionSnoozes(), []);
});

test("with the flag off, every snooze route is refused and nothing is stored", async () => {
  clear();
  flag(false);
  const { call, changes } = setup();
  for (const [method, path, body] of [
    ["GET", "/api/attention/snoozes", undefined],
    ["POST", "/api/attention/snoozes", { itemId: "stuck:s-1", rule: "silent-working", delay: "1h" }],
    ["DELETE", "/api/attention/snoozes/stuck%3As-1", undefined],
  ] as const) {
    const res = await call(method, path, body);
    assert.equal(res.status, 404, `${method} ${path}`);
    assert.equal(res.body.feature, INBOX_TITLE_BAR_FLAG_ID);
  }
  assert.deepEqual(snoozes.listAttentionSnoozes(), []);
  assert.equal(changes(), 0);
});

test("with the flag on, a snooze is stored with the daemon's return time, replaced, read and shown now", async () => {
  clear();
  flag(true);
  const { call, changes } = setup();
  const before = Date.now();
  const posted = await call("POST", "/api/attention/snoozes", { itemId: "stuck:s-1", rule: "silent-working", delay: "1h" });
  assert.equal(posted.status, 200);
  const snooze = posted.body.snooze as { itemId: string; rule: string; until: number; snoozedAt: number };
  assert.equal(snooze.itemId, "stuck:s-1");
  assert.equal(snooze.rule, "silent-working");
  assert.ok(snooze.until >= before + reviewSnoozeDelay("1h").ms && snooze.until <= Date.now() + reviewSnoozeDelay("1h").ms);
  assert.equal(changes(), 1, "every write tells every window");

  // A session holds one snooze: a newer one replaces the older, rule and all.
  await call("POST", "/api/attention/snoozes", { itemId: "stuck:s-1", rule: "unfinished-work", delay: "15m" });
  const listed = await call("GET");
  assert.equal(listed.status, 200);
  const rows = listed.body.snoozes as Array<{ itemId: string; rule: string }>;
  assert.deepEqual(rows.map((row) => [row.itemId, row.rule]), [["stuck:s-1", "unfinished-work"]]);
  assert.equal(changes(), 2);

  // Show now clears it through the sweep's own clear-and-broadcast path.
  const shown = await call("DELETE", "/api/attention/snoozes/stuck%3As-1");
  assert.equal(shown.status, 200);
  assert.equal(shown.body.cleared, 1);
  assert.deepEqual(snoozes.listAttentionSnoozes(), []);
  assert.equal(changes(), 3);
  // Nothing to clear announces nothing.
  await call("DELETE", "/api/attention/snoozes/stuck%3As-1");
  assert.equal(changes(), 3);
  flag(false);
});

test("an identified agent can neither snooze a Stuck row nor bring one back", async () => {
  clear();
  flag(true);
  const { call, changes } = setup();
  const agents: Array<Record<string, string>> = [
    { "x-harness-token": "machine-token" },
    { "x-mission-operation-actor": "agent" },
    { origin: "https://example.com" },
  ];
  for (const headers of agents) {
    const posted = await call("POST", "/api/attention/snoozes", { itemId: "stuck:s-1", rule: "silent-working", delay: "1h" }, headers);
    assert.equal(posted.status, 403, JSON.stringify(headers));
  }
  assert.deepEqual(snoozes.listAttentionSnoozes(), []);

  // The operator's reminder stands against an agent's Show now.
  assert.equal((await call("POST", "/api/attention/snoozes", { itemId: "stuck:s-1", rule: "silent-working", delay: "1h" })).status, 200);
  for (const headers of agents) {
    const shown = await call("DELETE", "/api/attention/snoozes/stuck%3As-1", undefined, headers);
    assert.equal(shown.status, 403, JSON.stringify(headers));
  }
  assert.deepEqual(snoozes.listAttentionSnoozes().map((row) => row.itemId), ["stuck:s-1"]);
  assert.equal(changes(), 1, "only the operator's write was announced");
  flag(false);
});

test("workflow snoozes require a run and stop, and Stuck rules keep their own prefix and length limit", () => {
  const accepts = (rule: string, itemId: string) =>
    SnoozeAttentionItemSchema.safeParse({ itemId, rule, delay: "15m" }).success;
  const workflow = workflowSnoozeId("one", "one:stall:waiting_for_pr:1");
  assert.equal(workflow, "workflow-run:one:one:stall:waiting_for_pr:1");
  assert.equal(isWorkflowItemId(workflowItemId("one")), true);
  assert.equal(isWorkflowItemId(workflow), false);
  assert.equal(isWorkflowSnoozeId(workflowItemId("one")), false);
  assert.equal(accepts("workflow-run", workflow), true);
  const longest = "workflow-run:".padEnd(511, "r") + ":" + "x".repeat(2048);
  assert.equal(accepts("workflow-run", longest), true);
  assert.equal(accepts("workflow-run", longest + "x"), false);
  for (const id of ["stuck:one", "workflow-run:one", "workflow-run::stop", "workflow-run:one:"]) {
    assert.equal(accepts("workflow-run", id), false, id);
  }
  assert.equal(accepts("workflow-parked", workflow), false);
  const stuck = "stuck:".padEnd(512, "s");
  assert.equal(accepts("workflow-parked", stuck), true);
  assert.equal(accepts("workflow-parked", stuck + "s"), false);
});

test("the snooze body requires a supported row, a known rule and a preset", async () => {
  clear();
  flag(true);
  const { call } = setup();
  for (const body of [
    { itemId: "report:r-1", rule: "silent-working", delay: "1h" },
    { itemId: "stuck:s-1", rule: "no-such-rule", delay: "1h" },
    { itemId: "stuck:s-1", rule: "silent-working", delay: "3d" },
    { itemId: "stuck:s-1", rule: "silent-working", delay: "1h", until: 1 },
    // Worktree cleanup has its own route, with its own periods and its own check of what is listed.
    { itemId: "worktree-cleanup", rule: "worktree-cleanup", delay: "1h" },
    { itemId: "stuck:s-1", rule: "worktree-cleanup", delay: "1h" },
  ]) {
    const res = await call("POST", "/api/attention/snoozes", body);
    assert.equal(res.status, 400, JSON.stringify(body));
  }
  assert.deepEqual(snoozes.listAttentionSnoozes(), []);
  flag(false);
});

test("the sweep deletes only expired snoozes, announces once when it deleted any, and runs at startup", () => {
  clear();
  const { registry, changes } = setup();
  const reviews = new ReviewManager(registry);
  const T = 1_800_000_000_000;
  snoozes.snoozeAttentionItem({ itemId: "stuck:a", rule: "silent-working", until: T + HOUR, snoozedAt: T });
  snoozes.snoozeAttentionItem({ itemId: "stuck:b", rule: "escalated", until: T + 2 * HOUR, snoozedAt: T });
  snoozes.snoozeAttentionItem({ itemId: "stuck:c", rule: "unfinished-work", until: T + 2 * HOUR, snoozedAt: T });

  reviews.sweepSnoozed(T + HOUR - 1);
  assert.equal(snoozes.listAttentionSnoozes().length, 3);
  assert.equal(changes(), 0, "nothing expired, nothing announced");

  reviews.sweepSnoozed(T + HOUR);
  assert.deepEqual(snoozes.listAttentionSnoozes().map((s) => s.itemId), ["stuck:b", "stuck:c"]);
  assert.equal(changes(), 1);

  reviews.sweepSnoozed(T + 2 * HOUR);
  assert.deepEqual(snoozes.listAttentionSnoozes(), []);
  assert.equal(changes(), 2, "two rows expiring together are one announcement");

  // The clock sweeps once as it starts: a snooze that expired while the daemon was down comes
  // back at launch rather than one interval later.
  snoozes.snoozeAttentionItem({ itemId: "stuck:d", rule: "silent-working", until: 1, snoozedAt: 0 });
  const stop = reviews.startSnoozeClock(60 * 60_000);
  stop();
  assert.deepEqual(snoozes.listAttentionSnoozes(), []);
  assert.equal(changes(), 3);
});

test("evicting a session deletes its snooze and its rule rows, and nothing of another session", () => {
  clear();
  const { registry, changes } = setup();
  new ReviewManager(registry);
  snoozes.snoozeAttentionItem({ itemId: "stuck:gone", rule: "silent-working", until: Date.now() + HOUR, snoozedAt: Date.now() });
  snoozes.snoozeAttentionItem({ itemId: "stuck:kept", rule: "silent-working", until: Date.now() + HOUR, snoozedAt: Date.now() });
  const write = (key: { itemId: string; occurrence: string }) =>
    dismissals.dismissAttentionItems([{ ...key, basis: 0 }], Date.now());
  write(stallRuleDismissalKey("gone", "silent-working"));
  write(stallRuleDismissalKey("gone", "escalated"));
  write(stallRuleDismissalKey("kept", "escalated"));
  // A session id that only starts with the evicted one is another session.
  write(stallRuleDismissalKey("gone-too", "escalated"));
  registry.emit("event", { type: "session_remove", id: "gone" });
  assert.deepEqual(snoozes.listAttentionSnoozes().map((s) => s.itemId), ["stuck:kept"]);
  assert.deepEqual(
    dismissals.listAttentionDismissals().map((d) => d.itemId).sort(),
    ["stuck:gone-too:rule:escalated", "stuck:kept:rule:escalated"],
  );
  assert.equal(changes(), 1);
});

test("the launch settings: unset gives the shipped interval and presets, and set values replace them", () => {
  assert.equal(snoozes.snoozeSweepIntervalMs(15_000, {}), 15_000);
  assert.equal(snoozes.snoozeSweepIntervalMs(15_000, { MISSION_SNOOZE_SWEEP_MS: "250" }), 250);
  for (const bad of ["", "0", "-5", "1.5", "soon"]) {
    assert.equal(snoozes.snoozeSweepIntervalMs(15_000, { MISSION_SNOOZE_SWEEP_MS: bad }), 15_000, bad);
  }
  assert.equal(snoozes.attentionSnoozeDelayOverride({}), null);
  assert.equal(snoozes.attentionSnoozeDelayOverride({ MISSION_ATTENTION_SNOOZE_DELAY_MS: "3000" }), 3000);
  assert.equal(snoozes.attentionSnoozeDelayOverride({ MISSION_ATTENTION_SNOOZE_DELAY_MS: "nope" }), null);
  assert.equal(snoozes.attentionSnoozeLengthMs("2h", null), reviewSnoozeDelay("2h").ms);
  assert.equal(snoozes.attentionSnoozeLengthMs("2h", 3000), 3000);
});

test("workflow reminders are gated independently and terminal publication or eviction forgets only that run", async () => {
  clear();
  flag(true);
  const { registry, call } = setup();
  new ReviewManager(registry);
  const { ladderDetail } = await import("./helpers/workflow-ladder.ts");
  const post = (id: string) => call("POST", "/api/attention/snoozes",
    { itemId: workflowSnoozeId(id, "this-stop"), rule: "workflow-run", delay: "15m" });
  assert.equal((await post("one")).status, 404);
  flag(false);
  workflowFlag(true);
  try {
    const runs = ["one", "one-more"].map(id => ({ ...ladderDetail("changes").summary, id, sessionId: id }));
    registry.initializeWorkflowRuns("v1", runs);
    for (const run of runs) {
      assert.equal((await post(run.id)).status, 200);
      dismissals.dismissAttentionItems([{ itemId: workflowItemId(run.id), occurrence: "before", basis: 0 }], Date.now());
    }
    registry.upsertWorkflowRun({ ...runs[0]!, status: "completed" });
    assert.deepEqual(snoozes.listAttentionSnoozes().map(row => row.itemId), ["workflow-run:one-more:this-stop"]);
    assert.deepEqual(dismissals.listAttentionDismissals().map(row => row.itemId), ["workflow-run:one-more"]);
    registry.emit("event", { type: "session_remove", id: "one-more" });
    assert.deepEqual(snoozes.listAttentionSnoozes(), []);
    assert.deepEqual(dismissals.listAttentionDismissals(), []);
  } finally {
    workflowFlag(false);
    flag(true);
  }
});

test("a workflow reminder cannot be cleared by an agent or through the Stuck gate alone", async () => {
  clear();
  flag(true);
  const { call, changes } = setup();
  const itemId = "workflow-run:one:stop";
  const path = "/api/attention/snoozes/" + encodeURIComponent(itemId);
  workflowFlag(true);
  try {
    const body = { itemId, rule: "workflow-run", delay: "15m" };
    const agent = { "x-mission-operation-actor": "agent" };
    assert.equal((await call("POST", undefined, body, agent)).status, 403);
    assert.equal((await call("POST", undefined, body)).status, 200);
    assert.equal((await call("DELETE", path, undefined, agent)).status, 403);
    workflowFlag(false);
    const disabled = await call("DELETE", path);
    assert.equal(disabled.status, 404);
    assert.equal(disabled.body.feature, WORKFLOW_INBOX_CARDS_FLAG_ID);
    assert.deepEqual(snoozes.listAttentionSnoozes().map(row => row.itemId), [itemId]);
    assert.equal(changes(), 1);
  } finally {
    workflowFlag(false);
  }
});

test("failed runs retain snoozes and dismissals until archive, orphaning or removal, while cancellation clears both", async () => {
  clear();
  const { registry, changes } = setup();
  new ReviewManager(registry);
  const { ladderDetail } = await import("./helpers/workflow-ladder.ts");
  const summary = ladderDetail("changes").summary;
  const now = Date.now();
  for (const end of ["archived", "orphaned", "removed", "cancelled"] as const) {
    const run = { ...summary, id: end, bindingState: "active" as const };
    registry.upsertWorkflowRun(run);
    const snooze = { itemId: workflowSnoozeId(run.id, "stop"), rule: "workflow-run" as const, snoozedAt: now, until: now + HOUR };
    snoozes.snoozeAttentionItem(snooze);
    const key = { itemId: workflowItemId(run.id), occurrence: "stop" };
    dismissals.dismissAttentionItems([{ ...key, basis: 0 }], now);
    const before = changes();
    if (end === "cancelled") {
      registry.upsertWorkflowRun({ ...run, status: "cancelled" });
    } else {
      const failed = { ...run, status: "failed" as const };
      registry.upsertWorkflowRun(failed);
      assert.deepEqual(snoozes.listAttentionSnoozes(), [snooze]);
      assert.deepEqual(dismissals.listAttentionDismissals().map(({ itemId, occurrence }) => ({ itemId, occurrence })), [key]);
      assert.equal(changes(), before);
      if (end === "removed") registry.removeWorkflowRun(run.id);
      else registry.upsertWorkflowRun({ ...failed, bindingState: end });
    }
    assert.deepEqual(snoozes.listAttentionSnoozes(), [], end);
    assert.deepEqual(dismissals.listAttentionDismissals(), [], end);
    assert.equal(changes(), before + 1, end);
  }
});
