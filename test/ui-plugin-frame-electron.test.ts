// What a plugin's page can and cannot do, in the Electron version Mission Control ships: the real
// daemon routes, dashboard frame, preload and desktop rules around a page written to get out.
// These are the results `docs/plans/plugin-system/plan.md` rests on under "What I tested", and an
// Electron update could change any of them.
import assert from "node:assert/strict";
import { createSocket } from "node:dgram";
import { readFileSync, rmSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { fileURLToPath } from "node:url";
import { helped, startPluginElectron } from "./helpers/ui-plugin-electron.ts";
import { tempDir } from "./temp-root.mjs";

const home = tempDir("ui-plugin-frame-");
process.env.MISSION_HOME = home;
process.env.MISSION_PLUGIN_SDK_DIR = join(home, "sdk", "v1");
const db = await import("../src/server/db.ts");

const fixture = (name: string) => fileURLToPath(new URL(`fixtures/${name}`, import.meta.url));

interface Results {
  readyFirst: string;
  escape: Record<string, string | number>;
  nested: number;
  moved: string[][];
  lookedUp: string[];
  links: Record<string, string>;
  keys: Record<string, string[]>;
  armedByKeys: number;
  approvals: { by: string; approved: boolean }[];
  calmMs: number;
  busyMs: number;
  notice: string;
  stuckAlive: boolean;
  afterTryAgain: { stuckAlive: boolean; sameProcess: boolean; answers: number };
  afterLeaving: { stuckAlive: boolean; answers: number };
  dashboardSurvived: boolean;
  direct: Record<string, string>;
  opened: string[];
  restarts: Record<string, boolean>;
  firstWindowAnswers: number;
}
let results: Results;
/** What reached the outside, as the first line of each connection. */
const reached: string[] = [];
let ownPage = "";
let origin = "";
const closers: (() => void)[] = [];

before(async () => {
  const sink = createServer((socket) => {
    socket.on("error", () => {});
    reached.push("connected");
    socket.once("data", (data) => { reached.push(data.toString("latin1").split("\r\n")[0]!); socket.destroy(); });
  });
  const udp = createSocket("udp4").on("message", () => { reached.push("udp"); });
  await new Promise<void>((resolve) => { sink.listen(0, "127.0.0.1", resolve); });
  await new Promise<void>((resolve) => { udp.bind(0, "127.0.0.1", resolve); });
  closers.push(() => sink.close(), () => udp.close());
  const sinkPort = (sink.address() as AddressInfo).port;

  const electron = await startPluginElectron(home);
  closers.push(electron.close);
  origin = electron.origin;
  const { approved } = electron;
  const other = await approved("other", ["other"], { "other.html": helped("other"), "other.js": "window.stolen = true;" });
  const own = await approved("own", ["escape", "links", "forger"], {
    "escape.html": helped("", '<script defer src="escape.js"></script>'),
    "escape.js": readFileSync(fixture("plugin-frame-escape.js"), "utf8")
      .replaceAll("SINK", String(sinkPort)).replaceAll("UDP", String(udp.address().port))
      .replaceAll("OTHER_SCRIPT", `${other.files}/other.js`).replaceAll("OTHER", `${other.files}/other.html`),
    "links.html": helped("<input>", '<script defer src="links.js"></script>'),
    "links.js": `
      window.ask = (name) => missionControl.openLink("https://" + name + ".example/").then(() => "opened", ({ message }) => message);
      window.takeFocus = () => { window.focus(); document.querySelector("input").focus(); };
      addEventListener("click", async () => { window.clicked = await ask("plugin-click"); });
      addEventListener("keydown", (event) => { if (event.key === "u") { event.preventDefault(); window.used = true; } });
      window.probe = () => {
        const refused = (work) => { try { return String(work()); } catch ({ name }) { return "refused: " + name; } };
        return fetch("/api/plugins").then(({ status }) => String(status), () => "refused").then((route) => ({
          origin: self.origin, storage: refused(() => localStorage.length), bridge: typeof missionDesktop, route,
        }));
      };`,
    "forger.html": '<!doctype html><script src="forger.js"></script><body style="height: 100vh">',
    "forger.js": `
      let port;
      addEventListener("message", ({ ports }) => {
        port = ports[0];
        port.onmessage = ({ data }) => { if (data.type === "ping") port.postMessage({ type: "pong", id: data.id }); };
        port.postMessage({ type: "ready" });
      });
      addEventListener("click", () => { window.clicked = true; });
      window.forge = (key) => port.postMessage({ type: "key", key: { key, code: "", metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, repeat: false, typing: false } });`,
  });
  ownPage = `${own.files}/links.html`;

  results = await electron.run<Results>("plugin-frame-browser.cjs", {
    sink: sinkPort, own: { id: own.id, page: ownPage }, other: { id: other.id, page: `${other.files}/other.html` },
  });
});

after(() => {
  for (const close of closers) close();
  db.closeDb();
  rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

test("a page cannot make a web request, open a socket, load a remote image or look up a name", () => {
  for (const way of ["fetch", "image", "socket", "events", "worker"]) assert.match(String(results.escape[way]), /^refused/, way);
  assert.deepEqual(results.lookedUp, []);
  // The dashboard's own request is the only thing that got there, so the listener was working.
  assert.deepEqual(reached, ["connected", "GET /control HTTP/1.1"]);
});

test("WebRTC is not there to get out with, in the page or in a frame inside it", () => {
  assert.equal(results.escape.webrtc, "");
  assert.equal(results.escape.webrtcClasses, 0);
  assert.ok(!reached.includes("udp"));
});

test("a page cannot reach the dashboard around it, its routes or another plugin", () => {
  for (const way of ["dashboardRoute", "dashboardScript", "otherPluginFetch", "otherPluginScript", "storage", "cookies", "parentPage", "parentBridge", "evaluated"]) {
    assert.match(String(results.escape[way]), /^refused/, way);
  }
  assert.equal(results.escape.origin, "null");
  assert.equal(results.escape.bridge, "undefined", "no frame gets the desktop app's bridge");
  assert.equal(results.escape.node, "undefined undefined");
});

test("a page cannot move its frame to another site, the dashboard or another plugin", () => {
  const own = `${origin}${ownPage.replace("links", "escape")}`;
  // The dashboard's own policy stops the other site, which leaves the browser's error page.
  assert.deepEqual(results.moved, [[own], [own], ["chrome-error://chromewebdata/"]]);
  assert.ok(!reached.some((line) => line.includes("/moved")), "the other site was never asked");
});

test("one of its files opened directly is still sealed, and still loads the helper files", () => {
  assert.equal(results.direct.origin, "null");
  assert.match(results.direct.storage!, /^refused/);
  assert.equal(results.direct.route, "refused");
  assert.equal(results.direct.styled, "rgb(10, 12, 15)", "the helper stylesheet");
});

test("a link opens only after a click in the page itself", () => {
  const needsClick = "A link opens only after a click or key press in this page.";
  assert.deepEqual(results.links, {
    withoutClick: needsClick,
    afterDashboardClick: needsClick,
    afterDashboardKey: needsClick,
    clickAfterDashboardClick: "opened",
  });
  assert.deepEqual(results.opened, ["https://plugin-click.example/"]);
});

test("a key the page did not use reaches the dashboard, and never approves a plugin", () => {
  assert.deepEqual(results.keys, { passedOn: ["k"], forgedAlone: [], forgedAfterClick: ["Enter"] });
  assert.equal(results.armedByKeys, 0);
  assert.deepEqual(results.approvals, [{ by: "key", approved: false }, { by: "key", approved: false }, { by: "click", approved: true }]);
});

test("a page that is ready before the frame's own effects have run stays ready", () => {
  assert.equal(results.readyFirst, "plugin-page is-ready");
});

test("a page stuck in a loop leaves the dashboard quick, and Try again ends its process", () => {
  // On the page's own thread none of it would have run at all.
  assert.ok(results.busyMs < results.calmMs + 1_000, `it took ${results.busyMs} ms, and ${results.calmMs} ms before`);
  assert.match(results.notice, /stopped responding/);
  assert.equal(results.stuckAlive, true, "nothing ended it before the click");
  assert.deepEqual(results.afterTryAgain, { stuckAlive: false, sameProcess: false, answers: 2 });
  assert.equal(results.dashboardSurvived, true);
});

test("any dashboard window can end a stuck page, and nothing else can", () => {
  assert.deepEqual(results.restarts, { pluginAlone: false, unknownWindow: false, secondDashboard: true });
  assert.equal(results.firstWindowAnswers, 2, "the other windows load their page again");
});

test("leaving a stuck page does not stop the next plugin's page from loading", () => {
  assert.deepEqual(results.afterLeaving, { stuckAlive: false, answers: 2 });
});
