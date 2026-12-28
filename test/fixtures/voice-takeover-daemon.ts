// Minimal Electron utility entry. The daemon and the listener communicate through
// the production private TLS endpoint, voice routes and parent-port verifier.
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { createServer, type ServerResponse } from "node:http";
import { getRequestListener } from "@hono/node-server";
import { Hono } from "hono";
import { desktopVoiceEndpointPath, PORT, stateDir } from "../../src/shared/harness-runtime.mjs";
import { DAEMON_PROTOCOL_CAPABILITIES } from "../../src/shared/daemon-protocol.ts";
import { DAEMON_LABEL, launchd } from "../../scripts/launchd-service.mjs";
import { registerBackgroundServiceRoutes } from "../../src/server/background-service-routes.ts";
import { applyFeatureFlagIntent, featureEnabled, getFeatureFlagsConfig } from "../../src/server/feature-flags/index.ts";
import { setVoiceConfig } from "../../src/server/voice/config.ts";
import { DESKTOP_VOICE_DAEMON_STOPPING, serveDesktopVoice } from "../../src/server/voice/desktop-endpoint.ts";
import { registerVoiceRoutes } from "../../src/server/voice/routes.ts";
import { voiceStateStore as store, wireVoiceStateEvents } from "../../src/server/voice/state.ts";

const lifetime = new AbortController();
const shutdown = () => { lifetime.abort(DESKTOP_VOICE_DAEMON_STOPPING); process.exit(0); };
process.parentPort?.on("message", ({ data }) => { if (data.type === "mission:shutdown") shutdown(); });
process.once("disconnect", shutdown);
const installProbe = process.env.TEST_VOICE_INSTALL === "1";
const playback: string[] = [];
applyFeatureFlagIntent({ kind: "flag", id: "voice", enabled: true });
setVoiceConfig({ listeningMode: "push-to-talk", hotkey: "ctrl+k", backend: "fluidaudio", muted: false });
const app = new Hono();
if (installProbe) {
  // Keep the real flag store across utility and service processes. The test
  // drives the same mutation and removal observer as the dashboard.
  for (const enabled of [true, false]) {
    app.post("/fixture/headless/" + (enabled ? "on" : "off"), c =>
      c.json(applyFeatureFlagIntent({ kind: "flag", id: "headless-mode", enabled })));
  }
  let bootedOut = false;
  const ld = launchd({ run: async ([verb, target, path]) => {
    const label = basename(verb === "bootstrap" ? path! : target!, ".plist");
    const marker = join(stateDir(), "loaded-" + label);
    if (verb === "bootstrap") writeFileSync(marker, "");
    else if (verb === "bootout") {
      rmSync(marker, { force: true });
      if (label === DAEMON_LABEL) bootedOut = true;
    } else if (verb !== "print") throw Error("Unexpected launchctl " + verb);
    return { code: existsSync(marker) ? 0 : 113, stdout: "", stderr: "" };
  } });
  registerBackgroundServiceRoutes(app, {
    ld, home: stateDir(),
    defer: work => {
      setTimeout(async () => {
        await work();
        if (bootedOut && process.env.MISSION_BACKGROUND_SERVICE === "1") shutdown();
      }, 200);
    },
  });
  app.use("/voice/speech/jobs/:id/events", async (c, next) => {
    const event = await c.req.raw.clone().json();
    await next();
    if (c.res.ok) playback.push(c.req.param("id") + ":" + (event.outcome ?? event.type));
  });
}
registerVoiceRoutes(app, store);
const routes = getRequestListener(app.fetch);
const state = () => {
  const snapshot = store.state();
  return { ...snapshot, model: { ...snapshot.model, status: "ready", backend: "fluidaudio", directory: stateDir() } };
};
let events: ServerResponse | undefined;
wireVoiceStateEvents(() => events?.write("data: " + JSON.stringify({ type: "voice_state", state: state() }) + "\n\n"));
await serveDesktopVoice((req, res) => {
  if (req.url !== "/events") return routes(req, res);
  events = res;
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  res.write("data: " + JSON.stringify({ type: "snapshot", voice: state() }) + "\n\n");
}, desktopVoiceEndpointPath(), lifetime.signal);
const previous = installProbe ? "" : readFileSync(join(stateDir(), "previous-instance"), "utf8");
createServer((req, res) => {
  if (installProbe && req.url === "/api/feature-flags") return res.end(JSON.stringify({ config: getFeatureFlagsConfig() }));
  if (installProbe && req.method === "POST" && (req.url === "/api/service/install" ||
      req.url === "/fixture/headless/on" || req.url === "/fixture/headless/off" || req.url === "/api/voice/speech/audition")) {
    if (req.headers["x-harness-token"] !== readFileSync(join(stateDir(), "token"), "utf8").trim()) return res.writeHead(403).end();
    return routes(req, res);
  }
  res.end(JSON.stringify({ service: "mission-control", pid: process.pid, playback,
    serviceOwned: process.env.MISSION_BACKGROUND_SERVICE === "1", headless: featureEnabled("headless-mode"),
    capabilities: [DAEMON_PROTOCOL_CAPABILITIES.daemonExecutableEnvironment], mode: store.state().mode,
    exitVerified: !!previous && store.speech.launchExited(previous), pinned: !!process.env.MISSION_VOICE_SHELL_PUBLIC_KEY }));
}).listen(PORT, "127.0.0.1");
