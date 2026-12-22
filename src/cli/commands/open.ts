import { randomBytes } from "node:crypto";
import { daemonBaseUrl } from "../../mod/daemon-link.ts";
import { OpenAckStatusSchema, openTargetLink, type OpenOutcome, type OpenResult } from "../../shared/home-dispatch-open.ts";
import { readDaemon } from "../daemon-read.ts";
import { parseArgs, type FlagSpec } from "../args.ts";
import { emitJson, usageError } from "../present/output.ts";
import { OPEN_USAGE, resolveOpenTarget } from "../resolve/open-target.ts";
import type { CliIo, CommandSpec } from "./types.ts";

// `mctl open`: the hand-off for everything the CLI leaves to the dashboard, such as answering an
// attention-inbox item. It resolves one session, task or resident profile, builds the dashboard
// link to its own view and shows it: in the desktop app when that is running, else in the default
// browser. When nothing can open a link (no display, a remote shell) the link is printed.

const SPECS: readonly FlagSpec[] = [
  { name: "print", takesValue: false },
  { name: "json", takesValue: false },
];

export const ACK_TIMEOUT_MS = 3000;
const ACK_POLL_MS = 100;

/**
 * Waits for the desktop app's window to post the link's word to the daemon `mctl` reads. An app
 * connected to another daemon drops the link and never does, so it times out and the browser is
 * used instead of reporting a link that went nowhere.
 */
async function acknowledged(io: CliIo, nonce: string): Promise<boolean> {
  const deadline = Date.now() + (io.ackTimeoutMs ?? ACK_TIMEOUT_MS);
  for (;;) {
    const reading = await readDaemon(io, "/dispatch/open-acks/" + nonce, 1500);
    if (reading.ok && OpenAckStatusSchema.safeParse(reading.body).data?.acknowledged === true) return true;
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, ACK_POLL_MS));
  }
}

/** Shows the link the best way this machine can, and says where it went. */
async function show(io: CliIo, link: string): Promise<OpenOutcome> {
  const opener = io.opener;
  if (opener === undefined) return "none";
  if (await opener.desktopRunning()) {
    const nonce = randomBytes(16).toString("hex");
    if ((await opener.openInDesktop(link, nonce)) && (await acknowledged(io, nonce))) return "desktop";
  }
  if (opener.canOpenBrowser() && (await opener.openInBrowser(link))) return "browser";
  return "none";
}

export const command: CommandSpec = {
  name: "open",
  summary: "Open a session, task, resident profile or work stream in Mission Control",
  usage: OPEN_USAGE,
  completion: { flags: SPECS, positionals: [["session", "task", "profile-name", "stream"]] },
  owner: "P10",
  implemented: true,
  run: async (argv, io: CliIo) => {
    const parsed = parseArgs(argv, SPECS);
    if (!parsed.ok) return usageError(io, "open", parsed.message, OPEN_USAGE);
    const { flags, positionals } = parsed.args;
    if (positionals.length > 1) return usageError(io, "open", "unexpected argument " + positionals[1], OPEN_USAGE);

    const resolved = await resolveOpenTarget(io, positionals[0]);
    if (!resolved.ok) return resolved.code;
    const { target } = resolved;
    const link = openTargetLink(daemonBaseUrl(io.env), target.kind, target.id);

    const opened: OpenOutcome = flags.has("print") ? "none" : await show(io, link);
    if (flags.has("json")) {
      const result: OpenResult = { target: { kind: target.kind, id: target.id, name: target.name }, link, opened };
      emitJson(io, result);
      return 0;
    }
    if (flags.has("print")) {
      io.stdout(link + "\n");
      return 0;
    }
    if (opened === "none") {
      io.stderr("mctl open: nothing here could open a link (a remote shell, no display, or an app that did not answer). Open " + target.name + " from this link:\n");
      io.stdout(link + "\n");
      return 0;
    }
    io.stderr("Opened " + target.name + " in " + (opened === "desktop" ? "the Mission Control app" : "your browser") + ".\n");
    return 0;
  },
};
