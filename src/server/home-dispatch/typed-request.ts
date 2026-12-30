import { closeSync, fstatSync, openSync, readSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { claudeProjectDir, CLAUDE_PROJECTS_DIR } from "../harness/claude/project-dir.ts";
import { asksToFinish, endsWithQuestion } from "@shared/headless-run-gate.ts";
import { isReadyPreview } from "@shared/home-dispatch-run-task.ts";
import { asksPreview, callsOff, releasesStart, revisesPlan, startTimingFor } from "@shared/home-dispatch.ts";
import { assistantTurnOf, succeededCallsOf, typedPromptOf } from "../harness/claude/transcript.ts";

// What the person typed in the Claude Code session that is calling `run_task`, read from that
// session's own transcript. A session with no mod has no other witness: the tool's arguments are
// written by the model, which may have read an instruction off a web page.
//
// It answers `null` whenever it cannot say (another agent, no transcript, a transcript it cannot
// tie to this call), and the caller then takes the request as the operator's.

/** How much of a transcript's end is read. */
const TAIL_BYTES = 16 * 1024 * 1024;
/** A session file written this recently belongs to the conversation making the call. */
const LIVE_MS = 60_000;

export interface CallingTranscript {
  cwd: string;
  /** The harness session id the MCP server was started with. `/clear` can leave it stale. */
  sessionId?: string | undefined;
  /** Claude Code's id for this very call, which only the calling conversation's transcript holds. */
  toolUseId?: string | undefined;
}

function tail(path: string): string {
  const fd = openSync(path, "r");
  try {
    const size = fstatSync(fd).size;
    const buffer = Buffer.alloc(Math.min(size, TAIL_BYTES));
    readSync(fd, buffer, 0, buffer.length, size - buffer.length);
    return buffer.toString("utf8");
  } finally {
    closeSync(fd);
  }
}

const modifiedAt = (path: string): number => {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return 0;
  }
};

/**
 * The end of the calling conversation's transcript, or null when none can be found. `tied` says the call's
 * own id is in it; otherwise it is only the session's recently written file, which `/clear` can leave stale.
 */
function callingTail(call: CallingTranscript, projectsDir: string, now: number): { text: string; tied: boolean } | null {
  const dir = claudeProjectDir(call.cwd, projectsDir);
  const own = call.sessionId && /^[\w-]+$/.test(call.sessionId) ? join(dir, `${call.sessionId}.jsonl`) : null;
  const marker = call.toolUseId ? `"${call.toolUseId}"` : null;
  if (marker) {
    let others: string[] = [];
    try {
      others = readdirSync(dir).filter((name) => name.endsWith(".jsonl")).map((name) => join(dir, name));
    } catch {
      return null;
    }
    const recent = others.sort((a, b) => modifiedAt(b) - modifiedAt(a)).slice(0, 5);
    for (const path of new Set([...(own ? [own] : []), ...recent])) {
      if (modifiedAt(path) === 0) continue;
      const text = tail(path);
      if (text.includes(marker)) return { text, tied: true };
    }
  }
  return own !== null && now - modifiedAt(own) < LIVE_MS ? { text: tail(own), tied: false } : null;
}

export interface TypedConversation {
  /** What the person typed, oldest first. */
  typed: string[];
  /** The transcript's id for each of those messages. */
  ids: string[];
  /** What Claude last said before the newest of those messages: the question it may answer. */
  asked: string | null;
  /** A turn since the newest message filed work and ended with nothing left to ask. */
  spent: boolean;
  /** How many of the messages belong to requests already completed: they authorize nothing more. */
  retired: number;
  /** The standing request asked for a preview, and none of its own has been shown and answered since. */
  previewOwed: boolean;
  /** The calls whose previews the operator's go-ahead covers, or `null` when this request has had none. */
  approved: string[] | null;
  /** The transcript holds this very call. */
  tied: boolean;
}

/** The calling conversation as the person typed into it, or null when its transcript cannot be identified. */
export function typedConversation(call: CallingTranscript, projectsDir: string = CLAUDE_PROJECTS_DIR, now = Date.now()): TypedConversation | null {
  const found = callingTail(call, projectsDir, now);
  if (found === null) return null;
  const typed: string[] = [];
  const ids: string[] = [];
  const calls = new Set<string>();
  let said: string | null = null;
  let asked: string | null = null;
  let filed = false;
  let spent = false;
  let retired = 0;
  let previewOwed = false;
  let shown: string[] = [];
  let approved: string[] | null = null;
  // Which request is standing, and which request each dry run was made for.
  let standing = false;
  let request = 0;
  const dryRuns = new Map<string, number>();
  for (const line of found.text.split("\n")) {
    if (!line.includes('"user"') && !line.includes('"assistant"') && !line.includes('"queued_command"')) continue;
    let record: unknown;
    try {
      record = JSON.parse(line);
    } catch {
      continue;
    }
    const prompt = typedPromptOf(record);
    if (prompt !== null) {
      if (spent) {
        retired = typed.length;
        standing = false;
        shown = [];
        approved = null;
      }
      if ((previewOwed || approved) && shown.length > 0 && releasesStart(prompt)) {
        approved = [...(approved ?? []), ...shown];
        shown = [];
        previewOwed = false;
      } else if (revisesPlan(prompt)) {
        // A change to what was approved owes a preview again.
        if (approved) previewOwed = true;
        approved = null;
        shown = [];
      }
      // A reply to a question continues the request; naming Mission Control otherwise starts another.
      const named = startTimingFor(prompt) !== null;
      const replying = standing && said !== null && endsWithQuestion(said);
      if (callsOff(prompt, standing)) {
        standing = previewOwed = false;
        shown = [];
        approved = null;
        request += 1;
      } else if (named && !replying) {
        standing = true;
        previewOwed = asksPreview(prompt);
        shown = [];
        approved = null;
        request += 1;
      } else if (standing && asksPreview(prompt)) {
        previewOwed = true;
        shown = [];
        approved = null;
      }
      typed.push(prompt);
      ids.push(String((record as { uuid?: unknown }).uuid ?? typed.length));
      asked = said;
      said = null;
      filed = false;
      spent = false;
      continue;
    }
    const turn = assistantTurnOf(record);
    if (turn === null) {
      for (const { id, text: answer } of succeededCallsOf(record)) {
        if (dryRuns.has(id)) {
          if (dryRuns.get(id) === request && isReadyPreview(answer)) shown.push(id);
        }
        else if (calls.has(id)) filed = true;
      }
      continue;
    }
    for (const id of turn.calls) calls.add(id);
    for (const id of turn.previews) dryRuns.set(id, request);
    said = turn.text ?? said;
    if (turn.ended && filed) {
      spent ||= !asksToFinish(turn.text ?? "", true);
      filed = false;
    }
  }
  return { typed, ids, asked, spent, retired, previewOwed, approved, tied: found.tied };
}
