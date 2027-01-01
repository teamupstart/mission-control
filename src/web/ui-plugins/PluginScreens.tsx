import { useEffect, useEffectEvent, useRef, useState } from "react";
import { ChevronLeft } from "lucide-react";
import type { UiPluginScreenSlot } from "@shared/ui-plugins.ts";
import { Icon } from "../components/Icon.tsx";
import { Tooltip } from "../components/Tooltip.tsx";
import { useClickToDismiss } from "../components/VoiceCardView.tsx";
import { api } from "../lib/api.ts";
import type { PluginFallbackNotice } from "./chosen-screens.ts";
import type { PluginPage } from "./pages.ts";
import { PluginFrame, type PluginFrameState, type PluginHost } from "./PluginFrame.tsx";
import { PluginStoppedActions } from "./PluginsPage.tsx";
import { canRestartPluginFrames } from "./restart.ts";

/** A plugin's screen in the place of a built-in one. Its parent draws the built-in one once this stops. */
interface PluginScreenProps {
  page: PluginPage;
  host: PluginHost;
  covered: boolean;
  onStopped: () => void;
}

/**
 * The plugin board, where the built-in board's columns would be. It stays loaded, out of sight and
 * out of reach, while a session is open over it, so going back does not load it again.
 */
export function PluginBoard({ page, host, covered, onStopped, session }: PluginScreenProps & {
  /** The open session, or null while the board is what the operator sees. */
  session: string | null;
}): React.JSX.Element {
  const [state, setState] = useState<PluginFrameState>("loading");
  const root = useRef<HTMLElement>(null);
  const behind = session !== null;
  const mayFocus = useEffectEvent(() => !covered && document.activeElement === document.body);
  // Its arrow keys are its own, and it hears none until it has focus. Never taken from anything else.
  useEffect(() => {
    if (state === "ready" && !behind && mayFocus()) root.current?.querySelector("iframe")?.focus({ preventScroll: true });
  }, [state, behind]);
  return (
    <main ref={root} className={`plugin-board is-${state}${behind ? " is-behind" : ""}`} aria-label={page.screen.title}>
      <PluginFrame page={page} host={host} session={session} covered={covered || behind}
        onState={(next) => { setState(next); if (next === "stopped") onStopped(); }} />
      {state === "loading" && <p className="plugin-page-loading" role="status">Loading {page.screen.title}…</p>}
    </main>
  );
}

/** One open session in a plugin's conversation window. Keyed by session where it is drawn. */
export function PluginSessionWindow({ page, host, covered, onStopped, session, onBack }: PluginScreenProps & {
  session: { id: string; name: string | null };
  /** The Board's way back, given when nothing beside this window has it. */
  onBack?: () => void;
}): React.JSX.Element {
  const [state, setState] = useState<PluginFrameState>("loading");
  return (
    <section className="plugin-window" aria-label={page.screen.title}>
      {onBack && (
        <header className="plugin-window-head">
          <Tooltip label="Back to the board (Esc)">
            <button type="button" className="board-back" aria-label="Back to the board" onClick={onBack}>
              <Icon icon={ChevronLeft} size="sm" />
            </button>
          </Tooltip>
          <strong>{session.name}</strong>
        </header>
      )}
      <div className={`plugin-page is-${state}`}>
        <PluginFrame page={page} host={host} session={session.id} covered={covered}
          onState={(next) => { setState(next); if (next === "stopped") onStopped(); }} />
        {state === "loading" && <p className="plugin-page-loading" role="status">Loading {page.screen.title}…</p>}
      </div>
    </section>
  );
}

const PLACES: Record<UiPluginScreenSlot, string> = { board: "board", sessionView: "conversation window" };

/** Why a built-in screen is on show instead of the chosen one, as one sentence or a few. */
export function fallbackText({ reason, pluginName, detail, slots }: PluginFallbackNotice, restartable: boolean): string {
  const showing = `Showing the built-in ${slots.map((slot) => PLACES[slot]).join(" and ")}.`;
  switch (reason) {
    case "stopped":
      return `${pluginName} stopped responding. ${showing}${restartable ? ""
        : " To load it again, close this tab and open Mission Control in a new one."}`;
    case "off":
      return `${pluginName} is turned off. ${showing}`;
    case "removed":
      return `${pluginName} was removed. ${showing}`;
    case "problem":
      return `${pluginName} cannot be shown. ${detail} ${showing}`;
  }
}

/** Above the built-in screens, one line for each plugin whose screen they stand in for. */
export function PluginFallbackNotices({ notices, onRetry, onDismiss }: {
  notices: readonly PluginFallbackNotice[];
  onRetry: () => void;
  onDismiss: (key: string) => void;
}): React.JSX.Element | null {
  if (notices.length === 0) return null;
  return (
    <div className="plugin-fallbacks">
      {notices.map((notice) => (
        <FallbackNotice key={notice.key} notice={notice} onRetry={onRetry} onDismiss={() => onDismiss(notice.key)} />
      ))}
    </div>
  );
}

function FallbackNotice({ notice, onRetry, onDismiss }: {
  notice: PluginFallbackNotice;
  onRetry: () => void;
  onDismiss: () => void;
}): React.JSX.Element {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const bindClickToDismiss = useClickToDismiss();
  const turnOn = async (): Promise<void> => {
    setBusy(true);
    const reply = await api.setUiPluginEnabled(notice.pluginId, true);
    setError(reply.ok ? null : reply.error ?? "The plugin could not be turned on.");
    setBusy(false);
  };
  const control = notice.reason === "stopped" ? <PluginStoppedActions page={notice} onRetry={onRetry} />
    : notice.reason === "off" ? (
      <Tooltip label="Use this plugin again, with the screens you chose">
        <button type="button" className="btn btn-sm" disabled={busy} onClick={() => void turnOn()}>Turn on</button>
      </Tooltip>
    )
    : notice.reason === "problem" ? <Tooltip label="See this plugin and what it needs"><a href="#/settings/plugins">Open Settings › Plugins</a></Tooltip>
    : null;
  const text = fallbackText(notice, canRestartPluginFrames());
  return (
    // oxlint-disable-next-line jsx-a11y/no-noninteractive-element-interactions, jsx-a11y/click-events-have-key-events -- A status notice that offers nothing closes on a click. Its Dismiss button is the keyboard's way.
    <div className="plugin-fallback" role="status" {...bindClickToDismiss(control ? undefined : onDismiss)}>
      <p>{text}</p>
      {control}
      <Tooltip label="Dismiss this message">
        <button type="button" className="btn btn-sm btn-ghost" onClick={onDismiss}>Dismiss</button>
      </Tooltip>
      {error && <p className="settings-error">{error}</p>}
    </div>
  );
}
