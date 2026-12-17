import { useState } from "react";
import type { Session } from "@shared/types.ts";
import { api } from "../lib/api.ts";
import { authorizeSessionControl, canAuthorizeSessionControl } from "../lib/session-control-authorization.ts";
import { Tooltip } from "./Tooltip.tsx";
import { SessionToolbarIcon, SessionToolbarMenu } from "./SessionToolbarMenu.tsx";

export function SessionControlToggle({ session, readOnly = false }: { session: Session; readOnly?: boolean }): React.JSX.Element | null {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (session.state === "exited" || session.state === "stopping") return null;
  async function change(enabled: boolean, trusted: boolean): Promise<void> {
    const requestId = crypto.randomUUID();
    if (!trusted || !authorizeSessionControl({ requestId, sessionId: session.id, enabled })) {
      setError("Use the session control menu in the desktop app to authorize this change.");
      return;
    }
    setBusy(true);
    const result = await api.setSessionControl(session.id, enabled, requestId);
    setError(result.ok ? null : (result.error ?? "Could not change session control"));
    setBusy(false);
  }
  const enabled = session.sessionControlEnabled === true;
  const inspecting = session.sessionInspectionOnly === true;
  const available = canAuthorizeSessionControl();
  const turnOn = readOnly ? "Read-only" : "On";
  const allow = readOnly ? "Allow this session to inspect other live sessions and workflows"
    : "Allow this session to control other live sessions";
  return (
    <SessionToolbarMenu label={`Session control: ${inspecting ? "Read-only" : enabled ? "On" : "Off"}`} title="Control other sessions"
      icon={<SessionToolbarIcon kind="control" />} className={enabled ? "session-control-btn is-active" : "session-control-btn"}>
      {() => <>
        <p className="session-toolbar-note">{readOnly
          ? "Allow this resident to inspect your other live sessions and workflows."
          : inspecting ? "This resident can inspect your other live sessions and workflows."
            : "Allow this session to message and steer other live sessions on your behalf."}</p>
        {[false, true].map(value => {
          const label = value ? turnOn : "Off";
          const selected = value ? (readOnly ? inspecting : enabled) : !inspecting && !enabled;
          return <Tooltip key={label} label={!available ? "Open the desktop app to change session control." : value ? allow : "Revoke this session’s access to other sessions"}>
            <button type="button" role="menuitemradio" aria-label={label} aria-checked={selected} className="session-toolbar-option"
              disabled={busy || !available} onClick={event => void change(value, event.nativeEvent.isTrusted)}>
              <span>{label}</span><span aria-hidden="true">{selected ? "✓" : ""}</span>
            </button>
          </Tooltip>;
        })}
        {inspecting ? <p className="session-toolbar-note">
          A launch grant can resume after a restart with the same resident run and conversation.
          A menu grant ends when the conversation changes or Mission Control restarts. Choose Off to revoke inspection.
        </p> : <p className="session-toolbar-note session-toolbar-foot">{available
          ? "Resets when this conversation changes or Mission Control restarts."
          : "Open the desktop app to change session control."}</p>}
        {error && <p className="session-toolbar-error" role="alert">{error}</p>}
      </>}
    </SessionToolbarMenu>
  );
}
