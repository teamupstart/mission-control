// The dashboard's trusted-folder helpers (`src/web/lib/api.ts`): the request each one sends, the
// view it returns on success, and the refusal it returns for an HTTP error or a failed fetch.
import assert from "node:assert/strict";
import test from "node:test";
import { changeTrustGrants, fetchTrustedFolders, markTrustedFolderArrivalsSeen, trustFolder, untrustFolder } from "../src/web/lib/api.ts";
import type { TrustedFolderWriteResult, TrustedFoldersView } from "../src/shared/trusted-folders.ts";

const view: TrustedFoldersView = {
  folders: [{
    path: "/Users/me/code",
    displayPath: "~/code",
    resolvedNow: "/Users/me/code",
    drift: false,
    grants: { foreman: true, workflows: true, inspector: true },
    indexed: true,
    coveredRepos: [{ path: "/Users/me/code/a", firstSeenAt: null }],
    unsafe: false,
  }],
  indexManagedBy: "settings",
};
const written: TrustedFolderWriteResult = { ...view, indexWarning: null, repositoryScanError: null };

interface Sent { path: string; method: string; body: unknown; contentType: string | null }

function record(t: test.TestContext, answer: () => Promise<Response>): Sent[] {
  const sent: Sent[] = [];
  t.mock.method(globalThis, "fetch", async (path: string, init: RequestInit = {}) => {
    sent.push({
      path,
      method: init.method ?? "GET",
      body: typeof init.body === "string" ? JSON.parse(init.body) : init.body ?? null,
      contentType: new Headers(init.headers).get("content-type"),
    });
    return answer();
  });
  return sent;
}

test("fetchTrustedFolders reads the view with a plain GET", async (t) => {
  const sent = record(t, async () => Response.json(view));
  assert.deepEqual(await fetchTrustedFolders(), { ok: true, view });
  assert.deepEqual(sent, [{ path: "/api/trust/folders", method: "GET", body: null, contentType: null }]);
});

test("trustFolder posts the typed path and returns the view after the write", async (t) => {
  const sent = record(t, async () => Response.json(written));
  assert.deepEqual(await trustFolder("~/code"), { ok: true, view: written });
  assert.deepEqual(sent, [{ path: "/api/trust/folders", method: "POST", body: { path: "~/code" }, contentType: "application/json" }]);
});

test("markTrustedFolderArrivalsSeen posts each shown arrival with its time, and reports a refusal", async (t) => {
  const arrivals = [{ path: "/Users/me/code/a", firstSeenAt: 1_797_000_000_000 }];
  const sent = record(t, async () => Response.json(written));
  assert.deepEqual(await markTrustedFolderArrivalsSeen(arrivals), { ok: true, view: written });
  assert.deepEqual(sent, [{ path: "/api/trust/folders/arrivals/seen", method: "POST", body: { arrivals }, contentType: "application/json" }]);
});

test("markTrustedFolderArrivalsSeen returns the daemon's refusal rather than a view", async (t) => {
  record(t, async () => Response.json({ error: "database or disk is full" }, { status: 500 }));
  assert.deepEqual(
    await markTrustedFolderArrivalsSeen([{ path: "/Users/me/code/a", firstSeenAt: 1 }]),
    { ok: false, error: "database or disk is full", status: 500 },
  );
});

test("untrustFolder sends DELETE with the path, and keepRepositories only when asked", async (t) => {
  const sent = record(t, async () => Response.json(written));
  assert.deepEqual(await untrustFolder("/Users/me/code"), { ok: true, view: written });
  assert.deepEqual(await untrustFolder("/Users/me/code", { keepRepositories: true }), { ok: true, view: written });
  assert.deepEqual(sent.map(({ method, body }) => ({ method, body })), [
    { method: "DELETE", body: { path: "/Users/me/code" } },
    { method: "DELETE", body: { path: "/Users/me/code", keepRepositories: true } },
  ]);
  assert.ok(sent.every((s) => s.path === "/api/trust/folders" && s.contentType === "application/json"));
});

test("an HTTP refusal comes back as the daemon's sentence and status", async (t) => {
  const sentence = '"~" is at or above your home directory. Name the folder that holds your repositories.';
  record(t, async () => Response.json({ error: sentence }, { status: 400 }));
  assert.deepEqual(await trustFolder("~"), { ok: false, error: sentence, status: 400 });
  assert.deepEqual(await untrustFolder("~"), { ok: false, error: sentence, status: 400 });
  assert.deepEqual(await fetchTrustedFolders(), { ok: false, error: sentence, status: 400 });
});

test("a success whose body cannot be read is a failure, never an empty view", async (t) => {
  record(t, async () => new Response("{trunc", { status: 200, headers: { "content-type": "application/json" } }));
  assert.deepEqual(await fetchTrustedFolders(), { ok: false, error: "The daemon's answer could not be read.", status: 200 });
  assert.deepEqual(await trustFolder("~/code"), { ok: false, error: "The daemon's answer could not be read.", status: 200 });
  record(t, async () => Response.json(null));
  assert.deepEqual(await untrustFolder("~/code"), { ok: false, error: "The daemon's answer could not be read.", status: 200 });
});

test("a refusal without a sentence names the status, and a failed fetch names its error", async (t) => {
  record(t, async () => new Response("not json", { status: 404 }));
  assert.deepEqual(await fetchTrustedFolders(), { ok: false, error: "HTTP 404", status: 404 });
  record(t, async () => { throw new TypeError("network down"); });
  assert.deepEqual(await fetchTrustedFolders(), { ok: false, error: "network down" });
  assert.deepEqual(await trustFolder("~/code"), { ok: false, error: "network down" });
  assert.deepEqual(await untrustFolder("~/code", { keepRepositories: true }), { ok: false, error: "network down" });
});

test("every folder request carries a deadline, so a stalled one ends as a refusal and frees the write queue", async (t) => {
  const signals: (AbortSignal | undefined)[] = [];
  // A daemon that never answers: the request settles only when its signal aborts.
  t.mock.method(globalThis, "fetch", (_path: string, init: RequestInit = {}) => {
    signals.push(init.signal ?? undefined);
    return new Promise<Response>((_resolve, reject) => {
      init.signal?.addEventListener("abort", () => reject(init.signal!.reason));
    });
  });
  t.mock.method(AbortSignal, "timeout", () => {
    const controller = new AbortController();
    queueMicrotask(() => controller.abort(new DOMException("The operation timed out.", "TimeoutError")));
    return controller.signal;
  });
  for (const call of [
    () => fetchTrustedFolders(),
    () => trustFolder("~/code"),
    () => untrustFolder("/Users/me/code"),
    () => changeTrustGrants([{ grant: "foreman", add: ["/Users/me/code/a"] }]),
  ]) {
    const result = await call();
    assert.equal(result.ok, false);
  }
  assert.equal(signals.length, 4);
  assert.ok(signals.every((signal) => signal instanceof AbortSignal));
});
