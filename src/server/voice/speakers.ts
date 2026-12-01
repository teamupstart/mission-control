import { randomInt } from "node:crypto";
import { SPEAKER_VOICE_IDS } from "@shared/voice-announcements.ts";
import { openDb } from "../db.ts";

// The one owner of `voice_speakers`: which built-in voice each speaker was assigned, and whether
// the operator muted it. A row is created on first need with one uniformly random voice, through
// an INSERT that does nothing when a row already exists, so concurrent first uses, a legacy
// session and a restart all read the same single allocation. Repeats across speakers are fine.

type Random = (max: number) => number;

interface Row { voice_id: string; muted_at: number | null }

function read(sourceKey: string): Row | undefined {
  return openDb().prepare("SELECT voice_id, muted_at FROM voice_speakers WHERE source_key = ?").get(sourceKey) as Row | undefined;
}

/**
 * The session a runtime transfer replaced, so a session that moved runtimes keeps its voice
 * and mute. Committed transfers only.
 */
function predecessor(sourceKey: string): string | undefined {
  if (!sourceKey.startsWith("session:")) return undefined;
  const row = openDb().prepare(`SELECT source_session_id FROM session_runtime_transfers
    WHERE successor_session_id = ? AND state = 'adopted' ORDER BY created_at DESC LIMIT 1`)
    .get(sourceKey.slice("session:".length)) as { source_session_id?: string } | undefined;
  return row?.source_session_id ? `session:${row.source_session_id}` : undefined;
}

function ensure(sourceKey: string, random: Random, now: number, seen = new Set<string>()): Row {
  const existing = read(sourceKey);
  if (existing) return existing;
  seen.add(sourceKey);
  // A session that took over another's runtime is the same speaker. Resolve the predecessor's one
  // identity first, drawing it now if it never needed one, so both read the same voice whichever
  // is asked first.
  const before = predecessor(sourceKey);
  const inherited = before && !seen.has(before) ? ensure(before, random, now, seen) : undefined;
  const voice = inherited?.voice_id ?? SPEAKER_VOICE_IDS[random(SPEAKER_VOICE_IDS.length)]!;
  openDb().prepare(`INSERT INTO voice_speakers (source_key, voice_id, muted_at, created_at) VALUES (?, ?, ?, ?)
    ON CONFLICT(source_key) DO NOTHING`).run(sourceKey, voice, inherited?.muted_at ?? null, now);
  return read(sourceKey)!;
}

export class SpeakerStore {
  constructor(private readonly deps: { random?: Random; now?: () => number } = {}) {}

  private get random(): Random { return this.deps.random ?? (max => randomInt(max)); }
  private get now(): number { return (this.deps.now ?? Date.now)(); }

  /** Called inside adoption's transaction if discovery already exposed the successor. */
  adoptSession(sourceId: string, successorId: string): void {
    const successorKey = `session:${successorId}`;
    if (!read(successorKey)) return;
    const source = ensure(`session:${sourceId}`, this.random, this.now);
    openDb().prepare("UPDATE voice_speakers SET voice_id = ?, muted_at = COALESCE(?, muted_at) WHERE source_key = ?")
      .run(source.voice_id, source.muted_at, successorKey);
  }

  /** The voice this source speaks in, assigned once on first need. */
  voice(sourceKey: string): string {
    return ensure(sourceKey, this.random, this.now).voice_id;
  }

  muted(sourceKey: string): boolean {
    return read(sourceKey)?.muted_at != null;
  }

  setMuted(sourceKey: string, muted: boolean): void {
    ensure(sourceKey, this.random, this.now);
    openDb().prepare("UPDATE voice_speakers SET muted_at = ? WHERE source_key = ?").run(muted ? this.now : null, sourceKey);
  }
}

export const speakerStore = new SpeakerStore();
