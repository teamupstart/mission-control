import { signInConnectionKey, signInConnectionRow } from "../lib/shaping-settings.ts";
import { useShaperSignInContext } from "../useShaperSignIn.ts";
import { SignInControls } from "./SignInControls.tsx";
import type { ShapingSignInView } from "@shared/shaping.ts";

/** The host a connection's server answers on, or the URL as written when it is not one. */
export function signInHost(url: string): string {
  try { return new URL(url).host; } catch { return url; }
}

/**
 * What a connection is called where a person reads it: the labels of the shapers that name it,
 * or its host when none is known (a folder shaper's label is not on the event stream).
 */
export function signInConnectionLabel(view: ShapingSignInView, labels: Readonly<Record<string, string>>): string {
  const names = view.shapers.map((id) => labels[id] ?? id);
  return names.length > 0 ? names.join(", ") : signInHost(view.url);
}

/**
 * One sub-row for each connection the Sign-ins row lists, drawn from the window's live sign-in
 * list rather than from the Setup snapshot, so a sign-in made or ended in any window moves it
 * at once. Its controls are Settings' own, from one shared component and one shared hook.
 */
export function SetupSignInRows({ connections }: { connections: readonly string[] }): React.JSX.Element {
  const { signIn, labels } = useShaperSignInContext();
  const now = Date.now();
  return (
    <div className="setup-row-aside setup-sign-ins">
      {connections.map((id) => {
        const view = signIn.signIns.find((entry) => entry.id === id) ?? null;
        if (!view) {
          // Listed by Setup before the daemon's list has it: nothing to start a sign-in from yet.
          return <p key={id} className="shaping-sign-in-reason">Waiting for Mission Control to list this sign-in.</p>;
        }
        const row = signInConnectionRow(view, { enabled: signIn.enabled, links: signIn.links, now });
        const label = signInConnectionLabel(view, labels);
        return (
          <div key={id} className={`shaping-sign-in setup-sign-in is-${row.kind === "status" ? row.state : "off"}`}
            role="group" aria-label={`Sign-in for ${label}`}>
            <p className="setup-sign-in-name">
              <strong>{label}</strong>
              <code>{signInHost(view.url)}</code>
              <span>Scope {view.scope}</span>
            </p>
            <p className="shaping-sign-in-state" role="status">{row.text}</p>
            {row.kind === "status" && row.reason && <p className="shaping-sign-in-reason">{row.reason}</p>}
            {row.kind === "status" && view.shapers.length > 0 && (
              <SignInControls shaper={view.shapers[0]!} label={label} row={row} signIn={signIn}
                controlKey={signInConnectionKey(id)} />
            )}
          </div>
        );
      })}
    </div>
  );
}
