import assert from "node:assert/strict";
import test from "node:test";

import type { RepoCloneConfigView } from "../src/shared/repo-clone.ts";
import { createCloneConfigStore, type CloneConfigAnswer } from "../src/web/lib/clone-config-store.ts";

function view(directory: string, source: RepoCloneConfigView["source"]): RepoCloneConfigView {
  return { directory, source, suggested: { path: "/home/ada/code", source: "fallback" }, indexManagedBy: null };
}

/** A promise a test settles by hand, so it chooses which of two requests answers first. */
function deferred<T>(): { promise: Promise<T>; resolve(value: T): void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

/** Two consumers of one store, as the first-run card and Setup's Clone folder row are. */
function consumers(store: ReturnType<typeof createCloneConfigStore>): { card: (string | null)[]; row: (string | null)[] } {
  const seen = { card: [] as (string | null)[], row: [] as (string | null)[] };
  store.subscribe(() => seen.card.push(store.get()?.directory ?? null));
  store.subscribe(() => seen.row.push(store.get()?.directory ?? null));
  return seen;
}

test("a folder saved in one consumer is the folder every consumer reads at once", async () => {
  const store = createCloneConfigStore({
    read: async () => ({ ok: true, value: view("/home/ada/code", "suggested") }),
    save: async (directory) => ({ ok: true, value: view(directory, "saved") }),
  });
  const seen = consumers(store);
  await store.load();
  assert.equal(store.get()?.source, "suggested");

  assert.equal(await store.save("/work/clones"), null);
  assert.deepEqual(store.get(), view("/work/clones", "saved"));
  // Both consumers were told, and the last thing each saw is the saved folder.
  assert.equal(seen.card.at(-1), "/work/clones");
  assert.equal(seen.row.at(-1), "/work/clones");
});

test("a refused save keeps what was shown and says why", async () => {
  const store = createCloneConfigStore({
    read: async () => ({ ok: true, value: view("/home/ada/code", "suggested") }),
    save: async () => ({ ok: false, error: "That folder is inside Mission Control's state directory." }),
  });
  const seen = consumers(store);
  await store.load();
  const before = seen.card.length;
  assert.equal(await store.save("/state/x"), "That folder is inside Mission Control's state directory.");
  assert.equal(store.get()?.directory, "/home/ada/code");
  assert.equal(seen.card.length, before, "nobody is told about a save that did not happen");
});

test("a read that began before a save never puts the earlier folder back", async () => {
  const slowRead = deferred<CloneConfigAnswer>();
  const store = createCloneConfigStore({
    read: () => slowRead.promise,
    save: async (directory) => ({ ok: true, value: view(directory, "saved") }),
  });
  const seen = consumers(store);

  const loading = store.load();
  // The save completes while the older read is still out.
  assert.equal(await store.save("/work/clones"), null);
  assert.equal(store.get()?.directory, "/work/clones");

  // The older read answers last, with the folder as it was before the save.
  slowRead.resolve({ ok: true, value: view("/home/ada/code", "suggested") });
  await loading;
  assert.deepEqual(store.get(), view("/work/clones", "saved"));
  assert.equal(seen.card.at(-1), "/work/clones");
  assert.equal(seen.row.at(-1), "/work/clones");
  assert.ok(!seen.card.includes("/home/ada/code"), "the stale answer was never published to the card");
  assert.ok(!seen.row.includes("/home/ada/code"), "the stale answer was never published to the row");
});

test("a read that began after a save is published, and callers share one read in flight", async () => {
  let reads = 0;
  const store = createCloneConfigStore({
    read: async () => {
      reads += 1;
      return { ok: true, value: view("/work/clones", "saved") };
    },
    save: async (directory) => ({ ok: true, value: view(directory, "saved") }),
  });
  await store.save("/work/clones");
  await Promise.all([store.load(), store.load()]);
  assert.equal(reads, 1);
  assert.equal(store.get()?.directory, "/work/clones");
});

test("forgetting drops a read still in flight, and the next read starts fresh", async () => {
  const slowRead = deferred<CloneConfigAnswer>();
  let calls = 0;
  const store = createCloneConfigStore({
    read: () => (++calls === 1 ? slowRead.promise : Promise.resolve({ ok: true, value: view("/second", "saved") })),
    save: async (directory) => ({ ok: true, value: view(directory, "saved") }),
  });
  const first = store.load();
  store.forget();
  slowRead.resolve({ ok: true, value: view("/first", "saved") });
  await first;
  assert.equal(store.get(), null);
  await store.load();
  assert.equal(store.get()?.directory, "/second");
});

test("a failed first read is surfaced while there is nothing to show, and a retry clears it and reads again", async () => {
  let attempt = 0;
  const store = createCloneConfigStore({
    read: async () => (++attempt === 1
      ? { ok: false, error: "The daemon did not answer." }
      : { ok: true, value: view("/home/ada/code", "suggested") }),
    save: async (directory) => ({ ok: true, value: view(directory, "saved") }),
  });
  const seen = consumers(store);
  await store.load();
  assert.equal(store.get(), null);
  assert.equal(store.getError(), "The daemon did not answer.");
  assert.ok(seen.card.length > 0, "consumers were told the read failed");

  // Retry: the failure is cleared at once, then the good answer replaces nothing and shows.
  const retrying = store.load();
  assert.equal(store.getError(), null);
  await retrying;
  assert.equal(store.get()?.directory, "/home/ada/code");
  assert.equal(store.getError(), null);
});

test("a failed refresh of an answer already held is not surfaced, because what is shown is still right", async () => {
  let attempt = 0;
  const store = createCloneConfigStore({
    read: async () => (++attempt === 1 ? { ok: true, value: view("/home/ada/code", "saved") } : { ok: false, error: "gone" }),
    save: async (directory) => ({ ok: true, value: view(directory, "saved") }),
  });
  await store.load();
  await store.load();
  assert.equal(store.get()?.directory, "/home/ada/code");
  assert.equal(store.getError(), null);
});

test("overlapping saves reach the daemon in the order they were made, so the displayed folder is the persisted one", async () => {
  // The daemon, modelled: it keeps whichever folder it was last asked to save.
  let persisted = "/home/ada/code";
  const firstGate = deferred<void>();
  const started: string[] = [];
  const store = createCloneConfigStore({
    read: async () => ({ ok: true, value: view(persisted, "saved") }),
    save: async (directory) => {
      started.push(directory);
      // The first request is slow to be handled; a second one that overtook it would be applied first.
      if (directory === "/first") await firstGate.promise;
      persisted = directory;
      return { ok: true, value: view(persisted, "saved") };
    },
  });
  const seen = consumers(store);

  const first = store.save("/first");
  const second = store.save("/second");
  await Promise.resolve();
  // The second save has not been sent while the first is still being handled.
  assert.deepEqual(started, ["/first"]);
  firstGate.resolve();
  assert.equal(await first, null);
  assert.equal(await second, null);

  assert.deepEqual(started, ["/first", "/second"]);
  assert.equal(persisted, "/second", "the daemon kept the later save");
  assert.equal(store.get()?.directory, persisted, "what is shown is what the daemon kept");
  assert.equal(seen.card.at(-1), persisted);
  assert.equal(seen.row.at(-1), persisted);
  // A reload agrees with what was shown.
  await store.load();
  assert.equal(store.get()?.directory, "/second");
});

test("a refused save does not hold up the saves queued behind it", async () => {
  let persisted = "/home/ada/code";
  const store = createCloneConfigStore({
    read: async () => ({ ok: true, value: view(persisted, "saved") }),
    save: async (directory) => {
      if (directory === "/bad") return { ok: false, error: "Not a usable folder." };
      persisted = directory;
      return { ok: true, value: view(persisted, "saved") };
    },
  });
  const bad = store.save("/bad");
  const good = store.save("/good");
  assert.equal(await bad, "Not a usable folder.");
  assert.equal(await good, null);
  assert.equal(store.get()?.directory, "/good");
  assert.equal(persisted, "/good");
});
