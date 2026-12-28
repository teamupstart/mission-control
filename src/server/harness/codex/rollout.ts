import { openSync, readSync, closeSync, statSync, fstatSync, readdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import type { PermissionMode, Session, ThinkingLevel } from "@shared/types.ts";
import { isLongContext } from "@shared/model.ts";
import { completeLines } from "../../util/file-tail.ts";
import type { RuntimeMetaRead } from "../types.ts";

// Reads an OpenAI Codex CLI "rollout" session file to surface the same runtime
// facts we read for Claude: model, reasoning effort, and context usage. Codex has
// no statusLine mechanism, so this is the only source. Rollouts live at
// <CODEX_HOME>/sessions/YYYY/MM/DD/rollout-<ISO>-<uuid>.jsonl, one JSON record per
// line: a `session_meta` header (cwd + start time), `turn_context` records
// (model + effort), and `event_msg` records including cumulative `token_count`.

/** Codex home, honoring CODEX_HOME; the sessions dir is injectable for tests. */
function codexSessionsDir(): string {
  const home = process.env.CODEX_HOME || join(homedir(), ".codex");
  return join(home, "sessions");
}

/** Bytes to scan from a rollout's tail for the latest turn/token records. */
const ROLLOUT_TAIL_BYTES = 128 * 1024;
/** Same ceiling as transcript history reads; never scan an unlimited log on a poll. */
const ROLLOUT_META_SCAN_BYTES = 16 * 1024 * 1024;
/** Bytes to read from a rollout's head to identify its session_meta. */
// Session metadata can embed the complete base instructions. Real 0.144.6 headers exceed
// 18 KB, so the old 16 KB cap cut valid JSON in half and made every such rollout invisible.
export const CODEX_HEAD_BYTES = 256 * 1024;
/** Cap on rollout files inspected per resolution, so a large history stays cheap. */
const SCAN_CAP = 400;
/** A cwd fallback only proves identity near process startup; `/clear` can mint later files. */
const FALLBACK_START_SLOP_MS = 30 * 1000;

/**
 * Retain a turn and the newest context reading only alongside the byte boundary
 * through which they were verified. Either can leave the tail between polls (one
 * large tool result is enough), so an uncovered gap must be read before reusing
 * them. File replacement/truncation invalidates the cache.
 */
type TurnMeta = Pick<RuntimeMetaRead, "modelId" | "thinkingLevel" | "effortRevision">;
/** The newest `token_count` reading, before it is reduced to a percentage. */
interface TokenReading { contextTokens: number | null; contextWindow: number | null }
interface TurnRecordProof { offset: number; length: number; digest: string }
interface RolloutTurnCache {
  fileId: string;
  size: number;
  mtimeMs: number;
  /** End of verified records, or a discarded oversized record prefix with nothing found. */
  checkedThrough: number;
  turn: TurnMeta | null;
  /** Recheck the source record before reusing a turn across file growth. */
  source: TurnRecordProof | null;
  tokens: TokenReading | null;
  /** Recheck the `token_count` record before reusing its reading across file growth. */
  tokenSource: TurnRecordProof | null;
}
const rolloutTurnMeta = new Map<string, RolloutTurnCache>();

/**
 * Forget the retained model/effort for every rollout not in `keep`.
 *
 * Keyed by PATH, and a `/clear` mints a new rollout file, so without this the map gains
 * an entry for every conversation the daemon has ever polled and gives none back.
 * `codexTranscript.retain` is the caller - it is already the tick that knows which
 * rollouts are still bound to a live session.
 */
export function retainRolloutMeta(keep: Set<string>): void {
  for (const path of rolloutTurnMeta.keys()) if (!keep.has(path)) rolloutTurnMeta.delete(path);
}

/** Numeric-name dir entries (YYYY / MM / DD), newest-first. */
function numericDirsDesc(dir: string, re: RegExp): string[] {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  return names.filter((n) => re.test(n)).sort((a, b) => b.localeCompare(a));
}

/** Read the first line of a file (bounded), for a rollout's session_meta header. */
export function readHeadLine(path: string): string | null {
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch {
    return null;
  }
  try {
    const size = statSync(path).size;
    const len = Math.min(size, CODEX_HEAD_BYTES);
    const buf = Buffer.allocUnsafe(len);
    const n = readSync(fd, buf, 0, len, 0);
    const text = buf.subarray(0, n).toString("utf8");
    const nl = text.indexOf("\n");
    return nl >= 0 ? text.slice(0, nl) : text;
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}

/** cwd + start time a rollout's session_meta header declares, or null. */
export interface CodexSessionMeta {
  cwd: string | null;
  start: number;
  sessionId: string | null;
  /** Internal guardian/worker rollouts share the parent's cwd but are not terminal sessions. */
  subagent: boolean;
}

export function parseSessionMeta(headLine: string | null): CodexSessionMeta | null {
  if (!headLine) return null;
  let o: Record<string, unknown>;
  try {
    o = JSON.parse(headLine) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (o.type !== "session_meta") return null;
  const payload = (o.payload ?? {}) as Record<string, unknown>;
  const cwd = typeof payload.cwd === "string" ? payload.cwd : null;
  const tsRaw = (typeof payload.timestamp === "string" && payload.timestamp) ||
    (typeof o.timestamp === "string" && o.timestamp) || "";
  const start = Date.parse(tsRaw);
  const sessionId = typeof payload.session_id === "string" ? payload.session_id :
    typeof payload.id === "string" ? payload.id : null;
  const source = payload.source;
  const subagent = payload.thread_source === "subagent" ||
    (!!source && typeof source === "object" && "subagent" in source);
  return { cwd, start: Number.isNaN(start) ? 0 : start, sessionId, subagent };
}

export function rolloutBelongsToSession(path: string, session: Pick<Session, "agentSessionId" | "cwd">): boolean {
  const meta = parseSessionMeta(readHeadLine(path));
  if (!meta || meta.subagent) return false;
  if (session.cwd && meta.cwd !== session.cwd) return false;
  if (session.agentSessionId) return meta.sessionId === session.agentSessionId;
  // A retained rollout path cannot establish the identity it is supposed to prove.
  // Without an agent session id, accept it only when this live session has a cwd that
  // matches the rollout's own recorded cwd; two absent identities prove nothing.
  return session.cwd !== null && meta.cwd === session.cwd;
}

/**
 * The rollout Codex named after this conversation (`rollout-<timestamp>-<conversation id>.jsonl`).
 * Reads directory names only, so unlike the content scan below it needs no cap: an idle resident's
 * conversation stays findable however many newer ones a busy machine has written.
 */
function findRolloutNamedFor(session: Pick<Session, "agentSessionId" | "cwd">, sessionsDir: string): string | null {
  const suffix = `-${session.agentSessionId}.jsonl`;
  for (const year of numericDirsDesc(sessionsDir, /^\d{4}$/)) {
    for (const month of numericDirsDesc(join(sessionsDir, year), /^\d{2}$/)) {
      for (const day of numericDirsDesc(join(sessionsDir, year, month), /^\d{2}$/)) {
        const dDir = join(sessionsDir, year, month, day);
        let files: string[];
        try {
          files = readdirSync(dDir).filter((f) => f.startsWith("rollout-") && f.endsWith(suffix));
        } catch {
          continue;
        }
        for (const f of files.sort((a, b) => b.localeCompare(a))) {
          const path = join(dDir, f);
          if (rolloutBelongsToSession(path, session)) return path;
        }
      }
    }
  }
  return null;
}

/**
 * Locate the rollout file for a Codex session. A known conversation id is looked up by file name
 * first. Otherwise, or when no file is named for it, match by cwd, choosing the one
 * whose start time is closest to the session's (two Codex sessions in the same
 * cwd can't be told apart more precisely than this). Scans newest-first and is
 * bounded by SCAN_CAP; `transcript.ts` beside this caches the result, so a walk
 * this size runs once per session rather than once per tick.
 * `sessionsDir` is injectable for tests.
 *
 * Takes no view on the session's agent: it is reachable only through
 * `HARNESSES.codex`, and an implementation re-deciding which harness it belongs to is
 * the hardcode the capability replaced.
 */
export function findRolloutForSession(
  session: Pick<Session, "agentSessionId" | "cwd" | "startedAt">,
  sessionsDir: string = codexSessionsDir(),
): string | null {
  if (!session.cwd) return null;
  if (session.agentSessionId) {
    const named = findRolloutNamedFor(session, sessionsDir);
    if (named) return named;
  }
  const target = session.cwd;
  const startedAt = session.startedAt;

  let best: { path: string; start: number } | null = null;
  let scanned = 0;

  for (const year of numericDirsDesc(sessionsDir, /^\d{4}$/)) {
    const yDir = join(sessionsDir, year);
    for (const month of numericDirsDesc(yDir, /^\d{2}$/)) {
      const mDir = join(yDir, month);
      for (const day of numericDirsDesc(mDir, /^\d{2}$/)) {
        const dDir = join(mDir, day);
        let files: string[];
        try {
          files = readdirSync(dDir).filter((f) => f.startsWith("rollout-") && f.endsWith(".jsonl"));
        } catch {
          continue;
        }
        files.sort((a, b) => b.localeCompare(a)); // newest-first (ISO ts in name)
        for (const f of files) {
          if (scanned++ >= SCAN_CAP) {
            return best && (startedAt == null || Math.abs(best.start - startedAt) <= FALLBACK_START_SLOP_MS)
              ? best.path : null;
          }
          const path = join(dDir, f);
          const meta = parseSessionMeta(readHeadLine(path));
          if (!meta || meta.subagent || meta.cwd !== target) continue;
          if (session.agentSessionId) {
            if (meta.sessionId === session.agentSessionId) return path;
            continue;
          }
          if (startedAt == null) return path; // no start to disambiguate -> newest match
          if (!best || Math.abs(meta.start - startedAt) < Math.abs(best.start - startedAt)) {
            best = { path, start: meta.start };
          }
        }
      }
    }
  }
  if (!best) return null;
  if (startedAt != null && Math.abs(best.start - startedAt) > FALLBACK_START_SLOP_MS) return null;
  return best.path;
}

/** Map a Codex reasoning-effort string onto our shared ThinkingLevel, or null. */
export function normalizeEffort(effort: unknown): ThinkingLevel | null {
  if (typeof effort !== "string") return null;
  switch (effort.toLowerCase()) {
    case "low":
    case "medium":
    case "high":
    case "xhigh":
    case "max":
      return effort.toLowerCase() as ThinkingLevel;
    case "minimal":
      return "low";
    case "ultra":
      return "max";
    default:
      return null;
  }
}

/**
 * Derive runtime metadata from rollout lines: the newest `turn_context` (model +
 * effort) and the newest `token_count` event (current-turn usage + window size).
 * Returns null when neither is present. Pure, for testing.
 */
export function parseRolloutMeta(lines: string[]): RuntimeMetaRead | null {
  const { meta, tokens } = parseRolloutRecords(lines);
  return meta.modelId || (tokens?.contextTokens ?? null) !== null || meta.thinkingLevel ? meta : null;
}

/** Context numbers from a token reading; a percentage needs both a count and a window. */
function contextMeta(tokens: TokenReading | null): Pick<RuntimeMetaRead, "contextTokens" | "contextWindow" | "contextPct" | "longContext"> {
  const contextTokens = tokens?.contextTokens ?? null;
  const contextWindow = tokens?.contextWindow ?? null;
  const contextPct =
    contextTokens !== null && contextWindow && contextWindow > 0
      ? Math.round(Math.min(100, (contextTokens / contextWindow) * 100))
      : null;
  return {
    contextTokens: contextPct !== null ? contextTokens : null,
    contextWindow: contextPct !== null ? contextWindow : null,
    contextPct,
    longContext: isLongContext(contextWindow),
  };
}

interface RolloutRecords {
  meta: RuntimeMetaRead;
  turnLine: number;
  /** The newest `token_count` record's reading and line, or null when the lines hold none. */
  tokens: TokenReading | null;
  tokenLine: number;
}

function parseRolloutRecords(lines: string[]): RolloutRecords {
  let modelId: string | null = null;
  let thinkingLevel: ThinkingLevel | null = null;
  let effortRevision: string | null = null;
  let contextTokens: number | null = null;
  let contextWindow: number | null = null;
  let haveTurn = false;
  let haveTokens = false;
  let turnLine = -1;
  let tokenLine = -1;

  for (let i = lines.length - 1; i >= 0 && (!haveTurn || !haveTokens); i--) {
    const line = lines[i]!.trim();
    if (!line || line[0] !== "{") continue;
    let o: Record<string, unknown>;
    try {
      o = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    const payload = (o.payload ?? {}) as Record<string, unknown>;
    if (!haveTurn && o.type === "turn_context") {
      if (typeof payload.model === "string") modelId = payload.model;
      thinkingLevel = normalizeEffort(payload.effort);
      effortRevision = typeof o.timestamp === "string" ? o.timestamp : null;
      haveTurn = true;
      turnLine = i;
    } else if (!haveTokens && o.type === "event_msg" && payload.type === "token_count") {
      const info = (payload.info ?? {}) as Record<string, unknown>;
      // `total_token_usage` is cumulative across the rollout and can exceed the context
      // window many times over. `last_token_usage` is the current request's context and
      // resets naturally when Codex clears/compacts the conversation.
      const usage = (info.last_token_usage ?? {}) as Record<string, unknown>;
      if (typeof usage.total_tokens === "number") contextTokens = usage.total_tokens;
      if (typeof info.model_context_window === "number") contextWindow = info.model_context_window;
      haveTokens = true;
      tokenLine = i;
    }
  }

  const tokens = haveTokens ? { contextTokens, contextWindow } : null;
  return {
    turnLine,
    tokens,
    tokenLine,
    meta: { modelId, ...contextMeta(tokens), thinkingLevel, effortRevision },
  };
}

/** Preserve the exact source bytes, including its leading record boundary, as a digest. */
function turnRecordProof(window: Buffer, offset: number, line: number): TurnRecordProof {
  let start = offset > 0 ? window.indexOf(0x0a) + 1 : 0;
  for (let i = 0; i < line; i++) start = window.indexOf(0x0a, start) + 1;
  const newline = window.indexOf(0x0a, start);
  const end = newline >= 0 ? newline + 1 : window.length;
  if (start > 0) start--; // A surviving JSON suffix is not proof of a whole record.
  const record = window.subarray(start, end);
  return { offset: offset + start, length: record.length, digest: createHash("sha256").update(record).digest("hex") };
}

/** The retained model/effort and context reading a window read settled on. */
interface RolloutWindow { lines: string[]; turn: TurnMeta | null; tokens: TokenReading | null }

/**
 * Read a stable file window and find the newest turn and the newest `token_count`,
 * growing backwards only when the tail leaves a gap since the last read. The head is
 * never evidence of the current model. If the scan ceiling is reached, leave whatever
 * is still missing unknown instead.
 *
 * The context reading has to grow with the model: one iteration's large tool results can
 * push every `token_count` out of the tail, and nothing writes a fresh one until another
 * turn runs. A resident that cannot read its context will not start that turn.
 */
function readRolloutWindow(path: string): RolloutWindow {
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch {
    rolloutTurnMeta.delete(path);
    return { lines: [], turn: null, tokens: null };
  }
  try {
    const stat = fstatSync(fd);
    const { size, mtimeMs } = stat;
    const fileId = `${stat.dev}:${stat.ino}`;
    const previous = rolloutTurnMeta.get(path);
    let cached = previous?.fileId === fileId && size >= previous.size &&
      (size !== previous.size || mtimeMs === previous.mtimeMs) ? previous : undefined;
    const read = (bytes: number, offset = size - bytes): Buffer => {
      const buf = Buffer.allocUnsafe(bytes);
      if (readSync(fd, buf, 0, bytes, offset) !== bytes) throw new Error("rollout changed during read");
      return buf;
    };
    let bytes = Math.min(size, ROLLOUT_TAIL_BYTES);
    const tail = read(bytes);
    const lines = completeLines(tail, bytes < size, false);
    // An unchanged tail need not include the newline found by the previous wider
    // scan. Preserve that retry boundary along with the retained result.
    if (cached && size === cached.size) return { lines, turn: cached.turn, tokens: cached.tokens };
    let scanned = tail;
    let window = lines;
    let turn: TurnMeta | null = null;
    let source: TurnRecordProof | null = null;
    let haveTurn = false;
    let tokens: TokenReading | null = null;
    let tokenSource: TurnRecordProof | null = null;
    let haveTokens = false;
    // Size and inode alone cannot distinguish an append from a growing in-place
    // rewrite. Validate a retained record itself, even if both end windows match.
    const verified = (proof: TurnRecordProof | null): boolean => {
      if (!proof) return true;
      const record = proof.offset >= size - bytes
        ? scanned.subarray(proof.offset - (size - bytes), proof.offset - (size - bytes) + proof.length)
        : read(proof.length, proof.offset);
      return createHash("sha256").update(record).digest("hex") === proof.digest;
    };
    for (;;) {
      const parsed = parseRolloutRecords(window);
      const found = parsed.meta;
      if (!haveTurn && found.modelId) {
        turn = { modelId: found.modelId, thinkingLevel: found.thinkingLevel, effortRevision: found.effortRevision };
        source = turnRecordProof(scanned, size - bytes, parsed.turnLine);
        haveTurn = true;
      }
      if (!haveTokens && parsed.tokens) {
        tokens = parsed.tokens;
        tokenSource = turnRecordProof(scanned, size - bytes, parsed.tokenLine);
        haveTokens = true;
      }
      if (haveTurn && haveTokens) break;
      // An overlap with the last verified boundary proves there is no unseen turn or
      // reading between this window and the retained result, even when that result is
      // unknown because an earlier scan reached the ceiling.
      if (cached && size - bytes < cached.checkedThrough) {
        if ((haveTurn || verified(cached.source)) && (haveTokens || verified(cached.tokenSource))) {
          if (!haveTurn) { turn = cached.turn; source = cached.source; }
          if (!haveTokens) { tokens = cached.tokens; tokenSource = cached.tokenSource; }
          break;
        }
        cached = undefined;
      }
      if (bytes >= Math.min(size, ROLLOUT_META_SCAN_BYTES)) break;
      bytes = Math.min(size, ROLLOUT_META_SCAN_BYTES, bytes * 2);
      scanned = read(bytes);
      window = completeLines(scanned, bytes < size, false);
    }
    const lastNewline = scanned.lastIndexOf(0x0a);
    let checkedThrough = lastNewline >= 0 ? size - scanned.length + lastNewline + 1 : 0;
    if (lastNewline < 0 && !turn && !tokens && (bytes === ROLLOUT_META_SCAN_BYTES ||
      (cached && size - bytes < cached.checkedThrough))) {
      // No newline within the scan ceiling means this record cannot be parsed
      // within our budget, even after it finishes. Overlap without a newline can
      // only reach a previously discarded prefix, not a complete-record boundary.
      // Advance through that prefix; completeLines still drops it on future reads.
      checkedThrough = size;
    }
    rolloutTurnMeta.set(path, {
      fileId, size, mtimeMs, turn, source, tokens, tokenSource, checkedThrough,
    });
    return { lines, turn, tokens };
  } catch {
    rolloutTurnMeta.delete(path);
    return { lines: [], turn: null, tokens: null };
  } finally {
    closeSync(fd);
  }
}

function readRetainedRolloutMeta({ turn, tokens }: RolloutWindow): RuntimeMetaRead | null {
  if (!turn && (tokens?.contextTokens ?? null) === null) return null;
  return {
    modelId: turn?.modelId ?? null,
    ...contextMeta(tokens),
    thinkingLevel: turn?.thinkingLevel ?? null,
    effortRevision: turn?.effortRevision ?? null,
  };
}

/** Read a rollout file's tail and derive its runtime metadata, or null. */
export function readRolloutMeta(path: string): RuntimeMetaRead | null {
  return readRetainedRolloutMeta(readRolloutWindow(path));
}

function recordTime(o: Record<string, unknown>, payload: Record<string, unknown>): number {
  // Lifecycle payloads round to whole seconds. The JSONL timestamp preserves the
  // ordering against a terminal write made earlier in that same second.
  const raw = typeof o.timestamp === "string" ? Date.parse(o.timestamp) : NaN;
  if (!Number.isNaN(raw)) return raw;
  for (const value of [payload.completed_at, payload.started_at]) {
    if (typeof value === "number" && Number.isFinite(value)) return value < 1e12 ? value * 1000 : value;
  }
  return 0;
}

/** Newest Codex lifecycle marker in a rollout tail. */
export function parseRolloutActivity(lines: string[]): import("../types.ts").SessionActivityRead | null {
  let latest: import("../types.ts").SessionActivityRead | null = null;
  let started: { id: unknown; at: number } | null = null;
  for (const line of lines) {
    let o: Record<string, unknown>;
    try { o = JSON.parse(line) as Record<string, unknown>; } catch { continue; }
    if (o.type !== "event_msg") continue;
    const p = (o.payload ?? {}) as Record<string, unknown>;
    if (p.type !== "task_started" && p.type !== "task_complete" && p.type !== "turn_aborted") continue;
    const at = recordTime(o, p);
    if (p.type === "task_started") started = { id: p.turn_id, at };
    // Only retain a start belonging to this lifecycle marker. A tail containing
    // just a completion cannot prove when its turn began.
    const turnStartedAt = started && started.id === p.turn_id ? started.at : undefined;
    latest = {
      state: p.type === "task_started" ? "working" : "idle", lastActivity: at,
      ...(turnStartedAt === undefined ? {} : { turnStartedAt }),
    };
  }
  return latest;
}

/**
 * Map Codex's newest turn_context permissions onto its four built-in `/permissions`
 * choices. These fields are written on every turn by codex-cli 0.145.0, including after
 * a live profile change; an unknown/custom combination remains null instead of being
 * presented as the nearest built-in profile.
 */
export function parseRolloutPermissionModeRead(
  lines: string[],
): { mode: PermissionMode | null; revision: string | null } | null {
  for (let i = lines.length - 1; i >= 0; i--) {
    let o: Record<string, unknown>;
    try { o = JSON.parse(lines[i]!) as Record<string, unknown>; } catch { continue; }
    if (o.type !== "turn_context") continue;
    const p = (o.payload ?? {}) as Record<string, unknown>;
    const sandbox = (p.sandbox_policy ?? {}) as Record<string, unknown>;
    const sandboxType = sandbox.type;
    const approval = p.approval_policy;
    const reviewer = p.approvals_reviewer;

    let mode: PermissionMode | null = null;
    if (sandboxType === "danger-full-access" && approval === "never") mode = "fullAccess";
    if (sandboxType === "read-only" && approval === "on-request") mode = "readOnly";
    if (sandboxType === "workspace-write" && approval === "on-request") {
      mode = reviewer === "auto_review" ? "approveForMe" : "askForApproval";
    }
    return {
      mode,
      revision: typeof o.timestamp === "string" ? o.timestamp : null,
    };
  }
  return null;
}

export function parseRolloutPermissionMode(lines: string[]): PermissionMode | null {
  return parseRolloutPermissionModeRead(lines)?.mode ?? null;
}

/** Live counters and lifecycle use the tail; model identity may need a bounded older window. */
export function readRolloutPassive(path: string): import("../types.ts").TranscriptPassiveRead {
  const read = readRolloutWindow(path);
  const { lines } = read;
  const permission = parseRolloutPermissionModeRead(lines);
  return {
    meta: readRetainedRolloutMeta(read),
    activity: parseRolloutActivity(lines),
    permissionMode: permission?.mode ?? null,
    permissionModeRevision: permission?.revision ?? null,
    usage: parseRolloutUsage(lines),
    rateLimits: parseRolloutRateLimits(lines),
  };
}

export function parseRolloutRateLimits(lines: string[]): import("@shared/types.ts").RateLimitSource | null {
  for (let i = lines.length - 1; i >= 0; i--) {
    let o: Record<string, unknown>;
    try { o = JSON.parse(lines[i]!) as Record<string, unknown>; } catch { continue; }
    const p = (o.payload ?? {}) as Record<string, unknown>;
    if (o.type !== "event_msg" || p.type !== "token_count") continue;
    const rl = p.rate_limits as Record<string, unknown> | undefined;
    if (!rl) continue;
    const windows: import("@shared/types.ts").RateLimitWindow[] = [];
    for (const id of ["primary", "secondary"] as const) {
      const w = rl[id] as Record<string, unknown> | null | undefined;
      if (!w || typeof w.used_percent !== "number" || typeof w.resets_at !== "number" || typeof w.window_minutes !== "number") continue;
      const mins = w.window_minutes;
      const label = mins % 10080 === 0 ? `${mins / 10080}-week` : mins % 1440 === 0 ? `${mins / 1440}-day` : mins % 60 === 0 ? `${mins / 60}-hour` : `${mins}-min`;
      windows.push({ id, label, durationMinutes: mins, usedPercentage: w.used_percent, resetsAt: w.resets_at });
    }
    if (!windows.length) return null;
    const updatedAt = typeof o.timestamp === "string" ? Date.parse(o.timestamp) || Date.now() : Date.now();
    return { source: "codex", windows, updatedAt };
  }
  return null;
}

export function parseRolloutUsage(lines: string[]): import("@shared/types.ts").SessionCost | null {
  for (let i = lines.length - 1; i >= 0; i--) {
    let o: Record<string, unknown>;
    try { o = JSON.parse(lines[i]!) as Record<string, unknown>; } catch { continue; }
    const p = (o.payload ?? {}) as Record<string, unknown>;
    if (o.type !== "event_msg" || p.type !== "token_count") continue;
    const info = (p.info ?? {}) as Record<string, unknown>;
    const u = (info.total_token_usage ?? {}) as Record<string, unknown>;
    const num = (key: string): number => typeof u[key] === "number" ? Math.max(0, u[key] as number) : 0;
    const cached = num("cached_input_tokens");
    return {
      costUsd: null,
      basis: "unpriced",
      pricingModels: [],
      pricingVersions: [],
      input: Math.max(0, num("input_tokens") - cached),
      cacheRead: cached,
      cacheWrite: 0,
      output: num("output_tokens"),
      reasoningOutput: num("reasoning_output_tokens"),
      updatedAt: typeof o.timestamp === "string" ? Date.parse(o.timestamp) || Date.now() : Date.now(),
    };
  }
  return null;
}
