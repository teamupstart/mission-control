import { useState } from "react";
import type { V2MemberView } from "@shared/workflow-v2/details.ts";
import { v2RunIsOpen } from "@shared/workflow-v2/lists.ts";
import { V2_SUBMIT_LIMITS } from "@shared/workflow-v2/requests.ts";
import { Tooltip } from "../components/Tooltip.tsx";
import { PersonaDirectiveEditor } from "../workflows/PersonaDirectiveEditor.tsx";
import { ReviewerRow, StageCard } from "../workflows/pipeline-bits.tsx";
import { memberSaid, memberStatus, stageStatus } from "./ladder.ts";
import type { V2SectionProps } from "./section.ts";

const KIND = { judge: "persona", command: "check", step: "session_action" } as const;

/** How often a judge may send the work back, and what happens then. */
function limitWords(member: V2MemberView): string | null {
  if (member.limit === null) return null;
  return `Sends it back ${member.limit} ${member.limit === 1 ? "time" : "times"} at most, then ${member.atLimit === "skip" ? "it is skipped" : "you are asked"}`;
}

/** The workflow's stages in order, with what each judge and Command said in the newest round. */
export function StagesSection({ details, busy, refused, clearRefused, act }: V2SectionProps): React.JSX.Element | null {
  const [guiding, setGuiding] = useState<string | null>(null);
  if (details.stages.length === 0) return null;
  const open = v2RunIsOpen(details.state);
  const can = (action: "members" | "feedback"): boolean => details.actions.includes(action);
  const guided = can("feedback") ? details.stages.flat().find((member) => member.nodeId === guiding) : undefined;

  const actionsOf = (member: V2MemberView): React.JSX.Element | null => {
    if (member.kind !== "judge" || !(can("members") || can("feedback"))) return null;
    return (
      <>
        {can("feedback") && (
          <Tooltip label={`Tell ${member.name} what matters most in every later round of this run`}>
            <button type="button" className="btn" aria-label={`Critical feedback for ${member.name}`} disabled={busy !== null} onClick={() => { clearRefused(); setGuiding(member.nodeId); }}>
              Critical feedback
            </button>
          </Tooltip>
        )}
        {can("members") && (
          <Tooltip label={member.off ? `Have ${member.name} review this run again` : `Go on without ${member.name} for the rest of this run`}>
            <button
              type="button" className="btn" aria-label={`Switch ${member.name} ${member.off ? "on" : "off"}`} disabled={busy !== null}
              onClick={() => void act("members", { nodeId: member.nodeId, on: member.off })}
            >
              {member.off ? "Switch on" : "Switch off"}
            </button>
          </Tooltip>
        )}
      </>
    );
  };

  return (
    <section className="wf-run-section" aria-label="Stages">
      <h4>Round {details.summary.round}, stage by stage</h4>
      <div className="wf-pipeline-strip wf-v2-stages">
        {details.stages.map((members, index) => (
          <StageCard key={index} name={`Stage ${index + 1}`} status={stageStatus(members.map((member) => memberStatus(member, open)))}>
            <ul className="wf-pipeline-members">
              {members.map((member) => {
                const said = memberSaid(member);
                const limit = limitWords(member);
                return (
                  <ReviewerRow
                    key={member.nodeId}
                    name={member.name}
                    kind={KIND[member.kind]}
                    meta={[member.result?.runner, member.result?.model].filter(Boolean).join(" · ") || null}
                    status={memberStatus(member, open)}
                    disabled={member.off}
                    hasDirective={member.feedback !== null}
                    notice={(
                      <>
                        {said && <span className="wf-v2-said">{said}</span>}
                        {limit && <span className="wf-v2-said">{limit}.</span>}
                        {member.feedback && <span className="wf-v2-said"><strong>Your critical feedback:</strong> {member.feedback}</span>}
                      </>
                    )}
                    actions={actionsOf(member)}
                  />
                );
              })}
            </ul>
          </StageCard>
        ))}
      </div>
      {guided && (
        <PersonaDirectiveEditor
          key={guided.nodeId}
          workflowName={details.summary.workflowName}
          runId={details.summary.id}
          round={details.summary.round}
          personaName={guided.name}
          directive={guided.feedback === null ? null : { feedback: guided.feedback }}
          maxChars={V2_SUBMIT_LIMITS.noteChars}
          pendingFor={() => busy === "feedback"}
          error={refused}
          onSave={(feedback) => void act("feedback", { nodeId: guided.nodeId, feedback })}
          onRemove={() => void act("feedback", { nodeId: guided.nodeId, feedback: "" })}
          onClose={() => setGuiding(null)}
        />
      )}
    </section>
  );
}
