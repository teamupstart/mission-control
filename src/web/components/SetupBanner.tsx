import { useState } from "react";
import { setupRowAnchor, type SetupBannerView, type SetupChecksView } from "@shared/setup-catalog.ts";

import { missionRouteHash } from "../workflows/useWorkflowRoute.ts";
import { Tooltip } from "./Tooltip.tsx";

/**
 * Where **Open Setup** goes: straight to the first required row that needs attention, which the
 * settings jump selects the family for, scrolls to and flashes; or to Setup itself when no
 * row does (the first-launch reminder with nothing broken). Without the anchor, Setup opened
 * on whichever family came first, and a first run with only its repository row missing
 * landed beside that row rather than on it.
 */
export function setupBannerHref(banner: SetupBannerView): string {
  const first = banner.attentionRowIds[0];
  return missionRouteHash(first
    ? { page: "settings", category: "setup", anchor: setupRowAnchor(first) }
    : { page: "settings", category: "setup" });
}

export function SetupBanner({
  view,
  onDismiss,
}: {
  view: SetupChecksView | null;
  onDismiss: () => Promise<string | null>;
}): React.JSX.Element | null {
  if (!view?.banner.visible) return null;

  // Keep request-local state inside the visible episode. App owns this wrapper for the life of
  // the dashboard, but a repaired row can hide the banner before a later regression shows it
  // again. Unmounting this child prevents a prior episode's failure or busy state from returning.
  return <VisibleSetupBanner view={view} onDismiss={onDismiss} />;
}

function VisibleSetupBanner({
  view,
  onDismiss,
}: {
  view: SetupChecksView;
  onDismiss: () => Promise<string | null>;
}): React.JSX.Element {
  const [dismissing, setDismissing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const count = view.banner.attentionCount;
  const label = count > 0 ? "Machine setup needs attention" : "Review machine setup";
  const summary = count > 0
    ? `${count} required setup ${count === 1 ? "check needs" : "checks need"} attention.`
    : "Take a quick look at what Mission Control can use on this machine.";

  const dismiss = async (): Promise<void> => {
    setDismissing(true);
    setError(null);
    const nextError = await onDismiss();
    setDismissing(false);
    setError(nextError);
  };

  return (
    <section className="app-banner app-banner-setup" role="status" aria-label={label}>
      <div className="app-banner-copy">
        <strong>{summary}</strong>
        <p>Setup explains what is missing, what it enables, and how to finish.</p>
        {error && <p className="settings-error" role="alert">{error}</p>}
      </div>
      <div className="app-banner-actions">
        <Tooltip label={view.banner.attentionRowIds.length > 0 ? "Open the machine Setup panel at the first check that needs attention" : "Open the machine Setup panel"}>
          <a className="btn btn-primary" href={setupBannerHref(view.banner)}>Open Setup</a>
        </Tooltip>
        <Tooltip label="Dismiss setup reminder">
          <button
            type="button"
            className="btn btn-ghost"
            disabled={dismissing}
            onClick={() => void dismiss()}
            aria-label="Dismiss setup reminder"
          >
            {dismissing ? "Dismissing..." : "Dismiss"}
          </button>
        </Tooltip>
      </div>
    </section>
  );
}
