import assert from "node:assert/strict";
import test from "node:test";

// Inbox category toggles each send the whole `inbox` object as it stood at that click. Each write
// is held open until the test releases it, which is the overlap two quick toggles produce.

const store = new Map<string, string>();
Object.defineProperty(globalThis, "localStorage", {
  configurable: true,
  value: {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => void store.set(key, value),
    removeItem: (key: string) => void store.delete(key),
  },
});

interface HeldWrite {
  body: { inbox?: { categories?: Record<string, boolean> } } & Record<string, unknown>;
  finish: (response: Response) => void;
}
const writes: HeldWrite[] = [];
Object.defineProperty(globalThis, "fetch", {
  configurable: true,
  value: async (_path: string, init?: RequestInit) =>
    new Promise<Response>((resolve) => {
      writes.push({ body: JSON.parse(String(init?.body ?? "{}")), finish: resolve });
    }),
});

const { uiConfig, updateUiConfig } = await import("../src/web/lib/uiConfig.ts");
const { setInboxCategory } = await import("../src/web/lib/inbox-categories.ts");

const ok = () => new Response(JSON.stringify({ ok: true }), { status: 200 });
const refused = () => new Response(JSON.stringify({ error: "temporary failure" }), { status: 503 });
const settle = () => new Promise((resolve) => setImmediate(resolve));

test("overlapping category toggles are sent one at a time, in the order they were made", async () => {
  setInboxCategory("reports", false);
  setInboxCategory("stuck", false);
  await settle();
  assert.equal(uiConfig().inbox.categories.reports, false);
  assert.equal(uiConfig().inbox.categories.stuck, false);
  assert.equal(writes.length, 1, "the second toggle was sent before the first was answered");
  assert.equal(writes[0]!.body.inbox?.categories?.reports, false);
  assert.notEqual(writes[0]!.body.inbox?.categories?.stuck, false);

  writes[0]!.finish(ok());
  await settle();
  assert.equal(writes.length, 2);
  const last = writes[1]!.body.inbox?.categories;
  assert.equal(last?.reports, false, "the later write keeps the earlier toggle");
  assert.equal(last?.stuck, false, "the later toggle is the last one sent");
  writes[1]!.finish(ok());
  await settle();
  assert.equal(uiConfig().inbox.categories.reports, false);
  assert.equal(uiConfig().inbox.categories.stuck, false);
});

test("a refused category write still releases the one queued behind it", async () => {
  writes.length = 0;
  setInboxCategory("reports", true);
  setInboxCategory("stuck", true);
  await settle();
  assert.equal(writes.length, 1);
  writes[0]!.finish(refused());
  await settle();
  assert.equal(writes.length, 2, "a refused write blocked the queue");
  assert.equal(writes[1]!.body.inbox?.categories?.stuck, true);
  writes[1]!.finish(ok());
  await settle();
  assert.equal(uiConfig().inbox.categories.stuck, true);
});

test("other preferences are not held behind a pending category write", async () => {
  writes.length = 0;
  setInboxCategory("reports", false);
  const other = updateUiConfig({ richText: false });
  await settle();
  assert.equal(writes.length, 2, "an unrelated preference waited for the category write");
  for (const write of writes) write.finish(ok());
  assert.equal(await other, true);
});
