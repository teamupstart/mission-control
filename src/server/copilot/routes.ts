import type { Context, Hono } from "hono";
import { COPILOT_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { CopilotReadDocInputSchema, CopilotSearchDocsInputSchema } from "@shared/copilot.ts";
import { SCOUT_SUBMISSION_CREDENTIAL_HEADER } from "@shared/harness-runtime.mjs";
import { checkToken } from "../auth.ts";
import { requireFeature } from "../feature-flags/index.ts";
import { parseBody } from "../http-body.ts";
import type { Registry } from "../registry.ts";
import { sessionControlCaller } from "../session-control.ts";
import { CopilotDocsIndexUnavailable, readDocSection, searchDocs } from "./docs-index.ts";

/**
 * The read-only docs lookup behind `copilot_search_docs` and `copilot_read_doc`, behind the
 * `copilot` preview: 404 `{ error: "This feature is disabled.", feature: "copilot" }` while it is
 * off.
 *
 * The caller is the live session its signed Registry credential names, never a body field. Phase 2
 * narrows that to Copilot's own run (`copilotCaller`, C3 in `docs/plans/copilot/phased-plan.md`);
 * until then no task kind is given these tools.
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

function refuseCaller(c: Context, registry: Registry): Response | null {
  if (!checkToken(c.req.header("x-harness-token"))) return c.json({ error: "unauthorized" }, 401);
  if (!sessionControlCaller(registry, c.req.header(SCOUT_SUBMISSION_CREDENTIAL_HEADER))) {
    return c.json({ error: "Only a live session Mission Control registered can read the docs." }, 403);
  }
  return null;
}

function answer(c: Context, read: () => Response): Response {
  try {
    return read();
  } catch (error) {
    if (error instanceof CopilotDocsIndexUnavailable) return c.json({ error: "docs_index_unavailable", message: error.message }, 503);
    throw error;
  }
}
