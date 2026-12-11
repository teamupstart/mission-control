import {
  COPILOT_SHOW_NOT_FOUND,
  copilotShowTarget,
  copilotShowTourKnown,
  type CopilotShowOutcome,
  type CopilotShowTour,
} from "@shared/copilot-show.ts";
import type { ServerEvent } from "@shared/types.ts";
import { useEffect, useRef } from "react";
import { actionFetch } from "../lib/experience.ts";
import { missionRouteHash, parseMissionRoute } from "../workflows/useWorkflowRoute.ts";

/** The `copilot_show` event as the stream hands it to the window (`useEventStream.ts`). */
export type CopilotShowEvent = Extract<ServerEvent, { type: "copilot_show" }>;

/** The window event `useEventStream` re-dispatches `copilot_show` as. */
export const COPILOT_SHOW_WINDOW_EVENT = "copilot-show";

/**
 * Whether a `#/` hash names a screen this dashboard has. The router parses every hash to some
 * route and falls back to the fleet (or a section's first page) for one it does not know, so a
 * route Copilot made up would otherwise open the wrong screen and be reported as opened. A hash
 * resolves when the route it parses to writes the same path back, or when it names a section whose
 * default page that path is (`#/settings` for `#/settings/display`). The query is not compared.
 */
export function copilotRouteResolves(hash: string): boolean {
  const path = (value: string): string => {
    const bare = value.split("?")[0]!.replace(/\/+$/, "");
    let decoded = bare;
    try {
      decoded = decodeURIComponent(bare);
    } catch {
      // A malformed escape is compared as written.
    }
    return decoded === "#" ? "#/fleet" : decoded;
  };
  const asked = path(hash);
  const canonical = path(missionRouteHash(parseMissionRoute(hash)));
  return canonical === asked || canonical.startsWith(`${asked}/`);
}

/**
 * Run `onShow` for each `copilot_show` the stream re-dispatches to this window, while `enabled`.
 * The handler is read through a ref, so a new one each render never re-subscribes.
 */
export function useCopilotShowEvents(enabled: boolean, onShow: (event: CopilotShowEvent) => void): void {
  const handler = useRef(onShow);
  handler.current = onShow;
  useEffect(() => {
    if (!enabled) return;
    const listener = (event: Event): void => handler.current((event as CustomEvent<CopilotShowEvent>).detail);
    window.addEventListener(COPILOT_SHOW_WINDOW_EVENT, listener);
    return () => window.removeEventListener(COPILOT_SHOW_WINDOW_EVENT, listener);
  }, [enabled]);
}

/** How long a target may take to mount after the navigation it needed, before it is not found. */
export const COPILOT_TARGET_WAIT_MS = 3_000;

/**
 * What the app shell lends the show runner. Everything that touches the router, the tours or
 * the page is a dependency, so the runner is one readable sequence and a test can drive it.
 */
export interface CopilotShowDeps {
  /** Open the console without moving the caret: Copilot is pointing, not asking. */
  openConsole: () => void;
  /** Show (or clear, with null) the console's not-found line. */
  notice: (text: string | null) => void;
  /** Go to a `#/` hash in this window. False when navigation was refused (an unsaved draft). */
  navigate: (hash: string) => boolean;
  /** The Settings jump every in-app door uses: open the category and flash the setting. */
  openSettingsAnchor: (category: string, anchor: string) => void;
  /** Start a guided tour, reporting whether it started. */
  startTour: (tour: CopilotShowTour) => boolean;
  /** The element a guided-tour target registered, or null while none is mounted. */
  tourTarget: (id: string) => HTMLElement | null;
  /** Point at an element with the tour-style popover. */
  highlight: (element: HTMLElement, label: string) => void;
  /** Wait for an element to appear, up to the limit; null when it never did. */
  waitFor: (find: () => HTMLElement | null, ms: number) => Promise<HTMLElement | null>;
  /** Tell the daemon what happened, so the tool call returns it to Copilot. */
  report: (requestId: string, outcome: CopilotShowOutcome) => void;
}

/** Carry out one `copilot_show`, in this window, and report its outcome. */
export async function runCopilotShow(event: CopilotShowEvent, deps: CopilotShowDeps): Promise<CopilotShowOutcome> {
  deps.openConsole();
  deps.notice(null);
  const notFound = (): CopilotShowOutcome => {
    deps.notice(COPILOT_SHOW_NOT_FOUND);
    return "not_found";
  };
  // The daemon already answered Copilot for an unknown id; the window only says so.
  if (event.unknown) {
    notFound();
    return "not_found";
  }
  let outcome: CopilotShowOutcome;
  if (event.tour !== null) {
    outcome = copilotShowTourKnown(event.tour) && deps.startTour(event.tour) ? "tour_started" : notFound();
  } else if (event.target !== null) {
    outcome = await showTarget(event.target, event.route, deps) ?? notFound();
  } else if (event.route !== null) {
    outcome = copilotRouteResolves(event.route) && deps.navigate(event.route) ? "navigated" : notFound();
  } else {
    outcome = notFound();
  }
  deps.report(event.requestId, outcome);
  return outcome;
}

async function showTarget(target: string, route: string | null, deps: CopilotShowDeps): Promise<CopilotShowOutcome | null> {
  const spec = copilotShowTarget(target);
  if (!spec) return null;
  if (spec.kind === "setting") {
    deps.openSettingsAnchor(spec.category, spec.anchor);
    const found = await deps.waitFor(() => settingElement(spec.anchor), COPILOT_TARGET_WAIT_MS);
    if (!found) return null;
    deps.highlight(found, spec.label);
    return "shown";
  }
  // A page target opens its own page first; a route Copilot named wins over it.
  const hash = route ?? spec.route;
  if (hash !== null && !(copilotRouteResolves(hash) && deps.navigate(hash))) return null;
  const found = await deps.waitFor(() => deps.tourTarget(spec.tourTarget), COPILOT_TARGET_WAIT_MS);
  if (!found) return null;
  deps.highlight(found, spec.label);
  return "shown";
}

function settingElement(anchor: string): HTMLElement | null {
  return document.querySelector<HTMLElement>(`[data-anchor="${CSS.escape(anchor)}"]`);
}

/** Poll for an element on animation frames until it mounts or the limit passes. */
export function waitForElement(find: () => HTMLElement | null, ms: number): Promise<HTMLElement | null> {
  const deadline = Date.now() + ms;
  return new Promise((resolve) => {
    const tick = (): void => {
      const element = find();
      if (element && element.isConnected) return resolve(element);
      if (Date.now() >= deadline) return resolve(null);
      window.setTimeout(tick, 50);
    };
    tick();
  });
}

/** `POST /api/copilot/show/:requestId`. A failure is quiet: the tool call times out on its own. */
export function reportCopilotShow(requestId: string, outcome: CopilotShowOutcome): void {
  void actionFetch(`/api/copilot/show/${encodeURIComponent(requestId)}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ outcome }),
  }).catch(() => {});
}
