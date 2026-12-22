// Mounts the REAL `ActionBar` (the cramped fallback composer under the conversation) for the first
// session in the development dashboard, so a spec can drive its queued-message Edit control. The
// queued message is pinned by the spec, so no delivery timer or steering can take the row away.
// Loaded through Vite's `/@fs/` route by the spec, never by the app or the build.
import { useRef } from "react";
import { createRoot } from "react-dom/client";
import { ActionBar, type ActionBarHandle } from "../../src/web/components/ActionBar.tsx";
import type { PendingTurn } from "../../src/shared/types.ts";
import { VoiceWindowProvider } from "../../src/web/components/VoiceIndicators.tsx";
import { FeatureFlagsContext } from "../../src/web/useFeatureFlag.ts";
import { useEventStream } from "../../src/web/useEventStream.ts";

function open(_id: string, actions: ActionBarHandle | null) {
  actions?.startSend();
}

function Mounted({ pinned }: { pinned: PendingTurn }) {
  const { sessions, featureFlags, voice, acknowledgeVoiceMode } = useEventStream();
  const feedback = useRef<HTMLDivElement | null>(null);
  const live = sessions[0];
  if (!live) return null;
  const session = { ...live, pendingTurns: [pinned] };
  // The real detail view hands the bar a spot to draw its notices in; so does this mount.
  return <FeatureFlagsContext.Provider value={featureFlags}><VoiceWindowProvider enabled state={voice} acknowledgeVoiceMode={acknowledgeVoiceMode} openSetup={() => {}}>
    <div ref={feedback} />
    <ActionBar session={session} registerActions={open} feedbackTarget={feedback} />
  </VoiceWindowProvider></FeatureFlagsContext.Provider>;
}

export function mountActionBar(pinned: PendingTurn) {
  const host = document.createElement("div");
  document.body.prepend(host);
  createRoot(host).render(<Mounted pinned={pinned} />);
}
