import { useCallback, useEffect, useRef, useState } from "react";
import {
  INTENT_LEDGER_LIMIT,
  INTENT_ORIGIN_LABEL,
  type IntentChangeOrigin,
  type IntentLedgerEntry,
} from "@shared/intent.ts";
import { api } from "../lib/api.ts";
import { authorizeSessionControl } from "../lib/session-control-authorization.ts";
import { ago } from "./InspectorSettingsPanel.tsx";
import { actorLabel, IntentDiff } from "./IntentView.tsx";
import {
  ConsoleStrip,
  ConsoleTable,
  sessionHandle,
  type ConsoleColumn,
  type ConsoleStat,
} from "./settings-console.tsx";
import { Tooltip } from "./Tooltip.tsx";

/**
 * Settings, Foreman, **Intent changes** (docs/plans/editable-intent, phase 5, decision D22): the
 * newest intent changes applied without the operator's click, other than opening seeds, across
 * every session. Behind the `editable-intent` preview; the panel mounts it only while the flag
 * is on.
 *
 * A ledger in the settings console's sense ("Ledger tables" in
 * `docs/agent-guides/change-contracts.md`): `ConsoleTable` draws it, the strip over it is the
 * filter, and the read is capped on the server (`GET /api/intent-changes`, 100 rows). It polls its
 * own read rather than riding `ForemanState`, which is the Foreman worker's state and not this.
 *
 * Each row opens its Diff, reveals the session's Intent tab while a live session still holds the
 * conversation, and offers **Revert** where the read says contract C11 holds for it, through the
 * same edit route the Intent tab's History uses.
 */

const POLL_MS = 4000;

/** Which pile a row belongs in: the axis the strip tallies and the filter selects. */
export type IntentLedgerBucket = "classifier" | "approved" | "carried" | "other";

/**
 * Every origin's pile. A `Record`, so a new origin cannot reach the list without one. The clicked
 * origins and the `opening` seed never reach the read; they file under `other` so the fold is total.
 */
const ORIGIN_BUCKET: Record<IntentChangeOrigin, IntentLedgerBucket> = {
  opening: "other",
  amend_auto: "classifier",
  replace_auto: "classifier",
  handoff_update: "classifier",
  operator_edit: "other",
  proposal_accepted: "other",
  proposal_auto_approved: "approved",
  relayed_amendment: "other",
  carry_over: "carried",
  revert: "other",
  stop_asking_granted: "other",
  stop_asking_revoked: "other",
};

export function intentLedgerBucket(row: Pick<IntentLedgerEntry, "origin">): IntentLedgerBucket {
  return ORIGIN_BUCKET[row.origin];
}

/** One tile per pile, and every pile, so the tiles account for every row. */
const STRIP: Record<IntentLedgerBucket, Omit<ConsoleStat, "id" | "count">> = {
  classifier: {
    label: "classifier",
    tone: "attention",
    hint: "Show only the changes the classifier made from a message: amendments, replacements and handoff lines",
  },
  approved: {
    label: "auto-approved",
    tone: "attention",
    hint: "Show only the proposals applied without a card because stop asking was on for the task",
  },
  carried: {
    label: "carried over",
    tone: "plain",
    hint: "Show only the intents a new conversation started from, carried over from an earlier conversation for its task",
  },
  other: {
    label: "other",
    tone: "plain",
    hint: "Show only the changes from any other path",
  },
};

export const INTENT_LEDGER_BUCKETS = Object.keys(STRIP) as IntentLedgerBucket[];

/** What an emptied filter says, per pile. */
const EMPTY_FILTER: Record<IntentLedgerBucket, string> = {
  classifier: "The classifier has not changed an intent on its own.",
  approved: "No proposal was approved without a card.",
  carried: "No conversation has started from a carried-over intent.",
  other: "Every change here came from the classifier, stop asking or a carry-over.",
};

/** Folded over the one bucket function, so a tally and the rows it selects cannot disagree. */
export function intentLedgerTallies(rows: readonly IntentLedgerEntry[]): Record<IntentLedgerBucket, number> {
  const tallies: Record<IntentLedgerBucket, number> = { classifier: 0, approved: 0, carried: 0, other: 0 };
  for (const row of rows) tallies[intentLedgerBucket(row)] += 1;
  return tallies;
}

const COLUMNS: readonly ConsoleColumn[] = [
  { label: "Session" },
  { label: "Change" },
  { label: "Instruction" },
  { label: "When", className: "sc-when" },
  { label: "Actions", className: "sc-act" },
];

/** The list's read: the last good one stays on screen while a reread fails. */
function useIntentChanges(): { rows: IntentLedgerEntry[] | null; reload: () => void } {
  const [rows, setRows] = useState<IntentLedgerEntry[] | null>(null);
  const generation = useRef(0);
  const reload = useCallback(() => {
    const mine = ++generation.current;
    void api.intentChanges().then((read) => {
      if (generation.current !== mine || !read) return;
      setRows(read.changes);
    });
  }, []);
  useEffect(() => {
    reload();
    const timer = setInterval(reload, POLL_MS);
    return () => {
      clearInterval(timer);
      // A read still in flight when the list unmounts lands on nothing.
      generation.current += 1;
    };
  }, [reload]);
  return { rows, reload };
}

/**
 * What a failed Revert tells the operator. A save that got no answer (a timeout or a dropped
 * connection) may still have committed, so it is reported as unknown, as the Intent tab does,
 * rather than as a revert that did not happen; the list rereads, so the row shows which.
 */
export function intentRevertFailure(res: { error: string; unknown?: true }): string {
  const reason = res.error.replace(/[.\s]+$/, "");
  return res.unknown
    ? `No answer came back (${reason}), so the revert may or may not have been saved. The list rereads to show which; check the row before reverting again.`
    : `The change was not reverted: ${reason}.`;
}

export function IntentChangesLedger({
  onOpenSessionIntent,
}: {
  /** Reveal a live session's Intent tab. Absent, the rows offer no way into a session. */
  onOpenSessionIntent?: (sessionId: string) => void;
}): React.JSX.Element {
  const { rows, reload } = useIntentChanges();
  const [filter, setFilter] = useState<IntentLedgerBucket | null>(null);
  const [opened, setOpened] = useState<number | null>(null);
  const [busy, setBusy] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const all = rows ?? [];
  const tallies = intentLedgerTallies(all);
  const shown = filter === null ? all : all.filter((row) => intentLedgerBucket(row) === filter);
  const now = Date.now();

  async function revert(row: IntentLedgerEntry): Promise<void> {
    if (!row.liveSessionId) return;
    const sessionId = row.liveSessionId;
    // Armed inside this click, as the Intent tab does, so the desktop app labels it `desktop`.
    const requestId = crypto.randomUUID();
    const clicked = authorizeSessionControl({ sessionId, requestId, enabled: true, intentClick: true });
    setBusy(row.id);
    setError(null);
    const res = await api.editIntent(sessionId, {
      revertChangeId: row.id,
      expectedObjectiveVersion: row.objectiveVersion,
      ...(clicked ? { intentClick: requestId } : {}),
    });
    setBusy(null);
    reload();
    if (!res.ok) setError(intentRevertFailure(res));
  }

  return (
    <div className="sc-ledger-intent" data-anchor="foreman/intent-changes">
      <ConsoleStrip
        stats={INTENT_LEDGER_BUCKETS.map((id) => ({ id, ...STRIP[id], count: tallies[id] }))}
        active={filter}
        onPick={(id) => setFilter(id as IntentLedgerBucket | null)}
      />
      <ConsoleTable
        title="Intent changes"
        variant="intent"
        columns={COLUMNS}
        rows={shown}
        rowKey={(row) => String(row.id)}
        filter={
          filter && {
            label: STRIP[filter].label,
            hint: "Show every intent change again",
            onClear: () => setFilter(null),
          }
        }
        empty={
          rows === null
            ? "Reading the intent changes..."
            : filter === null || all.length === 0
              ? "No intent has changed without your click yet. Every change the classifier, a stop-asking approval or a carry-over applies appears here, across every session."
              : EMPTY_FILTER[filter]
        }
        foot={
          <>
            The last {INTENT_LEDGER_LIMIT} intent changes applied without your click, across every
            session, newest first. Opening requests are not listed. Open a session to read its whole
            History; Revert is offered on a conversation&apos;s newest change while its session is live.
          </>
        }
        renderRow={(row) => (
          <IntentChangeRow
            row={row}
            now={now}
            open={opened === row.id}
            busy={busy !== null}
            onToggle={() => setOpened(opened === row.id ? null : row.id)}
            onOpen={onOpenSessionIntent && row.liveSessionId ? () => onOpenSessionIntent(row.liveSessionId!) : undefined}
            onRevert={() => void revert(row)}
          />
        )}
      />
      {error && (
        <p className="settings-error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

function IntentChangeRow({
  row,
  now,
  open,
  busy,
  onToggle,
  onOpen,
  onRevert,
}: {
  row: IntentLedgerEntry;
  now: number;
  open: boolean;
  busy: boolean;
  onToggle: () => void;
  onOpen: (() => void) | undefined;
  onRevert: () => void;
}): React.JSX.Element {
  const name = row.sessionName ?? row.taskTitle ?? sessionHandle(row.noteKey);
  const origin = INTENT_ORIGIN_LABEL[row.origin];
  return (
    <>
      <div className="sc-row" aria-label={`${origin}, version ${row.objectiveVersion}, ${name}`} role="group">
        <Tooltip label={`Conversation ${row.noteKey}${row.liveSessionId ? "" : ". No live session holds it now."}`}>
          <span className="sc-intent-session">{name}</span>
        </Tooltip>
        <span className="sc-intent-change">
          <span className="sc-intent-origin">{origin}</span>
          <span className="sc-intent-meta">
            v{row.objectiveVersion}, {actorLabel(row)}
          </span>
        </span>
        <span className="sc-intent-instruction">{row.instruction ?? ""}</span>
        <span className="sc-when">{ago(row.createdAt, now)}</span>
        <span className="sc-act">
          <Tooltip label={row.previousObjective === null ? "Show the text this change started from" : "Show the lines this change removed and added"}>
            <button type="button" className="settings-link" aria-expanded={open} onClick={onToggle}>
              Diff
            </button>
          </Tooltip>
          {onOpen && (
            <Tooltip label="Open this session's Intent tab, with its whole History">
              <button type="button" className="settings-link" onClick={onOpen}>
                Open
              </button>
            </Tooltip>
          )}
          {row.revertable && (
            <Tooltip label="Restore the text from before this change, as a new version, and send the session an intent notice">
              <button type="button" className="settings-link" disabled={busy} onClick={onRevert}>
                Revert
              </button>
            </Tooltip>
          )}
        </span>
      </div>
      {open && (
        <div className="sc-detail">
          <IntentDiff before={row.previousObjective ?? ""} after={row.objective} />
        </div>
      )}
    </>
  );
}
