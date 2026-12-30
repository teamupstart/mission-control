import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, URL } from "node:url";
import { tempDir } from "./temp-root.mjs";

// The four standing-instruction routes.
//
// The through-line is that this feature can lie in exactly one direction that costs an
// operator anything: reporting that NOTHING will be sent when a block in fact will be. A
// marker saying "nothing" is the reason somebody stops looking, so every path in and out is
// canonicalized through `resolveRepoPath` and every refusal is loud.

const home = tempDir("mission-standing-http-");
process.env.HARNESS_HOME = home;

const { buildApp } = await import("../src/server/routes.ts");
const { ensureToken } = await import("../src/server/auth.ts");
const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
const { RESIDENT_STANDING_INSTRUCTIONS_FLAG_ID } = await import("../src/shared/feature-flag-registry.ts");
const { closeDb, openDb } = await import("../src/server/db.ts");
const { resolveRepoPath } = await import("../src/server/repos.ts");
const { STANDING_INSTRUCTIONS_HEADING } = await import("../src/server/instructions/compose.ts");
const { STANDING_INSTRUCTIONS_CONFLICT_CODE } = await import("../src/shared/protocol.ts");
const { HARNESS_CAPABILITIES } = await import("../src/shared/harness-capabilities.ts");
type SessionRuntime = import("../src/shared/types.ts").SessionRuntime;
const {
  STANDING_INSTRUCTIONS_MAX_KEY_LENGTH,
  STANDING_INSTRUCTIONS_MAX_LENGTH,
  STANDING_INSTRUCTIONS_MAX_REPOSITORIES,
} = await import("../src/shared/standing-instructions.ts");

type Registry = import("../src/server/registry.ts").Registry;
type ReviewManager = import("../src/server/reviews.ts").ReviewManager;
type TaskManager = import("../src/server/tasks.ts").TaskManager;
type QueueManager = import("../src/server/queue.ts").QueueManager;
type StandingInstructionsSnapshot =
  import("../src/server/db.ts").StandingInstructionsSnapshot;

after(() => {
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

const sessions = new Map<string, { id: string }>();
const snapshots = new Map<string, StandingInstructionsSnapshot>();
const registry = {
  getSession: (id: string) => sessions.get(id),
  standingInstructionsFor: (id: string) => snapshots.get(id) ?? null,
} as unknown as Registry;
const app = buildApp({
  registry,
  reviews: {} as unknown as ReviewManager,
  tasks: {} as unknown as TaskManager,
  queues: {} as unknown as QueueManager,
});

const HEADERS = { host: "127.0.0.1:7317", "content-type": "application/json" };

/** This checkout, and a package-level subdirectory of it. */
const CHECKOUT = fileURLToPath(new URL("..", import.meta.url)).replace(/\/$/, "");
const SUBDIR = fileURLToPath(new URL("../src/shared", import.meta.url)).replace(/\/$/, "");

beforeEach(() => {
  openDb().exec("DELETE FROM app_config");
  sessions.clear();
  snapshots.clear();
});

interface View {
  default: string;
  residents: string;
  repositories: Record<string, string>;
  etag: string;
}

async function view(): Promise<View> {
  const res = await app.request("/api/instructions", { headers: HEADERS });
  assert.equal(res.status, 200);
  return (await res.json()) as View;
}

async function put(body: unknown, headers: Record<string, string> = {}): Promise<Response> {
  return app.request("/api/instructions", {
    method: "PUT",
    headers: { ...HEADERS, ...headers },
    body: JSON.stringify(body),
  });
}

test("resident text is flag-gated, bounded, normalized and saved with the shared ETag", async () => {
  const before = await view();
  assert.equal(before.residents, "");
  assert.ok(applyFeatureFlagIntent({ kind: "flag", id: RESIDENT_STANDING_INSTRUCTIONS_FLAG_ID, enabled: false }).ok);
  assert.equal((await put({ expectedEtag: before.etag, residents: "resident note" })).status, 404);
  assert.ok(applyFeatureFlagIntent({ kind: "flag", id: RESIDENT_STANDING_INSTRUCTIONS_FLAG_ID, enabled: true }).ok);
  assert.equal((await put({
    expectedEtag: before.etag,
    residents: "x".repeat(STANDING_INSTRUCTIONS_MAX_LENGTH + 1),
  })).status, 400);
  assert.deepEqual(await view(), before);

  const saved = await put({ expectedEtag: before.etag, residents: "\nresident note\n" });
  assert.equal(saved.status, 200);
  const current = await view();
  assert.equal(current.residents, "resident note");
  assert.notEqual(current.etag, before.etag);
  assert.equal((await put({ expectedEtag: before.etag, default: "stale" })).status, 409);
  assert.equal((await put({ expectedEtag: current.etag, residents: "  \n" })).status, 200);
  assert.deepEqual(await view(), before);
});

test("a session-control caller can save the default but cannot edit resident instructions", async () => {
  assert.ok(applyFeatureFlagIntent({ kind: "flag", id: RESIDENT_STANDING_INSTRUCTIONS_FLAG_ID, enabled: true }).ok);
  const before = await view();
  const residentText = "Summarize the choices awaiting the operator.";
  assert.equal((await put({ expectedEtag: before.etag, residents: residentText })).status, 200);
  const saved = await view();
  assert.equal(saved.residents, residentText);

  const headers = { "x-harness-token": ensureToken() };
  const refused = await put({ expectedEtag: saved.etag, residents: "Session-authored text" }, headers);
  assert.equal(refused.status, 403);
  assert.deepEqual(await refused.json(), { error: "Only the operator can edit resident standing instructions." });
  assert.deepEqual(await view(), saved);

  const defaultText = "Preserve unrelated work.";
  assert.equal((await put({ expectedEtag: saved.etag, default: defaultText }, headers)).status, 200);
  const updated = await view();
  assert.equal(updated.default, defaultText);
  assert.equal(updated.residents, residentText);
});

test("both full-length standing instructions boxes fit the transport budget", async () => {
  assert.ok(applyFeatureFlagIntent({ kind: "flag", id: RESIDENT_STANDING_INSTRUCTIONS_FLAG_ID, enabled: true }).ok);
  const before = await view();
  const defaultText = "d".repeat(STANDING_INSTRUCTIONS_MAX_LENGTH);
  const residentText = "r".repeat(STANDING_INSTRUCTIONS_MAX_LENGTH);
  const patch = JSON.stringify({ expectedEtag: before.etag, default: defaultText, residents: residentText });

  // Pad with legal JSON whitespace to the largest escaped content size. This exercises the
  // second box's byte budget without creating hundreds of maximum-length paths on disk.
  const escapedRepositoryBytes =
    STANDING_INSTRUCTIONS_MAX_REPOSITORIES * (STANDING_INSTRUCTIONS_MAX_KEY_LENGTH + STANDING_INSTRUCTIONS_MAX_LENGTH) * 6;
  const escapedBoxBytes = STANDING_INSTRUCTIONS_MAX_LENGTH * 6;
  const response = await app.request("/api/instructions", {
    method: "PUT",
    headers: HEADERS,
    body: patch.padEnd(escapedRepositoryBytes + 2 * escapedBoxBytes),
  });
  assert.equal(response.status, 200);
  const stored = await view();
  assert.equal(stored.default, defaultText);
  assert.equal(stored.residents, residentText);
});

test("a stored repository key is the canonical repo-rooted PATH, never the repository root", async () => {
  // The trap this closes. `resolveRepoRoot` is lossy by design - `/repo/packages/web`
  // resolves to `/repo` - so storing `.repoRoot` would collapse a package-level rule onto the
  // monorepo, overwrite whatever was there, and make the longest-match behaviour the store
  // advertises impossible to configure at all.
  const before = await view();
  const res = await put({ expectedEtag: before.etag, repositories: { [SUBDIR]: "package rule" } });
  assert.equal(res.status, 200);

  const resolved = await resolveRepoPath(SUBDIR);
  assert.ok(resolved, "the fixture must resolve");
  assert.notEqual(resolved.path, resolved.repoRoot, "the fixture must be a SUBDIRECTORY");
  const stored = (await res.json()) as View;
  assert.deepEqual(Object.keys(stored.repositories), [resolved.path]);
  // And a linked worktree is re-rooted onto the main checkout it belongs to, so a throwaway
  // pool path never reaches durable config. This test file runs inside such a worktree.
  assert.equal(resolved.path.startsWith(resolved.repoRoot), true);
});

test("an unresolvable repository key is refused, and nothing is written", async () => {
  const before = await view();
  const res = await put({
    expectedEtag: before.etag,
    repositories: { "/definitely/not/a/repo/xyzzy": "rule" },
  });
  assert.equal(res.status, 400);
  assert.match(((await res.json()) as { error: string }).error, /not a git repository/);
  assert.deepEqual((await view()).repositories, {});
});

test("two spellings of one checkout in a single patch are refused rather than last-wins", async () => {
  const before = await view();
  const res = await put({
    expectedEtag: before.etag,
    repositories: { [CHECKOUT]: "one rule", [`${CHECKOUT}/`]: "a different rule" },
  });
  assert.equal(res.status, 400);
  assert.match(((await res.json()) as { error: string }).error, /listed twice/);
});

test("a stale expectedEtag is a 409 carrying the current view, and writes nothing", async () => {
  const first = await view();
  assert.equal((await put({ expectedEtag: first.etag, default: "machine rule" })).status, 200);

  const res = await put({ expectedEtag: first.etag, default: "clobbered" });
  assert.equal(res.status, 409);
  const body = (await res.json()) as { code: string; current: View };
  assert.equal(body.code, STANDING_INSTRUCTIONS_CONFLICT_CODE);
  assert.equal(body.current.default, "machine rule", "the conflict carries what is stored now");
  assert.equal((await view()).default, "machine rule");
});

test("an oversize body is a 413 before the schema ever sees it", async () => {
  const first = await view();
  const res = await put({ expectedEtag: first.etag, default: "x".repeat(20_000_000) });
  assert.equal(res.status, 413);
});

test("a multi-repository patch the schema accepts is not refused by the transport first", async () => {
  // The failure this closes: the body limit budgeted for ONE box and ONE key, while the
  // schema accepts up to STANDING_INSTRUCTIONS_MAX_REPOSITORIES of them. Eleven full-length
  // repositories is already enough to be rejected with 413 before the schema it satisfies is
  // ever consulted - the API saying yes and the transport saying no, with nothing in the
  // refusal to tell a caller which limit it hit.
  const first = await view();
  const repositories: Record<string, string> = {};
  // Eleven DISTINCT keys - package-level directories of this checkout, which is what a
  // monorepo's per-package rules look like and what `resolveRepoPath` preserves. Real paths,
  // because the route canonicalizes every key: a fixture that was merely long would clear the
  // transport and then be refused for an entirely different reason.
  for (const dir of [
    "src/shared",
    "src/server",
    "src/web",
    "test",
    "docs",
    "e2e",
    "scripts",
    "skills",
    "personas",
    "src/server/harness",
    "src/server/instructions",
  ]) {
    repositories[join(CHECKOUT, dir)] = "x".repeat(STANDING_INSTRUCTIONS_MAX_LENGTH);
  }
  const res = await put({
    expectedEtag: first.etag,
    default: "y".repeat(STANDING_INSTRUCTIONS_MAX_LENGTH),
    repositories,
  });
  assert.equal(res.status, 200, "a schema-valid patch is not a 413");
  const stored = (await res.json()) as View;
  assert.equal(stored.default.length, STANDING_INSTRUCTIONS_MAX_LENGTH);
  assert.equal(Object.keys(stored.repositories).length, 11);
});

test("the resolved route previews what a launch would send, for this exact pair", async () => {
  const first = await view();
  assert.equal(
    (await put({ expectedEtag: first.etag, repositories: { [CHECKOUT]: "never run E2E locally" } }))
      .status,
    200,
  );

  const res = await app.request(
    `/api/instructions/resolved?repoPath=${encodeURIComponent(SUBDIR)}&agent=claude&runtime=terminal`,
    { headers: HEADERS },
  );
  assert.equal(res.status, 200);
  const body = (await res.json()) as { text: string; mechanism: string; sources: unknown[] };
  // A SUBDIRECTORY of the configured checkout, previewed through the same canonicalization
  // and the same longest-match rule the launch uses.
  assert.equal(body.text, `${STANDING_INSTRUCTIONS_HEADING}\n\nnever run E2E locally`);
  // The mechanism is a property of the PAIR, not of the repository - the same text is a
  // system prompt here and on Pi, while Codex terminal uses turn-one prose.
  assert.equal(body.mechanism, "claude-append-system-prompt");

  const pi = await app.request(
    `/api/instructions/resolved?repoPath=${encodeURIComponent(CHECKOUT)}&agent=pi&runtime=terminal`,
    { headers: HEADERS },
  );
  assert.equal(((await pi.json()) as { mechanism: string }).mechanism, "pi-append-system-prompt");

  // Pi's managed runtime answers with the SAME mechanism, because it is the same one: the
  // driver hands `appendSystemPrompt` to the resource loader that `--append-system-prompt`
  // feeds on the terminal side. One operator instruction cannot be delivered two different
  // ways depending on which runtime a toggle happens to select.
  const piSdk = await app.request(
    `/api/instructions/resolved?repoPath=${encodeURIComponent(CHECKOUT)}&agent=pi&runtime=sdk`,
    { headers: HEADERS },
  );
  assert.equal(piSdk.status, 200);
  assert.equal(
    ((await piSdk.json()) as { mechanism: string }).mechanism,
    "pi-append-system-prompt",
  );
});

test("the resolved route refuses a missing repoPath, an unknown agent and an unoffered runtime", async () => {
  const ask = (query: string) =>
    app.request(`/api/instructions/resolved?${query}`, { headers: HEADERS });

  assert.equal((await ask("agent=claude&runtime=terminal")).status, 400);
  assert.equal(
    (await ask(`repoPath=${encodeURIComponent(CHECKOUT)}&agent=gpt&runtime=terminal`)).status,
    400,
  );
  // A runtime string this build has no word for at all. Named as the SCHEMA refusal it is:
  // the route rejects it before it ever asks whether the harness offers that runtime, so
  // this covers the parse and not the acceptance check.
  assert.equal(
    (await ask(`repoPath=${encodeURIComponent(CHECKOUT)}&agent=claude&runtime=rpc`)).status,
    400,
  );
  // The ACCEPTANCE check, which needs a runtime this build knows and a harness that does not
  // offer it - a pair no shipped harness can supply any more, since all three now declare
  // both. Driven by narrowing the capability for the length of the request, which is the
  // shape a build that dropped a driver would really have. Restored in `finally`, so a
  // failure here cannot leak a half-capable harness into the rest of the file.
  const capabilities = HARNESS_CAPABILITIES.pi as { runtimes: readonly SessionRuntime[] };
  const declared = capabilities.runtimes;
  try {
    capabilities.runtimes = ["terminal"];
    assert.equal(
      (await ask(`repoPath=${encodeURIComponent(CHECKOUT)}&agent=pi&runtime=sdk`)).status,
      400,
    );
  } finally {
    capabilities.runtimes = declared;
  }
  assert.equal(
    (await ask(`repoPath=/definitely/not/a/repo&agent=claude&runtime=terminal`)).status,
    400,
  );
});

test("a two-repo preview where only the SECOND repository has rules returns that block", async () => {
  // The preview has to answer for the whole manifest. Asking about only the repository the
  // operator picked would report that nothing will be sent while the launch sends the
  // secondary's rules.
  const first = await view();
  assert.equal(
    (await put({ expectedEtag: first.etag, repositories: { [CHECKOUT]: "the second rule" } }))
      .status,
    200,
  );
  const res = await app.request(
    `/api/instructions/resolved?repoPath=%2F&repoPath=${encodeURIComponent(CHECKOUT)}` +
      `&agent=claude&runtime=terminal`,
    { headers: HEADERS },
  );
  // `/` is not a repository, so a launch could not attach it - the refusal is the honest
  // answer, and it is loud. The point of the case is that the SECOND value is read at all.
  assert.equal(res.status, 400);

  const both = await app.request(
    `/api/instructions/resolved?repoPath=${encodeURIComponent(SUBDIR)}` +
      `&repoPath=${encodeURIComponent(CHECKOUT)}&agent=claude&runtime=terminal`,
    { headers: HEADERS },
  );
  assert.equal(both.status, 200);
  const body = (await both.json()) as { text: string; sources: { repoPath: string }[] };
  assert.equal(body.sources.length, 2, "both checkouts inherit the same key here");
  assert.match(body.text, /the second rule/);
});

test("the session route returns the repository task skill launch record when there is one", async () => {
  sessions.set("s2", { id: "s2" });
  const repoTaskSkills: import("../src/shared/standing-instructions.ts").RepoTaskSkillRecord = {
    included: [{ repo: "repo", kind: "ship", path: ".claude/skills/ship/SKILL.md", bytes: 5, truncated: false }],
    skipped: [{ repo: "other", kind: "ship", path: ".claude/skills/ship/SKILL.md", reason: "too-large" }],
  };
  snapshots.set("s2", { noteKey: "s2", text: "", mechanism: "none", sources: [], createdAt: 1, repoTaskSkills });
  const res = await app.request("/api/sessions/s2/standing-instructions", { headers: HEADERS });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { text: "", mechanism: "none", sources: [], repoTaskSkills });
});

test("the session route answers with what THAT session received, or 404", async () => {
  sessions.set("s1", { id: "s1" });
  assert.equal((await app.request("/api/sessions/s1/standing-instructions", { headers: HEADERS })).status, 404);
  assert.equal((await app.request("/api/sessions/nope/standing-instructions", { headers: HEADERS })).status, 404);

  snapshots.set("s1", {
    noteKey: "s1",
    text: "## Standing instructions for this repository\n\nnever force-push",
    mechanism: "claude-append-system-prompt",
    sources: [{ repoPath: "/ws/repo", matchedKey: "/ws/repo" }],
    createdAt: 1,
  });
  const res = await app.request("/api/sessions/s1/standing-instructions", { headers: HEADERS });
  assert.equal(res.status, 200);
  // The same shape the resolved route returns, deliberately: "what will be sent" and "what
  // was sent" render through one component and neither can acquire a field the other lacks.
  assert.deepEqual(await res.json(), {
    text: "## Standing instructions for this repository\n\nnever force-push",
    mechanism: "claude-append-system-prompt",
    sources: [{ repoPath: "/ws/repo", matchedKey: "/ws/repo" }],
  });
});
