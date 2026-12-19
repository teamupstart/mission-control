import type { Page, Route } from "@playwright/test";

export type RouteOverride = (route: Route) => Promise<void>;

export interface SwitchableRoute {
  /**
   * Answer every request that arrives from now on with `override`, or pass it on unchanged when
   * `override` is `null`. Resolves once every request already being answered has finished, so a
   * reload or a daemon write that follows cannot race a response that is still being written.
   */
  use(override: RouteOverride | null): Promise<void>;
}

/**
 * One route for `url` for the rest of the page's life, whose answer a test switches with `use`.
 *
 * Use this instead of `page.route(url, a)`, `page.unrouteAll(...)`, `page.route(url, b)` when the
 * page can have more than one matching request in flight, as a dashboard does when a stream event
 * reads a run again while the reload's own read is still open. `unrouteAll` empties the page's
 * route list before it waits for running handlers, even with `{ behavior: "wait" }`. The first of
 * two running handlers to finish then sees that empty list and has Playwright switch interception
 * off for the whole page, and switching it off passes every request still being handled on to the
 * network. The second handler's `route.fulfill` then fails with `Route is already handled!`, and
 * the page gets the unmodified response. `workflow-next-move.spec.ts` failed that way on two main
 * runs, and `specs/switchable-route.spec.ts` holds two requests across a switch to keep this fixed.
 *
 * Each request is answered by the override in force when it arrived. The route stays registered
 * until the page closes; with `null` in force it falls through to the next matching route, or to
 * the network, exactly as an unrouted request would.
 */
export async function routeSwitchable(
  page: Page,
  url: string | RegExp,
  override: RouteOverride | null = null,
): Promise<SwitchableRoute> {
  let current = override;
  const running = new Set<Promise<void>>();
  await page.route(url, async route => {
    const answer = current;
    if (!answer) return route.fallback();
    const handling = answer(route);
    running.add(handling);
    try {
      await handling;
    } finally {
      running.delete(handling);
    }
  });
  return {
    async use(next) {
      current = next;
      // A handler that threw has already failed the test through Playwright; only wait it out.
      await Promise.allSettled(running);
    },
  };
}
