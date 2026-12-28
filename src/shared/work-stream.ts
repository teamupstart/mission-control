import { isTerminalTask } from "./task-status.ts";
import type { AgentType, SessionState, TaskStatus } from "./types.ts";

/**
 * Work streams: named cross-repository groups of tasks and their sessions.
 *
 * Browser-safe domain owner (no `node:` imports). Server-side ULID minting with `node:crypto`
 * lives in `src/server/work-streams/`.
 */

/**
 * `ws_` followed by a canonical 26-character Crockford base32 ULID.
 * Persisted identifier: prefix and format are final once shipped.
 */
export const WORK_STREAM_ID_PREFIX = "ws_";
export const WORK_STREAM_ID_PATTERN = /^ws_[0-9A-HJKMNP-TV-Z]{26}$/;

/** Crockford base32: no I, L, O or U. */
const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const TIME_CHARS = 10;
const RANDOM_BYTES = 10;
const MAX_TIME = 281_474_976_710_655;

export function isWorkStreamId(value: unknown): value is string {
  return typeof value === "string" && WORK_STREAM_ID_PATTERN.test(value);
}

/**
 * Pure canonical ULID encoder for work streams, matching `encodeWorkUnitId`.
 * The daemon supplies 10 cryptographically random bytes.
 */
export function encodeWorkStreamId(timeMs: number, random: Uint8Array): string {
  if (!Number.isSafeInteger(timeMs) || timeMs < 0 || timeMs > MAX_TIME) {
    throw new RangeError(`work stream time must be an integer from 0 to ${MAX_TIME}`);
  }
  if (random.length !== RANDOM_BYTES) {
    throw new RangeError(`work stream randomness must be ${RANDOM_BYTES} bytes`);
  }
  let time = "";
  let rest = timeMs;
  for (let i = 0; i < TIME_CHARS; i += 1) {
    time = CROCKFORD[rest % 32] + time;
    rest = Math.floor(rest / 32);
  }
  let entropy = "";
  let buffer = 0;
  let bits = 0;
  for (const byte of random) {
    buffer = (buffer << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      entropy += CROCKFORD[(buffer >> bits) & 31];
    }
    buffer &= (1 << bits) - 1;
  }
  return `${WORK_STREAM_ID_PREFIX}${time}${entropy}`;
}

export const WORK_STREAM_STATUSES = ["open", "archived"] as const;
export type WorkStreamStatus = (typeof WORK_STREAM_STATUSES)[number];

/**
 * The 18-color Work stream identity palette, ordered as three six-color families (warm,
 * green-to-sky, and deep-blue-to-slate) for clean 3x6 and 6x3 picker grids.
 *
 * Preserves every entry of `REPO_PALETTE` (Coral `#e0714a` first as the default, plus Lime,
 * Cyan, Indigo, Orchid, and Rose) so existing work streams keep their stored colors without
 * changing derived repository hashes.
 *
 * `color` is the canonical persisted hex and dark-skin token value (`--ws-color-<id>` in
 * `src/web/styles.css`); `lightColor` is the light-skin override in `daylight.css`, `paper.css`,
 * and `orca-light.css` so every swatch clears WCAG 3:1 non-text contrast in every theme while
 * staying perceptually distinct from every other swatch (`test/work-stream-db.test.ts` and
 * `test/skins.test.ts` pin both contracts).
 */
export const WORK_STREAM_PALETTE = [
  // Row 1: Warm & earth
  { id: "coral", name: "Coral", color: "#e0714a", lightColor: "#cc4a20" },
  { id: "crimson", name: "Crimson", color: "#ff4d5a", lightColor: "#bd1125" },
  { id: "amber", name: "Amber", color: "#ffa01c", lightColor: "#ad6400" },
  { id: "gold", name: "Gold", color: "#ffe34d", lightColor: "#857000" },
  { id: "bronze", name: "Bronze", color: "#b87c44", lightColor: "#663912" },
  { id: "sand", name: "Sand", color: "#e6d4b3", lightColor: "#806f54" },
  // Row 2: Green, teal & sky
  { id: "lime", name: "Lime", color: "#b9c33a", lightColor: "#5c7400" },
  { id: "emerald", name: "Emerald", color: "#22cc64", lightColor: "#128036" },
  { id: "mint", name: "Mint", color: "#80f5cc", lightColor: "#00826c" },
  { id: "sage", name: "Sage", color: "#86ad82", lightColor: "#52694d" },
  { id: "cyan", name: "Cyan", color: "#19b3b8", lightColor: "#00758c" },
  { id: "sky", name: "Sky", color: "#5cc8ff", lightColor: "#0972cc" },
  // Row 3: Deep blue, purple, pink & neutral
  { id: "cobalt", name: "Cobalt", color: "#4292ff", lightColor: "#123c99" },
  { id: "indigo", name: "Indigo", color: "#7b7ef0", lightColor: "#5544d6" },
  { id: "orchid", name: "Orchid", color: "#cc66e0", lightColor: "#9924b3" },
  { id: "rose", name: "Rose", color: "#ee6392", lightColor: "#c92059" },
  { id: "mauve", name: "Mauve", color: "#f2a6c8", lightColor: "#8f4a6b" },
  { id: "slate", name: "Slate", color: "#9aaabe", lightColor: "#47586b" },
] as const;

export type WorkStreamColorSpec = (typeof WORK_STREAM_PALETTE)[number];
export type WorkStreamColor = WorkStreamColorSpec["color"];
export type WorkStreamColorId = WorkStreamColorSpec["id"];

export const WORK_STREAM_COLORS = WORK_STREAM_PALETTE.map((entry) => entry.color) as unknown as readonly [
  WorkStreamColor,
  ...WorkStreamColor[],
];

/** Human-readable swatch names shared by dashboard pickers, modv2 launcher, command palette, and draft summaries. */
export const WORK_STREAM_COLOR_NAMES: Readonly<Record<WorkStreamColor, string>> = Object.fromEntries(
  WORK_STREAM_PALETTE.map((entry) => [entry.color, entry.name]),
) as Record<WorkStreamColor, string>;

/** Stable CSS token slug for each persisted work stream hex (`--ws-color-<id>`). */
export const WORK_STREAM_COLOR_IDS: Readonly<Record<WorkStreamColor, WorkStreamColorId>> = Object.fromEntries(
  WORK_STREAM_PALETTE.map((entry) => [entry.color, entry.id]),
) as Record<WorkStreamColor, WorkStreamColorId>;

export function workStreamColorLabel(color: string): string {
  return isWorkStreamColor(color) ? WORK_STREAM_COLOR_NAMES[color] : color;
}

export function workStreamColorId(color: string): WorkStreamColorId | null {
  return isWorkStreamColor(color) ? WORK_STREAM_COLOR_IDS[color] : null;
}

export function isWorkStreamColor(value: unknown): value is WorkStreamColor {
  return typeof value === "string" && (WORK_STREAM_COLORS as readonly string[]).includes(value);
}

export const WORK_STREAM_NAME_MIN = 1;
export const WORK_STREAM_NAME_MAX = 48;
export const WORK_STREAM_DEFAULT_NAME = "Default";

/** Maximum number of open named streams permitted via manual creation or manual reopen. */
export const WORK_STREAM_OPEN_CAP = 50;

/** Bounded reconnect snapshot and collection pagination limits. */
export const WORK_STREAM_SNAPSHOT_OPEN_LIMIT = 50;
export const WORK_STREAM_SNAPSHOT_ARCHIVED_LIMIT = 20;
export const WORK_STREAM_SNAPSHOT_MAX_BYTES = 72 * 1024;
export const WORK_STREAM_CURSOR_MAX_LENGTH = 256;

/** Bounded page size for on-demand archived/stream task history (`GET /api/work-streams/:id/tasks`). */
export const WORK_STREAM_TASKS_PAGE_LIMIT = 50;

export const WORK_STREAM_ARCHIVED_NAME_GUIDANCE = "Reopen it or choose another name.";

export function normalizeWorkStreamName(raw: string): string {
  return raw.trim();
}

export function workStreamNameKey(raw: string): string {
  return normalizeWorkStreamName(raw).toLowerCase();
}

export function validateWorkStreamName(
  raw: string,
): { ok: true; name: string; nameKey: string } | { ok: false; error: string } {
  const name = normalizeWorkStreamName(raw);
  if (name.length < WORK_STREAM_NAME_MIN) {
    return { ok: false, error: "Work stream name is required." };
  }
  if (name.length > WORK_STREAM_NAME_MAX) {
    return {
      ok: false,
      error: `Work stream name must be at most ${WORK_STREAM_NAME_MAX} characters.`,
    };
  }
  if (/[\r\n]/.test(name)) {
    return { ok: false, error: "Work stream name must be a single line." };
  }
  const nameKey = workStreamNameKey(name);
  if (nameKey === WORK_STREAM_DEFAULT_NAME.toLowerCase()) {
    return {
      ok: false,
      error: `"${WORK_STREAM_DEFAULT_NAME}" is reserved for the Default work stream.`,
    };
  }
  return { ok: true, name, nameKey };
}

/** Stored work stream record in SQLite. */
export interface WorkStreamRecord {
  id: string;
  name: string;
  nameKey: string;
  color: WorkStreamColor;
  status: WorkStreamStatus;
  firstTaskAt: number | null;
  createdAt: number;
  archivedAt: number | null;
  updatedAt: number;
}

/** Durable task counts grouped by lifecycle bucket. */
export interface WorkStreamTaskCounts {
  backlog: number;
  active: number;
  hibernated: number;
  done: number;
  failed: number;
  cancelled: number;
}

export const EMPTY_WORK_STREAM_TASK_COUNTS: WorkStreamTaskCounts = {
  backlog: 0,
  active: 0,
  hibernated: 0,
  done: 0,
  failed: 0,
  cancelled: 0,
};

/** Default stream counts carried separately from named summaries. */
export interface WorkStreamDefaultCounts extends WorkStreamTaskCounts {
  openSessions: number;
  needsYou: number;
}

export const EMPTY_WORK_STREAM_DEFAULT_COUNTS: WorkStreamDefaultCounts = {
  ...EMPTY_WORK_STREAM_TASK_COUNTS,
  openSessions: 0,
  needsYou: 0,
};

/**
 * Compact work stream summary carried in the bounded reconnect snapshot and paged list routes.
 * Intentionally excludes repository lists, task lists, and session lists to stay within 1 KiB
 * per summary and 72 KiB for the full snapshot field.
 */
export interface WorkStreamSummary {
  id: string;
  name: string;
  color: WorkStreamColor;
  status: WorkStreamStatus;
  firstTaskAt: number | null;
  createdAt: number;
  archivedAt: number | null;
  updatedAt: number;
  counts: WorkStreamTaskCounts;
  openSessions: number;
  needsYou: number;
}

/**
 * Bounded reconnect snapshot for Work streams, governed by `WORK_STREAM_SNAPSHOT_MAX_BYTES`,
 * `WORK_STREAM_SNAPSHOT_OPEN_LIMIT`, and `WORK_STREAM_SNAPSHOT_ARCHIVED_LIMIT`.
 * See `docs/event-stream.md#work-streams` for ordering and payload contracts.
 */
export interface WorkStreamSnapshot {
  open: WorkStreamSummary[];
  archived: WorkStreamSummary[];
  defaultCounts: WorkStreamDefaultCounts;
  totals: { open: number; archived: number };
  openCursor: string | null;
  archivedCursor: string | null;
  offPageNeedsYou: number;
}

export const EMPTY_WORK_STREAM_SNAPSHOT: WorkStreamSnapshot = {
  open: [],
  archived: [],
  defaultCounts: EMPTY_WORK_STREAM_DEFAULT_COUNTS,
  totals: { open: 0, archived: 0 },
  openCursor: null,
  archivedCursor: null,
  offPageNeedsYou: 0,
};

/**
 * One-time reason emitted on a live `work_stream_upsert` when an archived stream reopens
 * automatically (D7, D21, View 19 Option A). Never replayed on reconnect snapshot.
 */
export interface WorkStreamAutoReopenReason {
  kind: "task_resumed" | "task_inherited" | "reconciled";
  streamId: string;
  streamName: string;
  taskId: string;
  taskTitle: string;
  message: string;
}

export function formatAutoReopenMessage(
  streamName: string,
  taskTitle: string,
  kind: WorkStreamAutoReopenReason["kind"],
): string {
  if (kind === "task_inherited") {
    return `${streamName} reopened: ${taskTitle} joined this stream`;
  }
  return `${streamName} reopened: ${taskTitle} is working again`;
}

/**
 * Single rule governing automatic reopening (D7, D21):
 * an archived stream reopens whenever a task in it is non-terminal (backlog, dispatching,
 * running, or hibernated) or whenever a new task inherits it. A metadata edit on an already
 * terminal task never reopens an archived stream.
 */
export function shouldAutoReopenWorkStream(
  streamStatus: WorkStreamStatus,
  taskStatus: TaskStatus,
  isNewInheritedTask = false,
): boolean {
  if (streamStatus !== "archived") return false;
  if (isNewInheritedTask) return true;
  return !isTerminalTask(taskStatus);
}

/** Readiness input with dispatching and running distinguished for human blocker text. */
export interface WorkStreamReadinessInput {
  running: number;
  dispatching: number;
  hibernated: number;
  backlog: number;
  done: number;
  failed: number;
  cancelled: number;
  openSessions: number;
}

export type WorkStreamCompletionReadiness =
  | {
      ready: false;
      reason: string;
      blockers: { running: number; dispatching: number; hibernated: number };
    }
  | {
      ready: true;
      needsBacklogChoice: boolean;
      backlogCount: number;
      openSessionCount: number;
    };

/**
 * Shared completion readiness predicate (Section 3, D5, D6, D13, View 18 Option A).
 * - Any running, dispatching, or hibernated task blocks completion with a breakdown tooltip.
 * - Backlog tasks alone require an explicit move-to-default or cancel choice.
 * - Open sessions whose tasks are all finished are offered for optional Complete & close.
 * - Done, failed, and cancelled tasks do not block completion.
 */
export function workStreamCompletionReadiness(
  input: WorkStreamReadinessInput,
): WorkStreamCompletionReadiness {
  const parts: string[] = [];
  if (input.running > 0) parts.push(`${input.running} running`);
  if (input.dispatching > 0) parts.push(`${input.dispatching} dispatching`);
  if (input.hibernated > 0) parts.push(`${input.hibernated} hibernated`);
  if (parts.length > 0) {
    return {
      ready: false,
      reason: parts.join(", "),
      blockers: {
        running: input.running,
        dispatching: input.dispatching,
        hibernated: input.hibernated,
      },
    };
  }
  return {
    ready: true,
    needsBacklogChoice: input.backlog > 0,
    backlogCount: input.backlog,
    openSessionCount: input.openSessions,
  };
}

export type WorkStreamBacklogCompletionChoice = "move-to-default" | "cancel";

export interface WorkStreamOpenSession {
  sessionId: string;
  name: string;
  agent: AgentType;
  state: SessionState;
  taskId: string;
  taskTitle: string;
  taskStatus: TaskStatus;
  repoRoot: string | null;
}

export interface WorkStreamCompletionBlocker {
  taskId: string;
  title: string;
  status: "running" | "dispatching" | "hibernated";
  repoRoot: string;
}

export interface WorkStreamBacklogTaskRef {
  taskId: string;
  title: string;
  repoRoot: string;
}

/**
 * Dialog projection returned by `GET /api/work-streams/:id` (View 18 Option A).
 * Carries exact member identities, blockers, backlog tasks, bound open sessions,
 * touched repositories, and a state fingerprint validated on `POST /api/work-streams/:id/complete`.
 */
export interface WorkStreamCompletionProjection {
  revision: string;
  readiness: WorkStreamCompletionReadiness;
  blockers: WorkStreamCompletionBlocker[];
  backlogTasks: WorkStreamBacklogTaskRef[];
  openSessions: WorkStreamOpenSession[];
  touchedRepos: string[];
}

export interface WorkStreamDetail {
  stream: WorkStreamSummary;
  touchedRepos: string[];
  completion: WorkStreamCompletionProjection;
}

/** Paged list response for `GET /api/work-streams?status=open|archived&cursor=...`. */
export interface WorkStreamPage {
  status: WorkStreamStatus;
  streams: WorkStreamSummary[];
  nextCursor: string | null;
  total: number;
  defaultCounts: WorkStreamDefaultCounts;
  totals: { open: number; archived: number };
  offPageNeedsYou: number;
}

/** On-demand task history item for `GET /api/work-streams/:id/tasks?cursor=...` (D29, View 15 Option B). */
export interface WorkStreamTaskHistoryItem {
  id: string;
  title: string;
  repositories: string[];
  status: TaskStatus;
  createdAt: number;
  updatedAt: number;
  completedAt: number | null;
}

export interface WorkStreamTaskHistoryPage {
  streamId: string;
  tasks: WorkStreamTaskHistoryItem[];
  nextCursor: string | null;
  total: number;
}

/** Named reference blocking permanent deletion (D24, View 17 Option A). */
export interface WorkStreamReferenceDescriptor {
  kind: "schedule" | "task_source" | "ensemble";
  id: string;
  name: string;
  state: "active" | "paused" | "disabled" | "archived";
}

export type WorkStreamDeleteResult =
  | { ok: true; id: string }
  | { ok: false; reason: "not_found" | "disabled" | "unreadable_references"; error: string }
  | { ok: false; reason: "has_history"; error: string; firstTaskAt: number }
  | { ok: false; reason: "referenced"; error: string; references: WorkStreamReferenceDescriptor[] };

export interface WorkStreamSessionCloseFailure {
  sessionId: string;
  taskId: string;
  error: string;
}

export interface WorkStreamCancelFailure {
  taskId: string;
  title: string;
  error: string;
}

export type WorkStreamCompleteResult =
  | {
      ok: true;
      stream: WorkStreamSummary;
      movedToDefault: string[];
      cancelledTasks: string[];
      closedSessions: string[];
      sessionCloseFailures: WorkStreamSessionCloseFailure[];
    }
  | {
      ok: false;
      reason:
        | "not_found"
        | "already_archived"
        | "stale"
        | "blocked"
        | "backlog_choice_required"
        | "partial_cancel_failure"
        | "disabled";
      error: string;
      cancelledTasks?: string[];
      failedCancellations?: WorkStreamCancelFailure[];
      detail?: WorkStreamDetail;
    };
