import type { Session } from "@shared/types.ts";
import { V2_RUN_SECTIONS } from "./sections.ts";
import { useWorkflowV2Run } from "./useWorkflowV2Run.ts";

interface RunPageProps {
  runId: string;
  /** The live summary's stamp. A change means there is something new to read. */
  updatedAt: number;
  sessions: readonly Session[];
  onOpenSession: (id: string) => void;
  onSelectRun: (id: string) => void;
}

/**
 * A V2 run in Runs: what is going on, what you can do, and what the judges said. Each run gets a
 * page of its own, so an error, a refusal or a request id never carries over to another run.
 */
export function WorkflowV2RunPage(props: RunPageProps): React.JSX.Element {
  return <RunPage key={props.runId} {...props} />;
}

function RunPage({ runId, updatedAt, sessions, onOpenSession, onSelectRun }: RunPageProps): React.JSX.Element {
  const { details, error, refused, clearRefused, busy, act } = useWorkflowV2Run(runId, updatedAt, onSelectRun);
  const session = sessions.find((item) => item.id === details?.binding.sessionId) ?? null;
  const problem = refused ?? error;
  return (
    <>
      {problem && <p className="wf-run-error" role="alert">{problem}</p>}
      {!details && !error && <p>Loading run…</p>}
      {details && (
        <article className="wf-run-detail wf-v2-run" aria-label={`${details.summary.workflowName} run`}>
          {V2_RUN_SECTIONS.map(({ id, Section }) => (
            <Section
              key={id} details={details} session={session} busy={busy} refused={refused}
              clearRefused={clearRefused} act={act} onOpenSession={onOpenSession}
            />
          ))}
        </article>
      )}
    </>
  );
}
