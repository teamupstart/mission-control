# Contributing to Mission Control

Thank you for helping improve Mission Control. This guide covers public issue reporting,
the clone-to-green path, and the pull request workflow for authorized repository
collaborators. Automated coding agents must also follow [AGENTS.md](AGENTS.md).

## Ways to contribute

- Public users may open bug reports and feature requests through GitHub Issues.
- Search existing issues first, then use the issue templates so maintainers receive enough
  context to respond.
- This repository does not accept external pull requests. If you have a proposed code or
  documentation change, describe it in an issue for the maintainers to evaluate.
- Pull requests are restricted to repository collaborators with write, maintain, or admin
  access, such as authorized Upstart maintainers.
- Do not report suspected vulnerabilities in a public issue. Follow the private process in
  [SECURITY.md](SECURITY.md).

## Clone to green

Prerequisites:

- Node.js 24 or newer. Check with `node --version`.
- npm, supplied with Node.js.

  The full `npm test` suite was last checked on macOS with two Node.js 24 releases. 24.18.0
  passes. 24.13.0 fails 26 tests in 12 files: it throws `ERR_FS_EISDIR` when a test removes a
  symlink to a directory with `rmSync`, and 17 telemetry tests also fail there for a reason
  not yet identified. Other 24.x releases have not been tried, so if you
  see those errors, move to a newer 24.x before debugging. With a version manager, install
  one and select it for the command. With asdf, run `asdf install nodejs 24.18.0` once, then
  `ASDF_NODEJS_VERSION=24.18.0 npm test`. With Homebrew, run `brew install node@24` and put
  `$(brew --prefix node@24)/bin` first on `PATH`. Confirm with `node --version` before you
  run the suite.
- On Apple silicon, see [macOS voice build and tests](#macos-voice-build-and-tests) for the
  toolchain used by the complete desktop build.
- Playwright Chromium for browser tests. It is a one-time download per machine and
  is intentionally not installed by `npm install`.

```sh
git clone https://github.com/teamupstart/mission-control.git
cd mission-control
make init
npx playwright install chromium
npm run typecheck
npm run lint
npm test
npm run build
npm run smoke
npm run test:e2e
```

To have bootstrap check Chromium too, use `make init ARGS="--with-e2e"`. If the
browser is missing, it stops with the command that installs it. `make init` is
idempotent: it installs dependencies, builds the application, configures Claude
status hooks, and installs or configures treehouse worktrees. `make setup` is the
smaller compatibility path for dependencies, build, and hooks only.

For the fuller first-run walkthrough, including state, desktop, hooks, and demo
mode, see [docs/setup.md](docs/setup.md).

### macOS voice build and tests

On Apple silicon running macOS 14 or newer, `npm run build` includes the Swift voice
listener. Confirm that the selected developer tools provide Swift 6.2 or newer and the macOS SDK.
The [Command Line Tools for Xcode](https://developer.apple.com/documentation/xcode/installing-the-command-line-tools)
are sufficient when they meet those requirements. Microphone permission is needed when capturing
audio at runtime.

```sh
xcode-select --print-path
swift --version
xcrun --sdk macosx --show-sdk-path
npm run build:voice-listener
```

On the first build, `curl` downloads the NeMo archive to a checkout-local SwiftPM cache and
verifies its SHA-256. SwiftPM requests the archive even with the NeMo trait disabled. If a new
FluidAudio pin changes the binary target, update the URL and checksum in
`scripts/build-voice-listener.mjs`. Other platforms skip the Swift listener build.

The standalone Swift test suite uses XCTest. If it reports `no such module 'XCTest'`, install
[full Xcode](https://developer.apple.com/xcode/) with Swift 6.2 or newer and select it for the
test command with `DEVELOPER_DIR`. This keeps the machine-wide toolchain selection intact. Use the
actual installation path if Xcode is installed elsewhere. Build the listener first so the tests
can reuse the verified archive. Pass `--disable-swift-testing`: the suite has no swift-testing
tests, and with Swift 6.3 that second pass starts the listener's own entry point, which exits 1
without a daemon after every XCTest case has passed.

```sh
DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer xcodebuild -version
DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer swift test -c release \
  --package-path native/voice-listener \
  --cache-path "$PWD/native/voice-listener/.build/swift-cache" --disable-swift-testing
```

For the recognizer test, generate clips with `python3 scripts/voice-spike/corpus.py`, set
`VOICE_TEST_CORPUS` to the absolute path of `.tmp/voice-spike/audio`, and set
`MISSION_VOICE_MODEL_DIR` to the downloaded model revision directory.

The macOS voice acceptance criterion is a **300-second maximum** in both Always-on and
Push-to-talk. At 300 seconds, closing silence or key release must deliver every word of
one addressed message exactly once. At 302 seconds, both modes must report the
300-second limit and produce zero delivery receipts.

To exercise long messages with the installed macOS models, build the dashboard and daemon
and set `MISSION_LONG_VOICE_MODELS` to the downloaded FluidAudio revision directory.
Run `npm run test:e2e -- --workers=1 voice-long-capture.spec.ts`. The spec synthesizes a
known message, feeds five minutes of PCM into the release listener at microphone callback
speed, and compares the receiving SDK session's delivery receipt word for word. It runs
once with automatic silence detection and once with a dated push-to-talk release.

For dashboard and daemon development, `npm run dev` skips the Swift voice listener build and
the FluidAudio download. Leave the `voice` preview off when working without voice.

## Commands

| Command | Use it for |
| --- | --- |
| `make init` | Full first-run bootstrap. |
| `make setup` | Dependencies, build, and hooks without treehouse setup. |
| `npm run dev` | Daemon and Vite dashboard in development. |
| `npm run dev:desktop` | Daemon, dashboard, and Electron shell. |
| `npm run dev:headless-mode` | Daemon, Foreman, and the v2 mod on scratch state beside the installed app, then the agent chosen by flag (`-- --claude`, the default) wired to them. See [Developing headless mode](docs/headless-mode.md#developing-headless-mode). |
| `npm run build` | Production web, server, Electron, MCP, and hook bundles. |
| `make check` / `npm run typecheck` | Whole-project TypeScript validation using tsrs. |
| `npm run lint` | Oxlint correctness errors over source, hooks, tests, scripts, e2e, and integrations, plus repository policy rules, React/hooks rules, and JSX accessibility rules. |
| `npm run konsistent` | Structural conventions from [konsistent.json](konsistent.json). Component export names are advisory. |
| `make test` | Typecheck with tsrs, then run the full Node test suite. |
| `npm test` | Full Node test suite, including Electron geometry checks on macOS. |
| `npm run test:electron` | Focused Electron geometry checks. |
| `npm run test:e2e` | Playwright browser tests against built application bundles. |
| `npm run test:sweep-temp` | Removes test temp roots whose owner died. `npm test` runs it first. See [Test temp directories](docs/test-temp-dirs.md). |
| `npm run test:clean-legacy-temp` | Opt-in dry run, or `-- --delete`, for fixtures leaked before test temp roots. See [Test temp directories](docs/test-temp-dirs.md#cleaning-a-machine-that-already-leaked). |
| `npm run smoke` | Boots built bundles after `npm run build`, and checks the MCP bundle publishes exactly the tools `MISSION_MCP_TOOLS` declares. |
| `npm run package` | Builds the macOS application package. |
| `npm run demo` | Starts a token-free demo. Build first. |
| `npm run docs:screenshots` | Regenerates the committed README screenshots from the token-free demo. Build first. |

`npm run lint` exits non-zero on correctness errors, including `debugger`, and on any
React/hooks or JSX accessibility finding. A genuine false positive takes a per-line
`oxlint-disable-next-line <rule> -- <reason>` that says why the element or effect is right as
written. `.oxlintrc.json` documents the disabled `prefer-tag-over-role` rule, the options that
let labelled scroll regions keep a tab stop and let a cell's label sit inside its tooltip, and
narrowly scoped exceptions for intentional control-character sanitization and its tests.
A tooltip on a non-interactive trigger takes its tab stop from `<Tooltip focusable>`. Console output is
allowed: CLI output, daemon diagnostics, and fixture logging are intentional, so redundant
`no-console` suppressions should not be added.

Repository lint rules are named in [AGENTS.md](AGENTS.md). Scoped legacy exceptions are
annotated at their use sites.
The CI gates job also runs the structural checks. Update `konsistent.json` when a
required file, export name, or directory convention changes. Use
`npm run konsistent -- validate` to validate config edits.
CI also runs `node scripts/check-doc-links.mjs` and checks pull requests for agent co-author
trailers, changelog changes outside Release Please, and new image paths outside documentation
and product asset locations. The image check permits `docs/images/`, top-level files in `build/`,
and public web assets in `src/web/public/`. Evidence, verification, and shots folders under
product asset locations remain subject to the image check.
Images already tracked at the pull request's merge base are grandfathered by path.

`make build`, `make check`, `make test`, `make lint`, and `make smoke` install or
refresh dependencies through the repository's stamp file. `make test` includes the
`make check` gate before starting `npm test`. The compiler-enforcement probes in the
suite also use tsrs. It is a pinned project dev dependency, so `npm install` and
`npm ci` install the matching platform binary automatically. On macOS, `npm test`
uses real Electron geometry tests. In the Codex Seatbelt sandbox, run Electron
tests with the required scoped outside-sandbox approval; do not bypass the
preflight or add Chromium flags.

`npm test` runs six test files concurrently by default. Set
`MISSION_TEST_CONCURRENCY` to override that local worker count. CI uses ephemeral GitHub-hosted
runners with an explicit worker and shard allocation so its behavior does not depend on the local
fallback and pull request jobs remain isolated from shared self-hosted infrastructure.

Node test commands set a two-minute per-test deadline (`--test-timeout=120000`), so an
unresolved await fails locally instead of consuming the workflow check's one-hour budget.
A test with a deliberate longer budget can set its own `timeout`. For a direct focused
invocation, add the timeout flag to the command documented in `AGENTS.md`. This is a Node
test deadline, not a preemptive watchdog for synchronous native calls.

## Test layers

The repository has four complementary test layers:

1. **Unit and contract tests** in `test/` exercise server and shared behavior
   directly with Node's test runner. Add focused coverage for non-UI behavior.
2. **Static React markup tests** use `renderToStaticMarkup` to pin markup shape.
   They do not prove browser behavior.
3. **Electron geometry tests** measure real layout, overflow, and clipping on
   macOS. Use them when those physical properties matter.
4. **Playwright end-to-end tests** in `e2e/` drive the built dashboard, daemon,
   routes, and server events together. Read [e2e/README.md](e2e/README.md) before
   adding one.

Every new UI feature or visible UI behavior change requires a Playwright spec in
`e2e/`. This includes controls, markup, styling, copy, layout, and UI bug fixes.
The spec must never spend model tokens: agent binaries are redirected to the fake
agents in `e2e/fixtures/fake-agents.ts`. Do not add `data-testid`; select by role,
label, or placeholder.

## Working well in this repository

- Inspect `git status` before editing and keep unrelated work out of your change.
- Follow the owner of the subsystem and its shared registries or schemas. Do not
  create a parallel source of truth.
- Update user documentation in the same change when behavior, configuration,
  commands, or shortcuts change.
- Keep durable migrations beside their upgrade path and add focused regression
  coverage for behavior changes.
- Do not commit secrets, local state, generated outputs edited by hand, or PR
  evidence. Put evidence under gitignored `e2e/.artifacts/<topic>/` and attach it
  to the pull request.

## Onboard a setting

1. Reuse the control's entry in `src/shared/settings-controls.ts` for its label, keywords
   and category. Reuse its generator for repeated controls. Keep runtime toggle bindings
   in the web layer.
2. In the owner's session settings adapter, declare a stable
   public key and the exact field it reads and edits. For an ordinary field, bind it to the
   dashboard patch schema and synchronous owner getter and writer. Reserve a custom leaf
   projection for cases such as a single member of a preferences list. A storage or UI
   rename keeps the published key or provides an alias. Declare the access policy and
   document the reason and operator destination for protected, read-only and operational controls.
3. For a new domain, provide the owner binding once and share the dashboard's validation,
   feature checks and post-save effects. Use an existing update event or a bounded
   invalidation that makes the browser re-read its normal route. Composite replacements
   require an owner revision that advances on dashboard writes and restores. Prefer a
   narrower edit when a parent also contains protected leaves.
4. Update the [coverage inventory](docs/session-settings-inventory.md) and run
   `test/session-settings-inventory.test.ts`, `test/typed-settings-owners.test.ts` and
   `test/mcp-settings.test.ts`. A setting
   declaration never adds a tool, request field, enum of setting names, or prompt content.

## Submitting a change as a repository collaborator

These steps apply only to authorized repository collaborators. Public issue reporters do not
need to clone the repository or prepare an implementation.

1. Create a focused branch from the latest `main`.
2. Make one coherent change and add focused tests for behavior changes.
3. Run the checks that cover the change. Documentation-only changes do not require the full
   runtime suite, but links, commands, and formatting must still be verified.
4. Open a pull request using the repository template. Explain the outcome, tradeoffs, known
   gaps, verification, and any follow-up work.
5. Respond to review feedback with additional commits. Maintainers will squash the pull
   request when it is ready to merge.

Please keep discussions respectful, specific, and focused on improving the project. Harassment,
personal attacks, and discriminatory behavior are not acceptable in project spaces.

## Contribution licensing

Unless you explicitly state otherwise, contributions intentionally submitted for inclusion in
Mission Control are provided under the [Apache License 2.0](LICENSE), as described in section 5
of that license. You must have the right to submit the work. Do not include code, assets, or
documentation whose license is incompatible with this repository.

## Maintainer pull requests

Before opening a pull request, run the checks that cover your change. At minimum, code changes
are expected to pass `npm run typecheck`, `npm run lint`, and `npm test`. Changes to build or
runtime surfaces also need `npm run build` and `npm run smoke`; UI changes also need
`npm run test:e2e` with a matching spec.

CI runs typechecking, linting, unit tests on the supported Node.js releases, production builds,
bundle smoke tests, and the browser suite. Pull request jobs run on ephemeral GitHub-hosted
runners. Review `.github/workflows/ci.yml` before changing runner labels, worker counts, or shard
counts.

The ordinary CI job target is four minutes of execution, including checkout, cache restore,
tests, build, and smoke where applicable. Queue time and release-only macOS packaging are
separate. Unit tests use eighteen shards per Node release; browser tests use ninety shards.
Both keep four workers per runner, and both derive the shard denominator from the matrix.
More jobs add runner setup cost and can increase queue time when account capacity is full.
Compiler mutation tests live in separate files so a single serial file cannot dominate a
unit shard. Keep the clean-copy probe and every negative compiler assertion when regrouping.

The allocation was sized against [successful run 41478674815](https://github.com/teamupstart/mission-control/actions/runs/41478674815):
its slowest unit job took 373 seconds and its slowest browser job took 447 seconds. Replaying
recorded browser durations across the new shard listings, with four worker lanes and a
60-second setup/teardown allowance, projects a 218-second maximum. This is a sizing estimate,
not a hosted timing guarantee. Check whole-job durations after CI runs the change, especially
on cold caches or retries. Timeouts remain generous to preserve failure diagnostics.

Use the pull request template. Its human-facing section explains why, what changed,
tradeoffs, known gaps, proof of work, and follow-up work. Its agent-facing section
records the goal, design decisions, implementation details, tests, and deliberate
edge cases. Attach review evidence to the pull request rather than committing it.
See the [documentation index](docs/README.md) for product and engineering reference.
