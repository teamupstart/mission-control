# One matching rule for task guidance

Setup records what a repository belongs to. Guidance authors decide when a task needs each rule. A confirmed match with no task condition costs **zero model calls for that node**, whether it describes Go, REST or Core Engineering.

## 1. What changes

At the baseline verified on 2026-12-21, technology matches folder names against saved facts. Business guidance uses a model, a parent can block its children, and a repository condition replaces the task question. A release needs a separate server change. Multi-repository dispatch filters out rules selected in only one repository.

**New flow.** Shared Agentic Context publishes a versioned catalog. The next MCP build verifies and embeds it. Setup uses a shared local collector to propose matches and records human decisions in each repository. Gather refreshes the evidence and reads those decisions on every configured dispatch. Mission Control uses the local disk cache for up to 72 hours, contacting the MCP for missing results, missing guidance or fresh task checks. A complete hit for unconditional guidance skips the guidance selector entirely. Mission Control labels results by repository, fits them into the first prompt and discloses losses.

**Scope.** One opt-in guidance contract across all node trees. Update version 1 in place: one index format, one reader and one `get_guidance` tool, each changed where it stands, with no migration or compatibility layer (section 6). Keep global guidance unconditional, existing skill routing, unrelated selectors, local file includes, search limits and existing operator limits intact. Do not build a new setup UI, run setup during dispatch, modify user repositories or change the running server between deployments.

## 2. One authoring contract

A node is a folder, and its `id` is its folder path inside the content folder, for example `technology/service/rest/go`. The build works the ID out. Nobody types it. Use flat front matter in both files.

```yaml
# technology/service/rest/go/README.md
title: Go REST services
summary: Conventions for REST services written in Go.
owner: developer-platform
```

```yaml
# technology/service/rest/go/guidance.md
status: draft
last_reviewed: 2026-12-22
repository_criteria: This repository implements a REST service in Go.
task_criteria: always
```

The build also derives `kind` (`global` for the `global/` folder, otherwise `node`), `tree` and `parent`, and writes them to the index. Reject `id`, `kind`, `tree`, `level` and `parent` when an author types them. `title`, `summary` and `owner` live only in the README and are copied into the index for display and `search`.

Renaming or moving a folder makes a new node. There are no aliases, former IDs, retired IDs or identity history, and a path may be used again. A folder that returns at the same path is the same node. Section 3 says what this means for saved choices.

For a narrower rule, add a folder below the wider one with its own conditions.

```yaml
# technology/service/rest/http-validation/guidance.md
status: draft
last_reviewed: 2026-12-22
repository_criteria: This repository serves HTTP requests.
repository_threshold: 0.90
task_criteria: The task changes HTTP validation or error responses.
task_threshold: 0.70
```

The profile sets one maximum depth per tree: 4 below `technology` and 2 below `business-domain`, as today. Level names and fact names go away.

`repository_criteria`, `repository_threshold`, `task_criteria` and `task_threshold` are the matching fields. Global nodes have none. The file body remains the instructions delivered to the worker. Require a clear, standalone repository sentence for every matchable node. Omit `task_criteria` for most guidance or use exactly `always`. Either bypasses task scoring. Reserve that word explicitly. Reject blanks, near-miss reserved spellings, duplicate, unknown or obsolete keys, and a task threshold without a scored task condition. A curated or global node may also carry `standards`, a comma-separated list of standard IDs. The index carries it as a list on the node. Parse thresholds as finite decimal values from 0 to 1 inclusive. Use `repository_threshold` and `task_threshold`. Each defaults independently to 0.85. A score equal to its threshold passes. These are score cutoffs, never sampling percentages.

In shared-agentic-context, update `content-profile.json`, `scripts/content_profile.py`, `scripts/validate.py`, `scripts/build_index.py`, the contributor examples and fetch contract together. Delete `scripts/check-nodes.py` and its workflow step. `validate.py` covers its remaining checks by rejecting unknown README keys and any folder in a tree that is not a node. Replace the exact node count and curated list in `tests/test_build.py` with structural invariants plus fixtures that add a node and rename a folder. Keep draft and reviewed bodies eligible. Exclude scaffolds and deprecated bodies. Do not let a scaffold, rejected parent or unrelated ancestor suppress or automatically add a child.

Rewrite all 53 existing nodes in one change. A script moves the sentence of the 45 scaffolds that already describe a repository to `repository_criteria`. Write the other three by hand: `business-domain`, `business-domain/cross-cutting` and `global`. A scaffold may omit `repository_criteria` and may not carry `standards`. Review the five curated nodes individually. Rewrite folder-derived technology descriptions as repository tests, and ownership gates that mention legacy fact keys using ownership and service evidence. Preserve their unconditional intent and keep their `guidance.md` summary. Do not mechanically turn previously ignored task text into a filter.

## 3. Setup makes human decisions durable

Expose a paginated, read-only catalog through the MCP alongside `app/tools/content_tools.py`. Return the catalog identity, release, IDs, display names, repository criteria, task conditions, thresholds and grouping metadata for every eligible node. Pin all pages to one release. Fail visibly on missing pages, invalid IDs or version changes. A search result limited to ten entries cannot stand in for the catalog.

Update Mission Control’s `skills/setup/SKILL.md` and references. For a configured catalog, call the same local collector as dispatch (section 4.1). Use the package to propose yes and no with evidence for each node. Show previous choices, changed criteria, new nodes and saved choices whose ID is not in this release. Have the user review a short optional description of purpose, ownership and stack before saving it alongside the decisions. Show what leaves the checkout. Do not require changes to `AGENTS.md` for this. Keep organization-specific content in the catalog. The catalog review runs only when the setup entry point reports a configured catalog. Without a configured integration, or outside Mission Control, setup runs its generic steps only.

**Review in groups.** Use the shared `request_input` checkbox path in Mission Control. Present small groups by topic, with unique labels including IDs, within 50 options and 4,000 context characters. Let users select proposed yes or no decisions to accept. Resolve exceptions with yes, no or defer, then show the exact changes for confirmation. Unticked, dismissed, unanswered and unseen items never create a rejection. Support explicit batch approval of a displayed proposal. Without working multi-select, use individual yes/no/defer questions through the available setup channel. Never assume native Claude or Codex checkbox support outside the inbox.

**Two files with separate owners.** Setup no longer proposes or writes `.agents/repo-facts.json`: the legacy flat-facts step, its standards-release freshness check and the 45-day `verified_at` expiry are retired in Phase 4. Every existing file stays flat and byte for byte as found, and the gatherer and `route_skills` still read it. A file the skill does not write is never reported as a conflict. Store only the reviewed description, metadata and human decisions for the new matcher in `.agents/guidance-decisions.json`. IDs are folder paths.

```json
{
  "schema": 2,
  "catalog": "shared-agentic-context",
  "reviewed_release": "v1.0.0",
  "description": "This team runs a Go REST service for payment processing.",
  "decisions": {
    "technology/service/rest/go": true,
    "business-domain/cross-cutting/core-engineering": false
  }
}
```

Keep all existing decisions until the user revises them, including dormant IDs. A newer release, elapsed time or changed wording can prompt review but cannot reverse or expire a choice. A missing ID stays unassessed. Release metadata describes the last review, never approval of every node. No inferred matches are written back. Extend the setup write boundary and shared guard in `src/shared/repo-setup.ts` to recognize the new file. Never delete, regenerate or rewrite flat facts, or any key in them, as a side effect of reviewing decisions. An incomplete catalog or cancelled review leaves both files intact. Validate before atomic replacement of the decisions file and refuse concurrent edits.

**When an ID is no longer in the release.** A saved choice belongs to a folder path. It never moves, changes or disappears without confirmation in setup.

| What happened | At launch | In setup |
| --- | --- | --- |
| Folder renamed or moved, or a parent renamed | The old choice does nothing and the launch record warns with its ID. The new ID is unassessed. | List the old ID with its earlier answer and offer to remove it. Show the new node as not reviewed. |
| Folder deleted, or the node is no longer served | The old choice does nothing, with the same warning. | List it and offer to remove it. |
| Folder returns at the same path | The saved choice applies again. | Show it as changed if its condition changed. |

After a rename, a saved no stops blocking until setup is rerun. Jordan chose a warning over a block on 2026-12-22. A renames file could be added later without changing any ID.

## 4. Dispatch and selection

Extend `src/shared/shaping.ts`, the built-in repository-files gatherer, `src/server/shaping/engine.ts` and the MCP transport. Use a separate typed decisions and evidence payload for opted-in selectors. Preserve the bounded string/list facts contract for skill routing and other shapers. Validate both ends, including catalog identity, strict booleans and duplicate keys. Start with a 64 KiB decisions file bound including an optional description of at most 1 KiB, 1,024 decisions and IDs up to 128 ASCII characters. Enforce all bounds before use. Never silently truncate a decision map or send it to unrelated shapers, skill routing, model prompts or audit logs.

An absent decisions file or a valid empty map leaves all nodes unassessed regardless of flat facts. A malformed, unreadable, oversized or wrong-catalog decisions file could hide a rejection. Skip affected node guidance with a warning and leave other shapers' inputs alone. A valid file that names an ID outside the release is not malformed. Apply the rest of it, and warn with the unused IDs, saved no first. Never promote a folder name or descriptive fact to a confirmed choice. Failure of the legacy facts file alone follows its old skip-and-note policy and cannot cancel valid human decisions.

| Repository decision | Repository check | Task check |
| --- | --- | --- |
| True | Pass without scoring | Apply the author’s task rule |
| False | Exclude immediately | Never ask |
| Absent | Use an unexpired inferred result or score the full shared evidence package | Only after a pass |

For a scored task use the task and repository context, including documented folded metadata. Without a task condition, or with `always`, select immediately after repository qualification. Evaluate every eligible node independently. A confirmed child survives a rejected parent. A new node can qualify without setup when the client next loads the deployed release. An unchanged human choice never requires fresh repository scoring.

In shared-agentic-context-mcp, change `get_guidance` in place. Keep its name, its current inputs and its current reply fields. Add optional inputs for saved choices, evidence and continuation, and add reply fields for coverage and diagnostics. A request without them still works and is judged from the repository name and summary. Facts are accepted for skill routing and ignored by matching. Report saved choices for IDs outside the release without failing the call. Update the reader, engine, prompts, selector, degraded path and guidance tool. Resolve deterministic results first. Schedule remaining checks under the shared limit and deadline described below. A valid score below the configured threshold is an ordinary non-match. If a model is absent, times out or returns unusable results, retain deterministic and completed matches, omit undecided rules and report degradation. Never cache task verdicts or errors.

### 4.1 What crosses the network on a cache miss

**Dispatch policy.** Only setup can record a human decision. Every user with an opted-in guidance selector gets the same local caching behavior, including users who have never run setup. Do no background classification. Launch with a warning when coverage is incomplete.

**Genericity.** Everything below applies only when an opted-in guidance selector is configured. With none configured, Mission Control does no tracked-file inventory, keeps no guidance cache, shows no new warnings and leaves prompts unchanged. Setup runs its generic steps only, with no catalog review; its one change is the retired flat-facts step (section 3), which takes effect for every user.

1. **Gather locally once per configured repository per launch attempt.** Run the shared collector in that worktree even when all known decisions are present. Read the two files independently. Ordinary follow-up turns reuse their launch context. Redispatch takes a fresh snapshot. No setup interview, model call or unbounded repository scan runs in Gather.
2. **Resolve locally.** Apply current setup decisions before consulting inferred results. Select global and qualified unconditional bodies from a valid release snapshot. Recompute priorities and prompt limits for this launch. Skip the guidance MCP entirely when coverage and required bodies are complete and no task rule needs scoring. The separate skill router still runs when configured.
3. **Request only outstanding work.** Combine work for one repository in a single selector request per launch. Include catalog and release selection, human decisions, bounded continuation metadata and one sanitized package when scoring is needed. Supply the task and folded metadata for task checks. A cold request without setup starts from the entire eligible catalog. The MCP skips settled repository checks and gives every remaining repository question the same full package. Only the trusted criterion differs. Keep the decision map and task text out of repository questions. For every qualifying conditional rule, score the current task with repository context even on a repository cache hit. Never send file includes, flat facts or absolute checkout paths to this selector.
4. **Merge by release and node.** Return reusable repository outcomes separately from this task’s selected bodies and diagnostics. Reapply current decisions before delivery. Record the release, source of matches, age, cache hits, repository and task checks, unfinished work, retry delay and delivery cuts using bounded counts. Distinguish zero calls from missing data. Count candidates before the 32-entry delivery cut.

#### One shared collector, two destinations

Use one versioned, side-effect-free collector behind the built-in gatherer and a read-only setup entry point restricted to the attached checkout. Setup and Gather must produce byte-equivalent evidence for identical inputs and policy. On an unchanged checkout setup can preview the proposed description, then recalculate with the confirmed text. The collector never injects the package into the worker prompt. The existing `include` option remains independent.

| Destination | Inputs allowed |
| --- | --- |
| Existing selectors and `route_skills` | Existing per-repository flat string and list facts, configured summary and normal task metadata. Routing keeps its existing delivered-guidance IDs. |
| Opted-in guidance MCP | On remote work only, send the selector inputs above. Only sanitized evidence goes to repository scoring. |

**Bound the local work.** Start with a tracked-file inventory in the provisioned worktree. Count a root file as depth one. Read current contents of tracked files using existing in-root, regular-file, symlink and replacement protections. Never execute repository code or follow submodules. Bound the listing to 25,000 paths or 2 MiB, at most 128 inspected inputs, 64 KiB per input, 1 MiB total reads and the remaining Gather deadline, whichever comes first. Prioritize root and workspace manifests with direct reads so listing order cannot exhaust the budget first. Record untracked exclusions, incomplete inventory, unavailable Git, parse errors, truncation and timeout as coverage information. Do not fall back to an unrestricted directory walk.

**Proposed outbound budget.** Cap the serialized UTF-8 evidence object at 16 KiB per repository, separate from decisions and the 32 KiB response limit. Reserve up to 5 KiB for the existing bounded `AGENTS.md` summary (first 4 KiB at a line boundary) and reviewed description, 4 KiB for structure, 5 KiB for signals and 2 KiB for name, schema, scope and coverage including JSON overhead. Measure actual serialized bytes, drop whole lower-priority items deterministically, report counts and retain a valid envelope. Enforce object, list, string and byte limits at both ends. Reject invalid packages rather than quietly stripping evidence for particular nodes. Verify end-to-end request limits with the maximum map, metadata and task. Never truncate human decisions to fit.

- **Structure.** Send filtered root names, directory counts, representative relative paths through depth three and a compact component map with role, technology indicators and counts. Resolve declared workspace members even when deeper using bounded, cycle-safe expansion inside the tracked tree. Report member limits and unresolved globs. Include deeper members as component markers. Give each first-party component representation before adding more examples. Separate application, library, infrastructure, test, e2e and example roles. Summarize test and e2e counts first and allocate them at most one eighth of the structure budget for samples. Exclude generated, vendored and dependency trees. A fixture alone cannot establish a production stack.
- **Signals.** Extract approved dependency identifiers, language and framework indicators, API definitions and team identifiers from recognized manifests, interface files, ownership and service metadata. Preserve source kind, component and role. Distinguish client dependencies from served interfaces. No arbitrary source, README or catalog excerpts. Ownership gaps stay visible. A missing description before setup is allowed.
- **Privacy and freshness.** Apply a default-deny export policy locally before serialization. Allow only approved name patterns, relative path segments and signal types. Strip credentials, personal contacts, URLs, absolute paths, secret-bearing filenames and sensitive directories. Report filtered counts without revealing filtered names. Treat repository strings as untrusted data in delimited model input. Do not log the package, map or prompts, forward them to other consumers or persist them in the launch record. A change in evidence or coverage does not invalidate local inferences. Use current evidence for unfinished checks and on expiry. If the server coalesces requests or uses its existing process cache, require identical sanitized evidence, criterion, release, model, threshold and scope. Preserve the original assessment time on reuse and refuse expired scores. A client refreshing at expiry must skip any server score from the expired window. Never cache incomplete or ambiguous answers. Bound total gateway input across repeated questions and record aggregate bytes and latency in load tests. A 16 KiB package repeated for 300 questions alone can add 4.69 MiB of input, twice that for 600.

**Example.** A new gRPC rule and a new ownership rule see the same package. A service definition can support gRPC even when the summary omits it. A missing team identifier may lower the ownership score, but the model can still use the reviewed description and other available signals. In the Mission Control snapshot verified on 2026-12-21 (section 8), 3,005 of 4,150 tracked files through depth three were under test or e2e, yet the root alone missed `native/voice-listener/Package.swift`. In the MCP checkout, `infra/package.json` belongs to infrastructure alongside a Python service. These are inventory examples, not measured model accuracy.

#### Model judgment with one probability per node

For each unassessed repository-node pair without a cached result, ask one question. Does this repository match the node’s `repository_criteria` given all available evidence? Pass the same full bounded evidence package to every repository question. Use the gateway’s probability for `yes`. The only repository decision rule is `p_yes >= repository_threshold` (default 0.85). No separate evidence check, required signal list, second model question or unknown classification. This applies equally to every technology and business node.

**Example.** With ownership information missing, a valid 0.84 skips that node at the default cutoff. A valid 0.85 qualifies it, even with the same missing field. Then apply any task condition separately. Continue to report actual Gather omissions independently of matching. A valid score may be reused through its local expiry even if evidence changes. It never writes a user decision. Missing or malformed model output and timeouts remain degraded outcomes, never zero scores.

#### Local cache and recovery

**Authority and lifetime.** Read `.agents/guidance-decisions.json` first on every launch. A saved false immediately suppresses a cached yes and its body. A saved true immediately overrides a cached no and may need a body fetch or a task check, never a repository check. Discard shadowed inferences. Only IDs without a human decision may use inferred yes or no. A malformed decisions file blocks even a complete cache hit. Keep both outcomes for at most **72 hours from assessment**. Reads, retries, restarts and changes to the gathered evidence never extend or reset that clock. No server reset, polling or evidence change detection. An ordinary deployment can remain unseen until expiry.

**Proposed storage.** Use a small per-user store under `~/.mission-control/cache/guidance/` by default, respecting the configured state home. Partition by authenticated account and access scope, configured server, catalog, schema and canonical repository identity shared by that repository’s pooled worktrees. Never key by folder basename. Check local authorization before use. Isolate sign-outs and profile changes. Write atomically with owner-only permissions, validate on read and bound size by evicting whole least recently used snapshots. Treat corruption, invalid timestamps or missing entries as misses. Keep no raw evidence, task prompts or text, folded task metadata, task verdicts, credentials or copies of the human decision file.

**One release per snapshot.** Store the release and index digest, IDs, per-node task-rule metadata, coverage and assessment times. Cache eligible guidance text including globals by release, ID and body digest. A stored body never establishes eligibility for a later task. Pin the snapshot for at most 72 hours from its first assessment or first fetch when no inference is needed. Later completions cannot prolong it. One event ends it early: a saved `reviewed_release` newer than the snapshot's release. The next launch then starts a fresh snapshot on the current default, because the reviewed IDs may not exist in the old one. Record the review a snapshot started under, so one setup run causes at most one refresh even after a rollback. At expiry start with the latest deployed default and current evidence. A request for missing text, unfinished checks or a task score names the pinned release. Ordinary rollouts keep that release addressable through expiry (section 6). Only a definitive unavailable-release response, for example after emergency rollback, clears the snapshot with a warning for a fresh next attempt. Transport failures and timeouts preserve completed results. Never combine old text with new rules or present expired content as current.

**Bound the protocol.** A cached top-32 response alone cannot prove that a catalog was assessed. Return a release-bound coverage record with separate completed positive, completed negative and outstanding IDs, plus whether more catalog data remains. Use compact release-local ordinals mapped to IDs by the verified index. Bind continuation data to that repository and release. Include the ordinal-to-ID mapping with each page so a client can apply new setup choices offline to known nodes. Unmapped IDs require resolution. Keep it distinct from human decisions. Validate membership, ordering and duplicates. Count envelope and coverage bytes inside the 32 KiB reply and enforce the request limit too. Prioritize deliverable required bodies and reserve room for a cursor and warning. If metadata or bodies cannot fit, mark gaps and continue in bounded pages on later launches. Never infer rejection from an omitted ID. Track delivery cuts separately so a known prompt limit does not trigger endless refetches.

**Interrupted assessment.** Persist completed results as they arrive in a valid partial reply. A lost reply leaves unacknowledged work unresolved. Coalesce concurrent local requests for the same repository assessment, keeping task checks separate. Save a retry time for unfinished work. On launches before that time use completed results, honor any setup changes and warn about the gaps. On the first eligible later launch resume only unfinished repository checks with the latest package. Use capped exponential backoff with jitter, for example 30 seconds doubling to 15 minutes. Clear retry state on completion or snapshot expiry. Never retry in a tight loop or defer a confirmed match because unrelated checks are pending.

**Example.** With no setup, 240 of 300 checks finish on Monday at 9 am. The next eligible launch needs only the other 60. A newly confirmed rejection overrides any of the 240 immediately. A Tuesday release can wait until Thursday at 9 am, even if the cache was read on Wednesday. A task about HTTP validation still gets a fresh task check whenever the corresponding repository qualifies.

### 4.2 What 300 eligible nodes cost

Count one repository question per distinct cache miss plus one task question per qualifying conditional node. The table assumes one request per question and excludes skill routing. With 300 unassessed nodes and a cold cache, the repository step needs at most 300 calls, even when evidence is sparse. Only task-specific conditions can add up to another 300.

| Example for one repository | Repository calls | Task calls | Total |
| --- | --- | --- | --- |
| 270 rejected, 30 confirmed unconditional | 0 | 0 | 0 |
| 260 rejected, 30 confirmed unconditional, 5 confirmed conditional, 5 new unconditional, cold | 5 | 5 | 10 |
| Same mix, all five repository results cached | 0 | 5 | 5 |
| No setup or cache, 300 unconditional | 300 | 0 | 300 |
| No setup or cache, all 300 qualify and require task scoring | 300 | 300 | 600 |

The current guidance engine defaults to 50 concurrent calls shared with skill routing and other work on that engine. This is neither a per-request allocation nor a fleet-wide quota. The MCP’s four-second deadline reserves 250 ms for cancellation and assembly. Queue time consumes the remaining 3.75 seconds. Mission Control defaults to five seconds per shaper call and ten seconds for the whole step, including Gather and Route. Respect the earliest remaining deadline.

**Capacity estimate, not observed latency.** With equal latency, no overhead, all 50 slots available and one question per request, ideal time is `ceil(calls / 50) × latency`. At 500 ms, 300 single-call checks take 3 seconds, 600 take 6 seconds and 1,000 take 10 seconds. At 750 ms only 250 of 300 can finish by 3.75 seconds. Ten simultaneous cold repositories at 300 single-call checks each could finish at most 350 of 3,000 by that deadline at 500 ms on one engine. The current process-local 1,000-entry cache holds only three complete sets of 300 independent repository decisions before eviction begins on a fourth. The proposed per-user disk cache survives server and client restarts and reduces repeat traffic. It cannot reduce the first assessment for a new repository.

**Execution policy.** Preserve the engine-wide limit and bounded connection pool. Use a bounded work queue with fair turns across active requests. Resolve direct matches before any waiting. Admit confirmed task checks and unassessed checks incrementally, scheduling a dependent task check as its repository passes. Coalesce identical in-flight repository checks, allow other waiters to continue after one cancels and do not spawn hundreds of waiting HTTP calls. Rotate the starting position among remaining misses to avoid starving the same nodes. Keep result order independent of completion order. Stop admission at the deadline, cancel unneeded work, retain completed results, and report partial coverage even when no check started. No synchronous retry storm. There is currently no promise of full dynamic coverage for a cold request. Surface the shortfall and retain progress for the next attempt.

**Repeated use.** For 20 successive launches in 72 hours, a completed 300-node unconditional assessment without setup needs 300 repository evaluations in total instead of 6,000, assuming no eviction. With all needed text present and coverage complete, the next 19 launches make zero guidance requests. Five qualifying conditional nodes would still require 100 task checks over 20 launches. Measure selector round trips and gateway questions separately. A single request carrying 16 KiB of evidence can still generate hundreds of model inputs.

### 4.3 Batching feasibility and release checks

**Proposed baseline.** Use one question per gateway request unless cross-node batching passes the checks below. Concurrency alone is supported today. In `app/guidance/bifrost.py` the request carries one shared input containing the criterion and evidence, and the parser expects one answer named `applies`. A questions array alone does not establish multi-question support or independent scores. Do not concatenate different repositories or tasks into one prompt.

- Before enabling batching, verify the actual gateway contract and authorized test endpoint support distinct criteria, per-question instructions, independent named probabilities and bounded request sizes. Test groups of 1, 5, 10 and 25 using the same repository, stage, model and evidence. With 300 independent questions, groups of ten could reduce requests to 30. They do not prove a tenfold latency improvement.
- Keep criterion text trusted and caller evidence delimited. Bind opaque question names to local IDs before sending. Test reordered, missing, duplicate, unknown and malformed answers, deadlines and cancellations with a stub. Never apply an answer to the wrong node. Keep ambiguous results uncached and report degraded coverage. Do not retry a failed batch as a burst of single calls.
- Compare against singleton runs on labeled positives, negatives, unrelated topics and near-threshold cases. Record per-node decisions, false inclusions and exclusions, score drift, p50/p95 latency, queue time, gateway load and cost. Require correct attribution, no loss in labeled precision or recall, no new high-risk false positives and a measured latency or cost benefit within the deadline. Without that evidence leave batching off. Isolate batch results from singleton results during comparison.
- Exercise 300 and 1,000 eligible nodes with cold, warm and partial decisions, concurrent distinct and identical repositories, routing pressure and cancellation. Use controlled delays and a counting fake. Assert the call counts above without contention, peak requests at or below the configured limit, fair progress, timely partial responses, no leaked work and visible warnings. Test short IDs and over-64-KiB files. Block an oversized setup write with a clear explanation and preserve the prior file. Do not confuse the catalog size with file or delivery limits. Measure request and response bytes through the actual transport, queue depth, time to first usable guidance, time to complete coverage across launches, and sustained warm traffic separately. No live benchmark is claimed here.

**Performance decision (Jordan, 2026-12-21).** Performance measurement does not gate shipping this feature and will be addressed later. Phase 3 still records its synthetic numbers, without a pass bar: a normal sequence of cached launches, a single cold repository and a diagnostic burst of ten distinct cold repositories with 300 checks each. A single user starting 20 cold tasks concurrently is out of scope. The burst illustrates contention across users. Full coverage by the launch deadline could require changing capacity or batching, and fair partial progress with explicit warnings and later completion reduces peak demand at the cost of missing some first-launch guidance. These numbers set no accepted service target, coverage requirement or phase boundary, and no phase waits on them. This decision does not enable batching, which stays off until its own checks above pass.

## 5. Delivery and capacity

| Boundary | New default for this integration |
| --- | --- |
| MCP guidance per repository | 32 entries and 32 KiB of serialized response, including metadata. The reply carries no references to standards. |
| Mission Control guidance shaper | 64 KiB shared across attached repositories |
| Mission Control whole section | 64 KiB including headings, other shapers and the existing 3 KiB skills reserve when routing applies |

Leave the individual 16 KiB entry ceiling in place. Keep search and skill limits separate. Use a dedicated guidance setting instead of sharing `MAX_RESULTS` with search. Mission Control already accepts 32 entries per reply. Apply larger budgets through the opted-in integration and show any lower configured or launch ceiling. Preserve explicit settings. Thirty entries at the five released entries’ average size project to 28.4 KiB including JSON. This is a sizing example, not a guarantee.

Change `src/server/shaping/overlap.ts` and allocation for opted-in guidance selectors only. Scope conditional and unconditional results to the repositories that selected them. Merge identical ID and body copies with the complete applicable repository labels. Keep differing bodies separate. Pass only delivered IDs for each repository to routing and disclose any routing-list cap. Preserve skill intersection. Keep globals and unconditional matches ahead of conditional ones, then prefer explicit repository matches within each tier. Use stable ID order and rotate across repositories within a tier. Budget whole rules including labels. Never present a partial instruction as complete.

**Launch with a warning.** When content is lost to a limit, unavailable service, invalid file or deadline, identify the affected repository, cause, known omitted counts and bounded IDs where available. Distinguish unknown losses from zero. Reserve room for diagnostics. Carry them through the launch record, Task context card and dry run, even when nothing fits. Separate selection, delivery and deliberate rejection. Do not expose task text, private summaries or decision maps in diagnostics. A standalone dry run must make clear whether gather inputs were available.

## 6. Build, in-place change and rollback

**Release flow.** Today a human copies a release, pins its digest in a test and updates staging Helm. Instead the next MCP image build resolves the highest stable published semantic version once from the configured trusted source. Ignore drafts and prereleases. Fetch that exact release’s index and archive using least-privilege build credentials. Verify published asset digests, safe bounded extraction, tag and index agreement, embedded index equality, `schema_version` and every referenced body digest. `schema_version: 2` is the only version number in the index. The profile inside it has none. Reject conflicting assets, missing verification, unsafe paths or unsupported versions. Fail before image publication or rollout and leave the previous deployment serving. Never silently choose an older release.

In `Jenkinsfile` and the image build, stage verified content before packaging, key the image layer by release and digest and record both in build provenance. Replace manual test pins with verifier fixtures and a check against the resolved artifact. Remove the stale staging default override. Serve the embedded version as default and verify it via `list_versions` and a smoke request. Validate build-time read permission to release assets in the actual runner before cutover. A restart or redeployment of an identical image retains its content. Roll back using a previously verified image and its recorded release.

**Pinned release lifetime.** Alongside the new default, retain every verified release for at least 72 hours after the last serving instance stops issuing new snapshots on it. A very old release can have a brand-new snapshot. Bind each snapshot to its original start and expiry. A pinned request can resume checks, score the current task or fetch a body against that exact index and digest without starting another window. Phase 2 owns retention across successive deployments. Phase 3 enforces pin identity and Phase 6 tests reuse through expiry.

**In place, not side by side.** Nobody depends on version 1, so nothing is built to run beside it or migrate from it. There is no second tool, capability negotiation, retained old catalog, alias or payload comparison. `get_guidance`, `search`, `get`, `get_inherited` and `list_versions` keep their names. `match` and the `level` filter in `search` go away with folder-name matching. `schema_version` moves from 1 to 2 only so a mismatched reader and index fail with a clear error.

**Order.** Content ships before the server that reads it, because Phase 3 deletes the only code that reads the old content.

1. Phase 1b makes the reader merged in Phase 1 accept folder-path IDs. It is switched off in pre-prod.
2. Phase 5 rewrites the content. A person pushes the `v1.0.0` tag right after it merges. Pre-prod keeps serving the v0.6.0 copy packed in its image.
3. Phase 3 switches the server to the new content and deletes version 1 in the same change.
4. Phase 2 makes later builds pick up new releases. Before Phase 3, a build would pick v1.0.0 and fail to read it.
5. Phase 6 makes Mission Control send saved choices and evidence and keep the cache.

Today's Mission Control ignores reply fields it does not know (`ShapingResultSchema` in `src/shared/shaping.ts`), so it should keep receiving guidance between Phases 3 and 6. Matches will be rougher, and nothing is returned while the model is unavailable, because the only global node is still a scaffold. Phase 3 tests this.

**Two switches.** A preview feature flag in Mission Control covers setup review and cached dispatch. A setting in the integration's manifest opts that integration in to saved choices, evidence and the catalog review, and is off unless the manifest sets it. Both must be on. With either off, Mission Control behaves as today and does not apply saved choices. The server needs neither switch. Enable exactly one guidance selector per integration. Merge identical rules across releases only if every repository keeps its own release attribution. Leave the independent router, unrelated selectors and flat facts enabled. Do not change GitHub settings or secrets as part of planning.

**Rollback.** Roll the server back by deploying the previous verified image. After Phase 6, switch the guidance integration off before rolling back past the Phase 3 image, because the older server cannot honor saved choices. On the client, switch off the flag or the integration and discard its disk cache before downgrading. Leave `.agents/guidance-decisions.json` and `.agents/repo-facts.json` intact. When both switches are on again, the same saved choices apply.

## 7. Verification before rollout

- **Content.** Run `python3 -m unittest discover -s tests -v`, validation and a release build against fixtures. Cover both trees, a renamed folder and its children, typed IDs, removed nodes, misspellings, blank conditions, unsupported thresholds and new nodes without registry code changes.
- **MCP.** Run focused pytest cases for the index, guidance engine, cache, degraded and full tool paths, release verification and deployment settings. Use a counting fake model. Prove zero calls for rejected and confirmed unconditional nodes, one task call for confirmed conditional nodes and ordered checks for unassessed nodes. Send a request in today's shape and get guidance in today's fields. Exercise 0.849, 0.85, per-node overrides, interrupted waves, unsupported indexes and a saved choice for an ID outside the release. Test a failed build leaves the previous artifact active.
- **Mission Control.** Use the repository test preload for focused gatherer, transport, overlap, dispatcher and record tests. Run typecheck, lint, konsistent, build and smoke. Add focused Playwright coverage with fake Claude and Codex sessions for grouped decisions, individual fallback, defer, rerun, malformed data, opt-in and warning visibility. Check keyboard and narrow layouts. Leave full unit and browser suites to CI.
- **Cross-repository proof.** Publish a local fixture release into an isolated build harness. Add a node, rename a folder that has a saved choice and keep a rejected node. With two mixed repositories, inspect exact turn-one text and labels for conditional and unconditional rules. Exercise 20, 30, 32 and 33 entries, multibyte bodies, tighter limits, all-dropped results and offline service. Assert warnings, stable order, no cross-repository leakage and unchanged routing behavior. Separate fixture results from a deployment smoke check and live model quality.
- **Collector and model contract.** Compare setup and dispatch snapshots on identical fixtures. Capture the selector and two distinct model questions and compare their repository packages byte for byte. Exercise a new gRPC node absent from the summary, missing ownership, an explicit negative, a reviewed override and no setup. With a partial but valid package, verify exactly one question per uncached repository match at 0.849, 0.85 and a custom cutoff. Assert no trigger for a second repository question, identical behavior across trees, distinct handling of transport failure, accurate omission diagnostics, continued reuse after an edit until expiry, no inferred result written to setup files and no task text in repository checks. Test deep workspaces, infra-only dependencies, test-heavy trees, symlinks, hostile paths, secrets, non-ASCII byte limits and timeouts. Assert omission counts, per-role allocation, deterministic output and no new disclosure to logs, the worker or unrelated shapers.
- **Renames and saved choices.** Save a no, then rename the folder. Assert that the launch warns with the old ID, the file is byte for byte unchanged and the new node is unassessed. Restore the folder and assert the no applies again. Run setup on a newer release than the snapshot and assert exactly one refresh, including after a rollback. Assert that setup removes an unused choice only after confirmation. Repeat launches with malformed decisions, missing flat facts and cancelled writes. Verify unchanged skill routing inputs apart from delivered IDs.
- **Disk cache.** Use a fake clock, private state home and counting selector. Exercise no setup, both override directions, changed evidence and a new release between launches. Verify reuse across worktrees and restart just before 72 hours and a fresh request exactly at expiry. Prove reads never extend expiry, no reset polling occurs, warm unconditional launches skip the selector and conditional scores are fresh. Test distinct users, repositories and servers, invalid access, corruption, interrupted writes, eviction, incompatible releases and rollback. Inspect disk contents for secrets or raw inputs.
- **Partial results.** Start with 240 completed checks out of 300, including valid negatives. Assert warnings and no repeated assessment during backoff. Complete only the remaining 60 after backoff, minus any newly confirmed decisions. Cover an entirely lost reply, overlapping launches, stale cursors, missing bodies, 33 or more eligible rules, metadata paging and retry state at expiry. Verify serialized limits, coverage accounting, coherent releases and unchanged skill routing on hits and misses.

## 8. Decision record and boundaries

- **Round 1.** Trace source and existing tests in all three repositories. Flag material differences from the Scout before Q&A. That read-only review found the newer multi-repository intersection, setup detection and independent dry runs. No live deployment or model was exercised.
- **Round 2.** Use `repository_criteria` and `task_criteria`, independent optional thresholds, dynamic fallback, independent nodes and persistent explicit decisions. Label repository-specific unconditional guidance. Prioritize required guidance and warn while launching.
- **Round 3.** Use 32 entries, 32 KiB per response and 64 KiB shared. Label conditional guidance too. Review yes and no in groups where checkboxes work. The initial retirement choice for descriptive facts was narrowed by Round 4. Fail the build if the latest stable content cannot be fetched, verified or read.
- **Round 4.** Keep flat `.agents/repo-facts.json` for its consumers and save reviewed decisions separately in `.agents/guidance-decisions.json`. Use the same collector at setup and every configured dispatch. Include root inventory, compact component map, structured signals and reviewed description. Direct prompt inclusion is unchanged.
- **Round 5 and subsequent clarification.** The user confirmed that all available evidence should inform one match probability for each unassessed node. Apply the configured threshold directly. This supersedes the proposed separate sufficiency check in revision 3.
- **Supersession.** For this integration these decisions replace folder-based selection, parent gating, repository-only overrides of task conditions, expiring human decisions, shared-only selector delivery and manual release pins. The generic setup nudge and legacy contracts remain separate. Phase 4 retires setup's legacy flat-facts step and the proposed 45-day `verified_at` expiry, leaves every existing `.agents/repo-facts.json` byte for byte and still read by the gatherer and `route_skills`, and records this in setup documentation (Jordan's decisions D2 and D4 of 2026-12-21, which win over any earlier wording). Only `.agents/guidance-decisions.json` owns the reviewed guidance description.
- **Revision 4.** Supersedes revision 2’s summary-only fallback and nested replacement of flat facts. Retains setup precomputation, bounded dispatch checks and the batching feasibility gate.
- **Round 6 and subsequent discussion.** Prioritize repeat use and clients without setup. Drop the single-user 20-concurrent-cold-task scenario. Its two open items, measurement timing and the acceptance standard for ten simultaneous cold repositories, are closed by Jordan's 2026-12-21 decision: performance measurement does not gate shipping this feature and will be addressed later. Phase 3 still records its synthetic numbers, without a pass bar (section 4.3).
- **Round 7 and revision 5.** Supersede revision 4’s mandatory remote call and process-only reuse. Keep inferred results and release-bound text locally for up to 72 hours from assessment, regardless of evidence edits. Honor setup first. Retain completed results and resume with backoff. The user dropped server-side invalidation, so there is no reset interval to choose.
- **Revision 6 follow-up.** The operator chose phased implementation across Mission Control, shared-agentic-context-mcp and shared-agentic-context after approval of the root design. This replaces revision 5’s undecided follow-up. Prepare a dependency graph and review the full phase bundle before scheduling. Measurement timing and the cold-load acceptance standard were left open here and are now closed by the Round 6 decision above: performance does not gate shipping and is addressed later.
- **Reconciliation with the standards plans (Jordan, 2026-12-21 and 2026-12-22).** These decisions win over earlier wording in this section.
  - IDs are folder paths, worked out by the build. Nobody types them. A renamed folder is a new node, and setup asks again. There is no rename history.
  - A saved choice for an ID that is gone stays in the file with a warning. Setup removes it only after confirmation. A newer setup review ends the local snapshot.
  - Nobody uses version 1. Update it in place, build no compatibility work and delete the old code in Phase 3. This replaces the compatibility order and legacy rollback of earlier revisions. The preview flag stays, beside the manifest's opt-in setting.
  - Phase 1 merged with slashless IDs and aliases. Phase 1b corrects it.
  - One hand-tagged release, v1.0.0, carries the new format. The standards work follows as `[minor]` releases on the same index. `standards:` is allowed on curated and global nodes. `get_guidance` replies carry no standards.
  - All 48 scaffolds are rewritten in the breaking change.
- **Still to confirm.** Deepak, who owns the server and the `get_guidance` spec, agrees to the content format, the tool changes and the removal of `match` before the v1.0.0 tag. Nigel confirms the release markers.
- **Evidence baseline.** Reverified on 2026-12-21 UTC against Mission Control `131f5b150` (`src/server/shaping/overlap.ts`, line 10), shared-agentic-context-mcp `481e6ba` (`app/content/match.py`, line 3, `app/guidance/engine.py`, lines 221 and 264, and `tests/test_baked_content.py`, line 31) and shared-agentic-context `d0e47c5` (`content-profile.json`, lines 9 and 32). These observations describe those commits only.
- **Inventory evidence.** Section 4.1 uses the three-checkout inventory in workflow evidence `5743f1c40057932a`, artifact `txt_1b2c28f0e175e81331d9771406a77c3e`. The 2026-12-21 UTC recheck used `git ls-tree -rz --name-only <commit>` for each revision above. Count paths with at most three components, then count those starting with `test/` or `e2e/` within that set.
- **Scope of estimates.** The proposed field schema, safety bounds, compatibility order and allocation priorities are engineering recommendations for this review. No implementation or deployment is included.