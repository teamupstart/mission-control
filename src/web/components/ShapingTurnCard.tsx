import { useEffect, useMemo, useRef, useState } from "react";
import {
  announcedSkills,
  shapingOverlapLeftOutCount,
  shapingTeaser,
  splitShapedTurn,
  type ShapedTurnSplit,
  type TaskShaping,
} from "@shared/shaping.ts";
import type { Session, TranscriptMessage } from "@shared/types.ts";
import { fetchTaskShaping, type TaskShapingView } from "../lib/api.ts";
import { useFeatureFlag } from "../useFeatureFlag.ts";
import {
  deliveredState, GuidanceNote, isMultiRepository, OverlapNote, reviewIsOpen, sessionShaping, shapingLaunchKey, ShapingViewer, type ShapingFileOpener,
} from "./ShapingChip.tsx";
import { Tooltip } from "./Tooltip.tsx";

/**
 * The task context section in the conversation, as one collapsed line on the turn that carried
 * it. Display only: the line is worded from the session's record alone (`shapingTeaser`: who
 * answered and what came back), and the body is the stored section exactly as delivered, never
 * split into entries and never parsed as markdown, because a shaper's body is untrusted and may
 * contain any heading. A small "details" button ends the line and opens the review dialog.
 */

type Delivered = Exclude<ReturnType<typeof deliveredState>, { kind: "loading" }>;

/** This session's current record and what the shaping route says was delivered with it. */
export interface DeliveredShaping {
  taskId: string;
  record: TaskShaping;
  delivered: ReturnType<typeof deliveredState>;
  /** The task spans several repositories, so the review's Open shows the primary one's copy. */
  multiRepository?: boolean;
}

/**
 * The record `sessionShaping` shows for this session, with its delivered text fetched once per
 * launch record. Null with the `task-shaping` flag off or without a record, so the card leaves
 * with the chip, live, when either goes.
 */
export function useDeliveredShaping(session: Pick<Session, "id" | "task">): DeliveredShaping | null {
  const enabled = useFeatureFlag("task-shaping");
  const record = enabled ? sessionShaping(session) : null;
  const taskId = session.task?.id ?? null;
  const key = record && taskId ? `${taskId} ${record.sessionId} ${record.at}` : null;
  const multiRepository = isMultiRepository(session);
  const [fetched, setFetched] = useState<{ key: string; view: TaskShapingView | null } | null>(null);
  useEffect(() => {
    if (!key || !taskId) return;
    const abort = new AbortController();
    void fetchTaskShaping(taskId, abort.signal).then((view) => {
      if (!abort.signal.aborted) setFetched({ key, view });
    });
    return () => abort.abort();
  }, [key, taskId]);
  const view = fetched?.key === key ? fetched.view : "loading";
  // Memoised, so the panel's placement reruns only when the record or its fetched text changes.
  return useMemo(
    () => (record && taskId ? { taskId, record, delivered: deliveredState(view, record), multiRepository } : null),
    [record, taskId, view, multiRepository],
  );
}

/** Where the card goes: one visible turn, and for a handover the turn's text around the section. */
export interface ShapedTurn extends DeliveredShaping {
  id: string;
  /** Null on a dispatched launch turn, whose drawn text is the operator's request alone. */
  split: ShapedTurnSplit | null;
  delivered: Delivered;
  /**
   * Bumped by `TranscriptHandle.revealTaskContext`: a value that differs from the one the card
   * mounted with opens the disclosure, so the header mark can show the card it points at.
   */
  reveal?: number;
}

/**
 * The turn that carried the section, or null while the text loads or when no turn can be named.
 * A handover records no launch marker, so its turn is the latest literal user turn that carries
 * the stored text exactly (`splitShapedTurn`). Otherwise it is the dispatched launch turn. A launch
 * that added nothing gets a card only when it was degraded, or compared several repositories, to say so.
 */
export function shapedTurnFor(messages: readonly TranscriptMessage[], shaping: DeliveredShaping | null): ShapedTurn | null {
  if (!shaping || shaping.delivered.kind === "loading") return null;
  const delivered = shaping.delivered;
  if (delivered.kind === "text") {
    for (let i = messages.length - 1; i >= 0; i--) {
      const message = messages[i]!;
      if (message.role !== "user" || message.presentation) continue;
      const split = splitShapedTurn(message.text, delivered.text);
      if (split) return { ...shaping, delivered, id: message.id, split };
    }
  }
  // A launch that added nothing still has something to say when it compared several repositories and
  // left an entry or a skill out, so that comparison is never hidden just because no text was
  // delivered. One that left nothing out says nothing more than a launch that added nothing does.
  // Nor is a guidance warning: a launch goes ahead with its warnings even when nothing fit.
  const guidanceWarned = (shaping.record.guidance ?? []).some((delivery) => delivery.warnings.length > 0);
  if (delivered.kind === "none" && shaping.record.state !== "degraded" && shapingOverlapLeftOutCount(shaping.record.overlap) === 0 && !guidanceWarned) return null;
  // With no text to match, the turn is the launch this delivery produced: one typed after shaping
  // began. A session's earlier launch is not it, and the card is not drawn on that instead.
  const launch = messages.find((message) => message.presentation?.kind === "launch"
    && (delivered.kind !== "none" || message.ts === 0 || message.ts >= shaping.record.at));
  return launch ? { ...shaping, delivered, id: launch.id, split: null } : null;
}

/** The collapsed line: who answered and what came back, or that it was degraded and why. */
export function shapingTurnLine(record: TaskShaping): string {
  return `${record.state === "degraded" ? "Task context degraded" : "Task context"} · ${shapingTeaser(record).text}`;
}

/**
 * What to do with a reveal that waited for the card's text to load, given the launch it was
 * asked for (`pendingKey`, a `shapingRevealKey`) and the launch the conversation shows now
 * (`currentKey`, null when none). A reveal belongs to the launch whose mark was clicked: if the
 * session has since taken another launch, or the record went away, the click is dropped rather
 * than opening a card the reader never asked about.
 */
export function pendingRevealAction(pendingKey: string, currentKey: string | null, loading: boolean): "wait" | "discard" | "run" {
  if (currentKey !== pendingKey) return "discard";
  return loading ? "wait" : "run";
}

const DETAILS_TIP = "See each shaper's answer and the full record of the context this session received";

/**
 * The card, with the state it needs: which launch its review was opened for, and the disclosure
 * a reveal opens. Everything it draws is `ShapingTurnCardView`, a pure function of those.
 */
export function ShapingTurnCard({
  shaped,
  onOpenFilePath,
}: {
  shaped: ShapedTurn;
  /** Opens an exact path in the session's Files tab, for the review's Open file. */
  onOpenFilePath?: ShapingFileOpener;
}): React.JSX.Element {
  const [openedFor, setOpenedFor] = useState<string | null>(null);
  const disclosure = useRef<HTMLDetailsElement>(null);
  const seen = useRef(shaped.reveal);
  useEffect(() => {
    if (shaped.reveal === seen.current) return;
    seen.current = shaped.reveal;
    if (disclosure.current) disclosure.current.open = true;
  }, [shaped.reveal]);
  return (
    <ShapingTurnCardView
      shaped={shaped}
      openedFor={openedFor}
      disclosure={disclosure}
      onOpenFilePath={onOpenFilePath}
      onOpen={(launchKey) => setOpenedFor(launchKey)}
      onClose={() => setOpenedFor(null)}
    />
  );
}

/**
 * What the card draws for a record, given the launch its review was opened for (`openedFor`). A
 * pure function with no hooks, so a test reads the tree it returns: the review is drawn only for
 * the launch it was opened under, and a redispatch, or a record that moves to another session,
 * closes it rather than showing the old launch's dialog over the new line.
 */
export function ShapingTurnCardView({
  shaped,
  openedFor,
  disclosure,
  onOpenFilePath,
  onOpen,
  onClose,
}: {
  shaped: ShapedTurn;
  openedFor: string | null;
  disclosure?: React.Ref<HTMLDetailsElement>;
  onOpenFilePath?: ShapingFileOpener;
  onOpen: (launchKey: string) => void;
  onClose: () => void;
}): React.JSX.Element {
  const { record, delivered, taskId } = shaped;
  const launchKey = shapingLaunchKey(record);
  const viewing = reviewIsOpen(openedFor, launchKey);
  const detailsButton = (
    <Tooltip label={DETAILS_TIP}>
      <button type="button" className="task-context-turn-details" onClick={() => onOpen(launchKey)}>
        details
      </button>
    </Tooltip>
  );
  const viewer = viewing && (
    <ShapingViewer
      taskId={taskId}
      record={record}
      onClose={onClose}
      onOpenFilePath={onOpenFilePath}
      multiRepository={shaped.multiRepository}
    />
  );
  const degraded = record.state === "degraded" ? " is-degraded" : "";
  const skills = announcedSkills(record).map((skill) => skill.name);
  return (
    <>
      {/* The button is the disclosure's sibling, never inside its summary: a control nested in a
          summary joins the summary's accessible name and takes its click. The wrapper lays them
          on one line, and the body opens beneath the summary. */}
      <div className="task-context-turn-line">
        <details ref={disclosure} className={`task-context-turn${degraded}`} aria-label="Task context"
          // A comparison that left everything out has no text to open, so it is shown rather than folded away.
          open={delivered.kind === "none" && shapingOverlapLeftOutCount(record.overlap) > 0 ? true : undefined}>
          <Tooltip label="Show the task context Mission Control added to this turn, exactly as the agent received it">
            <summary>{delivered.kind === "none" ? `${shapingTurnLine(record)} · nothing was added to this turn` : shapingTurnLine(record)}</summary>
          </Tooltip>
          <div className="task-context-turn-body">
            {skills.length > 0 && <p className="task-context-turn-skills">Skills: {skills.join(", ")}</p>}
            {record.truncated && (
              <p className="task-context-note" role="note">
                Cut to fit: some context did not fit and was cut or left out{record.limit ? ` (${record.limit.reason})` : ""}.
              </p>
            )}
            <OverlapNote record={record} />
            <GuidanceNote record={record} />
            {delivered.kind === "none" ? (
              // `shapedTurnFor` places a launch that delivered nothing only when it was degraded, such
              // as the Pi fallback. It still has a card, so the header's mark has something to open.
              <p className="task-context-empty" role="note">
                Nothing was added to this turn. The details button shows each shaper&apos;s answer.
              </p>
            ) : delivered.kind === "text" ? (
              <div className="task-context-delivered-text" role="region" aria-label="Task context as delivered" tabIndex={0}>
                {delivered.text}
              </div>
            ) : (
              <p className="task-context-empty" role="note">The delivered text could not be loaded for this launch.</p>
            )}
          </div>
        </details>
        {detailsButton}
      </div>
      {viewer}
    </>
  );
}
