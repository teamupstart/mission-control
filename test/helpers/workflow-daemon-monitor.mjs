// Preload in the packaged daemon only. Observe HTTP overlap and timer progress
// in the server process, independently of the test driver's event loop.
import { channel } from "node:diagnostics_channel";
import { isMainThread } from "node:worker_threads";

if (isMainThread) {
  let last, gap = 0, ticks = 0, pending = 0, audits = 0;
  let longestDirectiveMs = 0;
  const overlap = new Set();
  const sample = () => {
    const now = performance.now();
    if (last !== undefined) gap = Math.max(gap, now - last);
    last = now;
    ticks++;
  };
  channel("http.server.request.start").subscribe(({ request, response }) => {
    const path = request.url.split("?")[0];
    if (last === undefined) {
      sample();
      setInterval(sample, 5).unref();
    }
    if (path === "/api/workflows/test-evidence-audit") {
      pending++;
      audits++;
      response.once("finish", () => { pending--; });
    } else if (pending && path.startsWith("/voice/")) {
      overlap.add(path);
      if (path === "/voice/listener/directive") {
        const started = performance.now();
        response.once("finish", () => {
          if (pending) longestDirectiveMs = Math.max(longestDirectiveMs, performance.now() - started);
        });
      }
    }
  });
  process.on("message", message => {
    if (message !== "measure") return;
    sample();
    process.send({ gap, ticks, audits, overlap: [...overlap], longestDirectiveMs });
  });
}
