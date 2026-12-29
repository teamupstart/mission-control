import { after, test } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { tempDir } from "./temp-root.mjs";

// Issue #2628: a screenshot reaches a session as native image content, resolved by the daemon from
// an upload id, and only where the harness takes it (`imageInputFor`).

const home = tempDir("mission-inject-images-http-");
process.env.MISSION_HOME = home;

const { buildApp } = await import("../src/server/routes.ts");
const { PendingTurnManager } = await import("../src/server/pending-turns.ts");
const { Registry } = await import("../src/server/registry.ts");
const { saveImageUpload } = await import("../src/server/uploads.ts");
const { closeDb } = await import("../src/server/db.ts");

type ReviewManager = import("../src/server/reviews.ts").ReviewManager;
type TaskManager = import("../src/server/tasks.ts").TaskManager;
type QueueManager = import("../src/server/queue.ts").QueueManager;
type SdkSupervisor = import("../src/server/sdk/supervisor.ts").SdkSupervisor;
type SdkTurn = import("../src/server/harness/types.ts").SdkTurn;

after(() => {
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

const PNG = new Uint8Array(Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
));
const HEADERS = { host: "127.0.0.1:7317", "content-type": "application/json" };
let serial = 0;

function fixture(agent: "claude" | "codex", options: { withOutbox?: boolean; refuseDelivery?: string } = {}) {
  serial += 1;
  const registry = new Registry();
  const session = registry.registerSdkSession({
    id: `sdk:inject-images:${serial}`,
    agent,
    name: "inject images",
    cwd: "/repo/images",
    agentSessionId: `agent:inject-images:${serial}`,
  });
  registry.applyDriverEvent(session.id, { kind: "state", state: "idle", activity: null });
  const delivered: SdkTurn[] = [];
  const supervisor = {
    send: async (_id: string, turn: SdkTurn) => { delivered.push(turn); return "started" as const; },
    sendWhenIdle: async (_id: string, turn: SdkTurn) => {
      if (options.refuseDelivery) throw new Error(options.refuseDelivery);
      delivered.push(turn);
      return "started" as const;
    },
  } as unknown as SdkSupervisor;
  const pending = new PendingTurnManager(registry, supervisor, { idleSettleMs: 0 });
  pending.start();
  const app = buildApp({
    registry,
    reviews: { tryFileForQueuedSpeech: () => undefined } as unknown as ReviewManager,
    tasks: {} as TaskManager,
    queues: {} as QueueManager,
    sdkSessions: supervisor,
    ...(options.withOutbox === false ? {} : { pendingTurns: pending }),
  });
  const inject = (body: unknown) => app.request(`/api/sessions/${session.id}/inject`, {
    method: "POST", headers: HEADERS, body: JSON.stringify(body),
  });
  /** The registry's live session: `session` above is the snapshot taken at registration. */
  const live = () => registry.getSession(session.id)!;
  return { session, live, delivered, inject };
}

test("a Claude SDK session takes upload ids and the driver is handed the file, with the words unchanged", async () => {
  const f = fixture("claude");
  const upload = saveImageUpload(PNG, "Screenshot.png");
  const response = await f.inject({ text: "what is this?", images: [{ uploadId: upload.uploadId, name: "Screenshot.png" }] });
  assert.equal(response.status, 200);
  const body = await response.json() as { pendingTurn: { images: unknown } };
  assert.deepEqual(body.pendingTurn.images, [{ uploadId: upload.uploadId, name: "Screenshot.png" }]);
  for (let attempt = 0; attempt < 100 && f.delivered.length === 0; attempt += 1) await new Promise((r) => setTimeout(r, 20));
  assert.equal(f.delivered.length, 1);
  assert.equal(f.delivered[0]!.text, "what is this?");
  assert.deepEqual(f.delivered[0]!.images, [{ path: upload.path, mediaType: "image/png" }]);
});

test("an image-only message is accepted, and an empty one is refused", async () => {
  const f = fixture("claude");
  const upload = saveImageUpload(PNG, "only.png");
  assert.equal((await f.inject({ text: "", images: [{ uploadId: upload.uploadId, name: "only.png" }] })).status, 200);
  const empty = await f.inject({ text: "  " });
  assert.equal(empty.status, 400);
});

test("an unknown, traversing or path-shaped upload id is refused before anything is queued", async () => {
  const f = fixture("claude");
  const upload = saveImageUpload(PNG, "real.png");
  for (const uploadId of ["never-issued-00000000.png", "../x.png", upload.path]) {
    const response = await f.inject({ text: "hi", images: [{ uploadId, name: "x.png" }] });
    assert.equal(response.status, 400, uploadId);
  }
  assert.equal(f.live().pendingTurns.length, 0);
});

test("a session whose harness takes no image blocks refuses attached images", async () => {
  const f = fixture("codex");
  const upload = saveImageUpload(PNG, "codex.png");
  const response = await f.inject({ text: "hi", images: [{ uploadId: upload.uploadId, name: "codex.png" }] });
  assert.equal(response.status, 400);
  assert.match(((await response.json()) as { error: string }).error, /image/i);
});

test("an upload's bytes are served by id and nothing else", async () => {
  const upload = saveImageUpload(PNG, "serve.png");
  const app = buildApp({
    registry: new Registry(),
    reviews: {} as ReviewManager,
    tasks: {} as TaskManager,
    queues: {} as QueueManager,
  });
  const ok = await app.request(`/api/uploads/${upload.uploadId}`, { headers: { host: "127.0.0.1:7317" } });
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get("content-type"), "image/png");
  assert.deepEqual(new Uint8Array(await ok.arrayBuffer()), PNG, "the thumbnail's bytes are the saved PNG");
  const missing = await app.request("/api/uploads/never-issued-00000000.png", { headers: { host: "127.0.0.1:7317" } });
  assert.equal(missing.status, 404);
});

test("the schema's limits refuse the whole message: more than eight images, or a name over 200 characters", async () => {
  const f = fixture("claude");
  const upload = saveImageUpload(PNG, "limits.png");
  const one = { uploadId: upload.uploadId, name: "limits.png" };
  assert.equal((await f.inject({ text: "hi", images: Array(9).fill(one) })).status, 400);
  assert.equal((await f.inject({ text: "hi", images: [{ ...one, name: "x".repeat(201) }] })).status, 400);
  assert.equal((await f.inject({ text: "hi", images: Array(8).fill(one) })).status, 200);
});

test("native images are composer-only: another origin, an unbuffered send, a stack send or no outbox is refused with nothing queued or delivered", async () => {
  const image = (upload: { uploadId: string }) => [{ uploadId: upload.uploadId, name: "composer-only.png" }];
  const cases: Array<[string, Record<string, unknown>, { withOutbox?: boolean }]> = [
    ["a non-human origin", { origin: "foreman" }, {}],
    ["buffer disabled", { buffer: false }, {}],
    ["a stack send", { stack: { prKey: "owner/repo#1", kind: "catch-up", tip: null } }, {}],
    ["no outbox", {}, { withOutbox: false }],
  ];
  for (const [label, extra, options] of cases) {
    const f = fixture("claude", options);
    const upload = saveImageUpload(PNG, "composer-only.png");
    const response = await f.inject({ text: "hi", images: image(upload), ...extra });
    assert.equal(response.status, 400, label);
    assert.match(((await response.json()) as { error: string }).error, /composer/i, label);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(f.live().pendingTurns.length, 0, `${label}: nothing queued`);
    assert.equal(f.delivered.length, 0, `${label}: nothing delivered`);
  }
});

test("a display name of exactly 200 characters is accepted and kept whole on the queued turn", async () => {
  const f = fixture("claude");
  const upload = saveImageUpload(PNG, "edge.png");
  const name = `${"x".repeat(196)}.png`;
  const response = await f.inject({ text: "edge", images: [{ uploadId: upload.uploadId, name }] });
  assert.equal(response.status, 200);
  const body = await response.json() as { pendingTurn: { images: Array<{ name: string }> } };
  assert.equal(body.pendingTurn.images[0]!.name, name);
});

test("a driver that refuses an image leaves the message queued with its screenshot and the actionable reason", async () => {
  // The wording the Gemini driver throws for an agy that declines images (asserted in gemini-sdk.test.ts).
  const reason = "this agy does not accept images in a prompt, so the screenshot was not sent. Edit the message to remove it.";
  const f = fixture("claude", { refuseDelivery: reason });
  const upload = saveImageUpload(PNG, "refused.png");
  const images = [{ uploadId: upload.uploadId, name: "refused.png" }];
  assert.equal((await f.inject({ text: "keep these words", images })).status, 200);
  for (let attempt = 0; attempt < 100 && !f.live().pendingTurns[0]?.lastError; attempt += 1) await new Promise((r) => setTimeout(r, 20));
  const row = f.live().pendingTurns[0]!;
  assert.equal(row.state, "queued");
  assert.equal(row.text, "keep these words");
  assert.deepEqual(row.images, images);
  assert.match(row.lastError ?? "", /screenshot was not sent\. Edit the message to remove it\./);
  assert.equal(f.delivered.length, 0);
});
