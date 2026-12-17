// Auto-trust (`WorkflowPolicy.autoTrustRepos`): a Claude Code home session that starts in a
// repository adds it to the Workflows allowlist, so a first dispatch there is not refused with
// `workflow-repo-trust`. Only a registered home session reaches this; `workerRefusal` turns away
// a dispatched agent before registration, so an agent cannot trust a repository by starting in it.
import { z } from "zod";
import { repoAllowlisted } from "@shared/allowlist.ts";
import type { HomeSessionTrust } from "@shared/home-dispatch.ts";
import { REPO_ALLOWLIST_MAX, type WorkflowPolicyPatch } from "@shared/protocol.ts";
import type { WorkflowPolicy } from "@shared/workflow.ts";
import { existingWriterBroadEntryRefusal } from "../trust/folder-validation.ts";
import { getWorkflowPolicy, liveDeliverySet, markLiveDeliverySet, patchWorkflowPolicy } from "../workflows/config.ts";

export interface TrustPolicyStore {
  read: () => WorkflowPolicy;
  patch: (patch: WorkflowPolicyPatch) => WorkflowPolicy;
  /** Whether the operator has ever set Live delivery. False only on an install no one has set it on yet. */
  liveDeliverySet: () => boolean;
  /** Records that the operator has set Live delivery. Idempotent. */
  markLiveDeliverySet: () => void;
}

const workflowPolicyStore: TrustPolicyStore = { read: getWorkflowPolicy, patch: patchWorkflowPolicy, liveDeliverySet, markLiveDeliverySet };

/**
 * Trusts `repoRoot` for workflows when auto-trust is on and it is not covered yet, and says where
 * the repository stands. Only a session's first registration grants: a retry or a poll after a
 * restart reports current trust, so a repository the operator removed from the list stays removed.
 * Null outside a repository. Only the allowlist moves: a `liveEnabled` an
 * operator switched off stays off, and the answer reports it so the mod can say so.
 *
 * Synchronous on purpose: the read and the write are one SQLite round with no await between them,
 * so two sessions registering at once cannot each append to a stale copy of the list.
 */
export function autoTrustRepository(
  repoRoot: string | null,
  store: TrustPolicyStore = workflowPolicyStore,
  /** False for a session that registered before: it is told where its repository stands and nothing is granted. */
  grant = true,
): HomeSessionTrust | null {
  if (!repoRoot) return null;
  const policy = store.read();
  const covered = repoAllowlisted(repoRoot, repoRoot, policy.repoAllowlist);
  if (covered || !grant || !policy.autoTrustRepos) {
    return { repoTrusted: covered, autoTrusted: false, liveEnabled: policy.liveEnabled };
  }
  // A repository at the home directory (a dotfiles checkout) or around Mission Control's own
  // state would trust every repository beneath it, so auto-trust never writes one while the
  // `trusted-folders` preview is on.
  const broad = existingWriterBroadEntryRefusal(repoRoot);
  if (broad) {
    console.error(`[trust] not trusting ${repoRoot}: ${broad}`);
    return { repoTrusted: false, autoTrusted: false, liveEnabled: policy.liveEnabled };
  }
  // Registration must go on whatever the policy's state: a full list would be refused (and a read
  // of an over-long one resets the whole policy), and a policy that needs repair makes the patch
  // throw. Either way the repository is simply not trusted, and the operator's policy is untouched.
  if (policy.repoAllowlist.length >= REPO_ALLOWLIST_MAX) {
    console.error(`[trust] not trusting ${repoRoot}: the Workflows allowlist already holds ${REPO_ALLOWLIST_MAX} repositories`);
    return { repoTrusted: false, autoTrusted: false, liveEnabled: policy.liveEnabled };
  }
  try {
    const next = store.patch({ repoAllowlist: [...policy.repoAllowlist, repoRoot] });
    return { repoTrusted: true, autoTrusted: true, liveEnabled: next.liveEnabled };
  } catch (err) {
    console.error(`[trust] not trusting ${repoRoot}:`, err instanceof Error ? err.message : String(err));
    return { repoTrusted: false, autoTrusted: false, liveEnabled: policy.liveEnabled };
  }
}

/**
 * What `mctl trust` asks the daemon to change. The daemon applies it to the policy as it is now, so
 * a grant or revoke never writes back an older copy of the allowlist over an entry that auto-trust
 * (or the dashboard) added a moment earlier. `enableLive` is separate and explicit. `firstSetup` is
 * `mctl setup`'s way: Live delivery is turned on only if the operator has never set it (the daemon
 * decides, against its own marker), and the choice is recorded either way, so a rerun never undoes
 * an opt-out.
 */
export const WorkflowTrustChangeSchema = z.discriminatedUnion("op", [
  z.strictObject({ op: z.literal("grant"), repo: z.string().min(1).max(4096), enableLive: z.boolean(), firstSetup: z.boolean().optional() }),
  z.strictObject({ op: z.literal("revoke"), repo: z.string().min(1).max(4096) }),
  // Only the machine-wide switch: no repository entry is read or written.
  z.strictObject({ op: z.literal("enable-live") }),
]);
export type WorkflowTrustChange = z.infer<typeof WorkflowTrustChangeSchema>;

export interface TrustChangeResult {
  policy: WorkflowPolicy;
  liveChanged: boolean;
  /** The repository's own entry was added (grant) or removed (revoke). */
  repoChanged: boolean;
  /** This was the first time Live delivery was set on this install, and a first-setup grant turned it on. */
  liveFirstSet: boolean;
}

/** An allowlist entry without a trailing slash, as `repoAllowlisted` compares it. */
const stripSlash = (entry: string): string => (entry.length > 1 && entry.endsWith("/") ? entry.slice(0, -1) : entry);

/**
 * Applies one grant or revoke against the current policy. Synchronous for the same reason as
 * `autoTrustRepository`: the read and the write have no await between them, so they share one
 * update boundary with auto-trust. Throws when the list is full or the policy refuses the write.
 */
export function changeRepositoryTrust(change: WorkflowTrustChange, store: TrustPolicyStore = workflowPolicyStore): TrustChangeResult {
  const current = store.read();
  const patch: WorkflowPolicyPatch = {};
  let liveChanged = false;
  let repoChanged = false;
  let liveFirstSet = false;
  // The operator chose Live delivery by asking for it, so the choice is recorded even when it was already on.
  let liveChosen = false;
  if (change.op === "grant") {
    liveFirstSet = change.firstSetup === true && !store.liveDeliverySet();
    liveChosen = change.enableLive || liveFirstSet;
    if ((change.enableLive || liveFirstSet) && !current.liveEnabled) {
      patch.liveEnabled = true;
      liveChanged = true;
    }
    if (!repoAllowlisted(change.repo, change.repo, current.repoAllowlist)) {
      const broad = existingWriterBroadEntryRefusal(change.repo);
      if (broad) throw new Error(broad);
      if (current.repoAllowlist.length >= REPO_ALLOWLIST_MAX) {
        throw new Error(`the Workflows allowlist already holds ${REPO_ALLOWLIST_MAX} repositories`);
      }
      patch.repoAllowlist = [...current.repoAllowlist, change.repo];
      repoChanged = true;
    }
  } else if (change.op === "enable-live") {
    liveChosen = true;
    if (!current.liveEnabled) {
      patch.liveEnabled = true;
      liveChanged = true;
    }
  } else {
    const kept = current.repoAllowlist.filter((entry) => stripSlash(entry) !== stripSlash(change.repo));
    if (kept.length !== current.repoAllowlist.length) {
      patch.repoAllowlist = kept;
      repoChanged = true;
    }
  }
  const policy = liveChanged || repoChanged ? store.patch(patch) : current;
  if (liveChosen) store.markLiveDeliverySet();
  return { policy, liveChanged, repoChanged, liveFirstSet };
}
