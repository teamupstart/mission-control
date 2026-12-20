#!/usr/bin/env -S node --import tsx
/**
 * Manual Remote Control check (D24). NOT run by CI: it starts a real Claude Agent SDK session on
 * the operator's own sign-in and spends model tokens. Rebuilt from the spike described in
 * docs/plans/remote-control-sdk-sessions/plan.md, Appendix A.
 *
 *   node --import tsx scripts/manual/remote-control-check.ts [--cwd <dir>] [--log <file>] [--minutes <n>] [--resident-relaunch]
 *
 * What it does, in order:
 *   1. Starts `query()` in Mission Control's launch shape (streaming input, the operator's own
 *      settings) in `--cwd` (default: a fresh temporary folder).
 *   2. Calls `enableRemoteControl(true, name, { keepSessionOnExit: true })` and writes the link to
 *      the log file only, never to the terminal, then sends one local prompt.
 *   3. Waits for remote turns: open the link on the phone and send a message or two. Press Enter
 *      in this terminal to continue.
 *   4. Closes the query, resumes the same conversation, and re-enables with
 *      `reattachSessionId`, logging whether the remote session (`cse_...`) is the same one. This is
 *      checklist step 7 (a daemon restart) at the SDK level. With `--resident-relaunch` the resume
 *      forks into a NEW agent session (`forkSession`) while the first query is still open, as a
 *      resident's Restart on new profile or fallback move starts a new run beside the old one,
 *      and only then closes the first query. This is checklist step 8 at the SDK level: record
 *      whether the reattach into a new agent session kept the remote session.
 *   5. Waits for one more remote turn, then disables (checklist step 9) and exits.
 *
 * Every frame is logged by type and subtype. It reads no token or keychain item and stops itself
 * after `--minutes` (default 50). The dashboard half of the checklist (docs/sessions.md, Remote
 * Control) is run against the built app, not with this script.
 */
import { appendFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";

import { query } from "@anthropic-ai/claude-agent-sdk";

interface RemoteControlAnswer {
  session_url?: string;
  bridge_session_id?: string;
}

/** The undeclared SDK method, typed locally and checked before use, as the driver does. */
type RemoteQuery = {
  enableRemoteControl?: (
    enabled: boolean,
    name?: string,
    opts?: { reattachSessionId?: string; keepSessionOnExit?: boolean },
  ) => Promise<RemoteControlAnswer>;
  close: () => void;
} & AsyncIterable<Record<string, unknown>>;

const { values } = parseArgs({
  options: {
    cwd: { type: "string" },
    log: { type: "string" },
    minutes: { type: "string", default: "50" },
    "resident-relaunch": { type: "boolean", default: false },
  },
});
const residentRelaunch = values["resident-relaunch"] === true;

const cwd = values.cwd ?? mkdtempSync(join(tmpdir(), "rc-check-"));
const logFile = values.log ?? join(cwd, "remote-control-check.log");
const deadline = setTimeout(() => {
  log("stopping: time limit reached");
  process.exit(2);
}, Number(values.minutes) * 60_000);
deadline.unref();

function log(line: string): void {
  appendFileSync(logFile, `${new Date().toISOString()} ${line}\n`);
}

function say(line: string): void {
  process.stdout.write(`${line}\n`);
  log(line);
}

/** A prompt queue the SDK reads as streaming input. */
function promptQueue(): { push: (text: string) => void; iterable: AsyncIterable<Record<string, unknown>> } {
  const waiting: Array<(value: Record<string, unknown>) => void> = [];
  const queued: Array<Record<string, unknown>> = [];
  const message = (text: string) => ({ type: "user", message: { role: "user", content: text }, parent_tool_use_id: null, session_id: "" });
  return {
    push: (text) => {
      const next = waiting.shift();
      if (next) next(message(text));
      else queued.push(message(text));
    },
    iterable: {
      async *[Symbol.asyncIterator]() {
        for (;;) yield queued.shift() ?? await new Promise<Record<string, unknown>>((resolve) => waiting.push(resolve));
      },
    },
  };
}

async function waitForEnter(prompt: string): Promise<void> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  await rl.question(`${prompt} (Enter to continue) `);
  rl.close();
}

/** Log every frame until the caller stops reading; returns the conversation id once bound. */
function pump(q: RemoteQuery, onSession: (id: string) => void): Promise<void> {
  return (async () => {
    for await (const frame of q) {
      const subtype = typeof frame.subtype === "string" ? `/${frame.subtype}` : "";
      if (typeof frame.session_id === "string" && frame.session_id) onSession(frame.session_id);
      if (frame.type === "assistant") {
        log(`frame assistant`);
        continue;
      }
      log(`frame ${String(frame.type)}${subtype} ${JSON.stringify(frame).slice(0, 2_000)}`);
      if (frame.type === "system" && frame.subtype === "bridge_state") say(`bridge_state: ${String(frame.state)} ${String(frame.detail ?? "")}`);
      if (frame.type === "result") say("turn finished");
    }
  })();
}

async function enable(q: RemoteQuery, name: string, reattach?: string): Promise<RemoteControlAnswer> {
  if (typeof q.enableRemoteControl !== "function") throw new Error("This Claude Agent SDK has no Remote Control.");
  const answer = await q.enableRemoteControl(true, name, { keepSessionOnExit: true, ...(reattach ? { reattachSessionId: reattach } : {}) });
  // The link goes to the log file only.
  log(`remote control on: url=${answer.session_url ?? "(none)"} bridge=${answer.bridge_session_id ?? "(none)"}`);
  say(`Remote Control on. The link is in ${logFile}.`);
  return answer;
}

async function main(): Promise<void> {
  say(`Remote Control check in ${cwd}; log ${logFile}`);
  const name = "Mission Control · remote control check";
  let conversation = "";

  // 1-3: first query, enable, one local prompt, remote turns.
  const first = promptQueue();
  const q1 = query({ prompt: first.iterable as never, options: { cwd, settingSources: ["user", "project", "local"] } }) as unknown as RemoteQuery;
  const pump1 = pump(q1, (id) => { conversation = id; });
  const answer = await enable(q1, name);
  first.push("Reply with the single word ready.");
  await waitForEnter("Open the link on the phone and send a turn or two.");

  // 4: restart and reattach. A resident relaunch (step 8) starts the new run in a new agent
  // session while the replaced one is still open, and the replaced one ends afterwards.
  if (!residentRelaunch) {
    q1.close();
    await pump1.catch(() => {});
    say(`closed; resuming ${conversation}`);
  } else {
    say(`forking ${conversation} into a new agent session while the first is still open`);
  }
  const second = promptQueue();
  let relaunched = "";
  const q2 = query({
    prompt: second.iterable as never,
    options: { cwd, resume: conversation, ...(residentRelaunch ? { forkSession: true } : {}), settingSources: ["user", "project", "local"] },
  }) as unknown as RemoteQuery;
  const pump2 = pump(q2, (id) => { relaunched = id; });
  let again: RemoteControlAnswer;
  try {
    again = await enable(q2, name, answer.bridge_session_id);
  } catch (error) {
    say(`reattach refused (${error instanceof Error ? error.message : String(error)}); enabling a new remote session`);
    again = await enable(q2, name);
  }
  say(again.bridge_session_id === answer.bridge_session_id ? "reattached: same remote session" : "moved: a new remote session (D16)");
  if (residentRelaunch) {
    // The replaced run ends with no disable call: its remote session belongs to the new one now.
    q1.close();
    await pump1.catch(() => {});
    say(`closed the replaced agent session; the new one is ${relaunched || "(not reported yet)"}`);
  }
  second.push("Reply with the single word resumed.");
  await waitForEnter("Send one more turn from the phone.");

  // 5: disable.
  await q2.enableRemoteControl?.(false);
  say("Remote Control off. Record what the phone shows.");
  q2.close();
  await pump2.catch(() => {});
}

main().then(
  () => process.exit(0),
  (error: unknown) => {
    say(`failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  },
);
