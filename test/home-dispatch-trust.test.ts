// Auto-trust at registration (`src/server/home-dispatch/trust.ts`) against an injected policy store,
// so the refusals a real policy can produce are reachable without damaging one.
import assert from "node:assert/strict";
import test from "node:test";
import { realpathSync } from "node:fs";
import { tempDir } from "./temp-root.mjs";

// Above the imports: `openDb` refuses a state dir this file did not name.
process.env.MISSION_HOME = realpathSync(tempDir("mission-trust-"));

const { autoTrustRepository } = await import("../src/server/home-dispatch/trust.ts");
const { DEFAULT_WORKFLOW_POLICY } = await import("../src/shared/workflow.ts");
const { REPO_ALLOWLIST_MAX } = await import("../src/shared/protocol.ts");

type Policy = typeof DEFAULT_WORKFLOW_POLICY;
type WorkflowPolicyPatch = Parameters<NonNullable<Parameters<typeof autoTrustRepository>[1]>["patch"]>[0];

function store(over: Partial<Policy>, failWith?: Error) {
  const state: Policy = { ...DEFAULT_WORKFLOW_POLICY, ...over };
  const calls: unknown[] = [];
  return {
    calls,
    read: () => state,
    patch: (p: WorkflowPolicyPatch) => {
      calls.push(p);
      if (failWith) throw failWith;
      if (p.repoAllowlist) state.repoAllowlist = p.repoAllowlist;
      return state;
    },
  };
}

test("a repository outside the list is added once, and a repeat adds nothing", () => {
  const s = store({ repoAllowlist: [] });
  assert.deepEqual(autoTrustRepository("/r/a", s), { repoTrusted: true, autoTrusted: true, liveEnabled: true });
  assert.deepEqual(autoTrustRepository("/r/a", s), { repoTrusted: true, autoTrusted: false, liveEnabled: true });
  assert.equal(s.calls.length, 1);
});

test("a full allowlist trusts nothing and writes nothing, so registration still answers", () => {
  const full = Array.from({ length: REPO_ALLOWLIST_MAX }, (_, i) => "/r/" + i);
  const s = store({ repoAllowlist: full });
  assert.deepEqual(autoTrustRepository("/r/new", s), { repoTrusted: false, autoTrusted: false, liveEnabled: true });
  assert.equal(s.calls.length, 0, "the policy is not rewritten past its limit");
});

test("a policy that refuses the write leaves the repository untrusted instead of failing registration", () => {
  const s = store({ repoAllowlist: [] }, new Error("unreadable Workflow retention"));
  assert.deepEqual(autoTrustRepository("/r/a", s), { repoTrusted: false, autoTrusted: false, liveEnabled: true });
});
