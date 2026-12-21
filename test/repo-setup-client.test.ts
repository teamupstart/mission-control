import assert from "node:assert/strict";
import test from "node:test";
import { repoSetupReceipt } from "../src/shared/repo-setup.ts";
import { chooseRepoSetup, REPO_SETUP_REQUEST_TIMEOUT_MS } from "../src/web/lib/api.ts";

// The dashboard's repository setup choice client (docs/repo-setup.md, "In the dashboard"): every
// failure comes back as one receipt sentence, and a request that never completes is bounded.

const realFetch = globalThis.fetch;
test.afterEach(() => {
  globalThis.fetch = realFetch;
});

const UNAVAILABLE = repoSetupReceipt({ kind: "unavailable", repoName: "orders-api", reason: "the request did not go through" });

test("a choice request carries a deadline, so a hung request cannot leave the choices disabled", async () => {
  let seen: AbortSignal | null | undefined;
  globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
    seen = init?.signal;
    throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
  }) as typeof fetch;
  const result = await chooseRepoSetup("/work/orders-api", "orders-api", "start");
  assert.ok(seen instanceof AbortSignal, "the POST has a signal");
  assert.equal(REPO_SETUP_REQUEST_TIMEOUT_MS, 90_000);
  // A deadline that fires is a failure like any other, worded once.
  assert.deepEqual(result, { ok: false, refusal: null, receipt: UNAVAILABLE });
});

test("every failure that is not the contract's refusal gets the shared unavailable receipt for the repository", async () => {
  const answers: Array<() => Response> = [
    () => new Response("{}", { status: 200, headers: { "content-type": "application/json" } }),
    () => new Response("gateway down", { status: 503 }),
    () => new Response(JSON.stringify({ nope: true }), { status: 409, headers: { "content-type": "application/json" } }),
  ];
  for (const answer of answers) {
    globalThis.fetch = (async () => answer()) as typeof fetch;
    assert.deepEqual(await chooseRepoSetup("/work/orders-api", "orders-api", "later"), { ok: false, refusal: null, receipt: UNAVAILABLE });
  }
});

test("a refusal in the contract's shape keeps its own receipt", async () => {
  const refusal = { error: "set up", kind: "set-up", receipt: "orders-api is already set up for agents." };
  globalThis.fetch = (async () => new Response(JSON.stringify(refusal), { status: 409, headers: { "content-type": "application/json" } })) as typeof fetch;
  assert.deepEqual(await chooseRepoSetup("/work/orders-api", "orders-api", "start"), { ok: false, refusal, receipt: refusal.receipt });
});
