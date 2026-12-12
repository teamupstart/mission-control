import assert from "node:assert/strict";
import { readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, beforeEach, test } from "node:test";
import { Hono } from "hono";
import { tempDir } from "./temp-root.mjs";

// The routes behind `copilot_search_docs` and `copilot_read_doc` (docs/copilot.md#looking-things-up):
// ranking, paging, refusal of anything that is not a key in the index, the signed caller, and 404
// while the `copilot` preview is off. The index is built from this checkout's docs, as the build does.

const home = realpathSync(tempDir("mission-copilot-docs-"));
process.env.MISSION_HOME = home;
const indexPath = join(home, "docs-index.json");
process.env.MISSION_COPILOT_DOCS_INDEX = indexPath;

const { renderCopilotDocsIndex } = await import("../scripts/copilot-knowledge.ts");
writeFileSync(indexPath, JSON.stringify(renderCopilotDocsIndex()));

const { Registry } = await import("../src/server/registry.ts");
const { registerCopilotDocsRoutes } = await import("../src/server/copilot/routes.ts");
const { loadCopilotDocsIndex, resetCopilotDocsIndexForTests } = await import("../src/server/copilot/docs-index.ts");
const { COPILOT_DOC_PAGE_TOKENS, estimateCopilotTokens } = await import("../src/shared/copilot.ts");
const { COPILOT_FLAG_ID } = await import("../src/shared/feature-flag-registry.ts");
const db = await import("../src/server/db.ts");
const { ensureToken } = await import("../src/server/auth.ts");
const flags = await import("../src/server/feature-flags/index.ts");
const { mkTask } = await import("./helpers/session-fixture.ts");
const { seedResidentRun } = await import("./helpers/system-resident-run.ts");
const { maintainScoutSessionCredentials } = await import("../src/server/scouts/session-credentials.ts");
const { sessionScoutCredentialLocator } = await import("../src/server/scouts/submission-auth.ts");
const { sessionScoutCredentialPath } = await import("../src/shared/harness-runtime.mjs");

const registry = new Registry();
const app = new Hono();
registerCopilotDocsRoutes(app, registry);
const stopCredentials = maintainScoutSessionCredentials(registry);

after(() => {
  stopCredentials();
  db.closeDb();
  rmSync(home, { recursive: true, force: true });
});

const setFlag = (enabled: boolean) =>
  assert.equal(flags.applyFeatureFlagIntent({ kind: "flag", id: COPILOT_FLAG_ID, enabled }).ok, true);
beforeEach(() => setFlag(true));

/**
 * A live SDK session with a running task, and the signed credential its MCP bridge sends. With
 * `copilot` (the default) the task is Copilot's open resident run, the one caller the tools serve.
 */
function liveCaller(name: string, { copilot = true }: { copilot?: boolean } = {}): Record<string, string> {
  const session = registry.registerSdkSession({ id: `sdk:${name}`, agent: "claude", name, cwd: `/wt/${name}`, agentSessionId: `agent:${name}` });
  registry.upsertTask(mkTask({ id: `task-${name}`, sessionId: session.id, status: "running", worktreePath: session.cwd, ...(copilot ? { kind: "resident" as const } : {}) }));
  if (copilot) seedResidentRun(`task-${name}`);
  const path = sessionScoutCredentialPath(`session:${sessionScoutCredentialLocator(session.id)}`);
  const credential = readFileSync(path, "utf8").trim();
  return { "content-type": "application/json", "x-harness-token": ensureToken(), "x-mission-scout-credential": credential };
}

const caller = liveCaller("copilot-docs");
const post = (path: string, body: unknown, headers: Record<string, string> = caller) =>
  app.request(path, { method: "POST", headers, body: JSON.stringify(body) });
const search = async (query: string, limit?: number) => {
  const res = await post("/mcp/copilot/docs/search", { query, limit });
  assert.equal(res.status, 200, await res.clone().text());
  return ((await res.json()) as { matches: { key: string; title: string; excerpt: string }[] }).matches;
};

test("search ranks the section that answers each sample question among its first three", async () => {
  const samples: [string, string][] = [
    ["turn on voice", "docs/voice.md#turning-voice-on"],
    ["the daemon will not start, port 7317 already in use", "docs/troubleshooting.md#the-daemon-will-not-start-because-port-7317-is-already-in-use"],
    ["keep a resident asleep overnight with active hours", "docs/residents.md#active-hours"],
    ["hold a backlog item back from the autopilot", "docs/dispatch-and-backlog.md#hold-a-backlog-item-back"],
    ["start a guided tour", "docs/ui.md#guided-tours"],
  ];
  for (const [query, expected] of samples) {
    const keys = (await search(query)).map((match) => match.key);
    assert.ok(keys.slice(0, 3).includes(expected), `"${query}" ranked ${JSON.stringify(keys.slice(0, 3))}`);
  }
});

test("search returns at most eight matches, each with a key, a title and a short excerpt", async () => {
  const matches = await search("session");
  assert.equal(matches.length, 8);
  assert.equal((await search("session", 3)).length, 3);
  for (const match of matches) {
    assert.match(match.key, /^docs\/[a-z0-9-]+\.md#.+/);
    assert.ok(match.title.length > 0);
    assert.ok(match.excerpt.length <= 302, `${match.key} excerpt is ${match.excerpt.length} characters`);
  }
  assert.deepEqual(await search("the and of"), [], "a query of stop words matches nothing");
  assert.equal((await post("/mcp/copilot/docs/search", { query: "voice", limit: 9 })).status, 400);
  assert.equal((await post("/mcp/copilot/docs/search", { query: "" })).status, 400);
});

test("a read returns the whole section, subsections included, in pages of at most 6,000 tokens", async () => {
  const read = async (path: string, anchor: string, page?: number) =>
    post("/mcp/copilot/docs/read", { path, anchor, page });

  const short = await read("docs/voice.md", "turning-voice-on");
  assert.equal(short.status, 200);
  const one = (await short.json()) as { key: string; title: string; page: number; pages: number; text: string };
  assert.deepEqual([one.key, one.title, one.page, one.pages], ["docs/voice.md#turning-voice-on", "Turning voice on", 1, 1]);
  assert.match(one.text, /^## Turning voice on\n/);

  // The whole voice guide is many pages; together they are the section, in order, with nothing lost.
  const first = (await (await read("docs/voice.md", "voice-addressing")).json()) as { pages: number; text: string };
  assert.ok(first.pages > 2, `${first.pages} pages`);
  const pages = [first.text];
  for (let page = 2; page <= first.pages; page += 1) {
    const res = await read("docs/voice.md", "voice-addressing", page);
    assert.equal(res.status, 200);
    const body = (await res.json()) as { page: number; text: string };
    assert.equal(body.page, page);
    pages.push(body.text);
  }
  for (const text of pages) assert.ok(estimateCopilotTokens(text) <= COPILOT_DOC_PAGE_TOKENS);
  const whole = readFileSync(join(import.meta.dirname, "..", "docs", "voice.md"), "utf8");
  assert.equal(pages.join("\n").replace(/\s+/g, ""), whole.replace(/\s+/g, ""));
  assert.ok(pages.join("\n").includes("### Reference names"), "subsections are part of the section");

  const past = await read("docs/voice.md", "voice-addressing", first.pages + 1);
  assert.equal(past.status, 404);
  assert.equal(((await past.json()) as { error: string }).error, "no_such_page");
});

test("a key the index does not hold, a path traversal included, is refused", async () => {
  for (const [path, anchor] of [
    ["docs/voice.md", "no-such-heading"],
    ["docs/nope.md", "nope"],
    ["../../etc/passwd", "root"],
    ["docs/../package.json", "scripts"],
    ["/etc/hosts", "localhost"],
    ["docs/plans/copilot/plan.md", "contents"],
  ]) {
    const res = await post("/mcp/copilot/docs/read", { path, anchor });
    assert.equal(res.status, 404, `${path}#${anchor}`);
    assert.equal(((await res.json()) as { error: string }).error, "unknown_section");
  }
});

test("only a live registered session may look things up", async () => {
  const token = { "content-type": "application/json", "x-harness-token": ensureToken() };
  assert.equal((await post("/mcp/copilot/docs/search", { query: "voice" }, { "content-type": "application/json" })).status, 401);
  assert.equal((await post("/mcp/copilot/docs/search", { query: "voice" }, token)).status, 403, "the machine token alone is not a caller");
  assert.equal((await post("/mcp/copilot/docs/read", { path: "docs/voice.md", anchor: "turning-voice-on" }, token)).status, 403);
  assert.equal((await post("/mcp/copilot/docs/search", { query: "voice" }, { ...token, "x-mission-scout-credential": "forged" })).status, 403);
});

test("copilotCaller refuses every live session but Copilot's own", async () => {
  // An ordinary task's session, signed and live, is not Copilot.
  const plain = liveCaller("plain-session", { copilot: false });
  assert.equal((await post("/mcp/copilot/docs/search", { query: "voice" }, plain)).status, 403);
  // Nor is another resident's: Agent Shepherd is a built-in, but not a system resident.
  const session = registry.registerSdkSession({ id: "sdk:shepherd", agent: "claude", name: "shepherd", cwd: "/wt/shepherd", agentSessionId: "agent:shepherd" });
  registry.upsertTask(mkTask({ id: "task-shepherd", kind: "resident", sessionId: session.id, status: "running", worktreePath: session.cwd }));
  seedResidentRun("task-shepherd", "builtin:agent-shepherd");
  const credential = readFileSync(sessionScoutCredentialPath(`session:${sessionScoutCredentialLocator(session.id)}`), "utf8").trim();
  const shepherd = { "content-type": "application/json", "x-harness-token": ensureToken(), "x-mission-scout-credential": credential };
  assert.equal((await post("/mcp/copilot/docs/search", { query: "voice" }, shepherd)).status, 403);
  // Copilot's own session is served.
  assert.equal((await post("/mcp/copilot/docs/search", { query: "voice" })).status, 200);
});

test("both routes answer 404 while the copilot preview is off", async () => {
  setFlag(false);
  for (const [path, body] of [
    ["/mcp/copilot/docs/search", { query: "voice" }],
    ["/mcp/copilot/docs/read", { path: "docs/voice.md", anchor: "turning-voice-on" }],
  ] as const) {
    const res = await post(path, body);
    assert.equal(res.status, 404);
    assert.deepEqual(await res.json(), { error: "This feature is disabled.", feature: "copilot" });
  }
});

test("a missing index answers 503 rather than an empty search", async (t) => {
  const missing = join(home, "missing-index.json");
  process.env.MISSION_COPILOT_DOCS_INDEX = missing;
  t.after(() => {
    process.env.MISSION_COPILOT_DOCS_INDEX = indexPath;
    resetCopilotDocsIndexForTests();
  });
  assert.throws(() => loadCopilotDocsIndex(missing), /docs index is unavailable/);
  const res = await post("/mcp/copilot/docs/search", { query: "voice" });
  assert.equal(res.status, 503);
  assert.equal(((await res.json()) as { error: string }).error, "docs_index_unavailable");
});
