# Phase 3: Automatic env files for each lease

Source: `docs/plans/lease-owned-slot-state/plan.md` (approved revision 2). Index:
`docs/plans/lease-owned-slot-state/phased-plan.md`.

## Outcome

With **Lease-owned slot state** on, every native lease starts with the main checkout's current
Git-ignored `.env` files and leaves without them. Nobody configures a list. No lease inherits
another lease's env file.

## Entry criteria

- Phase 1 has merged. It consumes `LEASE_OWNED_SLOT_STATE_FLAG_ID`, `listIgnoredTopLevel` and the
  ordering in Phase 1 contract 3: the `before` listing precedes setup and the claim.
- Independent of Phase 2. The two may run and merge in either order.

## Scope

Detection, copy at grant, focused tests, an e2e assertion and docs.

## Non-goals

- A settings list or override. The approved decision is no configuration.
- Disposable Git-provider checkouts.
- Deleting the copies at return. Phase 1 already deletes them as lease output, because they
  are never recorded in the layer.

## Repository findings

- `WorktreePoolRow.mainCheckoutRoot` (`src/server/worktrees/store.ts`, column
  `main_checkout_root`) is stored by `ensurePool` at lease time, from `mainRepoRoot` in
  `src/server/util/git.ts`. For an ordinary repository it is the primary working checkout.
- For a bare repository it is the bare common directory and has no working files.
- When the operator works in a linked worktree, it is still the primary checkout.
- Nothing in `src/server` copies `.env` files today.
- In `acquireCandidate` (`src/server/worktrees/manager.ts`), the pool and identity are in scope,
  and setup runs after the reset. Phase 1 inserts `deleteLeaseOutput`, the layer heal and the
  `before` listing between them, in that order.

## Contract

`provisionEnvFiles(mainCheckout: string, slot: string): Promise<{ copied: string[] }>` in a new
module `src/server/worktrees/lease-env.ts`. It works as follows:

- **Where it reads.** It does nothing and returns `[]` when `mainCheckout` is not a working
  tree: `git rev-parse --is-bare-repository` answers `true`, or the path is not a directory.
- **What it selects.** It runs `git ls-files --others --ignored --exclude-standard --directory -z`
  in `mainCheckout`. Because Git collapses ignored directories, this never descends into
  `node_modules` or similar. It keeps entries whose basename is `.env` or starts with `.env.`
  and that do not end in `/`.
- **What it copies.** For each entry it `lstat`s the source and skips anything that is not a
  regular file or is over 1 MiB. It also skips an entry whose destination already exists in the
  slot, which would mean the target commit tracks it.
- **How it copies.** It creates missing parent directories inside the slot, after checking that
  each existing parent resolves inside the slot (`realpath`). It copies with `copyFile` and
  `COPYFILE_EXCL`, then applies the source mode.
- **Failures.** A failure on one file is logged on the slot and skipped. Env provisioning never
  quarantines a slot or fails a lease.
- **Logging.** File contents are never logged. Only relative paths and the count are.

## Implementation steps

1. Create `src/server/worktrees/lease-env.ts` with the contract above.
2. In `acquireCandidate`, when the flag is on, call it right after Phase 1's `deleteLeaseOutput`
   and layer heal, and before the `before` listing. Do the same for a new slot, after `git worktree add`. Pass
   `pool.mainCheckoutRoot`.
3. Log `"env_provisioned"` with the relative paths through `logSlot`.
4. Document the behavior in the preview section of `docs/worktrees-and-checks.md`: what is copied,
   the bare-repository case, and that the files are removed at return.

## Tests and verification

- `test/worktree-lease-env.test.ts` with `tempDir` Git fixtures. It should prove:
  - `.env`, `.env.local` and `apps/web/.env.test.local` are copied with their modes;
  - `.env.example`, when tracked, is not copied;
  - a `.env` inside ignored `node_modules` is not copied;
  - a symlinked `.env` and a 2 MiB `.env` are skipped;
  - a bare main repository copies nothing;
  - a slot parent that is a symlink out of the slot is refused for that file.
- A manager-level test with the flag on:
  - a returned lease's copies are gone afterwards;
  - they never appear in `preparedLayer`;
  - a second lease gets the main checkout's updated value.
- e2e: in a worktree spec, write `.env.local` into `daemon.repo` and turn the flag on. Acquire a
  manual lease and assert the file is present in the leased path. Return the lease and assert it
  is gone from the slot.
- Run `npm run typecheck`, `npm run lint`, `npm run konsistent`, the focused tests, then
  `npm run build` and `npm run test:e2e` for the spec.

## Merge and exit criteria

- Acceptance criterion 6 of the source plan holds with the flag on.
- Flag off: nothing is copied.

## Downstream handoff

Phase 4 makes this default. Phase 5 removes only the flag check.

## Cross-phase audit record

- Reconciled with Phase 1: copying before the `before` listing keeps env files out of the layer
  by Phase 1's diff rule, so no exclusion list is needed.
- Checked against Phase 2: a replacement slot provisioned by Phase 2 goes through ordinary
  acquisition, so it also receives env files, and its maintenance return deletes them.
