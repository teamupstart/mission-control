import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { expect, test } from "@playwright/test";
import { routeSwitchable } from "../fixtures/switchable-route.ts";

// The scenario behind `workflow-next-move.spec.ts` failing on main: the test rewrites a read, the
// page has two of those reads open at once, and the test switches the rewrite off while both are
// still being answered. Each held read must still get the rewrite it arrived under. Switching by
// `unrouteAll({ behavior: "wait" })` failed every round of this with `Route is already handled!`.
const ROUNDS = 5;

test("switching a route's answer leaves both reads already being answered intact", async ({ browser }) => {
  const server = createServer((request, response) => {
    if (request.url === "/detail") {
      response.writeHead(200, { "content-type": "application/json" }).end('{"phase":"real"}');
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
        const releases: Array<() => void> = [];
        const failures: string[] = [];
        let bothHeld!: () => void;
        const held = new Promise<void>(resolve => { bothHeld = resolve; });
        const detail = await routeSwitchable(page, base + "/detail", async route => {
          const response = await route.fetch();
          const released = new Promise<void>(resolve => releases.push(resolve));
          if (releases.length === 2) bothHeld();
          await released;
          try {
            await route.fulfill({ response, json: { phase: "rewritten" } });
          } catch (error) {
            failures.push(String(error));
            throw error;
          }
        });

        // Two reads at once, uncached as the dashboard's are, so neither waits on the other.
        const reads = page.evaluate(() => Promise.all(
          [0, 1].map(() => fetch("/detail", { cache: "no-store" }).then(reply => reply.json())),
        ));
        await held;

        let switched = false;
        const switching = detail.use(null).then(() => { switched = true; });
        releases[0]!();
        // The first read finishes alone; the switch still waits for the second held read.
        await new Promise(resolve => setTimeout(resolve, 100));
        expect(switched).toBe(false);
        releases[1]!();
        await switching;

        expect({ round, reads: await reads, failures }).toEqual({
          round,
          reads: [{ phase: "rewritten" }, { phase: "rewritten" }],
          failures: [],
        });
        // A read after the switch reaches the server unchanged.
        expect(await page.evaluate(() => fetch("/detail", { cache: "no-store" }).then(reply => reply.json())))
          .toEqual({ phase: "real" });
      } finally {
        await context.close();
      }
    }
  } finally {
    server.close();
  }
});
