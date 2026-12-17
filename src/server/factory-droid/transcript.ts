import { randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { TranscriptSpec } from "../harness/types.ts";
import { jsonlMessages } from "../transcript.ts";

const recordSchema = z.object({
  id: z.string().min(1),
  role: z.enum(["user", "assistant"]),
  text: z.string(),
  ts: z.int().nonnegative(),
});

export const factoryMessages = jsonlMessages({
  parse(record) {
    const result = recordSchema.safeParse(record);
    return result.success ? { ...result.data, tools: [] } : null;
  },
  narration: () => null,
});

export const factoryTranscript: TranscriptSpec = {
  metaSource: "transcript",
  locate: (session) => session.transcriptPath,
  passiveRead: () => ({ meta: null, activity: null }),
  messages: factoryMessages,
  retain: null,
  subagentLaunch: null,
};

interface TextBlock {
  messageId: string;
  blockIndex: number;
  text: string;
}

// Bound pending text even if Droid streams a single block for the whole turn.
const MAX_PENDING_CHARS = 256 * 1024;

/** Append accepted input and assistant prose to the session's private display transcript. */
export function openFactoryTranscript(home: string) {
  const path = join(home, "mission-transcript.jsonl");
  const flags = constants.O_CREAT | constants.O_RDWR | constants.O_APPEND |
    constants.O_NOFOLLOW | constants.O_NONBLOCK;
  const fd = openSync(path, flags, 0o600);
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
  } catch (error) {
    closeSync(fd);
    throw error;
  }

  let pending: TextBlock | undefined;
  let closed = false;
  function append(role: "user" | "assistant", text: string) {
    const record = { id: randomUUID(), role, text, ts: Date.now() };
    writeFileSync(fd, JSON.stringify(record) + "\n");
  }
  function finish() {
    if (!pending) return;
    const { text } = pending;
    pending = undefined;
    append("assistant", text);
  }

  return {
    path,
    user(text: string) {
      if (closed) throw new Error("Factory transcript is closed.");
      finish();
      append("user", text);
    },
    assistant(delta: TextBlock) {
      if (closed) throw new Error("Factory transcript is closed.");
      if (!delta.text) return;
      if (pending && (pending.messageId !== delta.messageId || pending.blockIndex !== delta.blockIndex)) {
        finish();
      }
      if (pending) pending.text += delta.text;
      else pending = { ...delta };
      if (pending.text.length >= MAX_PENDING_CHARS) finish();
    },
    finish,
    close() {
      if (closed) return;
      closed = true;
      try {
        finish();
      } finally {
        closeSync(fd);
      }
    },
  };
}
