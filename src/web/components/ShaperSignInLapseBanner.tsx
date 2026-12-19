import { useEffect, useMemo, useRef, useState } from "react";
import type { SetupChecksView } from "@shared/setup-catalog.ts";
import type { ShapingSignInView } from "@shared/shaping.ts";
import {
  lapseBannerIds,
  nextReminderPrune,
  signInLapsed,
  signInRemindersWith,
} from "@shared/shaping-sign-in.ts";
import { signInConnectionKey, signInConnectionRow } from "../lib/shaping-settings.ts";
import { updateUiConfig, useUiConfig } from "../lib/uiConfig.ts";
import { useNow } from "../useNow.ts";
import { useShaperSignInContext, type ShaperSignInProps } from "../useShaperSignIn.ts";
import { SignInControls } from "./SignInControls.tsx";
import { signInConnectionLabel } from "./SetupSignInRows.tsx";
import { Tooltip } from "./Tooltip.tsx";

/** The Sign-ins row's connection ids in a Setup snapshot, or undefined while it has none. */
export function signInConnectionsOf(view: SetupChecksView | null): string[] | undefined {
  return view?.rows.find((row) => row.rowId.source === "derived" && row.rowId.id === "shaper-sign-ins")?.signInConnections;
}

/**
 * The lapse banner as props alone, so a static render can show any state. One line for each
 * connection: what ended, why in the daemon's own sentence, and what happens meanwhile, with
 * **Sign in again** and **Remind me tomorrow**. Persistent page content, not a status notice:
 * it keeps its buttons and does not hide on a click.
 */
export function ShaperSignInLapseBannerView({ entries, labels, signIn, onRemind, error }: {
  entries: readonly ShapingSignInView[];
  labels: Readonly<Record<string, string>>;
  signIn: ShaperSignInProps;
  onRemind: (connection: string) => void;
  error?: string | null;
}): React.JSX.Element | null {
  if (entries.length === 0) return null;
  const now = Date.now();
  return (
    <section className="app-banner app-banner-sign-in" role="status" aria-label="Task shaping sign-in ended">
      {entries.map((view) => {
        const label = signInConnectionLabel(view, labels);
        const row = signInConnectionRow(view, { enabled: signIn.enabled, links: signIn.links, now });
        if (row.kind !== "status" || view.shapers.length === 0) return null;
        const lapsed = signInLapsed(view);
        return (
          <div key={view.id} className="app-banner-sign-in-line" role="group" aria-label={`${label} sign-in`}>
            <div className="app-banner-copy">
              <strong>{label} sign-in ended.</strong>
              <p>
                {lapsed ? `${view.reason ?? ""} Tasks still start without its guidance.` : row.text}
              </p>
            </div>
            <div className="app-banner-actions">
              <SignInControls shaper={view.shapers[0]!} label={label} row={row} signIn={signIn}
                controlKey={signInConnectionKey(view.id)} signInLabel="Sign in again" />
              {lapsed && (
                <Tooltip label="Hide this banner for a day. The shaper is still not called until you sign in.">
                  <button type="button" className="btn btn-ghost" aria-label={`Remind me tomorrow about ${label}`}
                    onClick={() => onRemind(view.id)}>Remind me tomorrow</button>
                </Tooltip>
              )}
            </div>
          </div>
        );
      })}
      {error && <p className="settings-error" role="alert">{error}</p>}
    </section>
  );
}

const NONE: ReadonlySet<string> = new Set();

function sameIds(a: readonly string[], b: ReadonlySet<string>): boolean {
  return a.length === b.size && a.every((id) => b.has(id));
}

/**
 * Tells the operator when the server ends a shaper's sign-in while Mission Control runs. A
 * shaper that is not signed in is not called, so a lapse would otherwise skip it silently, and
 * Setup's own banner counts required rows only. Shown for a lapse alone (`signInLapsed`): a
 * sign-in lost because Mission Control restarted reads "Not signed in" in Setup, with no banner.
 */
export function ShaperSignInLapseBanner({ setup }: { setup: SetupChecksView | null }): React.JSX.Element | null {
  const { signIn, labels } = useShaperSignInContext();
  const { shapingSignInReminders: reminders } = useUiConfig();
  const connections = signInConnectionsOf(setup);
  const [shown, setShown] = useState<ReadonlySet<string>>(NONE);
  const [error, setError] = useState<string | null>(null);
  // A reminder ends on its own: tick while one is held so the banner returns when its day is up.
  const holding = Object.keys(reminders).length > 0;
  const now = useNow(holding, 30_000);
  const ids = useMemo(
    () => lapseBannerIds(signIn.signIns, connections, reminders, now, shown),
    [signIn.signIns, connections, reminders, now, shown],
  );
  useEffect(() => { if (!sameIds(ids, shown)) setShown(new Set(ids)); }, [ids, shown]);
  // Drop reminders that no longer matter, once Setup has said which connections there are, so
  // the record never outgrows its bound and a later lapse raises the banner afresh.
  const attempted = useRef<string>("");
  const latestWrite = useRef(0);
  useEffect(() => {
    if (!signIn.enabled || connections === undefined) return;
    const next = nextReminderPrune(reminders, signIn.signIns, connections, Date.now(), attempted.current);
    attempted.current = next.attempted;
    // One attempt for each outcome: a write the daemon refuses must not be retried in a loop.
    if (next.write) {
      // Forgotten only once the newest write is in, so a later cycle that prunes to the same record writes again.
      const attemptNumber = ++latestWrite.current;
      void updateUiConfig({ shapingSignInReminders: next.write }).then((saved) => {
        // Only the newest write may clear the guard: an older write can finish after a newer one.
        if (saved && latestWrite.current === attemptNumber) attempted.current = "";
      });
    }
  }, [signIn.enabled, signIn.signIns, connections, reminders]);
  const entries = useMemo(() => signIn.signIns.filter((entry) => ids.includes(entry.id)), [signIn.signIns, ids]);
  const onRemind = (connection: string): void => {
    setError(null);
    void updateUiConfig({ shapingSignInReminders: signInRemindersWith(reminders, connection, Date.now()) }).then((saved) => {
      if (!saved) setError("Mission Control could not save the reminder, so the banner stays.");
    });
  };
  return <ShaperSignInLapseBannerView entries={entries} labels={labels} signIn={signIn} onRemind={onRemind} error={error} />;
}

