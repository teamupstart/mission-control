import { resolveFormTarget, type DeliberateSelection } from "@shared/voice-form-targets.ts";
import { inboxPin, voiceReviewEligible } from "@shared/voice-form-inbox.ts";
import { InboxFormContext, type InboxFill } from "../lib/voice-inbox.ts";
import { VoiceAnswersContext } from "../lib/voice-open-cards.ts";
import { useContext, useEffect, useEffectEvent, useLayoutEffect, useRef, useState, type MutableRefObject, type ReactNode } from "react";
import { FOCUSED_INBOX_FLAG_ID } from "@shared/feature-flag-registry.ts";
import type { ReportItem } from "@shared/reports.ts";
import { plainLinkText } from "@shared/inbox-links.ts";
import { relativeTime } from "../lib/format.ts";
import { dialogSubmitButton, keepsInboxOpen } from "../lib/dialog-default.ts";
import { hasPreservedReplyDraft, usePreservedReplyDrafts } from "../lib/reportDrafts.ts";
import { useFeatureFlag } from "../useFeatureFlag.ts";
import {
  inboxEntryLabel,
  type InboxOpen,
  INBOX_SPLIT_TAB_LABELS,
  INBOX_SPLIT_TABS,
  entriesForTab,
  entryPairedReply,
  entryReport,
  followOnEntries,
  inboxSplitTabCounts,
  inboxStepDelta,
  nextSplitSelection,
  reportSyncKey,
  reportToToggle,
  retainSelectedReplyIds,
  settleEmptyCloseHold,
  startEmptyCloseHold,
  stepKey,
  type InboxSplitEntry,
  type InboxSplitTab,
  type InboxViewBookmark,
  type RetainedReplyIds,
  type SplitSelection,
} from "../lib/inbox-split.ts";
import { Tooltip } from "./Tooltip.tsx";

/** Registers a submission and returns its own completion callback. Null means it was refused. */
export type BeginInboxSubmission = () => (receipt: string | null) => void;

type InboxSubmission = { key: string; receipt?: { message: string | null } };

/**
 * The attention inbox as one list and a detail pane.
 *
 * Every row the inbox holds is an entry here, grouped the same way, and the selected one
 * is drawn in the pane by the same card the stacked inbox uses (`renderEntry`), so this view adds
 * no second answer surface for any kind. What it adds is selection: J and K, and the Up and Down arrows, step through the list,
 * the tabs filter it, and when the selected entry leaves because it was settled (answered,
 * accepted, marked read, dismissed), the one after it opens on its own.
 *
 * A report is the one entry whose openness the dashboard also holds (`openReportId` in App, which
 * voice binds to), so selecting a report opens it there and selecting anything else closes it. It
 * runs the other way too: when the dashboard opens a report the list holds (a notification click,
 * or a notification's report that has just loaded), that report's row is selected; and when the
 * selected report is replaced, the replacement is the one opened.
 * Below about 800 px the list and the pane stack, and the pane gains a back button.
 *
 * Submitting the selected entry (its dialog default, by Cmd+Enter or by the button itself, such as
 * Send answer or Send reply) never closes the inbox while anything is left in it: the selection
 * moves on (`nextSplitSelection`). Only a submit that leaves nothing at all closes it (`onEmptied`).
 */
export function InboxSplitView({
  entries,
  initialKey,
  dialogTarget,
  openReportId,
  onToggleReport,
  renderEntry,
  renderSubject,
  headingFor,
  reportsHeadAction,
  emptyText,
  focusOnOpen = false,
  held = false,
  onEmptied,
  voiceFill,
  initialView = null,
  captureViewRef,
}: {
  entries: readonly InboxSplitEntry[];
  voiceFill?: InboxFill;
  /** The entry the open asked for, from `initialSplitKey` over the entries as they are now. */
  initialKey: string | null;
  dialogTarget?: InboxOpen["dialogTarget"];
  /** The fold cannot be read yet (`AttentionInbox`'s `held`); an open made while held is decided
   * again from `initialKey` once it can be, unless the operator picked a row or tab by then. */
  held?: boolean;
  /**
   * Take focus on open (the `inbox-title-bar` flag): the selected row when the list is laid
   * out, the pane when the stacking rule has hidden the list behind it, and the list itself when
   * nothing is selected.
   */
  focusOnOpen?: boolean;
  /** The report open on screen (App's `openReportId`). */
  openReportId: string | null;
  /** Open the report if it is closed, close it if it is open (the report card's `toggle`). */
  onToggleReport: (report: ReportItem) => void;
  /** The pane's content for an entry: the card the stacked inbox draws for it. */
  renderEntry: (entry: InboxSplitEntry, beginSubmission: BeginInboxSubmission) => ReactNode;
  renderSubject: (entry: InboxSplitEntry) => ReactNode;
  headingFor: (entry: InboxSplitEntry) => string;
  /** Drawn beside the Reports heading: Mark all read and its refusal. */
  reportsHeadAction: ReactNode;
  emptyText: string;
  /** A submit from the pane settled the last entry: nothing at all is left, so the inbox closes. */
  onEmptied?: () => void;
  /** Optional saved view state restored when returning from Settings > Inbox. */
  initialView?: InboxViewBookmark | null;
  /** Populated with a synchronous reader of the current tab, selection, detail flag, and scroll offsets. */
  captureViewRef?: MutableRefObject<(() => InboxViewBookmark) | null>;
}): React.JSX.Element {
  const initialTab = initialView?.tab ?? "all";
  const [tab, setTab] = useState<InboxSplitTab>(initialTab);
  // When returning from Settings > Inbox, validate the saved selection against the saved tab so an
  // item removed during the detour falls back within that tab (or its empty state) instead of
  // jumping to All and selecting an unrelated row.
  const restoredKey = (() => {
    if (!initialView) return initialKey;
    if (initialView.selected === null) return null;
    const savedVisible = entriesForTab(entries, initialTab);
    if (savedVisible.some((entry) => entry.key === initialView.selected)) return initialView.selected;
    return savedVisible[0]?.key ?? null;
  })();
  const [selection, setSelection] = useState<SplitSelection>({ selected: restoredKey, seenOpenReportId: openReportId });
  const { selected } = selection;
  const setSelected = (key: string | null) => setSelection((now) => ({ ...now, selected: key }));
  // Set when the selection moved because the entry it held was settled, not by a click.
  const [movedOn, setMovedOn] = useState(false);
  // Below the stacking width: whether the pane, not the list, fills the inbox.
  const [detail, setDetail] = useState(initialView ? (initialView.detail && restoredKey !== null) : initialKey !== null);
  // Whether this open was made over a held fold (never for a restored view), and whether the operator has picked a row or tab since.
  const [openHeld, setOpenHeld] = useState(held && !initialView);
  const operatorChose = useRef(false);
  const counts = inboxSplitTabCounts(entries);
  const visible = entriesForTab(entries, tab);
  const keys = visible.map((entry) => entry.key);
  // The list as it was last drawn, so a settled entry's successor is the one that followed it.
  const drawn = useRef<readonly string[]>(keys);
  // A dialog default identifies the submitted entry. An action that returns a receipt also keeps
  // the pane open for its result, even if the event stream removes the entry before HTTP returns.
  const [submission, setSubmission] = useState<InboxSubmission | null>(null);
  const receipt = submission?.receipt?.message;
  const beginSubmission = (key: string) => {
    const pending: InboxSubmission = { key, receipt: { message: null } };
    setSubmission(pending);
    return (message: string | null) => setSubmission((current) => current === pending
      ? message === null ? null : { key, receipt: { message } }
      : current);
  };
  const [emptied, setEmptied] = useState(false);
  // If a Send reply / Follow-up SSE removal races 1ms ahead of its HTTP response clearing the
  // sent draft, hold auto-close briefly until `clearReportDraft` clears that matching draft.
  const [pendingEmptyCloseIds, setPendingEmptyCloseIds] = useState<readonly string[] | null>(null);
  const preservedReplyDrafts = usePreservedReplyDrafts();

  // Adjusted while rendering rather than in an effect, so the pane never draws a frame holding
  // nothing between an entry leaving and its successor opening, or the wrong report after the
  // dashboard opened another one.
  // The open report as last listed, so it can still be closed once its row has been settled away,
  // and so an earlier version of a listed chain still finds the row holding the latest.
  const lastOpen = useRef<ReportItem | null>(null);
  const listedOpen = openReportId === null ? undefined : entries.map(entryReport).find((report) => report?.id === openReportId);
  if (listedOpen) lastOpen.current = listedOpen;
  const openRootId = lastOpen.current?.id === openReportId ? lastOpen.current.rootId : null;
  // Opened while held: the open's own target, once listed, wins over the top row the held list
  // fell back to. Focus follows the selection while it is in the list.
  const reopened = openHeld && !held;
  if (reopened) {
    setOpenHeld(false);
    if (!operatorChose.current && initialKey !== selected) {
      setSelection((now) => ({ ...now, selected: initialKey }));
      setMovedOn(false);
      setSubmission(null);
      setDetail(initialKey !== null);
    }
  }
  // Track reply IDs belonging to the currently selected entry so a vanishing Reply or Reply group
  // whose member had a preserved draft never closes the Inbox over that saved draft.
  // Kept across a shrink: a Reply a peer window cleared from this card can still have a saved draft.
  const selectedReplyIdsRef = useRef<RetainedReplyIds>({ key: null, ids: [] });
  const selectedEntryNow = visible.find((entry) => entry.key === selected);
  if (selectedEntryNow?.type === "item" && selectedEntryNow.item.kind === "voice_replies") {
    selectedReplyIdsRef.current = retainSelectedReplyIds(
      selectedReplyIdsRef.current,
      selectedEntryNow.key,
      selectedEntryNow.item.replies.map((reply) => reply.id),
    );
  } else if (selectedEntryNow) {
    const pairedReply = entryPairedReply(selectedEntryNow);
    if (pairedReply) {
      selectedReplyIdsRef.current = retainSelectedReplyIds(
        selectedReplyIdsRef.current,
        selectedEntryNow.key,
        [pairedReply.id],
      );
    }
  }
  // A notification can outlive its row between the click and this render. Never
  // substitute the first approval while waiting for an explicit row or tab choice.
  const missedDialog = (dialogTarget || initialView?.missedDialog) && selected === null && !operatorChose.current;
  const change = reopened ? null : nextSplitSelection(
    selection, visible, entries, drawn.current, openReportId, openRootId, !missedDialog,
  );
  if (change) {
    const vanishedSingleReplyId = selected?.startsWith("voice-reply:")
      ? selected.slice("voice-reply:".length)
      : selected?.startsWith("reply:")
        ? selected.slice("reply:".length)
        : null;
    const retainedReplyIds = selectedReplyIdsRef.current.key === selected ? selectedReplyIdsRef.current.ids : [];
    const candidateReplyIds = vanishedSingleReplyId !== null
      ? [vanishedSingleReplyId, ...retainedReplyIds]
      : retainedReplyIds;
    const matchedPreserved = preservedReplyDrafts.filter((draft) => candidateReplyIds.includes(draft.replyId));
    const preservedDraft = matchedPreserved.length > 0 || candidateReplyIds.some((id) => hasPreservedReplyDraft(id));
    const emptyClose = startEmptyCloseHold({
      emptied: change.emptied,
      held,
      submittedIsSelected: submission !== null && submission.key === selected && !submission.receipt,
      preservedDraft,
      matchedPreserved,
    });
    if (emptyClose.closeNow) setEmptied(true);
    else if (emptyClose.hold) setPendingEmptyCloseIds(emptyClose.hold);
    setSelection(change.selection);
    if (change.selection.selected !== selected) {
      if (submission && submission.key !== selected && submission.receipt?.message !== null) setSubmission(null);
      setMovedOn(change.movedOn && !preservedDraft);
      if (!change.movedOn) setDetail(true);
    }
    if (change.showAll) setTab("all");
  }
  const settledClose = settleEmptyCloseHold(pendingEmptyCloseIds, {
    entryCount: entries.length,
    held,
    hasDraft: hasPreservedReplyDraft,
  });
  if (settledClose.hold !== pendingEmptyCloseIds) setPendingEmptyCloseIds(settledClose.hold);
  if (settledClose.closeNow) setEmptied(true);
  useEffect(() => {
    drawn.current = keys;
  });

  const current = visible.find((entry) => entry.key === selected);
  const currentReport = entryReport(current);

  // Keep the dashboard's open report in step with the selected row and the report it holds, once
  // per change of either, so a report the operator collapses on purpose stays collapsed, and a
  // replacement of the selected report is opened in its place.
  const syncedFor = useRef<string | null>(null);
  useEffect(() => {
    const key = reportSyncKey(selected, currentReport, openReportId);
    if (syncedFor.current === key) return;
    syncedFor.current = key;
    const toggle = reportToToggle(currentReport, openReportId, entries, lastOpen.current);
    if (toggle) onToggleReport(toggle);
  }, [selected, currentReport, openReportId, entries, onToggleReport]);

  const emptiedRef = useRef(onEmptied);
  emptiedRef.current = onEmptied;
  useEffect(() => {
    if (emptied) emptiedRef.current?.();
  }, [emptied]);

  // A settled entry's button is gone, so focus would fall to the page: hand it to the pane.
  const pane = useRef<HTMLElement>(null);
  useEffect(() => {
    if (movedOn) pane.current?.focus({ preventScroll: true });
  }, [movedOn, selected]);
  useEffect(() => {
    if (receipt && selected === null) list.current?.focus({ preventScroll: true });
  }, [selected, receipt]);

  // Auto-focus and nextSplitSelection never establish consent. Freeze the
  // displayed choices, including their order, until a deliberate pick.
  const deliberate = useRef<DeliberateSelection | undefined>(undefined);
  if (deliberate.current?.key !== selected) deliberate.current = undefined;
  const plans = useContext(VoiceAnswersContext)?.planFormsByVoice !== false;
  const choices = voiceFill ? entries.flatMap(entry => {
    if (entry.type !== "item" || entry.item.kind !== "session_reviews") return [];
    const review = entry.item.reviews[0];
    return review && voiceReviewEligible(review, plans)
      ? [{ key: entry.key, revision: inboxPin(review).revision, title: review.title, name: entry.item.session.name }] : [];
  }) : [];
  const [session, setSession] = useState<{ instance: string; choices: typeof choices; pin?: typeof choices[number] }>();
  if (voiceFill && session?.instance !== voiceFill.instance) {
    const pin = resolveFormTarget(choices, deliberate.current);
    setSession({ instance: voiceFill.instance, choices, pin });
    if (pin) {
      setTab("all");
      setSelected(pin.key);
      setSubmission(null);
      setDetail(true);
    }
  }
  const active = voiceFill && session?.instance === voiceFill.instance ? session : undefined;
  const choosing = active && !active.pin;
  const pinned = active?.pin;
  const valid = pinned ? detail && selected === pinned.key && choices.some(c => c.revision === pinned.revision)
    : active && active.choices.every(c => choices.some(live => live.revision === c.revision));

  const select = (key: string, source: DeliberateSelection["source"] = "pointer") => {
    deliberate.current = { key, source };
    if (choosing) {
      const pin = active.choices.find(c => c.key === key);
      if (pin) {
        setTab("all");
        setSession({ ...active, pin });
      } else voiceFill?.client.close();
    }
    operatorChose.current = true;
    setSubmission(null);
    setSelected(key);
    setMovedOn(false);
    setDetail(true);
  };
  // A notification can be clicked with another tab already open in the inbox.
  const selectDialog = useEffectEvent((key: string | null) => {
    setTab("all");
    if (key !== null && entries.some(entry => entry.key === key)) {
      select(key);
      return;
    }
    // This click supersedes any earlier choice, including a manual selection.
    // Keep the missing state until the operator chooses a row or tab again.
    operatorChose.current = false;
    setSubmission(null);
    setSelected(null);
    setMovedOn(false);
    setDetail(false);
  });
  useLayoutEffect(() => {
    if (dialogTarget) selectDialog(dialogTarget.key);
  }, [dialogTarget]);
  useLayoutEffect(() => {
    if (!voiceFill || !active) return;
    if (!valid) return voiceFill.client.close();
    if (!choosing) return;
    voiceFill.client.attach({
      id: "inbox", ready: false, resumed: false, fields: () => [], actions: () => [],
      apply: () => [], reveal() {}, feedback() {}, close: onEmptied,
      choose(index) {
        const choice = active.choices[index];
        if (choice) select(choice.key, "speech");
      },
    });
  });
  const client = voiceFill?.client;
  useLayoutEffect(() => () => client?.detach("inbox"), [client]);

  /** Selects the entry `delta` places away, and returns its key when that is a different entry. */
  const step = (delta: number): string | null => {
    const next = stepKey(keys, selected, delta);
    if (next === null) return null;
    select(next, "keyboard");
    return next === selected ? null : next;
  };
  const chooseTab = (next: InboxSplitTab) => {
    voiceFill?.client.close();
    deliberate.current = undefined;
    const listed = entriesForTab(entries, next);
    operatorChose.current = true;
    setTab(next);
    setSelected(listed.some((entry) => entry.key === selected) ? selected : listed[0]?.key ?? null);
    setSubmission(null);
    setMovedOn(false);
  };
  // J, K, ArrowDown and ArrowUp step through the list from anywhere in the split view (the tabs,
  // the list, the pane, the dialog's own buttons) but a text field or a widget that owns the arrows
  // (`inboxStepDelta`). Bound on the element rather than as a JSX handler: the wrapper is a layout
  // box, not a control of its own. A step replaces the pane's body, so the
  // row takes focus (below) rather than leaving it on a removed control, where the next key would
  // go unheard.
  const root = useRef<HTMLDivElement>(null);
  const stepRef = useRef(step);
  stepRef.current = step;
  // The entry a key press stepped to, whose row takes keyboard focus once it is selected.
  const focusRowFor = useRef<string | null>(null);
  useEffect(() => {
    if (!root.current) return;
    // The dialog around the split view, so the keys also work with focus on its heading's Close
    // button, which is where a plain open leaves it.
    const element = root.current.closest<HTMLElement>("[role='dialog']") ?? root.current;
    const onKey = (event: KeyboardEvent) => {
      const delta = inboxStepDelta({
        key: event.key,
        metaKey: event.metaKey,
        ctrlKey: event.ctrlKey,
        altKey: event.altKey,
        shiftKey: event.shiftKey,
        defaultPrevented: event.defaultPrevented,
        target: event.target instanceof Element ? event.target : null,
      }, {
        ownList: list.current,
        inScrollRegion: (target) => inFocusableScroller(target, [pane.current, list.current, root.current, element]),
      });
      if (delta === 0) return;
      event.preventDefault();
      focusRowFor.current = stepRef.current(delta);
    };
    element.addEventListener("keydown", onKey);
    return () => element.removeEventListener("keydown", onKey);
  }, []);
  // Keyboard focus follows the selection inside the list.
  const list = useRef<HTMLDivElement>(null);
  // Where focus lands on open, once. A layout effect, so it lands before `Overlay` looks for a
  // first tab stop, which it gives focus only when nothing inside already holds it. Which target
  // applies is read off the layout the CSS produced, never a second width check: the selected row
  // has a layout box unless the stacking rule hid the list behind the pane.
  useLayoutEffect(() => {
    if (initialView) {
      if (list.current) list.current.scrollTop = initialView.listScrollTop;
      if (pane.current) pane.current.scrollTop = initialView.paneScrollTop;
    }
    if (!focusOnOpen && !initialView) return;
    const row = list.current?.querySelector<HTMLElement>("[role='option'][aria-selected='true']");
    if (row && row.getClientRects().length > 0) {
      row.focus({ preventScroll: true });
      if (!initialView) row.scrollIntoView({ block: "nearest" });
    } else if (row) {
      pane.current?.focus({ preventScroll: true });
    } else {
      list.current?.focus({ preventScroll: true });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once, on open: later focus follows the selection
  }, []);
  if (captureViewRef) {
    captureViewRef.current = () => ({
      tab,
      selected,
      ...(missedDialog ? { missedDialog: true } : {}),
      detail,
      listScrollTop: list.current?.scrollTop ?? 0,
      paneScrollTop: pane.current?.scrollTop ?? 0,
    });
  }
  // Skip scrollIntoView on the initial mount when restoring a saved bookmark so restored list/pane
  // scroll offsets are not overwritten.
  const skipInitialScroll = useRef(Boolean(initialView));
  useEffect(() => {
    const row = list.current?.querySelector<HTMLElement>("[role='option'][aria-selected='true']");
    // Keyboard focus follows a keyboard step to the selected row from wherever it was (a tab, the
    // pane, a control the step replaced), and follows any selection from inside the list. When the
    // narrow layout hides the list behind the pane, the pane takes it instead, so it is never left
    // on a control that is gone.
    const stepped = focusRowFor.current === selected;
    focusRowFor.current = null;
    if (row && (stepped || list.current?.contains(document.activeElement))) {
      if (stepped && row.getClientRects().length === 0) pane.current?.focus({ preventScroll: true });
      else row.focus({ preventScroll: true });
    }
    if (skipInitialScroll.current) {
      skipInitialScroll.current = false;
      return;
    }
    row?.scrollIntoView({ block: "nearest" });
  }, [selected]);

  // Replies exist only under their preview, so with it off the tooltip reads as it always has.
  const focusedInbox = useFeatureFlag(FOCUSED_INBOX_FLAG_ID);
  const listsReplies = entries.some(entry => entry.type === "item" && entry.item.kind === "voice_replies");
  const groups: { heading: string; entries: InboxSplitEntry[] }[] = [];
  for (const entry of visible) {
    const heading = headingFor(entry);
    const last = groups[groups.length - 1];
    if (last?.heading === heading) last.entries.push(entry);
    else groups.push({ heading, entries: [entry] });
  }
  const followOn = followOnEntries(visible, headingFor);
  const at = current ? keys.indexOf(current.key) : -1;
  const upNext = at < 0 ? [] : visible.slice(at + 1, at + 3);

  return (
    // `display: contents`, so the tabs and the split stay the modal's own flex rows, while J and K
    // are heard from the tabs as well as the list and the pane.
    <div ref={root} className="inbox-split-root">
      {choosing && <section className="inbox-form-chooser" aria-label="Choose a voice form">
        <strong role="status">Choose a form or say “Choose form two”.</strong>
        {active.choices.map((choice, i) => (
          <Tooltip key={choice.key} label="Use your spoken answer for this form">
            <button type="button" className="btn btn-ghost" onClick={e => select(choice.key, e.detail ? "pointer" : "keyboard")}>
              {i + 1}. {choice.name} · {choice.title}
            </button>
          </Tooltip>
        ))}
        <Tooltip label="Discard the pending speech and keep Inbox open">
          <button type="button" className="btn btn-ghost" onClick={() => voiceFill?.client.close()}>Cancel voice fill</button>
        </Tooltip>
      </section>}
      <div className="modal-bleed inbox-split-tabs" role="tablist" aria-label="Inbox filter">
        {INBOX_SPLIT_TABS.map((id) => (
          <Tooltip
            key={id}
            label={
              id === "read" && focusedInbox
                ? "List the items to read (replies and reports)"
                : id === "read" && listsReplies
                  ? "List the replies and reports to read"
                  : TAB_TIPS[id]
            }
          >
            <button
              type="button"
              role="tab"
              aria-selected={tab === id}
              className={`inbox-split-tab${tab === id ? " is-on" : ""}`}
              onClick={() => chooseTab(id)}
            >
              {INBOX_SPLIT_TAB_LABELS[id]}
              <span className="inbox-split-count">{counts[id]}</span>
            </button>
          </Tooltip>
        ))}
      </div>
      {receipt && <p className="inbox-split-moved" role="status">{receipt}</p>}
      <div className={`modal-bleed inbox-split${detail && current ? " is-detail" : ""}`}>
        <div ref={list} className="inbox-split-list" role="listbox" aria-label="Inbox items" tabIndex={-1}>
          {groups.length === 0 && <p className="inbox-empty">{emptyText}</p>}
          {groups.map((group, index) => (
            // A heading can come back further down. Counting it, rather than naming the first row, keeps the
            // group and any focus inside it mounted when that row leaves.
            <div key={`${group.heading}:${groups.slice(0, index).filter(({ heading }) => heading === group.heading).length}`} role="group" aria-label={group.heading}>
              <div className="inbox-split-heading">
                <span aria-hidden>{group.heading}</span>
                {group.entries[0]?.group === "read" && entryReport(group.entries[0]) !== null
                  ? reportsHeadAction
                  : <span className="inbox-split-count" aria-hidden>{group.entries.length}</span>}
              </div>
              {group.entries.map((entry) => (
                <SplitRow
                  key={entry.key}
                  entry={entry}
                  selected={entry.key === selected}
                  followOn={followOn.has(entry.key)}
                  subject={renderSubject(entry)}
                  onSelect={source => select(entry.key, source)}
                />
              ))}
            </div>
          ))}
        </div>
        <section ref={pane} className="inbox-split-pane" aria-label="Selected item" tabIndex={-1}
          onClickCapture={(event) => {
            const target = event.target instanceof Element ? event.target : null;
            const button = selected !== null && event.currentTarget.contains(target) ? dialogSubmitButton(target) : null;
            if (selected !== null && button) {
              // A "keep-open" press is not the entry's submit (it never closes the inbox) and clears the
              // marker an earlier submit left, so it cannot close the inbox through it; a pending receipt stays.
              // Every press retires the last "Moved on" line: a pending or refused one must not claim a move.
              if (keepsInboxOpen(button)) setSubmission((current) => (current?.receipt ? current : null));
              else setSubmission({ key: selected });
              setMovedOn(false);
            }
          }}>
          <div className="inbox-split-toolbar">
            <Tooltip label="Back to the list of everything in the inbox">
              <button type="button" className="btn btn-ghost inbox-split-back" onClick={() => { deliberate.current = undefined; voiceFill?.client.close(); setDetail(false); }}>
                ‹ Inbox
              </button>
            </Tooltip>
            {current && (
              <span className="inbox-split-kind">
                {current.type === "item" && current.item.kind === "voice_replies" && current.item.replies.length > 1
                  ? `${current.item.replies.length} unread replies`
                  : (
                      <>
                        {inboxEntryLabel(current)}
                        {current.type === "item" && current.position && ` ${current.position}`}
                      </>
                    )}
              </span>
            )}
            <span className="inbox-spacer" />
            <Tooltip label="Open the item above this one (K or Up)">
              <button type="button" className="btn btn-ghost" disabled={at <= 0} onClick={() => step(-1)}>
                ‹ Previous
              </button>
            </Tooltip>
            <Tooltip label="Open the item below this one (J or Down)">
              <button type="button" className="btn btn-ghost" disabled={at < 0 || at >= keys.length - 1} onClick={() => step(1)}>
                Next ›
              </button>
            </Tooltip>
          </div>
          {movedOn && current && !submission?.receipt && (
            <p className="inbox-split-moved" role="status">Done. Moved on to the next item.</p>
          )}
          {current ? (
            <div key={current.key} className="inbox-split-body"
              onPointerDownCapture={() => { deliberate.current = { key: current.key, source: "pointer" }; }}
              onKeyDownCapture={event => { if (event.key !== "Tab") deliberate.current = { key: current.key, source: "keyboard" }; }}>
              <InboxFormContext.Provider value={client && pinned && valid ? { client, close: () => onEmptied?.() } : null}>
                {renderEntry(current, () => beginSubmission(current.key))}
              </InboxFormContext.Provider>
            </div>
          ) : (
            <p className="inbox-empty">{missedDialog ? "This request is no longer in the inbox." : emptyText}</p>
          )}
          {upNext.length > 0 && (
            <div className="inbox-split-upnext">
              <h5>Up next</h5>
              {upNext.map((entry) => (
                <Tooltip key={entry.key} label="Open this item in the pane">
                  <button type="button" className="inbox-split-upnext-row" onClick={() => select(entry.key)}>
                    <span className="inbox-split-kind">{inboxEntryLabel(entry)}</span>
                    <span className="inbox-split-upnext-title">{plainLinkText(entry.title)}</span>
                  </button>
                </Tooltip>
              ))}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}

const TAB_TIPS: Record<InboxSplitTab, string> = {
  all: "List everything in the inbox",
  answer: "List what is waiting on an answer, including rows settled on another page",
  read: "List the reports to read",
  snoozed: "List what you chose Remind me later on",
};

/**
 * Whether the focused element sits in a keyboard focusable region that scrolls vertically (a code
 * block with `tabindex`), which keeps the arrows to scroll it. The `stops` (the pane, the list, the
 * split view's root and its dialog) are the inbox's own and never count: the pane scrolls, but the
 * arrows step the list from it, and PageUp, PageDown and Space scroll it.
 */
function inFocusableScroller(target: unknown, stops: (Element | null)[]): boolean {
  let el: Element | null = target instanceof Element ? target : null;
  for (; el && !stops.includes(el); el = el.parentElement) {
    if (!el.hasAttribute("tabindex") || el.scrollHeight <= el.clientHeight) continue;
    const overflow = getComputedStyle(el).overflowY;
    if (overflow === "auto" || overflow === "scroll") return true;
  }
  return false;
}

function SplitRow({
  entry,
  selected,
  followOn,
  subject,
  onSelect,
}: {
  entry: InboxSplitEntry;
  selected: boolean;
  /** The row above it in its group is about the same session: its session name is drawn muted. */
  followOn: boolean;
  subject: ReactNode;
  onSelect: (source: "pointer" | "keyboard") => void;
}): React.JSX.Element {
  const unread = entry.type === "pinned" ? entry.report.readAt === null : entry.type === "item" && entry.unread;
  const quiet = entry.group === "elsewhere" || entry.group === "snoozed";
  return (
    <Tooltip label={entry.group === "elsewhere" ? "Show this in the pane, with the button that opens where it is settled" : "Show this in the pane"}>
    <div
      role="option"
      aria-selected={selected}
      tabIndex={selected ? 0 : -1}
      className={`inbox-split-row${selected ? " is-selected" : ""}${quiet ? " is-quiet" : ""}${unread ? " is-unread" : ""}${followOn ? " is-follow-on" : ""}`}
      data-entry-key={entry.key}
      onClick={() => onSelect("pointer")}
      onKeyDown={(event) => {
        // Cmd+Enter (or Ctrl+Enter) is the selected entry's dialog default, which the overlay
        // performs: a row that claimed it as a plain Enter would swallow the shortcut.
        if (event.metaKey || event.ctrlKey || event.altKey) return;
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          onSelect("keyboard");
        }
      }}
    >
      {/* Line one names who it is about (the call sign chip, then the session name); line two is
          the item itself and its kind. */}
      <span className="inbox-split-row-subject">
        {unread && <span className="inbox-split-unread" role="img" aria-label="Unread" />}
        {subject}
      </span>
      <span className="inbox-split-row-age">{relativeTime(entry.at)}</span>
      {/* Only the item is cut short: its kind, position and ↗ always stay whole after it. */}
      <span className="inbox-split-row-title">
        <span className="inbox-split-row-item">{plainLinkText(entry.title)}</span>
        <span className="inbox-split-row-kind dim">
          {entry.type === "item" && entry.item.kind === "voice_replies" && entry.item.replies.length > 1
            ? ` · ${entry.item.replies.length} unread replies`
            : (
                // A workflow row's heading already names its kind, and its cause needs the width.
                !(entry.type === "item" && entry.item.kind === "workflow_run") && <>
                  {" · "}{inboxEntryLabel(entry)}
                  {entry.type === "item" && entry.position && ` · ${entry.position}`}
                </>
              )}
          {entry.group === "elsewhere" && " ↗"}
        </span>
      </span>
      {entry.preview && <span className="inbox-split-row-preview dim">{entry.preview}</span>}
    </div>
    </Tooltip>
  );
}
