import type { DaemonHandle } from "./daemon.ts";

/**
 * Switch Guided tours in Setup off, so the Settings sidebar's **Help & tours** links are where a
 * tour starts. The flag is on by default, which puts the tours in Settings > Setup > Guided tours
 * instead; a spec that starts a tour from the sidebar and checks that it returns to that Settings
 * page says so by calling this first. `setup-tours.spec.ts` covers the gallery itself.
 */
export async function pinSidebarTourLinks(daemon: DaemonHandle): Promise<void> {
  const response = await fetch(`${daemon.baseURL}/api/feature-flags`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ kind: "flag", id: "setup-tours", enabled: false }),
  });
  if (!response.ok) throw new Error(`switching Guided tours in Setup off answered ${response.status}`);
}
