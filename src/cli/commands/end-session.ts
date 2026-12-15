import {
  SessionEndPlanSchema,
  SessionEndResultSchema,
  describeScoutWarning,
  describeSessionEnd,
  endConfirmQuestion,
  type SessionEndAction,
  type SessionEndRequest,
  type SessionEndResult,
} from "../../shared/home-dispatch-end.ts";
import { ENDED_REASON } from "../../shared/session-end-actions.ts";
import { parseArgs, type FlagSpec } from "../args.ts";
import { postDaemon, readDaemon, UNREADABLE_ANSWER_PROBLEM } from "../daemon-read.ts";
import { emitJson, usageError } from "../present/output.ts";
import { confirm } from "../present/prompt.ts";
import { bold, colorFor } from "../present/style.ts";
import { readTargetRows, resolveTarget, rowsNamed, rowsWithId, type TargetRule } from "../resolve/target.ts";
import type { CliIo } from "./types.ts";

// The shared body of `mctl kill` and `mctl complete`: resolve the target through the shared
// resolver, show what the matching dashboard dialog says, ask, then make the one daemon call the
// dialog's confirm button makes. The daemon owns eligibility, defaults and every rule; this file
// words the warning from the daemon's facts and asks.

/** Reads are quick. */
export const END_PLAN_TIMEOUT_MS = 5000;
/** A scout's completion waits for its report archive to be verified, so the action gets longer. */
export const END_ACTION_TIMEOUT_MS = 120_000;

/** The flags both commands take. */
const COMMON: readonly FlagSpec[] = [
  { name: "yes", short: "y", takesValue: false },
  { name: "json", takesValue: false },
  { name: "no-color", takesValue: false },
];

/** One flag per choice the Complete dialog offers. */
const COMPLETE_CHOICES: readonly FlagSpec[] = [
  { name: "outcome", takesValue: true },
  { name: "unblock-dependents", takesValue: false },
  { name: "close-without-report", takesValue: false },
  { name: "retro", takesValue: false },
];

/** The flags a command of this action parses, so completion offers exactly them. */
export const endFlags = (action: SessionEndAction): readonly FlagSpec[] => (action === "complete" ? [...COMMON, ...COMPLETE_CHOICES] : COMMON);

export interface EndCommand {
  action: SessionEndAction;
  /** `kill` or `complete`. */
  name: string;
  usage: string;
}

/** The sentence for a session the person cannot answer for: no terminal and no `--yes`. */
function needsYes(command: EndCommand, name: string): string {
  const doing = command.action === "kill" ? "kill " + name : "complete " + name;
  return "will not " + doing + " without confirmation, and there is no terminal to ask on. Pass --yes to go ahead";
}

/** The reason an action failed, in the daemon's words where it gave any. */
function failureText(reading: { problem: string; body: unknown }): string {
  const body = typeof reading.body === "object" && reading.body !== null ? (reading.body as { error?: unknown; feature?: unknown }) : {};
  if (typeof body.error === "string" && body.feature === undefined) return body.error;
  return reading.problem;
}

/** Reports an ended task after its session leaves the list. */
async function refuseEndedTask(io: CliIo, command: string, input: string): Promise<1 | undefined> {
  const history = await readTargetRows(io, true);
  if (!history.ok) {
    io.stderr(`mctl ${command}: ${history.problem}\n`);
    return 1;
  }
  const settled = history.rows.filter((row) => row.taskSettlement !== undefined);
  const ids = rowsWithId(settled, input);
  const matches = ids.length > 0 ? ids : rowsNamed(settled, input, true);
  const latest = matches.sort((a, b) => b.taskSettlement!.endedAt - a.taskSettlement!.endedAt)[0];
  if (!latest?.taskSettlement) return;

  io.stderr(`mctl ${command}: ${latest.name} ${ENDED_REASON}. Its task is ${latest.taskSettlement.status}.\n`);
  return 1;
}

export async function runEnd(command: EndCommand, argv: readonly string[], io: CliIo): Promise<number> {
  const complete = command.action === "complete";
  const parsed = parseArgs(argv, endFlags(command.action));
  if (!parsed.ok) return usageError(io, command.name, parsed.message, command.usage);
  const { flags, values, positionals } = parsed.args;
  if (positionals.length > 1) return usageError(io, command.name, "unexpected argument " + positionals[1], command.usage);
  const json = flags.has("json");
  const yes = flags.has("yes");
  if (flags.has("retro") && (flags.has("unblock-dependents") || flags.has("close-without-report") || values.has("outcome"))) {
    return usageError(io, command.name, "--retro runs the retro instead of completing, so it takes none of the completion choices", command.usage);
  }

  const rule: TargetRule = {
    command: command.name,
    usage: command.usage,
    argument: "<session>",
    eligible: (row) => (complete ? row.canComplete === true : row.canKill === true),
    refusal: (row) => (complete ? row.completeRefusal : row.killRefusal) ?? "cannot be ended this way",
    prompt: complete ? "Complete which session?" : "Kill which session?",
    onMiss: (input) => refuseEndedTask(io, command.name, input),
  };
  const target = await resolveTarget(io, rule, positionals[0]);
  if (!target.ok) return target.code;
  const { row } = target;

  const interactive = io.stdinIsTty && io.stdoutIsTty === true && io.ask !== undefined;
  if (!yes && !interactive) {
    io.stderr("mctl " + command.name + ": " + row.name + " " + needsYes(command, row.name) + "\nusage: " + command.usage + "\n");
    return 2;
  }

  const retro = flags.has("retro");
  const choices = { satisfyDependents: flags.has("unblock-dependents"), retro };
  /** For a managed session: the end the person was shown, which the action must still match. */
  let expectedDisposition: string | undefined;

  /** Reads the plan, shows what the dialog says for the chosen flags and asks. An exit code stops the command; null goes ahead. */
  const review = async (): Promise<number | null> => {
    const reading = await readDaemon(io, "/dispatch/sessions/" + encodeURIComponent(row.sessionId) + "/end-plan?action=" + command.action, END_PLAN_TIMEOUT_MS);
    if (!reading.ok) {
      io.stderr("mctl " + command.name + ": " + failureText(reading) + "\n");
      return 1;
    }
    const plan = SessionEndPlanSchema.safeParse(reading.body);
    if (!plan.success) {
      io.stderr("mctl " + command.name + ": " + UNREADABLE_ANSWER_PROBLEM + "\n");
      return 1;
    }
    if (!plan.data.eligible) {
      io.stderr("mctl " + command.name + ": " + row.name + " " + (plan.data.refusal ?? "cannot be ended this way") + "\n");
      return 1;
    }
    if (plan.data.managedEpisode && (choices.satisfyDependents || flags.has("close-without-report") || values.has("outcome"))) {
      return usageError(io, command.name, row.name + " is a managed session, which ends through its episode and takes none of --outcome, --unblock-dependents, --close-without-report", command.usage);
    }
    expectedDisposition = plan.data.managedEpisode ? plan.data.disposition : undefined;
    const [heading, ...rest] = describeSessionEnd(plan.data, choices);
    const color = colorFor(io, flags.has("no-color"));
    io.stderr((color ? bold(heading!) : heading!) + "\n" + rest.join("\n") + "\n\n");
    const answer = await confirm(io, endConfirmQuestion(plan.data, choices));
    if (answer === "cancelled") {
      io.stderr("mctl " + command.name + ": cancelled\n");
      return 130;
    }
    if (answer === "no") {
      io.stderr("mctl " + command.name + ": not " + (retro ? "started" : complete ? "ended" : "killed") + ". Nothing changed\n");
      return 1;
    }
    return null;
  };
  if (!yes) {
    const stop = await review();
    if (stop !== null) return stop;
  }

  const request: SessionEndRequest = {
    action: command.action,
    ...(expectedDisposition !== undefined ? { expectedDisposition } : {}),
    ...(values.get("outcome")?.[0] !== undefined ? { outcome: values.get("outcome")![0] } : {}),
    ...(flags.has("unblock-dependents") ? { satisfyDependents: true } : {}),
    ...(flags.has("close-without-report") ? { confirmIncompleteScout: true } : {}),
    ...(flags.has("retro") ? { retro: true } : {}),
  };
  const path = "/dispatch/sessions/" + encodeURIComponent(row.sessionId) + "/end";
  let reading = await postDaemon(io, path, request, END_ACTION_TIMEOUT_MS);

  // A managed session whose delivery moved while the terminal waited ends differently than the
  // person was shown. Show the new end and ask again; with --yes nothing was shown, so nothing is held.
  const moved = !reading.ok && reading.status === 409 ? SessionEndResultSchema.safeParse(reading.body) : null;
  if (moved?.success && moved.data.code === "disposition-changed" && !yes) {
    io.stderr("mctl " + command.name + ": " + (moved.data.error ?? "the session now ends differently") + ". Review it again\n");
    const stop = await review();
    if (stop !== null) return stop;
    reading = await postDaemon(io, path, { ...request, ...(expectedDisposition !== undefined ? { expectedDisposition } : {}) }, END_ACTION_TIMEOUT_MS);
  }

  // A scout the daemon cannot archive a report for: the dialog asks a second time, and so does this.
  const refused = !reading.ok && reading.status === 409 ? SessionEndResultSchema.safeParse(reading.body) : null;
  if (refused?.success && refused.data.confirmIncompleteScout === true && request.confirmIncompleteScout !== true) {
    io.stderr(describeScoutWarning(refused.data.problems ?? []).join("\n") + "\n");
    if (!interactive) {
      io.stderr("mctl " + command.name + ": " + row.name + " was not completed. Pass --close-without-report to close it without a verified report\n");
      return 1;
    }
    const answer = await confirm(io, "Close " + row.name + " without a report?");
    if (answer === "cancelled") {
      io.stderr("mctl " + command.name + ": cancelled\n");
      return 130;
    }
    if (answer === "no") {
      io.stderr("mctl " + command.name + ": not completed. Nothing changed\n");
      return 1;
    }
    reading = await postDaemon(io, path, { ...request, confirmIncompleteScout: true }, END_ACTION_TIMEOUT_MS);
  }

  if (!reading.ok) {
    io.stderr("mctl " + command.name + ": " + failureText(reading) + "\n");
    return 1;
  }
  const result = SessionEndResultSchema.safeParse(reading.body);
  if (!result.success) {
    io.stderr("mctl " + command.name + ": " + UNREADABLE_ANSWER_PROBLEM + "\n");
    return 1;
  }
  const done: SessionEndResult = result.data;
  if (json) emitJson(io, done);
  else io.stdout((done.message ?? done.outcome ?? "done") + "\n");
  return 0;
}
