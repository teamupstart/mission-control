// Mounts the REAL `TranscriptPanel` in the development dashboard with a session whose harness and
// runtime the spec chooses, so the composer can be shown a capability no shipped session has.
//
// Loaded through Vite's `/@fs/` route by the spec, never by the app or the build. Nothing here
// stands in for product code: the panel is imported from `src/`, and only the session's `agent` and
// `runtime` are overridden, which is exactly what `imageInputFor` reads. The shipped capability
// table is untouched.
import { createRoot } from "react-dom/client";
import type { AgentType, SessionRuntime } from "../../src/shared/types.ts";
import { TranscriptPanel } from "../../src/web/components/TranscriptPanel.tsx";
import { useEventStream } from "../../src/web/useEventStream.ts";

function Mounted({ agent, runtime }: { agent: AgentType; runtime: SessionRuntime }) {
  const { sessions } = useEventStream();
  const session = sessions[0];
  if (!session) return null;
  return (
    <div style={{ position: "fixed", inset: 0, background: "#111", zIndex: 99999, overflow: "auto" }}>
      <TranscriptPanel session={{ ...session, agent, runtime }} canSend compact={{ placeholder: "Ask the fixture…" }} />
    </div>
  );
}

export function mountComposer(agent: AgentType, runtime: SessionRuntime) {
  const host = document.createElement("div");
  document.body.prepend(host);
  createRoot(host).render(<Mounted agent={agent} runtime={runtime} />);
}
