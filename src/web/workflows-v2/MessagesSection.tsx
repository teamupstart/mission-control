import type { V2MessageView } from "@shared/workflow-v2/details.ts";
import { Tooltip } from "../components/Tooltip.tsx";
import { useCopyFeedback } from "../lib/clipboard.ts";
import type { V2SectionProps } from "./section.ts";

const WHY: Partial<Record<V2MessageView["state"], string>> = {
  preview: "Nothing is typed into this session. Copy the text to it yourself.",
  unsure: "This text may not have reached the session. It is sent again if the session stays idle, or you can copy it there yourself.",
};

/** The text you have to pass on yourself: preview delivery, or a message that may be lost. */
export function MessagesSection({ details }: V2SectionProps): React.JSX.Element | null {
  const newest = details.messages.at(-1);
  if (!newest || !WHY[newest.state]) return null;
  // After the end only a step you asked for again is still worth passing on. Rounds come newest first.
  const askedAfter = details.state === "finished" && newest.createdAt > (details.rounds[0]?.finishedAt ?? Infinity);
  if (details.state !== "working" && details.state !== "step" && !askedAfter) return null;
  return <PassOn message={newest} />;
}

function PassOn({ message }: { message: V2MessageView }): React.JSX.Element {
  const { copy, copied, error } = useCopyFeedback({ resetOn: message.id });
  return (
    <section className="wf-run-section wf-v2-message" aria-label="Message for the session">
      <div className="wf-run-section-head">
        <h4>Message for the session</h4>
        <Tooltip label="Copy the text, to paste it into the session">
          <button type="button" className="btn" onClick={() => void copy(message.text)}>
            {copied ? "Copied" : "Copy message"}
          </button>
        </Tooltip>
      </div>
      <p className="wf-run-why">{WHY[message.state]}</p>
      {error && <p className="wf-run-error" role="alert">The message couldn't be copied. {error}</p>}
      <div className="wf-run-card"><pre>{message.text}</pre></div>
    </section>
  );
}
