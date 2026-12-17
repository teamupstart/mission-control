// Auto-trust at registration (`src/server/home-dispatch/trust.ts`) against an injected policy store,
// so the refusals a real policy can produce are reachable without damaging one.
import assert from "node:assert/strict";
import test from "node:test";
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { tempDir } from "./temp-root.mjs";

// Above the imports: `openDb` refuses a state dir this file did not name.
process.env.MISSION_HOME = realpathSync(tempDir("mission-trust-"));

const { autoTrustRepository, changeRepositoryTrust, WorkflowTrustChangeSchema } = await import("../src/server/home-dispatch/trust.ts");
const { DEFAULT_WORKFLOW_POLICY } = await import("../src/shared/workflow.ts");
const { REPO_ALLOWLIST_MAX } = await import("../src/shared/protocol.ts");
const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
const { TRUSTED_FOLDERS_FLAG_ID } = await import("../src/shared/feature-flag-registry.ts");
const trustedFolders = (enabled: boolean) => applyFeatureFlagIntent({ kind: "flag", id: TRUSTED_FOLDERS_FLAG_ID, enabled });

type Policy = typeof DEFAULT_WORKFLOW_POLICY;
type WorkflowPolicyPatch = Parameters<NonNullable<Parameters<typeof autoTrustRepository>[1]>["patch"]>[0];

function store(over: Partial<Policy>, failWith?: Error) {
  const state: Policy = { ...DEFAULT_WORKFLOW_POLICY, ...over };
  const calls: unknown[] = [];
  let liveSet = true;
  return {
    calls,
    liveDeliverySet: () => liveSet,
    read: () => state,
    patch: (p: WorkflowPolicyPatch) => {
      calls.push(p);
      if (failWith) throw failWith;
      if (p.repoAllowlist) state.repoAllowlist = p.repoAllowlist;
      if (p.liveEnabled !== undefined) { state.liveEnabled = p.liveEnabled; liveSet = true; }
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

test("with trusted folders on, a repository at the home directory or around Mission Control's state is never auto-trusted", (t) => {
  trustedFolders(true);
  t.after(() => trustedFolders(false));
  const s = store({ repoAllowlist: [] });
  for (const repo of [homedir(), "/", process.env.MISSION_HOME!]) {
    assert.deepEqual(autoTrustRepository(repo, s), { repoTrusted: false, autoTrusted: false, liveEnabled: true }, repo);
  }
  assert.equal(s.calls.length, 0);
});

test("with trusted folders off, auto-trust and a grant write a broad entry as before", () => {
  trustedFolders(false);
  const s = store({ repoAllowlist: [] });
  assert.deepEqual(autoTrustRepository(homedir(), s), { repoTrusted: true, autoTrusted: true, liveEnabled: true });
  assert.equal(changeRepositoryTrust({ op: "grant", repo: "/", enableLive: false }, s).repoChanged, true);
  assert.deepEqual(s.read().repoAllowlist, [homedir(), "/"]);
});

// `changeRepositoryTrust` is the daemon's one boundary for the operator's grant and revoke, shared with auto-trust.

test("with trusted folders on, a grant of a broad entry throws with its sentence and writes nothing", (t) => {
  trustedFolders(true);
  t.after(() => trustedFolders(false));
  const s = store({ repoAllowlist: [] });
  assert.throws(() => changeRepositoryTrust({ op: "grant", repo: homedir(), enableLive: true }, s), /at or above your home directory/);
  assert.throws(() => changeRepositoryTrust({ op: "grant", repo: "/", enableLive: false }, s), /is the filesystem root/);
  assert.throws(() => changeRepositoryTrust({ op: "grant", repo: process.env.MISSION_HOME!, enableLive: false }, s), /is Mission Control's state directory/);
  assert.equal(s.calls.length, 0);
});

test("a grant applies to the policy as it is now, so an entry added meanwhile survives", () => {
  const s = store({ repoAllowlist: ["/seed"], liveEnabled: false });
  s.read().repoAllowlist.push("/auto/trusted");
  const result = changeRepositoryTrust({ op: "grant", repo: "/r/a", enableLive: true }, s);
  assert.deepEqual(result, { policy: s.read(), liveChanged: true, repoChanged: true, liveFirstSet: false });
  assert.deepEqual(s.read().repoAllowlist, ["/seed", "/auto/trusted", "/r/a"]);
  assert.equal(s.read().liveEnabled, true);
});

test("a grant without enableLive leaves Live delivery as the operator set it", () => {
  const s = store({ repoAllowlist: [], liveEnabled: false });
  const result = changeRepositoryTrust({ op: "grant", repo: "/r/a", enableLive: false }, s);
  assert.equal(result.liveChanged, false);
  assert.equal(s.read().liveEnabled, false);
  assert.deepEqual(s.read().repoAllowlist, ["/r/a"]);
});

test("a repeated grant or a covered repository writes nothing", () => {
  const s = store({ repoAllowlist: ["/r"], liveEnabled: true });
  assert.deepEqual(changeRepositoryTrust({ op: "grant", repo: "/r/a", enableLive: false }, s).repoChanged, false);
  assert.equal(s.calls.length, 0);
});

test("an explicit Live delivery grant records the choice even when nothing else moves", () => {
  const s = store({ repoAllowlist: ["/r"], liveEnabled: true });
  const result = changeRepositoryTrust({ op: "grant", repo: "/r/a", enableLive: true }, s);
  assert.equal(result.repoChanged, false);
  assert.equal(result.liveChanged, false);
  assert.deepEqual(s.calls, [{ liveEnabled: true }], "one mutation, carrying only the choice");
});

test("a grant into a full allowlist throws and writes nothing", () => {
  const s = store({ repoAllowlist: Array.from({ length: REPO_ALLOWLIST_MAX }, (_, i) => "/r/" + i) });
  assert.throws(() => changeRepositoryTrust({ op: "grant", repo: "/new", enableLive: false }, s), /already holds/);
  assert.equal(s.calls.length, 0);
});

test("a revoke removes the entry, tolerating a trailing slash, and leaves the rest", () => {
  const s = store({ repoAllowlist: ["/r/a/", "/r/b"] });
  const result = changeRepositoryTrust({ op: "revoke", repo: "/r/a" }, s);
  assert.equal(result.repoChanged, true);
  assert.deepEqual(s.read().repoAllowlist, ["/r/b"]);
  assert.equal(changeRepositoryTrust({ op: "revoke", repo: "/r/a" }, s).repoChanged, false);
});

test("a revoke with a trailing slash removes the same entry as one without", () => {
  const s = store({ repoAllowlist: ["/r/a", "/r/b/"] });
  assert.equal(changeRepositoryTrust({ op: "revoke", repo: "/r/a/" }, s).repoChanged, true);
  assert.equal(changeRepositoryTrust({ op: "revoke", repo: "/r/b" }, s).repoChanged, true);
  assert.deepEqual(s.read().repoAllowlist, []);
});

test("the request schema is strict and names exactly one repository", () => {
  assert.equal(WorkflowTrustChangeSchema.safeParse({ op: "grant", repo: "/r", enableLive: true }).success, true);
  assert.equal(WorkflowTrustChangeSchema.safeParse({ op: "revoke", repo: "/r" }).success, true);
  assert.equal(WorkflowTrustChangeSchema.safeParse({ op: "grant", repo: "", enableLive: true }).success, false);
  assert.equal(WorkflowTrustChangeSchema.safeParse({ op: "revoke", repo: "/r", repoAllowlist: [] }).success, false);
  assert.equal(WorkflowTrustChangeSchema.safeParse({ op: "grant", repo: "/r" }).success, false);
});
