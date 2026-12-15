import { useEffect, useState, type ReactNode } from "react";
import { VOICE_FLAG } from "@shared/voice.ts";
import type { VoicePracticePreferences } from "@shared/voice-practice.ts";
import { fetchVoicePracticePreferences, VOICE_PRACTICE_REQUEST_MS } from "../lib/api.ts";
import { useSettingsConfigRevision } from "../lib/settings-config-refresh.ts";
import type { FeatureFlagsSettings } from "../useFeatureFlagsSettings.ts";
import { Tooltip } from "./Tooltip.tsx";

/** Read the two saved choices when Voice is off or the full config is unavailable. */
export function SavedPracticePreferences({ children }: {
  children: (saved: VoicePracticePreferences) => ReactNode;
}) {
  const [saved, setSaved] = useState<VoicePracticePreferences | null>();
  const [attempt, setAttempt] = useState(0);
  const revision = useSettingsConfigRevision("voice");
  useEffect(() => {
    const read = new AbortController();
    setSaved(undefined);
    void fetchVoicePracticePreferences(AbortSignal.any([read.signal, AbortSignal.timeout(VOICE_PRACTICE_REQUEST_MS)]))
      .then(result => { if (!read.signal.aborted) setSaved(result); });
    return () => read.abort();
  }, [attempt, revision]);

  if (saved === undefined) return <p role="status">Checking saved preferences…</p>;
  if (!saved) return (
    <p role="status">Couldn’t read saved preferences.{" "}
      <Tooltip label="Reload your saved listening mode and spoken reply preference">
        <button type="button" className="btn" onClick={() => setAttempt(n => n + 1)}>Try again</button>
      </Tooltip>
    </p>
  );
  return children(saved);
}

export function VoiceActivation({ activation, children }: { activation: FeatureFlagsSettings; children: ReactNode }) {
  return (
    <div className="setup-row">
      <div className="setup-row-title"><strong>Voice addressing is off</strong></div>
      <p className="setup-impact">{children}</p>
      <div className="setup-command">
        <Tooltip label="Enable Voice in all windows with your saved listening mode">
          <button
            type="button"
            className="btn btn-primary"
            disabled={!activation.ready || activation.pending !== null}
            onClick={() => void activation.set({ kind: "flag", id: VOICE_FLAG, enabled: true })}
          >Turn on Voice addressing</button>
        </Tooltip>
      </div>
      {activation.errors[VOICE_FLAG] && <p className="settings-error" role="alert">{activation.errors[VOICE_FLAG]}</p>}
    </div>
  );
}
