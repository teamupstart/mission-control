import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { test } from "node:test";

const SERVER_ROOT = join(import.meta.dirname, "..", "src", "server");

/**
 * Every file outside `src/server/workflows/` that is still allowed to import V1's
 * `WorkflowManager` / `WorkflowStore` or reference V1's runtime tables directly.
 *
 * Keep this list short and explained. Every other server caller must ask `WorkflowEngineRouter`
 * or read the shared SQL views (`workflow_owners`, `workflow_open_runs`).
 */
const ALLOWED_DIRECT_V1_FILES = new Map<string, string>([
  [
    "workflow-engines/v1-adapter.ts",
    "V1's WorkflowEnginePort adapter (the sole bridge into WorkflowManager/WorkflowStore)",
  ],
  [
    "workflow-engines/catalog.ts",
    "Opens the Library's store with both engines' built-in workflows in it",
  ],
  [
    "workflow-engines/copy-to-v2.ts",
    "Copy to V2, which reads a V1 definition and creates the V2 one through the Library's own store",
  ],
  [
    "workflow-engines/routes.ts",
    "Routes that need both engines: Copy to V2 and the comparison",
  ],
  [
    "workflow-engines/comparison.ts",
    "V2 next to V1 in Settings, which reads both engines' run history",
  ],
  [
    "workflows-v2/library.ts",
    "V2's one door into V1's folder, held by the lint rule repository/workflow-engine-boundary",
  ],
  [
    "db.ts",
    "SQLite schema, migrations, and definitions of the shared workflow_owners/workflow_open_runs views",
  ],
  [
    "index.ts",
    "Daemon composition root that constructs WorkflowManager and wraps it in WorkflowEngineRouter",
  ],
  [
    "routes.ts",
    "RouteDeps.workflows backward-compatibility adapter for existing V1 tests and V1 route registration",
  ],
  [
    "delivery-ledgers.ts",
    "V1 workflow_deliveries retention pruning",
  ],
  [
    "settings-backups/catalogs.ts",
    "Settings backup capture for shared workflow definitions and V1 catalogs",
  ],
  [
    "settings-backups/restore.ts",
    "Settings backup restore for shared workflow definitions and V1 catalogs",
  ],
  [
    "settings-backups/service.ts",
    "Settings backup service holding WorkflowStore for catalog capture/restore",
  ],
  [
    "telemetry/workflow-actions.ts",
    "V1 workflow action telemetry middleware",
  ],
]);

const FORBIDDEN_V1_IMPORT =
  /\b(?:WorkflowManager|WorkflowStore)\b/;

const FORBIDDEN_V1_TABLES =
  /\b(?:workflow_bindings|workflow_runs|workflow_deliveries|workflow_submissions|workflow_node_attempts)\b/;

function walkTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkTsFiles(full));
    } else if (entry.name.endsWith(".ts") || entry.name.endsWith(".tsx")) {
      out.push(full);
    }
  }
  return out;
}

/**
 * Strips single-line `//` and block comments while keeping string and template literals intact
 * so SQL queries inside template strings are still scanned, while prose comments do not trigger
 * false positives.
 */
function stripComments(source: string): string {
  let result = "";
  let i = 0;
  let quote: string | null = null;
  while (i < source.length) {
    const ch = source[i]!;
    const next = source[i + 1];
    if (quote) {
      result += ch;
      if (ch === "\\" && i + 1 < source.length) {
        result += source[i + 1]!;
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i++;
      continue;
    }
    if (ch === "'" || ch === "\"" || ch === "`") {
      quote = ch;
      result += ch;
      i++;
      continue;
    }
    if (ch === "/" && next === "/") {
      while (i < source.length && source[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < source.length && !(source[i] === "*" && source[i + 1] === "/")) {
        if (source[i] === "\n") result += "\n";
        i++;
      }
      i += 2;
      continue;
    }
    result += ch;
    i++;
  }
  return result;
}

test("only the documented allowlist imports WorkflowManager/WorkflowStore or queries V1 runtime tables", () => {
  const unexpected: string[] = [];
  const observedAllowed = new Set<string>();

  for (const file of walkTsFiles(SERVER_ROOT)) {
    const rel = relative(SERVER_ROOT, file).replaceAll("\\", "/");
    if (rel.startsWith("workflows/")) continue;

    const code = stripComments(readFileSync(file, "utf8"));
    const lines = code.split("\n");
    const hits: string[] = [];
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      if (FORBIDDEN_V1_IMPORT.test(line) || FORBIDDEN_V1_TABLES.test(line)) {
        hits.push(`L${i + 1}: ${line.trim()}`);
      }
    }
    if (hits.length === 0) continue;

    if (ALLOWED_DIRECT_V1_FILES.has(rel)) {
      observedAllowed.add(rel);
    } else {
      unexpected.push(`${rel}\n  ${hits.slice(0, 5).join("\n  ")}`);
    }
  }

  assert.deepEqual(
    unexpected,
    [],
    `Unexpected direct V1 workflow references outside the allowlist:\n${unexpected.join("\n")}`,
  );

  // Keep the allowlist honest: every listed file must still actually have a match.
  const staleAllowlist = [...ALLOWED_DIRECT_V1_FILES.keys()].filter(
    (rel) => !observedAllowed.has(rel),
  );
  assert.deepEqual(
    staleAllowlist,
    [],
    `Stale entries in ALLOWED_DIRECT_V1_FILES can be removed: ${staleAllowlist.join(", ")}`,
  );
});

test("WorkflowEngineRouter and V1WorkflowEngineAdapter depend only on the port with no import cycle", () => {
  const routerSrc = stripComments(readFileSync(join(SERVER_ROOT, "workflow-engines/router.ts"), "utf8"));
  const adapterSrc = stripComments(readFileSync(join(SERVER_ROOT, "workflow-engines/v1-adapter.ts"), "utf8"));

  assert.equal(/v1-adapter/.test(routerSrc), false, "router.ts must not import v1-adapter.ts");
  assert.equal(/V1WorkflowEngineAdapter/.test(routerSrc), false, "router.ts must not reference V1WorkflowEngineAdapter");
  assert.equal(/plans\/publication/.test(routerSrc), false, "router.ts must not import plans/publication.ts");
  assert.equal(/\.\/router/.test(adapterSrc), false, "v1-adapter.ts must not import router.ts");
  assert.equal(/v1ManagerFromRouter/.test(adapterSrc), false, "v1-adapter.ts must not export v1ManagerFromRouter");

  const planPubSrc = stripComments(readFileSync(join(SERVER_ROOT, "plans/publication.ts"), "utf8"));
  assert.equal(/workflowOwnerEngine/.test(planPubSrc), false, "plans/publication.ts must not branch on engine name");
  assert.equal(/localPlanServices/.test(planPubSrc), false, "plans/publication.ts must not keep a hidden WeakMap");
  assert.equal(/defaultV1LocalPlanStore/.test(planPubSrc), false, "plans/publication.ts must not fall back to V1's store");

  const compatSrc = stripComments(readFileSync(join(SERVER_ROOT, "workflow-engines/compat.ts"), "utf8"));
  assert.equal(/WORKFLOW_LIKE_KEYS/.test(compatSrc), false, "compat.ts must not detect legacy objects via a key list");
  assert.equal(/resolveWorkflowQuery/.test(compatSrc), false, "compat.ts must not build a duplicate query surface");
  assert.equal(/createLegacyV1Port/.test(compatSrc), false, "compat.ts must not carry a lossy test-double port in src/");
  assert.equal(/LegacyWorkflowLike/.test(compatSrc), false, "compat.ts must not widen production signatures with LegacyWorkflowLike");

  const transferStoreSrc = stripComments(readFileSync(join(SERVER_ROOT, "session-transfers/store.ts"), "utf8"));
  assert.equal(/defineProperty/.test(transferStoreSrc), false, "session-transfers/store.ts must not attach a legacy facts.bindings getter");
});
