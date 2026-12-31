import { z } from "zod";

import { HOME_DISPATCH_STAGE_TONES, HomeDispatchStageMemberSchema } from "./home-dispatch.ts";

/**
 * The workflow band's wire contract. `GET /dispatch/workflow-runs?history=N` lists live bound
 * sessions, open runs and recent finished runs.
 * `GET /dispatch/workflow-runs/:id?round=N` answers one run's stages at one round, walked by the daemon
 * with the dashboard's own stage fold, so the mod draws them without carrying that fold in its bundle.
 * Both sit behind Headless mode and answer the caller `resolveCaller` accepts. Browser-safe: the daemon and
 * the Claude Code mod both import it. A later change only adds optional fields.
 */

const Text = z.string().min(1);
const Count = z.number().int().nonnegative();
const Tone = z.enum(HOME_DISPATCH_STAGE_TONES);

/** How many finished runs the band lists after the live ones, unless `/mission-control-workflows history N` says otherwise. */
export const WORKFLOW_BAND_HISTORY_DEFAULT = 3;
/** The most finished runs `history N` may ask for, so the poll and the tab strip stay small. */
export const WORKFLOW_BAND_HISTORY_MAX = 20;

export const HomeDispatchWorkflowBandQuerySchema = z.object({
  session: z.string().optional(),
  repo: z.string().optional(),
  /** How many finished runs to list after the live ones; absent lists `WORKFLOW_BAND_HISTORY_DEFAULT`. */
  history: z.coerce.number().int().min(0).max(WORKFLOW_BAND_HISTORY_MAX).optional(),
});

export const HomeDispatchWorkflowBandViewQuerySchema = z.object({
  session: z.string().optional(),
  repo: z.string().optional(),
  /** The round to walk, as the dashboard numbers it; absent walks the newest round that runs stages. */
  round: z.coerce.number().int().nonnegative().optional(),
});

/** One run with a tab: the summary fields the band draws, and whether it is in the caller's repository. */
export const HomeDispatchWorkflowBandRunSchema = z.object({
  id: Text,
  status: Text,
  /** Where the run stands in its engine's own words, printed instead of `status`. Absent for V1. */
  label: Text.optional(),
  workflowName: z.string(),
  sessionName: z.string().nullable(),
  repoRoot: z.string().nullable(),
  inThisRepo: z.boolean(),
  /** The round the run is on now, numbered as the dashboard numbers it. */
  round: Count,
  /** Repair rounds the run may take after its first, so it has `maxRepairRounds + 1` in all. */
  maxRepairRounds: Count,
  updatedAt: z.number(),
});
export type HomeDispatchWorkflowBandRun = z.infer<typeof HomeDispatchWorkflowBandRunSchema>;

export const HomeDispatchWorkflowBandSessionSchema = z.object({
  id: Text,
  sessionName: z.string(),
  workflowName: z.string(),
  repoRoot: z.string().nullable(),
  /** The dashboard's session label and its corresponding band tone, independent of the run. */
  state: Text,
  tone: z.enum(["running", "waiting"]),
  run: HomeDispatchWorkflowBandRunSchema.nullable(),
});
export type HomeDispatchWorkflowBandSession = z.infer<typeof HomeDispatchWorkflowBandSessionSchema>;

export const HomeDispatchWorkflowBandRunsSchema = z.object({
  /** Open runs bound to a live session. */
  runs: z.array(HomeDispatchWorkflowBandRunSchema),
  /** One entry per live session with an active binding, even before its first run. */
  liveSessions: z.array(HomeDispatchWorkflowBandSessionSchema).optional(),
  /** Open runs whose recorded session has exited or is missing, including unbound runs. */
  sessionGoneRuns: z.array(HomeDispatchWorkflowBandRunSchema).optional(),
  /** The newest finished runs, including those shown on live tabs, for older mods. */
  history: z.array(HomeDispatchWorkflowBandRunSchema).optional(),
  /** The newest finished runs outside the live tabs. Both lists honor the requested limit. */
  deduplicatedHistory: z.array(HomeDispatchWorkflowBandRunSchema).optional(),
});
export type HomeDispatchWorkflowBandRuns = z.infer<typeof HomeDispatchWorkflowBandRunsSchema>;

/** The pull request a run gates, read by the daemon from the run's Inspector gate. */
export const HomeDispatchWorkflowBandPullRequestSchema = z.object({
  number: z.number().int().positive(),
  url: z.string().url().startsWith("https://"),
});
export type HomeDispatchWorkflowBandPullRequest = z.infer<typeof HomeDispatchWorkflowBandPullRequestSchema>;

/** One member of a stage as a line of the band: a check's command, or a reviewer's model calls. */
export const HomeDispatchWorkflowBandRowSchema = z.object({
  /** Stable across polls, for the element's key. */
  key: Text,
  tone: Tone,
  /** The command line (`$ npm test`) or the member's name. */
  title: z.string(),
  /** Status, model, exit code, duration and cost, in the order a person reads them. */
  meta: z.string(),
  /** A verdict summary, an error or a skip reason, one line. */
  note: z.string().nullable(),
  /** The last output lines of a failed or running command. */
  tail: z.array(z.string()),
});
export type HomeDispatchWorkflowBandRow = z.infer<typeof HomeDispatchWorkflowBandRowSchema>;

export const HomeDispatchWorkflowBandStageSchema = z.object({
  name: z.string(),
  tone: Tone,
  statusLabel: z.string().optional(),
  members: z.array(HomeDispatchStageMemberSchema),
  /** One line per member, in the members' order. */
  rows: z.array(HomeDispatchWorkflowBandRowSchema),
  /** The stage's session action opens the run's pull request. */
  opensPullRequest: z.boolean(),
});
export type HomeDispatchWorkflowBandStage = z.infer<typeof HomeDispatchWorkflowBandStageSchema>;

/** One run at one round: its stages, the stage it is on, and its pull request. */
export const HomeDispatchWorkflowBandViewSchema = z.object({
  runId: Text,
  /** The run's round numbers, oldest first. */
  rounds: z.array(Count),
  /** The round walked. Null before the run's first round. */
  round: z.object({ number: Count, inspectorOnly: z.boolean() }).nullable(),
  /** Null for a round that runs no stages (an Inspector-only round), or a graph with none. */
  stages: z.array(HomeDispatchWorkflowBandStageSchema).nullable(),
  /** The stage the run is on, as the dashboard's stage meter says; null once every stage has resolved. */
  current: Count.nullable(),
  pullRequest: HomeDispatchWorkflowBandPullRequestSchema.nullable(),
});
export type HomeDispatchWorkflowBandView = z.infer<typeof HomeDispatchWorkflowBandViewSchema>;

/**
 * The pull request a run gates, from its Inspector gate once the session opens one: the `https:`
 * address, and the number its `owner/repo#N` key names (as the run summary reads it), else the one
 * in the address. Null before then, and for an address that is not `https:`.
 */
export function workflowBandPullRequest(gate: { prKey: string | null; prUrl: string | null } | null): HomeDispatchWorkflowBandPullRequest | null {
  if (!gate?.prUrl) return null;
  const number = Number(/#(\d+)$/.exec(gate.prKey ?? "")?.[1] ?? /\/pull\/(\d+)(?:$|[/?#])/.exec(gate.prUrl)?.[1]);
  const parsed = HomeDispatchWorkflowBandPullRequestSchema.safeParse({ number, url: gate.prUrl });
  return parsed.success ? parsed.data : null;
}
