import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Session, SessionQueue, WorkItem } from "@shared/types.ts";
import { v1TwinOf } from "@shared/builtin-workflow.ts";
import { isWorkflowV2Id } from "@shared/workflow-v2/lists.ts";
import type { WorkflowBindingSummary, WorkflowEngine, WorkflowUploadEvidenceLocator } from "@shared/workflow.ts";
import { WRAPUP_PR, wrapupAskCopy } from "@shared/queue.ts";
import { workQueueBlockedReason } from "@shared/harness-capabilities.ts";
import { withAttachments } from "@shared/attachments.ts";
import { isTerminal, isWaiting, itemLabel, moveTarget } from "../lib/queue.ts";
import { allowlistSuggestion, foremanSendBlock } from "../lib/foreman.ts";
import { api, fetchKindWorkflowDefaults, fetchQueue } from "../lib/api.ts";
import { useSessionDraft } from "../lib/drafts.ts";
import { relativeTime } from "../lib/format.ts";
import {
  AttachmentStrip,
  readyAttachments,
  revokeAttachments,
  useImageDrop,
  type ImageDrop,
  type PendingAttachment,
} from "./ImageDrop.tsx";
import { Tooltip } from "./Tooltip.tsx";
import { WorkflowConfirmModal } from "../workflows/WorkflowConfirmModal.tsx";
import {
  useWorkflowEvidenceDraft,
  workflowEvidenceScopes,
  workflowSessionEvidenceOwner,
} from "../workflows/WorkflowEvidenceComposer.tsx";

// The work-queue panel inside an session detail: the batch of work queued for this
// session, in the order you authored it. Items are drag-reorderable, editable, and
// removable while they wait; the in-flight one shows what Foreman is doing to it.
// Stops click propagation so interacting with it never selects/collapses the card.

export function WorkQueue({
  session,
  foremanMode,
  foremanEnabled,
  allowlisted,
  workflowBinding,
  collapsed = false,
  onToggleCollapsed,
}: {
  session: Session;
  /** Current Foreman mode, so a dry-run queue explains why it isn't sending. */
  foremanMode: string;
  /**
   * Whether Foreman is on at all. The worker short-circuits its whole loop when it
   * isn't, so this outranks the mode when explaining a queue that isn't moving.
   */
  foremanEnabled: boolean;
  /** Whether this session's repo is cleared for live sends (see the panel note). */
  allowlisted: boolean;
  workflowBinding?: WorkflowBindingSummary | null;
  /** Folded down to just its header - the panel is still open, only its body is away. */
  collapsed?: boolean;
  /** Fold / unfold. Absent = no fold control (the header stays a plain label). */
  onToggleCollapsed?: () => void;
}): React.JSX.Element | null {
  const [queue, setQueue] = useState<SessionQueue | null>(null);
  // Survives this mount: closing the drawer unmounts the panel, as does a filter that
  // hides the card, and a half-written item must not go with it.
  const [adding, setAdding] = useSessionDraft(session.id, "queue");
  const [editing, setEditing] = useState<string | null>(null);
  const [editText, setEditText] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [dragId, setDragId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  /** Set when the GET itself failed, so an unreadable queue never reads as an empty one. */
  const [loadFailed, setLoadFailed] = useState(false);
  const [attachments, setAttachments] = useState<PendingAttachment[]>([]);

  const sessionId = session.id;
  const summary = session.queue;
  const imageDrop = useImageDrop({ attachments, onChange: setAttachments, disabled: busy });

  // Every branch below renders the same shell, and folding is the shell's job: one rule
  // (`.wq-collapsed > :not(.wq-head)`) hides the body, so a new branch can't forget to
  // implement it and the four can't drift apart.
  const cls = `work-queue${collapsed ? " wq-collapsed" : ""}`;
  const head = (count: number): React.JSX.Element => (
    <Header count={count} collapsed={collapsed} onToggle={onToggleCollapsed} />
  );

  // These thumbnails belong to the add box, which dies with the drawer - so their
  // object URLs are ours to release. Read through a ref because the cleanup runs
  // once, at unmount, and must see the list as it ended rather than as it was on the
  // render that armed it. (The dispatch draft deliberately does NOT do this; it
  // outlives its modal.)
  const attachRef = useRef(attachments);
  attachRef.current = attachments;
  useEffect(() => () => revokeAttachments(attachRef.current), []);

  /**
   * Re-fetch the full queue, discarding a response that has been superseded.
   *
   * The sequence token is what makes that last part true: every action awaits its
   * own refresh while the SSE effect independently fires one, and nothing else
   * orders them - so a slow earlier response landing last reverts the panel to a
   * state the server left minutes ago, offering an Approve on an item already
   * delivered. Only the newest write may land - which is why `commitOrder`'s
   * optimistic write bumps the token too rather than sitting outside the ordering.
   *
   * A FAILED fetch leaves the last-known queue on screen and raises the banner
   * instead of blanking it, because "we couldn't read it" is not "it's empty".
   */
  const seqRef = useRef(0);
  const refresh = useCallback(async () => {
    const mine = ++seqRef.current;
    const res = await fetchQueue(sessionId);
    if (mine !== seqRef.current) return;
    setLoadFailed(!res.ok);
    if (res.ok) setQueue(res.queue);
  }, [sessionId]);

  // The card's compact summary rides the existing session_upsert, so re-fetching
  // the full queue whenever it changes keeps this in step with the live stream
  // without inventing a second event type.
  useEffect(() => {
    void refresh();
  }, [refresh, summary?.updatedAt, summary?.openCount, summary?.inFlightState]);

  /**
   * The queue can't work at all for some sessions, and offering it anyway would
   * just rack up escalations on arrival. Say why instead.
   */
  const blocked = workQueueBlockedReason(session);

  // The card's summary says there IS a queue but we couldn't read it. Say so, and
  // show nothing else - an add box under a wrong "0 to do" is the one response that
  // makes this worse. The Retry is not a nicety: the effect above only re-fires when
  // the summary MOVES, so on an idle session (Foreman off is the shipped default)
  // nothing would ever heal this on its own.
  if (loadFailed && (summary?.totalCount ?? 0) > 0) {
    return (
      <section className={cls} role="presentation" onClick={(e) => e.stopPropagation()}>
        {head(summary?.openCount ?? 0)}
        <p className="wq-error">
          Couldn&apos;t load this queue. Its {summary?.totalCount}{" "}
          {summary?.totalCount === 1 ? "item is" : "items are"} still there - don&apos;t re-add them.
        </p>
        <div className="wq-actions">
          <Tooltip label="Try loading this session's work queue again">
            <button className="btn" disabled={busy} onClick={() => void refresh()}>
              Retry
            </button>
          </Tooltip>
        </div>
      </section>
    );
  }

  // Nothing queued and nothing to explain.
  //
  // "No ROW" was the old test, and it stopped being the same question once the
  // `prompted` trigger started stamping wrap-up state: `ensureQueue` mints a row the
  // moment anything touches that state, which for an armed prompted trigger is
  // essentially every idle conversational session. Those rows carry no work, but they
  // turned this branch off - so the add box switched to "Queue more work…" about work
  // nobody queued, and an empty `<ol className="wq-items">` (which flexes to fill an
  // session detail) opened a blank gap above everything below it. The ITEMS are the
  // queue; the row is bookkeeping, and bookkeeping must not change what the human sees.
  //
  // The one thing such a row CAN carry is a wrap-up question, which is exactly how the
  // `prompted` trigger asks - so the Ship it? card renders here too. It renders ABOVE
  // the add box rather than below it as in the main render: there the items are the
  // content and the card is the coda, here the question is the only content there is.
  if (!blocked && (summary?.totalCount ?? 0) === 0 && (queue?.items.length ?? 0) === 0) {
    // The add box, and the re-attach hint if a queue here was orphaned.
    //
    // The hint MUST render here, because this branch IS the orphaned state: a
    // `/clear` mints a new agent session id, which is the queue's key, so the new
    // session has no queue row and no items of its own and lands in exactly this
    // "nothing queued" case. Dropping the hint here stranded the batch behind a bare
    // add box - and left the hint visible only where the session HAS its own items,
    // which is precisely where re-attaching is refused. It was shown only when it
    // would fail, and hidden whenever it would work.
    return (
      <section className={cls} role="presentation" onClick={(e) => e.stopPropagation()}>
        {head(0)}
        {session.orphanedQueue && <ReattachHint session={session} onDone={() => void refresh()} />}
        {queue && queue.wrapupAskedAt !== null && (
          <Wrapup
            session={session}
            queue={queue}
            workflowBinding={workflowBinding}
            onDone={() => void refresh()}
          />
        )}
        <AddBox
          value={adding}
          onChange={setAdding}
          disabled={busy}
          onAdd={() => void add()}
          placeholder="Queue work for this session…  (Enter to add, Shift+Enter for newline, drop or paste images)"
          attachments={attachments}
          drop={imageDrop}
        />
        {/*
          "Nothing to explain" is true of every reason this hint can give EXCEPT one:
          the rest describe what will happen to queued items, so with none there is no
          claim to make, and `QueueHint` says nothing. An uninvited session is the
          exception because it is the only reason about the panel rather than about its
          contents - the add box above is offering to queue work for a worker that will
          not come for it. Which of those this is, is `QueueHint`'s call and not this
          branch's; it gets the count and decides.
        */}
        <QueueHint
          enabled={foremanEnabled}
          mode={foremanMode}
          allowlisted={allowlisted}
          session={session}
          waiting={0}
          drawn={0}
        />
        {error && <p className="wq-error">{error}</p>}
      </section>
    );
  }

  /**
   * Queue the typed intent with any dropped image paths appended.
   *
   * An image can't be queued as bytes - the item is delivered by typing it into a pty
   * later, so what gets stored is the same thing the send box pastes: the daemon's
   * absolute path, which the agent reads with its own file tools when it picks the
   * item up. Uploads outlive the queueing by a week (`UPLOAD_TTL_MS`), which is far
   * longer than an item waits.
   */
  async function add(): Promise<void> {
    const ready = readyAttachments(attachments);
    // An image mid-upload has no path yet, so adding now would quietly leave it out of
    // the very item it was dropped on. The button says so by going disabled; the Enter
    // key can't, and now that Enter is the *primary* way to add, this guard is the only
    // thing standing between a dropped screenshot and an item that never mentions it.
    if (busy || imageDrop.uploading) return;
    const intent = withAttachments(adding.trim(), ready);
    if (!intent) return;
    setBusy(true);
    const r = await api.addWorkItem(sessionId, intent);
    setBusy(false);
    if (!r.ok) return setError(r.error ?? "could not add that item");
    setAdding("");
    revokeAttachments(attachments);
    setAttachments([]);
    setError(null);
    await refresh();
  }

  async function saveEdit(item: WorkItem): Promise<void> {
    const intent = editText.trim();
    if (!intent || busy) return;
    setBusy(true);
    const r = await api.editWorkItem(sessionId, item.id, intent, item.revision);
    setBusy(false);
    if (!r.ok) {
      // Surface a CAS conflict honestly rather than pretending the edit landed:
      // the item may already be typed into the pane.
      setError(
        r.status === 409
          ? "Foreman just sent this item - your edit didn't apply."
          : r.error ?? "could not edit that item",
      );
      await refresh();
      return;
    }
    setEditing(null);
    setError(null);
    await refresh();
  }

  async function remove(item: WorkItem): Promise<void> {
    setBusy(true);
    const r = await api.removeWorkItem(sessionId, item.id);
    setBusy(false);
    if (!r.ok) {
      setError(r.status === 409 ? "Foreman already started this item." : r.error ?? "could not remove it");
      await refresh();
      return;
    }
    setError(null);
    await refresh();
  }

  async function approve(item: WorkItem): Promise<void> {
    setBusy(true);
    const r = await api.approveWorkItem(sessionId, item.id);
    setBusy(false);
    // Clear on success as well as set on failure. A stale error pinned under a
    // successful Approve reads as "the send failed" about a send that is underway.
    setError(r.ok ? null : r.error ?? "could not approve it");
    await refresh();
  }

  /**
   * Apply a new authored order optimistically, then persist it. The ONE place an
   * order reaches the server, so the pointer path and the keyboard path below cannot
   * drift into disagreeing about what a reorder is.
   *
   * The optimistic write takes a sequence token like a fetch does, because it is
   * exactly as much a writer of `queue` as one - and `refresh`'s rule is that only
   * the newest write may land. Without this the token ordered GETs against each other
   * but not against THIS, so an in-flight refresh (the SSE effect fires one whenever
   * Foreman touches the queue) could resolve carrying the pre-drag order, pass its
   * own staleness check, and visibly snap the dragged row back until the PUT's own
   * refresh restored it.
   */
  async function commitOrder(ids: string[]): Promise<void> {
    if (!queue) return;
    seqRef.current++;
    setQueue({ ...queue, items: ids.map((id) => queue.items.find((i) => i.id === id)!) });
    const r = await api.reorderQueue(sessionId, ids);
    setError(r.ok ? null : r.error ?? "could not reorder");
    await refresh();
  }

  /**
   * Optimistic reorder, then persist. Hand-rolled HTML5 DnD - no library.
   *
   * Only WAITING items may be dragged or dropped onto. The server accepts any known
   * id, so nothing stops a waiting item being renumbered above the completed work
   * and rendering there - which doesn't change delivery order (`nextSendable` skips
   * terminal items) but does break the "in the order you authored it" contract this
   * panel is built on, and makes the done/waiting split unreadable.
   */
  async function drop(targetId: string): Promise<void> {
    if (!queue || !dragId || dragId === targetId) return setDragId(null);
    const target = queue.items.find((i) => i.id === targetId);
    if (!target || !isWaiting(target.state)) return setDragId(null);
    const ids = queue.items.map((i) => i.id);
    const from = ids.indexOf(dragId);
    const to = ids.indexOf(targetId);
    if (from < 0 || to < 0) return setDragId(null);
    ids.splice(to, 0, ...ids.splice(from, 1));
    setDragId(null);
    await commitOrder(ids);
  }

  /**
   * Move a waiting item one place - the keyboard path to the same reorder.
   *
   * Drag-and-drop was the only way to do this, which made queue order the one thing
   * in the panel a keyboard or screen-reader user couldn't change - and order is what
   * decides which item gets typed into a live agent first. Every other control here
   * is a real button; these are too, and they go through `commitOrder` like the drop
   * handler does.
   */
  async function move(item: WorkItem, dir: -1 | 1): Promise<void> {
    if (!queue || busy) return;
    const to = moveTarget(queue.items, item, dir);
    if (to < 0) return;
    const ids = queue.items.map((i) => i.id);
    ids.splice(to, 0, ...ids.splice(ids.indexOf(item.id), 1));
    await commitOrder(ids);
  }

  const items = queue?.items ?? [];
  const open = items.filter((i) => !isTerminal(i.state));

  /*
    A blocked panel makes exactly ONE claim about why this queue is or isn't
    running, and it is `blocked`. Everything else here is computed from the fetched
    queue, which being blocked does not empty - so rendering the count, the hint,
    the re-attach offer and the wrap-up ask outside this branch had the panel assert
    four contradictory things at once ("5 to do", "re-attach?", "no hooks - install
    the integrations", "dry-run will draft each item") while hiding the items those
    sentences were about. The list itself stays, read-only: they are the human's
    items, they aren't going to run, and the only thing worse than showing them is
    stranding them somewhere with no way to clear them out by hand.
  */
  if (blocked) {
    return (
      <section className={cls} role="presentation" onClick={(e) => e.stopPropagation()}>
        {head(0)}
        <p className="wq-blocked">{blocked}</p>
        {items.length > 0 && (
          <>
            <p className="wq-hint dim">
              {items.length} {items.length === 1 ? "item is" : "items are"} queued here and won&apos;t
              run. You can remove them.
            </p>
            {/* No item here is draggable, so no row gets a grip - and none of them
                needs the gutter `.wq-item` otherwise reserves to line up behind one. */}
            <ol className="wq-items wq-items-gripless">
              {items.map((item) => (
                <li key={item.id} className={`wq-item wq-${item.state}`}>
                  {/* Same gate as the live list: never offer a Remove that can only 409.
                      Ahead of the body for the same reason as the live list too - the
                      controls float, so the intent only wraps under them from here. */}
                  {(isWaiting(item.state) || isTerminal(item.state)) && (
                    <div className="wq-controls">
                      <Tooltip label="Remove this item from the queue">
                        <button
                          className="icon-btn"
                          aria-label={`Remove "${item.intent}"`}
                          disabled={busy}
                          onClick={() => void remove(item)}
                        >
                          ✕
                        </button>
                      </Tooltip>
                    </div>
                  )}
                  <div className="wq-body">
                    <p className="wq-intent">{item.intent}</p>
                    <ItemStatus item={item} />
                  </div>
                </li>
              ))}
            </ol>
          </>
        )}
        {error && <p className="wq-error">{error}</p>}
      </section>
    );
  }

  return (
    <section className={cls} role="presentation" onClick={(e) => e.stopPropagation()}>
      {head(open.length)}

      {/*
        Gated on the session having no OPEN items of its own, because that is exactly
        what `reattachQueue` refuses: a live queue at the target key would collide on
        the single-flight index and silently merge two batches. Ungated, this offered
        a Re-attach beside a session with work in flight and every click 409'd.

        The empty branch above carries the same hint for the case that MATTERS (a
        /clear leaves the new session with no queue at all), so between them the offer
        appears in both places it can succeed and neither where it can't.
      */}
      {session.orphanedQueue && open.length === 0 && (
        <ReattachHint session={session} onDone={() => void refresh()} />
      )}

      <ol className="wq-items">
        {items.map((item) => {
          const isEditingThis = editing === item.id && isWaiting(item.state);
          return (
            // oxlint-disable-next-line jsx-a11y/no-noninteractive-element-interactions -- Drag is the pointer shortcut; each item's Move buttons are its keyboard route, and the row must stay a list item.
            <li
              key={item.id}
              className={`wq-item wq-${item.state}${dragId === item.id ? " dragging" : ""}`}
              draggable={isWaiting(item.state)}
              onDragStart={() => setDragId(item.id)}
              /*
                Drop targets are waiting items only, matching `draggable`. Allowing a
                drop onto a done or in-flight row let a waiting item be renumbered in
                among the completed work - harmless to delivery order, wrong on screen.
              */
              onDragOver={(e) => {
                if (isWaiting(item.state)) e.preventDefault();
              }}
              onDrop={() => void drop(item.id)}
              onDragEnd={() => setDragId(null)}
            >
              {isWaiting(item.state) && (
                <Tooltip label="Drag to reorder this item">
                  <span className="wq-grip" aria-hidden>
                    ⠿
                  </span>
                </Tooltip>
              )}

              {/*
                Ahead of the body in source order because `.wq-controls` floats: a float
                only shortens the line boxes that FOLLOW it, so this is what lets a long
                intent wrap back under the buttons instead of beside them. It also puts
                the buttons ahead of the intent for a screen reader, which is why every
                label below names the item it acts on rather than saying "this item".
              */}
              {!isEditingThis && (
                <div className="wq-controls">
                  {/*
                    No draft, no Approve. The button is consent to a SPECIFIC
                    prompt, so offering it before `proposedPayload` exists would ask
                    for consent to text that isn't on screen - and from round 1 on
                    that text is the fix prompt, not the intent shown above. The
                    server refuses this too; the button just shouldn't be there.
                  */}
                  {item.state === "proposed" && item.proposedPayload && !item.approvedAt && (
                    <Tooltip label="Consent to the exact prompt Foreman drafted, and let it send">
                      <button
                        className="btn btn-primary"
                        aria-label={`Approve the prompt Foreman would send for "${item.intent}"`}
                        disabled={busy}
                        onClick={() => void approve(item)}
                      >
                        Approve
                      </button>
                    </Tooltip>
                  )}
                  {/*
                    The keyboard path to the reorder the grip offers by drag. Disabled
                    rather than hidden at the ends of the list, so the controls don't
                    reflow under the pointer as items move.
                  */}
                  {isWaiting(item.state) && (
                    <>
                      <Tooltip
                        label={
                          moveTarget(items, item, -1) < 0
                            ? "Already first in the queue"
                            : "Move this item earlier in the queue"
                        }
                      >
                        <button
                          className="icon-btn"
                          aria-label={`Move "${item.intent}" earlier in the queue`}
                          disabled={busy || moveTarget(items, item, -1) < 0}
                          onClick={() => void move(item, -1)}
                        >
                          ↑
                        </button>
                      </Tooltip>
                      <Tooltip
                        label={
                          moveTarget(items, item, 1) < 0
                            ? "Already last in the queue"
                            : "Move this item later in the queue"
                        }
                      >
                        <button
                          className="icon-btn"
                          aria-label={`Move "${item.intent}" later in the queue`}
                          disabled={busy || moveTarget(items, item, 1) < 0}
                          onClick={() => void move(item, 1)}
                        >
                          ↓
                        </button>
                      </Tooltip>
                    </>
                  )}
                  {isWaiting(item.state) && (
                    <Tooltip label="Edit this item's intent">
                      <button
                        className="icon-btn"
                        aria-label={`Edit "${item.intent}"`}
                        onClick={() => {
                          setEditing(item.id);
                          setEditText(item.intent);
                        }}
                      >
                        ✎
                      </button>
                    </Tooltip>
                  )}
                  {(isWaiting(item.state) || isTerminal(item.state)) && (
                    <Tooltip label="Remove this item from the queue">
                      <button
                        className="icon-btn"
                        aria-label={`Remove "${item.intent}"`}
                        disabled={busy}
                        onClick={() => void remove(item)}
                      >
                        ✕
                      </button>
                    </Tooltip>
                  )}
                </div>
              )}

              {/*
                The editor closes as soon as the item leaves the states an edit can
                land in. Keeping it open on an item Foreman has already picked up
                offers a Save that CAN only 409, and it hides the state the item just
                moved to behind the textarea that replaced it.
              */}
              {isEditingThis ? (
                <div className="wq-edit">
                  <textarea
                    className="field-input"
                    rows={3}
                    // oxlint-disable-next-line jsx-a11y/no-autofocus -- the box only mounts when the operator presses this item's Edit, so focus follows that press.
                    autoFocus
                    value={editText}
                    onChange={(e) => setEditText(e.target.value)}
                    onKeyDown={(e) => {
                      // The panel has ONE Enter rule. This box and the add box below it are
                      // the same textarea to look at, so they cannot disagree about what
                      // Enter does: Enter saves, Shift+Enter breaks the line. ⌘/Ctrl+Enter
                      // still saves - it types no newline, so the old chord costs nothing.
                      // The IME guard is the same one the add box needs: the Enter that
                      // commits a Japanese/Chinese/Korean candidate must not save over it.
                      if (e.key === "Escape") setEditing(null);
                      else if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                        e.preventDefault();
                        void saveEdit(item);
                      }
                    }}
                  />
                  <div className="wq-actions">
                    <Tooltip label="Save this item's new intent (Enter)">
                      <button className="btn btn-send" disabled={busy} onClick={() => void saveEdit(item)}>
                        Save
                      </button>
                    </Tooltip>
                    <Tooltip label="Discard the edit (Escape)">
                      <button className="btn btn-ghost" onClick={() => setEditing(null)}>
                        Cancel
                      </button>
                    </Tooltip>
                  </div>
                </div>
              ) : (
                <div className="wq-body">
                  <p className="wq-intent">{item.intent}</p>
                  <ItemStatus item={item} />
                  <ProposedPayload item={item} />
                </div>
              )}

            </li>
          );
        })}
      </ol>

      <AddBox
        value={adding}
        onChange={setAdding}
        disabled={busy}
        onAdd={() => void add()}
        placeholder="Queue more work…  (Enter to add, Shift+Enter for newline, drop or paste images)"
        attachments={attachments}
        drop={imageDrop}
      />

      {/* What will happen to the items that are waiting - or why nothing will. The
          "is anything owed here at all" question moved inside `QueueHint` when the
          uninvited reason arrived, because that one is owed over an empty queue and the
          rest are not - and the empty queue leaves through a different branch above, so
          a gate written out here would have had to be written out twice and agree. */}
      <QueueHint
        enabled={foremanEnabled}
        mode={foremanMode}
        allowlisted={allowlisted}
        session={session}
        waiting={open.length}
        drawn={items.length}
      />

      {queue && queue.wrapupAskedAt !== null && (
        <Wrapup
          session={session}
          queue={queue}
          workflowBinding={workflowBinding}
          onDone={() => void refresh()}
        />
      )}

      {error && <p className="wq-error">{error}</p>}
    </section>
  );
}

/**
 * The one line explaining what Foreman will do with the waiting items - or why it will
 * not be here at all. Which line is owed is `foremanSendBlock`'s call (it's a rule, and
 * rules are tested without a DOM); this renders it, and decides when one is owed.
 *
 * Every reason but `not-invited` is a claim ABOUT the waiting items, so an empty queue
 * silences them: there is nothing for "it will draft each of these" to be true of, and a
 * panel that explains items it does not have reads as a panel that has lost them. The
 * uninvited line is the one claim about the panel itself - the add box above it is
 * offering to queue work for a worker that will not come - so it survives the emptiness
 * that retires the others, and words itself for it.
 */
export function QueueHint(props: {
  enabled: boolean;
  mode: string;
  allowlisted: boolean;
  session: Session;
  /** How many items are still WAITING. Zero retires every line except the uninvited one. */
  waiting: number;
  /**
   * How many items the panel is DRAWING, terminal ones included.
   *
   * Separate from `waiting` because the list above this line renders every item, finished
   * or not, so the two disagree for a queue that has run to completion: nothing is waiting
   * and the panel is visibly not empty. Only the uninvited line has to tell them apart -
   * it is the one that survives `waiting === 0`, and "Nothing queued" printed under six
   * completed items is a false claim of exactly the kind this reason exists to prevent.
   */
  drawn: number;
}): React.JSX.Element | null {
  const block = foremanSendBlock({
    enabled: props.enabled,
    invited: props.session.foremanInvite !== null,
    mode: props.mode,
    allowlisted: props.allowlisted,
    cwd: props.session.cwd,
  });
  if (props.waiting === 0 && block !== "not-invited") return null;

  switch (block) {
    case "foreman-off":
      return (
        <p className="wq-hint dim">
          Foreman is off, so nothing here will be drafted or sent. These items keep their order and
          wait - turn Foreman on from the toolbar to start working through them.
        </p>
      );
    // The only reason that has to look at the queue it is standing under, because it is
    // the only one that renders when nothing is waiting. Three states, and the sentence
    // has to be true of the pixels above it in each: work still to do, work all finished,
    // and no work at all - which is the panel explaining itself rather than its contents,
    // and the case an operator meets when they open a queue that has never moved.
    case "not-invited":
      if (props.waiting > 0) {
        return (
          <p className="wq-hint dim">
            Foreman is not in this session, so nothing here will be drafted or sent. Invite it from
            the rail above to let it work through these.
          </p>
        );
      }
      return (
        <p className="wq-hint dim">
          {props.drawn > 0 ? "Nothing is waiting. " : "Nothing queued. "}
          Foreman is not in this session - invite it from the rail above to let it triage and wrap
          up here.
        </p>
      );
    // Allowlist honesty. An off-allowlist queue silently never goes live and every
    // item sits `proposed` - reading as a bug. Say so, and say where to fix it.
    case "not-allowlisted":
      return (
        <p className="wq-hint dim">
          This repo isn&apos;t allowlisted for live sends, so items will be drafted for your OK. Add{" "}
          <code>{allowlistSuggestion(props.session)}</code> to Foreman&apos;s allowlist to let it
          send here.
        </p>
      );
    case "no-cwd":
      return (
        <p className="wq-hint dim">
          Foreman can&apos;t tell which directory this session is in, so it can&apos;t match the
          allowlist - items will be drafted for your OK rather than sent.
        </p>
      );
    case "drafts-only":
      return (
        <p className="wq-hint dim">
          Foreman is in {props.mode} - it will draft each item and wait for your Approve.
        </p>
      );
    default:
      return null;
  }
}

/**
 * The panel's title bar, and its fold control.
 *
 * The whole strip is the button rather than a chevron you have to hit: it's the one
 * row that survives folding, so it's also the only thing left to click to get the
 * panel back - a 12px target for that would be a trap. `count` stays outside the
 * label so a folded queue still reports what's waiting in it, which is the entire
 * point of folding rather than closing.
 */
function Header({
  count,
  collapsed,
  onToggle,
}: {
  count: number;
  collapsed?: boolean;
  onToggle?: () => void;
}): React.JSX.Element {
  const inner = (
    <>
      {onToggle && (
        <span className="wq-fold" aria-hidden>
          {collapsed ? "▸" : "▾"}
        </span>
      )}
      <span className="wq-badge">Work queue</span>
      {count > 0 && <span className="wq-count">{count} to do</span>}
    </>
  );
  if (!onToggle) return <header className="wq-head">{inner}</header>;
  return (
    <header className="wq-head">
      <Tooltip label={collapsed ? "Unfold the work queue" : "Fold the work queue away"}>
        <button type="button" className="wq-head-btn" aria-expanded={!collapsed} onClick={onToggle}>
          {inner}
        </button>
      </Tooltip>
    </header>
  );
}

/** The in-flight/terminal status line for one item: state, round, gaps, audit. */
function ItemStatus({ item }: { item: WorkItem }): React.JSX.Element | null {
  const blocking = item.gaps.filter((g) => g.severity === "blocking");
  const advisory = item.gaps.filter((g) => g.severity === "advisory");
  const showState = item.state !== "queued";
  if (!showState && item.gaps.length === 0) return null;
  return (
    <div className="wq-status">
      {showState && <span className={`wq-state wq-state-${item.state}`}>{itemLabel(item)}</span>}
      {item.round > 0 && !isTerminal(item.state) && (
        <Tooltip label="Fix rounds spent on this item">
          <span className="wq-round">fix {item.round}</span>
        </Tooltip>
      )}
      {item.escalationReason && <span className="wq-escalation">{item.escalationReason}</span>}
      {blocking.length > 0 && (
        <ul className="wq-gaps">
          {blocking.map((g) => (
            <li key={g.id} className="wq-gap wq-gap-blocking">
              <span className="wq-gap-kind">{g.kind}</span>
              {g.detail}
              {g.strikes > 0 && (
                <Tooltip label="How many rounds this gap has survived">
                  <span className="wq-strikes">×{g.strikes + 1}</span>
                </Tooltip>
              )}
            </li>
          ))}
        </ul>
      )}
      {/* Advisory gaps are shown but never drive a round - they stop here. */}
      {advisory.length > 0 && (
        <ul className="wq-gaps">
          {advisory.map((g) => (
            <li key={g.id} className="wq-gap wq-gap-advisory">
              <span className="wq-gap-kind">note</span>
              {g.detail}
            </li>
          ))}
        </ul>
      )}
      {item.state === "verified" && item.lastVerdict && (
        <p className="wq-verdict">✓ {item.lastVerdict}</p>
      )}
      {item.completedAt && <span className="dim">{relativeTime(item.completedAt)}</span>}
    </div>
  );
}

/**
 * The exact text Foreman would type into the pane, on a drafted item.
 *
 * Approve is consent to a SPECIFIC prompt, so the human has to be able to read it.
 * From round 1 on the payload is the rendered fix prompt rather than `item.intent`
 * above it, so without this the card would show the original request while Approve
 * sent something else entirely. Round 0's payload IS the intent, so showing it
 * again would just be the same paragraph twice - skip it there.
 */
function ProposedPayload({ item }: { item: WorkItem }): React.JSX.Element | null {
  if (item.state !== "proposed" || !item.proposedPayload) return null;
  if (item.proposedPayload.trim() === item.intent.trim()) return null;
  return (
    <details className="wq-payload">
      <Tooltip label="Show the exact prompt Foreman would type into this session">
        <summary>Foreman would send:</summary>
      </Tooltip>
      <pre className="wq-payload-text">{item.proposedPayload}</pre>
    </details>
  );
}

/**
 * The compose box for a new item. Takes dropped/pasted images the way the transcript
 * reply does - an item is a prompt that gets typed into the agent later, so a
 * screenshot is worth exactly as much here as it is in a live reply, and it would be
 * strange for the two boxes on the same card to disagree about that.
 *
 * Exported for the render tests, like `DispatchLayer`: what it does or doesn't offer
 * with an image still uploading is the whole question, and markup answers it.
 */
export function AddBox({
  value,
  onChange,
  onAdd,
  disabled,
  placeholder,
  attachments,
  drop,
}: {
  value: string;
  onChange: (v: string) => void;
  onAdd: () => void;
  disabled: boolean;
  placeholder: string;
  attachments: PendingAttachment[];
  drop: ImageDrop;
}): React.JSX.Element {
  // Images alone are a legitimate item ("look at this") - the paths become the intent.
  const empty = !value.trim() && readyAttachments(attachments).length === 0;
  return (
    <div className="wq-add" {...drop.dropProps}>
      <AttachmentStrip attachments={attachments} onRemove={drop.remove} />
      <div className="wq-add-row">
        <textarea
          className="field-input"
          rows={2}
          value={value}
          placeholder={placeholder}
          onPaste={drop.onPaste}
          onChange={(e) => onChange(e.target.value)}
          onKeyDown={(e) => {
            // Enter adds, Shift+Enter breaks the line - the same contract as the reply
            // box a few pixels below it, which is the point: these two boxes sit on one
            // card and look identical, so the hands that learned one drive the other.
            // ⌘/Ctrl+Enter still adds (it doesn't type a newline, so nothing is lost by
            // letting the old chord through) and `preventDefault` keeps the submitting
            // Enter from leaving a stray newline in a box that's about to be reused.
            // `isComposing` keeps the Enter that commits a Japanese/Chinese/Korean IME
            // candidate from queueing the half-composed intent instead of finishing the
            // word - harmless while the chord was ⌘+Enter, reachable now that it isn't.
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              onAdd();
            }
            // Blur back to the fleet so session keyboard navigation works again -
            // the same escape the reply box offers. The app's own Escape stands down
            // for this press (its guard reads the event's target, which is still this
            // field), so one press leaves the box and the next returns through the fleet,
            // peeling back one layer at a time rather than two at once.
            else if (e.key === "Escape") e.currentTarget.blur();
          }}
        />
        <Tooltip
          label={
            drop.uploading
              ? "Waiting for the attachments to finish uploading"
              : empty
                ? "Write what this item should ask the agent to do"
                : "Add this item to the end of the queue (Enter)"
          }
        >
          <button
            className="btn btn-send"
            disabled={disabled || drop.uploading || empty}
            onClick={onAdd}
          >
            {drop.uploading ? "Uploading…" : "Add"}
          </button>
        </Tooltip>
      </div>
      {drop.dropping && <div className="drop-veil">Drop images to attach</div>}
    </div>
  );
}

/**
 * Asks whose instruction has already reached a pane, keyed by session + which ask.
 *
 * The durable record of a send is `queue.wrapupAnswer`, and this exists for the one
 * case where writing THAT is what failed. A `useState` latch dies with the mount, so
 * collapsing and re-expanding the card (which remounts `Wrapup`) brought "Ship it?"
 * back with a live Send button next to an agent that already had the instruction -
 * one click from starting the same shipping action twice.
 *
 * Keyed on `wrapupAskedAt` too, not just the session: a later drain is a genuinely
 * new ask, and must not be suppressed by this one. Module scope rather than a store
 * because its whole job is to outlive a component, and its scope is honestly the tab:
 * a reload re-reads the server's answer, which is the real record.
 */
const wrapupSent = new Set<string>();

/**
 * The drain-time wrap-up: ask whether to ship this batch. Foreman ALWAYS asks -
 * it never launches these itself.
 */
function Wrapup({
  session,
  queue,
  workflowBinding,
  onDone,
}: {
  session: Session;
  queue: SessionQueue;
  workflowBinding?: WorkflowBindingSummary | null;
  onDone: () => void;
}): React.JSX.Element | null {
  const [text, setText] = useState(WRAPUP_PR);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [dismissed, setDismissed] = useState(false);
  /** Which engine's review the open dialog is about, or null while it is closed. */
  const [reviewOpen, setReviewOpen] = useState<WorkflowEngine | null>(null);
  const requestId = useRef<string | null>(null);
  const sessionId = session.id;
  const evidenceScopeSet = useMemo(() => workflowEvidenceScopes(session), [session]);
  const evidenceDraft = useWorkflowEvidenceDraft(
    workflowSessionEvidenceOwner(sessionId),
    evidenceScopeSet.defaultScope,
  );
  /** The instruction reached the pane. One ask, one send - whatever happens after. */
  const sentKey = `${sessionId}:${queue.wrapupAskedAt}`;
  const [sent, setSent] = useState(() => wrapupSent.has(sentKey));

  if (dismissed || queue.wrapupAnswer !== null) return null;

  /** The engine this conversation is on already, else the one new work uses. The daemon decides the same way. */
  async function openReview(): Promise<void> {
    if (workflowBinding) {
      setReviewOpen(isWorkflowV2Id(workflowBinding.id) ? "v2" : "v1");
      return;
    }
    setBusy(true);
    setErr(null);
    const defaults = await fetchKindWorkflowDefaults();
    setBusy(false);
    // V2 takes no images, so a guess here could collect some that the daemon then ignores.
    if (!defaults) {
      setErr("Couldn't read which review this session gets. Try again.");
      return;
    }
    const review = defaults.builtinDefaults.kinds.ship;
    setReviewOpen(review && v1TwinOf(review) ? "v2" : "v1");
  }

  async function runReview(engine: WorkflowEngine, evidence: WorkflowUploadEvidenceLocator[] = []): Promise<void> {
    if (busy) return;
    setBusy(true);
    setErr(null);
    requestId.current ??= crypto.randomUUID();
    const result = await api.startBuiltinReview(sessionId, requestId.current, engine, evidence);
    setBusy(false);
    if (!result.ok) {
      setErr(result.error ?? "could not start No-Mistakes Review");
      return;
    }
    evidenceDraft.clear();
    requestId.current = null;
    onDone();
  }

  async function send(): Promise<void> {
    const body = text.trim();
    if (!body || busy) return;
    setBusy(true);
    // The human's "yes" arrives long after the drain, so this goes through the
    // same delivery path a queue item does - and the daemon's inject fails loudly
    // rather than silently dropping a multi-line instruction.
    // This is the work-queue state machine's explicit delivery boundary, not a free-form
    // conversation draft. It records the wrap-up answer immediately after acceptance, so
    // it must keep the direct acknowledged path instead of returning while an outbox row
    // is still editable.
    const r = await api.injectPrompt(sessionId, body, false);
    if (!r.ok) {
      setBusy(false);
      setErr(r.error ?? "could not send that");
      return;
    }
    // The instruction is now in the pane, so this must never offer to send it again -
    // and recording the answer is the only thing that retires the ask. `api.request`
    // turns every failure into a returned `{ok:false}` rather than a throw, so an
    // unchecked write here fails silently and leaves "Ship it?" on screen with a live
    // Send button next to an agent that already got the instruction; a second click
    // starts the same shipping action twice. Latch on the SEND, not on the write, so the button
    // dies even when the write is what failed - and latch it OUTSIDE this component,
    // which a card collapse would otherwise unmount and reset.
    wrapupSent.add(sentKey);
    setSent(true);
    const saved = await api.setWrapupAnswer(sessionId, body);
    setBusy(false);
    if (!saved.ok) {
      setErr(`Sent - but this card couldn't record it (${saved.error ?? "the write failed"}).`);
      return;
    }
    onDone();
  }

  /**
   * Retire the ask without sending anything. The write is what actually retires it -
   * `dismissed` is only local state, so a failure here means the ask returns the
   * moment the card is collapsed and re-expanded (which remounts this) and the human
   * is left dismissing the same thing forever. Same reason `send()` checks its write.
   */
  async function dismiss(): Promise<void> {
    setBusy(true);
    const saved = await api.setWrapupAnswer(sessionId, "");
    setBusy(false);
    if (!saved.ok) {
      setErr(saved.error ?? "could not dismiss this - it'll come back");
      return;
    }
    setDismissed(true);
    onDone();
  }

  return (
    <div className="wq-wrapup">
      {/* Worded for the trigger that raised it - a row with no items had no queue to
          drain, so the drain sentence would state something that never happened. The
          alert reads the same rule off the card summary's `totalCount`. */}
      <p className="wq-wrapup-title">{wrapupAskCopy(queue.items.length > 0).card}</p>
      <p className="wq-hint dim">
        Run the built-in review workflow, or send the agent a direct shipping instruction.
      </p>
      <div className="wq-actions">
        <Tooltip label="Bind and start the built-in review workflow for this session">
          <button className="btn btn-primary" disabled={busy} onClick={() => void openReview()}>
            Run No-Mistakes Review
          </button>
        </Tooltip>
        <Tooltip label="Dismiss this wrap-up ask without starting or sending anything">
          <button className="btn btn-ghost" disabled={busy} onClick={() => void dismiss()}>
            Dismiss
          </button>
        </Tooltip>
      </div>
      <p className="wq-hint dim">Ship directly</p>
      {/* `rows` is the FLOOR, not the height: `field-sizing: content` grows this to fit
          (see styles.css). It has to, because the PR prefill now spells out CI and
          conflicts rather than just "open a PR". You should not have to scroll a box to
          see what you are about to send. */}
      <textarea
        className="field-input"
        rows={3}
        value={text}
        aria-label="Direct shipping instruction"
        onChange={(e) => setText(e.target.value)}
      />
      <div className="wq-actions">
        <Tooltip
          label={
            sent
              ? "Already sent to this session"
              : !text.trim()
                ? "Write the wrap-up instruction to send"
                : "Type this wrap-up instruction into the session's prompt"
          }
        >
          <button className="btn btn-primary" disabled={busy || sent || !text.trim()} onClick={() => void send()}>
            Send direct PR instruction
          </button>
        </Tooltip>
      </div>
      {/* A dead Send with no explanation reads as broken. `err` says it better when
          there is one - this is for the remount, which has lost it. */}
      {sent && !err && <p className="wq-hint dim">Already sent.</p>}
      {err && <p className="wq-error">{err}</p>}
      {reviewOpen && (
        <WorkflowConfirmModal
          request={{
            title: "Run No-Mistakes Review",
            ...(reviewOpen === "v2" ? {
              body: "Start No-Mistakes Review (V2) on this session's work as it is now. What the judges find goes back to the session in one message.",
              confirmHint: "Starts No-Mistakes Review (V2) for this session",
            } : {
              body: "Capture this session's current diff and transcript, freeze the image evidence packet, and start the built-in review workflow.",
              confirmHint: "Starts No-Mistakes Review with this evidence packet",
              captureEvidence: true,
            }),
            confirmLabel: "Run review",
            onConfirm: (evidence) => void runReview(reviewOpen, evidence),
          }}
          evidence={{ controller: evidenceDraft, scopes: evidenceScopeSet.options }}
          onClose={() => setReviewOpen(null)}
        />
      )}
    </div>
  );
}

/** The re-attach affordance for a queue left behind by a previous session here. */
function ReattachHint({
  session,
  onDone,
}: {
  session: Session;
  onDone: () => void;
}): React.JSX.Element | null {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const hint = session.orphanedQueue;
  if (!hint) return null;

  async function reattach(): Promise<void> {
    setBusy(true);
    const r = await api.reattachQueue(session.id, hint!.noteKey);
    setBusy(false);
    if (!r.ok) setErr(r.error ?? "could not re-attach that queue");
    else onDone();
  }

  return (
    <div className="wq-orphan">
      <p>
        {hint.itemCount} queued {hint.itemCount === 1 ? "item" : "items"} from a previous session here
        {hint.branch ? ` (${hint.branch})` : ""} - re-attach?
      </p>
      <div className="wq-actions">
        <Tooltip label="Move that previous session's queued items onto this session">
          <button className="btn" disabled={busy} onClick={() => void reattach()}>
            Re-attach
          </button>
        </Tooltip>
      </div>
      {err && <p className="wq-error">{err}</p>}
    </div>
  );
}
