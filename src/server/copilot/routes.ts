import { randomUUID } from "node:crypto";
import type { Context, Hono } from "hono";
import { ACHIEVEMENTS_FLAG_ID, COPILOT_FLAG_ID } from "@shared/feature-flag-registry.ts";
import {
  CopilotFeatureUseSchema,
  CopilotForgetSchema,
  CopilotReadDocInputSchema,
  CopilotRecordLearningInputSchema,
  CopilotSearchDocsInputSchema,
  CopilotTipActionSchema,
} from "@shared/copilot.ts";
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
import { CopilotDaemonEnvironmentInputSchema } from "@shared/copilot-environment.ts";
import { CopilotSettingsPatchSchema, type CopilotSettingsPatch } from "@shared/resident-overrides.ts";
import { checkToken } from "../auth.ts";
import { requireFeature } from "../feature-flags/index.ts";
import { parseBody } from "../http-body.ts";
import type { Registry } from "../registry.ts";
import { sessionControlCallerRefusal } from "../session-control.ts";
import { copilotCaller, type CopilotCaller } from "./caller.ts";
import { CopilotDocsIndexUnavailable, readDocSection, searchDocs } from "./docs-index.ts";
import { readCopilotDaemonEnvironment } from "./environment.ts";
import type { CopilotMemory, CopilotRecordOutcome } from "./memory.ts";
import { copilotProgress } from "./settings.ts";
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

/**
 * Copilot's memory (Phase 4, `docs/copilot.md#memory`), behind the `copilot` preview.
 *
 * Copilot's own tools, through `copilotCaller` (C3): `copilot_get_learner` reads the learner
 * record, `copilot_record_learning` writes one entry, and `copilot_get_achievements` reads the
 * person's progress, behind the `achievements` preview too. A wake turn may record only the
 * `pendingTip` rewrite: the wake can only rewrite a tip.
 *
 * The dashboard's routes, for the operator alone (any agent or session is refused): What Copilot
 * knows about you, Forget, the tip card's buttons, and the feature uses only a window sees.
 */
export function registerCopilotMemoryRoutes(app: Hono, registry: Registry, memory: CopilotMemory | undefined): void {
  const gate = requireFeature(COPILOT_FLAG_ID);
  const unavailable = (c: Context) => c.json({ error: "Copilot's memory is unavailable" }, 503);
  const outcome = (c: Context, result: CopilotRecordOutcome) =>
    result.ok ? c.json({ ok: true, message: result.message }) : c.json({ error: result.error }, result.status);

  app.post("/mcp/copilot/learning/read", gate, (c) => {
    const refused = refuseCaller(c, registry, "read Copilot's learner record");
    if (refused) return refused;
    if (!memory) return unavailable(c);
    return c.json(memory.view());
  });

  app.post("/mcp/copilot/learning", gate, async (c) => {
    const refused = refuseCaller(c, registry, "record what the person has learned");
    if (refused) return refused;
    if (!memory) return unavailable(c);
    const parsed = await parseBody(c, CopilotRecordLearningInputSchema);
    if (!parsed.ok) return parsed.res;
    if (parsed.data.kind !== "pendingTip" && copilotWakeTurn(c, registry)) {
      return c.json({
        code: COPILOT_WAKE_CANNOT_ACT,
        error: "On a wake turn Copilot may only rewrite the pending tip (kind pendingTip). Record lessons and preferences when the person talks to you.",
      }, 403);
    }
    return outcome(c, memory.record(parsed.data));
  });

  app.post("/mcp/copilot/progress", gate, requireFeature(ACHIEVEMENTS_FLAG_ID), (c) => {
    const refused = refuseCaller(c, registry, "read the person's progress");
    if (refused) return refused;
    const progress = copilotProgress();
    if (!progress) return c.json({ error: "The person has switched this off in Settings." }, 404);
    return c.json(progress);
  });

  const operatorOnly = (c: Context): Response | null =>
    sessionControlCallerRefusal(c) !== null ? c.json({ error: "Only the person's own dashboard can do this." }, 403) : null;

  app.get("/api/copilot/learner", gate, (c) => operatorOnly(c) ?? (memory ? c.json(memory.view()) : unavailable(c)));

  app.post("/api/copilot/learner/forget", gate, async (c) => {
    const refused = operatorOnly(c);
    if (refused) return refused;
    if (!memory) return unavailable(c);
    const parsed = await parseBody(c, CopilotForgetSchema);
    if (!parsed.ok) return parsed.res;
    return outcome(c, memory.forget(parsed.data.kind, parsed.data.id));
  });

  app.post("/api/copilot/tips/:ruleId", gate, async (c) => {
    const refused = operatorOnly(c);
    if (refused) return refused;
    if (!memory) return unavailable(c);
    const parsed = await parseBody(c, CopilotTipActionSchema);
    if (!parsed.ok) return parsed.res;
    return outcome(c, memory.tipAction(c.req.param("ruleId"), parsed.data.action));
  });

  app.post("/api/copilot/feature-use", gate, async (c) => {
    const refused = operatorOnly(c);
    if (refused) return refused;
    if (!memory) return unavailable(c);
    const parsed = await parseBody(c, CopilotFeatureUseSchema);
    if (!parsed.ok) return parsed.res;
    memory.noteUses([parsed.data.feature]);
    return c.body(null, 204);
  });
}

/** What a self-edit answers: the change was saved and a restart arranged, or why not. */
/** `saved` marks the one partial outcome: the overrides were written, but the restart could not be arranged. */
export type CopilotSelfEditOutcome = { ok: true; message: string } | { ok: false; status: 400 | 404 | 409 | 503; error: string; saved?: true };

/**
 * `update_copilot_settings` (Phase 5, `docs/copilot.md#changing-its-own-settings`), behind the
 * `copilot` preview. Only Copilot's own live run may call it, and only on a human turn: the tool
 * gate refuses a wake turn first, and this route checks again at call time, so a wake can never
 * change Copilot's settings or restart it. The body is strict: only the daily wake, tips, the
 * teaching level and active hours. `selfEdit` writes the overrides through the operator's own
 * override path and arranges Restart on new profile for the end of this turn.
 */
export function registerCopilotSettingsRoutes(
  app: Hono,
  registry: Registry,
  selfEdit: ((caller: CopilotCaller, patch: CopilotSettingsPatch) => Promise<CopilotSelfEditOutcome>) | undefined,
): void {
  app.post("/mcp/copilot/settings", requireFeature(COPILOT_FLAG_ID), async (c) => {
    const refused = refuseCaller(c, registry, "change Copilot's settings");
    if (refused) return refused;
    if (copilotWakeTurn(c, registry)) {
      return c.json({
        code: COPILOT_WAKE_CANNOT_ACT,
        error: "Copilot may not change its own settings on a wake turn: a wake only suggests. Only the person's own message can change them.",
      }, 403);
    }
    const parsed = await parseBody(c, CopilotSettingsPatchSchema);
    if (!parsed.ok) return parsed.res;
    if (!selfEdit) return c.json({ error: "Copilot's settings cannot be changed right now." }, 503);
    // Checked again after the body is read: the run may have ended (a restart) or a wake may have
    // claimed the turn while the request was still arriving.
    const caller = copilotCaller(c, registry);
    if (!caller) return c.json({ error: "Only Copilot's own live session can change Copilot's settings." }, 403);
    if (copilotWakeTurn(c, registry)) {
      return c.json({
        code: COPILOT_WAKE_CANNOT_ACT,
        error: "Copilot may not change its own settings on a wake turn: a wake only suggests. Only the person's own message can change them.",
      }, 403);
    }
    const outcome = await selfEdit(caller, parsed.data);
    if (outcome.ok) return c.json({ ok: true, message: outcome.message });
    return c.json({ error: outcome.error, ...(outcome.saved ? { saved: true } : {}) }, outcome.status);
  });
}

/**
 * `copilot_get_daemon_environment` (`docs/copilot.md#reading-the-daemon-environment`), behind the
 * `copilot` flag alone (D3). Only Copilot's own live run may call it, and only on a human turn:
 * the tool gate refuses a wake turn first, and this route checks again before and after reading
 * the body so daemon paths and host identifiers never leave the machine on a wake turn.
 */
export function registerCopilotEnvironmentRoutes(
  app: Hono,
  registry: Registry,
  readEnvironment = readCopilotDaemonEnvironment,
): void {
  app.post("/mcp/copilot/environment", requireFeature(COPILOT_FLAG_ID), async (c) => {
    const refused = refuseCaller(c, registry, "read the daemon environment");
    if (refused) return refused;
    if (copilotWakeTurn(c, registry)) {
      return c.json({
        code: COPILOT_WAKE_CANNOT_ACT,
        error: "Copilot may not inspect the daemon environment on a wake turn: a wake only suggests.",
      }, 403);
    }
    const parsed = await parseBody(c, CopilotDaemonEnvironmentInputSchema);
    if (!parsed.ok) return parsed.res;
    if (!copilotCaller(c, registry)) {
      return c.json({ error: "Only Copilot's own live session can read the daemon environment." }, 403);
    }
    if (copilotWakeTurn(c, registry)) {
      return c.json({
        code: COPILOT_WAKE_CANNOT_ACT,
        error: "Copilot may not inspect the daemon environment on a wake turn: a wake only suggests.",
      }, 403);
    }
    return c.json(readEnvironment());
  });
}
