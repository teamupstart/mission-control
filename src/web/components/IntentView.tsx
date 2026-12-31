import { useCallback, useEffect, useRef, useState } from "react";
import {
  dropsOperatorHandoffHold,
  INTENT_ORIGIN_LABEL,
  revertableIntentChange,
  type SessionIntentChange,
  type SessionIntentRead,
  type SessionIntentRun,
} from "@shared/intent.ts";
import { lineDiff } from "@shared/line-diff.ts";
import { INTENT_MAX } from "@shared/protocol.ts";
import type { SessionGoal } from "@shared/types.ts";
import { workflowNameOf } from "@shared/workflow-v2/label.ts";

import { api, INTENT_REQUEST_TIMEOUT_MS } from "../lib/api.ts";
import { relativeTime } from "../lib/format.ts";
import { authorizeSessionControl } from "../lib/session-control-authorization.ts";
import { Markdown } from "./Markdown.tsx";
import { IntentHelp } from "./IntentHelp.tsx";
import { Tooltip } from "./Tooltip.tsx";

/**
 * The session's Intent tab (`editable-intent` preview): the intent the session is judged
 * against, as a document the operator reads and edits, with the log of every change to it.
 *
 * Later phases add their sections here (proposal cards, stop asking, adoption), so the tab has
 * one owner. It reads its own route rather than the Foreman drawer's: the drawer loads only
 * while open, and this tab needs the history the drawer never shows.
 */
export function IntentView({
  sessionId,
  refreshStamp,
  onOpenReview,
  onOpenRun,
}: {
  sessionId: string;
  /** Changes whenever the Goal's version or revisions move, a card opens or closes, or a run moves, so the tab rereads. */
  refreshStamp: string;
  /** Open the review modal on an intent card (the banner's button). */
  onOpenReview?: (reviewId: string) => void;
  /** Open a workflow run on the Runs page (a run banner's link). */
  onOpenRun?: (runId: string) => void;
}): React.JSX.Element {
  const { read, failed, reload, apply } = useSessionIntent(sessionId, refreshStamp);

  if (read === null) {
    if (failed === "unreachable") {
      return (
        <div className="intent-view">
          <p className="detail-empty" role="alert">
            Could not load the intent.{" "}
            <Tooltip label="Ask for the intent again">
              <button type="button" className="btn" onClick={reload}>
                Retry
              </button>
            </Tooltip>
          </p>
        </div>
      );
    }
    return (
      <div className="intent-view">
        {failed === "none" && (
          <div className="intent-empty-head">
            <span className="intent-kicker">Intent</span>
            <IntentHelp surface="tab" />
          </div>
        )}
        <p className="detail-empty">
          {failed === "none"
            ? "This session has no intent yet. Its first substantive instruction becomes the intent."
            : "Loading the intent…"}
        </p>
      </div>
    );
  }
  return <IntentDocument sessionId={sessionId} read={read} reload={reload} apply={apply} onOpenReview={onOpenReview} onOpenRun={onOpenRun} />;
}

/** What an open Edit box was started from. */
interface IntentEditBase {
  version: number;
  changeId: number | null;
  objective: string;
}

/** Why the intent could not be read: no Goal yet, or a failure worth retrying. */
type IntentReadFailure = "none" | "unreachable" | null;

/**
 * The tab's read. Like the drawer's `useIntent`, a read applies only while it is the newest,
 * so a GET that started before a save cannot land after it and put the old text back. A reread
 * that fails keeps the last good read on screen, so a passing network error neither claims the
 * session has no intent nor throws away an open draft. `failed` says why nothing has loaded:
 * `none` for a definite answer (the session has no Goal yet), `unreachable` for a failure worth
 * retrying, which must not be told to the operator as "no intent". `apply` puts a saved change
 * on screen at once, so a save whose reread fails still shows what was saved; it also retires any
 * GET already in flight, which read the text from before the save.
 */
function useSessionIntent(
  sessionId: string,
  refreshStamp: string,
): {
  read: SessionIntentRead | null;
  failed: IntentReadFailure;
  reload: () => void;
  apply: (goal: SessionGoal, change: SessionIntentChange | null) => void;
} {
  const [read, setRead] = useState<SessionIntentRead | null>(null);
  const [failed, setFailed] = useState<IntentReadFailure>(null);
  const [nonce, setNonce] = useState(0);
  const generation = useRef(0);
  useEffect(() => {
    const mine = ++generation.current;
    let live = true;
    void api.intent(sessionId).then((next) => {
      if (!live || generation.current !== mine) return;
      if (next.ok) {
        setRead(next.value);
        setFailed(null);
      } else {
        setFailed(next.definite ? "none" : "unreachable");
      }
    });
    return () => {
      live = false;
    };
  }, [sessionId, refreshStamp, nonce]);
  const reload = useCallback(() => setNonce((n) => n + 1), []);
  const apply = useCallback((goal: SessionGoal, change: SessionIntentChange | null) => {
    generation.current++;
    setRead((current) =>
      current && goal.objectiveVersion >= current.goal.objectiveVersion
        ? {
            ...current,
            goal,
            history: change && !current.history.some((row) => row.id === change.id)
              ? [change, ...current.history]
              : current.history,
          }
        : current,
    );
  }, []);
  return { read, failed, reload, apply };
}

function IntentDocument({
  sessionId,
  read,
  reload,
  apply,
  onOpenReview,
  onOpenRun,
}: {
  sessionId: string;
  read: SessionIntentRead;
  reload: () => void;
  apply: (goal: SessionGoal, change: SessionIntentChange | null) => void;
  onOpenReview?: (reviewId: string) => void;
  onOpenRun?: (runId: string) => void;
}): React.JSX.Element {
  const { goal, history, opening, steering, proposal } = read;
  // The version and text the open Edit box was started from, or null while it is closed. An edit
  // is checked against this version, not the newest read, so a change that lands while the
  // operator types is refused as stale instead of being silently overwritten. `changeId` is the
  // newest logged change it was opened on: the conversation's first classification keeps version
  // 1, so the version alone cannot tell that the text under the draft moved.
  const [editBase, setEditBase] = useState<IntentEditBase | null>(null);
  const editing = editBase !== null;
  const [error, setError] = useState<string | null>(null);
  // The version a saved change could not tell the session about, so the operator knows the agent
  // still works to the previous text. Replaced only by the next change that lands: a refused
  // save leaves that version current, so its warning stays.
  const [unnotified, setUnnotified] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const latest = history[0] ?? null;
  const latestChangeId = latest?.id ?? null;
  const openEditor = (): void =>
    setEditBase({ version: goal.objectiveVersion, changeId: latestChangeId, objective: goal.objective ?? "" });
  const newestUnclicked = revertableIntentChange(history);
  // Revert has no confirmation step, so it is not offered where it would lift the operator's hold
  // on automatic handoff; the server refuses it too. The Edit box, which warns first, still can.
  const revertLiftsHold = !!newestUnclicked?.previousObjective
    && dropsOperatorHandoffHold(goal.objective, newestUnclicked.previousObjective);
  const revertable = revertLiftsHold ? null : newestUnclicked;

  /** Send one edit or revert, arming the desktop click inside this same click handler. */
  async function send(
    body: { objective: string } | { revertChangeId: number },
    base: { version: number; changeId: number | null },
  ): Promise<boolean> {
    if (!goal.objective) return false;
    const requestId = crypto.randomUUID();
    const clicked = authorizeSessionControl({ sessionId, requestId, enabled: true, intentClick: true });
    setBusy(true);
    setError(null);
    const res = await api.editIntent(sessionId, {
      ...body,
      expectedObjectiveVersion: base.version,
      expectedChangeId: base.changeId,
      ...(clicked ? { intentClick: requestId } : {}),
    });
    setBusy(false);
    // The saved change goes on screen at once, so a reread that then fails cannot leave the
    // closed editor showing the text from before the save.
    if (res.ok) apply(res.goal, res.change);
    reload();
    if (res.ok) {
      setUnnotified(res.notice === "skipped" ? res.goal.objectiveVersion : null);
      return true;
    }
    const reason = res.error.replace(/[.\s]+$/, "");
    setError(res.unknown
      ? `No answer came back (${reason}), so the change may or may not have been saved. Check the version and History below before saving again.`
      : `The intent was not changed: ${reason}.`);
    return false;
  }

  async function accept(): Promise<void> {
    setBusy(true);
    setError(null);
    const res = await api.acceptGoal(sessionId, INTENT_REQUEST_TIMEOUT_MS);
    setBusy(false);
    reload();
    if (res.ok) return;
    const reason = res.error.replace(/[.\s]+$/, "");
    setError(res.unknown
      ? `No answer came back (${reason}), so the intent may or may not have been accepted. The tab rereads it; accept again if it still asks.`
      : `The intent was not accepted: ${reason}.`);
  }

  if (!goal.objective) {
    return (
      <div className="intent-view">
        <div className="intent-empty-head">
          <span className="intent-kicker">Intent</span>
          <IntentHelp surface="tab" />
        </div>
        <p className="detail-empty">
          Waiting for the session&apos;s first substantive instruction. It becomes the intent.
        </p>
      </div>
    );
  }

  const resolving = goal.resolvedPromptRevision < goal.promptRevision;
  const paused = resolving || goal.relationship === "unclear";
  // An open card is the operator's decision on the waiting instruction, so the card answers it
  // and the plain accept is not offered beside it (the server refuses it with 409 too).
  const cardOpen = proposal !== null;

  return (
    <div className="intent-view">
      {proposal && (
        <div className="intent-proposal-banner" role="status">
          <span>
            A proposed change to this intent is waiting for you.{" "}
            {proposal.source === "session"
              ? "The session proposed it."
              : proposal.source === "foreman"
                ? "Foreman found the work and the intent do not match."
                : "It came from your last instruction."}{" "}
            Automatic wrap-up waits until you answer it.
          </span>
          {onOpenReview && (
            <Tooltip label="Open the intent card to accept the proposed intent or keep the current one">
              <button type="button" className="btn btn-send" onClick={() => onOpenReview(proposal.reviewId)}>
                Open the intent card
              </button>
            </Tooltip>
          )}
        </div>
      )}
      <section className="intent-doc" aria-label="Intent">
        <header className="intent-doc-head">
          <span className="intent-kicker">Intent</span>
          <IntentHelp surface="tab" />
          <span className="intent-version">v{goal.objectiveVersion}</span>
          {latest && (
            <span className="intent-last">
              {INTENT_ORIGIN_LABEL[latest.origin]}, {relativeTime(latest.createdAt)}
            </span>
          )}
          {!editing && (
            <Tooltip label="Open the intent in a box to edit it">
              <button
                type="button"
                className="btn intent-edit-open"
                disabled={busy}
                onClick={() => {
                  setError(null);
                  openEditor();
                }}
              >
                Edit
              </button>
            </Tooltip>
          )}
        </header>
        {editBase ? (
          <IntentEditor
            key={`${editBase.version}:${editBase.changeId ?? ""}`}
            base={editBase.objective}
            baseVersion={editBase.version}
            latestVersion={goal.objectiveVersion}
            moved={goal.objectiveVersion !== editBase.version || latestChangeId !== editBase.changeId}
            busy={busy}
            onCancel={() => setEditBase(null)}
            onRestart={() => {
              setError(null);
              openEditor();
            }}
            onSave={async (objective) => {
              if (await send({ objective }, editBase)) setEditBase(null);
            }}
          />
        ) : (
          <div className="intent-doc-body">
            <Markdown breaks>{goal.objective}</Markdown>
          </div>
        )}
        {paused && !cardOpen && (
          <div className="intent-reconciling">
            <span>
              {resolving
                ? "A new instruction is being reconciled with this intent. Automatic wrap-up waits for it."
                : "The last instruction did not clearly change this intent. Automatic wrap-up waits for you."}
            </span>
            <Tooltip label="Record the operator's confirmation of this intent, so automatic wrap-up can go on">
              <button type="button" className="btn" disabled={busy} onClick={() => void accept()}>
                Accept intent as is
              </button>
            </Tooltip>
          </div>
        )}
        {error && (
          <p className="wf-error intent-error" role="alert">
            {error}
          </p>
        )}
        {unnotified !== null && (
          <p className="intent-warning" role="status">
            Version {unnotified} is saved, but the session was not sent an intent notice because it
            cannot take messages right now. It keeps working to the previous text until it is told.
          </p>
        )}
      </section>

      {(read.runs ?? []).length > 0 && (
        <IntentRuns
          sessionId={sessionId}
          runs={read.runs}
          objectiveVersion={goal.objectiveVersion}
          reload={reload}
          onOpenRun={onOpenRun}
        />
      )}

      {read.stopAsking.taskId !== null && (
        <IntentStopAskingSwitch
          sessionId={sessionId}
          taskId={read.stopAsking.taskId}
          enabled={read.stopAsking.enabled}
          read={read}
          reload={reload}
        />
      )}

      <IntentHistory
        history={history}
        revertable={revertable}
        holdBlocksRevert={revertLiftsHold ? newestUnclicked : null}
        busy={busy}
        onRevert={(change) =>
          void send({ revertChangeId: change.id }, { version: goal.objectiveVersion, changeId: latestChangeId })
        }
      />

      <section className="intent-section" aria-label="Opening request">
        <h3 className="intent-section-title">Opening request</h3>
        {opening ? (
          <p className="intent-quote">{opening}</p>
        ) : (
          <p className="detail-empty">No opening request was recorded for this conversation.</p>
        )}
      </section>

      <section className="intent-section" aria-label="Steering notes">
        <h3 className="intent-section-title">Steering notes</h3>
        {steering.length === 0 ? (
          <p className="detail-empty">No instruction has been recorded as steering.</p>
        ) : (
          <ol className="intent-steering">
            {steering.map((note) => (
              <li key={`${note.revision}:${note.timestamp}`}>
                <p className="intent-quote">{note.instruction}</p>
                <span className="intent-meta">{note.rationale}</span>
              </li>
            ))}
          </ol>
        )}
      </section>
    </div>
  );
}

/**
 * The conversation's live workflow runs and the intent version each reviews (phase 3). A change you
 * click reaches every run at its next round; one applied without your click leaves the run behind,
 * and **Apply to this run** adopts it then. A V2 run reads the intent as each round starts. The decisions a run's snapshot holds are shown read-only.
 */
function IntentRuns({
  sessionId,
  runs,
  objectiveVersion,
  reload,
  onOpenRun,
}: {
  sessionId: string;
  runs: SessionIntentRun[];
  objectiveVersion: number;
  reload: () => void;
  onOpenRun?: (runId: string) => void;
}): React.JSX.Element {
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  async function apply(runId: string): Promise<void> {
    const requestId = crypto.randomUUID();
    const clicked = authorizeSessionControl({ sessionId, requestId, enabled: true, intentClick: true });
    setBusy(runId);
    setError(null);
    const res = await api.adoptRunIntent(runId, {
      expectedObjectiveVersion: objectiveVersion,
      ...(clicked ? { intentClick: requestId } : {}),
    });
    setBusy(null);
    reload();
    if (!res.ok) setError(`The intent was not applied: ${res.error.replace(/[.\s]+$/, "")}.`);
  }
  return (
    <section className="intent-section intent-runs" aria-label="Workflow runs">
      <h3 className="intent-section-title">Workflow runs</h3>
      {runs.map((run) => (
        <div key={run.runId} className={`intent-run-banner${run.behind ? " intent-run-behind" : ""}`} role="status">
          <div className="intent-run-line">
            <span className="intent-run-text">
              {intentRunSentence(run)}
            </span>
            {run.canApply && (
              <Tooltip label="Judge this run's next round against the current intent. Every judge runs again">
                <button type="button" className="btn btn-send" disabled={busy !== null} onClick={() => void apply(run.runId)}>
                  {busy === run.runId ? "Applying…" : "Apply to this run"}
                </button>
              </Tooltip>
            )}
            {onOpenRun && (
              <Tooltip label="Open this run on the Runs page">
                <button type="button" className="btn" onClick={() => onOpenRun(run.runId)}>Open run</button>
              </Tooltip>
            )}
          </div>
          {run.decisions.length > 0 && (
            <details className="intent-run-decisions">
              <Tooltip label="Show the decisions this run's intent snapshot holds">
                <summary>
                  Decisions on record ({run.decisions.length})
                </summary>
              </Tooltip>
              <ol>
                {run.decisions.map((decision) => (
                  <li key={`${decision.source.kind}:${decision.source.id}`}>
                    <p className="intent-quote">{decision.decision}</p>
                    {decision.rationale && <span className="intent-meta">{decision.rationale}</span>}
                  </li>
                ))}
              </ol>
            </details>
          )}
        </div>
      ))}
      {error && (
        <p className="wf-error intent-error" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}

/** What one run banner says about the intent its next round is judged against. */
function intentRunSentence(run: SessionIntentRun): string {
  if (run.engine === "v2") {
    return `${workflowNameOf({ id: run.runId, workflowName: run.workflowName })} reads the intent when a round starts, so a change applies from its next round.`;
  }
  const name = run.workflowName;
  if (run.intentState === "unreadable") {
    return `${name}'s frozen intent cannot be read, so it is not reviewing the current intent and cannot adopt it. Start a new run.`;
  }
  if (!run.frozen) return `${name} was created before intents were frozen. It reads the current intent at each round.`;
  const reviewing = run.reviewingVersion === null ? "the intent it started with" : `version ${run.reviewingVersion}`;
  const adopted = run.adoptions > 0 ? ` You applied ${run.adoptions === 1 ? "one later intent" : `${run.adoptions} later intents`} to it.` : "";
  if (!run.behind) return `${name} reviews ${reviewing}, the current intent.${adopted}`;
  return `${name} reviews ${reviewing}, behind version ${run.liveVersion}. It keeps reviewing ${reviewing} until you apply the current intent to it.${adopted}`;
}

/**
 * The task's stop-asking switch: on, an instruction that replaces the intent applies with no
 * card, and a session's proposal applies too, each tagged **no click**. Turning it on is the
 * operator's click (armed like an edit); turning it off needs no click, since it only asks more.
 */
function IntentStopAskingSwitch({
  sessionId,
  taskId,
  enabled,
  read,
  reload,
}: {
  sessionId: string;
  taskId: string;
  enabled: boolean;
  /** The read `enabled` came from: a new one after the write answered is authoritative. */
  read: SessionIntentRead;
  reload: () => void;
}): React.JSX.Element {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // What the operator just chose, shown until the reread agrees, so the switch moves on the click
  // rather than snapping back while the request and the reread are in flight.
  const [chosen, setChosen] = useState<boolean | null>(null);
  // Set once the write has answered: the next read is the authority even when it disagrees (an
  // operator elsewhere turned it back), so the choice is dropped rather than shown forever.
  const awaitingReread = useRef(false);
  useEffect(() => {
    if (chosen === enabled) setChosen(null);
  }, [chosen, enabled]);
  useEffect(() => {
    if (!awaitingReread.current) return;
    awaitingReread.current = false;
    setChosen(null);
  }, [read]);
  const shown = chosen ?? enabled;
  async function toggle(next: boolean): Promise<void> {
    const requestId = crypto.randomUUID();
    const clicked = authorizeSessionControl({ sessionId, requestId, enabled: true, intentClick: true });
    setBusy(true);
    setError(null);
    setChosen(next);
    const res = await api.setIntentStopAsking(taskId, {
      enabled: next,
      sessionId,
      ...(clicked ? { intentClick: requestId } : {}),
    });
    setBusy(false);
    awaitingReread.current = true;
    reload();
    if (!res.ok || res.stopAsking.enabled !== next) setChosen(null);
    if (!res.ok) {
      setError(`The setting was not changed: ${res.error.replace(/[.\s]+$/, "")}.`);
    }
  }
  return (
    <section className="intent-section intent-stop-asking" aria-label="Stop asking">
      <Tooltip label="When on, a new instruction that replaces the intent applies without a card, and so does a session's proposal">
        <label className="intent-switch">
          <input
            type="checkbox"
            role="switch"
            aria-checked={shown}
            checked={shown}
            disabled={busy}
            onChange={(event) => void toggle(event.target.checked)}
          />
          <span>Stop asking about intent changes for this task</span>
        </label>
      </Tooltip>
      {error && (
        <p className="wf-error intent-error" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}

/**
 * The Edit box. The draft starts as the text of the version it was opened on, so an edit is a
 * change to that version. If the intent moves on while it is open, the box says so: saving is
 * then refused as stale, and **Start from version N** reopens it on the new text.
 */
function IntentEditor({
  base,
  baseVersion,
  latestVersion,
  moved,
  busy,
  onCancel,
  onRestart,
  onSave,
}: {
  base: string;
  baseVersion: number;
  latestVersion: number;
  /** The intent moved on since the box opened: a newer version, or a newer logged change. */
  moved: boolean;
  busy: boolean;
  onCancel: () => void;
  onRestart: () => void;
  onSave: (objective: string) => Promise<void>;
}): React.JSX.Element {
  const [draft, setDraft] = useState(base);
  const trimmed = draft.trim();
  const unchanged = trimmed === base.trim();
  const liftsHold = dropsOperatorHandoffHold(base, draft);
  return (
    <div className="intent-editor">
      <label className="intent-editor-label" htmlFor="intent-editor-text">
        Intent
      </label>
      <textarea
        id="intent-editor-text"
        className="intent-editor-text"
        value={draft}
        maxLength={INTENT_MAX}
        rows={10}
        // Read-only, not disabled, while a save is in flight: typing after Save would be lost when
        // the box closes, and a disabled box would also drop the keyboard's focus.
        readOnly={busy}
        onChange={(event) => setDraft(event.target.value)}
      />
      {moved && (
        <div className="intent-warning intent-moved" role="status">
          <span>
            {latestVersion !== baseVersion
              ? `The intent changed to version ${latestVersion} while you were editing version ${baseVersion}.`
              : `The intent was rewritten while you were editing it, still as version ${baseVersion}.`}{" "}
            Saving this draft will be refused; copy what you need and start again
            from the new text.
          </span>
          <Tooltip label="Close this draft and edit the newest version instead">
            <button type="button" className="btn" disabled={busy} onClick={onRestart}>
              Start from version {latestVersion}
            </button>
          </Tooltip>
        </div>
      )}
      {liftsHold && (
        <p className="intent-warning" role="status">
          This text drops the line &quot;Automatic handoff: operator only&quot;. Saving it lifts
          the hold, so the session can hand off without you.
        </p>
      )}
      <div className="intent-editor-actions">
        <Tooltip label="Save the text as a new version of the intent and send the session an intent notice">
          <button
            type="button"
            className="btn btn-send"
            disabled={busy || unchanged || trimmed === ""}
            onClick={() => void onSave(trimmed)}
          >
            Save intent
          </button>
        </Tooltip>
        <Tooltip label="Close the Edit box without saving">
          <button type="button" className="btn btn-ghost" disabled={busy} onClick={onCancel}>
            Cancel
          </button>
        </Tooltip>
      </div>
    </div>
  );
}

/** Who made a change, in History's words. */
export function actorLabel(change: SessionIntentChange): string {
  if (change.actor === "human") return change.surface ? `you, ${change.surface}` : "you";
  if (change.actor === "mctl") return "mctl";
  if (change.actor === "classifier") return "the classifier";
  if (change.actor === "daemon") return "Mission Control";
  return "the session";
}

function IntentHistory({
  history,
  revertable,
  holdBlocksRevert,
  busy,
  onRevert,
}: {
  history: SessionIntentChange[];
  revertable: SessionIntentChange | null;
  /** The newest unclicked change, when reverting it would lift the operator's handoff hold. */
  holdBlocksRevert: SessionIntentChange | null;
  busy: boolean;
  onRevert: (change: SessionIntentChange) => void;
}): React.JSX.Element {
  const [open, setOpen] = useState<number | null>(null);
  return (
    <section className="intent-section" aria-label="History">
      <h3 className="intent-section-title">History</h3>
      {history.length === 0 ? (
        <p className="detail-empty">
          No changes are recorded. This intent was set before Mission Control kept a history of it.
        </p>
      ) : (
        <ol className="intent-history">
          {history.map((change) => (
            <li key={change.id} className="intent-change">
              <div className="intent-change-head">
                <span className="intent-version">v{change.objectiveVersion}</span>
                <span className="intent-change-origin">{INTENT_ORIGIN_LABEL[change.origin]}</span>
                <span className={`intent-tag ${change.clicked ? "intent-tag-clicked" : "intent-tag-unclicked"}`}>
                  {change.clicked ? "your click" : "no click"}
                </span>
                <span className="intent-meta">
                  {actorLabel(change)}, {relativeTime(change.createdAt)}
                </span>
                {change.previousObjective !== null && (
                  <Tooltip label="Show the lines this change removed and added">
                    <button
                      type="button"
                      className="btn btn-ghost"
                      aria-expanded={open === change.id}
                      onClick={() => setOpen(open === change.id ? null : change.id)}
                    >
                      Diff
                    </button>
                  </Tooltip>
                )}
                {revertable?.id === change.id && (
                  <Tooltip label="Restore the text from before this change, as a new version">
                    <button type="button" className="btn" disabled={busy} onClick={() => onRevert(change)}>
                      Revert
                    </button>
                  </Tooltip>
                )}
              </div>
              {holdBlocksRevert?.id === change.id && (
                <p className="intent-meta intent-revert-held">
                  Not revertable here: reverting would lift your hold on automatic handoff. Use Edit to
                  change the text.
                </p>
              )}
              {change.instruction && change.origin !== "opening" && (
                <p className="intent-meta intent-change-instruction">From: {change.instruction}</p>
              )}
              {open === change.id && change.previousObjective !== null && (
                <IntentDiff before={change.previousObjective} after={change.objective} />
              )}
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}

/** The line diff History and the fleet-wide Intent changes list both draw. */
export function IntentDiff({ before, after }: { before: string; after: string }): React.JSX.Element {
  return (
    <pre className="intent-diff" aria-label="Changes">
      {lineDiff(before, after).map((row, index) => (
        <span key={index} className={`intent-diff-${row.kind}`}>
          {row.kind === "added" ? "+ " : row.kind === "removed" ? "- " : "  "}
          {row.text}
          {"\n"}
        </span>
      ))}
    </pre>
  );
}
