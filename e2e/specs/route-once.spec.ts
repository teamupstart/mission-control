import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { expect, type Route, test } from "@playwright/test";
import { routeOnce } from "../fixtures/route-once.ts";

// The scenario behind a voice spec that failed on main: the page asks the daemon to do something,
// the test changes daemon state while that request is held, and the state change reaches the
// page as a stream event that makes it read again. The read must complete.
const ROUNDS = 30;

test("a held first request does not strand a read the page starts from a stream event", async ({ browser }) => {
  test.setTimeout(120_000);
  const streams = new Set<ServerResponse>();
  const server = createServer((request, response) => {
    const path = new URL(request.url ?? "/", "http://stub").pathname;
    if (path === "/events") {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(":open\n\n");
      streams.add(response);
      response.on("close", () => streams.delete(response));
    } else if (path === "/poll") {
      // A long read, as the daemon holds while a reply is spoken.
      setTimeout(() => response.end("done"), 4_000).unref();
    } else if (path === "/mute") {
      for (const stream of streams) stream.write("data: muted\n\n");
      response.end("ok");
    } else if (path === "/switch") {
      response.writeHead(409, { "content-type": "application/json" }).end("{}");
    } else if (path === "/speaker") {
      response.writeHead(200, { "content-type": "application/json" }).end('{"muted":true}');
    } else {
      response.writeHead(200, { "content-type": "text/html" }).end("<html></html>");
    }
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    for (let round = 0; round < ROUNDS; round++) {
      const context = await browser.newContext();
      try {
        const page = await context.newPage();
        await page.goto(base + "/");
        await page.evaluate(() => {
          void fetch("/poll");
          Reflect.set(window, "speakerRead", new Promise<number>(resolve => {
            new EventSource("/events").onmessage = () => { void fetch("/speaker").then(reply => resolve(reply.status)); };
          }));
        });
        let handled = 0;
        await routeOnce(page, base + "/switch", async route => {
          handled++;
          await context.request.get(base + "/mute");
          await route.continue();
        });
        const [first, read, second] = await page.evaluate(async () => {
          const first = await fetch("/switch", { method: "PUT", body: "{}" }).then(reply => reply.status);
          const read = await Promise.race([
            Reflect.get(window, "speakerRead") as Promise<number>,
            new Promise<string>(resolve => setTimeout(() => resolve("pending after 5s"), 5_000)),
          ]);
          const second = await fetch("/switch", { method: "PUT", body: "{}" }).then(reply => reply.status);
          return [first, read, second];
        });
        expect([round, first, read, second, handled]).toEqual([round, 409, 200, 409, 1]);
      } finally {
        await context.close();
      }
    }
  } finally {
    for (const stream of streams) stream.end();
    server.close();
  }
});

// The scenario behind `focused-inbox-summaries.spec.ts` failing on CI: a stub answers one request,
// and the next stub is registered just after. With `page.route(url, handler, { times: 1 })` the
// spent route leaves the page with no routes, and Playwright clears interception without awaiting
// it. The server applies a route registered during that clear and then the clear wipes it, so the
// next request reaches the real server. Registering from a timer in the spent handler lands inside
// that window every time: with `times: 1` in place of `routeOnce`, every round here reached the
// server. Every stub must answer.
test("a stub registered just after another stub answered still answers its request", async ({ browser }) => {
  test.setTimeout(120_000);
  const server = createServer((request, response) => {
    const path = new URL(request.url ?? "/", "http://stub").pathname;
    if (path === "/reply" || path === "/batch") response.writeHead(200, { "content-type": "application/json" }).end("{}");
    else response.writeHead(200, { "content-type": "text/html" }).end("<html></html>");
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const answer = (status: number) => (route: Route) => route.fulfill({ status, contentType: "application/json", body: "{}" });
  try {
    for (let round = 0; round < ROUNDS; round++) {
      const context = await browser.newContext();
      try {
        const page = await context.newPage();
        await page.goto(base + "/");
        let next: Promise<void> | undefined;
        await routeOnce(page, base + "/reply", async route => {
          await answer(409)(route);
          // After the handler returns, so the registration lands as Playwright finishes with this route.
          next = new Promise<void>((resolve, reject) => {
            setTimeout(() => routeOnce(page, base + "/batch", answer(503)).then(resolve, reject), 0);
          });
        });
        const reply = await page.evaluate(() => fetch("/reply", { method: "POST" }).then(response => response.status));
        await expect.poll(() => next !== undefined).toBe(true);
        await next;
        const batch = await page.evaluate(() => fetch("/batch", { method: "POST" }).then(response => response.status));
        const later = await page.evaluate(() => fetch("/reply", { method: "POST" }).then(response => response.status));
        expect([round, reply, batch, later]).toEqual([round, 409, 503, 200]);
      } finally {
        await context.close();
      }
    }
  } finally {
    server.close();
  }
});
