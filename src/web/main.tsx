import { installExperienceReporting, reportBrowserError } from "./lib/experience.ts";
import { showStartupFailure } from "./lib/startup-failure.ts";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.tsx";
import { ManagedPlanReader } from "./components/ManagedPlanReader.tsx";
import { hydrateUiConfig } from "./lib/uiConfig.ts";
import { ModelCatalogProvider } from "./model-catalog.tsx";
import "@xyflow/react/dist/style.css";
// Global vendor CSS belongs at the browser entry rather than inside `DiffView`: the latter is
// reached by reusable review cards, including server-rendered component tests, while this file
// is the one surface that actually boots the stylesheet-aware Vite application.
import "react-diff-view/style/index.css";
// The bundled Geist face, declared before the stylesheet that names it in `--sans`.
import "./fonts.css";
import "./styles.css";
import "./voice-cards.css";
// Directly after the base stylesheet, so a skin's `:root[data-skin]` overrides win on order as
// well as specificity. Every skin ships in this bundle; switching never waits on a fetch.
import "./skins/index.css";
// For its side effect: puts the cached skin on `<html>` before React renders its first frame,
// then follows the preference store. See `lib/skin.ts`.
import "./lib/skin.ts";

// In the Electron shell the window has no native title bar (titleBarStyle:
// "hiddenInset"), so the topbar doubles as it: this flag turns on the traffic-
// light inset and the drag region. In a plain browser tab neither applies.
if (window.missionDesktop?.isDesktop) document.documentElement.classList.add("is-desktop");

// Reconcile the dashboard's preferences with the daemon, which owns them. Fired here
// rather than from an effect in App because it is not App's state: the layout, the
// keybindings, the alert toggles and the rich-text switch all read one module store, and
// three of those four are used outside the tree. The first paint has already happened
// from the local cache by the time this resolves, so there is nothing to wait for.
void hydrateUiConfig();

installExperienceReporting();

const root = document.getElementById("root");
const planQuery = new URLSearchParams(window.location.search);
if (!root) throw new Error("missing #root");
if (window.opener && ["pill", "popover"].some(surface =>
  window.name === "mission-voice-" + surface && location.hash === "#/voice/" + surface)) {
  root.replaceChildren();
  document.documentElement.classList.add("voice-window");
  window.opener.postMessage("mission-voice-ready", location.origin);
} else createRoot(root, {
  onUncaughtError(error, info) {
    console.error("[dashboard] Uncaught rendering error", error, info.componentStack);
    reportBrowserError(error, "exception", undefined, false);
    // React clears the failed tree first; publish the diagnostic after that commit.
    queueMicrotask(() => showStartupFailure(root, "render"));
  },
}).render(
  <StrictMode>
    {planQuery.has("plan") ? (
      <ModelCatalogProvider>
        <ManagedPlanReader id={planQuery.get("plan")!} revision={Number(planQuery.get("revision"))} session={planQuery.get("session")} />
      </ModelCatalogProvider>
    ) : <App />}
  </StrictMode>,
);
