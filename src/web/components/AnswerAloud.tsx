import { useEffect } from "react";
import { useFeatureFlag } from "../useFeatureFlag.ts";
import { useSpeaker } from "./SpeakerToggle.tsx";
import { Tooltip } from "./Tooltip.tsx";

export function useAnswerAvailability(sessionId: string, composing: boolean) {
  const voice = useFeatureFlag("voice");
  const direct = useFeatureFlag("voice-spoken-replies");
  const visible = voice && direct && composing;
  const { speaker, reload } = useSpeaker(visible ? { session: sessionId } : null);
  useEffect(() => {
    if (!visible) return;
    const timer = window.setInterval(reload, 4000);
    return () => window.clearInterval(timer);
  }, [visible, reload]);
  const unavailable = !speaker ? "Checking speaker availability" : speaker.directAnswersOff ? "Direct answers are off"
    : speaker.muted ? "This speaker is muted" : speaker.directAnswerUnavailable === undefined ? speaker.unavailable : speaker.directAnswerUnavailable;
  return { visible, unavailable };
}

export function AnswerAloud({ checked, unavailable, busy, onChange }: {
  checked: boolean; unavailable: string | null; busy: boolean; onChange(checked: boolean): void;
}) {
  return <Tooltip label={unavailable ?? "Ask for a spoken answer to this message"}>
    <label className="compose-answer-aloud">
      <input type="checkbox" checked={checked} disabled={!!unavailable || busy}
        aria-label={unavailable ? `Answer aloud unavailable: ${unavailable}` : "Answer aloud"}
        onChange={event => onChange(event.target.checked)} /> Answer aloud
    </label>
  </Tooltip>;
}
