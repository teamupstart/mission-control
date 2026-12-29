import assert from "node:assert/strict";
import test from "node:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { GitHubQuota, asGitHubComponent, transientRetryAt } from "../src/server/github/quota.ts";
import { tempDir } from "./temp-root.mjs";

const graphql = ["api", "graphql"];
const rest = ["api", "repos/acme/repo"];
const env = { GH_TOKEN: "fixture-token-never-print" };
const denied = (stderr: string) => ({ stdout: "", stderr, code: 1 });
const ok = () => ({ stdout: "{}", stderr: "", code: 0 });

test("GitHub quota ignores echoed names in permanent CLI and GraphQL failures", async () => {
  const message = "Could not resolve to a Repository with the name 'acme/rate-limit-svc'";
  const tracker = new GitHubQuota();
  for (const error of [
    denied("gh: " + message),
    { ...ok(), stdout: JSON.stringify({ errors: [{ type: "NOT_FOUND", message }] }) },
    denied("No pull requests found for branch 'fix/RATE_LIMITED'"),
    denied('could not add label "secondary rate limit": label not found'),
    denied("gh: could not find label 'HTTP 429'"),
    denied("HTTP 403: Forbidden for https://github.com/acme/rate-limit-svc"),
  ]) {
    const result = await tracker.execute("inspector", graphql, env, async () => error, denied);
    assert.equal(result.transient, undefined);
    assert.equal(tracker.pause(graphql, env), undefined);
  }
});

test("GitHub quota recognizes explicit CLI and GraphQL limits without HTTP headers", async () => {
  for (const error of [
    denied("gh: API rate limit already exceeded for user ID 1"),
    { ...ok(), stdout: JSON.stringify({ errors: [{ type: "RATE_LIMITED", message: "Try again later" }] }) },
  ]) {
    const tracker = new GitHubQuota();
    const result = await tracker.execute("inspector", graphql, env, async () => error, denied);
    assert.equal(result.transient?.kind, "primary");
    assert.equal(tracker.pause(graphql, env)?.kind, "primary");
  }
});

test("GitHub quota shares primary resets only within a credential, host and resource", async t => {
  const tracker = new GitHubQuota();
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const reset = Math.ceil(now / 1000) + 600;
  let calls = 0;
  const limited = await tracker.execute("inspector", graphql, env, async args => {
    calls++;
    assert.ok(args.includes("--include"));
    return { ...ok(), stdout: `HTTP/2.0 200 OK\r\nX-RateLimit-Reset: ${reset}\r\nX-RateLimit-Remaining: 0\r\n\r\n`
      + JSON.stringify({ errors: [{ type: "RATE_LIMITED", message: "API rate limit already exceeded" }] }) };
  }, denied);
  assert.deepEqual(limited.transient, { kind: "primary", skipped: false, retryAt: reset * 1000 });
  const invoke = async () => { calls++; return ok(); };
  for (const component of ["stacking", "capture", "cost", "task-sources", "pr-poll"] as const) {
    const result = await tracker.execute(component, component === "task-sources" ? ["issue", "list"] : graphql, env, invoke, denied);
    assert.deepEqual(result.transient, { kind: "primary", skipped: true, retryAt: reset * 1000 });
  }
  assert.equal(calls, 1);
  await tracker.execute("cost", graphql, { GH_TOKEN: "other" }, invoke, denied);
  await tracker.execute("task-sources", ["issue", "list", "--repo", "enterprise.test/acme/repo"], env, invoke, denied);
  await tracker.execute("inspector", rest, env, invoke, denied);
  assert.equal(calls, 4);
  now = reset * 1000;
  await tracker.execute("capture", graphql, env, invoke, denied);
  assert.equal(calls, 5);
});

test("GitHub quota respects cross-resource secondary Retry-After, strips headers and never replays a write", async t => {
  const tracker = new GitHubQuota();
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  let writes = 0;
  const response = await tracker.execute("inspector", [...rest, "--method", "POST"], env, async () => {
    writes++;
    return { ...denied("gh: secondary rate limit (HTTP 403)"),
      stdout: "HTTP/2.0 403 Forbidden\nRetry-After: 33\nX-RateLimit-Remaining: 140\nX-RateLimit-Reset: 2147483647\n\n{}" };
  }, denied);
  assert.equal(response.stdout, "{}");
  assert.equal(tracker.pause(graphql, env)?.retryAt, now + 33_000);
  assert.equal(tracker.pause(rest, env)?.kind, "secondary");
  now += 33_000;
  assert.equal(tracker.pause(graphql, env), undefined);
  assert.equal(writes, 1);
});

test("GitHub quota keeps network failures local and permissions permanent, with bounded fallback", async () => {
  const tracker = new GitHubQuota();
  for (const error of ["TLS handshake timeout", "connection reset by peer", "read ECONNRESET", "Bad Gateway (HTTP 502)"]) {
    const result = await tracker.execute("capture", graphql, env, async () => denied(error), denied);
    assert.deepEqual(result.transient, { kind: "network" });
    assert.equal(tracker.pause(graphql, env), undefined);
    assert.equal(transientRetryAt(result.transient!, 0, 100), 30_000);
  }
  for (const error of ["Resource not accessible (HTTP 403)", "Bad credentials (HTTP 401)", "Validation Failed (HTTP 422)"]) {
    const result = await tracker.execute("inspector", rest, env, async () => denied(error), denied);
    assert.equal(result.transient, undefined);
  }
  const start = Date.now();
  await tracker.execute("task-sources", ["issue", "list"], env, async () => denied("HTTP 429"), denied);
  const until = tracker.pause(graphql, env)?.retryAt;
  assert.ok(until && until >= start + 60_000 && until <= Date.now() + 60_000);
});

test("GitHub quota logs one window of actual calls and active pauses with safe identity", async t => {
  const tracker = new GitHubQuota();
  const dir = tempDir("gh-config-");
  writeFileSync(join(dir, "hosts.yml"), "github.com:\n  user: test-login\n  oauth_token: hidden-value\n");
  const log = t.mock.method(console, "info", () => {});
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const owner of ["capture", "cost", "stacking", "task-sources"] as const) {
    await asGitHubComponent(owner, () => tracker.execute("inspector", graphql, { GH_CONFIG_DIR: dir }, async () => ok(), denied));
  }
  await tracker.execute("inspector", graphql, env, async () => denied("secondary rate limit"), denied);
  await tracker.execute("cost", graphql, env, async () => ok(), denied);
  assert.equal(log.mock.callCount(), 0);
  t.mock.timers.tick(60_000);
  assert.equal(log.mock.callCount(), 1);
  const line = String(log.mock.calls[0]!.arguments[0]);
  assert.doesNotMatch(line, /fixture-token|hidden-value/);
  assert.match(line, /GH_TOKEN#[a-f0-9]+\/all/);
  const { calls } = JSON.parse(line.slice("[github] ".length));
  assert.equal(Object.keys(calls).length, 5);
  for (const owner of ["capture", "cost", "stacking", "task-sources"]) {
    assert.equal(calls["github.com/login=test-login/graphql/" + owner], 1);
  }
});
