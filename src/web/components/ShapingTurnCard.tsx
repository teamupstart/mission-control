import { useEffect, useMemo, useState } from "react";
import { formatBytes } from "@shared/format-bytes.ts";
import {
  announcedSkills,
  shapingCountsLabel,
  shapingDegradedReason,
  splitShapedTurn,
  type ShapedTurnSplit,
  type TaskShaping,
} from "@shared/shaping.ts";
import type { Session, TranscriptMessage } from "@shared/types.ts";
import { fetchTaskShaping, type TaskShapingView } from "../lib/api.ts";
import { useFeatureFlag } from "../useFeatureFlag.ts";
import { deliveredState, OverlapNote, sessionShaping, ShapingViewer } from "./ShapingChip.tsx";
import { Tooltip } from "./Tooltip.tsx";

/**
 * The task context section in the conversation, as one collapsed line on the turn that carried
 * it. Display only: the line is worded from the session's record, the same counts the header chip
 * reads, and the body is the stored section exactly as delivered, never split into entries and
 * never parsed as markdown, because a shaper's body is untrusted and may contain any heading.
 */

type Delivered = Exclude<ReturnType<typeof deliveredState>, { kind: "loading" }>;

/** This session's current record and what the shaping route says was delivered with it. */
export interface DeliveredShaping {
  taskId: string;
  record: TaskShaping;
  delivered: ReturnType<typeof deliveredState>;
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
  return useMemo(() => (record && taskId ? { taskId, record, delivered: deliveredState(view, record) } : null), [record, taskId, view]);
}

/** Where the card goes: one visible turn, and for a handover the turn's text around the section. */
export interface ShapedTurn extends DeliveredShaping {
  id: string;
  /** Null on a dispatched launch turn, whose drawn text is the operator's request alone. */
  split: ShapedTurnSplit | null;
  delivered: Delivered;
}

/**
 * The turn that carried the section, or null while the text loads or when no turn can be named.
 * A handover records no launch marker, so its turn is the latest literal user turn that carries
 * the stored text exactly (`splitShapedTurn`). Otherwise it is the dispatched launch turn. A launch
 * that added nothing gets a card only when it was degraded, to say so.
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
  // left every entry out, so that comparison is never hidden just because no text was delivered.
  if (delivered.kind === "none" && shaping.record.state !== "degraded" && !shaping.record.overlap) return null;
  // With no text to match, the turn is the launch this delivery produced: one typed after shaping
  // began. A session's earlier launch is not it, and the card is not drawn on that instead.
  const launch = messages.find((message) => message.presentation?.kind === "launch"
    && (delivered.kind !== "none" || message.ts === 0 || message.ts >= shaping.record.at));
  return launch ? { ...shaping, delivered, id: launch.id, split: null } : null;
}

/** The collapsed line: what was added and how much, or that it was degraded and why. */
export function shapingTurnLine(record: TaskShaping): string {
  if (record.state === "degraded") return `Task context degraded · ${shapingDegradedReason(record)}`;
  return ["Task context added by Mission Control", shapingCountsLabel(record), formatBytes(record.bytes), ...(record.truncated ? ["truncated"] : [])]
    .join(" · ");
}

export function ShapingTurnCard({ shaped }: { shaped: ShapedTurn }): React.JSX.Element {
  const { record, delivered, taskId } = shaped;
  const [viewing, setViewing] = useState(false);
  const degraded = record.state === "degraded" ? " is-degraded" : "";
  // `shapedTurnFor` places a launch that delivered nothing only when it was degraded, such as the Pi
  // fallback, or when it compared several repositories. There is no text to open, so a comparison is
  // shown as it is, beside the line that says nothing was added.
  if (delivered.kind === "none") {
    if (!record.overlap) {
      return <p className="task-context-turn is-degraded" role="note">Task context degraded · nothing was added to this turn</p>;
    }
    return (
      <>
        <div className={`task-context-turn${degraded}`} role="group" aria-label="Task context">
          <p className="task-context-turn-line">{record.state === "degraded" ? "Task context degraded" : "Task context"} · nothing was added to this turn</p>
          <div className="task-context-turn-body">
            <OverlapNote record={record} />
            <Tooltip label="See each shaper's answer and the full record of the context this session received">
              <button type="button" className="task-context-turn-open" onClick={() => setViewing(true)}>
                Open details
              </button>
            </Tooltip>
          </div>
        </div>
        {viewing && <ShapingViewer taskId={taskId} record={record} onClose={() => setViewing(false)} />}
      </>
    );
  }
  const skills = announcedSkills(record).map((skill) => skill.name);
  return (
    <>
      <details className={`task-context-turn${degraded}`} aria-label="Task context">
        <Tooltip label="Show the task context Mission Control added to this turn, exactly as the agent received it">
          <summary>{shapingTurnLine(record)}</summary>
        </Tooltip>
        <div className="task-context-turn-body">
          {skills.length > 0 && <p className="task-context-turn-skills">Skills: {skills.join(", ")}</p>}
          {record.truncated && (
            <p className="task-context-note" role="note">
              Cut to fit: some context did not fit and was cut or left out{record.limit ? ` (${record.limit.reason})` : ""}.
            </p>
          )}
          <OverlapNote record={record} />
          {delivered.kind === "text" ? (
            <div className="task-context-delivered-text" role="region" aria-label="Task context as delivered" tabIndex={0}>
              {delivered.text}
            </div>
          ) : (
            <p className="task-context-empty" role="note">The delivered text could not be loaded for this launch.</p>
          )}
          <Tooltip label="See each shaper's answer and the full record of the context this session received">
            <button type="button" className="task-context-turn-open" onClick={() => setViewing(true)}>
              Open details
            </button>
          </Tooltip>
        </div>
      </details>
      {viewing && <ShapingViewer taskId={taskId} record={record} onClose={() => setViewing(false)} />}
    </>
  );
}
