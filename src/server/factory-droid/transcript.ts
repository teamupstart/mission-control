import { randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, ftruncateSync, openSync, readSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { TranscriptMessage } from "@shared/types.ts";
import type { TranscriptSpec } from "../harness/types.ts";
import { jsonlMessages } from "../transcript.ts";
import { factoryProse, MAX_FACTORY_PROSE, MAX_FACTORY_TOOLS, type FactoryEvidence } from "./evidence.ts";

const toolsSchema = z.array(z.object({
  id: z.string().regex(/^[a-f0-9]{64}$/),
  name: z.string().max(32),
  activity: z.object({
    state: z.enum(["result", "failed", "not_run", "unconfirmed"]),
    exitCode: z.int().min(-2147483648).max(2147483647).optional(),
  }),
})).max(MAX_FACTORY_TOOLS);
const recordSchema = z.object({
  id: z.string().min(1),
  role: z.enum(["user", "assistant"]),
  text: z.string(),
  ts: z.int().nonnegative(),
  tools: toolsSchema.optional(),
});

// Live evidence is not part of a byte-anchored history page. Only the owning
// driver can publish it; readers reopening the SSE stream get the current whole turn.
const liveTurns = new Map<string, () => TranscriptMessage | null>();
export const factoryMessages = {
  ...jsonlMessages({
    parse(record) {
      const result = recordSchema.safeParse(record);
      return result.success ? { ...result.data, tools: result.data.tools ?? [] } : null;
    },
    narration: () => null,
  }),
  live: (path: string) => liveTurns.get(path)?.() ?? null,
};

export const factoryTranscript: TranscriptSpec = {
  metaSource: "transcript",
  locate: (session) => session.transcriptPath,
  passiveRead: () => ({ meta: null, activity: null }),
  messages: factoryMessages,
  retain: null,
  subagentLaunch: null,
};

/** Append accepted input and settled evidence to the session's private display transcript. */
export function openFactoryTranscript(home: string, key: string) {
  const path = join(home, "mission-transcript.jsonl");
  const flags = constants.O_CREAT | constants.O_RDWR | constants.O_APPEND |
    constants.O_NOFOLLOW | constants.O_NONBLOCK;
  const fd = openSync(path, flags, 0o600);
  let recentToolIds: string[];
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid?.() || (stat.mode & 0o077)) {
      throw new Error("Factory transcript requires a private session file.");
    }
    // Isolate a partial record left by a crash so it cannot swallow the next prompt.
    if (stat.size) {
      const last = Buffer.alloc(1);
      readSync(fd, last, 0, 1, stat.size - 1);
      if (last[0] !== 10) writeFileSync(fd, "\n");
    }
    recentToolIds = factoryMessages.initial(path).messages.flatMap((m) => m.tools.flatMap((tool) => tool.id ? [tool.id] : []));
  } catch (error) {
    closeSync(fd);
    throw error;
  }

  let pending: { id: string; evidence: FactoryEvidence; settled?: TranscriptMessage | null } | undefined;
  let closed = false;
  let rollbackOffset: number | undefined;
  function rollbackAppend() {
    if (rollbackOffset === undefined) return;
    if (fstatSync(fd).size > rollbackOffset) ftruncateSync(fd, rollbackOffset);
    rollbackOffset = undefined;
  }
  function rollbackAfterError() {
    try {
      rollbackAppend();
    } catch {
      // Keep the byte boundary and preserve the error that triggered cleanup.
    }
  }
  function append(record: TranscriptMessage) {
    const line = JSON.stringify(record) + "\n";
    rollbackAppend();
    // The owned descriptor is the sole writer. Keep the last complete boundary
    // until all bytes have landed; writeFileSync can throw after writing a prefix.
    rollbackOffset = fstatSync(fd).size;
    try {
      writeFileSync(fd, line);
      rollbackOffset = undefined;
    } catch (error) {
      rollbackAfterError();
      throw error;
    }
  }
  function clearPending() {
    if (!pending) return;
    pending = undefined;
    liveTurns.delete(path);
  }
  function finish() {
    if (!pending) return;
    pending.settled ??= pending.evidence.project(pending.id, true);
    if (pending.settled) append(pending.settled);
    clearPending();
  }

  return {
    path,
    recentToolIds,
    start(text: string, evidence: FactoryEvidence) {
      if (closed || pending) throw new Error("Factory transcript cannot accept a new turn.");
      const some = text.slice(0, MAX_FACTORY_PROSE);
      const clipped = some.length < text.length;
      const clean = factoryProse(some, key, clipped) + (clipped ? "\n[Factory input truncated]" : "");
      append({ id: randomUUID(), role: "user", text: clean, ts: Date.now(), tools: [] });
      const id = randomUUID();
      pending = { id, evidence };
      liveTurns.set(path, () => pending?.settled ?? evidence.project(id));
    },
    finish,
    close() {
      if (closed) return;
      let failure: { error: unknown } | undefined;
      try {
        finish();
        rollbackAppend(); // A failed prompt append may have left no pending turn.
      } catch (error) {
        failure = { error };
        rollbackAfterError();
      }
      closed = true;
      clearPending();
      try {
        closeSync(fd);
      } catch (error) {
        failure ??= { error };
      }
      if (failure) throw failure.error;
    },
  };
}
