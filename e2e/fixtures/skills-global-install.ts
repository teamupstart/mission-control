import { expect } from "@playwright/test";
import type { DaemonHandle } from "./daemon.ts";

/**
 * Turn on "Also install for sessions Mission Control didn't start" before the session-scoped
 * skills preview, so the reconciler keeps the machine-wide links when the preview turns on.
 *
 * For a spec about the duplicate rule: with the links kept, a session's own folder leaves out
 * every skill a link delivers, and removing one link by hand is what puts that skill in the
 * folder. Without the switch the preview removes every link Mission Control created
 * (`skills-global-install.spec.ts`).
 */
export async function keepGlobalSkillLinks(daemon: DaemonHandle): Promise<void> {
  const response = await fetch(`${daemon.baseURL}/api/skills/config`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ globalInstall: true }),
  });
  expect(response.ok, await response.text()).toBe(true);
}

/**
 * Wait until the daemon itself has the session-scoped skills preview on.
 *
 * The flag row reads "on" as soon as it is clicked, before its request lands, and turning the flag
 * on reconciles the global folders. A link a spec removes by hand in that gap is written straight
 * back. The skills view reports `delivery` only once the stored flag is on, and the reconcile runs
 * in the same synchronous step as that store, so once the view shows it the reconcile is done.
 */
export async function waitForSessionScopedSkills(daemon: DaemonHandle): Promise<void> {
  await expect.poll(async () => {
    const view = await (await fetch(`${daemon.baseURL}/api/skills`)).json() as { delivery: unknown };
    return view.delivery !== null;
  }, { message: "the daemon has the session-scoped skills preview on" }).toBe(true);
}
