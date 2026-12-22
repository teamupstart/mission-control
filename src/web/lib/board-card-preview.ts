import type { PipelineRun } from "@shared/pipeline.ts";
import type { Session } from "@shared/types.ts";
import type { WorkflowRunSummary } from "@shared/workflow.ts";
import type { ResidentSessionMark } from "../residents/marker.ts";

/**
 * The session the Board card panel's preview draws, and the only session fixture in
 * `src/web`.
 *
 * The panel mounts the REAL `SessionTile` against this rather than a hand-drawn mock. A
 * mock would be a second source of truth for what a card looks like, which is the thing
 * this whole feature exists to avoid - and it would drift the first time the tile changed.
 *
 * The one hard constraint on this object: it must populate EVERY item in
 * `DISPLAY_ITEMS` with `group: "card"`. An item the fixture leaves empty draws nothing
 * whether it is checked or not, which reads as a broken checkbox rather than as an empty
 * session. `test/board-card-items.test.ts` holds this to account.
 *
 * There is no fixture in `test/helpers/session-fixture.ts` to share: that file is under
 * `test/` and the web bundle cannot import it. The Tour spotlights real tiles rather than
 * a fixture, and demo mode seeds a fleet in the daemon rather than in the browser.
 */

/** A path long enough to show why the card prints the leaf and puts the rest on hover. */
const PREVIEW_CWD = "/Users/you/.mission-control/worktrees/mission-control-3/parser-fix";

/** The fixture session's stable id, so the run below can name it without a cycle. */
const PREVIEW_SESSION_ID = "board-card-preview";

/** Sample named stream for the Board card preview when the `work-streams` flag is enabled (View 21). */
export const PREVIEW_WORK_STREAM = {
  name: "Payments v2",
  color: "#e0714a",
} as const;

/**
 * The fixture, stamped against a clock.
 *
 * `now` is a parameter rather than a `Date.now()` inside, because "last seen" is one of the
 * items being previewed and it has to read as a plausible recent moment rather than as
 * fifty-six years ago. The caller memoises one stamp for the life of the panel, so the
 * preview does not tick while the operator reads the checklist beside it.
 */
export function previewSession(now: number): Session {
  return {
    id: PREVIEW_SESSION_ID,
    agent: "claude",
    runtime: "terminal",
    foremanInvite: "dispatch",
    name: "Fix the parser",
    nameSource: "tmux",
    // Working, instrumented and with an `activity` string, which is what `liveActivity`
    // requires before the ticker draws at all.
    state: "working",
    cwd: PREVIEW_CWD,
    gitBranch: "mission/fix-the-parser",
    gitRoot: null,
    repoRoot: null,
    pid: 0,
    tty: null,
    permissionMode: "acceptEdits",
    terminals: [],
    agentSessionId: null,
    transcriptPath: null,
    instrumented: true,
    stateConfirmed: true,
    hooksSeen: true,
    activity: "editing Parser.ts",
    startedAt: null,
    firstSeen: 0,
    lastSeen: 0,
    lastActivity: now - 42_000,
    pendingReviews: 0,
    openQuestions: 0,
    // A task, so the Task type picker governs something the preview can draw. Named after
    // the session the way a dispatch names one, so the card's task pill stays silent and
    // the kind mark is the only thing the task adds.
    task: {
      id: "board-card-preview-task",
      title: "Fix the parser",
      fullTitle: "Fix the parser",
      kind: "ship",
      workflowId: null,
      status: "running",
      outcome: null,
      outcomeUrl: null,
      pipelineRun: null,
      scheduleId: null,
      scheduleOccurrenceId: null,
      scheduledFor: null,
      ensemble: null,
      repoPrs: [],
    },
    prUrl: null,
    prNumber: null,
    prState: null,
    prChecks: null,
    meta: {
      model: "Sonnet 4.5",
      modelId: "claude-sonnet-4-5",
      longContext: false,
      thinkingLevel: "high",
      thinkingEnabled: true,
      contextPct: 46,
      contextTokens: 92_000,
      contextWindow: 200_000,
      source: "statusline",
      updatedAt: 0,
    },
    // False, so the effort chip renders its read-only form rather than offering a picker
    // that would post a level to a session that does not exist.
    effortBaselineReady: false,
    pendingEffort: null,
    note: null,
    cost: {
      costUsd: 2.4,
      basis: "api-equivalent",
      pricingModels: ["claude-sonnet-4-5"],
      pricingVersions: [],
      input: 48_000,
      output: 6_200,
      cacheRead: 210_000,
      cacheWrite: 12_000,
      updatedAt: 0,
    },
    goal: {
      text: "Make the parser accept trailing commas",
      source: "model",
      updatedAt: 0,
    },
    queue: null,
    // A blocker, so each of the five blocker card items governs something the preview draws.
    blocker: {
      id: "board-card-preview-blocker",
      kind: "question",
      reason: "Needs the audit-log retention window",
      waitingOn: "Dana (platform)",
      resumeWhen: "Platform answers with a retention window",
      details: null,
      referenceUrl: "https://example.com/threads/8812",
      startedAt: now - 3 * 3_600_000,
      updatedAt: now - 3 * 3_600_000,
      checkedAt: null,
      reply: { flaggedAt: now - 600_000, flaggedBy: "operator", note: null, referenceUrl: null },
    },
    // A session stands on a blocker OR a declared wait, never both, so the preview shows none.
    awaiting: null,
    pendingTurns: [],
    orphanedQueue: null,
    inspector: null,
    // A correlation, so the `Pipeline phases` checkbox governs something the preview can
    // draw. The three coordinates have to match `PREVIEW_PIPELINE_RUN` below exactly: the
    // card joins them through `pipelineRunKeyOf`, and a fixture whose link and run disagreed
    // would preview an item as permanently absent - which reads as a dead checkbox.
    pipeline: {
      provider: "ai-conductor",
      repoRoot: PREVIEW_REPO_ROOT,
      slug: PREVIEW_SLUG,
      step: "stories",
    },
    paneDialog: null,
    // Background agents, so the Background sub-agents picker governs something the preview
    // draws: sub-cards under the card, or a chip in its flags. The plan's own sample - two
    // running, one finished a minute ago - so both treatments show every state they mark.
    subagents: {
      agents: [
        {
          id: "board-card-preview-agent-map",
          type: "Explore",
          description: "Map every offset-pagination call site",
          state: "running",
          startedAt: now - 134_000,
          endedAt: null,
          toolUses: 18,
          tokens: 41_000,
          lastTool: "Grep",
          summary: null,
          launchTurnId: null,
        },
        {
          id: "board-card-preview-agent-billing",
          type: "general-purpose",
          description: "Convert billing report queries",
          state: "running",
          startedAt: now - 48_000,
          endedAt: null,
          toolUses: 6,
          tokens: 12_000,
          lastTool: "Edit",
          summary: null,
          launchTurnId: null,
        },
        {
          id: "board-card-preview-agent-contracts",
          type: "Explore",
          description: "Find contract tests for /ledger",
          state: "completed",
          startedAt: now - 125_000,
          endedAt: now - 60_000,
          toolUses: 9,
          tokens: 22_000,
          lastTool: null,
          summary: null,
          launchTurnId: null,
        },
      ],
      finishedFolded: 0,
    },
  };
}

/** The repository and feature the preview's correlation and run both name. */
const PREVIEW_REPO_ROOT = "/Users/you/code/mission-control";
const PREVIEW_SLUG = "parser-trailing-commas";

/**
 * The run the preview's phase meter is drawn from.
 *
 * A whole `PipelineRun` rather than a summary, because that is what the meter folds - and
 * unlike the workflow run above there is nothing to fetch, so no request is implied. The step
 * list is deliberately NOT the frozen table's full 22: it is a plausible mid-DECIDE state with
 * every phase represented, which is what makes all five segments say something different -
 * two finished, one running and part-filled, two pending. A fixture where every phase looked
 * alike would preview the checkbox honestly and the FEATURE dishonestly.
 *
 * Two skips on purpose, and they preview two different things. UNDERSTAND's single step is
 * skipped, so that phase finishes DEGRADED and wears the hatch - the mark that tells "done"
 * from "done, 1 skipped" apart, which is the part of this design a reader is most likely to
 * take for a rendering artefact. DECIDE's skip is mid-phase, so it previews the struck-through
 * row inside a popover instead.
 */
export const PREVIEW_PIPELINE_RUN: PipelineRun = {
  provider: "ai-conductor",
  repoRoot: PREVIEW_REPO_ROOT,
  slug: PREVIEW_SLUG,
  worktree: PREVIEW_CWD,
  tier: "M",
  track: "product",
  steps: [
    { name: "worktree", state: "done" },
    { name: "memory", state: "skipped" },
    { name: "explore", state: "done" },
    { name: "complexity", state: "done" },
    { name: "prd", state: "done" },
    { name: "architecture_diagram", state: "skipped" },
    { name: "architecture_review", state: "done" },
    { name: "stories", state: "in_progress" },
    { name: "conflict_check", state: "pending" },
    { name: "plan", state: "pending" },
    { name: "acceptance_specs", state: "pending" },
    { name: "build", state: "pending" },
    { name: "test_suite", state: "pending" },
    { name: "retro", state: "pending" },
    { name: "finish", state: "pending" },
  ],
  lastStep: "stories",
  halt: null,
  group: "building",
  prUrl: null,
  costTokens: null,
  updatedAt: 0,
};

/**
 * The run the preview's workflow panel is drawn from.
 *
 * A SUMMARY, and there is no run behind it - which is why the preview passes
 * `workflowStageDetail="summary"` and the panel draws its own settled placeholder from
 * these fields: the workflow's name, version, run state and round, over the disclosure
 * control. That is the shape the `Workflow` checkbox governs, drawn by the real component,
 * and it costs no request. Letting it fetch instead would GET an id the daemon can only
 * 404, every time an operator opens Settings, to arrive at the same placeholder.
 *
 * Preferred over the two alternatives. Drawing a mock ladder here would be the second
 * source of truth this feature exists to remove, and threading a fabricated
 * `WorkflowRunDetail` into the panel would mean inventing a whole run's stages, personas
 * and deliveries to decorate a preview.
 */
export const PREVIEW_WORKFLOW_RUN: WorkflowRunSummary = {
  id: "board-card-preview-run",
  bindingId: "board-card-preview-binding",
  workflowId: "board-card-preview-workflow",
  workflowName: "No-Mistakes Review",
  workflowVersion: 4,
  sessionId: PREVIEW_SESSION_ID,
  noteKey: "board-card-preview-note",
  status: "running",
  phase: "review",
  round: 3,
  maxRepairRounds: 5,
  activePersonaNames: ["Inspector"],
  failedPersonaCount: 0,
  bypassedPersonaReview: false,
  gate: "none",
  gatePrNumber: null,
  gateHeadShort: null,
  reviewPosture: null,
  uncertainDeliveryCount: 0,
  refusedDeliveryCount: 0,
  updatedAt: 0,
};

/**
 * The preview card as a resident, so the Resident marker checkbox visibly governs something.
 * The name and label are the plan's own example; the preview has no run behind it.
 */
export const PREVIEW_RESIDENT: ResidentSessionMark = {
  runId: "board-card-preview-resident-run",
  taskId: "board-card-preview-resident-task",
  profileId: "board-card-preview-resident",
  name: "Triage Bot",
  personaName: "Fleet Triage",
  colorId: "cyan",
  label: "TRI",
  pin: true,
  revision: 1,
  changedTo: null,
  controlOtherSessions: false,
};

export const PREVIEW_RESIDENT_WITH_CALL_SIGN: ResidentSessionMark = {
  ...PREVIEW_RESIDENT,
  listeningTitle: '"Scout"',
};

/**
 * The call sign the Display panel's second preview card draws beside its title, as an
 * Always-on card would, in whichever Call sign style is chosen. A dictionary name, so the
 * picture shows the kind of name a dispatched task is given.
 */
export const PREVIEW_CALL_SIGN = "Juniper";
