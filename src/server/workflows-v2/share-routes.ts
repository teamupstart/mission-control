import type { Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { WORKFLOWS_V2_FLAG_ID } from "@shared/feature-flag-registry.ts";
import {
  ImportWorkflowSchema, PreviewWorkflowImportSchema, readShare, shareFileName, shareHeaderProblem, type WorkflowShare,
} from "@shared/workflow-v2/share.ts";
import { WORKFLOW_BODY_MAX_BYTES } from "@shared/workflow.ts";
import { featureEnabled } from "../feature-flags/index.ts";
import { parseBody } from "../http-body.ts";
import { exportShare, importShare, planShare, readyModels, type ShareDeps } from "./share.ts";

// Export a V2 workflow as a file, look at what is in one, and add it.

/** A file of the largest size an export makes, and what travels with it. */
const limit = bodyLimit({
  maxSize: WORKFLOW_BODY_MAX_BYTES + 64 * 1_024,
  onError: (c) => c.json({ error: "This file is too large to be a workflow.", code: "workflow_file_too_large" }, 413),
});

export function registerWorkflowShareRoutes(app: Hono, deps: () => ShareDeps | null): void {
  const unavailable = (c: Context): Response => c.json({ error: "Workflow manager unavailable" }, 503);

  app.get("/api/workflows/:id/share", (c) => {
    const library = deps();
    if (!library) return unavailable(c);
    const asked = c.req.query("version");
    const version = asked === undefined ? null : Number(asked);
    if (version !== null && (!Number.isSafeInteger(version) || version < 1)) {
      return c.json({ error: "version must be a positive integer" }, 400);
    }
    const exported = exportShare(library, c.req.param("id"), version);
    if (!exported.ok) return c.json({ error: exported.message, code: "workflow_not_exported" }, exported.status);
    c.header("Content-Disposition", `attachment; filename="${shareFileName(exported.share.workflow.name)}"`);
    c.header("Cache-Control", "private, no-store");
    return c.json(exported.share);
  });

  app.post("/api/workflows/import/preview", limit, async (c) => {
    const parsed = await parseBody(c, PreviewWorkflowImportSchema);
    if (!parsed.ok) return parsed.res;
    const library = deps();
    if (!library) return unavailable(c);
    const file = read(c, parsed.data.file);
    if (file instanceof Response) return file;
    await readyModels(library, file);
    return c.json(planShare(library, file, parsed.data.file).preview);
  });

  app.post("/api/workflows/import", limit, async (c) => {
    const parsed = await parseBody(c, ImportWorkflowSchema);
    if (!parsed.ok) return parsed.res;
    const library = deps();
    if (!library) return unavailable(c);
    const file = read(c, parsed.data.file);
    if (file instanceof Response) return file;
    await readyModels(library, file);
    const result = importShare(library, file, parsed.data);
    switch (result.status) {
      case "imported":
        return c.json(result.imported, 201);
      case "changed":
        return c.json({
          error: "Something here changed since you looked, so nothing was added. This is what would happen now.",
          code: "workflow_import_changed", preview: result.preview,
        }, 409);
      case "blocked":
        return c.json({ error: result.preview.problems[0], code: "workflow_import_blocked", preview: result.preview }, 409);
      case "not_offered":
        return c.json({ error: "One of these Personas can't be given file access by this import. Nothing was added.", code: "workflow_import_access" }, 400);
    }
  });

  /** The file, or the answer that says why it can't be read. */
  function read(c: Context, raw: unknown): WorkflowShare | Response {
    const header = shareHeaderProblem(raw);
    if (header) return c.json({ error: header.message, code: header.code }, 400);
    if (!featureEnabled(WORKFLOWS_V2_FLAG_ID)) {
      return c.json({ error: "Turn on Workflows V2 in Settings > Feature flags to import a V2 workflow.", code: "workflow_engine_off" }, 403);
    }
    const file = readShare(raw);
    return file.ok ? file.share : c.json({ error: file.refusal.message, code: file.refusal.code }, 400);
  }
}
