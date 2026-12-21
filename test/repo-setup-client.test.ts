import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { repoSetupReceipt } from "../src/shared/repo-setup.ts";
import { chooseRepoSetup, REPO_SETUP_REQUEST_TIMEOUT_MS } from "../src/web/lib/api.ts";

// The dashboard's repository setup choice client (docs/repo-setup.md, "In the dashboard"): every
// failure comes back as one receipt sentence, and a request that never completes is bounded.

const realFetch = globalThis.fetch;
test.afterEach(() => {
  globalThis.fetch = realFetch;
  mock.restoreAll();
});

const UNAVAILABLE = repoSetupReceipt({ kind: "unavailable", repoName: "orders-api", reason: "the request did not go through" });

test("a choice request is bounded by a deadline: when it expires the pending request ends in the shared unavailable receipt", async () => {
  // A deadline the test controls: `AbortSignal.timeout` hands back this controller's signal, and the
  // request stays pending until that signal aborts. A request with no deadline would never settle.
  const deadline = new AbortController();
  const asked: number[] = [];
  mock.method(AbortSignal, "timeout", (ms: number) => {
    asked.push(ms);
    return deadline.signal;
  });
  let sent: AbortSignal | null | undefined;
  globalThis.fetch = ((_input: unknown, init?: RequestInit) => {
    sent = init?.signal;
    return new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new DOMException("The operation timed out", "TimeoutError")));
    });
  }) as typeof fetch;

  let settled = false;
  const pending = chooseRepoSetup("/work/orders-api", "orders-api", "start").then((result) => {
    settled = true;
    return result;
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(settled, false, "still pending before the deadline");
  assert.deepEqual(asked, [REPO_SETUP_REQUEST_TIMEOUT_MS]);
  assert.equal(REPO_SETUP_REQUEST_TIMEOUT_MS, 90_000);
  assert.equal(sent, deadline.signal, "the POST carries the deadline's own signal");

  deadline.abort();
  assert.deepEqual(await pending, { ok: false, refusal: null, receipt: UNAVAILABLE });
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
