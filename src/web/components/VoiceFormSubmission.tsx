import { useEffect, useState } from "react";
import type { VoiceFormSubmissionFeedback } from "../lib/voice-forms.ts";
import { Tooltip } from "./Tooltip.tsx";

export function VoiceFormSubmission({ target, value, stopRef, stop }: {
  target: string; value: VoiceFormSubmissionFeedback; stopRef: React.Ref<HTMLButtonElement>; stop: () => void;
}) {
  const [now, setNow] = useState(() => performance.now());
  const seconds = value.until === undefined ? 0 : Math.max(0, Math.ceil((value.until - now) / 1000));
  useEffect(() => {
    if (value.until === undefined) return;
    setNow(performance.now());
    const timer = window.setInterval(() => {
      const current = performance.now();
      setNow(current);
      if (current >= value.until!) window.clearInterval(timer);
    }, 100);
    return () => window.clearInterval(timer);
  }, [value.until]);
  const status = value.status;
  const stoppable = status === "queued" || status === "presenting" || status === "countdown" || status === "executing";
  const text = {
    queued: `Waiting for the last phrase before ${value.action}.`,
    presenting: `Starting the countdown for ${value.action}.`,
    countdown: seconds ? `${value.action} in ${seconds} ${seconds === 1 ? "second" : "seconds"}.` : `Checking speech before ${value.action}.`,
    executing: `Preparing ${value.action}.`,
    stopped: "Voice submission stopped. Your draft is still open.",
    unavailable: "Voice submission could not be verified. Review your draft before sending.",
    unconfirmed: "Voice could not confirm speech through the countdown. Review your draft and send it explicitly.",
    unpresented: `${target} could not show the countdown in time. Review your draft and send it explicitly.`,
  }[status];
  return (
    <div className="dispatch-voice dispatch-voice-submission">
      <strong role="status" aria-label={`${target} voice submission`}>
        {text}
        {value.stopUnconfirmed && <span className="dispatch-voice-warning"> Stop could not be confirmed. This submission may still go through.</span>}
      </strong>
      {stoppable && (
        <Tooltip label="Stop this send and keep editing the draft">
          <button ref={stopRef} type="button" className="btn btn-ghost" onClick={stop}>Stop voice submission</button>
        </Tooltip>
      )}
    </div>
  );
}
