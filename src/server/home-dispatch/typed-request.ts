import { closeSync, fstatSync, openSync, readSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { claudeProjectDir, CLAUDE_PROJECTS_DIR } from "../harness/claude/project-dir.ts";
import { typedPromptOf } from "../harness/claude/transcript.ts";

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

/** The end of the calling conversation's transcript, or null when none can be tied to the call. */
function callingTail(call: CallingTranscript, projectsDir: string, now: number): string | null {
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
      if (text.includes(marker)) return text;
    }
  }
  return own !== null && now - modifiedAt(own) < LIVE_MS ? tail(own) : null;
}

/** The messages the person typed in the calling conversation, oldest first, or null when unknown. */
export function typedMessages(call: CallingTranscript, projectsDir: string = CLAUDE_PROJECTS_DIR, now = Date.now()): string[] | null {
  const text = callingTail(call, projectsDir, now);
  if (text === null) return null;
  const typed: string[] = [];
  for (const line of text.split("\n")) {
    if (!line.includes('"user"') && !line.includes('"queued_command"')) continue;
    let record: unknown;
    try {
      record = JSON.parse(line);
    } catch {
      continue;
    }
    const prompt = typedPromptOf(record);
    if (prompt !== null) typed.push(prompt);
  }
  return typed.length > 0 ? typed : null;
}
