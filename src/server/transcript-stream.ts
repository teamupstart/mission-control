import { statSync } from "node:fs";
import { open } from "node:fs/promises";
import { createHash, type Hash } from "node:crypto";
import { streamSSE } from "hono/streaming";
import type { Context } from "hono";
import type { TranscriptStreamMsg } from "@shared/types.ts";
import { AGENT_IDENTITY } from "@shared/agent.ts";
import { noteKeyFor, type Registry } from "./registry.ts";
import { sessionMessages, transcriptFor } from "./harness/index.ts";
import { attributeTranscriptPage } from "./transcript-attribution.ts";
import type { DelegatedConversation } from "./delegated-turns.ts";
import {
  bindLaunchTurnMessage,
  resolveLaunchMarker,
  type LaunchTurnMarker,
} from "./launch-presentation.ts";
import { sleep } from "./util/timers.ts";
import { endedOnShutdown } from "./http-shutdown.ts";
import { taskTitlePresenter } from "./task-titles.ts";
import { spokenTranscriptState } from "./db.ts";
import { SpokenTranscriptChanged, SpokenTranscriptUnavailable, spokenLedger, withSpokenReadProofs } from "./delivery-ledgers.ts";
import { featureEnabled } from "./feature-flags/index.ts";
import type { TranscriptStreamRead } from "./harness/types.ts";

// The live transcript feed behind the session detail: send the recent history, then poll
// the file and push turns as the agent appends them.
//
// Harness-agnostic - it holds the SSE loop and the attribution, and asks
// `sessionMessages` for the reading. A harness whose record carries no conversation
// reports `unavailable` here for the same reason the one-shot window does, and says which
// harness and why rather than naming either shipped one at every reader.

/** How often the server re-checks the file for new turns while a card is open. */
const POLL_MS = 900;
/** Idle comment ping so the SSE connection survives proxies. */
const HEARTBEAT_MS = 15000;
/**
 * Most a `?from=` resume will carry before the stream re-seeds instead.
 *
 * A reconnect is normally seconds of missed turns, so this is not a performance dial - it
 * is where "I missed a moment" stops being a fair description. Past it the reader is told
 * to start from a fresh window rather than handed one enormous catch-up frame.
 */
const RESUME_MAX_BYTES = 2 * 1024 * 1024;

const HASH_CHUNK_BYTES = 256 * 1024;
interface CursorProof {
  fileId: string;
  pos: number;
  hash: Hash;
}

function digest(proof: CursorProof): string {
  return proof.hash.copy().digest("hex");
}

/** Branch from an already hashed prefix on this file. Only the digest leaves the connection. */
async function cursorProofs(path: string, end: number, prefix?: CursorProof, split = end) {
  const file = await open(path, "r");
  try {
    const stat = await file.stat({ bigint: true });
    const fileId = [stat.dev, stat.ino, stat.birthtimeNs].join(":");
    if (prefix && (prefix.fileId !== fileId || prefix.pos > split)) prefix = undefined;
    let pos = prefix?.pos ?? 0;
    const hash = prefix?.hash.copy() ?? createHash("sha256").update(fileId + "\n");
    const buffer = Buffer.allocUnsafe(Math.min(end - pos, HASH_CHUNK_BYTES));
    const through = async (offset: number): Promise<CursorProof> => {
      while (pos < offset) {
        const { bytesRead } = await file.read(buffer, 0, Math.min(buffer.length, offset - pos), pos);
        if (!bytesRead) throw new Error("Transcript changed during cursor verification");
        hash.update(buffer.subarray(0, bytesRead));
        pos += bytesRead;
      }
      return { fileId, pos, hash: hash.copy() };
    };
    const atSplit = await through(split);
    return { atSplit, atEnd: split === end ? atSplit : await through(end) };
  } finally {
    await file.close();
  }
}

/**
 * SSE handler for `GET /api/sessions/:id/transcript/stream`.
 *
 * Turns are credited to whoever typed them - and a Mission Control-managed launch turn is
 * marked for the dashboard's own projection - via `attributeTranscript`, which lives beside
 * this rather than inside a harness's line parser: that is a pure parse of a file, this is
 * a fact only the running daemon holds (see injections.ts). It reaches the dashboard's
 * live stream and its backward pages; the one-shot reviewer window stays unattributed,
 * because that reader is asking what the AGENT did.
 */
export function transcriptStreamHandler(registry: Registry) {
  return (c: Context) =>
    streamSSE(c, endedOnShutdown(async (stream) => {
      const send = (m: TranscriptStreamMsg) => stream.writeSSE({ data: JSON.stringify(m) });
      // The dashboard's view of the agent's turns: task ids shown as titles (`task-titles.ts`).
      const titled = taskTitlePresenter(registry);

      const id = c.req.param("id");
      const session = id ? registry.getSession(id) : undefined;
      const source = session ? sessionMessages(session) : null;
      if (!source) {
        // Three different absences, and the operator can act on only two of them, so the
        // reason distinguishes them: a harness that keeps no readable conversation is a
        // permanent answer, while a missing file is one that arrives with the next hook.
        const readable = session ? transcriptFor(session)?.messages : null;
        await send({
          type: "unavailable",
          reason: !session
            ? "No such session."
            : readable
              ? "No transcript for this session yet (needs an agent session id from hooks)."
              : `${AGENT_IDENTITY[session.agent].label} doesn't write a readable transcript.`,
        });
        return;
      }
      const { read, path } = source;
      let lastLive: ReturnType<NonNullable<typeof read.live>> | undefined;
      const liveFields = (live: typeof lastLive) => live === undefined ? {} : {
        live: live ? titled.transcript([live])[0]! : null,
      };
      // Re-read per FRAME, not cached for the connection. A terminal dispatch records its
      // marker immediately before the paste, and a person can expand the card in the seconds
      // between discovery and that paste; a connection-scoped null would then draw the launch
      // contract in full until something forced a reconnect. It is a Map lookup behind a
      // keyed session, which is what `Registry.launchTurns` exists to make cheap.
      const launch = (): LaunchTurnMarker | null => resolveLaunchMarker(registry, id);
      /** Anchor the marker to the turn a frame just identified, so later reads agree. */
      const anchor = (messageId: string): void => bindLaunchTurnMessage(registry, id, messageId);
      /** The target conversation, per frame for the reason `launch` is. */
      const conversation = (): DelegatedConversation | null => {
        const current = id ? registry.getSession(id) : undefined;
        return current ? { key: noteKeyFor(current), transcript: source } : null;
      };

      let pos = 0;
      // `?from=<byte>` is a reader saying "I still have everything up to here, just tell
      // me what is new". Honouring it is what keeps a dropped connection from costing the
      // reader their scrollback: an `init` is anchored at the CURRENT end of the file, so
      // on a session that is actively working the anchor has already moved and the pages
      // above it no longer join onto anything.
      //
      // Refused, deliberately, in the two cases where continuing would be a guess: an
      // offset past EOF means the file was cleared or rotated and the anchor names a byte
      // that no longer exists, and a gap wider than `RESUME_MAX_BYTES` is more than a
      // reconnect can honestly be said to have missed. Both fall through to `init`, which
      // is correct rather than cheap - the reader is told to start over instead of being
      // handed a continuation with a hole in it.
      const resumeFrom = (): number | null => {
        const raw = c.req.query("from");
        if (raw === undefined || raw === "") return null;
        const from = Number(raw);
        if (!Number.isSafeInteger(from) || from < 0) return null;
        try {
          const size = statSync(path).size;
          if (from > size || size - from > RESUME_MAX_BYTES) return null;
        } catch {
          return null;
        }
        return from;
      };

      const voice = featureEnabled("voice");
      const spokenState = () => {
        const current = voice && id ? registry.getSession(id) : undefined;
        return current ? spokenTranscriptState(noteKeyFor(current)) : null;
      };
      type SpokenState = ReturnType<typeof spokenState>;
      let spoken = spokenState();
      let cursor: CursorProof | undefined;
      let revision: { version: string; size: number } | undefined;
      let verifiedVersion: string | undefined;
      let checking: { target: CursorProof; version: string; progress?: CursorProof } | undefined;
      // A same-inode edit followed by growth between polls looks like an append to stat().
      // Sweep one fixed prefix across polls to catch it, including after the writer goes quiet.
      // A busy writer cannot restart the sweep or make one append read the entire history.
      const prefixStillMatches = async (target: CursorProof, version: string, budget: number) => {
        if (version === verifiedVersion && !checking) return true;
        checking ??= { target, version };
        const end = Math.min(checking.target.pos, (checking.progress?.pos ?? 0) + budget);
        const { atEnd: progress } = await cursorProofs(path, end, checking.progress);
        if (progress.fileId !== checking.target.fileId) return false;
        checking.progress = progress;
        if (end < checking.target.pos) return true;
        if (digest(progress) !== digest(checking.target)) return false;
        verifiedVersion = checking.version;
        checking = undefined;
        return true;
      };
      // Anchor parsing and both hashes to the same EOF. If the writer is active, validate
      // only those bytes a second time. Bytes appended beyond the anchor belong to the next frame.
      const capture = async <T extends TranscriptStreamRead>(state: SpokenState, from: number | null,
        readFrame: (end?: number) => T, prefix?: CursorProof, snapshot = state ? read.snapshot?.(path) : null) => {
        if (!state) return { frame: readFrame(), before: undefined, cursor: undefined, revision: undefined };
        if (!snapshot || (from !== null && from > snapshot.size)) throw new Error("Transcript cursor is unavailable");
        const { size, version } = snapshot;
        const { atSplit, atEnd: whole } = await cursorProofs(path, size, prefix, from ?? size);
        const frame = readFrame(size);
        let completeLines = whole;
        const after = read.snapshot?.(path);
        if (frame.pos !== size || after?.version !== version) {
          // Same-size or shorter revisions can have changed any byte. Verify those from zero.
          const base = after && (after.version === version || after.size > size) ? prefix : undefined;
          const verified = await cursorProofs(path, size, base, frame.pos);
          if (digest(verified.atEnd) !== digest(whole)) throw new Error("Transcript prefix changed during cursor verification");
          completeLines = verified.atSplit;
        }
        return { frame, before: from === null ? undefined : digest(atSplit), cursor: completeLines, revision: snapshot };
      };
      const projectFrame = async (messages: TranscriptStreamRead["messages"], version: string | undefined, end: number,
        reread: () => TranscriptStreamRead["messages"]) => {
        const page = await attributeTranscriptPage(id, messages, launch(), anchor, conversation(), { end, version, reread });
        return { ...page, messages: titled.transcript(page.messages) };
      };
      const sendWindow = async (state: SpokenState, refreshSpoken: boolean) => {
        const captureWindow = (current: SpokenState) => capture(current, null, end => read.initial(path, end));
        let live = read.live?.(path);
        let captured = await captureWindow(state);
        while (!stream.aborted) {
          const init = captured.frame;
          const page = await projectFrame(init.messages, captured.revision?.version, init.pos, () => read.initial(path, init.pos).messages);
          const latest = spokenState();
          if (latest?.receipt !== state?.receipt) {
            // The first or last spoken row changes whether this frame needs a verified cursor.
            // A new text receipt on the same history only needs a fresh projection.
            if (Boolean(latest) !== Boolean(state)) {
              live = read.live?.(path);
              captured = await captureWindow(latest);
            }
            state = latest;
            refreshSpoken = true;
            continue;
          }
          await send({
            type: "init", ...page, start: init.start, atStart: init.atStart, pos: init.pos,
            ...(voice && { spokenReceipt: state?.receipt ?? null }), ...(captured.cursor && { spokenCursor: digest(captured.cursor) }),
            ...(refreshSpoken && { refreshSpoken: true }), ...liveFields(live),
          });
          lastLive = live;
          pos = init.pos;
          cursor = captured.cursor;
          revision = captured.revision;
          verifiedVersion = revision?.version;
          checking = undefined;
          spoken = state;
          return;
        }
      };
      try {
        const from = resumeFrom();
        const heldCursor = c.req.query("spokenCursor");
        const stale = voice && c.req.query("from") !== undefined && (
          (c.req.query("spokenReceipt") || null) !== (spoken?.receipt ?? null)
          || (heldCursor !== undefined && !spoken)
          || (spoken !== null && from === null)
        );
        if (from !== null && !stale) {
          const live = read.live?.(path);
          const captured = await capture(spoken, from, end => read.appended(path, from, end));
          const resumed = captured.frame;
          if (spoken && captured.before !== heldCursor) {
            await sendWindow(spoken, true);
          } else {
            const page = await projectFrame(resumed.messages, captured.revision?.version, resumed.pos,
              () => read.appended(path, from, resumed.pos).messages);
            const latest = spokenState();
            if (latest?.receipt !== spoken?.receipt) {
              await sendWindow(latest, true);
            } else {
              pos = resumed.pos;
              cursor = captured.cursor;
              revision = captured.revision;
              verifiedVersion = revision?.version;
              await send({ type: "resume", ...page, pos, ...liveFields(live), ...(cursor && { spokenCursor: digest(cursor) }) });
              lastLive = live;
            }
          }
        } else {
          await sendWindow(spoken, stale);
        }
      } catch {
        await send({ type: "unavailable", reason: "Could not read the transcript file." });
        return;
      }

      let sinceHeartbeat = 0;
      while (!stream.aborted) {
        await sleep(POLL_MS);
        if (stream.aborted) break;
        sinceHeartbeat += POLL_MS;
        if (sinceHeartbeat >= HEARTBEAT_MS) {
          await stream.writeSSE({ data: "", event: "ping" });
          sinceHeartbeat = 0;
        }
        try {
          const target = spoken && conversation();
          if (target) {
            try {
              await withSpokenReadProofs(target, undefined, prepared => {
                if (prepared) spokenLedger.retryDeferredBindings(prepared);
              });
            } catch (error) {
              if (!(error instanceof SpokenTranscriptChanged || error instanceof SpokenTranscriptUnavailable)) throw error;
            }
          }
          const current = spokenState();
          if (current?.receipt !== spoken?.receipt) {
            await sendWindow(current, true);
            sinceHeartbeat = 0;
            continue;
          }
          const live = read.live?.(path);
          const liveChanged = live !== lastLive;
          const observed = current ? read.snapshot?.(path) : null;
          const size = observed?.size ?? statSync(path).size;
          if (current && observed && revision && cursor) {
            const growth = size - revision.size;
            const changed = observed.version !== revision.version;
            // Small appends spend at most one page or the growth itself on checking old bytes.
            // Idle polls can finish a pending check a chunk at a time.
            const budget = changed ? Math.min(HASH_CHUNK_BYTES, Math.max(4096, growth)) : HASH_CHUNK_BYTES;
            if ((changed && growth <= 0) || !await prefixStillMatches(cursor, observed.version, budget)) {
              await sendWindow(current, true);
              continue;
            }
            if (!changed && !liveChanged) continue;
          }
          if (size < pos) pos = 0; // truncated / rotated - re-read from the top
          const captured = await capture(current, pos, end => read.appended(path, pos, end), cursor, observed);
          const { messages, pos: next } = captured.frame;
          if (current && cursor && captured.before !== digest(cursor)) {
            await sendWindow(current, true);
            continue;
          }
          const advanced = next > pos;
          if (messages.length > 0 || (current && advanced) || liveChanged) {
            const from = pos;
            const page = await projectFrame(messages, captured.revision?.version, next, () => read.appended(path, from, next).messages);
            const latest = spokenState();
            if (latest?.receipt !== current?.receipt) {
              await sendWindow(latest, true);
              sinceHeartbeat = 0;
              continue;
            }
            await send({ type: "append", ...page, pos: next, ...(liveChanged && liveFields(live)),
              ...(captured.cursor && { spokenCursor: digest(captured.cursor) }) });
            lastLive = live;
            sinceHeartbeat = 0;
          }
          // Advance after publishing the native frame, including when disclosure verification is deferred.
          pos = next;
          if (current) {
            cursor = captured.cursor;
            revision = captured.revision;
          }
        } catch {
          // file briefly unavailable (rotation) - try again next tick
        }
      }
    }));
}
