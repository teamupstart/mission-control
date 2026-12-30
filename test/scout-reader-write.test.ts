import assert from "node:assert/strict";
import test from "node:test";

// Saving the Scouts reader layout: what is skipped, what is taken back, and what waits its turn.
// Each write is held open until the test answers it.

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
  body: Record<string, unknown>;
  finish: (response: Response) => void;
}
const writes: HeldWrite[] = [];
Object.defineProperty(globalThis, "fetch", {
  configurable: true,
  value: async (path: string, init?: RequestInit) => {
    // Only config writes are held; anything else (a timed-out write's telemetry) is answered at once.
    if (init?.method !== "PUT" || path !== "/api/ui/config") return new Response("{}", { status: 200 });
    return new Promise<Response>((resolve, reject) => {
      // A write's deadline aborts it the way the browser's fetch does.
      init.signal?.addEventListener("abort", () => reject(init.signal!.reason), { once: true });
      writes.push({ body: JSON.parse(String(init.body ?? "{}")), finish: resolve });
    });
  },
});

const { uiConfig, PANE_LAYOUT_REQUEST_TIMEOUT_MS } = await import("../src/web/lib/uiConfig.ts");
const { setScoutHeaderCollapsed, setScoutPromptHeight, toggleScoutHeader } = await import("../src/web/lib/scout-reader.ts");
const { setSessionRailWidth } = await import("../src/web/lib/session-rail.ts");

const ok = () => new Response(JSON.stringify({ ok: true }), { status: 200 });
const refused = () => new Response(JSON.stringify({ error: "temporary failure" }), { status: 503 });
const settle = () => new Promise((resolve) => setImmediate(resolve));

test("a value already in force is not written again", async () => {
  setScoutHeaderCollapsed(false);
  setScoutPromptHeight(null);
  await settle();
  assert.equal(writes.length, 0, "the defaults are already in force");

  setScoutPromptHeight(48);
  await settle();
  assert.equal(writes.length, 1);
  writes[0]!.finish(ok());
  await settle();

  setScoutPromptHeight(48);
  setScoutPromptHeight(10); // clamps to the floor that is already saved
  setScoutPromptHeight(48.2);
  await settle();
  assert.equal(writes.length, 1);
});

test("the full reader toggle flips the value in force, and a refused write puts it back", async () => {
  writes.length = 0;
  toggleScoutHeader();
  await settle();
  assert.deepEqual(writes[0]!.body, { scoutHeaderCollapsed: true });
  assert.equal(uiConfig().scoutHeaderCollapsed, true, "drawn before the daemon answers");

  writes[0]!.finish(refused());
  await settle();
  assert.equal(uiConfig().scoutHeaderCollapsed, false);
});

test("two quick full reader toggles are sent in turn, so the last choice is the one saved", async () => {
  writes.length = 0;
  toggleScoutHeader();
  toggleScoutHeader();
  await settle();
  assert.equal(writes.length, 1, "the second toggle was sent before the first was answered");
  assert.deepEqual(writes[0]!.body, { scoutHeaderCollapsed: true });

  writes[0]!.finish(ok());
  await settle();
  assert.equal(uiConfig().scoutHeaderCollapsed, false, "the first answer undid the later toggle");
  assert.deepEqual(writes[1]!.body, { scoutHeaderCollapsed: false });
  writes[1]!.finish(ok());
  await settle();
  assert.equal(uiConfig().scoutHeaderCollapsed, false);
});

test("a refused prompt height goes back to the saved one", async () => {
  writes.length = 0;
  setScoutPromptHeight(300);
  await settle();
  assert.equal(uiConfig().scoutPromptHeight, 300);

  writes[0]!.finish(refused());
  await settle();
  assert.equal(uiConfig().scoutPromptHeight, 48);
});

test("prompt height and rail width writes share one queue, and a refused one releases the next", async () => {
  writes.length = 0;
  setSessionRailWidth(400);
  setScoutPromptHeight(200);
  setScoutPromptHeight(216);
  await settle();
  assert.equal(writes.length, 1, "a later size was sent before the first was answered");

  writes[0]!.finish(ok());
  await settle();
  assert.equal(writes.length, 2);
  assert.deepEqual(writes[1]!.body, { scoutPromptHeight: 200 });

  writes[1]!.finish(refused());
  await settle();
  assert.equal(uiConfig().scoutPromptHeight, 216, "the newer height owns the field");
  assert.equal(writes.length, 3, "a refused write blocked the queue");
  assert.deepEqual(writes[2]!.body, { scoutPromptHeight: 216 });
  writes[2]!.finish(ok());
  await settle();
  assert.equal(uiConfig().scoutPromptHeight, 216);
});

test("a prompt height write the daemon never answers is taken back, and the next one is sent", async () => {
  writes.length = 0;
  setScoutPromptHeight(300);
  setSessionRailWidth(420);
  await settle();
  assert.equal(writes.length, 1);

  await new Promise((resolve) => setTimeout(resolve, PANE_LAYOUT_REQUEST_TIMEOUT_MS + 250));
  await settle();
  assert.equal(uiConfig().scoutPromptHeight, 216);
  assert.equal(writes.length, 2, "an unanswered write held every later size save");
  assert.deepEqual(writes[1]!.body, { sessionRailWidth: 420 });
  writes[1]!.finish(ok());
  await settle();
});
