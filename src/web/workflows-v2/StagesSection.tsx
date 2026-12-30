import type { V2MemberView } from "@shared/workflow-v2/details.ts";
import { v2RunIsOpen } from "@shared/workflow-v2/lists.ts";
import { ReviewerRow, StageCard, type PipelineStatus } from "../workflows/pipeline-bits.tsx";
import type { V2SectionProps } from "./section.ts";

/** What a member's row says in the newest round. */
export function memberStatus(member: V2MemberView, open: boolean): PipelineStatus {
  const { result } = member;
  const command = member.kind === "command";
  if (member.off) return { tone: "stopped", label: "Switched off" };
  if (!result) return open ? { tone: "waiting", label: "Not yet" } : { tone: "stopped", label: "Didn't run" };
  switch (result.state) {
    case "running": return { tone: "running", label: command ? "Running" : member.kind === "step" ? "In progress" : "Reviewing" };
    case "retry": return { tone: "waiting", label: "Trying again" };
    case "asking": return { tone: "waiting", label: "Asking you" };
    case "done": break;
  }
  if (result.outcome === "failed") return { tone: "failed", label: command ? "Failed" : "Changes asked" };
  if (result.outcome === "skipped") return { tone: "stopped", label: "Skipped" };
  return { tone: "passed", label: result.reusedRound ? `Passed in round ${result.reusedRound}` : member.kind === "step" ? "Done" : "Passed" };
}

const KIND = { judge: "persona", command: "check", step: "session_action" } as const;

/** The workflow's stages in order, with what each judge and Command said in the newest round. */
export function StagesSection({ details }: V2SectionProps): React.JSX.Element | null {
  if (details.stages.length === 0) return null;
  const open = v2RunIsOpen(details.state);
  return (
    <section className="wf-run-section" aria-label="Stages">
      <h4>Round {details.summary.round}, stage by stage</h4>
      <div className="wf-pipeline-strip wf-v2-stages">
        {details.stages.map((members, index) => (
          <StageCard key={index} name={`Stage ${index + 1}`}>
            <ul className="wf-pipeline-members">
              {members.map((member) => {
                const said = member.result?.error ?? member.result?.note ?? member.result?.summary;
                return (
                  <ReviewerRow
                    key={member.nodeId}
                    name={member.name}
                    kind={KIND[member.kind]}
                    meta={[member.result?.runner, member.result?.model].filter(Boolean).join(" · ") || null}
                    status={memberStatus(member, open)}
                    notice={said ? <span className="wf-v2-said">{said}</span> : null}
                  />
                );
              })}
            </ul>
          </StageCard>
        ))}
      </div>
    </section>
  );
}
