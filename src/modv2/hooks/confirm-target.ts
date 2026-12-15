/**
 * One active confirmation target per conversation. `start_dispatch` and `workflow_fix` each hold a
 * proposal that the person's next reply can approve. If both could be pending at once, one "yes" given to
 * the later proposal would also approve the earlier one the person had declined ("leave it blocked", then
 * "file a follow-up task", then "yes"). Whichever tool makes a new proposal claims the target, which
 * drops the other's pending proposal, so a reply always has exactly one thing to approve.
 */
const cancels = new Map<string, () => void>();

/** Registers how a tool drops its own pending proposal. Called once, when the tool's module loads. */
export function registerConfirmTarget(owner: string, drop: () => void): void {
  cancels.set(owner, drop);
}

/** `owner` has made a new proposal: every other tool's pending proposal is dropped. */
export function claimConfirmTarget(owner: string): void {
  for (const [other, drop] of cancels) if (other !== owner) drop();
}
