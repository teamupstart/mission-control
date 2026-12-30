import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { WORK_STREAMS_FLAG_ID } from "../src/shared/feature-flag-registry.ts";
import { FEATURE_FLAGS_DEFAULTS } from "../src/shared/feature-flags.ts";
import { dispatchForm, voiceForms } from "../src/shared/voice-form-targets.ts";
import {
  EMPTY_WORK_STREAM_DEFAULT_COUNTS,
  EMPTY_WORK_STREAM_SNAPSHOT,
  WORK_STREAM_COLORS,
  WORK_STREAM_PALETTE,
  type WorkStreamDetail,
  type WorkStreamSnapshot,
  type WorkStreamSummary,
} from "../src/shared/work-stream.ts";
import type { RestoringSession, Session, Task } from "../src/shared/types.ts";
import {
  missionRouteHash,
  parseMissionRoute,
} from "../src/web/workflows/useWorkflowRoute.ts";
import {
  WORK_STREAM_DEFAULT_FILTER,
  mergeWorkStreamPages,
  missingWorkStreamMarkerIds,
  resolveFleetWorkStreamFilter,
  restoringMatchesWorkStreamFilter,
  sessionMatchesWorkStreamFilter,
  taskMatchesWorkStreamFilter,
  type WorkStreamProbeEntry,
} from "../src/web/lib/work-streams-catalogue.ts";
import {
  EMPTY_DISPATCH_DRAFT,
  draftFromTask,
  draftsEqual,
  taskUpdatePatch,
} from "../src/web/lib/task-draft.ts";
import {
  EMPTY_BULK_DRAFT,
  bulkEditRequest,
  changedFieldCount,
} from "../src/web/lib/backlog-selection.ts";
import {
  buildEnsembleCreateInput,
  ensemblePreviewFingerprint,
  freshEnsembleDraft,
} from "../src/web/ensembles/dispatch/config.ts";
import { renderToStaticMarkup } from "react-dom/server";
import { createElement } from "react";
import { withOverlayHost } from "./helpers/overlay-host.ts";
import { WorkStreamCombobox } from "../src/web/components/work-streams/WorkStreamCombobox.tsx";
import { WorkStreamFormModal } from "../src/web/components/work-streams/WorkStreamFormModal.tsx";
import { WorkStreamRing } from "../src/web/components/work-streams/palette.tsx";
import { WorkStreamRail, orderWorkStreamRailLists } from "../src/web/components/work-streams/WorkStreamRail.tsx";
import { WorkStreamsPage } from "../src/web/components/work-streams/WorkStreamsPage.tsx";
import {
  resolveAsyncVoiceWorkStream,
  spokenDispatchWorkStream,
} from "../src/web/lib/voice-dispatch-selection.ts";
import { VoiceWorkStreamAmbiguityCard } from "../src/web/components/VoiceCardView.tsx";
import { validateWorkStreamName } from "../src/shared/work-stream.ts";
import { paletteRows, type PaletteStores } from "../src/web/lib/palette-index.ts";

const STREAM_A_ID = "ws_01JQ8A00000000000000000001";
const STREAM_B_ID = "ws_01JQ8A00000000000000000002";
const STREAM_ARCHIVED_ID = "ws_01JQ8A00000000000000000003";
const STREAM_OFFPAGE_ID = "ws_01JQ8A00000000000000000099";

function makeSummary(
  id: string,
  name: string,
  overrides: Partial<WorkStreamSummary> = {},
): WorkStreamSummary {
  return {
    id,
    name,
    color: "#e0714a",
    status: "open",
    firstTaskAt: null,
    createdAt: 1000,
    archivedAt: null,
    updatedAt: 1000,
    counts: { backlog: 0, active: 0, hibernated: 0, done: 0, failed: 0, cancelled: 0 },
    openSessions: 0,
    needsYou: 0,
    ...overrides,
  };
}

function makeTask(id: string, workStreamId: string | null = null, kind: Task["kind"] = "ship"): Task {
  return {
    id,
    repoRoot: "/repo/a",
    extraRepos: [],
    intent: "Do work",
    title: `Task ${id}`,
    kind,
    agent: "claude",
    status: "backlog",
    priority: null,
    labels: [],
    model: null,
    effort: null,
    advisorModel: null,
    personaId: null,
    callSign: null,
    workflowId: null,
    workStreamId,
    enabled: true,
    dependencies: [],
    backlogRank: 1,
    createdAt: 1000,
    updatedAt: 1000,
    completedAt: null,
    sessionId: null,
    branch: null,
    outcome: null,
    outcomeUrl: null,
    source: null,
    sourceClose: null,
    scheduleId: null,
    scheduleOccurrenceId: null,
    scheduledFor: null,
    ensemble: null,
    pipelineRun: null,
    pipelineCommissionId: null,
    repoPrs: [],
    claimWarnings: [],
    hibernation: null,
    planPolicy: null,
    grillFirst: null,
  } as unknown as Task;
}

test("route parsing and serialization round-trip #/fleet?stream=... and #/work-streams", () => {
  assert.deepEqual(parseMissionRoute(`#/fleet?stream=${STREAM_A_ID}`), {
    page: "fleet",
    stream: STREAM_A_ID,
  });
  assert.equal(
    missionRouteHash({ page: "fleet", stream: STREAM_A_ID }),
    `#/fleet?stream=${STREAM_A_ID}`,
  );
  assert.deepEqual(parseMissionRoute("#/fleet?stream=default"), {
    page: "fleet",
    stream: "default",
  });
  assert.equal(missionRouteHash({ page: "fleet", stream: "default" }), "#/fleet?stream=default");

  assert.deepEqual(parseMissionRoute("#/work-streams"), { page: "work-streams" });
  assert.equal(missionRouteHash({ page: "work-streams" }), "#/work-streams");
  assert.deepEqual(parseMissionRoute("#/work-streams?section=completed"), {
    page: "work-streams",
    section: "completed",
  });
  assert.equal(
    missionRouteHash({ page: "work-streams", section: "completed" }),
    "#/work-streams?section=completed",
  );
});

test("resolveFleetWorkStreamFilter handles pending, off-page probe, transient error, and archived/deleted fallbacks", () => {
  const openA = makeSummary(STREAM_A_ID, "Payments v2");
  const archivedC = makeSummary(STREAM_ARCHIVED_ID, "Old Launch", {
    status: "archived",
    archivedAt: 2000,
  });
  const snapshot: WorkStreamSnapshot = {
    ...EMPTY_WORK_STREAM_SNAPSHOT,
    open: [openA],
    archived: [archivedC],
    defaultCounts: EMPTY_WORK_STREAM_DEFAULT_COUNTS,
    totals: { open: 1, archived: 1 },
  };
  const emptyProbes = new Map<string, WorkStreamProbeEntry>();

  // Flag off always returns all.
  assert.deepEqual(
    resolveFleetWorkStreamFilter({
      streamParam: STREAM_A_ID,
      enabled: false,
      hasSnapshot: true,
      snapshot,
      openStreams: [openA],
      archivedStreams: [archivedC],
      probedDetails: emptyProbes,
    }),
    { kind: "all" },
  );

  // Before snapshot arrives, valid stream stays pending (no premature fallback).
  assert.deepEqual(
    resolveFleetWorkStreamFilter({
      streamParam: STREAM_A_ID,
      enabled: true,
      hasSnapshot: false,
      snapshot: null,
      openStreams: [],
      archivedStreams: [],
      probedDetails: emptyProbes,
    }),
    { kind: "pending", streamId: STREAM_A_ID, needsProbe: false },
  );

  // Known archived stream falls back cleanly with archived metadata.
  assert.deepEqual(
    resolveFleetWorkStreamFilter({
      streamParam: STREAM_ARCHIVED_ID,
      enabled: true,
      hasSnapshot: true,
      snapshot,
      openStreams: [openA],
      archivedStreams: [archivedC],
      probedDetails: emptyProbes,
    }),
    {
      kind: "fallback",
      reason: "archived",
      streamId: STREAM_ARCHIVED_ID,
      streamName: "Old Launch",
      streamColor: "#e0714a",
    },
  );

  // Off-page valid ws_ id requests a detail probe before deciding.
  assert.deepEqual(
    resolveFleetWorkStreamFilter({
      streamParam: STREAM_OFFPAGE_ID,
      enabled: true,
      hasSnapshot: true,
      snapshot,
      openStreams: [openA],
      archivedStreams: [archivedC],
      probedDetails: emptyProbes,
    }),
    { kind: "pending", streamId: STREAM_OFFPAGE_ID, needsProbe: true },
  );

  // Transient error stays pending (never rewrites URL on network hiccup).
  const errProbes = new Map<string, WorkStreamProbeEntry>([
    [STREAM_OFFPAGE_ID, { kind: "error", error: "network offline" }],
  ]);
  assert.deepEqual(
    resolveFleetWorkStreamFilter({
      streamParam: STREAM_OFFPAGE_ID,
      enabled: true,
      hasSnapshot: true,
      snapshot,
      openStreams: [openA],
      archivedStreams: [archivedC],
      probedDetails: errProbes,
    }),
    { kind: "pending", streamId: STREAM_OFFPAGE_ID, needsProbe: false, error: "network offline" },
  );

  // Confirmed 404 falls back to not_found.
  const notFoundProbes = new Map<string, WorkStreamProbeEntry>([
    [STREAM_OFFPAGE_ID, { kind: "not_found" }],
  ]);
  assert.deepEqual(
    resolveFleetWorkStreamFilter({
      streamParam: STREAM_OFFPAGE_ID,
      enabled: true,
      hasSnapshot: true,
      snapshot,
      openStreams: [openA],
      archivedStreams: [archivedC],
      probedDetails: notFoundProbes,
    }),
    { kind: "fallback", reason: "not_found", streamId: STREAM_OFFPAGE_ID },
  );

  // Malformed id falls back to not_found.
  assert.deepEqual(
    resolveFleetWorkStreamFilter({
      streamParam: "bogus-id",
      enabled: true,
      hasSnapshot: true,
      snapshot,
      openStreams: [openA],
      archivedStreams: [archivedC],
      probedDetails: emptyProbes,
    }),
    { kind: "fallback", reason: "not_found", streamId: "bogus-id" },
  );

  // Probed off-page open stream resolves directly with touchedRepos.
  const offpageStream = makeSummary(STREAM_OFFPAGE_ID, "Page 2 Stream");
  const foundDetail: WorkStreamDetail = {
    stream: offpageStream,
    touchedRepos: ["/repo/a", "/repo/b"],
    completion: {
      revision: "rev1",
      readiness: { ready: true, needsBacklogChoice: false, backlogCount: 0, openSessionCount: 0 },
      blockers: [],
      backlogTasks: [],
      openSessions: [],
      touchedRepos: ["/repo/a", "/repo/b"],
    },
  };
  const foundProbes = new Map<string, WorkStreamProbeEntry>([
    [STREAM_OFFPAGE_ID, { kind: "found", detail: foundDetail }],
  ]);
  assert.deepEqual(
    resolveFleetWorkStreamFilter({
      streamParam: STREAM_OFFPAGE_ID,
      enabled: true,
      hasSnapshot: true,
      snapshot,
      openStreams: [openA],
      archivedStreams: [archivedC],
      probedDetails: foundProbes,
    }),
    { kind: "stream", stream: offpageStream, touchedRepos: ["/repo/a", "/repo/b"] },
  );
});

test("fleet matching enforces resident exemption (D10) and restoring placeholder rules", () => {
  const taskA = makeTask("t-a", STREAM_A_ID);
  const taskDefault = makeTask("t-def", null);
  const taskResident = makeTask("t-res", null, "resident");
  const tasksById = new Map<string, Task>([
    [taskA.id, taskA],
    [taskDefault.id, taskDefault],
    [taskResident.id, taskResident],
  ]);

  assert.equal(taskMatchesWorkStreamFilter(taskA, STREAM_A_ID, false), true);
  assert.equal(taskMatchesWorkStreamFilter(taskDefault, STREAM_A_ID, false), false);
  assert.equal(taskMatchesWorkStreamFilter(taskDefault, WORK_STREAM_DEFAULT_FILTER, false), true);
  // Resident is always visible under every stream filter.
  assert.equal(taskMatchesWorkStreamFilter(taskResident, STREAM_A_ID, true), true);
  assert.equal(taskMatchesWorkStreamFilter(taskResident, WORK_STREAM_DEFAULT_FILTER, true), true);

  // Provisioning (dispatching) and failed-launch tasks follow work stream filtering while keeping residents exempt.
  const provisioningA: Task = { ...taskA, id: "t-prov-a", status: "dispatching" };
  const provisioningB: Task = { ...taskA, id: "t-prov-b", status: "dispatching", workStreamId: STREAM_B_ID };
  const provisioningRes: Task = { ...taskResident, id: "t-prov-res", status: "dispatching" };
  assert.equal(taskMatchesWorkStreamFilter(provisioningA, STREAM_A_ID, false), true);
  assert.equal(taskMatchesWorkStreamFilter(provisioningB, STREAM_A_ID, false), false);
  assert.equal(taskMatchesWorkStreamFilter(provisioningRes, STREAM_A_ID, true), true);

  // Off-page stream marker lookup collects only uncached, unprobed valid stream ids from sessions and backlog.
  const offPageTask = makeTask("t-off", STREAM_OFFPAGE_ID);
  const offPageSession = { id: "s-off", task: offPageTask } as unknown as Session;
  const loadedById = new Map<string, WorkStreamSummary>([
    [STREAM_A_ID, makeSummary(STREAM_A_ID, "Payments v2")],
  ]);
  const alreadyProbed = new Map<string, WorkStreamProbeEntry>([
    [STREAM_B_ID, { kind: "loading" }],
  ]);
  assert.deepEqual(
    missingWorkStreamMarkerIds(
      [offPageSession],
      new Map([[offPageTask.id, offPageTask]]),
      [taskA, taskDefault, makeTask("t-b", STREAM_B_ID), offPageTask],
      loadedById,
      alreadyProbed,
    ),
    [STREAM_OFFPAGE_ID],
  );

  const sessionA = { id: "s-a", task: taskA } as unknown as Session;
  const sessionRes = { id: "s-res", task: taskResident } as unknown as Session;
  assert.equal(sessionMatchesWorkStreamFilter(sessionA, tasksById, STREAM_A_ID, false), true);
  assert.equal(sessionMatchesWorkStreamFilter(sessionA, tasksById, STREAM_B_ID, false), false);
  assert.equal(sessionMatchesWorkStreamFilter(sessionRes, tasksById, STREAM_B_ID, true), true);

  const restoringA: RestoringSession = {
    id: "r-a",
    agent: "claude",
    name: "Restoring A",
    cwd: "/repo/a",
    repoRoot: "/repo/a",
    taskId: taskA.id,
    taskTitle: taskA.title,
    createdAt: 1000,
  };
  const restoringNoTask: RestoringSession = {
    ...restoringA,
    id: "r-none",
    taskId: null,
    taskTitle: null,
  };
  assert.equal(restoringMatchesWorkStreamFilter(restoringA, tasksById, STREAM_A_ID), true);
  assert.equal(restoringMatchesWorkStreamFilter(restoringA, tasksById, STREAM_B_ID), false);
  assert.equal(restoringMatchesWorkStreamFilter(restoringNoTask, tasksById, STREAM_A_ID), false);
  assert.equal(
    restoringMatchesWorkStreamFilter(restoringNoTask, tasksById, WORK_STREAM_DEFAULT_FILTER),
    true,
  );
});

test("mergeWorkStreamPages deduplicates across snapshot and paged results", () => {
  const a = makeSummary(STREAM_A_ID, "Alpha");
  const b = makeSummary(STREAM_B_ID, "Beta");
  const merged = mergeWorkStreamPages([a], [a, b]);
  assert.deepEqual(
    merged.map((s) => s.id),
    [STREAM_A_ID, STREAM_B_ID],
  );
});

test("DispatchDraft, taskUpdatePatch, BulkEditDraft, and Ensemble fingerprint carry workStreamId", () => {
  const task = makeTask("t1", STREAM_A_ID);
  const seeded = draftFromTask(task);
  assert.equal(seeded.workStreamId, STREAM_A_ID);
  assert.equal(taskUpdatePatch(task, seeded, task.intent), null);

  const moved = { ...seeded, workStreamId: STREAM_B_ID };
  assert.equal(draftsEqual(seeded, moved), false);
  assert.deepEqual(taskUpdatePatch(task, moved, task.intent), { workStreamId: STREAM_B_ID });

  const cleared = { ...seeded, workStreamId: null };
  assert.deepEqual(taskUpdatePatch(task, cleared, task.intent), { workStreamId: null });

  const bulk = { ...EMPTY_BULK_DRAFT, workStreamId: STREAM_A_ID };
  assert.equal(changedFieldCount(bulk), 1);
  assert.deepEqual(bulkEditRequest(["t1", "t2"], bulk), {
    taskIds: ["t1", "t2"],
    set: { workStreamId: STREAM_A_ID },
  });

  const ensDraft = freshEnsembleDraft();
  const inA = buildEnsembleCreateInput(
    { repoRoot: "/repo/a", title: "Race", workStreamId: STREAM_A_ID },
    "Fix bug",
    ensDraft,
  );
  const inB = buildEnsembleCreateInput(
    { repoRoot: "/repo/a", title: "Race", workStreamId: STREAM_B_ID },
    "Fix bug",
    ensDraft,
  );
  assert.equal(inA.workStreamId, STREAM_A_ID);
  assert.notEqual(ensemblePreviewFingerprint(inA), ensemblePreviewFingerprint(inB));
  assert.equal(EMPTY_DISPATCH_DRAFT.workStreamId, null);
});

test("spokenDispatchWorkStream resolves exact, ambiguous, default, and unknown spoken references locally", () => {
  const streams = [
    makeSummary(STREAM_A_ID, "Payments v2"),
    makeSummary(STREAM_B_ID, "Payments API"),
    makeSummary("ws_01JQ8A00000000000000000004", "Auth Refresh"),
  ];

  assert.deepEqual(
    spokenDispatchWorkStream("Payments v2", "fix checkout in Payments v2", streams),
    { kind: "match", stream: streams[0] },
  );

  const amb = spokenDispatchWorkStream("Payments", "put it in Payments", streams);
  assert.equal(amb?.kind, "ambiguous");
  if (amb?.kind === "ambiguous") {
    assert.deepEqual(
      amb.candidates.map((c) => c.id),
      [STREAM_A_ID, STREAM_B_ID],
    );
  }

  assert.deepEqual(
    spokenDispatchWorkStream(null, "reset work stream to default", streams),
    { kind: "default" },
  );
  assert.deepEqual(
    spokenDispatchWorkStream("default", "put it in default", streams),
    { kind: "default" },
  );
  assert.deepEqual(
    spokenDispatchWorkStream("Old Launch", "put it in Old Launch", streams),
    { kind: "unknown", spoken: "old launch" },
  );
  // Reference not spoken by operator is ignored.
  assert.equal(
    spokenDispatchWorkStream("Payments v2", "fix checkout", streams),
    undefined,
  );
});

test("dispatchForm.acceptsFields accepts both 6-field (flag off) and 7-field (flag on) snapshots", () => {
  const f = dispatchForm.fields;
  const core = [
    { id: "repository", ...f.repository, version: 1, value: "/repo/a", options: [{ id: "/repo/a", label: "a" }] },
    { id: "intent", ...f.intent, version: 1, value: "Fix bug" },
    { id: "kind", ...f.kind, version: 1, value: "ship", options: [{ id: "ship", label: "Ship" }] },
    { id: "labels", ...f.labels, version: 1, value: "" },
    { id: "model", ...f.model, version: 1, value: "claude: Default" },
    { id: "effort", ...f.effort, version: 1, value: "Inherited" },
  ];
  const actions = [{ id: "primary", label: "Dispatch now", operation: "dispatch", enabled: true }];
  assert.equal(voiceForms.accepts({ formId: "dispatch", version: 1, fields: core }, actions), true);
  assert.equal(
    voiceForms.accepts(
      {
        formId: "dispatch",
        version: 1,
        fields: [...core, { id: "work_stream", ...f.work_stream, version: 1, value: "Default" }],
      },
      actions,
    ),
    true,
  );
  // Reject unknown fields or duplicates.
  assert.equal(
    voiceForms.accepts(
      {
        formId: "dispatch",
        version: 1,
        fields: [...core, { id: "unknown", type: "text", label: "Unknown", required: false, version: 1, value: "" }],
      },
      actions,
    ),
    false,
  );
});

test("palette exposes Work streams page and New work stream only when work-streams flag is on", () => {
  const baseStores: PaletteStores = {
    workflows: [],
    runs: [],
    ensembles: [],
    personas: [],
    sessionActions: [],
    schedules: [],
    sessionNames: new Map(),
    residents: [],
    settingsBindings: new Map(),
    featureFlags: FEATURE_FLAGS_DEFAULTS,
  };
  const offRows = paletteRows({
    ...baseStores,
    featureFlags: {
      ...FEATURE_FLAGS_DEFAULTS,
      overrides: { ...FEATURE_FLAGS_DEFAULTS.overrides, [WORK_STREAMS_FLAG_ID]: false },
    },
  });
  assert.equal(offRows.some((r) => r.id === "page:work-streams"), false);
  assert.equal(offRows.some((r) => r.id === "command:new-work-stream"), false);

  const onRows = paletteRows({
    ...baseStores,
    featureFlags: FEATURE_FLAGS_DEFAULTS,
    workStreams: { open: 3, archived: 2 },
  });
  const pageRow = onRows.find((r) => r.id === "page:work-streams");
  assert.ok(pageRow);
  assert.equal(pageRow.title, "Work streams");
  assert.equal(pageRow.detail, "3 open, 2 completed");
  assert.deepEqual(pageRow.target, { kind: "route", route: { page: "work-streams" } });

  const cmdRow = onRows.find((r) => r.id === "command:new-work-stream");
  assert.ok(cmdRow);
  assert.equal(cmdRow.title, "New work stream…");
  assert.deepEqual(cmdRow.target, { kind: "new-work-stream" });
});

test("resolveAsyncVoiceWorkStream covers off-page match, page-load failure, stale generation, and archived warning", async () => {
  const offPage = makeSummary(STREAM_OFFPAGE_ID, "Global Search");
  const archived = makeSummary(STREAM_ARCHIVED_ID, "Old Launch", { status: "archived" });
  let currentGen = 1;

  // Off-page match returned from loadAllOpen resolves cleanly.
  const matched = await resolveAsyncVoiceWorkStream({
    reference: "Global Search",
    speech: "put this in Global Search",
    generation: 1,
    currentGeneration: () => currentGen,
    loadAllOpen: async () => ({ ok: true, streams: [makeSummary(STREAM_A_ID, "Payments v2"), offPage] }),
    archivedStreams: [archived],
  });
  assert.deepEqual(matched, { status: "apply", workStreamId: STREAM_OFFPAGE_ID, notice: null });

  // Page-load failure returns warning without mutating draft.
  const failed = await resolveAsyncVoiceWorkStream({
    reference: "Global Search",
    speech: "put this in Global Search",
    generation: 2,
    currentGeneration: () => 2,
    loadAllOpen: async () => ({ ok: false, error: "HTTP 500 loading open streams" }),
    archivedStreams: [archived],
  });
  assert.deepEqual(failed, {
    status: "notice",
    notice: { kind: "warning", message: "HTTP 500 loading open streams" },
  });

  // Delayed response arriving after a manual change or newer voice turn is dropped as stale.
  currentGen = 3;
  const stale = await resolveAsyncVoiceWorkStream({
    reference: "Global Search",
    speech: "put this in Global Search",
    generation: 3,
    currentGeneration: () => currentGen,
    loadAllOpen: async () => {
      currentGen = 4; // operator manually edited or issued a newer utterance while loading
      return { ok: true, streams: [offPage] };
    },
    archivedStreams: [archived],
  });
  assert.deepEqual(stale, { status: "stale" });

  // Archived stream warning leaves draft untouched - even when an open stream shares the same prefix,
  // and even when the archived stream lives on an off-page archived page beyond the loaded snapshot.
  const openSibling = makeSummary(STREAM_B_ID, "Old Launch v2");
  assert.deepEqual(
    spokenDispatchWorkStream("Old Launch", "put this in Old Launch", [openSibling], [archived]),
    { kind: "archived", stream: archived },
  );
  const archivedWarn = await resolveAsyncVoiceWorkStream({
    reference: "Old Launch",
    speech: "put this in Old Launch",
    generation: 5,
    currentGeneration: () => 5,
    loadAllOpen: async () => ({ ok: true, streams: [offPage, openSibling] }),
    loadAllArchived: async () => ({ ok: true, streams: [archived] }),
    archivedStreams: [], // not in initial page-1 snapshot; discovered only via loadAllArchived
  });
  assert.deepEqual(archivedWarn, {
    status: "notice",
    notice: { kind: "warning", message: "“Old Launch” is archived - draft unchanged." },
  });

  // Failure loading off-page archived streams surfaces a warning and refuses partial open matching.
  const archivedLoadFail = await resolveAsyncVoiceWorkStream({
    reference: "Old Launch",
    speech: "put this in Old Launch",
    generation: 6,
    currentGeneration: () => 6,
    loadAllOpen: async () => ({ ok: true, streams: [openSibling] }),
    loadAllArchived: async () => ({ ok: false, error: "HTTP 500 loading archived streams" }),
    archivedStreams: [],
  });
  assert.deepEqual(archivedLoadFail, {
    status: "notice",
    notice: { kind: "warning", message: "HTTP 500 loading archived streams" },
  });

  // Explicit spoken Default resolves locally without invoking loadAllOpen or loadAllArchived,
  // even when catalogue page loading would fail.
  let openCalls = 0;
  let archivedCalls = 0;
  const explicitDefault = await resolveAsyncVoiceWorkStream({
    reference: null,
    speech: "reset work stream to default",
    generation: 7,
    currentGeneration: () => 7,
    loadAllOpen: async () => {
      openCalls += 1;
      return { ok: false, error: "HTTP 500 loading open streams" };
    },
    loadAllArchived: async () => {
      archivedCalls += 1;
      return { ok: false, error: "HTTP 500 loading archived streams" };
    },
    archivedStreams: [],
  });
  assert.deepEqual(explicitDefault, { status: "apply", workStreamId: null, notice: null });
  assert.equal(openCalls, 0);
  assert.equal(archivedCalls, 0);
});

test("validateWorkStreamName enforces 1 to 48 character boundaries", () => {
  assert.equal(validateWorkStreamName("").ok, false);
  assert.equal(validateWorkStreamName("   ").ok, false);
  assert.deepEqual(validateWorkStreamName("A"), { ok: true, name: "A", nameKey: "a" });
  const exact48 = "X".repeat(48);
  assert.deepEqual(validateWorkStreamName(exact48), {
    ok: true,
    name: exact48,
    nameKey: exact48.toLowerCase(),
  });
  assert.equal(validateWorkStreamName("X".repeat(49)).ok, false);
});

test("VoiceWorkStreamAmbiguityCard renders VoiceCardView roster with active counts and Default No stream label", () => {
  const s1: WorkStreamSummary = { ...makeSummary(STREAM_A_ID, "Payments v2"), openSessions: 6 };
  const s2: WorkStreamSummary = { ...makeSummary(STREAM_B_ID, "Payments API"), openSessions: 1 };
  const html = renderToStaticMarkup(
    createElement(VoiceWorkStreamAmbiguityCard, {
      spoken: "payments",
      candidates: [s1, s2],
      onSelectStream: () => undefined,
      onSelectDefault: () => undefined,
      onCancel: () => undefined,
    }),
  );
  assert.match(html, /vc-card/);
  assert.match(html, /vc-candidates/);
  assert.match(html, /vc-roster/);
  assert.match(html, /Which work stream\?/);
  assert.match(html, /6 active/);
  assert.match(html, /1 active/);
  assert.match(html, /Default/);
  assert.match(html, /No stream/);
});

test("work stream read APIs reject malformed JSON on 2xx responses while preserving HTTP status fallback on errors", async () => {
  const { api } = await import("../src/web/lib/api.ts");
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = (async () =>
      new Response("not-json", { status: 200, headers: { "content-type": "text/plain" } })) as typeof fetch;

    const listBad = await api.listWorkStreams("open");
    assert.equal(listBad.ok, false);
    assert.ok(listBad.error.length > 0);

    const detailBad = await api.getWorkStreamDetail(STREAM_A_ID);
    assert.equal(detailBad.ok, false);
    assert.ok(detailBad.error.length > 0);

    const tasksBad = await api.listWorkStreamTasks(STREAM_A_ID);
    assert.equal(tasksBad.ok, false);
    assert.ok(tasksBad.error.length > 0);

    globalThis.fetch = (async () =>
      new Response("upstream gateway error", { status: 502 })) as typeof fetch;

    const listErr = await api.listWorkStreams("open");
    assert.deepEqual(listErr, { ok: false, error: "HTTP 502", status: 502 });

    const detailErr = await api.getWorkStreamDetail(STREAM_A_ID);
    assert.deepEqual(detailErr, { ok: false, error: "HTTP 502", status: 502, notFound: false });

    const tasksErr = await api.listWorkStreamTasks(STREAM_A_ID);
    assert.deepEqual(tasksErr, { ok: false, error: "HTTP 502", status: 502 });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("WorkStreamCombobox resolves off-page streams via streamsById and never renders Default for non-null ids", () => {
  const offPage = makeSummary(STREAM_B_ID, "Off-page Billing");
  const streamsById = new Map([[offPage.id, offPage]]);

  const resolvedHtml = renderToStaticMarkup(
    createElement(WorkStreamCombobox, {
      mode: "select",
      value: STREAM_B_ID,
      openStreams: [makeSummary(STREAM_A_ID, "Payments v2")],
      streamsById,
      totals: { open: 60, archived: 0 },
      hasMoreOpen: true,
      loadingMoreOpen: false,
      onLoadMoreOpen: () => undefined,
      onChange: () => undefined,
    }),
  );
  assert.match(resolvedHtml, /Off-page Billing/);
  assert.doesNotMatch(resolvedHtml, />Default</);

  const loadingHtml = renderToStaticMarkup(
    createElement(WorkStreamCombobox, {
      mode: "select",
      value: STREAM_B_ID,
      openStreams: [makeSummary(STREAM_A_ID, "Payments v2")],
      streamsById: new Map(),
      totals: { open: 60, archived: 0 },
      hasMoreOpen: true,
      loadingMoreOpen: false,
      onLoadMoreOpen: () => undefined,
      onChange: () => undefined,
    }),
  );
  assert.match(loadingHtml, /Loading stream…/);
  assert.doesNotMatch(loadingHtml, />Default</);

  const nullHtml = renderToStaticMarkup(
    createElement(WorkStreamCombobox, {
      mode: "select",
      value: null,
      openStreams: [makeSummary(STREAM_A_ID, "Payments v2")],
      streamsById,
      totals: { open: 60, archived: 0 },
      hasMoreOpen: false,
      loadingMoreOpen: false,
      onLoadMoreOpen: () => undefined,
      onChange: () => undefined,
    }),
  );
  assert.match(nullHtml, />Default</);
});

test("WorkStreamsPage and WorkStreamRail surface pagination load errors inline", () => {
  const pageHtml = renderToStaticMarkup(
    createElement(WorkStreamsPage, {
      openStreams: [makeSummary(STREAM_A_ID, "Payments v2")],
      archivedStreams: [],
      defaultCounts: EMPTY_WORK_STREAM_DEFAULT_COUNTS,
      totals: { open: 60, archived: 25 },
      hasMoreOpen: true,
      hasMoreArchived: true,
      loadingMoreOpen: false,
      loadingMoreArchived: false,
      openLoadError: "Open page failed",
      archivedLoadError: "Archived page failed",
      initialSection: "completed",
      getTouchedRepos: () => null,
      ensureStreamDetail: async () => null,
      onFilterStream: () => undefined,
      onCreateNew: () => undefined,
      onEditStream: () => undefined,
      onCompleteStream: () => undefined,
      onDeleteStream: () => undefined,
      onLoadMoreOpen: () => undefined,
      onLoadMoreArchived: () => undefined,
    }),
  );
  assert.match(pageHtml, /Open page failed/);
  assert.match(pageHtml, /Retry loading open streams/);
  assert.match(pageHtml, /Archived page failed/);
  assert.match(pageHtml, /Retry loading completed streams/);

  const railHtml = renderToStaticMarkup(
    createElement(WorkStreamRail, {
      activeFilter: "all",
      openStreams: [makeSummary(STREAM_A_ID, "Payments v2")],
      defaultCounts: EMPTY_WORK_STREAM_DEFAULT_COUNTS,
      totals: { open: 60, archived: 0 },
      totalSessions: 2,
      totalNeedsYou: 0,
      offPageNeedsYou: 0,
      hasMoreOpen: true,
      loadingMoreOpen: false,
      openLoadError: "Rail pagination failed",
      onSelectFilter: () => undefined,
      onOpenNew: () => undefined,
      onOpenManage: () => undefined,
      onLoadMoreOpen: () => undefined,
      onLoadAllOpen: () => undefined,
    }),
  );
  assert.match(railHtml, /Rail pagination failed/);
});

test("orderWorkStreamRailLists aligns visible rail slots with unfiltered flyout rows including over-cap active swap", () => {
  const streams = Array.from({ length: 10 }, (_, idx) =>
    makeSummary(`ws_01JQ8A000000000000000000${String(idx + 1).padStart(2, "0")}`, `Stream ${idx + 1}`),
  );

  // Under or at cap: rail and flyout share exact catalogue order.
  const underCap = orderWorkStreamRailLists(streams.slice(0, 5), streams[2]!.id);
  assert.deepEqual(
    underCap.railStreams.map((s) => s.name),
    ["Stream 1", "Stream 2", "Stream 3", "Stream 4", "Stream 5"],
  );
  assert.deepEqual(
    underCap.flyoutStreams.map((s) => s.name),
    ["Stream 1", "Stream 2", "Stream 3", "Stream 4", "Stream 5"],
  );

  // Over cap with All active: rail takes first 7, flyout keeps catalogue order.
  const overCapAll = orderWorkStreamRailLists(streams, "all");
  assert.deepEqual(
    overCapAll.railStreams.map((s) => s.name),
    ["Stream 1", "Stream 2", "Stream 3", "Stream 4", "Stream 5", "Stream 6", "Stream 7"],
  );
  assert.deepEqual(
    overCapAll.flyoutStreams.map((s) => s.name),
    streams.map((s) => s.name),
  );

  // Over cap with active stream beyond slot 7: both rail and unfiltered flyout place Stream 9 in slot 7,
  // followed by the remaining catalogue streams without dropping or duplicating any stream.
  const overCapSwapped = orderWorkStreamRailLists(streams, streams[8]!.id);
  assert.deepEqual(
    overCapSwapped.railStreams.map((s) => s.name),
    ["Stream 1", "Stream 2", "Stream 3", "Stream 4", "Stream 5", "Stream 6", "Stream 9"],
  );
  assert.deepEqual(
    overCapSwapped.flyoutStreams.map((s) => s.name),
    [
      "Stream 1",
      "Stream 2",
      "Stream 3",
      "Stream 4",
      "Stream 5",
      "Stream 6",
      "Stream 9",
      "Stream 7",
      "Stream 8",
      "Stream 10",
    ],
  );

  // Off-page active id not in openStreams falls back cleanly to first 7 / catalogue order.
  const offPageActive = orderWorkStreamRailLists(streams, STREAM_OFFPAGE_ID);
  assert.deepEqual(
    offPageActive.railStreams.map((s) => s.name),
    ["Stream 1", "Stream 2", "Stream 3", "Stream 4", "Stream 5", "Stream 6", "Stream 7"],
  );
  assert.deepEqual(
    offPageActive.flyoutStreams.map((s) => s.name),
    streams.map((s) => s.name),
  );

  // Static markup places the matching collapsed top bands and mirrors slot 7 in the flyout.
  const html = renderToStaticMarkup(
    createElement(WorkStreamRail, {
      activeFilter: streams[8]!.id,
      openStreams: streams,
      defaultCounts: EMPTY_WORK_STREAM_DEFAULT_COUNTS,
      totals: { open: 10, archived: 0 },
      totalSessions: 0,
      totalNeedsYou: 0,
      offPageNeedsYou: 0,
      hasMoreOpen: false,
      loadingMoreOpen: false,
      onSelectFilter: () => undefined,
      onOpenNew: () => undefined,
      onOpenManage: () => undefined,
      onLoadMoreOpen: () => undefined,
      onLoadAllOpen: () => undefined,
    }),
  );
  assert.match(html, /lc-rail-head/);
  assert.match(html, /Open work stream search/);
  const flyListStart = html.indexOf("lc-fly-list");
  assert.ok(flyListStart > 0);
  const flyListMarkup = html.slice(flyListStart);
  assert.ok(flyListMarkup.indexOf("Stream 9") < flyListMarkup.indexOf("Stream 7"));
});

test("WorkStreamFormModal colour radio group renders all 18 named swatches with theme tokens and roving tabIndex", () => {
  const html = renderToStaticMarkup(
    withOverlayHost(
      createElement(WorkStreamFormModal, {
        stream: null,
        onSaved: () => undefined,
        onClose: () => undefined,
      }),
    ),
  );
  const tabZero = html.match(/role="radio"[^>]*tabIndex="0"|role="radio"[^>]*tabindex="0"/g) ?? [];
  const tabNeg = html.match(/role="radio"[^>]*tabIndex="-1"|role="radio"[^>]*tabindex="-1"/g) ?? [];
  assert.equal(tabZero.length, 1);
  assert.equal(tabNeg.length, WORK_STREAM_COLORS.length - 1);
  for (const entry of WORK_STREAM_PALETTE) {
    assert.ok(html.includes(entry.name), `missing human-readable name ${entry.name}`);
    assert.ok(html.includes(`var(--ws-color-${entry.id}, ${entry.color})`), `missing theme token for ${entry.name}`);
  }
});

test("WorkStreamRing binds border color through .ws-ring var(--ws-c, var(--dim)) for theme-adaptive archived rings", () => {
  const styles = readFileSync(fileURLToPath(new URL("../src/web/styles.css", import.meta.url)), "utf8");
  const ringRule = /\.ws-ring\s*\{([^}]*)\}/.exec(styles);
  assert.ok(ringRule, ".ws-ring rule must exist in src/web/styles.css");
  assert.match(ringRule[1]!, /border:\s*1\.5px solid var\(--ws-c,\s*var\(--dim\)\);/);

  const coloredHtml = renderToStaticMarkup(createElement(WorkStreamRing, { color: "#22cc64", size: 8 }));
  assert.match(coloredHtml, /--ws-c:var\(--ws-color-emerald, #22cc64\)/);
  assert.doesNotMatch(coloredHtml, /border-color:/);

  const defaultHtml = renderToStaticMarkup(createElement(WorkStreamRing, { size: 8 }));
  assert.doesNotMatch(defaultHtml, /--ws-c:/);
});

test("work stream API requests always configure a deadline AbortSignal and report mutation timeouts safely", async () => {
  const { api } = await import("../src/web/lib/api.ts");
  const originalFetch = globalThis.fetch;
  const seenSignals: Array<AbortSignal | null | undefined> = [];
  try {
    globalThis.fetch = (async (_input, init) => {
      seenSignals.push(init?.signal);
      const err = new DOMException("Timed out", "TimeoutError");
      throw err;
    }) as typeof fetch;

    const readRes = await api.listWorkStreams("open");
    assert.equal(readRes.ok, false);
    assert.match(readRes.error, /timed out/i);

    const createRes = await api.createWorkStream({ name: "Payments", color: "#19b3b8" });
    assert.equal(createRes.ok, false);
    assert.match(createRes.error, /check current work streams before retrying/i);

    assert.equal(seenSignals.length, 2);
    assert.ok(seenSignals[0] instanceof AbortSignal);
    assert.ok(seenSignals[1] instanceof AbortSignal);

    // Timeout while consuming a 200 mutation response body must preserve the check-before-retry warning.
    globalThis.fetch = (async () =>
      ({
        ok: true,
        status: 200,
        json: async () => {
          throw new DOMException("Body aborted", "AbortError");
        },
      }) as unknown as Response) as typeof fetch;
    const bodyTimeout = await api.createWorkStream({ name: "Payments", color: "#19b3b8" });
    assert.equal(bodyTimeout.ok, false);
    assert.match(bodyTimeout.error, /check current work streams before retrying/i);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
