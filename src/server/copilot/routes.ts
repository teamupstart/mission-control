import { randomUUID } from "node:crypto";
import type { Context, Hono } from "hono";
import { COPILOT_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { CopilotReadDocInputSchema, CopilotSearchDocsInputSchema } from "@shared/copilot.ts";
import {
  COPILOT_PAGE_TARGETS,
  COPILOT_SHOW_NOT_FOUND,
  COPILOT_SHOW_REPORT_TIMEOUT_MS,
  COPILOT_SHOW_TOURS,
  COPILOT_WAKE_CANNOT_ACT,
  CopilotShowInputSchema,
  CopilotShowReportSchema,
  copilotShowTarget,
  copilotShowTourKnown,
  type CopilotShowOutcome,
} from "@shared/copilot-show.ts";
import { checkToken } from "../auth.ts";
import { requireFeature } from "../feature-flags/index.ts";
import { parseBody } from "../http-body.ts";
import type { Registry } from "../registry.ts";
import { sessionControlCallerRefusal } from "../session-control.ts";
import { copilotCaller } from "./caller.ts";
import { CopilotDocsIndexUnavailable, readDocSection, searchDocs } from "./docs-index.ts";
import { copilotWakeTurn } from "./tool-gate.ts";

/**
 * The read-only docs lookup behind `copilot_search_docs` and `copilot_read_doc`, behind the
 * `copilot` preview: 404 `{ error: "This feature is disabled.", feature: "copilot" }` while it is
 * off.
 *
 * The caller is Copilot's own live run, resolved from the signed credential by `copilotCaller`
 * (C3 in `docs/plans/copilot/phased-plan.md`), never a body field: any other session is refused.
 */
export function registerCopilotDocsRoutes(app: Hono, registry: Registry): void {
  const gate = requireFeature(COPILOT_FLAG_ID);

  app.post("/mcp/copilot/docs/search", gate, async (c) => {
    const refused = refuseCaller(c, registry);
    if (refused) return refused;
    const parsed = await parseBody(c, CopilotSearchDocsInputSchema);
    if (!parsed.ok) return parsed.res;
    return answer(c, () => c.json({ matches: searchDocs(parsed.data.query, parsed.data.limit) }));
  });

  app.post("/mcp/copilot/docs/read", gate, async (c) => {
    const refused = refuseCaller(c, registry);
    if (refused) return refused;
    const parsed = await parseBody(c, CopilotReadDocInputSchema);
    if (!parsed.ok) return parsed.res;
    const { path, anchor, page } = parsed.data;
    return answer(c, () => {
      const result = readDocSection(path, anchor, page ?? 1);
      return result.ok ? c.json(result.page) : c.json({ error: result.error, message: result.message }, 404);
    });
  });
}

function refuseCaller(c: Context, registry: Registry, what = "read the docs through these tools"): Response | null {
  if (!checkToken(c.req.header("x-harness-token"))) return c.json({ error: "unauthorized" }, 401);
  if (!copilotCaller(c, registry)) {
    return c.json({ error: `Only Copilot's own live session can ${what}.` }, 403);
  }
  return null;
}

/**
 * The dashboard windows' reports, one waiter per `copilot_show` request. In memory: a request
 * lives only for the few seconds its tool call waits, and a daemon restart ends the call anyway.
 */
export class CopilotShowReports {
  private readonly waiting = new Map<string, (outcome: CopilotShowOutcome) => void>();

  /** Wait for the first window's report on `requestId`, or null after `timeoutMs`. */
  wait(requestId: string, timeoutMs: number): Promise<CopilotShowOutcome | null> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.waiting.delete(requestId);
        resolve(null);
      }, timeoutMs);
      timer.unref?.();
      this.waiting.set(requestId, (outcome) => {
        clearTimeout(timer);
        this.waiting.delete(requestId);
        resolve(outcome);
      });
    });
  }

  /** Settle a request with a window's report. False when nothing waits on it: it timed out, or another window reported first. */
  report(requestId: string, outcome: CopilotShowOutcome): boolean {
    const settle = this.waiting.get(requestId);
    if (!settle) return false;
    settle(outcome);
    return true;
  }
}

/** What Copilot is told for each outcome, so it can say it to the person accurately. */
function showMessage(outcome: CopilotShowOutcome | null, label: string | null): string {
  switch (outcome) {
    case "shown": return `The dashboard opened it and pointed at ${label ?? "it"}.`;
    case "navigated": return "The dashboard opened that screen.";
    case "tour_started": return "The dashboard started the tour.";
    case "not_found": return `${COPILOT_SHOW_NOT_FOUND} Tell the person where to find it instead.`;
    case null: return "No dashboard window answered, so nothing was shown. The person may not have Mission Control open; tell them where to find it instead.";
  }
}

/**
 * `copilot_show` (C9 in `docs/plans/copilot/phased-plan.md`), behind the `copilot` preview. Only
 * Copilot's own live run may call it, and only on a human turn: the tool gate refuses a wake turn
 * first, and this route checks again at call time. The daemon publishes the request to every
 * dashboard window, which opens the console, opens the route, then points at the target or starts
 * the tour, and the first window to report settles the call. A target or tour nothing registers is
 * answered 404 and still shown to the person as the not-found line, so they see what was tried.
 */
export function registerCopilotShowRoutes(app: Hono, registry: Registry, reports = new CopilotShowReports()): void {
  const gate = requireFeature(COPILOT_FLAG_ID);

  app.post("/mcp/copilot/show", gate, async (c) => {
    const refused = refuseCaller(c, registry, "show the person around the dashboard");
    if (refused) return refused;
    if (copilotWakeTurn(c, registry)) {
      return c.json({ code: COPILOT_WAKE_CANNOT_ACT, error: "Copilot may not show anything on a wake turn: a wake only suggests." }, 403);
    }
    const parsed = await parseBody(c, CopilotShowInputSchema);
    if (!parsed.ok) return parsed.res;
    const { route, target, tour } = parsed.data;
    const spec = target === undefined ? null : copilotShowTarget(target);
    const requestId = randomUUID();
    const unknownTarget = target !== undefined && !spec;
    const unknownTour = tour !== undefined && !copilotShowTourKnown(tour);
    if (unknownTarget || unknownTour) {
      registry.emitCopilotShow({ type: "copilot_show", requestId, route: null, target: target ?? null, tour: tour ?? null, unknown: true });
      return c.json({
        error: unknownTarget ? "unknown_target" : "unknown_tour",
        outcome: "not_found",
        message: `${COPILOT_SHOW_NOT_FOUND} ${unknownTarget
          ? `No element is registered as "${target}". Targets are ${Object.keys(COPILOT_PAGE_TARGETS).join(", ")}, or settings:<anchor> for one Settings control.`
          : `No tour is called "${tour}". Tours are ${COPILOT_SHOW_TOURS.join(", ")}.`}`,
      }, 404);
    }
    const waiting = reports.wait(requestId, COPILOT_SHOW_REPORT_TIMEOUT_MS);
    registry.emitCopilotShow({ type: "copilot_show", requestId, route: route ?? null, target: target ?? null, tour: tour ?? null, unknown: false });
    const outcome = await waiting;
    return c.json({ outcome: outcome ?? "no_window", message: showMessage(outcome, spec?.label ?? null) });
  });

  // A dashboard window reports what it did. Operator only: an agent never settles its own request.
  app.post("/api/copilot/show/:requestId", gate, async (c) => {
    if (sessionControlCallerRefusal(c) !== null) return c.json({ error: "Only a dashboard window can report this." }, 403);
    const parsed = await parseBody(c, CopilotShowReportSchema);
    if (!parsed.ok) return parsed.res;
    return c.json({ settled: reports.report(c.req.param("requestId"), parsed.data.outcome) });
  });
}

function answer(c: Context, read: () => Response): Response {
  try {
    return read();
  } catch (error) {
    if (error instanceof CopilotDocsIndexUnavailable) return c.json({ error: "docs_index_unavailable", message: error.message }, 503);
    throw error;
  }
}
