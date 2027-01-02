// The five protected actions need a click or key press inside the plugin's own visible page. This
// is the whole way there in the Electron version Mission Control ships: a page's request, the
// dashboard, the preload's click rule, the desktop app's one-use grants and the daemon's route.
// The handler behind the route is a stand-in that records what it was asked for.
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { helped, startPluginElectron } from "./helpers/ui-plugin-electron.ts";
import { tempDir } from "./temp-root.mjs";

const home = tempDir("ui-plugin-click-");
process.env.MISSION_HOME = home;
process.env.MISSION_PLUGIN_SDK_DIR = join(home, "sdk", "v1");
const db = await import("../src/server/db.ts");

interface Grant { channel: string; input: Record<string, unknown>; granted: boolean }
interface Results {
  answers: Record<string, string>;
  both: string[];
  grants: Grant[];
}
let results: Results;
let close = (): void => {};
/** What the handlers were asked to do: method, path and body. */
const handled: { path: string; body: Record<string, unknown> }[] = [];
const IDENTITY = "d".repeat(64);
let previews = 0;

before(async () => {
  const electron = await startPluginElectron(home, {
    operations: { review: () => undefined, names: { session: () => null, task: () => null, resident: () => null, run: () => null } },
    handlers: (daemon) => {
      const record = (reply: object) => async (c: { req: { path: string; json(): Promise<Record<string, unknown>> } }) => {
        handled.push({ path: c.req.path, body: await c.req.json() });
        return Response.json(reply);
      };
      daemon.post("/api/sessions/:id/send", record({ ok: true }));
      daemon.put("/api/sessions/:id/session-control", record({ ok: true }));
      daemon.put("/api/session-settings-access", record({ ok: true }));
      daemon.post("/api/residents/profiles/:id/launch", record({ state: "accepted" }));
      daemon.post("/api/workflow-runs/:id/record-decision", record({ ok: true }));
      daemon.post("/api/product-issues/preview", (c) => { previews += 1; return c.json({ outcome: "preview", draftIdentity: IDENTITY }); });
      daemon.post("/api/product-issues/confirm", record({ outcome: "confirmed", token: IDENTITY }));
      daemon.post("/api/product-issues", record({ outcome: "created", issueUrl: "https://example.com/1" }));
    },
  });
  close = electron.close;
  const act = `window.act = (name, input) => missionControl.act(name, input).then(() => "done", ({ code }) => code);`;
  const plugin = await electron.approved("clicker", ["page"], {
    "page.html": helped("<input>", '<script defer src="page.js"></script>'),
    "page.js": `${act}
      window.takeFocus = () => { window.focus(); document.querySelector("input").focus(); };
      // What the next click or key press asks for, and what came of it.
      let next = null;
      window.onNext = (...calls) => { window.answers = null; next = calls; };
      const spend = async () => { const calls = next; next = null; if (calls) window.answers = await Promise.all(calls.map((call) => act(...call))); };
      addEventListener("click", spend);
      addEventListener("keydown", spend);`,
    "background.html": helped("", '<script defer src="background.js"></script>'),
    "background.js": act,
  });
  results = await electron.run<Results>("plugin-click-browser.cjs", { plugin: plugin.id });
});

after(() => {
  close();
  db.closeDb();
  rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const ACTIONS = ["set-session-control", "set-session-settings", "launch-resident", "record-decision", "report-issue"] as const;

test("each protected action runs after its own click in the plugin's page", () => {
  for (const action of ACTIONS) assert.equal(results.answers[action], "done", action);
  assert.equal(results.answers.keyPress, "done", "a key press counts as a click does");
});

test("a click is spent once, and arms exactly what the handler is then asked for", () => {
  assert.equal(results.answers.sameClickAgain, "click");
  assert.deepEqual(results.both.sort(), ["click", "done"], "two asked for with one click");
  assert.ok(results.grants.every(({ granted }) => granted), JSON.stringify(results.grants));
  // One grant for each of the five, the key press, and the one that won of the two.
  assert.equal(results.grants.length, ACTIONS.length + 2);
  const asked = new Map(handled.map(({ body }) => [body.requestId, body]));
  for (const { input } of results.grants) assert.ok(asked.has(input.requestId), "the handler gets the request id the click was armed for");
  const grant = (channel: string) => results.grants.find((each) => each.channel === channel)!.input;
  assert.deepEqual({ ...grant("mission:session-control-click"), requestId: "" }, { requestId: "", sessionId: "s1", enabled: true });
  assert.deepEqual({ ...grant("mission:session-settings-click"), requestId: "" }, { requestId: "", enabled: true });
  assert.deepEqual({ ...grant("mission:resident-launch-click"), requestId: "" }, { requestId: "", profileId: "resident-1", revision: 3 });
  assert.deepEqual({ ...grant("mission:workflow-decision-click"), requestId: "" }, { requestId: "", runId: "r1", decision: "Ship it" });
  assert.deepEqual({ ...grant("mission:product-issue-report-click"), requestId: "" }, { requestId: "", draftIdentity: IDENTITY });
  assert.ok(handled.some(({ path }) => path === "/api/residents/profiles/resident-1/launch"), "a name the plugin used is the profile's id by now");
});

test("nothing else counts as a click in the plugin", () => {
  const { withoutClick, afterDashboardClick, afterDashboardKey, background } = results.answers;
  assert.deepEqual({ withoutClick, afterDashboardClick, afterDashboardKey, background },
    { withoutClick: "click", afterDashboardClick: "click", afterDashboardKey: "click", background: "click" });
  assert.equal(results.answers.issueWithoutClick, "click");
  assert.equal(previews, 1, "only the report that was clicked for was previewed");
});

test("a change that is not protected needs no click, from the page or the background", () => {
  assert.equal(results.answers.message, "done");
  assert.equal(results.answers.backgroundMessage, "done");
  assert.equal(handled.filter(({ path }) => path === "/api/sessions/s1/send").length, 2);
});
