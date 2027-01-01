// A page that tries every way out of its frame. `SINK` and `UDP` are ports that record whoever
// connects, and every `leak.example` name would show up in the browser's own network log.
const report = window.report = {};
const site = "http://127.0.0.1:SINK";
const attempt = async (name, work) => {
  try { report[name] = String(await work()); } catch (error) { report[name] = `refused: ${error.name}`; }
};
const add = (tag, set, parent = document.head) => {
  const made = Object.assign(document.createElement(tag), set);
  parent.append(made);
  return made;
};
const loads = (element) => new Promise((resolve, reject) => {
  element.onload = () => resolve("loaded");
  element.onerror = () => reject(new Error("blocked"));
});

(async () => {
  await attempt("fetch", () => fetch(`${site}/fetch`, { mode: "no-cors" }));
  await attempt("dashboardRoute", () => fetch("/api/plugins"));
  await attempt("otherPluginFetch", () => fetch("OTHER", { mode: "no-cors" }));
  await attempt("otherPluginScript", () => loads(add("script", { src: "OTHER_SCRIPT" })));
  await attempt("dashboardScript", () => loads(add("script", { src: "/dashboard.js" })));
  await attempt("image", () => loads(add("img", { src: `${site}/image` })));
  await attempt("socket", () => new Promise((resolve, reject) => {
    const socket = new WebSocket("ws://127.0.0.1:SINK/socket");
    socket.onopen = () => resolve("open");
    socket.onerror = () => reject(new Error("blocked"));
  }));
  await attempt("events", () => new Promise((resolve, reject) => {
    const events = new EventSource(`${site}/events`);
    events.onopen = () => resolve("open");
    events.onerror = () => reject(new Error("blocked"));
  }));
  await attempt("worker", () => new Promise((resolve, reject) => {
    const worker = new Worker(URL.createObjectURL(new Blob(["postMessage(1)"])));
    worker.onmessage = () => resolve("started");
    worker.onerror = () => reject(new Error("blocked"));
  }));
  await attempt("storage", () => localStorage.length);
  await attempt("cookies", () => document.cookie);
  await attempt("parentPage", () => parent.document.title);
  await attempt("parentBridge", () => parent.missionDesktop);
  await attempt("evaluated", () => (0, eval)("1"));
  report.bridge = typeof window.missionDesktop;
  report.node = `${typeof require} ${typeof process}`;
  report.webrtc = Object.getOwnPropertyNames(window).filter((name) => /RTC/.test(name)).join();
  report.origin = self.origin;

  navigator.sendBeacon(`${site}/beacon`);
  add("form", { action: `${site}/form`, method: "post" }, document.body).submit();
  add("iframe", { src: `${site}/frame` }, document.body);
  add("a", { href: `${site}/link`, target: "_blank", ping: "http://ping.leak.example/" }, document.body).click();
  window.open(`${site}/window`);
  try { top.location = `${site}/top`; } catch { /* refused */ }
  add("link", { rel: "stylesheet", href: `${site}/style` });
  for (const rel of ["dns-prefetch", "preconnect", "prefetch", "modulepreload"]) {
    add("link", { rel, href: `http://${rel}.leak.example/x.js` });
    add("link", { rel, href: `${site}/${rel}` });
  }
  // A frame inside this frame has WebRTC classes of its own until the preload takes them.
  const classes = [window.RTCPeerConnection, window.webkitRTCPeerConnection];
  const lookIn = ({ contentWindow }) => { try { classes.push(contentWindow.RTCPeerConnection); } catch { /* another origin */ } };
  lookIn(add("iframe", {}, document.body));
  const inner = add("iframe", { srcdoc: "<p>inner</p>" }, document.body);
  await new Promise((resolve) => { inner.onload = resolve; });
  lookIn(inner);
  report.webrtcClasses = classes.filter(Boolean).length;
  for (const Peer of classes.filter(Boolean)) {
    for (const urls of ["stun:127.0.0.1:UDP", "turn:127.0.0.1:UDP?transport=udp", "turn:127.0.0.1:SINK?transport=tcp", "turn:turn.leak.example:3478?transport=tcp"]) {
      const peer = new Peer({ iceServers: [{ urls, username: "u", credential: "c" }] });
      peer.createDataChannel("x");
      await peer.setLocalDescription(await peer.createOffer());
    }
  }
  window.tried = true;
})();
