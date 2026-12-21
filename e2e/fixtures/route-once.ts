import type { Page, Route } from "@playwright/test";

/**
 * Run `handler` for the first request that matches `url`, and let every later one through.
 *
 * Use this instead of `page.route(url, handler, { times: 1 })` when the handler does work (a
 * daemon write, a held request) and the page can issue other requests while it runs. A route
 * registered with `times` is removed the moment its count is spent, and Playwright then turns
 * interception off for the whole page. A request the page starts while interception is being
 * switched off can be paused and never resumed, so a `fetch` that nothing in the test touches
 * stays pending forever. Against a stub server with a Server-Sent Events stream, a held
 * `page.route(url, handler, { times: 1 })` request and an event-triggered `fetch` to another URL, about
 * one run in eight hung that fetch on Playwright 1.62.1 with Node 24.24.0. The same scenario
 * with this helper hung none in 80 runs.
 *
 * The same switch-off loses a route registered while it runs. Playwright clears interception
 * without awaiting it, so a stub added right after a spent `times` route can reach Playwright's
 * server first, leave its interceptor state as it was, and then be dropped when the clear finishes.
 * The request it was meant to answer reaches the real server. Because this helper's route is never
 * spent, the page never runs out of routes and the clear never starts.
 *
 * The route stays registered until the page closes. A request this helper does not run the
 * handler for goes on to the next matching route, or to the network, exactly as it would have.
 */
export async function routeOnce(
  page: Page,
  url: string | RegExp,
  handler: (route: Route) => Promise<void>,
): Promise<void> {
  let handled = false;
  await page.route(url, async route => {
    if (handled) return route.fallback();
    handled = true;
    await handler(route);
  });
}
