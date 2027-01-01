import type { Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { v2RunIsOpen } from "@shared/workflow-v2/lists.ts";
import {
  McpSubmitWorkSchema, V2_SUBMIT_LIMITS, V2FeedbackActionSchema, V2MembersActionSchema, V2RoundsActionSchema,
  V2SkipStepActionSchema, V2StartActionSchema, V2StopActionSchema, V2SubmitActionSchema,
} from "@shared/workflow-v2/requests.ts";
import { parseBody } from "../http-body.ts";
import { noteKeyFor, type Registry } from "../registry.ts";
import type { WorkflowEngineRouter } from "../workflow-engines/index.ts";
import type { WorkflowsV2 } from "./port.ts";
import type { BindingRow, RunRow } from "./store.ts";
import { submitWork } from "./submit.ts";

// V2's own routes: the session's tool, a run's page, and what you can do to a run. Bind, unbind
// and change a binding stay on the routes both engines share.

export interface V2RouteDeps {
  registry: Registry;
  v2: () => WorkflowsV2 | null;
  router: () => WorkflowEngineRouter | null;
  authed: (c: Context) => boolean;
}

const UNAVAILABLE = { error: "Workflows V2 is unavailable", code: "workflow_v2_unavailable" } as const;
const NO_RUN = { error: "No such workflow run", code: "workflow_not_found" } as const;
const refusal = (error: string) => ({ error, code: "workflow_v2_not_now" });

export function registerWorkflowV2Routes(app: Hono, deps: V2RouteDeps): void {
  const { registry, v2, router } = deps;

  app.post("/mcp/submit-work", bodyLimit({
    maxSize: V2_SUBMIT_LIMITS.bodyBytes,
    onError: (c) => c.json({ error: "This submission is too large. Attach files by path instead of pasting them." }, 413),
  }), async (c) => {
    if (!deps.authed(c)) return c.json({ error: "unauthorized" }, 401);
    const engine = v2();
    if (!engine) return c.json(UNAVAILABLE, 503);
    const parsed = await parseBody(c, McpSubmitWorkSchema);
    if (!parsed.ok) return parsed.res;
    const { env, sessionId, cwd, ...input } = parsed.data;
    const session = registry.findSessionByEnv(env, sessionId, cwd);
    if (!session || session.state === "exited") return c.json({ error: "no matching active session" }, 404);
    return c.json(await submitWork(engine.run, session, input, () =>
      router()?.ownership(noteKeyFor(session))?.state === "active"
        ? "This session's workflow is a V1 workflow, which doesn't take submissions here. Register your evidence with submit_workflow_evidence, then finish your turn. Nothing was saved."
        : "This session has no workflow, so there is nothing to submit to. Finish your work as usual. Nothing was saved."));
  });

  app.get("/api/workflows-v2/runs/:id", (c) => {
    const engine = v2();
    if (!engine) return c.json(UNAVAILABLE, 503);
    const details = engine.run.details(c.req.param("id"));
    return details ? c.json(details) : c.json(NO_RUN, 404);
  });

  // A stored diff or evidence item, by the key the run's details give it.
  app.get("/api/workflows-v2/runs/:id/files/:key", (c) => {
    const engine = v2();
    if (!engine) return c.json(UNAVAILABLE, 503);
    const file = engine.fileOf(c.req.param("id"), c.req.param("key"));
    if (!file) return c.json({ error: "This file isn't part of the run, or isn't kept any more.", code: "workflow_not_found" }, 404);
    c.header("Content-Type", file.mime.startsWith("image/") ? file.mime : "text/plain; charset=utf-8");
    c.header("X-Content-Type-Options", "nosniff");
    c.header("Content-Security-Policy", "default-src 'none'; sandbox");
    c.header("Cache-Control", "private, no-store");
    return c.body(Uint8Array.from(file.data).buffer);
  });

  app.post("/api/workflows-v2/bindings/:id/start", async (c) => {
    const parsed = await parseBody(c, V2StartActionSchema);
    if (!parsed.ok) return parsed.res;
    return onBinding(c, parsed.data.requestId, (engine, binding) => {
      if (engine.bound.ownedElsewhere(binding.noteKey)) return "This session has another workflow now. Unbind that one first.";
      if (engine.run.store.openRunOf(binding.id)) return "A review is already open for this session.";
      engine.run.startRound(binding, "operator", binding.pendingSubmission?.summary ?? BY_YOU);
      return null;
    });
  });

  app.post("/api/workflows-v2/runs/:id/submit", async (c) => {
    const parsed = await parseBody(c, V2SubmitActionSchema);
    if (!parsed.ok) return parsed.res;
    return onRun(c, parsed.data.requestId, (engine, run, binding) => {
      if (run.state !== "working") return "This run isn't waiting for changes, so there is nothing to submit now.";
      engine.run.startRound(binding, "operator", BY_YOU);
      return null;
    });
  });

  app.post("/api/workflows-v2/runs/:id/stop", async (c) => {
    const parsed = await parseBody(c, V2StopActionSchema);
    if (!parsed.ok) return parsed.res;
    return onRun(c, parsed.data.requestId, (engine, run) => {
      engine.run.stopRun(run.id, "You stopped it.");
      return null;
    });
  });

  app.post("/api/workflows-v2/runs/:id/skip-step", async (c) => {
    const parsed = await parseBody(c, V2SkipStepActionSchema);
    if (!parsed.ok) return parsed.res;
    return onRun(c, parsed.data.requestId, (engine, run) =>
      engine.run.skipStep(run) ? null : "This run isn't at a step, so there is nothing to skip.");
  });

  app.post("/api/workflows-v2/runs/:id/rounds", async (c) => {
    const parsed = await parseBody(c, V2RoundsActionSchema);
    if (!parsed.ok) return parsed.res;
    return onRun(c, parsed.data.requestId, (engine, run) => {
      engine.run.addRounds(run, parsed.data.rounds, parsed.data.note || null);
      return null;
    });
  });

  app.post("/api/workflows-v2/runs/:id/members", async (c) => {
    const parsed = await parseBody(c, V2MembersActionSchema);
    if (!parsed.ok) return parsed.res;
    return onRun(c, parsed.data.requestId, (engine, run) =>
      engine.run.setMember(run, parsed.data.nodeId, parsed.data.on) ? null : "This run has no such member.");
  });

  app.post("/api/workflows-v2/runs/:id/feedback", async (c) => {
    const parsed = await parseBody(c, V2FeedbackActionSchema);
    if (!parsed.ok) return parsed.res;
    return onRun(c, parsed.data.requestId, (engine, run) =>
      engine.run.setFeedback(run, parsed.data.nodeId, parsed.data.feedback || null) ? null : "This run has no such member.");
  });

  // Each action answers with the run as it is now. A request that comes twice, because its first
  // answer was lost, changes nothing the second time.

  type Act<Subject extends unknown[]> = (engine: WorkflowsV2, ...subject: Subject) => string | null;

  function onRun(c: Context, requestId: string, act: Act<[RunRow, BindingRow]>): Response {
    const engine = v2();
    if (!engine) return c.json(UNAVAILABLE, 503);
    const { store } = engine.run;
    const run = store.runs.get(c.req.param("id") ?? "");
    const binding = run && store.bindings.get(run.bindingId);
    if (!run || !binding) return c.json(NO_RUN, 404);
    if (!store.requested(binding.id, requestId)) {
      if (!v2RunIsOpen(run.state)) return c.json(refusal("This run is over."), 409);
      const refused = act(engine, run, binding);
      if (refused) return c.json(refusal(refused), 409);
      store.request(binding.id, run.id, requestId, engine.run.now());
    }
    return c.json(engine.run.details(run.id));
  }

  function onBinding(c: Context, requestId: string, act: Act<[BindingRow]>): Response {
    const engine = v2();
    if (!engine) return c.json(UNAVAILABLE, 503);
    const { store } = engine.run;
    const binding = store.bindings.get(c.req.param("id") ?? "");
    if (!binding || binding.state !== "active") return c.json({ error: "This workflow is no longer bound.", code: "workflow_not_found" }, 404);
    if (!store.requested(binding.id, requestId)) {
      const refused = act(engine, binding);
      if (refused) return c.json(refusal(refused), 409);
      store.request(binding.id, null, requestId, engine.run.now());
    }
    const run = store.latestRunOf(binding.id);
    return run ? c.json(engine.run.details(run.id)) : c.json(refusal("The review didn't start."), 409);
  }
}

const BY_YOU = "The operator submitted the work as it is now.";
