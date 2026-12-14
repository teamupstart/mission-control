import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "./temp-root.mjs";
import { fileURLToPath, URL } from "node:url";
import { buildApp } from "../src/server/routes.ts";
import { mainRepoRoot } from "../src/server/util/git.ts";
import type { Registry } from "../src/server/registry.ts";
import type { ReviewManager } from "../src/server/reviews.ts";
import type { TaskManager } from "../src/server/tasks.ts";
import type { QueueManager } from "../src/server/queue.ts";

// The /api/repos/resolve handler reads none of the managers (it just shells out to git),
// so minimal stubs keep this hermetic, like health.test.ts. It backs the Foreman allowlist
// picker: a typed path is canonicalized to a repo root or refused before it's trusted.
const registry = {} as unknown as Registry;
const reviews = {} as unknown as ReviewManager;
const tasks = {} as unknown as TaskManager;
const queues = {} as unknown as QueueManager;
const app = buildApp({ registry, reviews, tasks, queues });

const HEADERS = { host: "127.0.0.1:7317", "content-type": "application/json" };

async function resolve(path: unknown): Promise<Response> {
  return app.request("/api/repos/resolve", {
    method: "POST",
    headers: HEADERS,
    body: JSON.stringify({ path }),
  });
}

test("resolves a real repo path to a canonical git root", async () => {
  // This test file lives inside the repo, so its parent tree is a git checkout.
  const repoDir = fileURLToPath(new URL("..", import.meta.url));
  const res = await resolve(repoDir);
  assert.equal(res.status, 200);
  const body = (await res.json()) as { repoRoot: string; path: string };
  assert.equal(typeof body.repoRoot, "string");
  assert.ok(body.repoRoot.length > 0, "a resolved root should be a non-empty path");
  assert.equal(body.repoRoot, mainRepoRoot(repoDir));
  assert.equal(body.path, body.repoRoot, "an entry at the root stays repo-wide");
});

test("an unanswered second rev-parse returns a retryable repository check error", async () => {
  const bin = join(tempDir("vanishing-git-"), "git");
  // Answer the root probe with real Git, then leave no executable for the subpath probe.
  writeFileSync(bin, '#!/bin/sh\ngit "$@" || exit 1\nrm "$0"\n', { mode: 0o755 });
  const previous = process.env.MISSION_GIT_BIN;
  process.env.MISSION_GIT_BIN = bin;
  try {
    const res = await resolve(fileURLToPath(new URL("../src/shared", import.meta.url)));
    assert.equal(existsSync(bin), false);
    assert.equal(res.status, 503);
    const { error } = await res.json();
    assert.match(error, /repository check did not finish/i);
    assert.match(error, /try again/i);
  } finally {
    if (previous === undefined) delete process.env.MISSION_GIT_BIN;
    else process.env.MISSION_GIT_BIN = previous;
  }
});

test("rejects a path that isn't a git repository", async () => {
  const res = await resolve("/definitely/not/a/repo/xyzzy");
  assert.equal(res.status, 400);
  const body = (await res.json()) as { error: string; reason?: string };
  assert.match(body.error, /not a git repository/);
  // The stable code callers branch on, so a reworded sentence cannot change what they do.
  assert.equal(body.reason, "not-a-repository");
});

test("rejects a missing/blank path at the schema", async () => {
  assert.equal((await resolve(undefined)).status, 400);
  assert.equal((await resolve("")).status, 400);
});

test("the loopback guard applies here too", async () => {
  const res = await app.request("/api/repos/resolve", {
    method: "POST",
    headers: { host: "evil.example.com", "content-type": "application/json" },
    body: JSON.stringify({ path: "/tmp" }),
  });
  assert.equal(res.status, 403);
});

test("a subdirectory resolves to the repository AND back to itself", async () => {
  // The route answers two questions, because resolving to a repository throws away the
  // subdirectory - and a caller configuring a per-package check command needs it back.
  // Without `path`, `/repo/packages/web` typed into Settings is stored as `/repo` and the
  // documented subdirectory override is unreachable from the UI.
  const repoDir = fileURLToPath(new URL("..", import.meta.url));
  const subDir = fileURLToPath(new URL("../src/shared", import.meta.url)).replace(/\/$/, "");
  const res = await resolve(subDir);
  assert.equal(res.status, 200);
  const body = (await res.json()) as { repoRoot: string; path: string };
  // Compare with the owner read from Git metadata, not a second HTTP request whose
  // failed Git discovery could supply an error body as this case's expected value.
  // The root request and its canonical path are covered independently above.
  assert.equal(body.repoRoot, mainRepoRoot(repoDir));
  // ...and the path is the subdirectory, expressed AGAINST that repository rather than
  // against whichever tree the caller stood in. That distinction is what this assertion is
  // really for: this suite often runs from a linked worktree under `~/.treehouse/`, where a
  // bare realpath answers with a path that is not inside the resolved main root at all, and
  // a caller comparing the two by prefix would discard the subdirectory as "outside".
  assert.ok(body.path.endsWith("/src/shared"), `expected a src/shared path, got ${body.path}`);
  assert.ok(
    body.path.startsWith(`${body.repoRoot}/`),
    `${body.path} should sit inside ${body.repoRoot}`,
  );
});
