import type { Context, Hono } from "hono";
import { OUTCOME_LEDGER_FLAG_ID } from "@shared/outcome-ledger.ts";
import { requireFeature } from "../feature-flags/index.ts";
import { getTaskOutcome, listLessons, listTaskOutcomes, OutcomeLedgerQueryError } from "./read.ts";

/**
 * The ledger's read-only loopback routes, behind the `outcome-ledger` preview: 404
 * `{ error: "This feature is disabled.", feature: "outcome-ledger" }` while it is off. Thin
 * wrappers over the read module FR-05 calls in process, so both answer identically. An invalid
 * query is 400 with the shared schema's message. See `docs/outcome-ledger.md#routes`.
 */
export function registerOutcomeLedgerRoutes(app: Hono): void {
  const gate = requireFeature(OUTCOME_LEDGER_FLAG_ID);

  app.get("/api/outcomes", gate, (c) => answer(c, () => listTaskOutcomes(c.req.query())));

  app.get("/api/outcomes/:id", gate, (c) => {
    const outcome = getTaskOutcome(c.req.param("id"));
    return outcome ? c.json({ outcome }) : c.json({ error: "no such outcome" }, 404);
  });

  app.get("/api/lessons", gate, (c) => answer(c, () => listLessons(c.req.query())));
}

function answer(c: Context, read: () => object) {
  try {
    return c.json(read());
  } catch (err) {
    if (err instanceof OutcomeLedgerQueryError) return c.json({ error: err.message }, 400);
    throw err;
  }
}
