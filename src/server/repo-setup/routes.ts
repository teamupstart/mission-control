import type { Hono } from "hono";
import { REPO_SETUP_FLAG_ID, RepoSetupChoiceRequestSchema, RepoSetupQuerySchema } from "@shared/repo-setup.ts";
import { requireFeature } from "../feature-flags/index.ts";
import { parseBody } from "../http-body.ts";
import { trustedLoopbackJsonRequest } from "../loopback.ts";
import type { Registry } from "../registry.ts";
import { answerRepoSetupChoice } from "./choice.ts";
import { listRepoSetupNever, repoSetupView } from "./state.ts";

/**
 * The dashboard's repository setup routes (`docs/repo-setup.md`), all behind the `repo-setup`
 * preview: 404 `{ feature: "repo-setup" }` while it is off.
 *
 * - `GET /api/repos/setup?repo=<root>`: the repository's `RepoSetupView`.
 * - `POST /api/repos/setup` `{ repoRoot, choice }`: record Not now, Never or Ask again.
 * - `GET /api/repos/setup/never`: every repository marked Never, for Settings > Dispatch.
 *
 * Registered before `/api/repos/:x` routes could capture `setup`.
 */
export function registerRepoSetupRoutes(app: Hono, registry: Pick<Registry, "emitRepoSetupChanged">): void {
  const gate = requireFeature(REPO_SETUP_FLAG_ID);
  app.get("/api/repos/setup/never", gate, (c) => c.json(listRepoSetupNever()));
  app.get("/api/repos/setup", gate, async (c) => {
    const query = RepoSetupQuerySchema.safeParse(c.req.query());
    if (!query.success) return c.json({ error: "repo must be an absolute path" }, 400);
    return c.json(await repoSetupView(query.data.repo));
  });
  app.post("/api/repos/setup", gate, async (c) => {
    // A browser write: a cross-site simple request (text/plain, or a foreign Origin) is refused
    // before the body is read, as the sibling dashboard writes do.
    if (!trustedLoopbackJsonRequest(c)) return c.json({ ok: false, error: "forbidden" }, 403);
    const parsed = await parseBody(c, RepoSetupChoiceRequestSchema);
    if (!parsed.ok) return parsed.res;
    const result = await answerRepoSetupChoice(parsed.data.repoRoot, parsed.data.choice, (root) => registry.emitRepoSetupChanged(root));
    return c.json(result.body, result.status);
  });
}
