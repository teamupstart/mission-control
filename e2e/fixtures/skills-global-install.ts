import { expect } from "@playwright/test";
import { SESSION_SCOPED_SKILLS_FLAG_ID } from "../../src/shared/feature-flag-registry.ts";
import type { DaemonHandle } from "./daemon.ts";

/** Keep links for specs that exercise how a bundle omits skills already delivered globally. */
export async function keepGlobalSkillLinks(daemon: DaemonHandle): Promise<void> {
  const response = await fetch(`${daemon.baseURL}/api/skills/config`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ globalInstall: true }),
  });
  expect(response.ok, await response.text()).toBe(true);
}

/** Select the legacy global-only path in tests that cover explicit opt-outs. */
export async function disableSessionScopedSkills(daemon: DaemonHandle): Promise<void> {
  const response = await fetch(`${daemon.baseURL}/api/feature-flags`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ kind: "flag", id: SESSION_SCOPED_SKILLS_FLAG_ID, enabled: false }),
  });
  expect(response.ok, await response.text()).toBe(true);
}
