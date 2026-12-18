// `GET /dispatch/catalog/:name` through the real route handler: the slug ledger it keeps under
// `dispatch.catalog.slugs` is read, written and reused across requests, so a slug an item once held
// is never reissued. A stub Persona source stands in for the registry and its list changes between calls.
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { after, test } from "node:test";
import { EventParser } from "../src/cli/daemon-stream.ts";
import { runCli } from "../src/cli/index.ts";
import { SessionListSchema, SessionStreamEventSchema } from "../src/shared/home-dispatch-sessions.ts";
import { HARNESS_MODEL_CATALOG } from "../src/shared/model.ts";
import { meta, mkSession, mkTaskSummary } from "./helpers/session-fixture.ts";
import { tempDir } from "./temp-root.mjs";

// Above the imports: `openDb` refuses a state dir this file did not name.
const home = tempDir("mission-home-dispatch-catalog-");
process.env.MISSION_HOME = home;

const { buildApp } = await import("../src/server/routes.ts");
const { Registry } = await import("../src/server/registry.ts");
const { ReviewManager } = await import("../src/server/reviews.ts");
const { QueueManager } = await import("../src/server/queue.ts");
const { TaskManager } = await import("./helpers/task-manager-fixture.ts");
const { closeDb, getAppConfig } = await import("../src/server/db.ts");
const { ensureToken } = await import("../src/server/auth.ts");
const { HarnessModelCatalogService } = await import("../src/server/harness/model-catalog-service.ts");
const flags = await import("../src/server/feature-flags/index.ts");
const { APP_CONFIG_ENTRIES } = await import("../src/shared/app-config-entries.ts");
const { identityTag } = await import("../src/shared/home-dispatch-catalog.ts");

after(() => {
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

let personas: Array<{ id: string; name: string; builtin?: boolean }> = [];
const discovered = { id: "gpt-6.2-sol", label: "GPT-6.2-Sol" };
let probes = 0;
const registry = new Registry();
const app = buildApp({
  registry,
  reviews: new ReviewManager(registry),
  tasks: new TaskManager(registry),
  queues: new QueueManager(registry),
  // Only `list()` is read by the catalog route.
  personas: { list: () => personas } as never,
  modelCatalogs: new HarnessModelCatalogService({
    specs: {
      claude: { shipped: HARNESS_MODEL_CATALOG.claude, discover: null },
      codex: {
        shipped: HARNESS_MODEL_CATALOG.codex,
        discover: async () => {
          probes++;
          return {
            ok: true,
            choices: HARNESS_MODEL_CATALOG.codex.map((model) => model.id === discovered.id ? { ...model, label: discovered.label } : model),
          };
        },
      },
      pi: { shipped: HARNESS_MODEL_CATALOG.pi, discover: null },
      gemini: { shipped: HARNESS_MODEL_CATALOG.gemini, discover: null },
      factory: { shipped: HARNESS_MODEL_CATALOG.factory, discover: null },
    },
  }),
});
const headers = { host: "127.0.0.1:7317", "x-harness-token": ensureToken() };
const cliHeaders = { ...headers, "x-harness-surface": "cli" };

async function listPersonas(): Promise<Array<{ slug: string; id: string }>> {
  const res = await app.request("/dispatch/catalog/personas", { headers });
  assert.equal(res.status, 200);
  const body = (await res.json()) as { personas: Array<{ slug: string; id: string }> };
  return body.personas.map(({ slug, id }) => ({ slug, id }));
}
const stored = () => getAppConfig(APP_CONFIG_ENTRIES.dispatchCatalogSlugs);

/** Each test turns on the flag it needs, so either runs alone under a name filter. */
function enableHeadlessMode(): void {
  const result = flags.applyFeatureFlagIntent({ kind: "flag", id: "headless-mode", enabled: true });
  assert.equal(result.ok, true);
}

async function retiredOf(): Promise<string[]> {
  const res = await app.request("/dispatch/catalog/personas", { headers });
  return ((await res.json()) as { retired?: string[] }).retired ?? [];
}

test("the catalog route stores the slugs it hands out and never reissues a removed item's slug", async () => {
  enableHeadlessMode();
  assert.equal(stored(), undefined, "nothing is stored before the first request");

  // 1. One persona alone takes the plain slug, and the route records it by identity.
  personas = [{ id: "persona-a", name: "Release Captain" }];
  assert.deepEqual(await listPersonas(), [{ slug: "release-captain", id: "persona-a" }]);
  assert.deepEqual(stored(), { personas: { "persona-a": "release-captain" } });

  // 2. A second persona with the same name is added: the first keeps its slug, the new one is tagged.
  personas = [...personas, { id: "persona-b", name: "Release Captain" }];
  const slugB = `release-captain-${identityTag("persona-b")}`;
  assert.deepEqual(await listPersonas(), [
    { slug: "release-captain", id: "persona-a" },
    { slug: slugB, id: "persona-b" },
  ]);
  assert.deepEqual(stored(), { personas: { "persona-a": "release-captain", "persona-b": slugB } });

  // 3. The first is removed. The survivor keeps its slug, the ledger still holds the removed item's,
  //    and a third item with the same name cannot take it.
  personas = [{ id: "persona-b", name: "Release Captain" }];
  assert.deepEqual(await listPersonas(), [{ slug: slugB, id: "persona-b" }]);
  assert.equal((stored() as { personas: Record<string, string> }).personas["persona-a"], "release-captain", "a removed item's slug stays recorded");

  personas = [...personas, { id: "persona-c", name: "Release Captain" }];
  const slugC = `release-captain-${identityTag("persona-c")}`;
  assert.deepEqual(await listPersonas(), [
    { slug: slugB, id: "persona-b" },
    { slug: slugC, id: "persona-c" },
  ], "release-captain is retired, so the new item is tagged");
  assert.deepEqual(stored(), { personas: { "persona-a": "release-captain", "persona-b": slugB, "persona-c": slugC } });
});

test("a ledger already stored is read: the slug it records wins over a fresh allocation", async () => {
  enableHeadlessMode();
  const { setAppConfig } = await import("../src/server/db.ts");
  setAppConfig(APP_CONFIG_ENTRIES.dispatchCatalogSlugs, { personas: { "persona-z": "chosen-earlier" } });
  personas = [{ id: "persona-z", name: "Something Else Now" }];
  assert.deepEqual(await listPersonas(), [{ slug: "chosen-earlier", id: "persona-z" }]);
});

test("a slug whose item left the catalog is reported as retired, so a client can refuse it", async () => {
  enableHeadlessMode();
  const { setAppConfig } = await import("../src/server/db.ts");
  setAppConfig(APP_CONFIG_ENTRIES.dispatchCatalogSlugs, { personas: { "persona-old": "audit" }, workflows: { "wf-1": "kept" } });
  personas = [{ id: "persona-new", name: "Audit" }];
  const listed = await listPersonas();
  assert.deepEqual(listed, [{ slug: `audit-${identityTag("persona-new")}`, id: "persona-new" }]);
  assert.deepEqual(await retiredOf(), ["audit"]);
  // Storing this catalog's new slug leaves every other catalog's recorded slugs as they were.
  assert.deepEqual((stored() as { workflows: Record<string, string> }).workflows, { "wf-1": "kept" });
});

test("mctl get models and mctl ls agree on discovered and shipped model labels, including open watches", async () => {
  enableHeadlessMode();
  registry.sessionList = () => [
    mkSession({
      id: "reported", name: "reported", task: mkTaskSummary({ id: "t-reported", kind: "ship" }), agent: "codex", configuredModel: "gpt-6.2-astra",
      meta: meta({ modelId: discovered.id, model: "GPT-6.2 Sol" }),
    }),
    mkSession({ id: "configured", name: "configured", task: mkTaskSummary({ id: "t-configured", kind: "ship" }), agent: "codex", configuredModel: discovered.id, meta: null }),
    mkSession({ id: "shipped", name: "shipped", task: mkTaskSummary({ id: "t-shipped", kind: "ship" }), agent: "codex", configuredModel: "gpt-6.2-astra", meta: null }),
  ];
  const call = async (args: string[]): Promise<string> => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runCli(args, {
      stdout: (line) => out.push(line),
      stderr: (line) => err.push(line),
      env: {},
      cwd: home,
      stdinIsTty: false,
      fetch: async (url) => app.request(url, { headers: cliHeaders }),
    });
    assert.equal(code, 0, err.join(""));
    return out.join("");
  };

  assert.match(await call(["ls"]), /^reported\s+.*\sGPT-6\.2 Sol\s/m);
  assert.equal(probes, 0, "listing sessions does not start discovery");
  const stream = await app.request("/dispatch/sessions/stream", { headers: cliHeaders });
  assert.equal(stream.status, 200);
  const reader = stream.body!.getReader();
  const decoder = new TextDecoder();
  const parser = new EventParser();
  const frames: string[] = [];
  const next = async () => {
    while (frames.length === 0) {
      const { done, value } = await reader.read();
      assert.equal(done, false, "the watch should publish the label change after discovery");
      frames.push(...parser.push(decoder.decode(value, { stream: true })));
    }
    return SessionStreamEventSchema.parse(JSON.parse(frames.shift()!));
  };
  const deadline = setTimeout(() => void reader.cancel(), 3_000);
  try {
    const snapshot = await next();
    assert.ok(snapshot.type === "snapshot");
    assert.equal(snapshot.sessions.find((row) => row.sessionId === "reported")?.model, "GPT-6.2 Sol");
    assert.equal(probes, 0, "opening the watch does not start discovery");

    const catalog = await call(["get", "models"]);
    assert.match(catalog, /gpt-6\.2-sol\s+GPT-6\.2-Sol/);
    assert.match(catalog, /gpt-6\.2-astra\s+GPT-6\.2 Astra/);
    const rows = await call(["ls"]);
    assert.match(rows, /^reported\s+.*\sGPT-6\.2-Sol\s/m);
    assert.match(rows, /^configured\s+.*\sGPT-6\.2-Sol\s/m);
    assert.match(rows, /^shipped\s+.*\sGPT-6\.2 Astra\s/m);

    // Only discovery ran between frames. No registry event woke the watch.
    const updates = [await next(), await next()];
    assert.deepEqual(new Map(updates.map((update) => {
      assert.ok(update.type === "upsert");
      return [update.session.sessionId, update.session.model];
    })), new Map([
      ["configured", discovered.label], ["reported", discovered.label],
    ]));
  } finally {
    clearTimeout(deadline);
    await reader.cancel();
  }
});

test("mctl ls preserves the reported model name when the harness reports no model ID", async () => {
  enableHeadlessMode();
  registry.sessionList = () => [
    mkSession({
      id: "reported-name", agent: "codex", configuredModel: "gpt-6.2-astra",
      meta: meta({ modelId: null, model: "Reported Model" }),
    }),
    mkSession({
      id: "reported-id", agent: "codex", configuredModel: "gpt-6.2-astra",
      meta: meta({ modelId: "gpt-9-switched", model: null }),
    }),
  ];
  const res = await app.request("/dispatch/sessions", { headers: cliHeaders });
  assert.equal(res.status, 200);
  const { sessions } = SessionListSchema.parse(await res.json());
  assert.equal(sessions.find((row) => row.sessionId === "reported-name")?.model, "Reported Model");
  assert.equal(sessions.find((row) => row.sessionId === "reported-id")?.model, "GPT-9 Switched");
});
