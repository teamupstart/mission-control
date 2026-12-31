import { randomUUID } from "node:crypto";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import type { AgentType } from "@shared/types.ts";
import type { Finding } from "@shared/workflow-v2/details.ts";
import {
  V2_ID_PREFIX, type V2CardKind, type V2EvidenceKind, type V2MemberKind, type V2MessageKind,
  type V2MessageState, type V2ResultOutcome, type V2ResultState, type V2RoundStarter,
  type V2RunResult, type V2RunState, type V2Wait,
} from "@shared/workflow-v2/lists.ts";
import type { WorkflowDeliveryMode, WorkflowTriggerMode } from "@shared/workflow.ts";
import { inTransaction, openDb, type BindableDelivery } from "../db.ts";

// The seven `workflow2_*` tables. Nothing else in the daemon writes them, and nothing here decides
// anything: `decide.ts` decides, `engine.ts` calls this.

export interface PendingSubmission { summary: string; at: number }

export interface BindingRow {
  id: string;
  workflowVersionId: string;
  taskId: string | null;
  noteKey: string;
  sessionId: string | null;
  sessionAgent: AgentType;
  sessionName: string;
  sessionCwd: string;
  triggerMode: WorkflowTriggerMode;
  deliveryMode: WorkflowDeliveryMode;
  maxRepairRounds: number;
  judgeLimitRounds: number;
  judgeLimitThen: "skip" | "pause";
  state: "active" | "archived";
  /** A submission that waits for the operator to start the review. */
  pendingSubmission: PendingSubmission | null;
  remindedAt: number | null;
  turnFailure: string | null;
  turnFailureAt: number | null;
  continueTries: number;
  nextAt: number | null;
  sessionLeftAt: number | null;
  createdAt: number;
  updatedAt: number;
}

/** What a run decides for itself about one of its members, copied from the workflow when it starts. */
export interface MemberState {
  kind: V2MemberKind;
  name: string;
  /** How often a judge may send the work back. Null for a member without a limit. */
  limit: number | null;
  atLimit: "skip" | "pause";
  /** Whether it may be the reason for a card. Local Inspector may not. */
  mayAsk: boolean;
  recheck: boolean;
  off: boolean;
  /** Why it is off, for the run's notes. */
  offNote: string | null;
  feedback: string | null;
}

export interface RunPullRequest { repoSlot: string; url: string; number: number; state: "open" | "merged" | "closed" }

export interface RunRow {
  id: string;
  bindingId: string;
  workflowVersionId: string;
  state: V2RunState;
  result: V2RunResult | null;
  round: number;
  extraRounds: number;
  members: Record<string, MemberState>;
  acceptedAt: number | null;
  cardReviewId: string | null;
  cardKind: V2CardKind | null;
  /** The member the card is about, for a judge's limit and a Command. */
  cardNodeId: string | null;
  waitKind: V2Wait | null;
  nextAt: number | null;
  outage: unknown;
  prs: RunPullRequest[];
  notes: string[];
  endedReason: string | null;
  createdAt: number;
  updatedAt: number;
  endedAt: number | null;
}

export interface RoundMessage { role: string; text: string; at: number | null }

/** One repository's part of a copy. Null fields are things that couldn't be worked out. */
export interface CopyRepo {
  slot: string;
  name: string;
  root: string;
  /** Empty when nothing of this repository could be read. */
  commit: string;
  base: string | null;
  note: string | null;
  files: CopyFile[];
  insertions: number;
  deletions: number;
  /** The stored diff in V2's evidence folder, and how many of its bytes were left out. */
  diffSha: string | null;
  omittedBytes: number;
}
export interface CopyFile {
  path: string;
  /** Where a renamed file was. Its part of the patch is found by both names. */
  oldPath?: string;
  status: string;
  insertions: number | null;
  deletions: number | null;
}

/** All repositories at one moment. `after` is the step it was taken after, or null at the start. */
export interface Copy {
  after: string | null;
  takenAt: number;
  repos: CopyRepo[];
  /** Set once raw evidence retention let go of it. The file list stays. */
  removed?: true;
}

export interface RoundRow {
  id: string;
  runId: string;
  round: number;
  /** Who started it, or the key of the ensemble's result it was started for. */
  startedBy: V2RoundStarter | `ensemble:${string}`;
  summary: string;
  requestText: string;
  requestVersion: string | null;
  messages: RoundMessage[];
  copies: Copy[];
  outcome: "passed" | "failed" | null;
  createdAt: number;
  updatedAt: number;
}

export interface ResultRow {
  id: string;
  runId: string;
  round: number;
  nodeId: string;
  kind: V2MemberKind;
  state: V2ResultState;
  outcome: V2ResultOutcome | null;
  note: string | null;
  summary: string | null;
  findings: Finding[];
  tries: number;
  nextAt: number | null;
  firstFailedAt: number | null;
  error: string | null;
  runner: string | null;
  model: string | null;
  outputRef: string | null;
  exitCode: number | null;
  process: unknown;
  parts: unknown;
  reusedRound: number | null;
  createdAt: number;
  updatedAt: number;
  finishedAt: number | null;
}

export interface EvidenceRow {
  id: string;
  bindingId: string;
  /** Null until the round it belongs to has started. */
  runId: string | null;
  round: number | null;
  itemKey: string;
  kind: V2EvidenceKind;
  caption: string;
  repoSlot: string | null;
  path: string;
  /** Null when nothing was kept, or once raw evidence retention removed it. */
  sha256: string | null;
  bytes: number;
  mime: string;
  exitCode: number | null;
  replacedBy: string | null;
  droppedReason: string | null;
  createdAt: number;
  updatedAt: number;
}

/** Where the conversation stood when a message was typed. Written by `workflowV2Ledger`, which owns it. */
export type MessageAnchor = Omit<BindableDelivery, "id" | "noteKey" | "fingerprint"> & { transcriptPath: string | null };

export interface MessageRow {
  id: string;
  bindingId: string;
  runId: string | null;
  round: number | null;
  nodeId: string | null;
  kind: V2MessageKind;
  text: string;
  sessionId: string | null;
  state: V2MessageState;
  fingerprint: string;
  tries: number;
  nextAt: number | null;
  anchor: MessageAnchor | null;
  createdAt: number;
  updatedAt: number;
  sentAt: number | null;
}

export interface EventRow {
  id: string;
  bindingId: string;
  runId: string | null;
  kind: string;
  text: string;
  data: unknown;
  createdAt: number;
}

/** Columns whose name isn't the field's in snake case, or whose value is JSON. */
const JSON_FIELDS: Record<string, string> = {
  pendingSubmission: "pending_submission_json",
  members: "members_json",
  outage: "outage_json",
  prs: "prs_json",
  notes: "notes_json",
  messages: "messages_json",
  copies: "copies_json",
  findings: "findings_json",
  process: "process_json",
  parts: "parts_json",
  anchor: "anchor_json",
  data: "data_json",
};
const JSON_COLUMNS = new Map(Object.entries(JSON_FIELDS).map(([field, column]) => [column, field]));

const columnOf = (field: string): string =>
  JSON_FIELDS[field] ?? field.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);
const fieldOf = (column: string): string =>
  JSON_COLUMNS.get(column) ?? column.replace(/_([a-z])/g, (_all, letter: string) => letter.toUpperCase());

function encode(field: string, value: unknown): SQLInputValue {
  if (field in JSON_FIELDS) return value === null || value === undefined ? null : JSON.stringify(value);
  return (value ?? null) as SQLInputValue;
}

function decode<Row>(row: unknown): Row {
  const out: Record<string, unknown> = {};
  for (const [column, value] of Object.entries(row as Record<string, unknown>)) {
    out[fieldOf(column)] = JSON_COLUMNS.has(column) && typeof value === "string" ? JSON.parse(value) : value;
  }
  return out as Row;
}

/** One table: rows in and out by field name. Callers hold the SQL for anything but an id. */
class Table<Row extends { id: string }> {
  constructor(private readonly db: DatabaseSync, private readonly name: string) {}

  get(id: string): Row | null {
    return this.first("id = ?", id);
  }

  first(where: string, ...values: SQLInputValue[]): Row | null {
    const row = this.db.prepare(`SELECT * FROM ${this.name} WHERE ${where} LIMIT 1`).get(...values);
    return row ? decode<Row>(row) : null;
  }

  all(where: string, ...values: SQLInputValue[]): Row[] {
    return this.db.prepare(`SELECT * FROM ${this.name} WHERE ${where}`).all(...values).map((row) => decode<Row>(row));
  }

  insert(row: Row): Row {
    const fields = Object.keys(row);
    this.db.prepare(
      `INSERT INTO ${this.name} (${fields.map(columnOf).join(", ")}) VALUES (${fields.map(() => "?").join(", ")})`,
    ).run(...fields.map((field) => encode(field, (row as Record<string, unknown>)[field])));
    return row;
  }

  update(id: string, patch: Partial<Row>): void {
    const fields = Object.keys(patch);
    if (fields.length === 0) return;
    this.db.prepare(
      `UPDATE ${this.name} SET ${fields.map((field) => `${columnOf(field)} = ?`).join(", ")} WHERE id = ?`,
    ).run(...fields.map((field) => encode(field, (patch as Record<string, unknown>)[field])), id);
  }

  remove(where: string, ...values: SQLInputValue[]): number {
    return Number(this.db.prepare(`DELETE FROM ${this.name} WHERE ${where}`).run(...values).changes);
  }
}

/**
 * Whether V2 ever typed one of these texts into this conversation, however long ago. Each message
 * names its run and round, so nobody else writes the same words. The Registry asks this when a
 * prompt arrives, so a message of ours never becomes the request, even after a restart.
 */
export function typedByWorkflowV2(noteKey: string, fingerprints: readonly string[]): boolean {
  return fingerprints.length > 0 && openDb().prepare(
    `SELECT 1 FROM workflow2_messages m JOIN workflow2_bindings b ON b.id = m.binding_id
      WHERE b.note_key = ? AND m.state IN ('sending', 'sent', 'unsure')
        AND m.fingerprint IN (${fingerprints.map(() => "?").join(", ")}) LIMIT 1`,
  ).get(noteKey, ...fingerprints) !== undefined;
}

/** Whether a V2 run of a workflow the operator made finished, outside the sessions `exceptSql` selects. */
export function authoredV2RunCompleted(db: DatabaseSync, exceptSql: string): boolean {
  return db.prepare(`SELECT 1 FROM workflow2_runs r
    JOIN workflow_versions v ON v.id = r.workflow_version_id
    JOIN workflow_definitions w ON w.id = v.workflow_id
    LEFT JOIN workflow2_bindings b ON b.id = r.binding_id
    WHERE w.id NOT LIKE 'builtin-workflow%' AND r.state = 'finished'
      AND (b.session_id IS NULL OR b.session_id NOT IN (${exceptSql}))
    LIMIT 1`).get() !== undefined;
}

export const newV2Id = (): string => `${V2_ID_PREFIX}${randomUUID()}`;

const OPEN = "state NOT IN ('finished', 'stopped')";

export class V2Store {
  readonly bindings: Table<BindingRow>;
  readonly runs: Table<RunRow>;
  readonly rounds: Table<RoundRow>;
  readonly results: Table<ResultRow>;
  readonly evidence: Table<EvidenceRow>;
  readonly messages: Table<MessageRow>;
  readonly events: Table<EventRow>;

  constructor(readonly db: DatabaseSync = openDb()) {
    this.bindings = new Table(db, "workflow2_bindings");
    this.runs = new Table(db, "workflow2_runs");
    this.rounds = new Table(db, "workflow2_rounds");
    this.results = new Table(db, "workflow2_results");
    this.evidence = new Table(db, "workflow2_evidence");
    this.messages = new Table(db, "workflow2_messages");
    this.events = new Table(db, "workflow2_events");
  }

  /** Everything written in `fn` lands together, or not at all. Joins a transaction already open. */
  write<T>(fn: () => T): T {
    return this.db.isTransaction ? fn() : inTransaction(fn);
  }

  activeBindings(): BindingRow[] {
    return this.bindings.all("state = 'active' ORDER BY created_at, rowid");
  }
  activeBindingFor(noteKey: string): BindingRow | null {
    return this.bindings.first("state = 'active' AND note_key = ?", noteKey);
  }
  activeBindingForTask(taskId: string): BindingRow | null {
    return this.bindings.first("state = 'active' AND task_id = ?", taskId);
  }

  openRuns(): RunRow[] {
    return this.runs.all(`${OPEN} ORDER BY created_at, rowid`);
  }
  openRunOf(bindingId: string): RunRow | null {
    return this.runs.first(`binding_id = ? AND ${OPEN}`, bindingId);
  }
  latestRunOf(bindingId: string): RunRow | null {
    return this.runs.first("binding_id = ? ORDER BY created_at DESC, rowid DESC", bindingId);
  }
  allRuns(): RunRow[] {
    return this.runs.all("1 ORDER BY created_at DESC, rowid DESC");
  }
  runOfCard(reviewId: string): RunRow | null {
    return this.runs.first("card_review_id = ?", reviewId);
  }

  roundsOf(runId: string): RoundRow[] {
    return this.rounds.all("run_id = ? ORDER BY round", runId);
  }
  roundOf(runId: string, round: number): RoundRow | null {
    return this.rounds.first("run_id = ? AND round = ?", runId, round);
  }

  resultsOf(runId: string): ResultRow[] {
    return this.results.all("run_id = ? ORDER BY round, created_at, rowid", runId);
  }
  resultOf(runId: string, round: number, nodeId: string): ResultRow | null {
    return this.results.first("run_id = ? AND round = ? AND node_id = ?", runId, round, nodeId);
  }

  evidenceOf(bindingId: string): EvidenceRow[] {
    return this.evidence.all("binding_id = ? ORDER BY created_at, rowid", bindingId);
  }

  messagesOf(runId: string): MessageRow[] {
    return this.messages.all("run_id = ? ORDER BY created_at, rowid", runId);
  }
  messagesOfBinding(bindingId: string): MessageRow[] {
    return this.messages.all("binding_id = ? ORDER BY created_at, rowid", bindingId);
  }

  eventsOf(runId: string): EventRow[] {
    return this.events.all("run_id = ? AND kind != 'request' ORDER BY created_at, rowid", runId);
  }
  event(bindingId: string, runId: string | null, kind: string, text: string, at: number, data: unknown = null): void {
    this.events.insert({ id: randomUUID(), bindingId, runId, kind, text, data, createdAt: at });
  }

  /** When the run's open card was opened. The run itself moves on under it while judges are tried. */
  askedAt(run: RunRow): number {
    if (run.state !== "asking") return run.updatedAt;
    return this.events.first("run_id = ? AND kind = 'card_opened' ORDER BY created_at DESC", run.id)?.createdAt ?? run.updatedAt;
  }

  /** Remember an operator's request, so the same one sent twice does its work once. */
  request(bindingId: string, runId: string | null, requestId: string, at: number): void {
    this.event(bindingId, runId, "request", "", at, { requestId });
  }
  requested(bindingId: string, requestId: string): boolean {
    return this.events.first("binding_id = ? AND kind = 'request' AND json_extract(data_json, '$.requestId') = ?", bindingId, requestId) !== null;
  }

  /** Remove a run and everything that belongs only to it. */
  removeRun(runId: string): void {
    this.write(() => {
      this.messages.remove("run_id = ?", runId);
      this.events.remove("run_id = ?", runId);
      this.evidence.remove("run_id = ?", runId);
      this.runs.remove("id = ?", runId);
    });
  }
}
