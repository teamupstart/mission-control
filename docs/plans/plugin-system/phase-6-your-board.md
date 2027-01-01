# Phase 6: Author tools and your board

**Outcome.** You use your own version of the board, installed from
`jordan7265/mission-control-plugins`. Anyone can make a plugin with the author guide and `mctl plugin new`
and `preview`. API version 1 becomes final.

**Why last and together.** Only a real board shows what is wrong with the API and the tools. Fixing both
while building it is the point, and nothing may change after version 1 is final.

Read [plan.md](plan.md) and [phased-plan.md](phased-plan.md) first.

## 1. Before you start

- Needs: phases 3, 4 and 5 merged, and the repository `jordan7265/mission-control-plugins`, created with
  a README so that a pull request has something to merge into.
- Two pull requests: one in Mission Control, one in the plugin repository. Mission Control's merges first,
  because the plugin needs the final API.

## 2. Scope

**In:** `mctl plugin new` and `preview`, the author guide, fixes to API version 1, the test that locks it,
your board, and an automatic `mctl plugin check` in the plugin repository.

**Not in:** the marketplace list, reviewing other people's plugins, a whole-UI plugin, card-by-card styling.

## 3. What the code showed

- The built-in board is `src/web/components/layouts/BoardView.tsx` and its card is `SessionTile.tsx`. The
  plugin cannot import them. It rebuilds the columns from API data and the supplied stylesheet.
- The packaged app drops every `.d.ts` file, so `mctl plugin new` must carry the types as text inside the
  CLI bundle and write them out.
- `mctl plugin preview` can reuse phase 2's channel code with sample data. It must use the same content
  policy as the real frame, or a plugin could work in preview and fail when installed.

## 4. Steps

**In Mission Control**

1. **New.** `mctl plugin new <folder>` writes a working board, the types and a short guide. It refuses a
   folder that is not empty.
2. **Preview.** `mctl plugin preview <folder>` serves the plugin at a local address with sample data, reloads
   on every edit, and shows each change the plugin asks for without doing it. It never contacts the daemon.
3. **Guide.** `docs/plugins.md`: the folder, every screen, data field, operation, limit and error, how
   approval works, and the WebRTC gap in a browser. Link it from `docs/README.md`.
4. **Fixes.** Keep a list of every place the API made the board harder than it should be. Fix the ones that
   need a change to version 1 now.
5. **Lock.** Once the board works, save version 1's shape in `test/fixtures/plugin-api-v1.json`, and add
   `test/plugin-api-v1.test.ts`, which fails if anything is renamed, removed, made stricter or made
   required. Remove "preview" from the docs' description of the API.

**In the plugin repository**

6. **Board.** `your-board/`: the built-in board's columns with a simpler card, in plain files that are easy
   to reshape. Clicking a card opens the conversation window you chose. Include a message box and
   answers on the card, so it uses phase 4's operations.
7. **Repository.** A README with install steps, and one automatic job that runs `mctl plugin check` on
   each plugin folder. `mctl` is not published as a package, so the job builds it from a checkout of
   Mission Control at one pinned commit.

**Then**

8. Ask the operator once: "Should this feature get a 'what's new' card?" Add an entry to
   `src/server/whats-new-registry.ts` only if they say yes.

## 5. Data and compatibility

- No new table or setting. The preview flag stays on "off until you turn it on".
- A change to version 1 in step 4 also updates the sample plugin and the tests of the phase that owns it.
- Folder names in the plugin repository are permanent, because they are part of a plugin's identity. Agree
  the board's folder name with the operator before the first merge there.

## 6. Tests

- `test/mctl-plugin-new.test.ts`: the starter passes `mctl plugin check` and its types compile.
- `test/mctl-plugin-preview.test.ts`: same content policy as the real route, reload on edit, no request to
  the daemon, and changes shown but not done.
- `test/plugin-api-v1.test.ts`: passes on the saved shape and fails for each kind of breaking change.
- `test/plugin-docs.test.ts`: the guide names every operation, screen kind and limit in the schemas.
- `e2e/specs/plugin-starter.spec.ts`: the starter from `mctl plugin new` installs, opens as a board and
  sends a message.
- By hand, recorded in the pull request: install your board from the Git link, use it for a day's work,
  update it, go back, and remove it.

Run the named files and the usual checks (index, **Checks for every phase**).

## 7. Done when

- The plan's finish line is met: someone new to this repository makes a board from the guide, installs it
  from a Git link, approves it, uses it, updates it and removes it.
- The operator has used the board and says it is good enough to keep.
- Both pull requests are merged.

## 8. What comes after

The second release (marketplace and whole UI) needs its own plan. It starts from the locked API, the plugin
repository and `mctl plugin check`.

## 9. Audit

- Every screen, operation and limit in the guide comes from phases 2, 4 and 5. A new operation here would be
  new scope and needs the operator.
- Transferring the repository to `teamupstart` later is safe because phase 3 identifies it by number.
