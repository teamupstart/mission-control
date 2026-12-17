import type { SessionRow } from "../../shared/home-dispatch-sessions.ts";
import { bold, needsYouAccent, stateStyle } from "../present/style.ts";
import { layoutTable, type TableColumn, type TableRow } from "../present/table.ts";
import { clockTime, relativeTime } from "../present/time.ts";

// The `mctl ls` table: its columns and how a row fills them. `ls` draws it once, `ls --watch`
// redraws it, so neither keeps its own copy of what a column shows.

export const NONE = "-";

export const stateLabel = (row: SessionRow): string => row.state.replace(/_/g, " ");

function repoAtBranch(row: SessionRow): string {
  if (!row.repoName) return NONE;
  return row.branch ? `${row.repoName}@${row.branch}` : row.repoName;
}

const COLUMNS: readonly TableColumn[] = [
  { header: "NAME", flexible: true, minWidth: 8 },
  { header: "KIND" },
  { header: "STATE" },
  { header: "PROVIDER" },
  { header: "MODEL", flexible: true, minWidth: 6 },
  { header: "TASK", flexible: true, minWidth: 8 },
  { header: "REPO@BRANCH", flexible: true, minWidth: 10 },
  { header: "ACTIVE" },
];
const WIDE_COLUMNS: readonly TableColumn[] = [
  { header: "RUNTIME", droppable: true },
  { header: "EFFORT", droppable: true },
  { header: "COST", droppable: true },
  { header: "CONTEXT", droppable: true },
  { header: "STARTED", droppable: true },
];
/** The marker column: `needs you` on a row with an open attention-inbox item, blank otherwise. */
const MARKER_COLUMN: TableColumn = { header: "ASK", keep: true };
const PATH_COLUMN: TableColumn = { header: "REPO PATH", flexible: true, minWidth: 12, droppable: true };

export function tableRow(row: SessionRow, now: number, wide: boolean, color: boolean): TableRow {
  const style = (apply: (text: string) => string) => (color ? { style: apply } : {});
  const base: TableRow = [
    { text: row.name, ...(color && row.needsYou ? style(bold) : {}) },
    row.kind,
    { text: stateLabel(row), ...style(stateStyle(row.state)) },
    row.provider,
    row.model ?? NONE,
    row.task ?? NONE,
    repoAtBranch(row),
    row.lastActivityAt !== undefined ? relativeTime(row.lastActivityAt, now) : NONE,
  ];
  const marker = { text: row.needsYou ? "needs you" : "", ...(row.needsYou ? style(needsYouAccent) : {}) };
  if (!wide) return [...base, marker];
  return [
    ...base,
    row.runtime ?? NONE,
    row.effort ?? NONE,
    row.costUsd !== undefined ? `$${row.costUsd.toFixed(2)}` : NONE,
    row.contextPct !== undefined ? `${row.contextPct}%` : NONE,
    row.startedAt !== undefined ? clockTime(row.startedAt) : NONE,
    marker,
    row.repoRoot ?? NONE,
  ];
}


export interface SessionTableOptions {
  wide: boolean;
  color: boolean;
  now: number;
  maxWidth: number | undefined;
}

/** The table as lines (header first) for `rows` in the order given, and the wide columns left out to fit. */
export function sessionTable(rows: readonly SessionRow[], options: SessionTableOptions): { lines: string[]; dropped: string[] } {
  const columns = options.wide ? [...COLUMNS, ...WIDE_COLUMNS, MARKER_COLUMN, PATH_COLUMN] : [...COLUMNS, MARKER_COLUMN];
  return layoutTable(columns, rows.map((row) => tableRow(row, options.now, options.wide, options.color)), {
    maxWidth: options.maxWidth,
    headerStyle: options.color ? bold : undefined,
  });
}
