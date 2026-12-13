import { after, test } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import {
  WORKFLOW_CHECK_SLOTS,
  WORKFLOW_COMMAND_TIMEOUT_MAX_MS,
  WORKFLOW_COMMAND_TIMEOUT_MIN_MS,
  WORKFLOW_LIMITS,
} from "../src/shared/workflow.ts";
import { APP_CONFIG_ENTRIES } from "../src/shared/app-config-entries.ts";
import { LOCAL_INSPECTOR_FLAG_ID, WORKFLOW_HISTORY_RETENTION_FLAG } from "../src/shared/feature-flag-registry.ts";
import { tempDir } from "./temp-root.mjs";

// What is at stake: HTTP is the write boundary for an argv the daemon will EXECUTE, and there
// are now two doors into one catalog - the dedicated Command routes and the legacy workflow
// config PUT that today's Settings form still uses. Both have to land in the same place, both
// have to refuse the same things, and the legacy read has to project what the daemon would
// actually run. A second stored list, or a projection that disagreed with resolution, would
// be a gate an operator believes they configured and a command that never runs.

const home = tempDir("mission-workflow-commands-http-");
process.env.HARNESS_HOME = join(home, "state");

const { closeDb, getAppConfig, openDb, setAppConfig } = await import("../src/server/db.ts");
const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
const { Registry } = await import("../src/server/registry.ts");
const { WorkflowCommandManager } = await import("../src/server/workflows/commands.ts");
const { WorkflowStore, clearWorkflowTables } = await import("../src/server/workflows/store.ts");
const { getWorkflowRetentionForSweep, setWorkflowPolicy } = await import("../src/server/workflows/config.ts");
const { buildApp } = await import("../src/server/routes.ts");

const db = openDb();
after(() => {
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

function fixture() {
  clearWorkflowTables(db);
  setAppConfig(APP_CONFIG_ENTRIES.workflows, {});
  const registry = new Registry();
  const commands = new WorkflowCommandManager(registry, new WorkflowStore(db));
  const app = buildApp({
    registry,
    reviews: null as never,
    tasks: null as never,
    queues: null as never,
    workflowCommands: commands,
  });
  const request = (path: string, init?: RequestInit) =>
    app.request(path, {
      ...init,
      headers: { host: "127.0.0.1:7317", "content-type": "application/json", ...init?.headers },
    });
  return { registry, commands, request };
}

const body = (value: unknown): string => JSON.stringify(value);
const executionPolicy = {
  timeoutMs: null,
  onUnavailable: "skip" as const,
  onBudgetExhausted: "skip" as const,
};

test("the list projects every built-in slot, in registry order, before anything is written", async () => {
  const { request } = fixture();
  const listed = await (await request("/api/workflow-commands")).json() as Array<{
    slot: string;
    defaultCommand: string[] | null;
    overrides: unknown[];
    revision: number;
  }>;
  // A slot that vanished until somebody configured it would make "no command here" and "the
  // catalog has not loaded" the same observation for every reader.
  assert.deepEqual(listed.map((view) => view.slot), [...WORKFLOW_CHECK_SLOTS]);
  assert.ok(listed.every((view) => view.defaultCommand === null && view.overrides.length === 0));
  assert.ok(listed.every((view) => view.revision === 1));
});

test("an unknown slot is 404 on read and on write, rather than minting a fifth slot", async () => {
  const { request } = fixture();
  assert.equal((await request("/api/workflow-commands/deploy")).status, 404);
  const written = await request("/api/workflow-commands/deploy", {
    method: "PUT",
    body: body({
      expectedRevision: 1,
      defaultCommand: ["x"],
      overrides: [],
      maxRuns: 1,
      timeoutMs: null,
      onUnavailable: "skip",
      onBudgetExhausted: "skip",
    }),
  });
  assert.equal(written.status, 404);
  assert.equal((await written.json() as { code: string }).code, "workflow_command_not_found");
});

test("Local Inspector Command reads and writes and local-review writes return 404 with the preview off", async t => {
  const { commands, request } = fixture();
  const command = commands.get("inspector");
  assert.ok(command);
  const inspectorBefore = getAppConfig(APP_CONFIG_ENTRIES.inspector);
  const setPreview = (enabled: boolean) => {
    assert.equal(applyFeatureFlagIntent({ kind: "flag", id: LOCAL_INSPECTOR_FLAG_ID, enabled }).ok, true);
  };
  t.after(() => {
    setPreview(false);
    setAppConfig(APP_CONFIG_ENTRIES.inspector, inspectorBefore ?? {});
  });

  const commandPath = "/api/workflow-commands/inspector";
  const saveCommand = () => request(commandPath, {
    method: "PUT", body: body({ ...command, expectedRevision: command.revision, inspectorSeverity: "minor" }),
  });
  const enableLocalReview = () => request("/api/inspector/config", { method: "PUT", body: body({ localReview: true }) });

  setPreview(false);
  for (const response of [await request(commandPath), await saveCommand()]) {
    assert.equal(response.status, 404);
    assert.deepEqual(await response.json(), { error: "Local Inspector preview is off" });
  }
  const settingDenied = await enableLocalReview();
  assert.equal(settingDenied.status, 404);
  assert.deepEqual(await settingDenied.json(), { error: "This feature is disabled.", feature: LOCAL_INSPECTOR_FLAG_ID });
  assert.deepEqual(commands.get("inspector"), command);
  assert.deepEqual(getAppConfig(APP_CONFIG_ENTRIES.inspector), inspectorBefore);

  setPreview(true);
  assert.equal((await request(commandPath)).status, 200);
  const savedCommand = await saveCommand();
  assert.equal(savedCommand.status, 200);
  assert.partialDeepStrictEqual(await savedCommand.json(), { inspectorSeverity: "minor" });
  const savedSetting = await enableLocalReview();
  assert.equal(savedSetting.status, 200);
  assert.partialDeepStrictEqual(await savedSetting.json(), { localReview: true });

  setPreview(false);
  const savedMode = await request("/api/inspector/config", { method: "PUT", body: body({ mode: "dry-run" }) });
  assert.equal(savedMode.status, 200);
  assert.partialDeepStrictEqual(await savedMode.json(), { mode: "dry-run", localReview: false });

  setPreview(true);
  const restoredSetting = await request("/api/inspector/config");
  assert.equal(restoredSetting.status, 200);
  assert.partialDeepStrictEqual(await restoredSetting.json(), { mode: "dry-run", localReview: true });
});

test("invalid ordinary recipes name their own slot rather than CodeRabbit", async () => {
  const { request } = fixture();
  for (const slot of ["test", "lint"]) {
    const response = await request(`/api/workflow-commands/${slot}`, { method: "PUT", body: body({
      ...executionPolicy, expectedRevision: 1, defaultCommand: null, maxRuns: 1,
      overrides: [{ repoRoot: "/repo", command: [], review: { kind: "coderabbit", baseRef: null, severity: "major" } }],
    }) });
    assert.equal(response.status, 400);
    const result = await response.json() as { error: string; code: string };
    assert.equal(result.code, "workflow_command_invalid_recipe");
    assert.match(result.error, new RegExp(slot));
    assert.doesNotMatch(result.error, /CodeRabbit/);
  }
});

test("one update replaces the default and the complete override list atomically", async () => {
  const { request, registry } = fixture();
  const emitted: unknown[] = [];
  registry.subscribe((event) => {
    if (event.type === "workflow_command_upsert") emitted.push(event.command);
  });

  const saved = await request("/api/workflow-commands/test", {
    method: "PUT",
    body: body({
      ...executionPolicy,
      timeoutMs: 90 * 60_000,
      onUnavailable: "block",
      onBudgetExhausted: "block",
      expectedRevision: 1,
      defaultCommand: ["npm", "test"],
      maxRuns: 1,
      overrides: [
        { repoRoot: "/repo/packages/web", command: ["pnpm", "-C", ".", "test"] },
        { repoRoot: "/repo", command: ["npm", "run", "test:ci"] },
      ],
    }),
  });
  assert.equal(saved.status, 200);
  const view = await saved.json() as {
    revision: number;
    defaultCommand: string[];
    overrides: Array<{ repoRoot: string; command: string[] }>;
    timeoutMs: number | null;
    onUnavailable: string;
    onBudgetExhausted: string;
  };
  // The COMMITTED view comes back, not the request: the revision the next write must carry
  // is the one thing a caller cannot compute for itself.
  assert.equal(view.revision, 2);
  assert.deepEqual(view.defaultCommand, ["npm", "test"]);
  assert.deepEqual(view.overrides.map((entry) => entry.repoRoot), ["/repo", "/repo/packages/web"]);
  assert.equal(view.timeoutMs, 90 * 60_000);
  assert.equal(view.onUnavailable, "block");
  assert.equal(view.onBudgetExhausted, "block");
  assert.equal(emitted.length, 1, "one committed mutation is one event");

  // Removal is expressible: a shorter list is the removal, and a null default clears it.
  const cleared = await request("/api/workflow-commands/test", {
    method: "PUT",
    body: body({
      ...executionPolicy,
      expectedRevision: 2, defaultCommand: null, overrides: [], maxRuns: 1,
    }),
  });
  assert.equal(cleared.status, 200);
  const empty = await cleared.json() as { defaultCommand: null; overrides: unknown[] };
  assert.equal(empty.defaultCommand, null);
  assert.deepEqual(empty.overrides, []);
});

test("timeout endpoints are accepted and adjacent values are refused without changing the catalog", async () => {
  const { request } = fixture();
  const update = (expectedRevision: number, timeoutMs: number) => request(
    "/api/workflow-commands/build",
    {
      method: "PUT",
      body: body({
        ...executionPolicy,
        expectedRevision,
        defaultCommand: ["npm", "run", "build"],
        overrides: [],
        maxRuns: 1,
        timeoutMs,
      }),
    },
  );

  const minimum = await update(1, WORKFLOW_COMMAND_TIMEOUT_MIN_MS);
  assert.equal(minimum.status, 200);
  assert.partialDeepStrictEqual(
    await minimum.json() as { revision: number; timeoutMs: number },
    { revision: 2, timeoutMs: WORKFLOW_COMMAND_TIMEOUT_MIN_MS },
  );

  const maximum = await update(2, WORKFLOW_COMMAND_TIMEOUT_MAX_MS);
  assert.equal(maximum.status, 200);
  const maximumView = await maximum.json() as { revision: number; timeoutMs: number };
  assert.equal(maximumView.revision, 3);
  assert.equal(maximumView.timeoutMs, WORKFLOW_COMMAND_TIMEOUT_MAX_MS);

  assert.equal((await update(3, WORKFLOW_COMMAND_TIMEOUT_MIN_MS - 1)).status, 400);
  assert.equal((await update(3, WORKFLOW_COMMAND_TIMEOUT_MAX_MS + 1)).status, 400);

  const unchanged = await (await request("/api/workflow-commands/build")).json() as {
    revision: number;
    defaultCommand: string[];
    timeoutMs: number;
  };
  assert.equal(unchanged.revision, 3, "rejected writes do not advance the catalog revision");
  assert.deepEqual(unchanged.defaultCommand, ["npm", "run", "build"]);
  assert.equal(unchanged.timeoutMs, WORKFLOW_COMMAND_TIMEOUT_MAX_MS);
});

test("a stale revision is refused with the current view, so neither window silently loses", async () => {
  const { request } = fixture();
  await request("/api/workflow-commands/lint", {
    method: "PUT",
    body: body({
      ...executionPolicy,
      expectedRevision: 1, defaultCommand: ["npm", "run", "lint"], overrides: [], maxRuns: 1,
    }),
  });
  const stale = await request("/api/workflow-commands/lint", {
    method: "PUT",
    body: body({
      ...executionPolicy,
      expectedRevision: 1, defaultCommand: ["eslint", "."], overrides: [], maxRuns: 1,
    }),
  });
  assert.equal(stale.status, 409);
  const refusal = await stale.json() as {
    code: string;
    current: { defaultCommand: string[]; revision: number };
  };
  assert.equal(refusal.code, "workflow_command_revision_conflict");
  // The refusal carries what is actually stored, which is what lets a surface offer "reload".
  assert.deepEqual(refusal.current.defaultCommand, ["npm", "run", "lint"]);
  assert.equal(refusal.current.revision, 2);
});

test("every invalid write is a visible refusal rather than a silently repaired one", async () => {
  const { request } = fixture();
  const refused = async (payload: unknown): Promise<number> =>
    (await request("/api/workflow-commands/build", { method: "PUT", body: body(payload) })).status;

  // A missing half is not a partial update: it would silently clear what it omitted.
  assert.equal(await refused({ expectedRevision: 1, defaultCommand: ["x"] }), 400);
  assert.equal(await refused({ expectedRevision: 1, overrides: [] }), 400);
  assert.equal(await refused({ defaultCommand: null, overrides: [], maxRuns: 1 }), 400);
  assert.equal(await refused({
    expectedRevision: 1, defaultCommand: null, overrides: [], maxRuns: 1,
  }), 400, "a complete CAS may not silently reset omitted policy fields");
  // Empty argv, over-long argument, too many arguments, empty path.
  assert.equal(await refused({ expectedRevision: 1, defaultCommand: [], overrides: [], maxRuns: 1 }), 400);
  assert.equal(
    await refused({ expectedRevision: 1, defaultCommand: ["x".repeat(5_000)], overrides: [], maxRuns: 1 }),
    400,
  );
  assert.equal(
    await refused({
      expectedRevision: 1,
      defaultCommand: Array.from({ length: WORKFLOW_LIMITS.checkCommandArgs + 1 }, () => "x"),
      overrides: [],
    }),
    400,
  );
  assert.equal(
    await refused({
      expectedRevision: 1,
      defaultCommand: null,
      maxRuns: 1,
      overrides: [{ repoRoot: "", command: ["npm"] }],
    }),
    400,
  );
  // Two commands for one repository: refused, never deduplicated. A caller who sent two is
  // otherwise never told which of them survived.
  assert.equal(
    await refused({
      expectedRevision: 1,
      defaultCommand: null,
      maxRuns: 1,
      overrides: [
        { repoRoot: "/repo", command: ["a"] },
        { repoRoot: "/repo", command: ["b"] },
      ],
    }),
    400,
  );
  // And nothing was written by any of them.
  const view = await (await request("/api/workflow-commands/build")).json() as {
    revision: number;
    defaultCommand: null;
  };
  assert.equal(view.revision, 1);
  assert.equal(view.defaultCommand, null);
});

test("ordinary override argv exceeding the total bound is refused before advancing the catalog", async () => {
  const { request } = fixture();
  const command = Array.from({ length: 5 }, () => "x".repeat(WORKFLOW_LIMITS.checkCommandArg));
  const response = await request("/api/workflow-commands/test", { method: "PUT", body: body({
    ...executionPolicy, expectedRevision: 1, defaultCommand: null, maxRuns: 1,
    overrides: [{ repoRoot: "/repo", command }],
  }) });
  assert.equal(response.status, 400);
  const current = await (await request("/api/workflow-commands/test")).json() as { revision: number; overrides: unknown[] };
  assert.equal(current.revision, 1);
  assert.deepEqual(current.overrides, []);
});

test("a catalog at its ceiling in non-ASCII characters is accepted, not refused unread", async () => {
  // The schema counts CHARACTERS - that is what `z.string().max()` measures - and the route's
  // body limit counts BYTES. A budget that conflated the two would refuse this payload with a
  // 413 before validation ever ran, which is the worst possible place to be wrong: the refusal
  // carries no field and no reason, so an operator sees a save that failed and has no way to
  // learn which of their values did it.
  //
  // Deliberately built at the REAL ceiling rather than near it: every path is the full
  // `checkRepoRoot`, every argv the full `checkCommandLength`, and the override list is the full
  // `commandOverrides`. A smaller payload would pass under a byte-vs-character bug too.
  const { request } = fixture();
  const wide = (count: number) => "中".repeat(count);
  // Four arguments rather than one: the per-argument ceiling and the joined ceiling are
  // separate bounds, and only an argv that respects both is the maximum this schema accepts.
  const widestArgv = () => Array.from({ length: 4 }, () => wide(WORKFLOW_LIMITS.checkCommandArg - 1));
  const overrides = Array.from({ length: WORKFLOW_LIMITS.commandOverrides }, (_, index) => ({
    // Unique per entry, because the schema refuses a repeated path - and the whole list has to
    // be legal for the size claim to mean anything.
    repoRoot: `${wide(WORKFLOW_LIMITS.checkRepoRoot - 8)}/${String(index).padStart(6, "0")}`,
    command: widestArgv(),
  }));
  const payload = {
    ...executionPolicy,
    expectedRevision: 1,
    defaultCommand: widestArgv(),
    overrides,
    maxRuns: 1,
  };
  // The claim, stated as an arithmetic fact before the assertion rests on it: this body is
  // multiple bytes per character, so a character-shaped ceiling is nowhere near it.
  const bytes = Buffer.byteLength(body(payload));
  assert.ok(
    bytes > (WORKFLOW_LIMITS.commandOverrides + 1)
      * (WORKFLOW_LIMITS.checkRepoRoot + WORKFLOW_LIMITS.checkCommandLength + 512),
    `the fixture must defeat a character-counted budget outright; it is ${bytes} bytes`,
  );

  const saved = await request("/api/workflow-commands/test", {
    method: "PUT",
    body: body(payload),
  });
  assert.equal(saved.status, 200, "a schema-valid catalog must not be refused before validation");
  const view = await saved.json() as { overrides: unknown[] };
  assert.equal(view.overrides.length, WORKFLOW_LIMITS.commandOverrides);

  // And it reads back whole. The store's own JSON byte ceiling counts bytes against a
  // character-bounded argv too, so the same confusion there would report the operator's
  // just-accepted command as an unreadable row and silently skip the gate.
  const reread = await (await request("/api/workflow-commands/test")).json() as {
    defaultCommand: string[];
    overrides: Array<{ command: string[] }>;
  };
  assert.deepEqual(reread.defaultCommand, payload.defaultCommand);
  assert.deepEqual(reread.overrides[0]?.command, overrides[0]!.command);
});

for (const method of ["PATCH", "PUT"]) {
  test(`${method} requires all three limits to repair a null retention container for the sweeper`, async () => {
    const { request } = fixture();
    const entry = APP_CONFIG_ENTRIES.workflows;
    db.prepare("UPDATE app_config SET value = ? WHERE key = ?").run(body({ retention: null }), entry.key);
    const save = (retention: object) => request("/api/workflows/config", { method, body: body({ retention }) });
    assert.equal(getWorkflowRetentionForSweep(), null);

    const ages = { rawEvidenceDays: 90, completedRunDays: 365 };
    const partial = await save(ages);
    assert.equal(partial.status, 409);
    assert.match((await partial.json()).error, /unreadable Workflow retention limits/i);
    assert.deepEqual(getAppConfig(entry), { retention: null });
    assert.equal(getWorkflowRetentionForSweep(), null);

    const limits = { ...ages, maxCompletedRuns: 1500 };
    const repaired = await save(limits);
    assert.equal(repaired.status, 200);
    assert.deepEqual((await repaired.json()).retention, limits);
    assert.deepEqual(getAppConfig(entry)?.retention, limits);
    assert.deepEqual(getWorkflowRetentionForSweep()?.limits, limits);
  });
}

test("PATCH refuses a stale retention repair after a policy switch with identical displayed limits", async t => {
  const { request } = fixture();
  const path = "/api/workflows/config";
  const entry = APP_CONFIG_ENTRIES.workflows;
  const damaged = { rawEvidenceDays: 90, completedRunDays: 365, maxCompletedRuns: -1 };
  setAppConfig(entry, { retention: damaged });
  const before = await (await request(path)).json();
  assert.equal(before.retentionMode, "age-only");
  assert.equal(before.retentionNeedsRepair, true);
  assert.deepEqual(before.retention, { ...damaged, maxCompletedRuns: 1000 });
  const repair = body({
    retention: before.retention,
    retentionRepairFrom: { mode: before.retentionMode, limits: before.retention },
  });

  const flag = { kind: "flag" as const, id: WORKFLOW_HISTORY_RETENTION_FLAG };
  t.after(() => { applyFeatureFlagIntent({ ...flag, enabled: true }); });
  assert.ok(applyFeatureFlagIntent({ ...flag, enabled: false }).ok);
  const afterSwitch = await (await request(path)).json();
  assert.equal(afterSwitch.retentionMode, "legacy");
  assert.deepEqual(afterSwitch.retention, before.retention);
  assert.equal(afterSwitch.retentionNeedsRepair, true);
  assert.equal(getWorkflowRetentionForSweep(), null);

  const refused = await request(path, { method: "PATCH", body: repair });
  assert.equal(refused.status, 409);
  assert.equal((await refused.json()).error, "Retention settings changed. Reload Workflow settings before repairing them.");
  assert.deepEqual(getAppConfig(entry)?.retention, damaged);
  assert.equal(getWorkflowRetentionForSweep(), null);
});

test("PATCH refuses a stale repair when a saved limit changes under the same policy while cleanup is paused", async () => {
  const { request } = fixture();
  const path = "/api/workflows/config";
  const entry = APP_CONFIG_ENTRIES.workflows;
  const damaged = { rawEvidenceDays: 90, completedRunDays: 365, maxCompletedRuns: -1 };
  setAppConfig(entry, { retention: damaged });
  const before = await (await request(path)).json();
  assert.equal(before.retentionNeedsRepair, true);
  assert.deepEqual(before.retention, { ...damaged, maxCompletedRuns: 1000 });
  const staleRepair = body({
    retention: before.retention,
    retentionRepairFrom: { mode: before.retentionMode, limits: before.retention },
  });

  const newer = { ...damaged, completedRunDays: 90 };
  setAppConfig(entry, { retention: newer });
  const current = await (await request(path)).json();
  assert.equal(current.retentionMode, before.retentionMode);
  assert.deepEqual(current.retention, { ...before.retention, completedRunDays: 90 });
  assert.equal(current.retentionNeedsRepair, true);
  assert.equal(getWorkflowRetentionForSweep(), null);

  const refused = await request(path, { method: "PATCH", body: staleRepair });
  assert.equal(refused.status, 409);
  assert.equal((await refused.json()).error, "Retention settings changed. Reload Workflow settings before repairing them.");
  assert.deepEqual(getAppConfig(entry)?.retention, newer);
  assert.equal(getWorkflowRetentionForSweep(), null);
});

test("repairing a damaged retention limit requires confirmation to reduce any active valid saved limit", async t => {
  const { request } = fixture();
  const path = "/api/workflows/config";
  const patch = (data: object) => request(path, { method: "PATCH", body: body(data) });
  const stored = { rawEvidenceDays: 90, completedRunDays: 365, maxCompletedRuns: -1 };
  setAppConfig(APP_CONFIG_ENTRIES.workflows, { retention: stored });
  const repair = { completedRunDays: 30, maxCompletedRuns: 1000 };
  assert.equal((await patch({ retention: repair })).status, 409);
  assert.equal((await request(path, { method: "PUT", body: body({ retention: { ...repair, rawEvidenceDays: 90 } }) })).status, 409);
  assert.deepEqual(getAppConfig(APP_CONFIG_ENTRIES.workflows)?.retention, stored);

  const current = (await (await request(path)).json()).retention;
  assert.deepEqual(current, { ...stored, maxCompletedRuns: 1000 });
  const proposed = { ...current, ...repair };
  const stale = { ...current, completedRunDays: 90 };
  assert.equal((await patch({ retention: repair, retentionConfirmation: { mode: "age-only", current: stale, proposed } })).status, 409);
  assert.equal((await patch({ retention: repair, retentionConfirmation: { mode: "age-only", current, proposed } })).status, 200);
  assert.deepEqual(getAppConfig(APP_CONFIG_ENTRIES.workflows)?.retention, proposed);

  // The same repair guard covers evidence age and the count floor when legacy mode is active.
  applyFeatureFlagIntent({ kind: "flag", id: WORKFLOW_HISTORY_RETENTION_FLAG, enabled: false });
  t.after(() => { applyFeatureFlagIntent({ kind: "flag", id: WORKFLOW_HISTORY_RETENTION_FLAG, enabled: true }); });
  for (const [damaged, reduction] of [
    [{ ...stored, completedRunDays: -1, maxCompletedRuns: 2000 }, { completedRunDays: 30, rawEvidenceDays: 30 }],
    [{ ...stored, rawEvidenceDays: -1, maxCompletedRuns: 2000 }, { rawEvidenceDays: 30, maxCompletedRuns: 1000 }],
  ] as const) {
    setAppConfig(APP_CONFIG_ENTRIES.workflows, { retention: damaged });
    assert.equal((await patch({ retention: reduction })).status, 409);
    assert.deepEqual(getAppConfig(APP_CONFIG_ENTRIES.workflows)?.retention, damaged);
  }
});

test("age-only PUT can reset the inactive newest-runs limit without confirmation", async () => {
  const { request } = fixture();
  setAppConfig(APP_CONFIG_ENTRIES.workflows, { retention: { maxCompletedRuns: 1200 } });
  const saved = await request("/api/workflows/config", { method: "PUT", body: body({ skipPassedJudges: false }) });
  assert.equal(saved.status, 200);
  assert.equal((await saved.json()).retention.maxCompletedRuns, 1000);
});

test("the compatibility PUT validates replacement limits and the inherited history duration", async () => {
  const { request } = fixture();
  const entry = APP_CONFIG_ENTRIES.workflows;
  const put = (config: object) => request("/api/workflows/config", { method: "PUT", body: body(config) });
  const paused = { rawEvidenceDays: -1, maxCompletedRuns: -1, completedRunDays: 75 };
  setAppConfig(entry, { retention: paused });
  assert.equal(getWorkflowRetentionForSweep(), null);
  for (const unrelated of [{ skipPassedJudges: false }, { skipPassedJudges: false, retention: {} }]) {
    const refused = await put(unrelated);
    assert.equal(refused.status, 409);
    assert.match((await refused.json()).error, /unreadable Workflow retention/i);
    assert.deepEqual(getAppConfig(entry)?.retention, paused);
    assert.equal(getWorkflowRetentionForSweep(), null);
  }
  assert.equal((await put({ retention: { rawEvidenceDays: 30, maxCompletedRuns: 1000 } })).status, 200);
  const replaced = { rawEvidenceDays: 30, maxCompletedRuns: 1000, completedRunDays: 75 };
  assert.deepEqual(getAppConfig(entry)?.retention, replaced);
  assert.deepEqual(getWorkflowRetentionForSweep()?.limits, replaced);

  const damaged = { ...replaced, rawEvidenceDays: 90, completedRunDays: -1 };
  setAppConfig(entry, { retention: damaged });
  const invalidHistory = await put({ retention: { rawEvidenceDays: 90 } });
  assert.equal(invalidHistory.status, 409);
  assert.match((await invalidHistory.json()).error, /unreadable Workflow retention/i);
  const shortening = await put({ retention: { completedRunDays: 75 } });
  assert.equal(shortening.status, 409);
  assert.match((await shortening.json()).error, /shorten/i);
  assert.deepEqual(getAppConfig(entry)?.retention, damaged);
  assert.equal((await put({ retention: { rawEvidenceDays: 90, completedRunDays: 75 } })).status, 200);
  assert.deepEqual(getWorkflowRetentionForSweep()?.limits, { ...replaced, rawEvidenceDays: 90 });
});

test("the compatibility PUT preserves omitted and explicit history durations across policy switches", async t => {
  const { request } = fixture();
  const put = (config: object) => request("/api/workflows/config", { method: "PUT", body: body(config) });
  const mode = (enabled: boolean) => applyFeatureFlagIntent({ kind: "flag", id: WORKFLOW_HISTORY_RETENTION_FLAG, enabled });
  t.after(() => { mode(true); });
  mode(false);
  const implicit = await put({ skipPassedJudges: false });
  assert.equal(implicit.status, 200);
  assert.equal((await implicit.json()).retention.completedRunDays, 180);
  assert.equal(getAppConfig(APP_CONFIG_ENTRIES.workflows)?.retention?.completedRunDays, undefined);
  mode(true);
  assert.equal((await (await request("/api/workflows/config")).json()).retention.completedRunDays, 30);
  assert.equal((await put({ retention: { completedRunDays: 75 } })).status, 200);
  assert.equal((await put({ retention: { rawEvidenceDays: 45 } })).status, 200);
  mode(false);
  assert.equal((await (await request("/api/workflows/config")).json()).retention.completedRunDays, 75);
  // The other limits still follow full replacement and its shortening check.
  assert.equal((await put({ skipPassedJudges: true })).status, 409);
  assert.equal(getAppConfig(APP_CONFIG_ENTRIES.workflows)?.retention?.completedRunDays, 75);
});

test("the legacy config route reads overrides out of the catalog and writes back into it", async () => {
  const { request, commands, registry } = fixture();
  setWorkflowPolicy({ liveEnabled: true, repoAllowlist: [] });

  // A global default first, through the catalog's own route.
  await request("/api/workflow-commands/test", {
    method: "PUT",
    body: body({
      ...executionPolicy,
      expectedRevision: 1, defaultCommand: ["npm", "test"], overrides: [], maxRuns: 1,
    }),
  });

  const emitted: string[] = [];
  registry.subscribe((event) => {
    if (event.type === "workflow_command_upsert") emitted.push(event.command.slot);
  });

  const saved = await request("/api/workflows/config", {
    method: "PUT",
    body: body({
      liveEnabled: true,
      repoAllowlist: ["/repo"],
      // Null rather than the shipped default: this fixture builds no workflow manager, and
      // the route refuses a dispatch default it cannot verify is published.
      kindWorkflowDefaults: { ship: null },
      checksEnabled: true,
      checkCommands: [
        { repoRoot: "/repo", slot: "typecheck", command: ["npm", "run", "typecheck"] },
        { repoRoot: "/repo", slot: "test", command: ["npm", "run", "test:ci"] },
      ],
    }),
  });
  assert.equal(saved.status, 200);
  const config = await saved.json() as {
    checksEnabled: boolean;
    checkCommands: Array<{ repoRoot: string; slot: string; command: string[] }>;
  };
  assert.equal(config.checksEnabled, true);
  // Projected in registry slot order, so the old field is deterministic rather than
  // dependent on how the request happened to be ordered.
  assert.deepEqual(config.checkCommands, [
    { repoRoot: "/repo", slot: "test", command: ["npm", "run", "test:ci"] },
    { repoRoot: "/repo", slot: "typecheck", command: ["npm", "run", "typecheck"] },
  ]);

  // The write landed in the CATALOG, and the global default it knows nothing about survived.
  assert.deepEqual(commands.get("test")?.defaultCommand, ["npm", "test"]);
  assert.deepEqual(commands.get("test")?.overrides, [
    { repoRoot: "/repo", command: ["npm", "run", "test:ci"] },
  ]);
  // Two slots moved, so two events - and only two: the untouched slots do not churn.
  assert.deepEqual(emitted.sort(), ["test", "typecheck"]);

  // A save that changes only a switch touches no slot and emits nothing more.
  emitted.length = 0;
  await request("/api/workflows/config", {
    method: "PUT",
    body: body({
      liveEnabled: false,
      repoAllowlist: ["/repo"],
      kindWorkflowDefaults: { ship: null },
      checksEnabled: true,
      checkCommands: config.checkCommands,
    }),
  });
  assert.deepEqual(emitted, []);

  // A shorter list is a removal, exactly as the old whole-object PUT always meant.
  await request("/api/workflows/config", {
    method: "PUT",
    body: body({
      liveEnabled: false,
      repoAllowlist: ["/repo"],
      kindWorkflowDefaults: { ship: null },
      checksEnabled: true,
    }),
  });
  assert.deepEqual(commands.get("typecheck")?.overrides, []);
  assert.deepEqual(commands.get("test")?.overrides, []);
  // ...and it still did not touch the global default, which the old form cannot see.
  assert.deepEqual(commands.get("test")?.defaultCommand, ["npm", "test"]);

  const read = await (await request("/api/workflows/config")).json() as {
    checkCommands: unknown[];
  };
  assert.deepEqual(read.checkCommands, [], "a default has no legacy row it could honestly fill");
});

test("a refused legacy write leaves neither policy nor catalog changed", async () => {
  const { request, commands } = fixture();
  setWorkflowPolicy({ liveEnabled: true, repoAllowlist: [] });
  const refused = await request("/api/workflows/config", {
    method: "PUT",
    body: body({
      liveEnabled: false,
      repoAllowlist: ["/repo"],
      kindWorkflowDefaults: { ship: null },
      checkCommands: [
        { repoRoot: "/repo", slot: "test", command: ["a"] },
        { repoRoot: "/repo", slot: "test", command: ["b"] },
      ],
    }),
  });
  assert.equal(refused.status, 400);
  assert.deepEqual(commands.get("test")?.overrides, []);
  const config = await (await request("/api/workflows/config")).json() as { liveEnabled: boolean };
  assert.equal(config.liveEnabled, true, "policy must not move when the command half is refused");
});

test("a legacy save that cannot persist policy rolls its commands back too", () => {
  // The old route's body is ONE object, and it now spans two owners over one database file:
  // the Command catalog and the `workflows` config blob. Committing the catalog while the
  // policy write failed would answer with a refusal over a change that had already happened -
  // and the operator, told the save failed, would reload to find half of it applied. The half
  // they can see is the half that decides which commands run.
  //
  // Driven at the manager rather than through HTTP because the failure being pinned is a
  // SQLite write error on the second half, which no request body can provoke. What matters is
  // that the rollback is the transaction's, not a compensating write the route remembers to make.
  const { commands, registry } = fixture();
  assert.equal(
    commands.replace("lint", {
      timeoutMs: null,
      onUnavailable: "skip",
      onBudgetExhausted: "skip",
      expectedRevision: 1,
      defaultCommand: null,
      maxRuns: 1,
      overrides: [{ repoRoot: "/repo", command: ["npm", "run", "lint"] }],
    }).ok,
    true,
  );
  const before = commands.get("lint")!;

  const emitted: string[] = [];
  registry.subscribe((event) => {
    if (event.type === "workflow_command_upsert") emitted.push(event.command.slot);
  });

  assert.throws(
    () =>
      commands.saveLegacyConfig(
        [{ slot: "lint", repoRoot: "/other", command: ["eslint", "."] }],
        () => {
          throw new Error("the policy write failed");
        },
      ),
    /the policy write failed/,
  );

  const after = commands.get("lint")!;
  assert.deepEqual(after.overrides, before.overrides, "the command half must be rolled back");
  assert.equal(after.revision, before.revision, "including the revision the rows were bumped to");
  assert.deepEqual(emitted, [], "and a rolled-back save publishes nothing to any window");

  // The same call succeeds once the policy write does, which is what proves the failure above
  // was the rollback and not the adapter simply never having written anything.
  let persisted = false;
  commands.saveLegacyConfig(
    [{ slot: "lint", repoRoot: "/other", command: ["eslint", "."] }],
    () => {
      persisted = true;
    },
  );
  assert.equal(persisted, true);
  assert.deepEqual(commands.get("lint")?.overrides, [
    { repoRoot: "/other", command: ["eslint", "."] },
  ]);
  assert.deepEqual(emitted, ["lint"]);
});

test("the catalog routes answer 503 rather than constructing a second owner", async () => {
  const app = buildApp({
    registry: new Registry(),
    reviews: null as never,
    tasks: null as never,
    queues: null as never,
  });
  const request = (path: string) => app.request(path, { headers: { host: "127.0.0.1:7317" } });
  assert.equal((await request("/api/workflow-commands")).status, 503);
  assert.equal((await request("/api/workflow-commands/test")).status, 503);
  // And the legacy read still answers, with an empty projection rather than a stale list.
  const config = await (await request("/api/workflows/config")).json() as { checkCommands: [] };
  assert.deepEqual(config.checkCommands, []);
});
