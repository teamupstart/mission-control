import { z } from "zod";

/**
 * Wire contract of `GET /dispatch/runs/:taskId/events` and of `mctl run --watch --json`: the compact
 * timeline of one task from start to ending. The daemon projects a task's state, the agent's status
 * reports, After work progress, its pull request and anything that needs the operator into keyed
 * events; the CLI prints each key once, so a replay after a reconnect adds no line. Browser safe: no
 * `node:` imports. A later change only adds optional fields.
 */

/** How a watched task ended. `killed` is a session that ended while its task was still running. */
export const RUN_WATCH_OUTCOMES = ["done", "failed", "killed", "cancelled"] as const;
export type RunWatchOutcome = (typeof RUN_WATCH_OUTCOMES)[number];

const stamped = { key: z.string().min(1), at: z.number() };

export const RunWatchEventSchema = z.discriminatedUnion("kind", [
  /** The task's own status, as the daemon holds it (`dispatching`, `running`, `done`). */
  z.object({ ...stamped, kind: z.literal("state"), state: z.string().min(1) }),
  /** A status report the agent posted. */
  z.object({ ...stamped, kind: z.literal("report"), title: z.string(), body: z.string().optional() }),
  /** After work progress: the workflow's name, the run's status and the phase it is in. */
  z.object({
    ...stamped,
    kind: z.literal("workflow"),
    /** The run's id, which ties its transitions and waits together. */
    run: z.string().min(1).optional(),
    workflow: z.string(),
    status: z.string().min(1),
    phase: z.string().nullable(),
    /** Where the run stands in its engine's own words, printed instead of the rest. Absent for V1. */
    label: z.string().min(1).optional(),
    step: z.number().int().positive().optional(),
    of: z.number().int().positive().optional(),
  }),
  /** The task's pull request, once it has one. */
  z.object({ ...stamped, kind: z.literal("pr"), url: z.string().min(1), number: z.number().int().positive().optional() }),
  /** Something in the attention inbox waits on the operator. Never answered from here. */
  z.object({ ...stamped, kind: z.literal("attention"), title: z.string(), run: z.string().min(1).optional() }),
  /** The ending. Always the last event of a stream. */
  z.object({ ...stamped, kind: z.literal("end"), outcome: z.enum(RUN_WATCH_OUTCOMES), reason: z.string().optional() }),
]);
export type RunWatchEvent = z.infer<typeof RunWatchEventSchema>;

/** The connection notes the CLI adds itself while it reads the stream; the daemon never sends them. */
export const RunWatchConnectionSchema = z.object({
  kind: z.literal("connection"),
  state: z.enum(["reconnecting", "resumed"]),
  at: z.number(),
  /** Which reconnect attempt this is, and how long until it, when `state` is `reconnecting`. */
  attempt: z.number().int().positive().optional(),
  retryInMs: z.number().int().nonnegative().optional(),
});
export type RunWatchConnection = z.infer<typeof RunWatchConnectionSchema>;

/**
 * How a watch ended for the command. The task's ending is one of `RUN_WATCH_OUTCOMES`; the rest say
 * the command stopped without one, so a script can tell them from a task that failed:
 * `detached` (Ctrl-C), `refused` (the launch was refused), `starting` (the launch was not confirmed
 * in time) and `stream_lost` (the event stream could not be read; the task keeps running).
 */
export const RUN_WATCH_RESULTS = [...RUN_WATCH_OUTCOMES, "detached", "refused", "starting", "stream_lost"] as const;

/**
 * One line of `mctl run --watch --json`: an `event` per change while watching, then one `outcome`
 * object last. Ids appear here because JSON is for scripts.
 */
export const RunWatchLineSchema = z.discriminatedUnion("line", [
  z.object({ line: z.literal("event"), event: z.union([RunWatchEventSchema, RunWatchConnectionSchema]) }),
  z.object({
    line: z.literal("outcome"),
    outcome: z.enum(RUN_WATCH_RESULTS),
    /** The call sign, else the task's title. */
    name: z.string().optional(),
    taskId: z.string().min(1),
    reason: z.string().optional(),
    /** The pull request link, when the task had one. */
    pr: z.string().optional(),
  }),
]);
export type RunWatchLine = z.infer<typeof RunWatchLineSchema>;

/**
 * Decides which events of a timeline are new occurrences. A key already seen is a replay and is the
 * caller's to drop; this drops the other repeat, an event that says what the run's last one said
 * because only its bookkeeping moved. A run that goes back to a phase after something else happened
 * in between is a new occurrence and passes, and so does a later wait in the same run, which is why
 * neither is keyed by phase alone. One instance per stream, on the daemon and in the CLI.
 */
export class TimelineGate {
  private readonly signatures = new Map<string, string>();
  private readonly waiting = new Set<string>();

  admit(event: RunWatchEvent): boolean {
    if (event.kind === "workflow" && event.run) {
      const signature = [event.status, event.phase, event.step, event.of].join("|");
      if (this.signatures.get(event.run) === signature) return false;
      this.signatures.set(event.run, signature);
      this.waiting.delete(event.run);
      return true;
    }
    if (event.kind === "attention" && event.run) {
      if (this.waiting.has(event.run)) return false;
      this.waiting.add(event.run);
    }
    return true;
  }
}
