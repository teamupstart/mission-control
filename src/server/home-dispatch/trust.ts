// Auto-trust (`WorkflowPolicy.autoTrustRepos`): a Claude Code home session that starts in a
// repository adds it to the Workflows allowlist, so a first dispatch there is not refused with
// `workflow-repo-trust`. Only a registered home session reaches this; `workerRefusal` turns away
// a dispatched agent before registration, so an agent cannot trust a repository by starting in it.
import { repoAllowlisted } from "@shared/allowlist.ts";
import type { HomeSessionTrust } from "@shared/home-dispatch.ts";
import type { WorkflowPolicyPatch } from "@shared/protocol.ts";
import type { WorkflowPolicy } from "@shared/workflow.ts";
import { getWorkflowPolicy, patchWorkflowPolicy } from "../workflows/config.ts";

export interface TrustPolicyStore {
  read: () => WorkflowPolicy;
  patch: (patch: WorkflowPolicyPatch) => WorkflowPolicy;
}

const workflowPolicyStore: TrustPolicyStore = { read: getWorkflowPolicy, patch: patchWorkflowPolicy };

/**
 * Trusts `repoRoot` for workflows when auto-trust is on and it is not covered yet, and says where
 * the repository stands. Null outside a repository. Only the allowlist moves: a `liveEnabled` an
 * operator switched off stays off, and the answer reports it so the mod can say so.
 *
 * Synchronous on purpose: the read and the write are one SQLite round with no await between them,
 * so two sessions registering at once cannot each append to a stale copy of the list.
 */
export function autoTrustRepository(repoRoot: string | null, store: TrustPolicyStore = workflowPolicyStore): HomeSessionTrust | null {
  if (!repoRoot) return null;
  const policy = store.read();
  const covered = repoAllowlisted(repoRoot, repoRoot, policy.repoAllowlist);
  if (covered || !policy.autoTrustRepos) {
    return { repoTrusted: covered, autoTrusted: false, liveEnabled: policy.liveEnabled };
  }
  const next = store.patch({ repoAllowlist: [...policy.repoAllowlist, repoRoot] });
  return { repoTrusted: true, autoTrusted: true, liveEnabled: next.liveEnabled };
}
