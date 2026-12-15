import { randomUUID } from "node:crypto";
import { longAnswerLevel } from "@shared/voice-direct-answers.ts";
import {
  CALL_HOLD_LIMIT, estimatedSpeechMs, HELD_LINE_KINDS, type CallHoldList, type CallHoldSummary, type HeldLine,
} from "@shared/voice-call-holds.ts";
import { openDb } from "../db.ts";

// The one owner of spoken replies held during a call (schema 125, `voice_call_holds` and
// `voice_call_hold_state`). The voice state decides when a line is held and plays a line back
// through the speech manager; this module keeps the list, its bound and its read marks, and
// sequences Play all. Unlike every other spoken line, a held line's words are stored, because
// the operator reads and plays them after the call, possibly after a restart. They are deleted
// when the line is cleared or dropped, when the next call starts once the line was read, and all
// at once whenever Voice or the preview is off (`discardIfAny`).

/** Where the list is kept. The daemon's is the database; a test hands in `memoryCallHoldStore`. */
export interface CallHoldStore {
  load(): { lines: HeldLine[]; dropped: number };
  insert(line: HeldLine): void;
  remove(ids: readonly string[]): void;
  markRead(ids: readonly string[], at: number): void;
  clear(): void;
  setDropped(count: number): void;
}

interface Row {
  id: string; held_at: number; speaker: string; name: string; voice_id: string; kind: string; text: string;
  estimated_ms: number; read_at: number | null; spoken_level: string | null;
}

function lineFromRow(row: Row): HeldLine | null {
  const kind = HELD_LINE_KINDS.find(candidate => candidate === row.kind);
  if (!kind) return null;
  const level = longAnswerLevel(row.spoken_level);
  return { id: row.id, heldAt: row.held_at, speaker: row.speaker, name: row.name, voiceId: row.voice_id, kind,
    text: row.text, ...(level && { level }), estimatedMs: row.estimated_ms, readAt: row.read_at };
}

export function databaseCallHoldStore(): CallHoldStore {
  const placeholders = (ids: readonly string[]) => ids.map(() => "?").join(", ");
  return {
    load() {
      const d = openDb();
      // Insertion order breaks a tie: two lines held in the same millisecond keep the order they were held in.
      const rows = d.prepare("SELECT * FROM voice_call_holds ORDER BY held_at, rowid").all() as unknown as Row[];
      const state = d.prepare("SELECT dropped FROM voice_call_hold_state WHERE id = 1").get() as { dropped: number } | undefined;
      return { lines: rows.flatMap(row => lineFromRow(row) ?? []), dropped: state?.dropped ?? 0 };
    },
    insert(line) {
      openDb().prepare(`INSERT INTO voice_call_holds (id, held_at, speaker, name, voice_id, kind, text, estimated_ms, read_at, spoken_level)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(line.id, line.heldAt, line.speaker, line.name, line.voiceId, line.kind,
        line.text, line.estimatedMs, line.readAt, line.level ?? null);
    },
    remove(ids) {
      if (ids.length) openDb().prepare(`DELETE FROM voice_call_holds WHERE id IN (${placeholders(ids)})`).run(...ids);
    },
    markRead(ids, at) {
      if (ids.length) openDb().prepare(`UPDATE voice_call_holds SET read_at = ? WHERE read_at IS NULL AND id IN (${placeholders(ids)})`).run(at, ...ids);
    },
    clear() {
      const d = openDb();
      d.exec("DELETE FROM voice_call_holds");
      d.exec("DELETE FROM voice_call_hold_state");
    },
    setDropped(count) {
      openDb().prepare(`INSERT INTO voice_call_hold_state (id, dropped) VALUES (1, ?)
        ON CONFLICT(id) DO UPDATE SET dropped = excluded.dropped`).run(count);
    },
  };
}

/** A store that forgets on restart, for tests and for a store built without the daemon's. */
export function memoryCallHoldStore(seed: { lines?: HeldLine[]; dropped?: number } = {}): CallHoldStore & { snapshot(): { lines: HeldLine[]; dropped: number } } {
  let lines = (seed.lines ?? []).map(line => ({ ...line }));
  let dropped = seed.dropped ?? 0;
  return {
    load: () => ({ lines: lines.map(line => ({ ...line })), dropped }),
    insert: line => { lines.push({ ...line }); },
    remove: ids => { lines = lines.filter(line => !ids.includes(line.id)); },
    markRead: (ids, at) => { for (const line of lines) if (line.readAt === null && ids.includes(line.id)) line.readAt = at; },
    clear: () => { lines = []; dropped = 0; },
    setDropped: count => { dropped = count; },
    snapshot: () => ({ lines: lines.map(line => ({ ...line })), dropped }),
  };
}

/** How a line played back ended, as the queue needs it. */
export type HeldPlaybackOutcome = "finished" | "stopped" | "failed";

/** Plays one held line through the speech manager. The voice state implements it. */
export interface HeldLinePlayer {
  /**
   * Start `line`, calling `done` exactly once when it ends, possibly before this returns. Returns
   * why it cannot start (and then never calls `done`), or null once it started.
   */
  play(line: HeldLine, done: (outcome: HeldPlaybackOutcome) => void): string | null;
  /** Stop the line `play` last started, if it is still playing. */
  stop(): void;
}

export interface CallHoldDeps {
  store: CallHoldStore;
  wallNow(): number;
  /** Something the summary or the list shows changed: publish the voice state. */
  changed(): void;
  player?: HeldLinePlayer;
}

export type HeldLineInput = Pick<HeldLine, "speaker" | "name" | "voiceId" | "kind" | "text" | "level">;

export class CallHoldQueue {
  private lines: HeldLine[] = [];
  private dropped = 0;
  private since: number | null = null;
  private revision = 0;
  private sequence: string[] = [];
  private current: string | null = null;
  private playError: string | null = null;
  /** Advances whenever a playback is superseded, so a late `done` from it is ignored. */
  private playback = 0;
  private loaded = false;
  /** The stored list could not be read: its words may still be on disk, so a purge must still delete them. */
  private unreadableStore = false;
  private readonly source = randomUUID();

  constructor(private readonly deps: CallHoldDeps) {}

  /** Read the stored list once, on first use, so a store that cannot be read yet fails late. */
  private ensureLoaded(): void {
    if (this.loaded) return;
    this.loaded = true;
    try {
      const stored = this.deps.store.load();
      this.lines = stored.lines.sort((a, b) => a.heldAt - b.heldAt);
      this.dropped = stored.dropped;
    } catch (error) {
      this.unreadableStore = true;
      console.warn("[voice] held replies could not be read:", error instanceof Error ? error.message : error);
    }
  }

  private persist(write: (store: CallHoldStore) => void): void {
    try { write(this.deps.store); }
    catch (error) { console.warn("[voice] held replies could not be saved:", error instanceof Error ? error.message : error); }
  }

  private bump(): void {
    this.revision++;
    this.deps.changed();
  }

  /** A call began: hold from now. Lines the operator already played or read belong to the last call. */
  callStarted(): void {
    this.ensureLoaded();
    this.stopPlayback();
    this.since = this.deps.wallNow();
    const read = this.lines.filter(line => line.readAt !== null).map(line => line.id);
    if (read.length) {
      this.lines = this.lines.filter(line => line.readAt === null);
      this.persist(store => store.remove(read));
    }
    this.bump();
  }

  /** The call ended. Nothing plays on its own: the list waits for the operator. */
  callEnded(): void {
    this.since = null;
    this.bump();
  }

  get holding(): boolean { return this.since !== null; }

  /** Keep a line that would have spoken now. The oldest line goes first past `CALL_HOLD_LIMIT`. */
  hold(input: HeldLineInput): HeldLine {
    this.ensureLoaded();
    const line: HeldLine = { id: randomUUID(), heldAt: this.deps.wallNow(), ...input,
      estimatedMs: estimatedSpeechMs(input.text), readAt: null };
    const evicted: string[] = [];
    while (this.lines.length - evicted.length >= CALL_HOLD_LIMIT) {
      const remaining = this.lines.filter(candidate => !evicted.includes(candidate.id));
      const victim = remaining.find(candidate => candidate.readAt !== null) ?? remaining[0]!;
      if (victim.readAt === null) this.dropped++;
      evicted.push(victim.id);
    }
    if (evicted.length) {
      this.lines = this.lines.filter(candidate => !evicted.includes(candidate.id));
      this.persist(store => { store.remove(evicted); store.setDropped(this.dropped); });
    }
    this.lines.push(line);
    this.persist(store => store.insert(line));
    this.bump();
    return { ...line };
  }

  has(id: string): boolean {
    this.ensureLoaded();
    return this.lines.some(line => line.id === id);
  }

  /** Mark lines read without playing them: they leave the count and stay listed. All when no ids. */
  markRead(ids?: readonly string[]): void {
    this.ensureLoaded();
    const at = this.deps.wallNow();
    const marked = this.lines.filter(line => line.readAt === null && (!ids || ids.includes(line.id)));
    for (const line of marked) line.readAt = at;
    if (marked.length) this.persist(store => store.markRead(marked.map(line => line.id), at));
    this.playError = null;
    this.bump();
  }

  /**
   * The list is out of reach (Voice or the Spoken inbox announcements preview is off, so no panel or
   * route can show or clear it): delete what it holds, words included. Nothing happens when empty.
   */
  discardIfAny(): void {
    this.ensureLoaded();
    if (!this.lines.length && !this.dropped && !this.unreadableStore) return;
    // A failed delete is retried at the next publication.
    this.clear();
  }

  /**
   * Empty the list, stopping any line it is playing. The stored words go first: when they cannot
   * be deleted the list is kept, so a restart cannot bring back words reported cleared, and the
   * caller says so. Returns whether the list was emptied.
   */
  clear(): boolean {
    this.ensureLoaded();
    try { this.deps.store.clear(); }
    catch (error) {
      console.warn("[voice] held replies could not be deleted:", error instanceof Error ? error.message : error);
      return false;
    }
    this.unreadableStore = false;
    this.stopPlayback();
    this.lines = [];
    this.dropped = 0;
    this.playError = null;
    this.bump();
    return true;
  }

  /**
   * Play the named lines, or every unread line, oldest first, one after another. A line played to
   * the end is marked read; any other ending stops the sequence. Returns why it cannot start.
   */
  play(ids?: readonly string[]): string | null {
    this.ensureLoaded();
    const wanted = this.lines.filter(line => ids ? ids.includes(line.id) : line.readAt === null);
    if (!wanted.length) return ids ? "That reply is no longer held." : "Nothing is waiting to play.";
    if (!this.deps.player) return "Playback is unavailable.";
    this.stopPlayback(false);
    this.playError = null;
    this.sequence = wanted.map(line => line.id);
    return this.next();
  }

  private next(): string | null {
    const id = this.sequence.shift();
    const line = id === undefined ? undefined : this.lines.find(candidate => candidate.id === id);
    if (id !== undefined && !line) return this.next();
    const token = ++this.playback;
    this.current = line?.id ?? null;
    this.bump();
    if (!line) return null;
    const refused = this.deps.player!.play({ ...line }, outcome => {
      if (token !== this.playback) return;
      this.current = null;
      if (outcome === "finished") {
        const at = this.deps.wallNow();
        const played = this.lines.find(candidate => candidate.id === line.id);
        if (played && played.readAt === null) {
          played.readAt = at;
          this.persist(store => store.markRead([line.id], at));
        }
        this.next();
        return;
      }
      this.sequence = [];
      if (outcome === "failed") this.playError = "The reply did not finish playing. Try again.";
      this.bump();
    });
    if (refused !== null) {
      this.playback++;
      this.current = null;
      this.sequence = [];
      this.playError = refused;
      this.bump();
    }
    return refused;
  }

  /** Stop playing and forget the rest of a Play all. */
  stopPlayback(publish = true): void {
    const playing = this.current !== null || this.sequence.length > 0;
    this.playback++;
    this.sequence = [];
    if (this.current !== null) {
      this.current = null;
      this.deps.player?.stop();
    }
    if (playing && publish) this.bump();
  }

  summary(): CallHoldSummary {
    this.ensureLoaded();
    return {
      active: this.since !== null, since: this.since,
      unread: this.lines.filter(line => line.readAt === null).length, total: this.lines.length,
      dropped: this.dropped, playing: this.current ?? this.sequence[0] ?? null, playError: this.playError,
      revision: this.revision, source: this.source,
    };
  }

  list(): CallHoldList {
    return { summary: this.summary(), lines: this.lines.map(line => ({ ...line })) };
  }
}
