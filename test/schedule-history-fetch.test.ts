import assert from "node:assert/strict";
import test from "node:test";
import { fetchArchivedSchedules, fetchScheduleHistoryPage } from "../src/web/lib/api.ts";

// A deleted mission (404) is a state the panel shows plainly; anything else is a load error
// the panel offers to retry. The two must never collapse into one another.

test("a 404 history read means the mission is missing", async (t) => {
  t.mock.method(globalThis, "fetch", async () => Response.json({ error: "no such schedule" }, { status: 404 }));
  assert.deepEqual(await fetchScheduleHistoryPage("gone"), { ok: false, missing: true });
});

test("transient history failures are load errors, never a deleted mission", async (t) => {
  const answers: Array<() => Promise<Response>> = [
    async () => Response.json({ error: "boom" }, { status: 500 }),
    async () => Response.json({ error: "unavailable" }, { status: 503 }),
    async () => { throw new TypeError("network down"); },
    async () => new Response("{not json", { status: 200, headers: { "content-type": "application/json" } }),
  ];
  let next = 0;
  t.mock.method(globalThis, "fetch", async () => answers[next++]!());
  for (let i = 0; i < answers.length; i++) {
    assert.deepEqual(await fetchScheduleHistoryPage("sched-1"), { ok: false, missing: false }, `answer ${i}`);
  }
});

test("a history page is returned with its cursor in the query", async (t) => {
  const page = { schedule: null, occurrences: [], nextBefore: null };
  let seen = "";
  t.mock.method(globalThis, "fetch", async (path: string) => {
    seen = path;
    return Response.json(page);
  });
  assert.deepEqual(await fetchScheduleHistoryPage("a b", { before: 5, limit: 10 }), { ok: true, page });
  assert.equal(seen, "/api/schedules/a%20b/occurrences?before=5&limit=10");
});

test("a failed archived read is null, so the panel can tell failure from an empty list", async (t) => {
  t.mock.method(globalThis, "fetch", async () => Response.json({ error: "boom" }, { status: 500 }));
  assert.equal(await fetchArchivedSchedules(), null);
  t.mock.method(globalThis, "fetch", async () => Response.json([]));
  assert.deepEqual(await fetchArchivedSchedules(), []);
});
