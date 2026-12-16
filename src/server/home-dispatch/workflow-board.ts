import type { Handler } from "hono";
import { z } from "zod";

import { workflowRunBoard } from "@shared/workflow-run-board.ts";
import { CommandArtifactReadError } from "../workflows/command-artifacts.ts";
import type { HomeDispatchHandler } from "./stub.ts";

/**
 * The workflow board the Herdr app's workflow pane draws, as a view model a client reads with the
 * token (`GET /dispatch/workflow-runs/:id/board`), and the end of a step's retained command
 * output (`GET /dispatch/workflow-runs/:id/attempts/:attemptId/tail`). Both are reads: what the
 * person does with a run goes through the dashboard's own `/api/workflow-runs/:id/*` routes.
 */

const NOT_FOUND = { error: "no such workflow run", code: "workflow_run_not_found" } as const;
const UNAVAILABLE = { error: "Workflow manager unavailable" } as const;

export const workflowBoardHandler: HomeDispatchHandler = (deps): Handler => (c) => {
  const manager = deps.workflows;
  if (!manager) return c.json(UNAVAILABLE, 503);
  const found = manager.run(c.req.param("id") ?? "");
  if (found.kind === "corrupt") return c.json({ error: "workflow run data is malformed", code: "workflow_run_corrupt" }, 500);
  if (found.kind !== "found") return c.json(NOT_FOUND, 404);
  return c.json(workflowRunBoard(found.detail));
};

/** How many lines a tail may ask for: enough to see why a check failed, not a whole log. */
export const TAIL_LINES = { default: 40, max: 200 } as const;

const TailQuerySchema = z.object({
  artifact: z.string().min(1).max(500),
  lines: z.coerce.number().int().min(1).max(TAIL_LINES.max).default(TAIL_LINES.default),
});

export const workflowStepTailHandler: HomeDispatchHandler = (deps): Handler => (c) => {
  const manager = deps.workflows;
  if (!manager) return c.json(UNAVAILABLE, 503);
  const query = TailQuerySchema.safeParse(c.req.query());
  if (!query.success) return c.json({ error: "invalid query" }, 400);
  try {
    const tail = manager.readCommandOutputTail({
      runId: c.req.param("id") ?? "",
      attemptId: c.req.param("attemptId") ?? "",
      artifactId: query.data.artifact,
      lines: query.data.lines,
    });
    return tail ? c.json(tail) : c.json({ error: "Command output service unavailable" }, 503);
  } catch (error) {
    const known = error instanceof CommandArtifactReadError ? error : null;
    return c.json({
      error: known?.message ?? "Retained Command output could not be read",
      code: known?.code ?? "command_output_failed",
    }, (known?.status ?? 409) as 400 | 404 | 409 | 410);
  }
};
