// `mctl status` says why it failed: each way the daemon read can go wrong has its own reason on stderr
// and exit 1, and the machine-readable forms stay silent. A good answer prints and exits 0.
import assert from "node:assert/strict";
import test from "node:test";
import { runCli } from "../src/cli/index.ts";
import type { CliIo } from "../src/cli/commands/index.ts";

const GLOBAL = { running: 2, waiting: 1, blocked: 0, ready: 0, queued: 0, slots: { used: 2, ceiling: 3 } };

/** Runs `mctl status ...args` with `reply` standing in for the daemon. */
async function status(reply: (url: string) => Promise<Response>, ...args: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const calls: { url: string; token: string | undefined }[] = [];
  const io: CliIo = {
    stdout: (t) => out.push(t), stderr: (t) => err.push(t), cwd: "/fake/repo", stdinIsTty: false,
    env: { MISSION_API_TOKEN: "t0ken", MISSION_PORT: "7399" },
    fetch: async (url, init) => {
      calls.push({ url, token: (init?.headers as Record<string, string> | undefined)?.["x-harness-token"] });
      return reply(url);
    },
  };
  const code = await runCli(["status", ...args], io);
  return { code, out: out.join(""), err: err.join(""), calls };
}

const json = (status: number, body: unknown) => async () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

test("an unreachable daemon is named, with the address it was asked at", async () => {
  const r = await status(async () => { throw new TypeError("fetch failed"); });
  assert.equal(r.code, 1);
  assert.equal(r.out, "");
  assert.equal(r.err, "mctl status: the Mission Control daemon did not answer at http://127.0.0.1:7399 (is the app running?)\n");
});

test("a refused token points at mctl doctor", async () => {
  const r = await status(json(401, { error: "unauthorized" }));
  assert.equal(r.code, 1);
  assert.equal(r.err, "mctl status: the daemon refused the token (run `mctl doctor`)\n");
  assert.deepEqual(r.calls.map((c) => c.token), ["t0ken"]);
});

test("a 404 from the headless-mode gate says headless mode is off", async () => {
  const r = await status(json(404, { feature: "headless-mode" }));
  assert.equal(r.code, 1);
  assert.equal(r.err, "mctl status: headless mode is off (run `mctl setup`, or turn on the headless-mode preview in Mission Control)\n");
});

test("any other HTTP status is reported with its code", async () => {
  const plain404 = await status(json(404, { error: "not found" }));
  assert.equal(plain404.code, 1);
  assert.equal(plain404.err, "mctl status: the daemon answered HTTP 404 (run `mctl doctor`)\n");
  const boom = await status(async () => new Response("not json", { status: 500 }));
  assert.equal(boom.code, 1);
  assert.equal(boom.err, "mctl status: the daemon answered HTTP 500 (run `mctl doctor`)\n");
});

test("an answer that is not a global block is reported, not printed", async () => {
  for (const reply of [json(200, { global: { running: "many" } }), json(200, {}), async () => new Response("<html>", { status: 200 })]) {
    const r = await status(reply);
    assert.equal(r.code, 1);
    assert.equal(r.out, "");
    assert.equal(r.err, "mctl status: the daemon's answer is not one this mctl reads (run `mctl doctor`)\n");
  }
});

test("--json and --line say nothing on any failure and still exit 1", async () => {
  const failures = [async () => { throw new TypeError("down"); }, json(401, {}), json(404, { feature: "headless-mode" }), json(500, {}), json(200, {})];
  for (const flag of ["--json", "--line"]) {
    for (const reply of failures) {
      const r = await status(reply, flag);
      assert.equal(r.code, 1, flag);
      assert.equal(r.out, "", flag);
      assert.equal(r.err, "", flag);
    }
  }
});

test("a good answer prints and exits 0, in each form", async () => {
  const plain = await status(json(200, { global: GLOBAL }));
  assert.equal(plain.code, 0);
  assert.equal(plain.err, "");
  assert.match(plain.out, /running +2/);
  const asJson = await status(json(200, { global: GLOBAL }), "--json");
  assert.equal(asJson.code, 0);
  assert.deepEqual(JSON.parse(asJson.out), GLOBAL);
  const line = await status(json(200, { global: GLOBAL }), "--line");
  assert.equal(line.code, 0);
  assert.match(line.out, /^Mission Control {2}2 running/);
});

test("mctl status --json keeps the Foreman fallback for older daemons", async () => {
  const foreman = { enabled: true, running: false };
  const result = await status((url) => url.endsWith("/api/foreman/status")
    ? json(200, foreman)()
    : json(200, { global: GLOBAL })(), "--json");
  assert.equal(result.code, 0);
  assert.deepEqual(JSON.parse(result.out), { ...GLOBAL, foreman });
});
