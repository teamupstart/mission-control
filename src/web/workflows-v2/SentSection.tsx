import type { V2MessageKind, V2MessageState } from "@shared/workflow-v2/lists.ts";
import { Tooltip } from "../components/Tooltip.tsx";
import { relativeTime } from "../lib/format.ts";
import type { V2SectionProps } from "./section.ts";

const KINDS: Record<V2MessageKind, string> = {
  findings: "Findings",
  reminder: "Reminder",
  continue: "Continue",
  instructions: "Instructions",
  step: "Step",
  step_reminder: "Step reminder",
};
const STATES: Record<V2MessageState, string> = {
  waiting: "Waits for the session",
  sending: "Being sent",
  sent: "Sent",
  unsure: "May not have arrived",
  preview: "For you to copy",
};

/** Everything typed into the session for this run, newest first. */
export function SentSection({ details }: V2SectionProps): React.JSX.Element | null {
  if (details.messages.length === 0) return null;
  return (
    <section className="wf-run-section" aria-label="Messages to the session">
      <h4>Messages to the session</h4>
      <ul className="wf-run-cards wf-v2-list">
        {details.messages.toReversed().map((message) => (
          <li key={message.id} className="wf-run-card">
            <details>
              <Tooltip label="Show or hide the whole message">
                <summary>
                  <strong>{KINDS[message.kind]}</strong>
                  {message.round !== null && ` of round ${message.round}`}. {STATES[message.state]} {relativeTime(message.sentAt ?? message.createdAt)}
                </summary>
              </Tooltip>
              <pre>{message.text}</pre>
            </details>
          </li>
        ))}
      </ul>
    </section>
  );
}
