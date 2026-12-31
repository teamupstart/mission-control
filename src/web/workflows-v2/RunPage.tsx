import type { Session } from "@shared/types.ts";
import { V2_RUN_SECTIONS } from "./sections.ts";
import { useWorkflowV2Run } from "./useWorkflowV2Run.ts";

/** A V2 run in Runs: what is going on, what you can do, and what the judges said. */
export function WorkflowV2RunPage({ runId, updatedAt, sessions, onOpenSession, onSelectRun }: {
  runId: string;
  /** The live summary's stamp. A change means there is something new to read. */
  updatedAt: number;
  sessions: readonly Session[];
  onOpenSession: (id: string) => void;
  onSelectRun: (id: string) => void;
}): React.JSX.Element {
  const { details, error, busy, act } = useWorkflowV2Run(runId, updatedAt, onSelectRun);
  const session = sessions.find((item) => item.id === details?.binding.sessionId) ?? null;
  return (
    <>
      {error && <p className="wf-run-error" role="alert">{error}</p>}
      {!details && !error && <p>Loading run…</p>}
      {details && (
        <article className="wf-run-detail" aria-label={`${details.summary.workflowName} run`}>
          {V2_RUN_SECTIONS.map(({ id, Section }) => (
            <Section key={id} details={details} session={session} busy={busy} act={act} onOpenSession={onOpenSession} />
          ))}
        </article>
      )}
    </>
  );
}
