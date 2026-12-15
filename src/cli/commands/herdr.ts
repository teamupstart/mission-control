import { HomeDispatchOptionsResponseSchema, HomeDispatchReceiptSchema } from "../../shared/home-dispatch.ts";
import {
  HERDR_BOARD_ACTIONS,
  HERDR_TREE_WAIT_MS,
  HerdrBoardAnswerSchema,
  HerdrNewTaskResultSchema,
  HerdrNewTaskSchema,
  HerdrOpenResultSchema,
  HerdrOptionsRequestSchema,
  HerdrRequestTextSchema,
  HerdrTreeSchema,
  type HerdrCliFailure,
  type HerdrCliFailureReason,
} from "../../shared/herdr-tree.ts";
import { daemonCall, DaemonAnswerError } from "../daemon-call.ts";
import { LEGACY_NEEDS_NEWER_DAEMON, readLegacyRequest, readLegacyTree } from "../herdr-legacy.ts";
import type { CliIo, CommandSpec } from "./types.ts";

// The Herdr app's board mod runs these through its `exec`, which keeps Mission Control's token with
// `mctl`: the mod never reads it. `answer` carries the board's own key as well, which the daemon
// checks, so an ordinary `mctl` command cannot answer as the board.
//
// Every subcommand prints one JSON line on stdout and exits. A failure prints
// `{ ok: false, reason, error }` there, so the mod can tell "the daemon is down" from "the preview
// is off", and a sentence on stderr for a person at a terminal.

/** A plain call's limit; a tree read that waits for a change gets the wait on top. */
const CALL_TIMEOUT_MS = 10_000;

const USAGE = [
  "mctl herdr tree [--since <seq>]",
  "mctl herdr open <session>",
  "mctl herdr answer --key <board key> --task <task> --review <review> --action <action> [--option <label>] [--text <text>] [--revision <hash>]",
  "mctl herdr request <review> [--json]",
  "mctl herdr options [--kind <kind>] [--cwd <dir>]",
  "mctl herdr file --json <body>",
].join(" | ");

type Sub = "tree" | "open" | "answer" | "request" | "options" | "file";
/** `legacy`: the daemon has no `/dispatch/herdr` routes at all (its answer is the router's 404 or the dashboard page, never JSON). */
type Call = { ok: true; body: unknown } | { ok: false; reason: HerdrCliFailureReason; problem: string; legacy?: true };

/** One authenticated call to a `/dispatch/herdr` route, with the daemon's refusal in words and in a word. */
export async function callHerdr(io: CliIo, path: string, init: { method?: "GET" | "POST"; timeoutMs?: number; body?: unknown } = {}): Promise<Call> {
  const fetcher = io.fetch ?? ((url: string, request?: RequestInit) => fetch(url, request));
  let response: Response;
  try {
    response = await daemonCall({
      env: io.env,
      fetch: fetcher,
      path,
      method: init.method ?? "GET",
      ...(init.body === undefined ? {} : { body: init.body }),
      timeoutMs: init.timeoutMs ?? CALL_TIMEOUT_MS,
    });
  } catch (error) {
    if (error instanceof DaemonAnswerError) return { ok: false, reason: "token", problem: error.message };
    return { ok: false, reason: "unreachable", problem: "the Mission Control daemon did not answer (is the app running?)" };
  }
  const body = (await response.json().catch(() => null)) as { feature?: unknown; error?: unknown } | null;
  if (response.status === 401) return { ok: false, reason: "token", problem: "the daemon refused the token (run `mctl doctor`)" };
  if (response.status === 404 && typeof body?.feature === "string") {
    return { ok: false, reason: "preview-off", problem: `the ${body.feature} preview is off (turn it on in Mission Control's feature flags)` };
  }
  // An older daemon has no such route: a plain 404, or its dashboard page served for any unknown path.
  if ((response.status === 404 || response.ok) && body === null) {
    return { ok: false, reason: "other", problem: LEGACY_NEEDS_NEWER_DAEMON, legacy: true };
  }
  // 409 is an answer, not a failure of the call: it says why the session did not open.
  if (!response.ok && response.status !== 409) {
    return { ok: false, reason: "other", problem: typeof body?.error === "string" ? body.error : `the daemon answered HTTP ${response.status}` };
  }
  return { ok: true, body };
}

/** A failed call: the sentence on stderr for a person, the reason on stdout for the Herdr app's mod. */
function failure(io: CliIo, sub: Sub, reason: HerdrCliFailureReason, problem: string): number {
  io.stderr(`mctl herdr ${sub}: ${problem}\n`);
  const body: HerdrCliFailure = { ok: false, reason, error: problem };
  io.stdout(`${JSON.stringify(body)}\n`);
  return 1;
}

const unreadable = (io: CliIo, sub: Sub): number => failure(io, sub, "unreadable", "the daemon's answer is not one this mctl reads (run `mctl doctor`)");

async function tree(args: readonly string[], io: CliIo): Promise<number> {
  let since: number | null = null;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--since" && /^\d+$/.test(args[i + 1] ?? "")) {
      since = Number(args[++i]);
      continue;
    }
    io.stderr(`mctl herdr tree: unexpected argument ${args[i]}\nusage: ${USAGE}\n`);
    return 2;
  }
  const read = await callHerdr(io, `/dispatch/herdr/tree${since === null ? "" : `?since=${since}`}`, {
    timeoutMs: CALL_TIMEOUT_MS + (since === null ? 0 : HERDR_TREE_WAIT_MS),
  });
  if (!read.ok && read.legacy) {
    const older = await readLegacyTree(io, since);
    if (!older.ok) return failure(io, "tree", "other", older.problem);
    io.stdout(`${JSON.stringify(older.value)}\n`);
    return 0;
  }
  if (!read.ok) return failure(io, "tree", read.reason, read.problem);
  const parsed = HerdrTreeSchema.safeParse(read.body);
  if (!parsed.success) return unreadable(io, "tree");
  io.stdout(`${JSON.stringify(parsed.data)}\n`);
  return 0;
}

async function open(args: readonly string[], io: CliIo): Promise<number> {
  const [session, ...rest] = args;
  if (!session || rest.length > 0) {
    io.stderr(`mctl herdr open: name one session\nusage: ${USAGE}\n`);
    return 2;
  }
  const opened = await callHerdr(io, `/dispatch/herdr/sessions/${encodeURIComponent(session)}/open`, { method: "POST" });
  if (!opened.ok) return failure(io, "open", opened.reason, opened.problem);
  const parsed = HerdrOpenResultSchema.safeParse(opened.body);
  if (!parsed.success) return unreadable(io, "open");
  io.stdout(`${JSON.stringify(parsed.data)}\n`);
  return parsed.data.ok ? 0 : 1;
}

/** Reads `--name value` pairs; an unknown flag or one with no value is the caller's mistake. */
function flags(args: readonly string[], known: readonly string[]): Record<string, string> | string {
  const out: Record<string, string> = {};
  for (let i = 0; i < args.length; i++) {
    const name = args[i]!.replace(/^--/, "");
    const value = args[i + 1];
    if (!args[i]!.startsWith("--") || !known.includes(name) || value === undefined) return `unexpected argument ${args[i]}`;
    out[name] = value;
    i++;
  }
  return out;
}

/**
 * The board's inline answer: the action and its fields, with the board's key. Prints the receipt,
 * or a failure the board shows in the row, the daemon's refusal in its own words.
 */
async function answer(args: readonly string[], io: CliIo): Promise<number> {
  const given = flags(args, ["key", "task", "review", "action", "option", "text", "revision"]);
  const body = typeof given === "string" ? null : HerdrBoardAnswerSchema.safeParse({
    key: given.key,
    answer: {
      action: given.action,
      taskId: given.task,
      reviewId: given.review,
      ...(given.option === undefined ? {} : { option: given.option }),
      ...(given.text === undefined ? {} : { text: given.text }),
      ...(given.revision === undefined ? {} : { revisionHash: given.revision }),
    },
  });
  if (!body?.success) {
    const why = typeof given === "string" ? given : `name --key, --task, --review and --action (${HERDR_BOARD_ACTIONS.join(", ")})`;
    io.stderr(`mctl herdr answer: ${why}\nusage: ${USAGE}\n`);
    return 2;
  }
  const sent = await callHerdr(io, "/dispatch/herdr/answers", { method: "POST", body: body.data });
  if (!sent.ok) return failure(io, "answer", sent.reason, sent.problem);
  // A 409 reaches here as an answer (the plan changed, already settled): it is a refusal to show.
  const refused = (sent.body as { error?: unknown } | null)?.error;
  if (typeof refused === "string") return failure(io, "answer", "other", refused);
  const receipt = HomeDispatchReceiptSchema.safeParse(sent.body);
  if (!receipt.success) return unreadable(io, "answer");
  io.stdout(`${JSON.stringify(receipt.data)}\n`);
  return 0;
}

/**
 * A request's whole text, for the board's Read. It prints once and exits: `--json` prints
 * `{ title, text }` for the mod, and the plain form is the title and the text for a person.
 */
async function request(args: readonly string[], io: CliIo): Promise<number> {
  const json = args.includes("--json");
  const [reviewId, ...rest] = args.filter((arg) => arg !== "--json");
  if (!reviewId || rest.length > 0) {
    io.stderr(`mctl herdr request: name one request\nusage: ${USAGE}\n`);
    return 2;
  }
  const read = await callHerdr(io, `/dispatch/herdr/requests/${encodeURIComponent(reviewId)}`);
  if (!read.ok && read.legacy) {
    const older = await readLegacyRequest(io, reviewId);
    if (!older.ok) return failure(io, "request", "other", older.problem);
    if (!older.value) return failure(io, "request", "other", `no such request ${reviewId}`);
    io.stdout(json ? `${JSON.stringify(older.value)}\n` : `${older.value.title}\n\n${older.value.text.trimEnd()}\n`);
    return 0;
  }
  if (!read.ok) return failure(io, "request", read.reason, read.problem);
  const parsed = HerdrRequestTextSchema.safeParse(read.body);
  if (!parsed.success) return unreadable(io, "request");
  io.stdout(json ? `${JSON.stringify({ title: parsed.data.title, text: parsed.data.text })}\n` : `${parsed.data.title}\n\n${parsed.data.text.trimEnd()}\n`);
  return 0;
}

/** The New task dialog's question pages: the daemon's `dispatch-options` pages, with no home session. */
async function options(args: readonly string[], io: CliIo): Promise<number> {
  const given = flags(args, ["kind", "cwd"]);
  const body = typeof given === "string" ? null : HerdrOptionsRequestSchema.safeParse({
    cwd: given.cwd ?? io.cwd,
    ...(given.kind === undefined ? {} : { kind: given.kind }),
  });
  if (!body?.success) {
    const why = typeof given === "string" ? given : "--kind is not one Mission Control offers";
    io.stderr(`mctl herdr options: ${why}\nusage: ${USAGE}\n`);
    return 2;
  }
  const read = await callHerdr(io, "/dispatch/herdr/options", { method: "POST", body: body.data });
  if (!read.ok) return failure(io, "options", read.reason, read.problem);
  const parsed = HomeDispatchOptionsResponseSchema.safeParse(read.body);
  if (!parsed.success) return unreadable(io, "options");
  io.stdout(`${JSON.stringify(parsed.data)}\n`);
  return 0;
}

/**
 * Files one task from the New task dialog. A refusal (a 400 for what the person chose, a 409 when
 * the start failed) reaches the dialog as the daemon's own sentence, reason `other`.
 */
async function file(args: readonly string[], io: CliIo): Promise<number> {
  const given = flags(args, ["json"]);
  let json: unknown;
  try {
    json = typeof given === "string" ? undefined : JSON.parse(given.json ?? "");
  } catch {
    json = undefined;
  }
  const body = HerdrNewTaskSchema.safeParse(json);
  if (typeof given === "string" || !body.success) {
    const why = typeof given === "string" ? given : "--json must be one task: { kind, words, when, repo?, workflowId?, agent?, model?, cwd? }";
    io.stderr(`mctl herdr file: ${why}\nusage: ${USAGE}\n`);
    return 2;
  }
  const sent = await callHerdr(io, "/dispatch/herdr/tasks", { method: "POST", body: body.data });
  if (!sent.ok) return failure(io, "file", sent.reason, sent.problem);
  // A 409 reaches here as an answer: the task is filed but did not start.
  const refused = (sent.body as { error?: unknown } | null)?.error;
  if (typeof refused === "string") return failure(io, "file", "other", refused);
  const parsed = HerdrNewTaskResultSchema.safeParse(sent.body);
  if (!parsed.success) return unreadable(io, "file");
  io.stdout(`${JSON.stringify(parsed.data)}\n`);
  return 0;
}

export const command: CommandSpec = {
  name: "herdr",
  summary: "Mission Control in the Herdr app: the board's session tree, its answers, and what a session opens to",
  usage: USAGE,
  owner: "herdr",
  implemented: true,
  run: async (args, io) => {
    if (args.length === 1 && args[0] === "--help") {
      io.stdout(`usage: ${USAGE}\n`);
      return 0;
    }
    const [sub, ...rest] = args;
    if (sub === "tree") return tree(rest, io);
    if (sub === "open") return open(rest, io);
    if (sub === "answer") return answer(rest, io);
    if (sub === "request") return request(rest, io);
    if (sub === "options") return options(rest, io);
    if (sub === "file") return file(rest, io);
    io.stderr(`mctl herdr: ${sub ? `unknown subcommand ${sub}` : "name a subcommand"}\nusage: ${USAGE}\n`);
    return 2;
  },
};
