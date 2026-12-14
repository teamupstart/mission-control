import { z } from "zod";

import { HOME_DISPATCH_PR_STATES, HOME_DISPATCH_STAGE_TONES, InboxStateSchema } from "./home-dispatch.ts";
import { RESIDENT_ROSTER_STATUSES } from "./home-dispatch-resident-profiles.ts";
import { AGENT_TYPES, TASK_KINDS } from "./types.ts";

/**
 * Wire contracts for Mission Control in the Herdr app: the session tree its panels draw
 * (`GET /dispatch/herdr/tree`), the panels' answers (`POST /dispatch/herdr/answers`), the text a
 * request is read by (`GET /dispatch/herdr/requests/:reviewId`) and opening a session
 * (`POST /dispatch/herdr/sessions/:id/open`). `mctl herdr` prints these answers verbatim, so the
 * daemon, `mctl` and the panels parse one shape.
 *
 * Status words are the Herdr app's own (`working`, `blocked`, `done`, `idle`), so a panel colours a
 * row with the theme's colour of the same name and never translates.
 * Browser safe: no `node:` imports.
 */

/** The label every Herdr app terminal Mission Control opens for a session carries: its session id. */
export const MC_SESSION_LABEL = "mc.session";

/** The longest a tree request with `since` waits for a change before answering unchanged. */
export const HERDR_TREE_WAIT_MS = 50_000;

export const HERDR_TREE_STATUSES = ["working", "blocked", "done", "idle"] as const;
export const HerdrTreeStatusSchema = z.enum(HERDR_TREE_STATUSES);
export type HerdrTreeStatus = z.infer<typeof HerdrTreeStatusSchema>;

/** One session under a task: the worker, a reviewer, an ensemble member. */
export const HerdrTreeSessionSchema = z.object({
  id: z.string().min(1),
  /** What the session is to its task: "worker", "inspector", a persona's name. */
  label: z.string(),
  /** What it is doing now, the row's second line. */
  line: z.string(),
  status: HerdrTreeStatusSchema,
  /**
   * How a panel shows it, at most one of the two: `terminal`, its own Herdr app terminal, which a
   * panel focuses where it runs (`pane.focus`); else `argv`, what a new terminal runs to show it
   * (another multiplexer's attach command, by absolute path). Both null when neither can, which is
   * a session with no terminal to show, an ended one included.
   */
  terminal: z.string().min(1).nullable(),
  argv: z.array(z.string()).min(1).nullable(),
});
export type HerdrTreeSession = z.infer<typeof HerdrTreeSessionSchema>;

/**
 * The word at the right end of a Sessions row, and the section the row sits in: what the task is
 * doing now. What waits on the person keeps its own word and sits in Needs you.
 */
export const HERDR_TASK_LABELS = ["Running", "Ready", "Backlog", "Needs you", "Blocked", "Failed"] as const;
export const HerdrTaskLabelSchema = z.enum(HERDR_TASK_LABELS);
export type HerdrTaskLabel = z.infer<typeof HerdrTaskLabelSchema>;

/** One member of a stage (a reviewer, a check, a session action), as the stage overlay lists it. */
export const HerdrTreeStepSchema = z.object({
  name: z.string(),
  tone: z.enum(HOME_DISPATCH_STAGE_TONES),
  /** The status in words: "Passed", "Running", "Carried from round 1". */
  label: z.string(),
  /** Why it was skipped or needs more context, or null when the label says it all. */
  reason: z.string().nullable(),
});
export type HerdrTreeStep = z.infer<typeof HerdrTreeStepSchema>;

/** One pull request a task opened, as a Sessions row lists it. */
export const HerdrTreePullRequestSchema = z.object({
  number: z.number().int().nonnegative(),
  url: z.string(),
  /** The repository's short name; empty when the task has no repository. */
  repo: z.string(),
  /** Null while unknown (a daemon too old to say, or a URL the task only finished with). */
  state: z.enum(HOME_DISPATCH_PR_STATES).nullable(),
  /** The CI rollup while the pull request is open, else null. */
  checks: z.enum(["pending", "passing", "failing"]).nullable(),
});
export type HerdrTreePullRequest = z.infer<typeof HerdrTreePullRequestSchema>;

/**
 * Where an after-work run is in its repair budget: round 1 is the first submission, and a run has
 * at most `total` rounds (its repair rounds plus the first). `current` is 0 before the first.
 */
export const HerdrTreeRoundsSchema = z.object({
  current: z.number().int().nonnegative(),
  total: z.number().int().positive(),
});
export type HerdrTreeRounds = z.infer<typeof HerdrTreeRoundsSchema>;

/** One stage of a task's after-work run, as the row's pipeline draws it. */
export const HerdrTreeStageSchema = z.object({
  name: z.string(),
  /** The dashboard stage meter's tone: `stopped` is a stage carried from an earlier round. */
  tone: z.enum(HOME_DISPATCH_STAGE_TONES),
  /** Whether the run is on this stage now. */
  current: z.boolean(),
  /** The stage's members in order; empty when the daemon is too old to send them. */
  steps: z.array(HerdrTreeStepSchema),
});
export type HerdrTreeStage = z.infer<typeof HerdrTreeStageSchema>;

export const HerdrTreeTaskSchema = z.object({
  id: z.string().min(1),
  title: z.string(),
  /** What the task is and runs on: its kind, its agent, its model. */
  line: z.string(),
  /** Its after-work Workflow by name and, once work has been sent back, the repair round. */
  afterWork: z.string(),
  /** The after-work run's stages in order; empty until a run with a stage list starts. */
  stages: z.array(HerdrTreeStageSchema),
  /** The after-work Workflow's name, or null when the task has no run. */
  workflow: z.string().nullable(),
  /** The run's repair rounds, or null when the task has no run. */
  rounds: HerdrTreeRoundsSchema.nullable(),
  /** Every pull request the task opened, the primary repository's first. */
  prs: z.array(HerdrTreePullRequestSchema),
  label: HerdrTaskLabelSchema,
  /** The label's colour, in the Herdr app's status words. */
  status: HerdrTreeStatusSchema,
  /** The inbox's own state. */
  state: InboxStateSchema,
  /** When the task last changed, in epoch milliseconds, for the row's age and its order. */
  changedAt: z.number(),
  /** The branch its first live session works on, or null before one has reported it. */
  branch: z.string().nullable(),
  /** The harness that runs it, which picks the row's icon. */
  agent: z.enum(AGENT_TYPES),
  /** What the task has cost so far, or null before the daemon reports it. */
  costUsd: z.number().nullable(),
  /** When it was dispatched, or null before then. A panel reads the elapsed time from it, so the tree itself does not change as the clock does. */
  startedAt: z.number().nullable(),
  sessions: z.array(HerdrTreeSessionSchema),
});
export type HerdrTreeTask = z.infer<typeof HerdrTreeTaskSchema>;

/** A repository and its tasks, or the residents group (`kind: "residents"`). */
export const HerdrTreeGroupSchema = z.object({
  kind: z.enum(["repo", "residents", "other"]),
  /** Stable across answers, so a panel keeps a group's fold. */
  id: z.string().min(1),
  name: z.string(),
  /** A repository group's root, which a panel sorts first when its pane works there. */
  root: z.string().nullable(),
  tasks: z.array(HerdrTreeTaskSchema),
});
export type HerdrTreeGroup = z.infer<typeof HerdrTreeGroupSchema>;

/**
 * What a Needs you row offers inline, by what settles it: a `question` (its options, and text when
 * it takes text), a managed `plan` (Approve at `revisionHash`, Request changes), a `review` of a
 * plan or a diff (Approve at `revisionHash`, Request changes), or `dashboard`, which only the
 * dashboard can settle.
 */
export const HERDR_REQUEST_KINDS = ["question", "plan", "review", "dashboard"] as const;
export const HerdrTreeRequestSchema = z.object({
  reviewId: z.string().min(1),
  kind: z.enum(HERDR_REQUEST_KINDS),
  /** The question asked, or what the request is called. */
  question: z.string().nullable(),
  options: z.array(z.string()),
  allowsText: z.boolean(),
  /** The revision an approval names, so a plan changed since it was read is refused. */
  revisionHash: z.string().nullable(),
  /** The first lines of a plan or a diff. */
  summary: z.string().nullable(),
  /** When the request was asked, in epoch milliseconds: what "oldest waiting first" orders by. */
  waitingSince: z.number(),
});
export type HerdrTreeRequest = z.infer<typeof HerdrTreeRequestSchema>;

/** One Needs you row: an item waiting on the operator, in the inbox's own order. */
export const HerdrTreeNeedSchema = z.object({
  taskId: z.string().min(1),
  /** Changes whenever the request does, so a toast keyed by it fires once per request. */
  revision: z.string().min(1),
  title: z.string(),
  line: z.string(),
  /** Where the request is answered on the dashboard, when the inbox names a page for it. */
  link: z.string().nullable(),
  /**
   * Whether the daemon marks this row for a toast and a sound: it is a decision a person owes
   * (a request is present), not a blocked or failed task that only needs a look.
   */
  alert: z.boolean(),
  /** The task's repository, which a panel sorts first when its pane works there. */
  repoRoot: z.string().nullable(),
  /** What the row offers inline; null when the item waits on no request a panel can name. */
  request: HerdrTreeRequestSchema.nullable(),
});
export type HerdrTreeNeed = z.infer<typeof HerdrTreeNeedSchema>;

/** A resident worker: a long-lived agent with a name, shown in the Sessions panel's Residents tab. */
export const HerdrTreeResidentSchema = z.object({
  id: z.string().min(1),
  name: z.string(),
  /** The harness, which picks the row's icon; a harness the panel has no icon for gets a dot. */
  agent: z.string(),
  model: z.string().nullable(),
  /** The roster's status: a live run is `running`, `standing-by` until its next wake, or `paused`. */
  status: z.enum(RESIDENT_ROSTER_STATUSES),
  /** When a looping resident next wakes, in epoch milliseconds. */
  nextWakeAt: z.number().nullable(),
});
export type HerdrTreeResident = z.infer<typeof HerdrTreeResidentSchema>;

export const HerdrTreeSchema = z.object({
  /** Increases whenever anything in the tree changed. A daemon restart starts it over. */
  seq: z.number().int().nonnegative(),
  needsYou: z.array(HerdrTreeNeedSchema),
  groups: z.array(HerdrTreeGroupSchema),
  /** The resident workers, for the Residents tab. Absent from an older daemon's answer. */
  residents: z.array(HerdrTreeResidentSchema).default([]),
  /** Whether the daemon can launch a resident (`mctl resident start`). An older daemon cannot. */
  canStartResidents: z.boolean().default(true),
  /** The dashboard's address, which a request's link (a dashboard path) is opened against. */
  dashboardUrl: z.string().min(1),
});
export type HerdrTree = z.infer<typeof HerdrTreeSchema>;

export const HerdrTreeQuerySchema = z.object({
  since: z.coerce.number().int().nonnegative().optional(),
});

/** What opening a session did: focused a terminal already showing it, or opened one. */
export const HerdrOpenResultSchema = z.discriminatedUnion("ok", [
  z.object({
    ok: z.literal(true),
    opened: z.boolean(),
    /** The core terminal that shows the session, so a caller can focus it itself. */
    terminal: z.string().nullable(),
  }),
  z.object({ ok: z.literal(false), error: z.string() }),
]);
export type HerdrOpenResult = z.infer<typeof HerdrOpenResultSchema>;

/**
 * Why a `mctl herdr` command failed, in a word a panel turns into a sentence: the panel shows the
 * person what to do, never `mctl`'s own error text.
 * - `unreachable`: no daemon answered.
 * - `token`: the daemon refused `mctl`'s token.
 * - `preview-off`: Headless mode is off.
 * - `unreadable`: the daemon answered with something this `mctl` cannot read (versions apart).
 * - `other`: anything else; the message says what.
 */
export const HERDR_CLI_FAILURE_REASONS = ["unreachable", "token", "preview-off", "unreadable", "other"] as const;
export type HerdrCliFailureReason = (typeof HERDR_CLI_FAILURE_REASONS)[number];

/** What a `mctl herdr` command prints on stdout when it fails, beside its stderr sentence. */
export const HerdrCliFailureSchema = z.object({
  ok: z.literal(false),
  reason: z.enum(HERDR_CLI_FAILURE_REASONS),
  error: z.string(),
});
export type HerdrCliFailure = z.infer<typeof HerdrCliFailureSchema>;

/** The caller the panels answer as: its actor is `home:herdr-board` or `home-approval:herdr-board`. */
export const HERDR_BOARD_CALLER_ID = "herdr-board";

/** What the panels answer with: every `/dispatch/answers` action but `chat_first`, a home session's alone. */
export const HERDR_BOARD_ACTIONS = ["answer", "approve_plan", "request_changes", "approve_review", "reject_review"] as const;

/**
 * `POST /dispatch/herdr/answers`: one answer from a panel. `key` is the board key the daemon keeps
 * (`herdr-board.key`), so an ordinary `mctl` command, which a worker may run, cannot approve as the
 * panels. `answer` is a `/dispatch/answers` request without its caller fields, which the daemon
 * fills in.
 */
export const HerdrBoardAnswerSchema = z.object({
  key: z.string().min(1),
  answer: z.object({
    action: z.enum(HERDR_BOARD_ACTIONS),
    taskId: z.string().min(1),
    reviewId: z.string().min(1),
    option: z.string().optional(),
    text: z.string().optional(),
    revisionHash: z.string().optional(),
  }).strict(),
}).strict();
export type HerdrBoardAnswer = z.infer<typeof HerdrBoardAnswerSchema>;

/** `GET /dispatch/herdr/requests/:reviewId`: what the Inbox's Read shows. */
export const HerdrRequestTextSchema = z.object({
  title: z.string(),
  text: z.string(),
});
export type HerdrRequestText = z.infer<typeof HerdrRequestTextSchema>;

/**
 * `POST /dispatch/herdr/options`: the New task dialog's question pages, which a home session's
 * `dispatch-options` call gives the Claude launcher. There is no session here, so the body names
 * only where the person is (`cwd`) and what they have picked so far. The answer is a
 * `HomeDispatchOptionsResponse`.
 */
export const HerdrOptionsRequestSchema = z.object({
  cwd: z.string().min(1).max(4096),
  kind: z.enum(TASK_KINDS).optional(),
}).strict();
export type HerdrOptionsRequest = z.infer<typeof HerdrOptionsRequestSchema>;

/**
 * `POST /dispatch/herdr/tasks`: file one task from the New task dialog, with no draft in between.
 * `repo` is a path or a workspace repository's folder name; absent means the repository that holds
 * `cwd`. `model` is a model's name or id and is checked against `agent` (or the kind's agent).
 * `when` is `now` to start the task or `backlog` to shelve it.
 */
export const HerdrNewTaskSchema = z.object({
  kind: z.enum(TASK_KINDS),
  repo: z.string().min(1).max(4096).optional(),
  words: z.string().trim().min(1).max(20_000),
  workflowId: z.string().min(1).max(200).optional(),
  agent: z.enum(AGENT_TYPES).optional(),
  model: z.string().min(1).max(200).optional(),
  when: z.enum(["now", "backlog"]),
  cwd: z.string().min(1).max(4096).optional(),
}).strict();
export type HerdrNewTask = z.infer<typeof HerdrNewTaskSchema>;

/** What a filed task answers: `started` is false for the backlog. A failed start is a 409 `{ error, taskId, started: false }`. */
export const HerdrNewTaskResultSchema = z.object({
  ok: z.literal(true),
  taskId: z.string().min(1),
  started: z.boolean(),
});
export type HerdrNewTaskResult = z.infer<typeof HerdrNewTaskResultSchema>;
