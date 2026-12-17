import { useState } from "react";
import { openSetupInstaller, type SetupInstallerLaunchResult } from "../lib/api.ts";
import { initialTerminalTarget, useTerminalTargets } from "../lib/terminalTargets.ts";
import { CLONE_COPY } from "../lib/repo-clone-copy.ts";
import { Tooltip } from "./Tooltip.tsx";

/**
 * **Sign in with gh**: the same Setup action the `gh-auth` row offers (`POST /api/setup/install`
 * for `gh-auth`), started from where the failure is read. The daemon runs `gh auth login --web
 * --hostname github.com` in a visible terminal, so the browser flow and its one-time code are
 * where the operator can see them. Opens in the system default terminal, or the first usable one;
 * the Setup row's picker is the place to choose another.
 */
export function GhSignInAction({ onOpened }: { onOpened?: () => void }): React.JSX.Element {
  // Asking again drops the memo and re-reads, which is what Retry does after a failed discovery.
  const [discovery, setDiscovery] = useState(0);
  const terminals = useTerminalTargets(discovery);
  const target = initialTerminalTarget(terminals.targets);
  const [opening, setOpening] = useState(false);
  const [result, setResult] = useState<SetupInstallerLaunchResult | null>(null);

  async function open(): Promise<void> {
    if (!target) return;
    setOpening(true);
    setResult(null);
    try {
      const answer = await openSetupInstaller({ id: "gh-auth", backend: target.id });
      setResult(answer);
      if (answer.ok) onOpened?.();
    } finally {
      setOpening(false);
    }
  }

  const unavailable = terminals.targets !== null && target === null;
  return (
    <>
      <Tooltip label="Open gh auth login in a visible terminal and finish signing in through your browser">
        <button type="button" className="btn btn-primary" disabled={!target || opening} onClick={() => void open()}>
          {opening ? CLONE_COPY.signInOpening : CLONE_COPY.signIn}
        </button>
      </Tooltip>
      {terminals.failed && (
        <span className="cr-note is-error" role="alert">
          Could not look for a terminal to open the sign-in in.{" "}
          <Tooltip label="Look for an available terminal again">
            <button type="button" className="settings-link" onClick={() => setDiscovery((n) => n + 1)}>
              {CLONE_COPY.retry}
            </button>
          </Tooltip>
        </span>
      )}
      {unavailable && (
        <span className="cr-note is-error" role="status">
          No terminal can be opened. Sign in from Setup or run <code>gh auth login --web</code> yourself.
        </span>
      )}
      {result && (
        <span className={`cr-note${result.ok ? "" : " is-error"}`} role={result.ok ? "status" : "alert"}>
          {result.detail || result.error || (result.ok ? "The sign-in terminal opened." : "The sign-in terminal was refused.")}
          {result.ok ? " When it finishes, press Retry." : ""}
        </span>
      )}
    </>
  );
}
