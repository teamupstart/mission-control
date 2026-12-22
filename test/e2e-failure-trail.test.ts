import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import type { Page, TestInfo } from "@playwright/test";
import { attachTrail, createTrail, recordTrail } from "../e2e/fixtures/failure-trail.ts";

function request(url: string, body: () => unknown, failure?: string) {
  return { url: () => url, method: () => "POST", postDataJSON: body, failure: () => ({ errorText: failure }) };
}

test("failure traffic correlates each allowed request with its own outcome without retaining arbitrary fields", () => {
  const events = new EventEmitter();
  const page = events as unknown as Page;
  const trail = recordTrail(page, new Map<string, ReadonlySet<string> | null>([
    ["/api/voice/forms", new Set(["edit", "stop"])],
    ["/api/tasks", null],
  ]));
  const ignored = () => assert.fail("should not read this body");
  const form = "http://fixture-secret/api/voice/forms?reference=query-secret";
  const edit = request(form, () => ({ kind: "edit", snapshot: "body-secret" }), "net::ERR_ABORTED");
  const second = request(form, () => ({ kind: "edit" }));
  const unknown = request(form, () => ({ kind: "lowercase-secret" }), "net::ERR_UNRECOGNIZED secret");
  const invalid = request(form, () => { throw new Error("raw-body-secret"); });
  const task = request("http://fixture-secret/api/tasks", ignored);
  const other = request("http://fixture-secret/api/unrelated/secret", ignored);
  for (const sent of [edit, second, unknown, invalid, task, other]) events.emit("request", sent);
  events.emit("response", { request: () => second, status: () => 409 });
  events.emit("requestfailed", edit);
  events.emit("requestfailed", unknown);
  events.emit("response", { request: () => other, status: ignored });
  assert.ok(trail.lines.every(line => /^\+\d+ms /.test(line)));
  assert.deepEqual(trail.lines.map(line => line.replace(/^\+\d+ms /, "")), [
    "request #1 POST /api/voice/forms kind=edit",
    "request #2 POST /api/voice/forms kind=edit",
    "request #3 POST /api/voice/forms kind=unknown",
    "request #4 POST /api/voice/forms kind=unreadable",
    "request #5 POST /api/tasks",
    "response #2 POST /api/voice/forms kind=edit -> 409",
    "failed #1 POST /api/voice/forms kind=edit (net::ERR_ABORTED)",
    "failed #3 POST /api/voice/forms kind=unknown (unknown)",
  ]);
});

test("trail attaches only unexpected outcomes and redacts a failed page-state read", async t => {
  const log = t.mock.method(console, "log", () => {});
  const attachments: unknown[] = [];
  const info = (status: TestInfo["status"]) => ({ status, expectedStatus: "passed", title: "fixture",
    attach: (name: string, details: unknown) => attachments.push({ name, details }),
  }) as unknown as TestInfo;
  const trail = createTrail();
  for (let n = 0; n < 100; n++) trail.mark(`step ${n}`);
  assert.equal(trail.lines.length, 96);
  assert.match(trail.lines[0] ?? "", / step 4$/);
  let reads = 0;
  const read = async () => { reads++; throw new Error("page-text-secret"); };
  await attachTrail(info("passed"), "diagnostic", trail, read);
  assert.equal(reads, 0);
  assert.equal(attachments.length, 0);
  assert.equal(log.mock.callCount(), 0);

  await attachTrail(info("timedOut"), "diagnostic", trail, read);
  assert.equal(reads, 1);
  assert.equal(log.mock.callCount(), 1);
  const body = JSON.stringify({ state: { unreadable: "page state unavailable" }, traffic: trail.lines }, null, 2);
  assert.deepEqual(attachments, [{ name: "diagnostic", details: { body, contentType: "application/json" } }]);
  assert.equal(log.mock.calls[0]?.arguments[0], `FAILURE TRAIL diagnostic (fixture)\n${body}`);
});
