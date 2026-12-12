# Phase 4: Global install switch and global link cleanup

## Outcome

With the flag on:

- Mission Control stops writing `mission-*` links into the global skill folders, and removes the ones it created, for every harness that has session delivery. Sessions started outside Mission Control no longer load the skills.
- The Settings, Skills panel offers **"Also install for sessions Mission Control didn't start"** (off by default, one switch for all harnesses) and shows each harness's delivery.
- The first removal raises one attention-inbox item.

## Entry criteria

Phases 2 and 3 have merged (so Phase 1 has too). Every harness with a `skills` capability now declares `sessionSkills`.

## Scope

The `globalInstall` setting, the Skills panel switch, copy and status, the reconciler following the predicates, the pre-removal bundle refresh, the one-time notice, and the docs for this behaviour.

**Non-goals:** the default-on flip and the reversal narrative (Phase 5), and flag retirement (deferred).

## Repository findings and inherited contracts

- `SkillsConfig` lives at `src/shared/protocol.ts:3092`. The patch schema picks the editable fields at `:3156`.
- The reconciler is `src/server/skills/reconcile.ts`. Its removal discipline (prefix, symlink-only, catalog target, and the test-isolation guards) must be reused, not reimplemented.
- Settings changes follow the onboarding contract in `CONTRIBUTING.md#onboard-a-setting`: a stable key, read and write behaviour, an access policy, and `mission_settings` find, get and set.
- The attention-inbox owner is to be chosen (phased-plan finding F3).
- Inherited: the predicates from Phase 1, with the switch now supplied to `globalDelivery` only; the duplicate rule's retiring-folder set from Phase 1; and the `sessionSkills` declarations from Phases 1 to 3.

## Implementation steps

1. Add `globalInstall: boolean` (default false) to `SkillsConfig` and the patch schema. Declare the setting per the onboarding contract.
2. Supply the switch to `globalDelivery`, reading it from config. `sessionDelivery` does not read it (contract 5): with the switch on, sessions keep their bundles, and the duplicate rule leaves out skills that the restored links deliver. Signatures are unchanged.
3. Reconciler:
   - For each global folder, write links only when `globalDelivery` holds for every harness that writes that folder.
   - Otherwise remove only the links we own.
   - Treat `~/.agents/skills` as writable only when Codex's `globalDelivery` holds.
   - Run at daemon start and on any flag or switch change. Turning the switch on writes links back; turning it off clears them through step 4.
4. **Before removing any link**, for each folder being cleared:
   - call `markRetiringSkillFolders` with that folder, so the duplicate rule ignores its links (the Phase 1 contract);
   - call `updateLiveBundles` so every live session of a harness that reads the folder gets the copies, and owe those sessions a reload;
   - remove the owned links;
   - call `clearRetiringSkillFolders`.

   Launches during this window also get the copies, because the mark is already set.
5. **One-time notice:**
   - Read `src/shared/alerts.ts`, the web attention hooks and `src/server/product-issues.ts`, and raise the notice through the existing daemon-originated owner.
   - Store a marker in `app_config` so it fires once.
   - The item names the folders and links removed, and says the switch restores them.
   - If no daemon-originated owner exists, raise that as a question to the operator rather than adding a parallel inbox source.
6. **Skills panel** (shown only while the flag is on):
   - the switch, with copy naming the folders it writes;
   - heading copy "sessions Mission Control starts";
   - per-harness status "Loaded per session" or "Installed globally: no per-session mechanism yet";
   - the `Writes ~/` badge shown only while the switch is on.
7. Update `docs/skills-and-settings.md` and `docs/configuration.md` for the flag-on behaviour, the switch, and the notice.

## Compatibility

- **Flag off:** reconcile behaves exactly as today.
- **Switch on:** links come back on the next reconcile. Sessions keep their bundles (`sessionDelivery` is unchanged), and on the next bundle update the duplicate rule drops the skills the links now deliver, so nothing loads twice.
- **Switch off again:** step 4 copies those skills back into live bundles before the links go.
- **Master switch off:** removes all links and empties the bundles, as today.

## Tests and verification

- **Unit tests:**
  - only owned symlinks are removed; hand-written skill folders, foreign symlinks and other prefixes survive;
  - a live session's bundle gains the skill before its link goes, because the folder is marked retiring first, and the mark is cleared after removal;
  - switch on restores the links;
  - the notice fires once;
  - the setting has `mission_settings` find, get and set coverage.
- **Playwright** (`e2e/`, fake agents, isolated home):
  - the panel switch, copy and status rows;
  - with the flag on, launching each harness writes nothing to the isolated global folders;
  - the notice appears once.
  - Call `expectContentClearsBorder` if a modal is added.
- Run `typecheck`, `lint`, `konsistent`, `build`, `smoke` and `test:e2e`.

## Merge and exit criteria

All of the above pass. On a machine with existing links, enabling the flag removes only `mission-` and `fleet-` symlinks that point into the catalog, and running sessions keep every skill.

## Downstream handoff

Phase 5 flips the flag and relies on this phase's docs as the base for the reversal narrative. Do not change the setting key after merge.

## Cross-phase audit

- Extends the Phase 1 predicates by input only: the switch reaches `globalDelivery`, never `sessionDelivery`.
- Depends on all harness declarations, so nothing is removed for a harness without session delivery (D9).
- Owns D2, D3, D7 and D8.
- Revision 4: lifts the duplicate rule through the Phase 1 retiring-folder set rather than an unspecified exception.
- Revision 5: the switch feeds only `globalDelivery`, matching contract 5 and the duplicate rule.
