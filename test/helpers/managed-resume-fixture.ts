import { after, afterEach } from "node:test";
import { build } from "esbuild";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { writeMcpFixture } from "./mcp-fixture.ts";

/** Give the guard an unambiguous inventory so unrelated host processes cannot keep a fixture lease alive. */
export function writeResumeProcessInventory(home: string): string {
  const ps = join(home, "unambiguous-ps");
  writeFileSync(ps, `#!/bin/sh
date='Wed Sep 30 12:34:56 2026'
if [ "$1" = '-p' ]; then
  printf '%s\\n' "$date"
else
  printf '1 0 %s\\n%s 1 %s\\n' "$date" "$PPID" "$date"
fi
`, { mode: 0o755 });
  return ps;
}

/** Source-only tests build the guard into their fixture, never depend on dist/. */
export async function installManagedResumeTools(home: string): Promise<() => void> {
  mkdirSync(home, { recursive: true });
  const { MISSION_MCP_TOOLS } = await import("../../src/server/mission-mcp.ts");
  const prior = { guard: process.env.MISSION_RESUME_GUARD, mcp: process.env.MISSION_MCP_SERVER };
  const guard = join(home, "resume-guard.mjs");
  await build({ entryPoints: ["src/server/terminal/resume-guard.ts"], outfile: guard, bundle: true,
    platform: "node", format: "esm", target: "node24", alias: { "@shared": "./src/shared" } });
  const mcp = writeMcpFixture(join(home, "mcp.mjs"), MISSION_MCP_TOOLS);
  process.env.MISSION_RESUME_GUARD = guard;
  process.env.MISSION_MCP_SERVER = mcp;
  return () => {
    if (prior.guard === undefined) delete process.env.MISSION_RESUME_GUARD;
    else process.env.MISSION_RESUME_GUARD = prior.guard;
    if (prior.mcp === undefined) delete process.env.MISSION_MCP_SERVER;
    else process.env.MISSION_MCP_SERVER = prior.mcp;
  };
}

export async function managedResumeFixture(home: string): Promise<void> {
  const { managedResumeRoot, recheckManagedResumes } = await import("../../src/server/harness/resume.ts");
  const { revokeResumeLease } = await import("../../src/server/terminal/resume-lease.ts");
  const restore = await installManagedResumeTools(home);
  const root = managedResumeRoot();
  afterEach(async () => {
    for (const status of recheckManagedResumes()) revokeResumeLease(status.lease);
    // Each case owns a whole synthetic launch attempt, including its durable continuity guard.
    const { openDb } = await import("../../src/server/db.ts");
    openDb().exec("DELETE FROM session_runtime_transfers");
  });
  after(() => {
    restore();
    rmSync(root, { recursive: true, force: true });
  });
}
