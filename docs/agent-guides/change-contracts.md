# Change contracts

This guide lists project-specific surfaces that must move together. It is intentionally more detailed than the root `AGENTS.md` and shorter than the archived historical guide.

## Shared types and events

When adding a `Session` field:

1. Add its comparator to `SESSION_FIELD_COMPARATORS` in `src/server/registry.ts`.
2. Use `byValue` for scalars and `byJson` for nested values.
3. Use `alwaysEqual` only for a truly immutable map-entry field and document why.
4. Check whether the value belongs on a task, episode, or binding instead of denormalizing it onto a session.

When adding a `ServerEvent`:

1. Add an exhaustive case in `src/web/useEventStream.ts`.
2. If it adds a top-level collection, update `MissionState`, the snapshot event, and `registry.snapshot()`.
3. Decide `LINE_INPUT_EVENTS` (`src/server/registry.ts`) explicitly. It is a `Set` literal, so
   the compiler cannot ask, and it is the one place a new kind can be silently wrong: a frame
   that names a store the Line reads and is missing from that set leaves the strip stale until
   something unrelated moves it. Membership is not the default - `pipeline_upsert` is
   deliberately absent, and the comment beside the set says why.
4. Say what BOUNDS the collection, in its own doc comment, and pin it. Every collection here
   rides every reconnect, so "how large can this get" has to have an answer before it ships;
   `test/pipeline-sse.test.ts` measures one run and states the fleet arithmetic, which is the
   shape that tells a later change what it broke. When a surface needs more than the budget
   allows, fetch it for the one thing that is open - `GET /api/pipelines/run` is that pattern
   for gate evidence - rather than widening the number.

`SettingsStatus` has one extra rule, and it fails silently: **every field of the tuple must
appear in `Registry.emitSettingsStatus`'s comparison.** A field left out of it is not
compared loosely, it is a field whose change never reaches a browser - the tuple that moved
only there compares equal and no frame is sent. `test/settings-status.test.ts` walks the
composed tuple and fails on a leaf it has no case for.

When adding a dashboard preference to `UiConfig`, three edits are one obligation:

1. A shipped value in `UI_CONFIG_DEFAULTS` (`src/shared/protocol.ts`). It is a plain object on purpose - the web reads it synchronously at module load and must not pull zod into `dist/web` - so it is not derived from the schema.
2. A field on `UiConfigSchema` carrying `.default(UI_CONFIG_DEFAULTS.yourKey)`, which is what makes a config saved before the key existed still parse. No migration is owed; `app_config.ui` is a KV row and the object is not `.strict()`.
3. A line in `coerce()` (`src/web/lib/uiCache.ts`), which copies field by field and never spreads. **This is the one that fails silently:** omit it and the preference type-checks, round-trips through the daemon, and resets on every cold paint - only on a cold cache, so never where you are looking.

Read it through one hook per preference (`useRichText`, `useGuidedDispatch`), never a `useState` over the same key: several surfaces may offer one preference, and two of them must not be able to disagree.

**A new optional display item is added to the registry, or it ships un-toggleable.** The
optional items a session draws about itself live in one list, `DISPLAY_ITEMS` in
`src/web/lib/board-card.ts`, with the ids the operator's `hiddenDisplayItems` stores and the
prose Settings prints. Each entry names the surface it is drawn on through `group`, and the
panel sections by whatever groups it finds - `"card"` for `SessionTile`, `"conversation"` for
the `PATH`/`BRANCH` band in `ConsoleDetail`. The drawing surface gates each one on
`useDisplayItems()` and `BoardCardPanel` draws a checkbox per entry, so all three move
together or the item is compulsory for everyone. A third surface adds a third `group` value
and a `DISPLAY_GROUP_COPY` entry, and needs no schema field, route or migration - the ids
share one array. `test/board-card-items.test.ts` is the source scan that fails on it, and it
also pins the things the list may not become: the attention flags in `.tile-marks` stay
always on, no two entries may share a label (a checkbox's `aria-label` is its whole
accessible name), and the shipped default is the session the previous release drew rather
than everything this build can draw.

A container that can end up with nothing in it is guarded in the component, never with CSS
`:empty` - the `.detail-sub` band carries padding and a border, so an empty one is a bar of
chrome saying nothing, and the whitespace JSX leaves between children defeats `:empty`
anyway. Ask whether the container has an occupant, which is not the same question as whether
the preferences are off: that band also hosts the task chip and `TaskRepoPrs`.

MCP arguments are deliberately validated twice: in `src/shared/protocol.ts` and `src/mcp/server.ts`. Change both.

A new MCP **tool** carries two more obligations, and skipping either is silent. Add its name to `MISSION_MCP_TOOLS` (`src/server/mission-mcp.ts`), or no launch can pre-approve it and calling it stops the agent on a permission prompt. Then rebuild: a dispatched agent runs the built `dist/mcp/server.mjs`, which only `npm run build` refreshes and which git ignores, so source alone never reaches a session. `npm run smoke` fails on either mistake, the daemon warns at startup, and a launch that requires an unpublished tool is refused before the agent spawns.

Every mutating route requires a Zod schema in `protocol.ts` and `parseBody`. Do not hand-parse JSON.

Every collection a request can make Zod parse carries an upper bound: `.max()` on a `z.array`, `z.set` or `z.map`, and `boundedRecord` (`src/shared/zod-shapes.ts`) instead of a bare `z.record`, which has no `.max()`. Zod checks the bound before it parses an element, so an oversized request is one issue rather than one per element (GHSA-mrhx-c7xc-m3w5); a count checked in a refinement runs only after every entry has been parsed. This covers MCP tool input too. `test/request-collection-bounds.test.ts` walks every schema the route files parse and every MCP tool's listed input, and fails on an unbounded collection.

The same rule applies to external replies and imported files: model output, terminal and GitHub responses, CodeRabbit records, native model catalogs, MCP settings, and backup JSON. Trimming a parsed reply is an output policy, not an intake limit. Loose model replies retain normal trimming within `LLM_REPLY_COLLECTION_MAX`; larger collections fail parsing before element validation. Recursive backup JSON bounds both arrays and records at every depth by `SETTINGS_BACKUP_LIMITS.entriesPerCatalog`. `test/external-collection-limits.test.ts` checks model-reply limits and recursive backup JSON.

MCP tool input must render as JSON Schema: the MCP SDK renders it with `z.toJSONSchema`, which refuses `z.custom`, and one such field fails the whole `tools/list`. Use a representable schema (a pattern, an enum) instead.

A config PATCH schema is `partialPatch(StoredSchema)`, never `StoredSchema.partial()`. Zod 4's `.optional()` fills an inner `.default()`, so a plain `.partial()` hands back every default the caller did not send, and the merged patch resets those settings. `partialPatch` keeps an absent key absent.

## Executable and child-process changes

A new configurable subprocess integration is incomplete until all of these move together:

1. Append a stable id to `EXECUTABLE_IDS` in `src/shared/executables.ts`.
2. Add the exhaustive `ExecutableSpec` in `src/server/executables/catalog.ts`, including its
   override suffix, supported absolute candidates, and child environment exclusions.
3. Resolve once through `ExecutableLocator` and pass the returned absolute path and child
   environment to both detection and execution. Do not add `which`, `command -v`, a local PATH
   walk, or a second login-shell probe.
   The shared `run()` helper resolves an explicitly supplied child `PATH` as one bounded locator
   snapshot, then launches with the returned environment after applying the specification's
   environment exclusions.
4. Add Setup diagnostics when the tool is operator-facing, including path and source.
5. Add focused locator or integration tests. A visible Setup change also needs Playwright coverage.
6. Update `docs/configuration.md` and the relevant operator guide.

`test/executable-contracts.test.ts` scans production sources for undeclared literal commands and
parses `node:child_process` imports and calls, including renamed imports and namespace calls. Every
direct call must match the test's structured, call-level boundary registry. A transport may accept
an already resolved absolute path, and a Workflow supervisor may accept operator-authored argv,
but neither a source comment nor a file-level exemption can grant that boundary. Fixed OS utilities
must be absolute entries in `FIXED_OS_EXECUTABLES`; a command that can vary by installation does
not belong there.

### GitHub CLI calls name their repository

A `gh` call that names no repository resolves through gh's own choice, which on a fork reaches
the parent, and a parent organization that enforces SAML SSO refuses it. So a new `gh` call in
`src/` or `scripts/` names its repository: `--repo` from `checkoutGitHubRepository`, a GitHub
URL, or an explicit `repos/<owner>/<repo>` path. Only `auth status`, `--version` and `api user`
may name none. Agent instructions follow the same rule: open a pull request with
`openPullRequestCommand` and never name `gh pr create`, even in prose; name a pull request or
issue by URL, never by number; and read origin, or set `$repo`, only with an exact copy of
`originRepositoryShell` rather than gh's `{owner}/{repo}` placeholders.

`test/github-repo-targeting.test.ts` holds both halves. It finds `gh` calls by syntax tree,
starting from a `"gh"` literal, a `ghBin()` call, a function or method that passes its argv
straight to `gh` (`runGh`), and a `gh` command in a shell command line (`exec`, a literal
shell's `-c`, `shell: true`). It fails on a call missing from its inventory, which names how each
call targets a repository. Every reference it follows - to a `gh` binary, `ghBin`, a wrapper or a
shell runner, including through an import alias, a namespace, destructuring, an exported binding
or `promisify` - must reach a call, only test the binary, be followed in turn, or be declared by
hand, so a shape it cannot follow fails rather than passing unread. In the shell scripts under
`scripts/` and `skills/`, and in any shell command line in code, each `gh` command is a call, and
any other `gh` (a `"${GH_CMD:-gh}"` or `"${GH-gh}"` default, `"$GH"`) or a `gh` command that
forwards `"$@"` fails the same way. A program it never sees as `gh` - a shell named by a
variable, or a value produced by code it does not read - is outside a syntax scan's reach.

## Managed plan changes

Keep `managed-plans.ts`, daemon plan storage, attributed MCP schemas, required launch tools,
settings projections and backup classification in agreement. Manifests are versioned and
immutable; settings apply only at creation. Source/rendering digests and bounded inventory
travel together. Repository publication checks Markdown and policy-included HTML; excluded
HTML must remain readable and capturable locally. Saving never satisfies task dependencies.
Do not migrate legacy tracked plans through new-plan defaults. The completion handoff and
planning PR merge remain repository publication authority. Local-only plan tasks instead require
an exact final human approval and successful applicable validation, frozen to the same manifest,
episode, binding/version and submission. Receipts satisfy only exact plan artifact prerequisites.
Never reinterpret ordinary task/session merge edges or infer approval from a saved bundle.
Keep typed inputs through DB, snapshots, edits and both task delivery seams; unknown or corrupt
prerequisites must block. Local policy disables HTML output eligibility without clearing its setting. See [managed plans](../managed-plans.md).

## Database changes

For a new column on an existing table:

1. Update the fresh `CREATE TABLE IF NOT EXISTS` definition.
2. Add `addColumn` in `migrate()` in `src/server/db.ts`.
3. Create indexes that reference the new column after `addColumn`, not in the initial SQL block.
4. Add an upgrade test seeded with a pre-feature database.

Do not place backticks inside the `openDb()` SQL template literal.

Columns used by a `UNIQUE` index targeted by `ON CONFLICT` must be non-null. SQLite treats nulls as distinct.

The daemon is the sole database writer. Foreman and MCP reach it through HTTP.

## Persisted identifiers

Feature flag tombstones (`RETIRED_FEATURE_FLAG_IDS`) are append-only and never reused. The
`feature-flags` settings backup domain id is also persisted and final; its surface is
`settings`, matching the operator controls. See [Feature flags](../feature-flags.md).

The work unit id format and its four carrier names are final, because other services
query them by exact value: the format `wu_` and a ULID, checked by
`^wu_[0-9A-HJKMNP-TV-Z]{26}$` (Agent Platform's check); the environment variable
`WORK_UNIT_ID`; the HTTP header `x-work-unit-id`; the MCP `params._meta` key `work_unit_id`;
and the span attribute `work_unit_id`. They are spelled once, in `src/shared/work-unit.ts`,
and nowhere else. Only `TaskManager` mints or copies a work unit id, and no request body may
choose one. See [Work units](../work-units.md).

What a session emits for its work unit follows its launch record (`session_launch_work_units`).
The decision is made in one place, `launchWorkUnitId`, once per launch, and that one value goes to the agent's environment and the record. Later readers use
`launchWorkUnitFor(session)` or `sessionWorkUnitId(session, task)` from
`src/server/work-unit.ts`. A new launch path computes the decision where it begins, hands it to
the registry before the session's first event (`registerSdkSession`'s `launchWorkUnitId`, or
`expectTerminalLaunchWorkUnit` with the launch's own state home before a terminal spawn, then
`settleTerminalLaunchWorkUnit` with the launch's outcome), and applies it with `withWorkUnit` or
`workUnitEnv`; it never sets `WORK_UNIT_ID` any other way. A terminal hand-over is never matched
by checkout path: only the agent beneath that launch's wrapper may take it.

Telemetry exports `work_unit_id` unhashed, the one exception to per-destination `scopedRef`
hashing. The exception lives in one list, `UNSCOPED_REF_KEYS` in `src/shared/telemetry.ts`, and a
span exports a listed ref only through its descriptor's `unscopedRefAttributes`. The catalog lint
(`telemetryCatalogProblems`) refuses an unscoped ref that is not listed, a listed one hashed
through `refAttributes`, and a span-bearing event with a `session_id` or `task_id` ref that does
not export `work_unit_id`, so a new session or task event inherits the rule. Capture reads the
id from the launch record (`launchWorkUnitFor`) or the launch's own decision, never from the flag
or a task. It is never a metric dimension (`FORBIDDEN_METRIC_DIMENSIONS`).

Persisted ID tuples are append-only. Never rename, reorder, or reuse values. This includes:

- Agent and harness IDs
- Skill directory prefixes
- Task source kinds
- LLM job IDs
- Standing-instruction mechanisms (`STANDING_INSTRUCTIONS_MECHANISMS`) - written into
  `session_standing_instructions.mechanism` at launch and read back by exact value for the life
  of that row, which is what an assignment replays and what the session header reads. A rename
  makes every historical row unreadable, and the degradation on an unknown value is
  `prompt-prefix`, so a reordered vocabulary would silently re-prefix text that was in fact
  delivered out of band
- LLM spend roles (`LLM_SPEND_ROLES`) - these are written into `usage_ledger.note_key` and
  queried back by exact value, so a rename orphans every historical row it wrote. A background
  job's role is `job:<LlmJobId>`; a new job needs one in `LLM_JOB_SPEND_ROLES`
- Spend context (`spend_context`, keyed by `(role, run_id)`, the run's ledger `note_key` and
  `window_end_ns`) - its `link` values `exact` and `matched`, and `usage_ledger.effort_source`'s
  `recorded` and `estimated`, are stored and queried by exact value
- Cost summary values (`COST_PARTS`, `cost_dims.link`'s `exact`, `matched` and `shared`, and the
  `kind` columns of `cost_names`, `cost_dirty` and `spend_shares`) - kept forever, long after the
  raw charge they describe can be read again. A new spend role must choose its part in
  `src/shared/cost-parts.ts`. The ledger is pruned only through `pruneSummarizedUsage`, because a
  day deleted before it is sealed is lost from the summary. A trigger that marks a ledger row must
  name its index: without one, storing a charge took twenty times as long. See
  [Cost summaries](../database-and-migrations.md#cost-summaries)
- Exported judges (`USAGE_JUDGES` in `src/shared/usage-judge.ts`) - a label value downstream, so
  never rename one. A new built-in Persona needs its id in `BUILTIN_JUDGE_IDS`, or its spend is
  exported as `custom`; `test/builtin-personas.test.ts` holds the two together. Never export an
  operator's own judge by name or id
- Usage ledger writer names (`usage_ledger.writer`: `otel`, `driver`, `rollout`, `report`,
  `conductor`) -
  which ingest produced a row, and the only thing that tells Claude's two session writers apart,
  since both are `spend_kind = 'session'` with `cost_basis = 'reported'`. One place queries it by
  exact value and must not be allowed to drift: `sdkOwnedNoteKey` in `src/server/db.ts`, whose
  `writer = 'driver'` clause is what makes the OTel ingest yield for a key a driver already
  reported. A miss there double-counts a driven session's turn. Empty string means the row
  predates the column; nothing writes it.

  Note what does NOT read this column: whether Claude Code's exporter is working. That is judged
  on export ARRIVAL (`lastOtelExportSeenAt` and `hasClaudeSessionUsageSince`, combined in
  `exporterSilentWhileActive` in `src/server/cost.ts`), because rows are the wrong evidence in
  both directions - a driven session's datapoints are deliberately dropped, so a healthy exporter
  may write none, and rows outlive an exporter that stopped by up to the 180-day retention

  Each pipeline provider names its writer id once, in `PIPELINE_SPEND_WRITERS`
  (`src/shared/pipeline.ts`), beside the role it writes into `note_key` - a second engine
  gets its own id rather than borrowing this one, because "which program wrote this" is the
  only question the column answers. `conductor` is the one writer whose rows are REPLACED
  rather than appended: an external engine's per-feature cost record is re-read on every
  projection pass, so the row is keyed on the feature (`pipelineRunKey` in `window_end_ns`)
  and upserted. That is what makes a cache of another program's files safe to hang a ledger
  write off. It also has no backfill arm and never will - the figures come from records the
  engine commits in feature worktrees, which are gone by the time a merge lands
- Prompted completion outcomes (`PROMPTED_COMPLETION_OUTCOMES` in `src/shared/types.ts`) - stored
  inside `foreman_queues.prompted_decision` and read back by exact value. Append beside the
  existing values; an older build that meets a newer one reads the whole decision as absent
  rather than coercing it to a value it does have, and the generation stays consumed either way
- Prompted ship-recovery reasons (`PROMPTED_RECOVERY_REASONS` in `src/shared/types.ts`) - stored
  inside `foreman_queues.prompted_recovery` and used in deterministic attempt markers. Append new
  values at the end; never rename, reorder, or reuse one.
- Schedule enum values
- Task shaping vocabularies in `src/shared/shaping-registry.ts`: stage ids (`SHAPING_STAGES`),
  transport ids (`SHAPING_TRANSPORTS`), built-in ids (`SHAPING_BUILTINS`), outcomes
  (`SHAPING_OUTCOMES`), origins (`SHAPING_ORIGINS`), reference kinds
  (`SHAPING_REFERENCE_KINDS`), routed-skill lifecycle points (`SHAPING_LIFECYCLE_POINTS`),
  skill states (`SHAPING_SKILL_STATES`), after-work prompt states (`SHAPING_PROMPT_STATES`),
  sign-in marker kinds (`SHAPING_AUTH_KINDS`), sign-in states (`SHAPING_SIGN_IN_STATES`) and
  sign-in storage kinds (`SHAPING_SIGN_IN_STORAGE`), each with its retired tuple where it has
  one. `route` was appended to the stages after `select`; the after-work prompt's outbox id
  prefix `AFTER_WORK_SKILLS_TURN_PREFIX` is persisted in `pending_turns` and is final. Stage,
  transport, built-in and sign-in marker kind ids are stored inside `app_config.shaping` and in
  shaper manifests. Sign-in states and storage kinds are recorded with no launch and stored in
  no config: they are values of the published sign-in view (`ShapingSignInView`), which the
  dashboard reads by exact value, so they are append-only all the same. The other
  vocabularies are recorded with launches. A stored shaper whose stage, transport or sign-in
  marker kind this build does not know is kept unchanged and listed as unsupported, never
  reinterpreted. The `shaping` settings backup domain id is final, and its surface is
  `settings` (`src/shared/settings-backup-domains.ts`).
  See [Task shaping](../task-shaping.md)
- Shaper sign-in's client registrations and signed-out connections, `app_config` key
  `shaping.signIn` (`ShapingSignInConfigSchema` in `src/shared/shaping.ts`): `{ clients: [{ issuer,
  clientId, redirectUri, scope, registeredAt }], signedOut: [connectionId], signedOutOverflow }`,
  at most `SHAPING_SIGN_IN_CLIENTS` (16) clients and `SHAPING_SIGNED_OUT_CONNECTIONS` (64)
  signed-out ids. The key name and both new field names are final. A sign-out is never undone by
  a restart, whatever the store does, by these rules. Every removal of a stored record lists its
  connection id in `signedOut` before the store is asked. A load reads the key before the store,
  never reads or installs a listed connection's record, and removes it in that connection's
  store-call turn. An entry holds the id alone, and no rule compares clocks. An entry leaves the
  list only after the store confirmed a removal, or a write that was still wanted when it ended,
  and only when no sign-out of that connection was marked since that store call began (a
  per-connection count in memory). So a write a sign-out cancelled, a write the store refused
  (`memoryOnly`) and a removal a later sign-out overtook never clear it. An entry whose removal
  is unconfirmed is never dropped: a sign-out that finds the list full sets `signedOutOverflow`
  instead, which fails closed. While it is set no stored record loads, and it clears only after a
  start that listed the whole store removed every record memory does not hold, with no sign-out
  marked meanwhile. A row that is not JSON or does not match the schema is unreadable, never
  empty: the daemon's reader answers null, a load rewrites the key to `{ clients: [], signedOut:
  [], signedOutOverflow: true }` and loads nothing, and a `begin` refuses with `store_unread`
  without writing. Every write of the key reads it in the same synchronous step and writes the
  other fields back unchanged. An older build that drops the new fields on write does not honour
  them either. A sign-out whose entry `app_config` refuses to save is still sent to the store,
  because a confirmed removal is the other way it holds and not asking would leave the record
  certain to load. The entry is kept in memory, every later write of the key carries it, and its
  connection's next store call and the next load try the write again first, and that load
  treats it as listed whether or not the write succeeds. A sign-in's store write retries an
  unsaved entry first too, so a refused write leaves the old record covered. A landed write whose
  entry the key cannot clear is reported as memory-only, because the next start would remove it,
  and the next write that lands clears the entry. A write that lands while `signedOutOverflow`
  is set is reported as memory-only too, since the next start removes every stored record, and so
  is one during which a sign-out of its connection was marked (an expired record removed
  meanwhile, for example), since that entry stays listed. A load
  asks the key again after each store call it awaits, and installs no record whose id is listed,
  unsaved, or covered by the overflow mark at that moment, or while the key is unreadable. A new client registration the key
  refuses to save is used for that sign-in only, since the key is a reuse cache. Known limit: when
  `app_config` and the store both refuse, and the daemon stops before either recovers, nothing
  durable records the sign-out and the next start loads the record again. A test pins this, and
  it is logged. Value class `operational`, in no backup domain, so a settings snapshot never carries it;
  it holds no token and no secret. The sign-in service in `src/server/shaping/sign-in/service.ts`
  is its only writer. The rules for when a registration is reused, kept, dropped, refused or
  removed belong to the [phased plan](../plans/shaper-oauth-sign-in/phased-plan.md): its "Client
  registration" contract row and decision 17. The connection id
  (`connectionId` in `src/server/shaping/sign-in/connection.ts`, the first 32 hex characters of
  the SHA-256 of the target's canonical JSON) names each stored sign-in and is final too
- Telemetry export shape ids (`TELEMETRY_EXPORT_SHAPE_IDS` in `src/shared/telemetry.ts`, with
  the records in `src/shared/telemetry-export-shapes.ts`) - persisted as `exportShape` on each
  destination in the telemetry config blob and read back by exact value through the config
  schema. Append a shape; never rename one. The values inside the `datadog-lean` record are the
  approved Datadog cost optimizations, so changing them needs an audit entry in
  `docs/plans/upstart-datadog-telemetry/phase-2-lean-export-shape.md`. Telemetry gap kinds
  (`TELEMETRY_GAP_KINDS`) are `telemetry_gaps.kind` and are append-only for the same reason
- Organization ids (`ORGANIZATION_IDS` in `src/shared/organizations.ts`) - persisted as
  `organization` in the `telemetry.organization` record and read back by exact value. Append an
  organization; never rename one. The detection rule and the managed lock are the approved
  contract in `docs/plans/upstart-datadog-telemetry/phase-3-recognize-upstart.md`, and changing
  either needs an audit entry there. Organization rollouts (`ORGANIZATION_ROLLOUTS`) are
  append-only for the same reason
- Foreman invite sources (`FOREMAN_INVITES` in `src/shared/types.ts`, plus the persisted
  `foreman_invites.source` domain, which additionally contains `'withdrawn'`) - the stored
  values are read back by exact value and checked by the table's `CHECK` constraint, so
  extending the domain means appending to the tuple, the constraint, AND the
  `KNOWN_FOREMAN_INVITE_SOURCES` set beside `readForemanInviteRow` in `src/server/db.ts`.
  That reader is the existing guard for values this build cannot read (a newer build
  widened the constraint and wrote one; this build's `CREATE` is a no-op on the existing
  table): it reports the drop and reads the row as absent, so the session resolves from
  its runtime alone and the raw string never reaches `Session.foremanInvite`; the row
  stays in place for the build that understands it. `'withdrawn'` is a tombstone and
  never surfaces on `Session.foremanInvite`; the registry resolves it to `null`
- Ensemble strategy, driver, artifact, source, run, member, and STAGE-ATTEMPT status values
  (`ENSEMBLE_STAGE_STATUSES`) - a status this build does not know decodes to `null` through
  `readEnsembleEnum`, which is the forward-compatibility seam, so a new one is appended to the
  tuple and nowhere else: there is no `CHECK` constraint on `ensemble_stage_attempts.status`
  and `EnsembleStageStatusSchema` derives from the tuple. What DOES need deciding at the same
  time is whether the new value is terminal for the row (`TERMINAL_STAGE_STATUSES` in
  `src/server/ensembles/store.ts`, which is what stops a late outcome rewriting a settled
  attempt) and what the walk makes of it (`stageStatus` in `src/server/ensembles/engine.ts`,
  whose fall-through reads anything unhandled as a stage still running)
- GitHub Inspector marker versions
- GitHub Inspector adoption sources (`InspectorSource` in `src/shared/types.ts`) - `hook`,
  `legacy`, and `pipeline` are written into `inspector_prs.source`. Append only. The source is
  provenance for one adopted row, not a second Inspector lifecycle, and an upsert never
  rewrites it.
- Workflow graph node kinds, source and target ports, and SessionAction completion kinds
  (`SESSION_ACTION_COMPLETION_KINDS`) - these reach draft graphs, immutable published
  versions, and `session_actions.completion_kind`, and a completion kind is read STRICTLY:
  an unknown value fails its row rather than degrading, so renaming one makes history
  unreadable instead of migrating it
- Workflow run statuses, node-attempt states, and delivery kinds
  (`WORKFLOW_RUN_STATUSES`, `WORKFLOW_NODE_ATTEMPT_STATES`, `WORKFLOW_DELIVERY_KINDS`) -
  these are `workflow_runs.status`, `workflow_node_attempts.state` and
  `workflow_deliveries.kind` on operators' machines
- Every list in `src/shared/workflow-v2/lists.ts` and the card choices in `cards.ts` beside it -
  these are V2's run states, results, cards, messages, waits and evidence kinds in the
  `workflow2_*` tables
- SessionAction wait reasons and block codes (`SESSION_ACTION_WAIT_REASONS`,
  `SESSION_ACTION_BLOCK_CODES`) - these reach a waiting attempt's `output_json`. Each one is a
  `Record` key in `src/web/workflows/run-model.ts`, so adding one fails typecheck until
  somebody says what it means to a human. That is the intended cost, not an obstacle to route
  around with a default arm.
- Repository memory paths (`MEMORY_DIR`, `MEMORY_INDEX_PATH`, `MEMORY_REFERENCE_MARKER` in
  `src/shared/memory.ts`) - the one entry here that is not persisted in this database at
  all, and the strictest for it: these become paths committed into every repository a retro
  has touched, including checkouts this build will never open, so a rename orphans memories
  that no migration can reach. Add, never rename. `MEMORY_REFERENCE_MARKER` is exported
  separately from the path it currently equals so the retro's idempotence check on
  `AGENTS.md` can survive the path moving. See [Repository memory](../repository-memory.md)
- Archive format identifiers and vocabularies (`src/shared/archives.ts`) - the `format`
  string, the format version tuple, and the kind, capture-status, artifact-role,
  missing-kind and search-segment vocabularies are written into `manifest.json` in every
  bundle on every machine, including bundles this build will never open. Nothing here is in
  this database, so a rename orphans evidence no migration can reach. This is why the rename
  to a kind-agnostic library was ADDITIVE: `ARCHIVE_FORMAT` is what this build writes,
  `SCOUT_ARCHIVE_FORMAT` keeps its original meaning for ever and is only ever read, and no
  published bundle is rewritten or moved. Adding a kind means appending to `ARCHIVE_KINDS`
  and registering a planner in `src/server/archives/planners.ts`; a kind with no planner is
  readable and not writable, which is deliberate. See [Archives](../archives.md)
- Pipeline provider ids (`PIPELINE_PROVIDER_IDS` in `src/shared/pipeline.ts`) - these are
  written into the `pipelines` blob in `app_config` and into `pipeline_runs.provider`, so a
  rename orphans every repository an operator consented to under the old spelling: the row
  stops matching a registered provider and its runs silently stop being projected. Appending
  one does not compile until it has an entry in `PIPELINE_PROVIDER_INFO`, a step table in
  `PIPELINE_STEPS`, and an implementation in `PIPELINE_PROVIDERS` (`src/server/pipelines/`) -
  three exhaustive `Record`s, which is deliberate: a provider the Settings panel offers and
  the watcher skips in silence is the failure this shape prevents. The `pipeline_runs`
  PROJECTION is not on this list and is not durable state - it is a cache of files the engine
  owns, and a row this build cannot read is dropped and re-projected rather than migrated.
  The engine's own step names are NOT append-only here either: MC keeps a frozen display copy
  and tolerates any name it does not know. See [Pipelines](../pipelines.md)
- The pipeline event ledger key (`pipeline_events(provider, repo_root, slug, seq)`) - the one
  thing this integration stores that files cannot re-derive, so unlike `pipeline_runs` it is
  durable state and its key never reorders or renames. `seq` is MISSION CONTROL'S own per-run
  ordinal, assigned on insert, and that is load-bearing rather than incidental: the file tail
  and the visualizer plugin observe the same events by two unrelated coordinates - a byte
  offset into `events.jsonl` and a counter of the plugin's own - because conductor stamps no
  sequence number on anything. Keying on a producer's number would collapse two spaces into
  one and silently drop a pushed event whose counter matched an old byte offset. Convergence
  is by `fingerprint` - a hash of the event's CONTENT, canonicalized by sorting keys at every
  level and with the writer-added observation fields removed first (`OBSERVATION_ONLY_FIELDS`
  in `src/server/db.ts`: `ts`, `activeInterval`, `observedIntervals`) - never by the number.
  That exclusion is the contract rather than a detail of the hash: conductor's `EventPersister`
  writes `{ ...event, activeInterval?, observedIntervals?, ts }`, so the record in
  `events.jsonl` and the record the plugin sends are different objects describing ONE event,
  and a hash over either one whole could never match the other. Convergence is also CLAIMED
  rather than compared: an event converges onto the oldest row with its fingerprint
  that the other path wrote and this one has not claimed, stamping its coordinate into
  `also_seq`, and gets a row of its own when there is none. Do not reduce that to a unique
  index over the fingerprint. It reads as the same rule and is not: conductor stamps no
  sequence number, so a retried step emits a byte-identical record, and an index cannot tell a
  second occurrence from a second observation - it refuses the occurrence, which for the 30
  kinds conductor never persists deletes the only record that existed. Nothing in the
  projection is derived from this table, which is what makes a duplicate row a wart and a
  dropped event the only real failure. See [Pipelines](../pipelines.md#the-ledger)
- The pipeline ingest envelope (`ConductorIngestEnvelopeSchema` in `src/shared/protocol.ts`) -
  `{ repo, worktree, slug, seq, event }`, posted to `POST /ingest/conductor`. FROZEN, and
  evolvable only by appending optional fields. The producer is an artifact this repository
  ships into `~/.ai-conductor/plugins/mission-control/`, installed by hand and upgraded on
  nobody's schedule, so an operator can be running a plugin copied from a build months older
  than the daemon serving it - a renamed or narrowed field silently drops every event from an
  installation nobody re-copied. `event` is deliberately unvalidated beyond being an object,
  and so are the addressing fields: every one of them is a non-empty string and nothing more.
  They are checked against the WORLD rather than against a pattern - `repo` must `realpath` to
  a consented root, `slug` must name a worktree the provider is driving - which is what lets
  the schema stay wide enough to survive a plugin nobody re-copied. Do not add a format
  constraint to any of them; that is the narrowing this entry exists to forbid.
  See [Pipelines](../pipelines.md#the-route)
- Scout prompt origins (`SCOUT_PROMPT_ORIGINS` in `src/server/scouts/prompt-context.ts`) -
  written into `scout_prompt_turns.origin` and read back by exact value through
  `readPersistedEnum`, so an origin this build cannot read decodes to `null`. That is the
  forward-compatibility seam AND the safe direction: a turn whose author cannot be
  established is excluded from a human prompt trail rather than admitted to one. Append,
  never reorder - `human` is the only value whose text is retained at all, and even that is
  trimmed and clipped to `SCOUT_PROMPT_LIMITS.entryBytes` rather than kept byte-for-byte
- Resident identifiers - the task kind `resident`, the launch-state vocabulary
  (`RESIDENT_LAUNCH_STATES` in `src/shared/residents.ts`, written into
  `resident_runs.launch_state`), the profile section keys (`RESIDENT_PROFILE_SECTIONS`, the JSON
  keys every stored revision carries), the `resident-profiles` and `resident-mcp-servers`
  settings-backup domains, the MCP server reference sources (`global`, `custom`), the secret
  field kinds (`env:`, `header:`, `query:`), and an instruction proposal's vocabulary in
  `src/shared/resident-instructions.ts`: its targets (`RESIDENT_INSTRUCTION_TARGETS`) and its
  outcome statuses (`RESIDENT_INSTRUCTION_OUTCOME_STATUSES`), stored in
  `resident_instruction_proposals`. Its answer is read through the `request_input` decision and
  option ids (`REQUEST_INPUT_DECISION_ID`, `o<n>` in `src/shared/request-input.ts`), which every
  answered `request_input` review row stores. Append, never rename or reorder. See
  [Resident profiles](#resident-profiles)
- Built-in workflow version ids (`builtinWorkflowVersionId`) - bindings and runs store
  `builtin-workflow:<slug>@<n>` durably. Improving a shipped workflow APPENDS a version;
  editing one rewrites the graph every existing binding pinned to it. The literal node and
  edge tables in `test/builtin-workflows.test.ts` exist to fail when that happens.

Search for the owning constant and its contract tests before extending a tuple.

## Scout prompt context

A scout archive outlives its task, session, worktree and transcript, so the two facts it
needs about the conversation have to be recorded while they are still true. Both live in
`src/server/scouts/prompt-context.ts` (the tables) and `prompt-journal.ts` (the decision),
keyed `(task_id, episode_id)`: a re-dispatched task is new work and gets its own boundary.
Each scout report directory freezes an independent snapshot from that journal. Do not clear
the journal after the first submission; retain it until durable session removal or task
cleanup. Startup reconciliation prunes departed sessions only after their capture is frozen.

- **Both task-delivery seams freeze a boundary**, and a dispatcher-only one would leave every
  ASSIGNED scout collecting whatever its session was doing beforehand. `dispatcher.ts` and
  `tasks.ts` both call `freezeScoutPromptBoundary` after every preflight refusal has passed.
  **When** they call it differs by runtime, and the difference is forced rather than
  incidental:
  - **Terminal dispatch and assignment freeze immediately BEFORE the prompt crosses into the
    runtime**, because the anchor is the transcript's size right now and that number stops
    being true the moment the prompt lands. Both then call `discardScoutPromptBoundary` if the
    delivery is refused or throws, so a failed task never looks like an episode the agent saw.
  - **Embedded (SDK) dispatch freezes immediately AFTER `supervisor.start`**, because on that
    runtime the prompt IS the start: there is no session to measure a boundary against until
    the driver has one. Nothing is lost by being after, because its anchor is `launch` rather
    than a measured size. It needs no discard arm either - if `start` fails there is no
    session and no boundary, and by the time the freeze runs the prompt has already been
    delivered. It is deliberately the LAST statement in that path: the task is already
    `running` by then, so a throw would reach `dispatch`'s catch, find a status that is no
    longer `dispatching`, and return silently - which is why the seam may not throw.

  The anchor is `launch` when turn one travelled with the process (pi's positional argument,
  an embedded session's opening prompt) and `current` otherwise. `launch` means offset zero,
  and it means it whether or not a transcript path could be located yet: the episode owns the
  file from its first byte, and an embedded session's file does not exist at freeze time.
  `null` offset is the different answer - no anchor could be established at all.
- **Only a POSITIVE acceptance journals a turn.** `PendingTurnManager` appends at the two
  points that retire a claimed row - an accepted SDK turn and a proven `completePickup` -
  and nowhere else. A queued row is still editable, a recalled one was never delivered, a
  released one went back to the outbox, and an uncertain one is a question for the operator.
  `PendingTurn.id` is the delivery id, so a retried uncertain turn is one prompt.
  A `/send` with `submit: false` is a composer draft and is not a delivery at all.
  **No route journals a prompt**, which is a phase boundary rather than an oversight: the
  immediate `/inject` arm is a real human delivery that records nothing yet, and a turn sent
  that way is still collected from the harness transcript, since the journal is the fallback
  for turns a transcript cannot show rather than the primary source. Whoever adds that seam
  must require `submitVerified` and not `ok` - `journalScoutPrompt`'s own doc says why, and
  the difference archives a prompt the agent may never have received.
- **Non-human attribution rides on `recordInjection`, through `observeInjections`.** One
  observer on the existing chokepoint, wired once in `src/server/index.ts` - not a call
  beside each site. Every automated path already reports there because that is what makes
  its turn read as automation in the live log, so a path that forgot would be visibly wrong
  in the dashboard; a hand-placed journal call is invisible when missed, and what it misses
  is an automated instruction published as the operator's words. A new non-human delivery
  path therefore needs nothing here, provided it still calls `recordInjection`.
- **Bounds are write-time and honest.** `SCOUT_PROMPT_LIMITS` caps retained human entries,
  per-entry UTF-8 bytes (clipped through `clipUtf8Bytes`, never `slice`) and total rows per
  episode. Reaching any of them evicts the OLDEST row and sets `truncated` on the context.
  An automated turn is never refused for want of room - refusing one is how that turn starts
  reading as a human's.
- **Nothing exported from `prompt-journal.ts` throws.** Every seam rides on an operation
  worth more than a row - a rename that has already repainted the card and still owes its
  siblings a rename, a dispatch that has already started an agent, a delivery that already
  reached the runtime - so a failed write is logged and swallowed there, once, rather than
  guarded at each of the five call sites. The store beneath it (`prompt-context.ts`) is the
  opposite and stays that way: it reports what happened, or a test could not tell a refused
  write from a successful one. Reach the store through the seam, not directly.
- **Cleanup is explicit, never a timer.** The rows survive daemon restart and session
  eviction until a capture job has frozen the trail; "old" is what a scout waiting on a slow
  reviewer looks like.

## Workflow evidence identity

A workflow submission is identified by `(round, segment)`, and the two answer to different
budgets:

- `round` counts REPAIR. Only a fail/repair transition increments it, it restarts the graph at
  Session, and `maxRepairRounds` compares this and nothing else.
- `segment` counts the immutable evidence snapshots inside one repair round. A completed
  SessionAction creates `segment + 1`, captures fresh evidence, and activates only the routes
  reachable from that action's `complete` port. It never spends repair budget.

Every attempt, receipt, context snapshot and verdict is scoped to exactly one submission. Order
submissions by `(round, segment)` and never by insertion time - a continuation is reserved
before its evidence is captured, so `created_at` says when work started, not which evidence is
current. Use `submissionForRepairRound`, `submissionForSegment` or `latestSubmissionForRun`
rather than an ambiguous latest-by-run query.

One receipt may cross submissions, and only one: the attempt a child segment names in
`continuation_node_attempt_id`. `WorkflowStore.addReceipt` enforces that, because any other
cross-submission source would let a node activated on one evidence snapshot advance a graph
running on another.

The opt-in serial Local Inspector adds an attempt-local operation under the same
submission. Its versioned digest binds repository, run, round, segment, node, attempt,
comparison and publication tree, active artifact, Phase 1 inventory, policy, goal,
prior issues, severity, prompt, execution and time allowance. Version 2 separates
the stable unit inputs from attempt ownership. Only an unchanged resubmission
of the same run and node may replay an incomplete operation's sealed prefix.
Verify original calls, audits, receipt and instruction digests and the current
authority. Never copy a Command verdict or graph receipt. New children have
their own call and workload IDs and share the new attempt's Command claim. See [Checkpoints](../repository-review-workloads.md#checkpoints)
for the serial Local Inspector publication rules.

Criterion coverage follows the same evidence identity. One current mutable registration is keyed
by `(note_key, client_criterion_id)` and carries the staged generation. Earlier versions may remain
in the same staging table for sibling repositories after a scope change. Freezing selects one
unretired version per caller id for its receiving repository; retained versions never overwrite
the current registration or change historical submissions. A claim's optional
`criterion_id` is the canonical criterion it cites, not part of its key: both coverage tables
carry the column and every freeze path copies it. A value THIS submission's author wrote that
names no criterion of the run is refused by name through `rejectedCitations` and
`unknown_criterion_id` rather than downgraded to a text match. A claim carried from an earlier
submission is the exception, and the exception is load-bearing rather than a leniency: its author
cannot withdraw an id they did not write, so refusing it would park the run on a correction
nobody present can make. A carried claim whose citation no longer resolves therefore keeps the
pre-citation behaviour and stays matched by its own text. What a citation MEANS has one owner,
`classifyWorkflowCoverageCitation` in
`src/shared/workflow.ts`, and the three paths that act on one - criterion mapping, the
reconciliation provider filter, and readiness reporting - all read it rather than re-deriving
the rule. `workflowCoverageCitationAllowsText` is the invariant that keeps them aligned: a claim
matched by its prose is exactly a claim the model may be asked about, so a citation the mapping
refuses can never reach semantic inference. Submission creation reserves
claims and linked evidence together; immutable coverage is keyed by submission plus client
criterion id. A frozen link resolves only within that submission and repository scope. Never
join coverage to the newest evidence row by client id, and never rewrite an immutable claim
after capture.

The persisted proof-class, proof-role, readiness-status, gap-code, warning-code, and policy
values are append-only vocabularies. `evidenceReadinessPolicy` is frozen into a published
version. `off` is advisory; `criterion_mapped_v1` parks structural gaps before any attempt and
resumes through an immutable same-round evidence-preflight segment or an append-only operator
override whose API request and durable row retain explicit risk acknowledgement. When the round's
preflight refinement budget is exhausted, the daemon durably advances the final packet to review
with its gaps intact. Recovery uses that same handoff and never fabricates an operator override.
Model output may match author ids and suggest a proof class, but deterministic code owns
canonical ids, role gaps, scope checks, evidence identity, and readiness status. Proof-class
suggestions remain warnings and never become a hard gate.

Readiness has one graph-defined boundary. A `refinementReason: session_action` child skips
criterion-mapped readiness only when every node reachable from its source action's `complete`
port is End. The durable child, immutable `(round, segment)` lineage, action seal, and receipt
remain mandatory. No evidence-readiness delivery or evaluator attempt is created. If any
Persona or Check is reachable, submission-local fresh coverage remains mandatory. Use
`sessionActionContinuationReachesOnlyEnd`; do not infer this boundary from a built-in version,
action name, position, or current run status.

## One workflow run has one lifecycle state

A run states its lifecycle in three columns that vary independently: `status`, the free-form
`current_phase`, and the untagged `gate_state_json`. `src/shared/workflow-lifecycle.ts` is the
only place that decides what a triple of them MEANS, and every reader goes through it. Before
it, the store decided which statuses block a write, the engine decided which phase means a
check may resume, and the manager decided which payloads are a live GitHub Inspector gate -
three interpretations of one row, with nothing failing typecheck when a lifecycle change
reached only two of them.

- **`decodeWorkflowRunLifecycle` is total and deterministic.** Every triple maps to exactly one
  reading, so two subsystems cannot disagree about whether a run is awaiting input, resumable,
  or terminal. Add a lifecycle state by adding a variant here, not by adding a string
  comparison at a call site.
- **A payload a surface has to EXPLAIN is a decoder arm, not a parse at the call site.** The
  capture family - `WORKFLOW_CAPTURE_FAILURE_PHASES` - decodes to `capture_failure`, read
  through `workflowCaptureFailure`. It is phase-first for the reason the cleanup arm is:
  `capture_error` and `image_evidence_capture` persist the same keys, so only the phase tells
  them apart. Before it, a blocked run's correct human explanation was `opaque`, and every
  surface that tried to say why a run was blocked printed the phase code or nothing.
- **The phase detail and the gate are separate things sharing one column.** The detail is
  phase-scoped - a budget, a cleanup block, a reason. The GitHub Inspector gate is sticky and
  outlives any single phase. A writer with both in hand calls `withInspectorGate`, which parks
  the gate under the reserved `gate` key; a record with no detail of its own stays the BARE
  gate, because the gate transitions compare-and-set on the exact JSON of the column.
- **`executable` has three conditions, and the phase is one of them.** A record is executable
  only when the run has not finished, its detail is a declared shape, AND its phase is in
  `WORKFLOW_RUN_PHASES`. The third is the one that is easy to omit: the executable paths are
  keyed on the phase rather than on the payload, so an unknown phase with a null detail is not
  "nothing to misread" - it is a lifecycle state whose meaning this build does not know, and
  acting on it is the same mistake as trusting an unreadable payload.
- **The authoritative write shape and the persistence shape are different types.**
  `setRunState` takes `WorkflowRunPhase`, the literal union derived from `WORKFLOW_RUN_PHASES`,
  so a writer cannot mint a phase that was never declared - that is a compile error rather than
  a run that persists fine and is silently inert. `WORKFLOW_INSPECTOR_ENTRY_PHASE` and
  `DELIVERY_RUN_PHASE` are keyed on the same union, so the registry and its writers stay one
  source of truth without anyone remembering to synchronize them.
- **`setRunStateCarryingPhase` is the only door for a phase this build does not declare**, and
  it has exactly two kinds of caller: a FREE-FORM reason code (`cancelRun` writes
  `cancelled:<requestId>`), and a CARRY-FORWARD, where a delivery lands on a run whose phase is
  not its business to change and writes the row's existing phase back. It relaxes what may be
  spelled, never what may be persisted as a coherent state - the same validation runs.
- **Unknown phases stay storable and inspectable.** A row from a newer daemon may name
  anything, so `workflowRunLifecycleViolation` does not refuse it. `phaseRecognized` names the
  situation instead, and the status, phase, gate and raw detail all survive the decode, which
  is what a legacy row needs to be diagnosed rather than merely rejected. Adding a phase to
  `WORKFLOW_RUN_PHASES` is how it becomes actionable, and that is meant to be a deliberate edit.
- **An unrecognised payload is `opaque` and never executable.** Undeclared shapes stay readable
  under `detail`, and `workflowCheckCleanupBlock`, `workflowRoundLimitBudget` and
  `workflowCaptureFailure` refuse to hand one to a path that would act on it. `workflowInspectorGate` is deliberately outside this
  boundary: the gate parsed against its own schema or it is null, so a finished or
  unknown-phase run must still be able to name the pull request it was reviewing.
- **Every declared phase declares the statuses it may be persisted under**, in
  `WORKFLOW_RUN_PHASE_STATUSES` beside the registry, and the validator rejects anything
  outside that set. This is what makes "exactly one valid state per record" enforceable rather
  than aspirational: before it, the validator constrained only a handful of special phases, so
  `completed` + `delivery_refused` - a finished run parked on a delivery refusal - was
  recognised, decoded cleanly, and persisted because no rule happened to mention it. The
  contract test reads this map rather than keeping its own copy.
- **Every declared phase also declares the keys its detail may carry**, in
  `WORKFLOW_RUN_PHASE_DETAIL_KEYS`. Without it a registered phase accepted ANY object, because
  the decoder classified whatever it did not recognise as `opaque` and no rule looked further -
  so a delivery refusal could be stored carrying a node id. It is an allowed-key WHITELIST
  rather than a required-key list, because writers for one phase legitimately differ in which
  optional fields they fill; bounding the key set refuses the contradictions without refusing
  an honest writer that says less than it could. An empty list means the phase records no
  detail of its own, and the sticky gate is excluded before the rule applies because it is
  never phase detail. `DELIVERY_CARRIED_KEYS` is spread into every phase a delivery can land
  on: a delivery confirms a packet and leaves the run in whatever state that packet created,
  carrying its own record across the phase change.
- **No writer is exempt from the detail contract.** Both doors run the full check. An earlier
  version excused `setRunStateCarryingPhase` on the grounds that a payload it merely carried
  was not its to justify - which made "every registered phase" untrue, and excused exactly the
  payloads that had landed somewhere they did not belong. The fix is at the source, in
  `deliveryCarriedDetail`: a delivery does not author a lifecycle state, so the run's note
  travels only while its phase STANDS STILL. When the delivery moves the phase, the note
  belongs to the phase being left and only the sticky gate rides across. What the
  carry-forward door still relaxes is the PHASE SPELLING and nothing else, so a free-form
  cancel reason and a phase from a newer daemon stay storable.
- **An execution path must refuse an unrecognised phase, never default it.** There is no
  `workflowRunPhaseOr(phase, fallback)` helper, and the absence is deliberate: one existed, and
  the GitHub Inspector recovery and fresh-observation paths used it to carry a phase forward -
  substituting a recognised phase for an unknown one and then REWRITING the row. A record the
  decoder had just called non-executable was executed on anyway, and the only evidence of what
  the older daemon left behind was destroyed. Those paths now stop on
  `workflowRunPhaseRecognized`, at the entry to `evaluateInspectorGate` rather than per branch.
- **`workflowRunLifecycleViolation` refuses, before persistence, what no reader could recover
  from.** A `waiting_for_pr`/`waiting_for_inspector`/`waiting_for_new_head` run with no gate is
  stranded with no observer. A `round_limit` block recording neither budget nor gate cannot be
  granted out of. A `check_cleanup_unresolved` phase without a node names nothing to resume.
  `setRunState`, `setRunStateCarryingPhase` and every raw writer call it and throw.
- **Every rule that constrains WHICH phase a status may pair with applies only to phases this
  build declares.** For an unrecognised phase there is nothing to compare against, and the
  decoder has already marked the record non-executable, so refusing the write would only make
  a legacy row unstorable. A rule refusing any unlisted `inspector_`-prefixed phase used to
  break this: every registered `inspector_` phase is in the gate list by construction, so it
  could only ever fire on an unrecognised one - leaving a foreign `inspector_` phase uniquely
  un-carryable while `a_phase_from_a_newer_daemon` sailed through. It was removed, not scoped,
  because scoping it to recognised phases makes it dead code.
- **Phases the gate parks in are a closed registry**, and the type system is what enforces it.
  Deriving one by interpolation is what produced `inspector_inspector_disabled`, a phase no
  reader knew, which stranded every run that reached the gate while GitHub Inspector was
  switched off. Entry phases come from `WORKFLOW_INSPECTOR_ENTRY_PHASE`, keyed on the registry
  and typed `WorkflowRunPhase`, so the doubled name is a compile error - earlier and more
  complete than the runtime string check that replaced it.
- **Every phase a run can block in owes a human clause**, in `BLOCKED_PHASE_CLAUSES` beside the
  registry, and `blockedPhaseClauseGaps` fails the contract test until it has one. Three or four
  words naming the CAUSE, grounded in the code that writes the phase - and never a restatement
  of the phase code, which the guard rejects as well as an absent key. `blockedPhaseClause` is
  the single reader: the Line strip, the Review drawer, the Runs rail, run detail's fallback
  sentence and the notification fired at the moment of the block all go through it, so an
  unmapped phase degrades to one spelling of readable text rather than to two that can disagree.
  The default without this rule is to ship unnamed, because the fallback is silent: twelve of
  the twenty-seven blocked-capable phases printed their own identifier at operators, and nothing
  about a rendered `preflight refinement exhausted` said a clause was missing.

## Workflow recovery capabilities

`src/server/workflows/recovery.ts` owns the run-level recovery projection. Its phase policy is
an exhaustive record over `WorkflowRunPhase`: declaring a daemon phase without choosing its
recovery policy fails typecheck. The store supplies current binding state, the latest submission
and latest attempts per node, repair budget, external ownership, and the pinned completion policy.
This uses the summary query and its batched attempt read, without loading a detail per run.

Every summary path, including pages and SSE, carries `recovery`. Run detail and exports carry
the same projection in `summary.recovery` and `run.recovery`; mutation responses refresh the run
projection before serialization. The projection is response data and is never persisted.

The dashboard renders the declared `operations`, `primary`, and `triage` choices. It does not
interpret phase strings to select Retry, Resubmit, Restart, Grant, Cancel, PR preparation, or
Inspector recheck. Phase text may still explain a run. Snapshot replay keys and grant amounts
also come from the daemon. Adding a primary operation must update the exhaustive browser renderer.

An unknown open phase permits cancellation only. Missing capability data from an older daemon
permits no recovery controls. An explicit capability from a newer daemon remains usable even if
the browser does not know its explanatory phase. Routes revalidate state and retain their existing
confirmation and idempotency checks; a projection is a snapshot, not an authorization token.

The recovery contract tests exercise every declared phase/status pair across daemon projection
and both browser models. HTTP and SSE tests pin response coverage, and Playwright verifies that
withdrawing capabilities removes controls without changing the phase.

## A run reviews the intent it froze

A workflow run copies the human's ask - raw goal, refined goal, and human decisions - onto
`workflow_runs.intent_json` inside the transaction that creates the run, and every submission of
that run is reviewed against the copy. The session Goal remains live and remains the
conversation's displayed objective; it is simply not what a review is judged by.

The copy changes only when the operator approves a new intent (editable intent, behind the
`editable-intent` flag). `workflow_runs.intent_json` and `run_criteria_json` stay write-once:
they are the intent the run was created with. Each later intent the operator applied to the run
is a row of the append-only `workflow_run_intent_adoptions`, keyed by `(run_id, sequence)`: the
full snapshot, its criteria once compacted, the change-log row that caused it, the actor, the
surface, the round it took effect after, and the time.

- **The newest adoption is the run's intent.** `WorkflowStore` reads it beside every run row
  (`withIntentAdoption`), and `parseWorkflowRunRow` hands `readRunIntent` the adoption's two
  halves in place of the creation columns, so every consumer of `run.intent` and `run.criteria`,
  `duplicatePublicationProof` included, reads the approved intent with no change of its own. A
  run with no adoption parses exactly as it did before adoptions existed.
- **A clicked change that alters the text writes an adoption for every live frozen run of the
  conversation, inside its own transaction.** `Registry.prepareIntentChange` asks the one writer
  the workflow manager registers (`setIntentAdoptionWriter`, contract C3) for prepared adoptions,
  built before the transaction from the Goal about to be written, as run creation reads its
  snapshot before inserting. Their `persist` runs inside the change's `persist`, after the log
  row, so the Goal, the log row and the adoptions commit or roll back together. A run whose
  conversation cannot be read, or whose snapshot could not be stored, gets no adoption and shows
  as behind. With the preview off the writer prepares nothing.
- **An unclicked change writes none, and a relayed amendment writes none.** The Intent tab and
  the run's Intent pane show the run is behind (`runIntentCurrency`) and offer **Apply to this
  run**: `POST /api/workflow-runs/:id/adopt-intent` for the operator and
  `POST /dispatch/tasks/:taskId/adopt-intent` for `mctl`, each with the expected intent version.
  A finished run, a run that never froze its intent, and a run already current are refused.
- **Criteria are compacted once per adoption.** The claim key is the run and its adoption
  sequence, and `freezeRunCriteria` writes the newest adoption's `criteria_json` under the same
  compare-and-set. A capture whose basis moved while it ran (an adoption landed mid-capture)
  neither stores criteria nor reads the new adoption's: it finishes on the basis it started with.
- **No judge pass earned before an adoption is reused.** `priorPassedJudge` reuses only a pass
  from a round after the newest adoption's `after_round`. Rounds start at 1, so a run with no
  adoption is unaffected.
- **An adoption starts no round.** A parked run whose checkout is unchanged is not withheld from
  resuming only for that reason when an adoption is newer than its last judged round.

The hazard this closes is not hypothetical and not a hook bug. `captureHookGoalPrompt` reports
every prompt typed into the pane, and a workflow's own repair packets are typed into the pane, so
the Goal is a channel Mission Control writes to itself. Reading it per submission let one run
distil its acceptance criteria out of its previous complaint from round three onward: criteria
drifted 4, 3, 6, 5, 5, 5, 5, 7, 2, and six of eight failing verdicts were caused by that rather
than by the code under review.

- **Freeze at creation, in the insert.** Both `INSERT INTO workflow_runs` paths take the snapshot
  as part of the row - `createInitialSubmission` and `claimForemanCompletion`. A run that existed
  without one would, on retry, be filled in from whatever the Goal said by then, and "by then" is
  precisely the window a packet lands in. The manager reads it through
  `readWorkflowIntentSnapshot` BEFORE the transaction, once per creating turn: intent is
  session-scoped, and every sibling repository binding of one conversation shares the note key.
- **Only intent is frozen.** Transcript, diff, working tree, standards, coverage, and evidence
  stay live per-submission reads, because they are facts about the WORK. Intent is the thing the
  work is judged against, and it is the only field a review must not let move underneath it.
- **Mid-run operator answers travel with the submission.** Each submission records eligible
  input-review answers with their review IDs and timestamps. The original goal, intent
  fingerprint, and derived criteria stay frozen. Personas apply an explicit answer to the
  requirement it changes. Workflow capture, judge reuse, and Foreman share one digest of the
  ordered decision records. The daemon validates it within the completion claim transaction.
  A verified operational retry on the current recovery form stays in review history with
  decision eligibility cleared. Extra text or a different form keeps normal eligibility.
  See [input-review eligibility and the freeze cutoff](../workflows.md#operator-decision-cutoff)
  and [Foreman's run selection](../foreman.md#workflow-decision-history).
- **Direct run decisions use the same evaluation path.** The operator-only write records an
  append-only event scoped to one live run and repository. The event byte limit applies to the
  stored payload. Both evaluators include complete decision records with restored scope and stop
  if the aggregate cannot fit the prompt budget.
- **Criteria are compacted once per run, and once means BEFORE the call.** Once-per-run is a
  claim about model calls, so it cannot be enforced by reconciling results afterwards.
  `freezeRunCriteria` is a compare-and-set on a finished value: it guarantees one STORED
  criteria set and cannot stop two captures that both read a null column from each paying for a
  compaction first. The manager therefore registers a run-scoped claim in `runCriteriaClaims`
  synchronously, before spending anything, and a concurrent capture of the same run awaits that
  claim instead of starting a second compaction. Both halves are required: the claim bounds how
  many results are produced, the compare-and-set decides which one is stored.
- **Read the criteria column AFTER the capture, never from a run row resolved before it.**
  Capture shells out to git and can take seconds; a decision made from the pre-capture row can
  see a null column another capture has since filled and buy a second canonical compaction.
- **A failed compaction freezes nothing and the next SUBMISSION retries.** An empty criteria set
  reused for ever is worse than recompacting. A capture waiting on a claim that failed degrades
  the same way the winner did rather than starting its own attempt: the retry belongs to the next
  submission, not to a concurrent sibling of the one that just failed.
- **Durable run criteria cannot represent a fallback.** `WorkflowRunCriteria.compaction.status`
  is the literal `model`, and `WorkflowRunCriteriaSchema` refuses anything else, so the rule above
  is enforced at the STORE boundary rather than only by the one caller that happens to check.
  A submission's own receipt keeps the wider `model | fallback` because a submission genuinely can
  record a failed compaction; a run cannot, because a run's criteria outlive the submission that
  produced them. Do not widen this back to reuse the snapshot's shape.
- **Criterion mappings are per-submission and stay that way.** They bridge one submission's
  author claim ids onto the run's criteria, so they live on the submission's context snapshot and
  are reconciled on every capture, against the previous submission's claims and mappings so a
  rephrased claim for an unchanged criterion still matches.
- **There is no fingerprint comparison on the run-level reuse path.** Frozen intent moves only
  by an adoption, which carries its own criteria column, so a comparison could only ever be true - and where a seam or a legacy row made it false, being
  false would silently restore per-submission compaction, which is the drift this replaced. The
  fingerprint is recorded WITH the criteria as provenance instead, and stamped onto every
  submission from the frozen snapshot rather than re-derived from the captured context.
- **A pre-migration run keeps the live path for its whole life.** Null intent is not a gap to
  backfill. The only honest snapshot of what such a run was asked for at creation is gone, and
  reading the Goal now to fill it in would freeze whatever the run has since been told - the exact
  substitution this contract exists to prevent. Those runs keep per-submission compaction and the
  older parent-reuse gate, so an in-flight run survives a daemon upgrade.
- **`intent` is REQUIRED on both run-creating store inputs, and takes a real snapshot.**
  `WorkflowRunInsert` and `ForemanCompletionStoreInput` accept `WorkflowRunIntentSnapshot` and
  nothing else. There is deliberately no optional field and no "no ask" marker: both would end
  at the same SQL NULL as a genuine pre-migration row, so nothing afterwards could tell a
  brand-new run permanently reading the mutable live Goal from historical data entitled to it.
  Creation is the one moment a run's ask can honestly be captured, so a caller that cannot
  supply one must not create the run - the manager refuses instead. **The legacy shape is
  reachable only by DEMOTING a row**, nulling `intent_json`, which is exactly what a daemon
  upgrade leaves behind; fixtures that need it do that rather than asking creation for it.
- **The intent fingerprint is DERIVED, never supplied.** `WorkflowRunInsert.intent` and
  `ForemanCompletionStoreInput.intent` take `WorkflowRunIntentInput` - the ask fields without an
  identity - and `frozenIntentJson` derives the fingerprint from them through
  `freezeWorkflowRunIntent`. A caller-supplied fingerprint is a second copy of a fact the
  snapshot already holds, and a second copy can disagree; that matters because the criteria
  check below compares a run's stored criteria against this value, so an unverified fingerprint
  quietly weakens the check meant to catch criteria distilled from another ask.
  `readRunIntent` recomputes it on the way out too and treats disagreement as `unreadable`:
  deriving on write says nothing about a row an older build wrote or a partial write left
  behind, and one hash of already-loaded fields makes the identity a checked fact rather than a
  remembered one. `src/server/workflows/intent-fingerprint.ts` is the only place that computes
  it, so capture and the store cannot drift apart. `freezeWorkflowRunIntent` is likewise the
  only place a snapshot is CONSTRUCTED - capture mints through it rather than assembling one
  beside the derivation - so a change to either has exactly one site to change. Do not
  re-export the raw run-snapshot derivation next to it; that is an invitation to hand-assemble
  a snapshot again, which is how the manager-visible copy would come to disagree with the
  durable one.
- **Both write-once run columns refuse a payload the read path could not load back.**
  `parseJson` rejects anything over `contextJsonBytes`, and neither column is ever rewritten, so
  a row that is valid by SCHEMA and too large by BYTES writes successfully, reads back as
  `unreadable`, and blocks its run for good. The schemas permit it: 200 decisions at 16,000
  characters each for text and rationale is 6.4M against a 2M ceiling. `durableRunJson` measures
  and throws before the insert. Bounding at capture is not enough, for the reason every other
  invariant here moved to this boundary - it leaves the rule with the caller while the column
  lives with the consequence.
- **`freezeRunCriteria` refuses a foreign write rather than leaving the read to catch it.**
  Only a run whose intent is readable and `frozen` may receive criteria, and only criteria whose
  `intentFingerprint` matches that run's. The read-side comparison below is a backstop, not the
  guard: `run_criteria_json` is write-once, so criteria distilled from another ask would leave
  the run permanently unreadable with no way to repair it through this path. The cheapest moment
  to say no is before the UPDATE.
- **A row with criteria and no ask is corruption, not a legacy row.** A genuine pre-migration run
  has NEITHER column - nothing ever wrote criteria for it, because the legacy path compacts per
  submission. So `intent_json IS NULL` with a criteria payload beside it did not come from an
  upgrade, and `readRunIntent` reports `unreadable` rather than `never_frozen`. Dropping the
  stray payload and proceeding would not be safer; it reaches the same live-read outcome quietly.
- **`readRunIntent` checks that the two stored halves belong together.** `intent_json` and
  `run_criteria_json` are parsed separately, so a criteria payload that parses perfectly can
  still have been distilled from different intent - a partial write, a restore that mixed rows.
  A fingerprint mismatch is `unreadable`, not a recompaction: criteria that do not belong to
  this run's ask are evidence the row is wrong rather than a value to recompute. This is the
  only fingerprint comparison in the design, and it compares two DURABLE columns; reuse still
  makes none against the captured context, for the reason below.
- **Read `intentState`, never `intent === null`.** A missing snapshot means three different
  things and the live path is correct for exactly ONE of them. `never_frozen` is the legacy run.
  `unreadable` is a damaged or newer-daemon payload, and capture BLOCKS the run under
  `capture_error` with code `run_intent_unreadable` rather than falling back - a review handed
  back to the mutable Goal by a corrupted row is the same failure by another route. The third
  case is removed at the source: every production creator refuses to create a run when the ask
  cannot be read, so no new run can be born onto the live path.
- **`readRunIntent` is tolerant where the rest of the row is strict, and only here.** Every other
  JSON column throws through `parseNullableJson`, which `getRun` catches by returning null - so
  one bad byte in a snapshot would erase the run from every listing an operator has. Reporting
  `unreadable` keeps the run's identity, status and phase readable so the failure is diagnosable
  instead of invisible. That is not lenience about the intent: the run is still refused.

## One workflow run is one repository

Concurrency lives at the binding and run layer. Nothing below a run knows a session can review
more than one repository, and nothing below a run may be taught it: the `pull_request`
adapter's proof rules, evidence identity `(round, segment)`, and the gate's wait/block
vocabulary stay single-repo per run. A single-repo session must behave byte-identically
through every rule here.

- **Binding uniqueness is `(note_key, repo_root)`**, enforced by
  `idx_workflow_bindings_active_note_repo`. `workflow_bindings.repo_root` is `NOT NULL` with an
  empty-string default meaning "this session's own checkout" - non-null because SQLite treats
  nulls as distinct in a unique index, and a null there would let two active bindings own one
  conversation. `session_repo_root` is nullable and can never be the key. A binding with a
  non-empty `repo_root` reviews a secondary repository of the session's task, and its
  `session_cwd`/`session_repo_root` hold that repository's worktree and root - which is what
  scopes evidence capture, check execution, the capture root and the gate's adoption match
  without any of them knowing why. Scoped evidence and coverage use `session_cwd`, never
  the canonical repository identity in `repo_root`, for criterion recipients, reservations,
  generation tracking, carry-forward and retirement. Filesystem realpath normalization does
  not map a canonical Git checkout to a linked worktree. Automatic evidence preparation
  validates conversation identity against the primary binding and a secondary checkout against
  the owning task's current persisted repository assignment. A detached, released or reassigned
  worktree cannot admit a repair merely because its old binding remains active.
- **`activeBindingForNote` means the session's OWN binding** and must keep meaning it: the
  create conflict check, dispatch arming, the Foreman claim and reattach all ask that question.
  `activeBindingsForNote` sees the siblings.
- **Run creation reads the shared changed-set predicate** (`@shared/task-repos.ts`), the same
  one the completion quorum reads, so the two can never disagree about what "changed" means.
  It covers the primary, whose baseline is `tasks.base_sha` rather than a `task_repos` row.
  The one divergence is deliberate and documented at both call sites: an `unknown` verdict -
  a head nothing has read yet - HOLDS completion and REVIEWS at run creation, because each is
  the conservative arm for its own irreversibility.
- **A run never vetoes a sibling repository's pull request.** `mergeGate`'s live
  `Session.prUrl` hint is repository-scoped through `gateCandidateUrl`: the session's own
  binding reads the scalar, a secondary binding resolves from the adoption ledger by
  repository. Independent per-PR merges are adopted decision 4.
- **One outstanding delivery per session.** A conversation's runs share one pane and one turn,
  so at most one may have a packet the session still owes a turn for; the rest hold as
  `prepared` with `queued_for_conversation` on a waiting action. Within a run, two ready
  actions are still REFUSED rather than serialized - that contract is unchanged. The queue is
  re-derived from persisted delivery and attempt state, so a restart rebuilds it and a refused
  packet is still never re-prepared.

## One pull request is one repository

Everything that speaks TO an agent about a pull request, or decides something per pull request,
is keyed on the pull request rather than on the session. A session owns one of them in each
repository it changed, so a per-session key silently means "the primary's" - which is not a
wrong answer that fails, it is a sibling that is never mentioned again.

- **The durable association and the live observation are different facts.**
  `work_episode_prs` (and the primary's episode columns) record which pull request a repository
  produced, and are NEVER retracted once written - a card and the completion quorum need them
  to outlive the worktree. `TaskRepoPrSummary.feedback` is the opposite: the per-repository twin
  of `Session.prChecks`/`Session.inspector`, written from the branch poller's answer and dropped
  the moment a poll reports no open pull request there. Anything that TYPES at an agent reads
  the second. Reading `prState` for openness instead would go on nudging a pull request somebody
  closed, because that field is durable by design.
- **A `gh` that errored is not an answer.** A poll target in the reconciler's `skip` set leaves
  its observation exactly as it was; only a poll that positively reported nothing retracts one.
- **Foreman's follow-up marks are keyed `(session, pr_key)`**
  (`src/server/foreman/review-followup.ts`, `worker.ts`). A flat session key makes each pull
  request's mark evict its sibling's, which is both a repeated nudge and a permanently reset
  history. `followupPrs` is the only place that turns a session into the list it owns, and its
  single-repo branch must keep reading the session scalars so that path stays unchanged.
- **One nudge per session per pass**, primary first - Foreman's twin of the rule above that
  allows one outstanding delivery, and for the same reason: one pane, one turn.
- **A per-run packet names its repository** when the binding has one
  (`SessionActionPacketOrigin.repoRoot`, `PrHandoffInput.repoRoot`). Two of a session's reviews
  deliver into one pane, and an instruction to open a pull request is unanswerable without it.
  Null means the session's own checkout and renders no line at all.

## Session actions

A SessionAction is a durable side effect, not an evaluator:

- The engine activates it as one `waiting` attempt carrying its published snapshot. It enqueues
  no runnable work, occupies no model execution slot, and writes no receipt until its
  continuation is captured.
- The manager owns the one delivery, through the existing Workflows switch, repository
  allowlist, note identity, pane lock and uncertain-write policy. Preview prepares and never
  types.
- Idle is not proof of completion. The target session is normally idle at the instant the
  packet is typed, so a confirmed send persists an anchor, a pickup signal newer than that
  anchor is required, and only then does `settledIdle` count. `needs-you` is an operator wait,
  never a settled turn.
- Completion is adapter-owned. `src/server/workflows/session-action-adapters.ts` is the closed
  registry; `SESSION_ACTION_COMPLETION_CAPABILITIES` in `src/shared/workflow.ts` is the one
  answer the validator, the daemon and the browser all read. An adapter reported unavailable
  refuses at Publish and again before anything is typed.
- An adapter is CODE with proof and recovery tests, never a string an operator types or a skill
  they name. Adding one means: an append-only entry in `SESSION_ACTION_COMPLETION_KINDS`, a
  capability, a `decide`/`validateSnapshot`/`validateCapture` implementation, an arm of
  `SessionActionContinuationExpectation` if its proof has to survive to the capture, a sentence
  for every wait reason and block code it introduces, and tests for the restart at each
  boundary. It must not reach for a provider directly - see the pull request adapter below for
  why the one poller that does is the one that keeps doing it.
- Adapters are PURE decisions over stated evidence. Everything they need - the checkout's root,
  branch, full HEAD oid and HEAD's committer time, the adoption ledger, the commit a reserved
  child already captured - is supplied on `SessionActionAdapterContext` by the manager, which is
  where git and SQLite live. An adapter that fetched its own facts could not be tested without arranging them on a
  real machine, and "we could not look" would stop being distinguishable from "the answer is
  no". Null means unknown, never proof of success; each adapter owns its retry and recovery policy.

### The `pull_request` adapter

- A settled Pull Request turn may complete with `no_change` when daemon-read Git facts prove
  a clean checkout (including staged and untracked files) whose HEAD is contained in the locally
  observed default branch, and its tree matches the accepted content. Base selection follows the
  review diff's policy; stacked work is conservatively compared against the default branch too.
  The persisted expectation pins HEAD, tree, base oid and base ref;
  continuation capture must preserve the clean HEAD and tree. Unknown facts never prove absence.
  This completion releases the existing conversation hold without creating a PR, including for
  actions already waiting when the daemon restarts.
  A sealed no-change continuation also completes an Inspector-policy run at End when there
  is no candidate PR for that repository. A candidate PR still enters the normal Inspector gate.
  Missing accepted-tree proof for a clean checkout, unavailable local reads (including timeouts, moving HEAD, and
  an unresolved base), and clean-checkout mismatches with accepted or captured content all
  retry for one minute after a settled turn with no adopted PR before a recoverable
  `expectation_unmet` block with a precise diagnostic. A checkout returned to the default branch
  after publication gets the same adoption grace period.
  The persisted `awaiting_proof` wait and its first `settledAt` retain the retry window across
  sweeps and restart; a recovered read or a new active turn resets it. The lifecycle observer
  records even a short turn between sweeps without replacing the delivery anchor or first
  pickup timestamp. Adoption can still complete the action during that window. Both completion and blocking re-offer
  queued sibling packets after the durable transition; unknown proof must not hold the turn indefinitely.
  An observation discards its Git reads if the action or session changed while it awaited them.
  The adapter's shared `settledAt` remains the current observation; only Pull Request reads
  `proofRetryStartedAt` for the persisted retry window.
  A missing continuation publication tree or HEAD is `capture_failed`, not evidence of changed content.
  Known changed work, including commits on a detached HEAD, waits for PR adoption even when
  the accepted content tree is missing. No timeout or agent assertion is treated as proof of publication.
- New publication requires a durable adoption in Mission Control's ledger. Repository,
  head and content comparisons are advisory for a newly opened PR; differences are
  recorded as warnings. The branch name is evidence of nothing here: a review can capture a
  detached checkout, or a branch the session renames before it publishes, so never compare the
  PR's branch with the reviewed one. Use the PR's own `headRefName` to read its push history. Earlier open adoptions use the existing session/checkout checks.
  `Session.prUrl` alone proves nothing. Earlier merged publication follows the stricter
  content proof below.
- When Pull Request leads only to End, including with Inspector, the first full
  `pull_request_adoption_verified` receipt for that delivery and PR pins publication.
  A later head does not replace the published commit or inherit the earlier review.
  A final `inspector_only` opening can differ when the reviewed commit is in its Git history.
  For a private snapshot, require a commit with the reviewed tree and captured HEAD as its
  sole parent. Pin `openingChanges` on that receipt, the action expectation and Inspector
  provenance. Keep the reviewed tree separate from the opening tree and carry the disclosure
  through repairs. Save the latest observed push separately as `unreviewedHeadOid`. Older ungated receipts
  can leave the head unknown. A historical gated receipt with only a base SHA cannot establish
  the opening. Require the reviewed tree or proof of its original publication in that case.
  Inspector verifies the current head and base independently. The base tip may advance on
  the intended branch. Further workflow stages still require proof for the head they consume.
- A URL-scoped `publish` read can recover the note after the final action completes. Follow
  the latest run's continuation back to its completed attempt, delivered packet and reviewed
  parent. Require a matching full opening receipt, active session binding, issued checkout
  and work episode. Recheck the binding and delivery after GitHub responds. A recovered read
  cannot adopt a PR, update Inspector observations, or grant a creation or edit exemption.
- The adapter itself never talks to a provider. The GitHub Inspector poller records observations, and
  `inspector_prs.observed_head_sha` / `observed_state` / `head_ref_name` are the durable form
  of what it saw. A second poll loop would double the API cost of every open pull request to
  answer a question the first one already answers.
- Heads are compared as FULL object ids on both sides. Evidence capture records
  `git rev-parse --short HEAD`, so a captured abbreviation goes through
  `resolveCapturedCommit` (`src/server/workflows/commit-id.ts`), which enumerates the object
  database by prefix and consults no ref. Prefix-matching a captured head against a provider's
  40-character id is not this comparison - see that module for the ref-shadowing case it closes.
- When the checkout moves between the proof and the capture, the adapter is re-asked against
  the head the CHILD holds, not the live one. Re-deciding against a moving HEAD sets an
  expectation the immutable child can never satisfy, and the action waits forever while the
  head keeps moving.
- Commit identity is not content identity. A packaging commit may differ from the reviewed
  commit while preserving the accepted publication tree. Historical merge satisfaction uses
  that tree and refuses missing proof. If continuation capture discovers unpublished changes
  or a different tree, `published_content_changed` exposes the existing resubmit recovery.
- A historical merge can satisfy a later action only with a known matching repository,
  branch and reviewed publication tree. The continuation persists `mergedContentTreeOid` and
  rechecks that tree plus unpublished changes. Ordinary new-PR adoption keeps its advisory
  comparison policy; historical publication never borrows that looser fallback.
  A PR observed merging during the action wait retains the ordinary earlier-adoption path;
  adoption time alone does not establish that its merge predates delivery.
  Ledger reads require an explicit adoption-time/key cursor and use bounded pages. Git lookups run
  sequentially per action so branch history cannot create an unbounded subprocess burst.
  Every page remains eligible; a matching historical publication is never truncated away.
  Successful immutable tree resolutions are cached by repository identity and commit in a
  bounded manager cache. Unknown objects retry after a one-minute cooldown, held separately
  until expiry so cache eviction cannot trigger immediate retries. Missing accepted trees
  skip these lookups.
  Overlapping sweep and Inspector observations share an in-flight lookup for the same key.
- Rolled-over task settlement requires the latest terminal run's confirmed action delivery
  to own the current episode's latest prompt. `reserveInjection` supplies a one-use echo
  receipt, recorded as `session_action_prompt_observed` in the workflow event ledger after
  the Registry records the episode. The receipt includes the human Goal revision so an
  operator follow-up at the same timestamp cannot reuse it. Missing or ambiguous receipts
  fail closed; retained text labels alone never establish ownership after restart.
  Driver state events without a prompt hook do not roll an episode; an unchanged merged
  episode retains the ordinary settlement path. Blocked runs still own recovery and keep
  the task running until the run completes, fails, or is cancelled.
- The adapter's view of the ledger is NOT `loadOpenInspectorPrs()`. The poller records a closure
  and retires the row in the next statement, so the open set loses a pull request on the very
  tick the adapter needed to see its final state, leaving a completed publication reported
  as an ordinary missing-PR wait. Read through
  `loadAdoptedInspectorPrsSince(deliveredAt, branch, null)` for the first page, then pass the
  preceding page's last row as the cursor. This keeps retired rows visible for exactly the
  window this action has been waiting, plus older merged observations on its branch. The
  caller resolves repository identity per distinct root and resolves merged content only
  inside the matching repository and branch. Closed-unmerged history stays outside the window.
- A stray pull request is a NAMED state, not the absence of one. `pull_request_wrong_repository`
  and `pull_request_wrong_branch` separate "this turn produced nothing yet" from "this turn
  produced one somewhere else", which look identical from the ledger and are opposite problems.
  Both require positive proof: adopted from the bound session at or after the delivery instant,
  with a repository root or branch that is KNOWN and differs. A row the poller has not reached
  carries neither, and unknown must read as waiting - reporting an unobserved adoption as a
  mismatch accuses an operator's session of a mistake it did not make.
- Refusal, lost authorization, an exited session or an infrastructure failure BLOCK the run with
  an action-specific code. They never become a Persona verdict, a repair packet, or a spent
  repair round. A REFUSED packet blocks (`delivery_refused`) because nothing was typed and
  waiting cannot change that; an UNCERTAIN one blocks (`delivery_uncertain`) because an
  action's contract is that its exact instruction ran once, and the runtime will not guess in
  either direction. `resolveDelivery`'s `mark_delivered` is the operator's answer and reopens
  the attempt. Recovery never re-prepares a refused packet - that would retry, on every daemon
  start, a write nobody re-authorized.
- A missing or `exited` bound session is NOT an immediate block once the packet is delivered.
  A restart or an update makes the session unavailable for a while and then brings it back, so
  the observer records `sessionMissingSince` on the attempt state and blocks `session_lost`
  only once the session has stayed away for the grace window
  (`WORKFLOW_SESSION_ACTION_SESSION_GRACE_MS`). Nothing advances while it is away. The bound
  session's live `session_upsert` ends that clock, not only an observer sample, so separate
  brief misses between two samples never add up to the window. A
  `session_lost` block is the one block besides the delivery ones that can be reopened:
  `WorkflowStore.recoverableLostSessionAction` is the single predicate for both the recovery
  projection's round-free `retry` and the runtime. The block is re-checked automatically on the
  bound session's next live `session_upsert` and once after startup discovery, and by hand
  through `retry`. Reopening keeps the attempt's delivery, anchor and pickup, types nothing, and
  spends no repair round. Every completion proof is still required afterwards. A delivered
  attempt is recoverable only while `runtimeTransferConnects(anchor.sessionId,
  binding.sessionId, anchor.noteKey)` holds, so a binding moved any way other than a committed
  runtime transfer is never reopened only to be blocked again. On `session_upsert` the re-check
  runs BEFORE `noteSessionActionActivity`, because the update that brings the session back can
  be the only proof of pickup and that recorder reads waiting attempts alone. The block's stored
  detail (`SESSION_LOST_RECOVERY`) outlives the binding, so it conditions the re-check on the
  workflow still being bound and names Reattach or Cancel for a detached one. It must stay true
  after an orphan, when only Cancel is projected. A session that returns in another conversation
  never reaches Retry at all. The same `session_upsert` pauses the binding.
- Reattachment requires the same unfinished task or recorded work unit as well as agent and
  checkout compatibility. Never infer a workflow owner from a directory. Retain event-time
  session attribution. Completing the task closes its open run. Reattachment requires explicit
  fresh review, and a new round on a changed HEAD or tree must start with new checks, judge
  decisions and evidence. A pending publication must match the reviewed head and tree at send.
- The authored prompt ceiling is DERIVED (`sessionActionPromptBytes` = `sessionActionPacketBytes`
  less `sessionActionEnvelopeBytes`), never set beside it. An action packet is the operator's
  own instruction frozen into an immutable version, so it is refused when it cannot be sent
  whole rather than truncated - a prefix of an instruction is a different instruction, and
  delivering one would change the requested operation without failing the run. Stored rows keep
  a looser read bound (`sessionActionPromptReadBytes`) so nothing already written becomes
  unreadable; the snapshot schema is what keeps an undeliverable prompt out of every version.
  Action delivery rows use `sessionActionPacketBytes` as their read bound, with envelope space
  for the full repository root and multibyte metadata. Other delivery kinds retain
  `eventPayloadBytes`; increasing action headroom must not loosen their read boundary.
- Two actions ready at ONCE are refused, not serialized. Running one and holding the other
  looks safe and silently loses it: the continuation seeds the child segment with only the
  completed action's routes, so the held sibling's activating receipt stays behind in the
  parent. A chain (`A -> B`) is supported and is the shape a pipeline authors.

### The `repo_commit` adapter

- Its proof is: the bound checkout's HEAD is a commit whose COMMITTER time is at or after the
  instant the generic observer proved the session picked the packet up. Nothing else - not an
  edited file, not a staged change, not the agent's account of what it did.
- It is a time and not an object id on purpose. Proving "the head advanced" needs the head at
  delivery, and nothing durable records one: the delivery ledger stores a transcript offset, so
  a restart between delivery and settle would leave that comparison with a null baseline, which
  reads as "advanced" for every action. Committer time needs no baseline and is a fact about
  the repository rather than about this process.
- Committer time, never author time. A rebase, a cherry-pick and an `--amend` all preserve
  author time and reset committer time, so author time would report work the session merely
  MOVED as work it did during this turn.
- Anchored on PICKUP, not delivery. A packet can sit unread while the session finishes
  something else, and a commit made in that window belongs to that other work.
- It never inspects which paths the commit touched. Whether the right files changed is a review
  question, and the commit is on a branch a human reads; an adapter that judged content would
  be a second, weaker reviewer whose verdict nobody sees.
- It never blocks. A commit that has not happened yet is indistinguishable from one that never
  will, and the session is still there to make it - the observer blocks the attempt on its own
  when the session goes away, before the adapter is asked.

### What the browser may and may not decide about one

- **Addability is the daemon's answer, never the bundle's.** Every add control filters through
  `addableSessionActions(catalog, available)`, and `available` comes from
  `GET /api/session-actions/capabilities`. Reading `SESSION_ACTION_COMPLETION_CAPABILITIES`
  directly in a component would make the offer a property of the loaded JavaScript rather than
  of the process that will refuse the publish. A failed capability read offers **nothing**; it
  must never fall back to the shared table.
- **Nameable is wider than addable.** An archived source, a shadowed built-in, or an adapter
  this build cannot run stays in a picker as a RETAINED option when a node already names it. A
  `<select>` whose value is absent from its options paints something else as chosen, and the
  next change event rewrites a draft nobody meant to edit.
- **An action never borrows an evaluator's vocabulary.** `sessionActionStatus` is its own chip
  table beside `reviewerStatus` and `checkStatus`, and no arm of it says Passed, Failed or
  Changes requested. `stageStatus` takes the stage kind for the same reason: folding a
  singleton action stage through the all-pass logic headed it "Passed" one line above a member
  chip that refuses to make that claim.
- **A CAS conflict offers three routes, and Reapply is a three-way merge.** Reload discards
  the draft, Duplicate keeps it on a different row, and Reapply lands it on the same row at
  the revision that now exists. The merge is what makes the third one safe: the patch is
  measured from `baselineRef` - the seed the draft STARTED at - not from the row the conflict
  reported and not from the `action` prop, which the raising SSE upsert has already replaced
  with the other tab's state. Measured either of those ways, a reapply sends back every field
  the other tab changed at the values this editor loaded before they changed them, silently
  reverting their save. `sessionActionSaveTarget` states the whole rule: Save and Reapply
  differ in exactly one thing, the expected revision.
- **Wait state is read, not derived.** `actionWait` and the durable `SessionActionAttemptState`
  in the attempt's `output_json` are the runtime's own answers. The distinction between a stale
  idle and a finished turn is a transcript byte offset the daemon recorded; nothing in a
  summary can reconstruct it, and no surface may try.
- **Round and segment are different facts and are displayed as such.** The repair budget counts
  `round` only. A surface that derived a round by counting submissions would report a run as
  closer to its limit every time an action finished.
- **A continuation's source action is shown with the child segment.** The attempt stays on the
  parent - that is what keeps upstream work from claiming it reviewed evidence it never saw -
  so `continuationSourceAttempt` reads the submission's own `continuationNodeId` /
  `continuationNodeAttemptId` columns and verifies both ends. This is the one deliberate
  cross-submission read, and it is provenance the runtime wrote rather than a relationship
  inferred from ordering.
- **Terminal PR continuations read as shipping.** A completed Pull Request child whose only
  reachable consumer is End is labelled `verified shipping`, with `review + shipping` on its
  round. This is derived from the same shared graph predicate and the completed persisted proof,
  so a blocked or evaluator-bound child never receives completion wording.

## The GitHub Inspector footer

GitHub Inspector is `WorkflowCompletionPolicy`, and it gains no node, no id and no edge. `InspectorFooter`
in `src/web/workflows/pipeline-bits.tsx` is the one projection of it, rendered after End by the
Pipeline editor, the run pipeline, published version detail and the Board ladder. It returns
`null` for a `none` policy, which is why every call site passes the policy unconditionally.

Two things about it are load-bearing. It reads the **version's** policy on a run surface and the
**workflow's** on a draft surface, so a run pinned to an older version shows the gate that
version was published with. And `none` beneath a GitHub Inspector policy means "the run has not
reached the gate", not "there is no gate" - `inspectorFooterStatus` exists so the footer does
not contradict its own sentence for most of a live run's life.

## The Runs page's two surfaces

The Runs page hosts Mission Control's own workflow runs and an external engine's pipelines
behind one page-level kind tab. Three rules hold them apart, and each exists because the
approved plan forbids this integration from changing the workflow surface at all.

- **The workflow rail and reader are not modified.** `WorkflowRuns.tsx`, `RunPipeline.tsx`
  and the `wf-run-*` family belong to that surface. The pipelines surface lives in
  `src/web/pipelines/` under its own `pipelines-` class prefix - the call `EnsembleRuns` and
  the Ship log already made - so a change to one is never silently a change to the other.
  `e2e/specs/runs-workflows-unchanged.spec.ts` pins that with the integration switched ON,
  which is the only configuration in which the regression could happen.
- **The STRIP is shared, deliberately.** `pipeline-bits.tsx` draws the cards, seams and
  termini on both, because both are the same picture and a second stage-rendering dialect is
  the defect that module exists to prevent. Use its slots as they are; a new prop for one
  caller is a modification of the other's surface. A new leaf that renders a
  `PipelineStatusChip` also has to enter `CHIP_CONTAINERS` in
  `test/workflow-pipeline-label-width.test.ts`. Where one surface genuinely needs different
  layout, override it under that surface's own root rather than editing the shared rule -
  `.pipelines-run .wf-pipeline-strip` re-aligns the strip because this engine's phases are
  1, 1, 9, 5 and 6 steps where a workflow stage holds one to three members, and
  `test/pipeline-runs-view.test.ts` asserts both that the override is scoped and that the
  shared rule is unchanged.
- **The tab is keyed on `settingsStatus.pipelines.observing`**, not on `present` and not on
  whether any run happens to exist. Zero means no tab strip, no pipelines surface, and
  nothing on the page reading a pipelines route. Later phases must not add a second entry
  point that bypasses it.
- **The controls are one component with two hosts.** `PipelineActions` fills the run header's
  `actions` slot and each halted attention row, and the HOSTS decide which verbs to pass -
  the header from the run's own state, the inbox from `PIPELINE_HALT_ACTIONS` and
  `PIPELINE_HALT_CONSOLES`. A second copy of the grant form is a second place to get an audit
  trail wrong. Everything a verb needs is declared once in `PIPELINE_ACTION_INFO`, and the
  route's Zod schema checks against that record rather than against a hand-written list, so
  the button that is drawn and the request that is accepted cannot disagree.
- **A kind tab is a statement about which surface is showing, not a reset button.**
  `RunsKindTabs` swallows a click on the already-selected tab, because the address the caller
  builds for a genuine switch is the BARE one - so firing it while a run is open drops that
  run, and the router's same-hash guard cannot help since `#/runs` and `#/runs/<id>` really
  are different hashes.
- **A pipeline run's identity is `pipelineRunKey` / `pipelineRunKeyOf`, never a join.**
  `src/shared/pipeline.ts` owns the separator and states why: a repository root and a slug
  concatenated with nothing between them are ambiguous, so `("/repo/foo", "1-fix")` and
  `("/repo/foo1", "-fix")` become one string. That is a React key, an "active" mark and a
  fetch-cache key all pointing at the wrong run. The same rule covers any other composite key
  on this surface - use a tuple through `JSON.stringify` rather than a literal separator
  byte, which is invisible to `git diff` and `grep`.
- **Every run group must appear in `PIPELINE_GROUP_ORDER`.** `pipelineRail` emits only the
  groups listed there, so a member missing from it is not a mis-sorted rail: it is a run that
  is invisible, uncounted in `section.total`, and unreachable through `pipelineLeadRun`. The
  order is derived from `PIPELINE_RUN_GROUPS` sorted by an exhaustive
  `Record<PipelineRunGroup, number>`, which makes a new group a compile error rather than a
  silent disappearance. Do not replace that with a hand-written list -
  `satisfies readonly PipelineRunGroup[]` checks that every element is a group, never that
  every group is an element.

Routes, owned here and consumed by later phases: `#/runs` and `#/runs/<run-id>` keep meaning
a workflow run; `#/runs/pipeline` and `#/runs/pipeline/<repoKey>/<slug>` address the
pipelines surface, where `repoKey` is `pipelineRepoKey(provider, repoRoot)` so the provider
travels with the path. Build them through `pipelineRunRoute` / `pipelineRunHash` in
`useWorkflowRoute.ts` rather than by hand - the shape is frozen, and `missionRouteHash` still
ends in an unguarded ensembles return, so a hash a branch forgets to name serializes to the
wrong page with no error anywhere.

`PipelineRunView`'s header takes an `actions` slot that renders nothing today. It is the
place the engine's control verbs go; filling it must not restructure the header around it.

## Who may change a Goal's objective

Every change to a session Goal's `objective` goes through one writer,
`Registry.prepareIntentChange` (or `applyIntentChange`, which prepares, persists and publishes in
one call). `prepareIntentChange` builds the next Goal and, when the objective text changes, its
row in `session_intent_changes`. `persist()` commits the Goal row, any steering notes and the log
row together and joins a transaction that is already open. `publish()` then updates the in-memory
Goal and its sessions' cards. `Registry.upsertGoal` (`mergeGoal`) throws on an objective change,
so a write that skips the log fails loudly. The log row records `origin` (`INTENT_CHANGE_ORIGINS`
in `src/shared/intent.ts`, append-only), `actor`, `surface`, `clicked`, the previous and new
text and versions. A write that leaves the objective equal logs no row.

The callers after phase 1 of `docs/plans/editable-intent`:

- `Registry.captureAcceptedPrompt` seeds a provisional objective (`source: "heuristic"`,
  version 1) from the first substantive instruction, only while the Goal has no objective yet.
  Origin `opening`, actor `daemon`.
- The goal refiner, through `Registry.resolveGoal`: `initial` logs `opening`, `amend` logs
  `amend_auto`, `replace` logs `replace_auto`, and a change that differs only in the handoff line
  logs `handoff_update`, all with actor `classifier`. Adopting a different deliverable requires
  an `initial`, `amend` or `replace` relationship. The refiner can also record an explicit
  operator handoff restriction and advance the objective version while the relationship stays
  `unclear`.
- A relayed amendment the operator confirmed (`Registry.prepareConfirmedAmendment`):
  `relayed_amendment`, source `relayed`, actor `human`, surface `desktop`, clicked.
- The operator's edit and revert, `editIntent` in `src/server/intent/edit.ts`, the one edit
  path for both `PUT /api/sessions/:id/intent` and `mctl`'s `POST /dispatch/tasks/:taskId/intent`:
  `operator_edit` or `revert`, clicked, relationship `replace`, a new `objectiveVersion` (a
  revert never rewinds it), the operator-confirmed fields set. Instructions still waiting for
  the refiner become steering notes with the rationale prefix `Superseded by your edit:`. Only
  the newest text change, made with no click and with earlier text, can be reverted
  (`revertableIntentChange`). The `/api` door is the operator's alone (`isIntentOperator` in
  `src/server/operator-caller.ts`): an agent, a session acting through session control and
  Foreman are refused. A desktop click armed with `intentClick` labels the change `desktop`;
  otherwise it is `browser`.
- The carry-over seed (phase 5), in `Registry.captureAcceptedPrompt` through
  `seedCarriedIntent`: with `editable-intent` on, a conversation with no objective whose session
  has a task starts from `newestTaskIntentChange` (the task's newest row from another
  conversation, other than a stop-asking row) when that row is newer than `tasks.intent_edited_at`,
  or than the task's creation when the prompt was never edited. Origin `carry_over`, actor
  `daemon`, unclicked, version 1, followed by an intent notice. It never writes `tasks.intent`.
  When the first instruction is the task's dispatched prompt (the launch marker's echo
  fingerprint, or `Task.intent`), its revision is resolved as steering in the same write, with
  the rationale prefix `Carried over:`. Otherwise it stays queued and the refiner classifies it
  without forcing `initial`, because `Registry.intentCarriedOver` reads the conversation's first
  row as `carry_over`.

Phase 2 (`src/server/intent/proposals.ts`) adds these:

- An accepted intent card, `resolveIntentProposal` through `prepareAccept`: `proposal_accepted`,
  the card's source (`classifier` or `session`), actor `human` or `mctl`, clicked, the
  operator-confirmed fields set. A classifier card's instruction resolves with it and the
  instructions queued behind it resume. It is the one answer path for the
  `decide-intent-proposal` decision, from the dashboard's resolve route and `mctl`'s
  `/dispatch/answers` alike; an editable-intent operator test (`isIntentOperator`) guards the
  `/api` door, and any actor but the operator or `mctl` is refused with 403.
- A session's own proposal under the task's stop-asking grant, `proposeSessionIntent`:
  `proposal_auto_approved`, source `session`, actor `session:<id>`, unclicked.
- `editIntent` closes the conversation's open card as superseded in the transaction of its write.

Two writes change no objective and so log no row through the writer: `Registry.prepareIntentKeep`
(a card's **Keep**, a dismissal, or Accept with the current text; for a classifier card it records
the instruction as one steering note with the rationale prefix `Kept by you:`, and it sets the
operator-confirmed fields), and the refiner's `unclear` verdict under a stop-asking grant, which
resolves as steering with the prefix `Kept automatically:` and no operator-confirmed fields. While
an intent card is open for a conversation the refiner classifies nothing for it, and for a judged
session with the flag on a `replace` or `unclear` verdict files a card instead of writing. A
stop-asking grant or revoke writes its row directly through `insertSessionIntentChange`
(`stop_asking_granted`, `stop_asking_revoked`, equal versions, clicked), from the card's answer
or `setIntentStopAsking` in `src/server/intent/stop-asking.ts`. With the flag on, the accept
route answers 409 while an intent card is open for the conversation.

After an operator's edit or revert the session is sent an intent notice through
`sendIntentNotice` (`src/server/intent/notice.ts`), the only sender of a turn with origin
`intent`. The turn is queued through the composer outbox, so the Goal pipeline never captures
it as an instruction, and the row records the notice as `sent` or `skipped`. Log rows that name
a task are deleted with the task; a task-less row goes with its conversation's Goal row.

`openingPrompt` is write-once.

`POST /api/sessions/:id/goal/accept` (`Registry.acceptGoalObjective`) is a person's exit from a
paused Goal, and it CONFIRMS the objective rather than rewriting it. It resolves every pending
revision as steering through `upsertSessionGoalWithSteeringNotes`, one row per revision with the
rationale prefix `Accepted by you:`, and sets `relationship: "steer"` and
`resolvedPromptRevision = promptRevision`. Its patch must never name `objective`, `text`,
`source`, `objectiveVersion` or `openingPrompt`, so the frozen run contract and
`resolvedSessionIntent` see the same objective and version as before it ran. Its answers are a
contract a later caller relies on: 404 without a Goal, 409 without an objective or while an
unapplied instruction changes handoff authority, 200 with the
full `SessionGoal`, idempotent on a Goal that is already settled. A "replace the objective"
action, if one is ever wanted, is a separate route with its own review, not a body on this one.

`context_policy` (`SessionGoal.contextPolicy`) records which goal-context policy judged the
stored relationship. Only the refiner writes it, through `Registry.resolveGoal`, stamped with
`GOAL_CONTEXT_POLICY` from `src/server/goal/prompt.ts`. `captureAcceptedPrompt` clears it with
the verdict it described, and it is not part of `SetGoalSchema`. The refiner offers an already
resolved revision again only through `clippedVerdictDue`: the latest revision, judged
`unclear`, nothing pending, and either a policy below the current one with an answered reply
that the per-message cap clipped, or `context_pending` (`SessionGoal.contextPending`). In both
cases the reply must now fit `REPLY_CAP` whole. The refiner sets `context_pending` only on a
final `unclear` judged while the reply was missing for a reason that can clear: no readable
window, `outside the window`, or `unverifiable`. Any later verdict or captured instruction
clears it. The offer opens no revision and writes nothing until its verdict, which passes the
same compare-and-set as a queued revision. A future `GOAL_CONTEXT_POLICY`
bump must say in `clippedVerdictDue` what the new policy newly shows. A bump alone must never
re-ask settled verdicts.

`recent_prompts` (`SessionGoal.recentPrompts`) is provenance for telling an instruction's own
transcript turn from an identical one: revision, `promptDigest` and capture time for each
instruction accepted in the last ten minutes, at most 32, never its text, stored with `since`
(`recentPromptsSince`): the record is complete only for captures after it. Only
`captureAcceptedPrompt` appends to it, through `withRecentPrompt`, which moves `since` past
every entry it drops by age or count; a row from before the record is seeded with its latest
instruction only, and is complete only after that instruction's capture instant. No verdict or
acceptance rewrites it. `promptProvenance` reads it beside the
pending queue for both the ordinary classification and the parked recheck. A Goal with
revisions but no record is complete only when `openingPrompt` (revision 1), `prompt` (the
latest) and the queue account for every revision; otherwise it is complete after nothing. When
the record cannot cover an instruction's capture band, `answeredReply` attributes a turn only
when `bandInView` holds: every turn recorded in the band is in the window (a whole transcript,
or wholly inside the head or the tail) and the transcript reaches past it. Neither path can
then quote a reply that belongs to another revision with the same words, whether that revision's
turn is unwritten or elided.

Steering rows always carry `relationship: "steer"` at or below the Goal's resolved revision. The
refiner writes one through `upsertSessionGoalWithSteering` and the accept route writes several
through the list writer; neither replaces the other.

## Prompted completion: one generation, one reason, one write

A completed prompted work-cycle generation is consumed by exactly one compare-and-set, and that
same statement records WHY it stopped. There are two such boundaries and both must keep the pair
atomic: `consumePromptedGeneration` on the ordinary route, and the Workflow completion claim
transaction, which writes `workflow_claimed` beside the run it created. Never write the reason
afterwards - the failure that loses it is exactly the failure that makes it matter - and never
synthesize one for a caller that supplied none. `held` means a model judged the work unfinished;
`verification_failed` means verification infrastructure gave up and nobody judged it, so the two
must not be collapsed.

An action and its reason are ONE consumption, checked in both directions on the wire. `ask`
with the `asked` outcome, a direct-handoff latch with the `direct_handoff` outcome - either
without the other is refused. The reverse direction is the one that matters most: an outcome
with no matching action persists a decision describing an event that never happened, and
that is precisely what a later reader would act on. `workflow_claimed` and
`direct_handoff_undelivered` are refused on this route outright, because each is written
somewhere else - the Workflow claim transaction, and the undelivered-handoff correction.

One amendment exists, and it NARROWS: a `direct_handoff` whose instruction failed to reach the
agent becomes `direct_handoff_undelivered` for that same generation. It is a correction, not a
third writer - it cannot create a decision, spend a generation, or produce any other outcome, and
it is refused unless the row's consumed generation and the stored decision's generation are both
the one named. It exists because mark-before-inject cannot be rolled back: the handoff is durable
before anything types, so the only honest response to a failed injection is to say so. Do not add
a second amendment without the same three properties.

The decision is CURRENT PROJECTION on `foreman_queues`. History belongs to `foreman_episodes`. Do
not add a second decision ledger, and do not carry a decision across logical keys.

## Pre-PR ship recovery: claim before inject

A ship recovery instruction is claimed durably before it reaches a pane. Its attempt budget is
keyed by task id, logical key, intent episode, and reason. Its per-delivery idempotency marker still
includes the exact completed work-cycle generation and attempt. The daemon must rebuild all live
eligibility at the claim boundary; a worker-provided boolean is never write authority.
Only a positively confirmed non-delivery releases that same identity. A success and an unknown
outcome remain spent, because retrying uncertainty is a duplicate-send bug.

The recovery reason and delivery-state vocabularies are append-only persisted identifiers. Three
attempts are the fixed send budget. Attempt four is a terminal escalation projection and can never
be resolved as delivered. A new task binding, logical key, intent episode, recovery reason, or
observed task-owned pull request makes an older budget inert rather than rewriting history. A new
generation in the same episode advances that budget but receives a new delivery marker. Legacy
recovery state without an episode key retains the old generation and decision identity checks.

PR absence means absence across every repository attached to the task. Read the existing task and
work-episode PR projections; do not infer it from only the session's primary `prState`, and do not
add another GitHub poller. PR follow-through owns panes first, recovery second, and ordinary queue or
prompt processing last. Union their touched session ids so one pass never delivers two instructions
into one pane.

## Ledger tables

A settings panel whose subject keeps an append-only record - GitHub Inspector, Shipping, Foreman today - draws that record with `ConsoleTable` from `src/web/components/settings-console.tsx`, and never assembles a table of its own out of the `sc-` leaves. The component owns the heading, the column-name row, the bounded scroller, the pager and the caption; a panel supplies its filtered rows, its columns, its `renderRow` and its copy.

Three properties come with it, and all three are the component's rather than the panel's:

- **A height budget on the table, not on the rows.** `.sc-table` is capped at `62vh` and `.sc-scroll` takes what is left. Bounding the rows alone leaves the pager below the table's budget and, on a short window, below the fold - which `overscroll-behavior: contain` then makes unreachable by continuing to scroll.
- **One page of rows, at `CONSOLE_PAGE_SIZE`.** Slice through `consolePage`, which clamps: every one of these ledgers is polled and filtered, so the row count moves underneath an operator sitting on the last page. The pager is absent, not disabled, when everything fits on one page.
- **The count strip is the filter, and the pager restarts with it.** Tiles fold over one bucket function so a tally and the rows it selects cannot disagree, and changing the filter is a new list, so it opens at its first page.
- **Paging keeps the keyboard's place.** Reaching the first or last page disables the button that was just pressed, and a browser blurs a control that becomes disabled; the focus is handed to the button that can still act. Two pages is the ordinary case here, so this fires on most page changes rather than at an edge.

This is a rule because the drift it prevents is invisible in a one-file diff. The three panels shared a vocabulary of leaves and each assembled its own table, so they diverged on the one thing a class name says nothing about - how much of a list they will put on screen. Foreman grew a budget at its 100-row cap; GitHub Inspector and Shipping reached 50 and grew nothing, running the settings page on for screens of table beside a control column a quarter of their height, with the filter strip scrolled out of reach.

Ledger reads stay capped server-side (`loadInspectorInspections(50)`, `recentEpisodes(100)`); the pager pages what the panel was served and its total says so. A new bucket needs a strip tile and an `EMPTY_FILTER` sentence, both `Record`-typed so the compiler asks.

Tests: `test/settings-console.test.ts` for the fold and the rendered page, `e2e/specs/settings-ledger-pagination.spec.ts` for the bounds and the paging, `e2e/specs/foreman-decision-ledger.spec.ts` for the ledger it was taken from.

Feeds and logs that are not settings ledgers - the Ship log's day feed, `WorkflowRuns`' cursor-paginated list - keep their own shapes. This contract is about the settings console, not about every list in the app.

## Harness changes

Add an agent ID only to `AGENT_TYPES`. The resulting type errors identify the exhaustive records that need real values:

- `AGENT_IDENTITY`
- `HARNESS_CAPABILITIES`
- `HARNESSES`
- model and cost support
- runtime support and optional SDK driver
- resume support

`null` is a measured unsupported capability, not a placeholder. Verify it against a real installation or fixture.

Driver transports stay in one adapter module and one dependency seam. Codex app-server bindings are generated by `scripts/codex-app-server-bindings.mjs`; do not hand-type protocol methods elsewhere.

Codex sandbox posture and approval policy are different settings. Sandbox is fixed for a thread; turn approval, reviewer, model, and effort are per-turn overrides.

Hook event vocabularies have one owner per harness. Launch-scoped Codex hooks and machine-wide Claude hooks are intentionally different.

## Layout and compose parity

The two layouts are `console` and `board`. `App.tsx` owns session state; layouts arrange it.

The optional `boardSidebarAllSessions` UI preference reuses `ConsoleView` for the Board's
open detail, with a back control. Board still owns selection and dismissal; its overview and
backlog remain unchanged. While that rail is open, vertical keyboard navigation uses the
Console ordering across state groups. The setting is offered only with Board selected.

A session appears in three components:

- `layouts/ConsoleDetail.tsx`
- `layouts/SessionTile.tsx`
- `layouts/RailRow.tsx`

Add layout-visible props through `SessionViewProps`. Shared leaves belong in `session-bits.tsx`. A new session signal must cover detail chips, tile flags, and rail marks.

Fleet membership for residents has one owner. `residentPlacement` (`src/web/lib/resident-placement.ts`)
decides which residents are excluded from the fleet and which are visitor cards, from the
`residentPlacement` UI preference, the drawer's open or pinned state and the open detail. App
applies it in the `fleet` memo before `orderSessions`, so the Board columns, both rails, the arrow
keys and the ⌘-numbers inherit it; no view branches on placement. An open resident is read
through App's `detailSession` lookup (passed as `SessionViewProps.detailSession`) and is never
added to a fleet list. The dock and the Residents drawer share one launch state,
`src/web/residents/useResidentLaunches.ts`.

Blocked placement has one owner too. `orderSessions` (`src/shared/inbox/columns.ts`) takes idle
and unconfirmed sessions with `hasBlocker` out of their tone groups into `FleetOrder.blocked`,
before the pinned, held, repository and run partitions, and lays the result out as
`FleetOrder.columns` for the `blockedPlacement` UI preference. App's `boardColumns`, the
⌘-numbers, `BoardView` and `ConsoleView` (through `fleetRailSections`) all read those columns, and
all three call sites pass the same stored placement. A new placement is an entry in
`BLOCKED_PLACEMENTS` and a case in `fleetColumns`; it never adds a second ordering. A column id
that is not a tone (`"blocked"`) is a `FleetColumnId`, never a `Tone`.

Compose surfaces:

| Surface | Draft kind | Images |
|---|---|---|
| Transcript reply | `reply` | yes |
| Work queue add | `queue` | yes |
| Dispatch task | dispatch-owned | yes |
| Action bar send | `send` | no |

Drafts live in `lib/drafts.ts` and survive unmounts. Successful submission clears only the submitted draft. A successful reset calls `dropMessageDrafts` to clear `send` and `reply` while preserving the `queue` draft; uncontrolled message boxes participate in the reset nonce chain. Durable `session_remove` calls `dropSessionDrafts` to clear every draft kind. Image-enabled composers wire all `ImageDrop.tsx` pieces and block Enter while uploads are pending.

Human conversation composer submissions enter the durable pending-turn outbox. Only its newest `queued` row is recallable. A `sending` row has crossed the delivery boundary and cannot be recalled; an `uncertain` row requires an explicit retry or resolution.

Route every server-side reset through `resetSession` in `src/server/reset.ts`; it owns pending-turn, work-queue, workflow, work-episode, and cache cleanup. It raises the registry reset marker before asking `PendingTurnManager` to settle a claimed SDK or terminal delivery. A turn refused before runtime acceptance is safe to discard. A turn that may have crossed that boundary is retained as `uncertain` through successful reset cleanup for explicit operator resolution. The UI reset callback separately clears message drafts, transcript history, file buffers, and reply attachments. Keep durable removal cleanup on `session_remove`, not `state === "exited"`.

Trust and Feature flags share the `settings-pane-*`, `settings-search`, and `settings-grant`
CSS leaves. Keep Trust-specific states and layout in Trust; do not fork the shared rules.

## Overlays and shortcuts

Register overlays in `OVERLAY_IDS` and render through `OverlayHost`. Use `overlays.anyOpen` and `overlays.onlyOpen`; do not maintain a second list. The overlay owns Escape.

A backdrop click dismisses an overlay only when both the press and the release land on the backdrop. `<Overlay>` applies this to every overlay, so a text selection that starts inside a panel and ends outside it never closes the panel. Do not add a per-modal opt-out or hand-roll a backdrop `onClick`.

Backdrop clicks stop at the overlay, including when it is nested in a clickable tile. Modal overlays (`ariaModal`) move focus inside, contain Tab and Shift+Tab while topmost, and restore their connected opener on dismissal. Existing autofocus inside the panel is preserved. Use the shared behavior instead of adding a separate focus trap to a dialog.

Keyboard shortcuts are registered through `ActionId` and `ACTIONS`, dispatched in `App.tsx`, surfaced in the command bar, documented in README, and tested.

A fourth layout also requires render selection, expansion state, Escape handling, expand shortcuts, command bar behavior, `layoutNav.ts`, and `LayoutPanel`.

## Copying to the clipboard

There is one way in, and it is `src/web/lib/clipboard.ts`. Never call `navigator.clipboard` from a component.

- `copyText(text)` is the write. It prefers the async Clipboard API and falls back to a selected read-only `<textarea>` plus `execCommand("copy")`, which is the only route that works in the Electron renderer when the async API is permission-blocked after a direct click. It throws rather than returning falsy. `test/clipboard.test.ts` pins its exact call ordering, so add layers on top of it rather than editing its body.
- `useCopyFeedback()` is the control. It owns the write and the confirmation together, so a `Copied` label cannot flip on a copy that did not happen. It holds its timer in a ref, clears a prior timer before arming a new one, clears on unmount, and lets the last call win.
- `resetOn` is what gives a failure its lifetime, because a refusal arms no hold to expire. Pass it whenever the surface can change subject without remounting, and key it to **what the control is about** rather than to the nearest identifier: `FileWorkspace` keys on the conflict, not the file, because resolving one conflict and hitting another on the same path leaves the path unchanged and would put the old refusal back on screen before the reader had touched anything.
- `copy()` never rejects, and resolves with **the state the control is in once the attempt settles** - this attempt's outcome while it is still the current one, and whatever overtook it when it is not. A surface with one shared error line routes that sentence into it with a plain `if (error !== null)`; a control with its own line renders `error` from the hook instead. Never route an attempt's *own* outcome into a shared surface: copy buttons do not disable while in flight, so two clicks can settle out of order and the loser will contradict the winner.
- `COPY_FEEDBACK_HOLD_MS` is 1600 and `COPY_FEEDBACK_LABEL` is `"Copied"`, app-wide. No decorated variant.

A copy control that reports nothing is incomplete. Confirm the success and say something on failure - either the hook's `error` beside the button, or the surface's own error line.

**A control routing into a shared error line clears it before every attempt**, the way `mutate` and the resubmit handler in `WorkflowRuns.tsx` already do. Writing only on failure leaves a refusal standing underneath the next successful copy's `Copied` - a confirmation and a contradiction for one button. This was got wrong at three of the five migrated sites, so check it rather than assume it.

## Registries

Extend existing registries instead of adding parallel lists:

- Settings: `SETTINGS_CATEGORIES`, `renderCategory`, panel component, and search anchors.
  Categories are unconditional destinations. The rail, arrow-key walk, valid routes, ⌘K
  palette, and render tests all read the same registry without subsystem availability
  filters. A destination for somebody else's software explains missing installation inside
  its panel; engine presence may remain in `SettingsStatus` for wire compatibility, but it
  does not add or remove navigation. A local visibility check is how a panel becomes
  reachable from search but absent from the rail, or how a valid deep link unexpectedly
  falls back to Display. Visibility may be gated by a build-time switch or a registered feature flag, never by a
  runtime probe for installed software. A feature flag must feed one shared availability gate
  for all readers, updated live rather than frozen at module load. That gate is
  `settingsCategoryAvailable(id, flags)` in `src/web/lib/settings-registry.ts`: it withholds
  Conductor while `CONDUCTOR_INTEGRATION_ENABLED` in `src/shared/conductor-integration.ts` is off,
  and a category that declares `flag` (Task shaping's `task-shaping`) while that flag resolves off
  against the event stream's config. The rail, walk, palette, settings search and `SettingsPage`
  read it through `visibleSettingsCategories(flags)` or `settingsControls(flags)`, so none of them
  can disagree and none is frozen at module load. The router reads only `settingsCategoryInBuild`:
  it parses a hash before the first snapshot says which flags are on, and a flag check there would
  canonicalize every reload of a flag-gated link to Display. Setup applies the same switch to
  its catalog through `availableSetupDependencyIds` and `visibleSetupFamilyIds`; the hidden ids
  stay in the append-only tuples
- ⌘K palette: `PALETTE_PROVIDERS` and `PALETTE_KIND_INFO` in `src/web/lib/palette-index.ts`. A new
  searchable kind is a provider over an existing client SSE store, never a second index, a
  server-side search endpoint, or a fetch. Its rows may target only routes the router already
  publishes and affordances that already exist in one step elsewhere
- Harnesses: `HARNESS_CAPABILITIES` and `HARNESSES`
- LLM runners: `LLM_RUNNER_IDS` and `LLM_RUNNERS`
- Terminal backends: ID tuples and `MULTIPLEXERS` or `EMULATORS`
- Open targets: `OPEN_TARGET_INFO` and `OPEN_TARGETS`
- Task sources: `TASK_SOURCE_KIND_INFO` and `TASK_SOURCES`
- Pipeline providers: `PIPELINE_PROVIDER_INFO` / `PIPELINE_STEPS` (`src/shared/pipeline.ts`)
  and `PIPELINE_PROVIDERS` (`src/server/pipelines/index.ts`)
- Resident profiles: `RESIDENT_PROFILE_SECTIONS`, `RESIDENT_EDITOR_SECTIONS` and
  `RESIDENT_LAUNCH_CONTRIBUTORS`; see [Resident profiles](#resident-profiles)
- Task kinds: `TASK_KINDS` (`src/shared/types.ts`) for the ids and their picker order, `TASK_KIND_INFO` and `TASK_KIND_BEHAVIOR` (`src/shared/task.ts`) for how they are named, where they are available, who owns the launch, and whether backlog autopilot may act. Append, never reorder - `ship` at index 0 is what `DEFAULT_TASK_KIND` derives from, and it is the kind every automated writer takes and the one an unreadable persisted value degrades to. `pipeline` is append-only and fail-closed: it is offered only in an enabled pipeline repository, launches through the provider-owned terminal path, and is never backlog-autopilot work. Anything that enumerates the SET - a `z.enum`, a check over a persisted value, an `<option>` list - reads the tuple. Comparing against one kind (`kind === "scout"`) is ordinary code and needs nothing; a rule that is really about a PROPERTY of the kind is not, and states it as a predicate or behavior record over the vocabulary instead (`hasReviewableDiff`, `allowsBacklogAutopilot`). Nothing is grandfathered any more: `TaskSourcesPanel.tsx` and `ScheduleEditor.tsx` hand-wrote their `<option>`s until adding a third kind showed what that costs - they compiled cleanly and silently kept offering two - and both now render from the registry. `test/task-kinds.test.ts` compares the offender set exactly against an empty `KNOWN_HAND_WRITTEN`, and its detector flags any TWO ids declared together, so a stale subset fails as loudly as a complete copy
- Ensemble strategies: shared strategy info and server compiler registry
- Shared model choice: `resolveModelChoice`
- Shared predicates: keep one implementation in `src/shared`

Exhaustive `Record<Id, Value>` registries are intentional compiler enforcement.

"That word is a file path" is two questions, both answered in `src/web/lib/workspaceLinks.ts`, and which one you get depends on whether you hold a list of real files:

- `matchCheckoutPaths(text, paths)` - the transcript's. Membership decides, so every listed file is reachable with no excluded extension, shape, or length; longest match wins; candidates go through the same `normalizeRelative` a written href does, and absolute candidates are refused because normalization would otherwise read `/a` as the listed `a`.
- `detectPathTokens(text)` - the fallback for a caller that cannot ask, which is the ensemble scorecard rendering a rationale before any file union is fetched. It guesses from shape and therefore misses every extensionless name, dotfile, and spaced path.

Do not reach for the shape matcher while holding a listing, and do not add a third: they already share the word-boundary and `:line[:column]` rules, and the copies that preceded them had drifted.

## Resident profiles

Residents are extended through three registries, each owned by Phase 1 of
[the residents plan](../plans/persistent-agent-profiles/phased-plan.md). A later phase appends to
them and never edits another phase's entry:

- `RESIDENT_PROFILE_SECTIONS` (`src/shared/residents.ts`) - the named section schemas a profile
  revision is made of. A new section is optional with defaults (`.default({})` when its fields all
  default), so a revision saved before it parses unchanged. Section keys are persisted JSON keys.
  An older build never drops what a newer one wrote: request bodies stay strictly validated, the
  store carries every stored section or field the request does not know forward on edit
  (`preserveUnknownResidentSettings`), and settings snapshots carry and restore each revision as
  stored. The store clears a fallback that uses the primary harness when reading a revision
  written by the earlier buggy save or when merging an omitted fallback.
- `RESIDENT_EDITOR_SECTIONS` (`src/web/residents/editor-sections.tsx`) - how each section is
  edited on `#/residents`, keyed by the same section id. The editor and create API use the
  section registry and share the MCP creation default. A new profile defaults to all native
  sources only when its harness supports that mode. Stored revisions that predate source modes
  use the pinned set.
- `RESIDENT_LAUNCH_CONTRIBUTORS` (`src/server/residents/launch.ts`) - what each section adds to an
  SDK launch. Contributors read only the run: its pinned revision, persona snapshot and run
  instructions. Widen `ResidentLaunchContribution` with an optional field; never branch on a
  harness id.

These rules hold across phases:

1. **One launch path.** `ResidentManager.launch` behind `POST /api/residents/profiles/:id/launch`,
   and `launchResident()` (`src/web/residents/launch.ts`) for every browser affordance. Only the
   resident capability (`RESIDENT_LAUNCH_TASK_CREATE`) can create a `resident` task, and only with
   the id its run reserved; `DispatchSchema`, MCP, schedules and task sources refuse the kind
   (`taskKindCreator`).
2. **A live run reads only its pinned revision**, through `ResidentStore.revision` on the daemon
   and the run's `settings` in the browser. The current revision is for new launches.
3. **The run is the durable identity.** `resident_runs` is written before its task, with the task
   id reserved and the normalized launch input stored, so a replay - including two concurrent
   requests with one `requestId` - is answered from the row alone. `launched` requires an
   `sdk_sessions` row carrying the task id; the task existing is never evidence. Later phases add
   columns with `addColumn` and an upgrade test.
4. **Persona and instructions are standing instructions**, appended after repository standing
   instructions and the preview's shared resident-only section by the composer at the
   dispatcher's one resident call site, recorded in
   `session_standing_instructions` and replayed on resume.
5. **Session control comes only from desktop Launch or Restart on new profile clicks.**
   `launchResident()` arms it, the launch route's `ResidentManager.launch` consumes it, and the Registry's existing grant is
   applied and recorded in the four `control_*` columns of `resident_runs`. No later phase may
   create a resident grant through any other path. Restart on new profile is a new launch:
   its desktop click arms the same capability for the replacement request and displayed new
   revision, and its route uses the same caller check and manager consumption. It never copies
   the old run's grant. The rule is stated in
   [security](../security.md#resident-launch-grants).

6. **A run's MCP servers come only from its snapshot.** The launch resolves the effective set once
   (`resolveResidentMcpSet` in `src/server/residents/mcp-launch.ts`), keyed by (source, name),
   before any secret is bound, and writes it to `resident_run_mcp_servers` and
   `resident_run_mcp_secrets`; `resident_runs.mcp_snapshot_at` marks it, so a run from before
   snapshots keeps native MCP behaviour. The `mcp` contributor renders it into
   `SdkLaunchOptions.residentMcp` beside Mission's unchanged `mcp` descriptor, at launch and on
   every resume (`SdkSupervisor.registerResidentMcp`). A driver calls `forStart()` once per
   process start, including its own relaunches, because launcher credentials are single-use. No
   entry carries a secret value; a global server, or a custom server with a secret, is always a
   launcher entry. A driver honours it only through the mechanism `HARNESS_CAPABILITIES[agent].mcpSelection`
   records, and a harness whose value is `null` cannot save or launch an MCP selection.
   The one exception is a profile whose `mcp.nativeSources` is `all`, which is offered, saved and
   launched only where `mcpSelection.allNativeSources` is set. Its snapshot holds only the
   selected custom servers, `ResidentMcpLaunch.nativeSources` carries the choice from the run's
   pinned revision, and the driver renders the snapshot beside everything the harness loads
   natively; the post-start check then covers only Mission's server and that snapshot. Never let
   `all` widen a pinned profile, and never give a harness `allNativeSources` without saying in
   [security](../security.md#resident-mcp-secrets) what it gives up.
   Secret values are never returned by a route, published, logged, backed up or placed in an
   argument; `WRITE_ONLY_SECRET_TABLES` (`src/server/database-backups/publication.ts`) names the tables
   a recovery point is scrubbed of, and a new secret table joins that list. See
   [security](../security.md#resident-mcp-secrets).
7. **Built-in residents are rows the operator cannot write.** A built-in is a `residents/<slug>.md`
   document compiled in by `npm run residents`, plus its other settings in `BUILTIN_RESIDENTS`
   (`src/server/residents/builtin-residents.ts`). Its id is `builtin:<slug>`, durable and
   append-only. `reconcileBuiltinResidentProfiles` runs at daemon start before the Registry loads,
   inserts a missing built-in, and gives a changed one a NEW revision, so rule 2 holds across
   upgrades. Unlike built-in Personas, a built-in resident is stored, because a run joins
   `resident_profile_revisions` for its pinned revision. The store refuses every edit and archive of
   a `builtin:` id. It reserves a built-in's name for create and rename. It leaves built-ins out of
   the live-profile bound, settings snapshots and restores. A built-in's `normalized_name` is a
   sentinel, so an operator profile that already held the name keeps it, and both are listed.
   Every surface that offers profiles as choices names a built-in through
   `residentProfileChoiceName`, so the two stay distinguishable. Nothing hides a built-in.

8. **Only an operator's answer edits a profile or Persona from a resident's conversation.**
   `propose_resident_instruction_changes` asks a `request_input` question, built by
   `requestInputReview` exactly as the `request_input` tool builds one, and stores the proposal
   beside that review; it writes nothing. `ResidentInstructionChanges.resolution` is the one path that applies one, and
   only for a `human` answer, through `updateResidentProfile` and the Persona store's
   compare-and-set against the revisions the proposal was made against, in the review's own
   transaction. Foreman and `session:` actors are refused before the answer settles. Never add an
   agent-facing route or tool that writes `resident_profile_revisions` or a Persona's guidance
   directly; a live run still reads only its pinned revision (rule 2).
9. **An unexpected exit recovers only through `ResidentRecovery`** (`src/server/residents/recovery.ts`).
   It is the one recover-or-complete path for a lost resident; never add a special case beside it.
   It reopens or relaunches only a session `SdkSupervisor.endedUnexpectedly` names, which reads the
   durable `sdk_sessions.ended_unexpectedly_at`, or one whose restore was deferred
   (`resumeDeferred`). The mark covers a driver that ended with no stop, hibernation, handoff or
   shutdown in progress, a live managed row that a dead daemon left behind for `prepareRestore`,
   and a restore that was refused. Adoption clears the mark. The migration that added the column
   backfilled it once, for resident episodes an older build left recoverable with their task
   still running. A deliberate end is never in that set, so
   recovery can never undo one: it completes a lost resident without the mark, and never brings it
   back. It reopens in place only after
   `TaskManager.managedRuntimeDepartureBlocker` clears and `claimEpisodeInPlaceReopen` wins the
   episode. Otherwise it relaunches through `ResidentManager.launch` with
   `residentRecoveryRequestId(oldRunId)`, so it relaunches at most once, and then completes the
   old episode. The departure wait is a deadline per run with one retry timer, never a count of
   scans, because a scan runs on every `session_remove`. A run reopened `DEFAULT_REOPEN_LIMIT`
   times inside the window, or whose relaunch is refused, is completed with the reason on its
   task's outcome. Nothing is completed while the daemon drains or a reopen or relaunch is pending,
   and a completion that fails is retried.
   A reopen that `ResumeDeferred` holds up leaves the session owed its conversation, and recovery
   retries it instead of relaunching until `MAX_RESUME_DEFERRALS` daemons have deferred it. `episodeHistory` leaves out residents with no checkout
   and marks the rest `resident`, which removes Resume and Complete from their cards. Copilot's own
   supervisor (`src/server/copilot/supervisor.ts`) keeps every other end of a system resident. A
   relaunch never consumes a Launch click (rule 5). `prepareRestore` keeps the
   guarded behaviour for every managed episode, so never add a resident branch there.

Repo-less residents use the existing workspace section and resident creation capability.
`tasks.workspace_kind = resident-workspace` is interpreted only by `taskHasRepository`; null
keeps historical repository behavior. `resident_runs.workspace_dir` records the cleanup
obligation before directory creation and is cleared only after successful removal of the workspace
and its empty run directory. Removal is asynchronous, serialized per run, and drained during
daemon shutdown. Creation and cleanup use the native descriptor-relative filesystem operations:
each component is opened without following symlinks, and recursive removal runs on a worker
against held directory descriptors so an ancestor swap cannot redirect deletion.
Removal restores owner access on an already-open directory after a permission-denied unlink
and retries once. A directory that cannot be opened stays owed until its access is restored;
cleanup never changes permissions through a pathname.
Workspace ownership records the reserved run path, not a persistent device/inode identity.
Files opens the ordinary directory currently at that path for each request and holds its
descriptor throughout traversal. Replacing the root after it opens cannot redirect that listing;
an ordinary directory moved into the reserved path before the request becomes its current
contents. This does not grant the resident permission to move or read directories elsewhere.
Cleanup also owns paths, not lifetime inode identities: traversal keeps its opened directory,
but the final directory unlink acts on the current entry in its held parent. An empty ordinary
replacement can be removed; a populated replacement makes that attempt fail and keeps cleanup
owed. Cleanup does not search for a directory another process moved out of the owned tree.
These operations prevent traversal through symlinks; they do not isolate Mission's state from
another process running as the same OS user.
Repository consumers use the shared predicate or `taskRepoRefs`, never infer
a repository from cwd.

The `residentProfiles` SSE collection is bounded by `RESIDENT_LIMITS.liveProfiles` (200), and
creation past it is refused rather than truncated. Its frames are not `LINE_INPUT_EVENTS`: a
profile is authoring state, and a launched resident reaches the Line as its task and session.

The `residentRuns` collection carries each live run (`ResidentRunSummary`: not ended, not failed)
with its pinned revision's settings, and nothing is added to `Session`: the browser joins a
session to its run through the task id (`residentMarksBySession`). Its `settings` is the pinned
revision projected to `RESIDENT_RUN_SUMMARY_SECTIONS` (`identity`, `board`, `authority`, `loop` and `schedule`), not the whole
revision: the profile instructions, Persona id, execution and workspace choices stay on the
daemon, which reads the full pinned revision through `ResidentStore.revision`. A later phase that
shows its own pinned section in the browser appends that section id to the list, in one line,
and the summary carries it from then on. `ResidentManager` and `ResidentLoop` publish
after their run writes, reading the row back (`publishRun`), so the collection is bounded by the
residents running. `resident_run_upsert` and `resident_run_remove` are not `LINE_INPUT_EVENTS`
either. The board's marker and pin read only that join:

- Marker colors are `RESIDENT_MARKER_COLORS` ids, persisted in `board.colorId` and drawn through
  the `--resident-<id>` tokens in `styles.css`. Append-only; an unknown id draws as the first color.
- The pin is an argument to `orderSessions` (`pinnedResidentSessions`), the outermost partition
  inside a tone group, ahead of free and held. App, `BoardView` and `ConsoleView` all pass it, so
  the three orderings and the arrow keys agree.

## Electron and build surfaces

An Electron capability spans:

1. `ipcMain.handle` in `src/main/index.ts`
2. `contextBridge` in `src/preload/index.ts`
3. `src/web/mission-desktop.d.ts`
4. A browser-safe call site guarded by `window.missionDesktop?`

Push channels also need `webContents.send` plus preload subscribe and unsubscribe functions.

A new build entry point requires:

- A `package.json` script and the main build chain
- The `@shared` esbuild alias
- `electron-builder.yml` file allowlist
- Any relevant hard-coded `dist/` resolver paths

The `@shared` alias must agree across TypeScript, Vite, and esbuild. Never enable `asar`. Agents execute satellite and MCP bundles with external Node, and `skills/` remains outside `dist`.

## Styles and documentation

`src/web/styles.css` is a single tokenized, sectioned stylesheet. Add rules to the matching section. When removing or renaming a class, search for its CSS in the same change.

Chrome colours are supplied through tokens. Each token is declared on the leading `:root` block with its default value, and every rule below that block paints through `var(--...)` or a `color-mix()` of tokens. Tokens are named for roles, so distinct roles may share a default value (`--on-accent`, `--fg-strong` and `--highlight-ink` are all `#fff` today) and a skin can still separate them. That is what lets a skin repaint the app by overriding tokens. Apart from the exceptions below, a hex, `rgb()`, `hsl()`, named colour or system colour (`Canvas`, `CanvasText`) anywhere after `:root` fails `test/style-literals.test.ts`. That includes any letter case (`RGB(...)`), a CSS escape (`\72 ed`), and a colour inside a data URI's SVG, whether the URI sits in `url()` or bare in `image-set()`, is percent-encoded or base64, spells the colour with an XML character reference (`&#x72;ed`), or nests another data URI. A raster data URI is reported too, since its colours are baked into pixels no token reaches. Reuse a token when its role matches, otherwise add a role token named for what it does (`--on-accent`, `--danger-soft`), never for its hue, even if its default equals an existing token's. A translucent shade of an existing role is a `color-mix()` of that role's token with `transparent`, not a new token. A token carries a translucent value of its own only when the translucency is the role itself and there is no opaque role to derive it from. `--canvas-minimap-mask` is that case: it is React Flow's 60% veil over the part of the workflow canvas outside the viewport. The older `--shadow` token is another. The guard's exceptions are narrow and listed in the test's `ALLOWED` array, each with its reason. Two kinds exist today, and neither is chrome. The first is the white canvas behind operator-authored HTML (`.managed-plan-reader iframe`, `.html-preview` and `.artifact-preview`), which is written against a browser's white default and must not follow a skin. The second is `#000` in a `mask-image` gradient (`.conversation-header-preview .detail-tabs` and `.rm-occurrence-list`), where a mask reads only alpha and its colour never reaches the screen. An entry matches one selector, property and literal, and the test fails when an entry stops matching, so the list cannot outlive what it excuses. Separately, a colour word is not a colour in a property that holds only names (an animation, font, grid area, counter or transition, for example) or inside quoted text that is not a data URI. Do not add skin colours to the allowlist. React Flow's canvas colours are routed through `--canvas-*` tokens on `.workflow-canvas`, and its minimap colours its nodes by class rather than through `nodeColor`, whose inline `fill` no stylesheet can repaint.

Harness colors come from `AGENT_IDENTITY` through `--agent-accent`; never name an agent in CSS.

### Adding a skin

A skin is CSS only, and it is added in four places:

1. **Register it** by appending an entry to `SKINS` in `src/shared/skins.ts`: a kebab-case
   `id`, `label`, one-line `description`, `colorScheme` (`dark` or `light`) and the six
   `swatches` the picker's thumbnail draws. Ids are persisted in `app_config.ui.skin` and are
   append-only: never rename, reorder or remove one. A stored id a build does not know reads
   as Default, while a write of one is refused.
2. **Write one file**, `src/web/skins/<id>.css`, containing `:root[data-skin="<id>"] { ... }`
   and nothing that is not scoped under that selector. Restate `color-scheme` for a light
   skin and at least `--bg`, `--bg-2`, `--panel`, `--panel-2`, `--border`, `--border-soft`,
   `--fg`, `--muted`, `--dim`, `--working`, `--idle`, `--attention`, `--danger`, `--exited`,
   `--purple`, `--radius` and `--shadow`, plus every role token whose Default value would
   paint wrong on your background (inks, text on solid fills, the failure family, the
   canvas, the `--select-chevron` data URI). Add an `@import` for it to
   `src/web/skins/index.css` in registry order. Default has no file: it is `:root`.
   The shared chrome roles that buttons, fields, menus and dialogs paint with
   (`--primary-fill`, `--primary-ink`, `--control-surface`, `--surface-hover`,
   `--dialog-surface`, `--dialog-border`, `--elevation-floating`, `--focus-ring` and their
   siblings in `:root`) default to mixes of the palette above, so a skin restates one only to
   look different from that default. The Orca skins restate them all.
3. **Pass `test/skins.test.ts`.** Against `--bg`, `--panel` and `--panel-2`, `--fg`, `--muted`,
   `--dim`, `--working`, `--idle`, `--attention`, `--danger` and `--held` must clear 4.5:1 and
   `--exited` 3:1, and the swatches must equal the file's values. Fix the skin, never the
   thresholds. `test/line-strip-electron.test.ts` measures the Line strip under every
   registered skin with no new case, so a skin may change colours, fonts and corners but
   never padding, borders, font size or line height. A skin changes a face through
   `--font-display` (headings, card titles, tile names) and `--font-label` (the Line's stage
   names), never by restating a font rule.
   Any rule beside the token block is decoration, and `test/skin-decoration.test.ts` holds
   it to paint: backgrounds, `box-shadow`, `text-shadow`, `text-transform`, `color` and
   `border-color`. Nothing that sizes a box, and no `filter`, `backdrop-filter`,
   `transition` or animation. A glow restates the shadow it replaces, rings included.
4. **Extend `e2e/specs/settings-skins.spec.ts`** to pick the new skin by its radio name and
   assert its background and persistence. A skin that changes a face or adds decoration also
   joins `DECORATED_SKINS` there, which holds the top bar, the Line and the Dispatch button to
   Default's measured geometry.

`src/web/lib/skin.ts` is the only code in the dashboard that writes `<html data-skin>` and the
document's `color-scheme`, and no component branches on the skin id. The daemon serves the
dashboard document with the stored skin already on `<html>`, plus a `<meta name="mission-skin">`
seed (`src/server/dashboard-document.ts`). The preference store takes that seed over its local
cache, so a profile with no cache paints the stored skin from its first frame, and `lib/skin.ts`
keeps the served attribute instead of replacing it. The desktop window's launch colour
lives in `window-background.json` in the state home (`src/server/window-background.ts`), and the
daemon is its only writer: `syncWindowBackground` records the stored skin's swatch on every skin
write, after a settings restore and at startup, so a skin chosen in a browser still decides the
next desktop launch. The shell's bridge handler only repaints the live window; it never persists,
because a page that loaded before a change elsewhere would write a stale colour. `createWindow`
and the shell's startup page both paint from the file.

In Electron, the top bar is a drag region. New floating interactive layers need the desktop `no-drag` rule.

Update README in the same change:

- New capability: feature section
- New environment variable: Configuration
- New command: Commands
- New shortcut: Keyboard table

Built-in personas are generated from `personas/*.md`, and built-in session actions from
`actions/*.md`. Edit the Markdown and run the generator (`npm run personas`,
`npm run session-actions`) instead of editing the `.generated.ts` module. Both share the
reader and renderer in `scripts/builtin-markdown.ts`, and both have a drift test that
imports the generator rather than re-implementing it.

`personas/` also holds the two operator briefs the daemon reads as files at runtime -
`FOREMAN.md` (the seed for Foreman's standing instructions) and `INSPECTOR.md` (this repo's
brief for the GitHub Inspector) - plus a `README.md`. The generator globs the whole directory, so
those three are excluded by name in `NON_PERSONA_DOCUMENTS`; anything else added there becomes
a built-in Persona. A persona filename is the durable `builtin:<slug>` id that published
workflow versions reference, so adding and removing documents is safe and renaming one is a
migration.

`actions/` is the same shape with one exclusion, `README.md`, named in
`NON_SESSION_ACTION_DOCUMENTS` - it states that the directory holds Mission Control session
actions and not GitHub Actions, which is prose worth keeping and therefore prose worth
excluding. Action filenames are durable ids on the same terms; `pull-request` additionally
keys the enforced contract table in `src/server/workflows/builtin-session-actions.ts`, which
is where a built-in's required skill and completion live rather than in its Markdown.

Plans live at `docs/plans/<name>/plan.md` with a self-contained HTML companion when the planning workflow requires it.

## Durable terminal transfer

The append-only transfer states live in `shared/session-transfer.ts`. SQL uniqueness covers
unresolved source IDs, conversation keys and non-null task IDs; only adopted, aborted and
failed are terminal, so newer states remain guarded. Source/session deletion must not cascade
the reservation. Changing task attempts, episodes or any captured binding invalidates adoption.
Owner writes join one transaction and publish only after commit.

`sessionTransfers` snapshots and `session_transfers` events contain at most 100 unresolved
public summaries, an overflow count, and an optional changed summary for successor selection.
`GET /api/session-transfers?offset=...&limit=...` pages the remainder. Lease paths, argv,
credentials and process inventories are private. This collection is not a Line input: task,
review and workflow events already own its counts. Browser recheck is observational. End
requires a current revision and server-side absence proof, except when a stopped source's
launch lease is missing. In that case the server rechecks terminal absence and requires
`confirmUncertain` if absence is unproven. Unknown states cannot end.

A prepared destination may move; uncertain or historical delivery attribution must not.
The Phase 1 lease stays the only credential-lifetime owner. Do not downgrade while any
transfer is pending, and do not turn runtime transfer into a task-worktree return or a second
session eviction path.


## CodeRabbit follow-through state

`inspector_prs.code_rabbit_state` is versioned, schema-validated JSON owned by the existing
adoption row. Complete success, retained historical data, latest error, per-root generation and
per-conversation/intent-episode receipt are distinct facts. Root edits and observed reopenings
advance generations; head-only pushes and shrinking unresolved sets do not. Receipt outcomes
`uncertain` and `delivered` are persisted vocabulary. A claim binds its id, exact root generations,
observation id and head before transport; only positive refusal releases that exact claim.

The record retains at most 2,000 root identities and 10,000 latest per-root owner/episode receipts.
Reaching a bound holds work rather than discarding replay protection. A newer generation replaces
only its matching receipt; delayed old results cannot clear it. Adoption-row deletion owns final
cleanup. Neither session exit, toggle nor process restart clears receipts. Stored observations
from an earlier daemon are history until the current process completes a provider read.

The Shipping setting is the only source grant. Foreman consent and workflow ownership govern
messaging; existing merge gates govern merge. Adding a CodeRabbit status must never synthesize
an Inspector clean review or change those gates. A missing or invalid saved record is unknown.

## Workflow engine boundary

Callers outside `src/server/workflows/` must ask `WorkflowEngineRouter` (`src/server/workflow-engines/`)
or read the shared SQL views (`workflow_owners`, `workflow_open_runs`), never import V1's
`WorkflowManager` or `WorkflowStore` or query V1's binding/run/delivery/submission/attempt tables
directly. `test/workflow-engine-callers.test.ts` scans `src/server/` and fails on any new direct
caller outside its documented short allowlist.

`workflow_definitions.engine` (`'v1'` or `'v2'`, defaulting to `'v1'`) and `copied_from` travel as
optional fields on `WorkflowDefinition` (and `engine` on `WorkflowSummary`) and carry defaults in
`SettingsBackupWorkflowDefinitionSchema` so older wire payloads and pre-195 backups keep parsing.
Workflow name uniqueness is scoped to `(engine, normalized_name)` across SQLite, store create/rename,
settings restore collision checks, `workflowsForDisplay`, and `nextWorkflowName`.

Every `WorkflowEnginePort` implementation must pass the shared contract suite in
`test/helpers/workflow-engine-port.ts`. Per-engine Registry collections (`initializeWorkflowRuns`,
`initializeWorkflowBindings`, `registerWorkflowReset`) must keep engines isolated while exposing one
joined fleet stream.

V1-only routes live in `src/server/workflows/routes.ts`. `buildApp` keeps `workflows?: WorkflowManager`
working by wrapping it in a `WorkflowEngineRouter` when `workflowRouter` is omitted.
