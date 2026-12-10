// The one authenticated call `mctl` makes to the daemon: status, trust, doctor and the flag step all use it.
import assert from "node:assert/strict";
import test from "node:test";
import { daemonCall } from "../src/cli/daemon-call.ts";

function recorder() {
  const seen: Array<{ url: string; init: Record<string, unknown> }> = [];
  const fetch = async (url: string, init?: Record<string, unknown>) => {
    seen.push({ url, init: init ?? {} });
    return { ok: true, status: 200 };
  };
  return { seen, fetch };
}

test("every call carries the token and the CLI surface, a timeout, and refuses redirects", async () => {
  const { seen, fetch } = recorder();
  await daemonCall({ env: { MISSION_API_TOKEN: "tok", MISSION_PORT: "7501" }, fetch, path: "/api/x?y=1", timeoutMs: 1234 });
  assert.equal(seen[0]!.url, "http://127.0.0.1:7501/api/x?y=1");
  assert.deepEqual(seen[0]!.init.headers, { "x-harness-token": "tok", "x-harness-surface": "cli" });
  assert.equal(seen[0]!.init.method, "GET");
  assert.equal(seen[0]!.init.redirect, "error");
  assert.ok(seen[0]!.init.signal instanceof AbortSignal);
  assert.equal("body" in seen[0]!.init, false);
});

test("a body is sent as JSON with its content type, and an explicit token is used as given", async () => {
  const { seen, fetch } = recorder();
  await daemonCall({ env: { MISSION_API_TOKEN: "from-env" }, fetch, path: "/p", method: "PATCH", body: { a: 1 }, timeoutMs: 10, token: "explicit" });
  assert.deepEqual(seen[0]!.init.headers, { "x-harness-token": "explicit", "x-harness-surface": "cli", "content-type": "application/json" });
  assert.equal(seen[0]!.init.method, "PATCH");
  assert.equal(seen[0]!.init.body, JSON.stringify({ a: 1 }));
});

test("a daemon that cannot be reached rejects, for the caller to word", async () => {
  await assert.rejects(
    daemonCall({ env: { MISSION_API_TOKEN: "t" }, fetch: async () => { throw new Error("ECONNREFUSED"); }, path: "/p", timeoutMs: 10 }),
    /ECONNREFUSED/,
  );
});
