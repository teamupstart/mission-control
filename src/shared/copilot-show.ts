import { z } from "zod";
import { ALL_SETTINGS_CONTROLS } from "./settings-controls.ts";

// The `copilot_show` contract (Phase 3 of `docs/plans/copilot/`) the daemon, the MCP tool and the
// dashboard share: what Copilot may open, point at or start, and what a dashboard reports back.
// Browser-safe: no `node:` imports. See `docs/copilot.md#showing-you-around`.

/**
 * The guided tours Copilot may start. The dashboard's own tour ids, restated here so the daemon can
 * validate them without importing the browser's tour catalog; `test/copilot-show.test.ts` fails
 * if one stops naming a tour.
 */
export const COPILOT_SHOW_TOURS = ["see-work", "library", "workflows", "setup", "residents"] as const;
export type CopilotShowTour = (typeof COPILOT_SHOW_TOURS)[number];

/**
 * The page elements Copilot may point at, by a stable id it can say. Each names the hash to open
 * first (absent: whatever page is showing, for title-bar chrome) and the guided-tour target that
 * already registers the element, so nothing new is marked up for Copilot. Append only: Copilot's
 * knowledge cites these ids. `test/copilot-show.test.ts` fails if a tour target is not declared.
 */
export const COPILOT_PAGE_TARGETS = {
  "dispatch-button": { route: "#/fleet", tourTarget: "see-work:dispatch", label: "the Dispatch button" },
  "line": { route: "#/fleet", tourTarget: "see-work:line", label: "the Line" },
  "board": { route: "#/fleet", tourTarget: "see-work:board", label: "the Board" },
  "settings-button": { route: null, tourTarget: "setup:settings-gear", label: "the Settings button" },
  "residents-button": { route: null, tourTarget: "residents:topbar-button", label: "the Residents button" },
  "residents-list": { route: "#/residents", tourTarget: "residents:rail", label: "the resident profiles" },
  "library": { route: "#/library", tourTarget: "library:library-page", label: "the Library" },
  "run-filters": { route: "#/runs", tourTarget: "workflows:run-filters", label: "the run filters" },
  "setup-checks": { route: "#/settings/setup", tourTarget: "setup:dependencies", label: "the Setup checks" },
  "trust-matrix": { route: "#/settings/trust", tourTarget: "setup:trust-matrix", label: "the Trust grants" },
} as const satisfies Record<string, { route: string | null; tourTarget: string; label: string }>;
export type CopilotPageTargetId = keyof typeof COPILOT_PAGE_TARGETS;

/** The prefix of a target that names one Settings control by its anchor: `settings:voice/mode`. */
export const COPILOT_SETTINGS_TARGET_PREFIX = "settings:";

const SETTINGS_ANCHORS = new Set(ALL_SETTINGS_CONTROLS.map((control) => control.anchor));

/** What a target id resolves to, or null when nothing registers it. */
export type CopilotShowTargetSpec =
  | { kind: "page"; id: CopilotPageTargetId; route: string | null; tourTarget: string; label: string }
  | { kind: "setting"; anchor: string; category: string; route: string; label: string };

export function copilotShowTarget(target: string): CopilotShowTargetSpec | null {
  if (Object.hasOwn(COPILOT_PAGE_TARGETS, target)) {
    const spec = COPILOT_PAGE_TARGETS[target as CopilotPageTargetId];
    return { kind: "page", id: target as CopilotPageTargetId, ...spec };
  }
  if (!target.startsWith(COPILOT_SETTINGS_TARGET_PREFIX)) return null;
  const anchor = target.slice(COPILOT_SETTINGS_TARGET_PREFIX.length);
  if (!SETTINGS_ANCHORS.has(anchor)) return null;
  const control = ALL_SETTINGS_CONTROLS.find((entry) => entry.anchor === anchor)!;
  return { kind: "setting", anchor, category: control.category, route: `#/settings/${control.category}`, label: control.label };
}

export function copilotShowTourKnown(tour: string): tour is CopilotShowTour {
  return (COPILOT_SHOW_TOURS as readonly string[]).includes(tour);
}

/** A dashboard hash Copilot may open: `#/` and a path, with an optional query. */
const ROUTE_PATTERN = /^#\/[A-Za-z0-9/_.~%:-]*(?:\?[A-Za-z0-9/_.~%:=&-]*)?$/;

/**
 * `POST /mcp/copilot/show`, the body of `copilot_show`: a screen to open, an element to point at,
 * or a tour to start. At least one is given. Ids are checked against the registries above by the
 * route, so an unknown one is answered (and shown to the person) rather than refused as malformed.
 */
export const CopilotShowFieldsSchema = z.object({
  route: z.string().max(300).regex(ROUTE_PATTERN, "a dashboard hash such as #/settings/voice").optional(),
  target: z.string().min(1).max(200).optional(),
  tour: z.string().min(1).max(64).optional(),
}).strict();
export const CopilotShowInputSchema = CopilotShowFieldsSchema.refine((input) => input.route !== undefined || input.target !== undefined || input.tour !== undefined, {
  message: "name a route, a target or a tour",
});
export type CopilotShowInput = z.infer<typeof CopilotShowInputSchema>;

/**
 * What a dashboard did with one request. `shown` highlighted the element, `navigated` only opened
 * the route, `tour_started` started the tour, and `not_found` found nothing to point at.
 */
export const COPILOT_SHOW_OUTCOMES = ["shown", "navigated", "tour_started", "not_found"] as const;
export type CopilotShowOutcome = (typeof COPILOT_SHOW_OUTCOMES)[number];

/** `POST /api/copilot/show/:requestId`: a dashboard window reports what it did. */
export const CopilotShowReportSchema = z.object({ outcome: z.enum(COPILOT_SHOW_OUTCOMES) }).strict();

/** The line the console shows, and Copilot is told, when nothing on the screen matches. */
export const COPILOT_SHOW_NOT_FOUND = "Copilot couldn't find that on this screen.";

/** How long the daemon waits for a dashboard window to report, in milliseconds. */
export const COPILOT_SHOW_REPORT_TIMEOUT_MS = 8_000;

/** The typed refusal of a tool a wake turn may not call (C10). */
export const COPILOT_WAKE_CANNOT_ACT = "copilot_wake_cannot_act";
