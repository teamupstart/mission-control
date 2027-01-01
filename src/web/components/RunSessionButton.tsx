import { useEffect, useState } from "react";
import { api } from "../lib/api.ts";
import type { RunSession } from "../lib/run-session.ts";
import { Tooltip } from "./Tooltip.tsx";

/** Resume from a card. Busy and refusals are keyed by task id, so they outlive a card that is redrawn. */
export interface RunSessionResume {
  resume: (taskId: string) => void;
  resuming: ReadonlySet<string>;
  refused: ReadonlyMap<string, string>;
}

/**
 * The inbox's Resume session. It opens the session once the daemon lists it: a terminal resume
 * starts a new one, and the dashboard drops a selection it does not hold yet.
 */
export function useRunSessionResume(
  liveSessionIds: ReadonlySet<string> | undefined,
  onOpenSession: (sessionId: string) => void,
): RunSessionResume {
  const [resuming, setResuming] = useState<ReadonlySet<string>>(new Set());
  const [refused, setRefused] = useState<ReadonlyMap<string, string>>(new Map());
  const [opening, setOpening] = useState<string | null>(null);
  useEffect(() => {
    if (!opening || !liveSessionIds?.has(opening)) return;
    setOpening(null);
    onOpenSession(opening);
  }, [opening, liveSessionIds, onOpenSession]);
  const resume = (taskId: string) => {
    setResuming((current) => new Set(current).add(taskId));
    setRefused((current) => new Map([...current].filter(([id]) => id !== taskId)));
    void api.resumeHibernatedTask(taskId).then((result) => {
      setResuming((current) => new Set([...current].filter((id) => id !== taskId)));
      if (result.ok) setOpening(result.task?.sessionId ?? null);
      else setRefused((current) => new Map(current).set(taskId, result.error ?? "Mission Control could not resume this task"));
    });
  };
  return { resume, resuming, refused };
}

/** Why Resume was refused, under the header of the card that asked for it. */
export function RunSessionRefusal({ target, resume }: { target: RunSession | null; resume?: RunSessionResume }): React.JSX.Element | null {
  const refused = target?.state === "hibernated" ? resume?.refused.get(target.taskId) : undefined;
  return refused ? <p className="inbox-line inbox-error" role="alert">{refused}</p> : null;
}

/** The session button every workflow card in the inbox carries, at the top right of its header. */
export function RunSessionButton({
  target,
  onOpenSession,
  resume,
}: {
  target: RunSession;
  onOpenSession: (sessionId: string) => void;
  /** Needed only for a card that can be listed while its session is hibernated. */
  resume?: RunSessionResume;
}): React.JSX.Element {
  if (target.state === "live") {
    return (
      <Tooltip label="Open this session's conversation">
        <button type="button" className="btn btn-ghost" onClick={() => onOpenSession(target.sessionId)}>
          Open session
        </button>
      </Tooltip>
    );
  }
  if (target.state === "hibernated") {
    const busy = resume?.resuming.has(target.taskId) ?? false;
    return (
      <>
        <span className="run-session-note">Hibernated</span>
        <Tooltip label="Start its agent again, then open this conversation">
          <button type="button" className="btn btn-ghost" disabled={!resume || busy} onClick={() => resume?.resume(target.taskId)}>
            {busy ? "Resuming…" : "Resume session"}
          </button>
        </Tooltip>
      </>
    );
  }
  return (
    <>
      <span className="run-session-note">Session ended</span>
      <Tooltip label="This session has ended, so there is nothing to open">
        <button type="button" className="btn btn-ghost" disabled>Open session</button>
      </Tooltip>
    </>
  );
}
