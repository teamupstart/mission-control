// How the desktop app proves an Approve click to a daemon it did not start: the address the
// service publishes, the one key it remembers, and a signed ticket good for one approval. The
// check that the connecting program is the signed app needs macOS and a real click, and is in
// ui-plugin-service-electron.test.ts.
import assert from "node:assert/strict";
import { createPublicKey, generateKeyPairSync, randomUUID, sign, type KeyObject } from "node:crypto";
import { existsSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { after, beforeEach } from "node:test";
import { Hono } from "hono";
import type { UiPluginTicket, UiPluginView } from "../src/shared/ui-plugins.ts";
import { writePluginFolder } from "./helpers/ui-plugin-folder.ts";
import { tempDir } from "./temp-root.mjs";

const home = tempDir("desktop-link-");
process.env.MISSION_HOME = home;
const db = await import("../src/server/db.ts");
const { PLUGINS_FLAG_ID } = await import("../src/shared/feature-flag-registry.ts");
const { UI_PLUGIN_SERVICE_APPROVAL } = await import("../src/shared/ui-plugins.ts");
const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
const { serveDesktopLink } = await import("../src/server/desktop-link/link.ts");
const { serveServiceVerifier } = await import("../src/server/desktop-link/service-verifier.ts");
const { PluginApprovalTickets, signPluginApproval } = await import("../src/server/desktop-link/tickets.ts");
const { armUiPluginApproval } = await import("../src/main/session-control-authorization.ts");
const { pluginApprovalTicket } = await import("../src/main/desktop-link.ts");
const { registerUiPluginRoutes } = await import("../src/server/ui-plugins/routes.ts");
const { UiPluginStore } = await import("../src/server/ui-plugins/store.ts");

const KEY = "MISSION_VOICE_SHELL_PUBLIC_KEY";
const file = join(home, "desktop-link-test.json");
const flag = (enabled: boolean) => applyFeatureFlagIntent({ kind: "flag", id: PLUGINS_FLAG_ID, enabled });
const newKey = () => generateKeyPairSync("ed25519").privateKey;
const publicOf = (key: KeyObject) => createPublicKey(key).export({ format: "der", type: "spki" }).toString("base64");
const click = (over = {}) => ({ requestId: randomUUID(), pluginId: "a".repeat(16), fingerprint: "b".repeat(64), ...over });
const settled = async (check: () => boolean) => {
  for (let i = 0; i < 200 && !check(); i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(check());
};

beforeEach(() => { delete process.env[KEY]; });
after(() => {
  delete process.env[KEY];
  db.closeDb();
  rmSync(home, { recursive: true, force: true });
});

test("a ticket is for one approval, one run of the daemon and 15 seconds, once", () => {
  const key = newKey();
  const run = randomUUID();
  let now = 1_000_000;
  const tickets = new PluginApprovalTickets(run, () => publicOf(key), () => now);
  const approval = click();
  const ticket = signPluginApproval(key, run, approval, now);
  assert.equal(ticket.expiresAt, now + 15_000);

  for (const [label, wrong] of Object.entries({
    "another request": { ...approval, requestId: randomUUID() },
    "another plugin": { ...approval, pluginId: "c".repeat(16) },
    "other files": { ...approval, fingerprint: "c".repeat(64) },
  })) assert.equal(tickets.accept(wrong, ticket), false, label);
  assert.equal(new PluginApprovalTickets(randomUUID(), () => publicOf(key), () => now).accept(approval, ticket), false, "another run");
  assert.equal(tickets.accept(approval, signPluginApproval(newKey(), run, approval, now)), false, "another app's key");
  assert.equal(new PluginApprovalTickets(run, () => undefined, () => now).accept(approval, ticket), false, "no app has been checked yet");
  assert.equal(tickets.accept(approval, undefined), false);
  // The time is signed too, and a far one is refused even when the signature is right.
  assert.equal(tickets.accept(approval, { ...ticket, expiresAt: ticket.expiresAt + 1 }), false);
  assert.equal(tickets.accept(approval, signPluginApproval(key, run, approval, now + 60_000)), false);

  // The same words signed for another purpose, as voice signs its own reports with this key.
  const signed = (purpose: string): UiPluginTicket => ({
    expiresAt: ticket.expiresAt,
    signature: sign(null, Buffer.from([purpose, run, approval.requestId, approval.pluginId, approval.fingerprint, ticket.expiresAt].join("\n")), key).toString("hex"),
  });
  assert.equal(tickets.accept(approval, signed("mission-voice-supervised/v2")), false);
  assert.equal(tickets.accept(approval, signed("mission-plugin-approval/v2")), false);
  assert.deepEqual(signed("mission-plugin-approval/v1"), ticket, "and only the purpose was different");

  now += 14_999;
  assert.equal(tickets.accept(approval, ticket), true, "none of the refusals spent it");
  assert.equal(tickets.accept(approval, ticket), false, "once");
  const late = click();
  const expired = signPluginApproval(key, run, late, now);
  now += 15_000;
  assert.equal(tickets.accept(late, expired), false);
});

test("the address is published only while plugins are on, for its owner only", async () => {
  flag(false);
  const run = randomUUID();
  const stop = serveDesktopLink(file, { run, serve: () => serveServiceVerifier(() => true) });
  assert.equal(existsSync(file), false);
  flag(true);
  await settled(() => existsSync(file));
  assert.equal(statSync(file).mode & 0o777, 0o600);
  const { verifier, run: named } = JSON.parse(readFileSync(file, "utf8")) as { verifier: string; run: string };
  assert.equal(named, run);
  assert.equal(existsSync(verifier), true);
  flag(false);
  await settled(() => !existsSync(file) && !existsSync(verifier));
  flag(true);
  await settled(() => existsSync(file));
  // Another daemon has written its own since. Stopping this one leaves that alone.
  writeFileSync(file, JSON.stringify({ verifier, run: randomUUID() }));
  stop();
  assert.equal(existsSync(file), true);
  rmSync(file);
});

test("the app turns one armed click into one ticket, and remembers nothing", async () => {
  flag(true);
  const key = newKey();
  const run = randomUUID();
  const stop = serveDesktopLink(file, { run, serve: () => serveServiceVerifier(() => true) });
  await settled(() => existsSync(file));
  const tickets = new PluginApprovalTickets(run);
  const approval = click();
  const ask = (input: unknown, shell = key) => pluginApprovalTicket(input, async () => shell, file);
  assert.equal(await ask(approval), null, "no click");
  assert.ok(armUiPluginApproval(approval));
  assert.equal(await ask({ ...approval, fingerprint: "c".repeat(64) }), null, "a click for other files");
  assert.equal(process.env[KEY], undefined, "and nothing was sent to the service");
  const next = click();
  assert.ok(armUiPluginApproval(next));
  const ticket = await ask(next);
  assert.ok(ticket);
  assert.equal(tickets.accept(next, ticket), true);
  assert.equal(await ask(next), null, "the click is spent");
  // The service keeps the first key it checked. Another one cannot replace it.
  const other = click();
  assert.ok(armUiPluginApproval(other));
  assert.equal(await ask(other, newKey()), null);
  assert.equal(process.env[KEY], publicOf(key));
  stop();
  await settled(() => !existsSync(file));
  const gone = click();
  assert.ok(armUiPluginApproval(gone));
  assert.equal(await ask(gone), null, "no service to prove it to");
});

test("a program that is not the desktop app cannot introduce a key", async () => {
  flag(true);
  const stop = serveDesktopLink(file, { serve: () => serveServiceVerifier() });
  await settled(() => existsSync(file));
  const approval = click();
  assert.ok(armUiPluginApproval(approval));
  assert.equal(await pluginApprovalTicket(approval, async () => newKey(), file), null);
  assert.equal(process.env[KEY], undefined);
  stop();
});

test("the service approves with a ticket, loads a folder's changes with one, and says what is missing without one", async () => {
  flag(true);
  db.openDb();
  const key = newKey();
  const run = randomUUID();
  const store = new UiPluginStore();
  const app = new Hono();
  registerUiPluginRoutes(app, { authed: () => false, store, tickets: new PluginApprovalTickets(run, () => publicOf(key)) });
  const host = "127.0.0.1:7317";
  const call = async (method: string, path: string, body?: unknown) => {
    const response = await app.request(path, {
      method, headers: { host, origin: `http://${host}`, "sec-fetch-site": "same-origin", "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: await response.json() as any };
  };
  const folder = writePluginFolder(join(home, "acme-board"));
  const plugin = (await call("POST", "/api/plugins", { path: folder })).body.plugin as UiPluginView;
  assert.equal((await call("GET", "/api/plugins")).body.approval, "service");
  const fingerprint = plugin.waiting!.fingerprint;
  const approve = `/api/plugins/${plugin.id}/approve`;
  const requestId = randomUUID();
  // An older desktop app arms its click and has no ticket to send.
  const old = await call("POST", approve, { requestId, fingerprint });
  assert.deepEqual([old.status, old.body.error], [409, UI_PLUGIN_SERVICE_APPROVAL]);
  const forged = signPluginApproval(newKey(), run, { requestId, pluginId: plugin.id, fingerprint });
  assert.equal((await call("POST", approve, { requestId, fingerprint, ticket: forged })).status, 403);
  assert.equal(store.get(plugin.id)?.current, null);
  const ticket = signPluginApproval(key, run, { requestId, pluginId: plugin.id, fingerprint });
  assert.equal((await call("POST", approve, { requestId, fingerprint, ticket })).status, 200);
  assert.equal(store.get(plugin.id)?.current?.fingerprint, fingerprint);

  writeFileSync(join(folder, "notes.txt"), "edited");
  const now = (await call("GET", `/api/plugins/${plugin.id}/folder`)).body as { state: string; fingerprint: string; approval: string };
  assert.deepEqual([now.state, now.approval], ["changed", "service"]);
  const load = `/api/plugins/${plugin.id}/load`;
  const loading = { requestId: randomUUID(), fingerprint: now.fingerprint };
  assert.equal((await call("POST", load, { ...loading, ticket })).status, 403, "the ticket for the other files");
  assert.equal(store.get(plugin.id)?.current?.fingerprint, fingerprint);
  const loaded = await call("POST", load, { ...loading, ticket: signPluginApproval(key, run, { pluginId: plugin.id, ...loading }) });
  assert.equal(loaded.status, 200);
  assert.equal(loaded.body.plugin.current.fingerprint, now.fingerprint);
  assert.equal(loaded.body.plugin.previous.fingerprint, fingerprint);
  const back = await call("POST", `/api/plugins/${plugin.id}/back`, {});
  assert.equal(back.body.plugin.current.fingerprint, fingerprint, "going back needs no ticket");
  assert.equal((await call("POST", `/api/plugins/${plugin.id}/check`, {})).status, 409, "a folder has nothing to check");
});
