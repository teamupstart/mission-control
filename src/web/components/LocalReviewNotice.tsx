import type { SettingsNavigate } from "../lib/settings-registry.ts";
import type { InspectorState } from "../useInspector.ts";
import { Tooltip } from "./Tooltip.tsx";

export function LocalReviewNotice({
  inspector,
  onNavigate,
}: {
  inspector: InspectorState;
  onNavigate?: SettingsNavigate;
}): React.JSX.Element | null {
  const capability = inspector.localReviewCapability;
  if (!inspector.config?.localReview || !capability) return null;
  const { status, authState, blocksExecution, message, detail } = capability;
  if (status === "ready" && authState !== "unverified") return null;

  const heading = blocksExecution ? "Local review blocked"
    : status === "unavailable" ? "Local review sign-in failed"
    : status === "warning" ? "Local review model fallback"
    : "Local review sign-in unverified";
  return (
    <p role="status" className={status === "ready" ? "settings-hint" : "settings-warn"}>
      <strong>{heading}.</strong>{" "}
      {[message, detail].filter(Boolean).join(" ")}
      {status === "warning" && authState === "unverified" &&
        " The first local review will check your Antigravity sign-in."}
      {onNavigate && (
        <>
          {" "}
          <Tooltip label="Open Settings > Models and flash GitHub Inspector's row">
            <button type="button" className="settings-link" onClick={() => onNavigate("models", "models/inspector")}>
              Open it in Models →
            </button>
          </Tooltip>
        </>
      )}
    </p>
  );
}
