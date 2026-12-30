import { useState } from "react";
import type { V2CommandPart, V2MemberView, V2ResultView, WorkflowV2RunDetails } from "@shared/workflow-v2/details.ts";
import { v2RunIsOpen } from "@shared/workflow-v2/lists.ts";
import { Tooltip } from "../components/Tooltip.tsx";
import { duration } from "../lib/format.ts";
import type { V2SectionProps } from "./section.ts";
import { memberStatus } from "./StagesSection.tsx";

/**
 * The last time this Command said something. A skip says nothing, so what came before it still
 * counts. The daemon lists the newest round first.
 */
function lastAnswer(details: WorkflowV2RunDetails, nodeId: string): { round: number; result: V2ResultView } | null {
  for (const { round, results } of details.rounds) {
    const result = results.find((item) => item.nodeId === nodeId && item.outcome !== null && item.outcome !== "skipped");
    if (result) return { round, result };
  }
  return null;
}

/** Every Command of the workflow: what it ran, how that ended, how long it took and what it printed. */
export function CommandsSection({ details }: V2SectionProps): React.JSX.Element | null {
  const commands = details.stages.flat().filter((member) => member.kind === "command" && !member.off);
  if (commands.length === 0) return null;
  return (
    <section className="wf-run-section" aria-label="Commands">
      <h4>Commands</h4>
      <ul className="wf-run-cards wf-v2-list">
        {commands.map((member) => <Command key={member.nodeId} details={details} member={member} />)}
      </ul>
    </section>
  );
}

function Command({ details, member }: { details: WorkflowV2RunDetails; member: V2MemberView }): React.JSX.Element {
  const answer = lastAnswer(details, member.nodeId);
  const now = member.result;
  const earlier = answer !== null && answer.result.id !== now?.id;
  const shown = answer?.result ?? now;
  const status = memberStatus(member, v2RunIsOpen(details.state));
  const failed = shown?.outcome === "failed";
  return (
    <li className={`wf-run-card${failed ? " wf-run-verdict is-fail" : ""}`} aria-label={member.name}>
      <div className="wf-run-card-head">
        <strong>{member.name}</strong>
        <span>{status.label}</span>
      </div>
      {now?.error && now.state === "retry" && <p className="wf-v2-text">{now.error}</p>}
      {now?.note && <p className="wf-v2-text">{now.note}</p>}
      {earlier && <p className="wf-v2-text">This is what it said in round {answer.round}:</p>}
      {shown?.parts.map((part) => <Part key={part.repoSlot} part={part} several={shown.parts.length > 1} />)}
      {shown?.outputKey && <Output key={shown.outputKey} runId={details.summary.id} outputKey={shown.outputKey} name={member.name} />}
    </li>
  );
}

function Part({ part, several }: { part: V2CommandPart; several: boolean }): React.JSX.Element | null {
  const facts = [
    several ? part.repoName : null,
    part.exitCode === null ? null : `Exit code ${part.exitCode}`,
    part.ms === null ? null : part.ms < 1_000 ? "Under a second" : duration(part.ms),
    several && part.outcome === "skipped" ? "Skipped" : null,
  ].filter(Boolean);
  if (!part.command && facts.length === 0) return null;
  return (
    <div className="wf-v2-command">
      {part.command && <code>{part.command}</code>}
      {facts.length > 0 && <small>{facts.join(" · ")}</small>}
    </div>
  );
}

/** What it printed, read when somebody asks for it. */
function Output({ runId, outputKey, name }: { runId: string; outputKey: string; name: string }): React.JSX.Element {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const read = async (): Promise<void> => {
    setError(null);
    try {
      const response = await fetch(`/api/workflows-v2/runs/${encodeURIComponent(runId)}/files/${encodeURIComponent(outputKey)}`);
      if (!response.ok) throw new Error(response.status === 404 ? "It isn't kept any more." : `The request failed (${response.status}).`);
      setText(await response.text());
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    }
  };
  const toggle = (): void => {
    if (!open && text === null) void read();
    setOpen(!open);
  };

  return (
    <>
      <Tooltip label={open ? "Hide what it printed" : "Show what it printed"}>
        <button type="button" className="wf-run-disclose-go" aria-expanded={open} aria-label={`${open ? "Hide" : "Show"} output of ${name}`} onClick={toggle}>
          {open ? "Hide output" : "Show output"}
        </button>
      </Tooltip>
      {open && error && <p className="wf-run-error" role="alert">The output couldn't be read. {error}</p>}
      {open && !error && (text === null ? <p>Loading output…</p>
        : <pre className="wf-v2-output" role="region" aria-label={`Output of ${name}`} tabIndex={0}>{text}</pre>)}
    </>
  );
}
