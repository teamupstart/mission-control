// `postRun` (src/mod/client.ts): the request it sends, the hand-parsed receipt, and the refusal it hands back.
import assert from "node:assert/strict";
import test from "node:test";
import { fetchRunProgress, postRun } from "../src/mod/client.ts";
import type { RunRequest } from "../src/shared/home-dispatch-run.ts";

const body = { kind: "bugfix", repo: "/work/a", prompt: "x", shelve: true } as unknown as RunRequest;

function host(answer: { status: number; text: string } | "down") {
  const sent: { path: string; init: { method?: string; body?: unknown } }[] = [];
  return {
    sent,
    fetch: async (path: string, init: { method?: string; body?: unknown }) => {
      sent.push({ path, init });
      if (answer === "down") throw new Error("connection refused");
      return { status: answer.status, text: answer.text, headers: {} };
    },
  } as never;
}

test("postRun posts the body to /dispatch/run and reads the title, shelved flag, task id and call sign", async () => {
  const h = host({ status: 200, text: JSON.stringify({ task: { id: "t1", title: "Fix it", callSign: "Nova" }, shelved: true }) });
  const r = await postRun(h, body);
  assert.deepEqual(r, { kind: "ok", value: { title: "Fix it", shelved: true, taskId: "t1", callSign: "Nova" } });
  const sent = (h as unknown as { sent: { path: string; init: { method?: string; body?: unknown } }[] }).sent;
  assert.equal(sent[0]?.path, "/dispatch/run");
  assert.equal(sent[0]?.init.method, "POST");
  assert.deepEqual(sent[0]?.init.body, body);
});

test("postRun hands the host the guard that stops a run for a session that ended", async () => {
  const h = host({ status: 200, text: "{}" });
  const guard = () => false;
  await postRun(h, body, guard);
  await postRun(h, body);
  const sent = (h as unknown as { sent: { init: { guard?: unknown } }[] }).sent;
  assert.equal(sent[0]?.init.guard, guard);
  assert.equal("guard" in (sent[1]?.init ?? {}), false);
});

test("postRun defaults a malformed title and shelved flag, and keeps the task id it needs", async () => {
  const r = await postRun(host({ status: 200, text: JSON.stringify({ task: { id: "t1", title: 7 }, shelved: "yes" }) }), body);
  assert.deepEqual(r, { kind: "ok", value: { title: "", shelved: false, taskId: "t1" } });
});

test("postRun carries the daemon's sentence, code and fix on a refusal", async () => {
  const text = JSON.stringify({ error: "Not trusted.", code: "refused", fix: "Settings > Workflows" });
  const r = await postRun(host({ status: 409, text }), body);
  assert.deepEqual(r, { kind: "error", status: 409, message: "Not trusted.", code: "refused", fix: "Settings > Workflows" });
});

test("postRun reports a daemon that is not running as down", async () => {
  assert.deepEqual(await postRun(host("down"), body), { kind: "down" });
});

test("fetchRunProgress reads the launch with the shared decoder, and drops an outcome it does not know", async () => {
  const running = await fetchRunProgress(host({ status: 200, text: JSON.stringify({ outcome: "running", task: { title: "T", callSign: "Nova" } }) }), "t1");
  assert.deepEqual(running, { kind: "ok", value: { outcome: "running", title: "T", callSign: "Nova" } });
  const refused = await fetchRunProgress(host({ status: 200, text: JSON.stringify({ outcome: "refused", reason: "no worktree", task: { title: "T", callSign: 7 } }) }), "t1");
  assert.deepEqual(refused, { kind: "ok", value: { outcome: "refused", title: "T", reason: "no worktree" } }, "a call sign that is not text is ignored");
  const unknown = await fetchRunProgress(host({ status: 200, text: JSON.stringify({ outcome: "paused", task: {} }) }), "t1");
  assert.equal(unknown.kind, "error");
});

test("postRun rejects a receipt with no task id, so a launch is never announced for a task nobody can read", async () => {
  for (const text of ["{}", JSON.stringify({ task: { title: "Fix it" } }), JSON.stringify({ task: { id: "", title: "Fix it" } })]) {
    const r = await postRun(host({ status: 200, text }), body);
    assert.notEqual(r.kind, "ok", text);
  }
});
