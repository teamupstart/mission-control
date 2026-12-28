import { OpenTargetListSchema, type OpenTarget } from "../../shared/home-dispatch-open.ts";
import type { CliIo, PickItem } from "../commands/types.ts";
import { readDaemon, UNREADABLE_ANSWER_PROBLEM } from "../daemon-read.ts";
import { nearest } from "../present/suggest.ts";

/**
 * Finds the one session, task or resident profile `mctl open` shows. The person gives a call sign,
 * a session name, a task title or a profile name (exact, any letter case) or a full id. A name that
 * more than one item answers to is ambiguous, whatever kinds they are, so every match is listed
 * with its kind and the command exits 2. With no target a terminal gets a picker and anything else
 * exits 2. The list comes from `GET /dispatch/open-targets`, built by the daemon: sessions first,
 * then tasks no session stands for (the backlog), then resident profiles.
 */

export const OPEN_TARGET_TIMEOUT_MS = 5000;

export const OPEN_USAGE = "mctl open [<target>] [--print] [--json]";

export type OpenResolved = { ok: true; target: OpenTarget } | { ok: false; code: 1 | 2 | 130 };

const lower = (value: string): string => value.trim().toLowerCase();
const namesOf = (target: OpenTarget): string[] => [target.name, ...(target.aliases ?? [])];

/** What tells an item apart from another with the same name: its kind first, then its detail. */
function describe(target: OpenTarget): string {
  return target.detail ? target.kind + ", " + target.detail : target.kind;
}

/** Items that would read the same in the picker carry their id too, so Enter's choice is unambiguous. */
function pickItems(targets: readonly OpenTarget[]): PickItem[] {
  return targets.map((target) => {
    const detail = describe(target) + (target.needsYou ? ", needs you" : "");
    const alike = targets.filter((other) => other.name === target.name && describe(other) === describe(target));
    return { label: target.name, detail: alike.length > 1 ? detail + ", id " + target.id : detail };
  });
}

export async function resolveOpenTarget(io: CliIo, input: string | undefined): Promise<OpenResolved> {
  const interactive = io.stdinIsTty && io.stdoutIsTty === true && io.pick !== undefined;
  if (input === undefined && !interactive) {
    io.stderr("mctl open: missing <target>. Name a session, task, resident profile or work stream by call sign, name or id\nusage: " + OPEN_USAGE + "\n");
    return { ok: false, code: 2 };
  }
  const reading = await readDaemon(io, "/dispatch/open-targets", OPEN_TARGET_TIMEOUT_MS);
  if (!reading.ok) {
    io.stderr("mctl open: " + reading.problem + "\n");
    return { ok: false, code: 1 };
  }
  const list = OpenTargetListSchema.safeParse(reading.body);
  if (!list.success) {
    io.stderr("mctl open: " + UNREADABLE_ANSWER_PROBLEM + "\n");
    return { ok: false, code: 1 };
  }
  const targets = list.data.targets;

  if (input === undefined) {
    if (targets.length === 0) {
      io.stderr("mctl open: nothing to open yet. Start a session, add a task or create a resident profile in Mission Control\n");
      return { ok: false, code: 1 };
    }
    const index = await io.pick!("Open which one?", pickItems(targets));
    if (index === null) {
      io.stderr("mctl open: cancelled\n");
      return { ok: false, code: 130 };
    }
    return { ok: true, target: targets[index]! };
  }

  // A full id is exact: a session id, a task id (which finds the sessions of that task), or a profile id.
  const byId = targets.filter((t) => t.id === input);
  const sessionsOfTask = targets.filter((t) => t.kind === "session" && t.taskId === input);
  const idMatches = byId.length > 0 ? byId : sessionsOfTask;
  const matches = idMatches.length > 0 ? idMatches : targets.filter((t) => namesOf(t).some((n) => lower(n) === lower(input)));
  if (matches.length === 1) return { ok: true, target: matches[0]! };
  if (matches.length > 1) {
    const lines = matches.map((t) => "  " + t.name + "  " + describe(t) + "  (id " + t.id + ")");
    io.stderr("mctl open: " + input + " names " + matches.length + " items. Give the id of the one you mean:\n" + lines.join("\n") + "\nusage: " + OPEN_USAGE + "\n");
    return { ok: false, code: 2 };
  }
  const close = nearest(input, targets, (t) => namesOf(t));
  io.stderr(
    "mctl open: nothing is named " + input + "." + (close ? " Did you mean " + close.name + "?" : "") + " Run `mctl ls` to see the sessions there are\nusage: " + OPEN_USAGE + "\n",
  );
  return { ok: false, code: 2 };
}
