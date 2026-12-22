# One matching rule for task guidance - implementation sequence

[Approved root design](plan.md) · Eight merge units in three repositories, one already merged

**Decision.** Revision 6 approved the root design and selected phased implementation. On 2026-12-22 Jordan approved updating version 1 in place, which removed the compatibility work and changed the order below. Phase names stay the same so links keep working, but they no longer give the order. The root remains authoritative for the detailed limits, examples and human choices.

## Merge order

| Order | Phase | Change owner | Direct merges required | Estimated production lines |
| --- | --- | --- | --- | --- |
| Done | [Phase 1 · Catalog compatibility](phase-1-catalog.md) | shared-agentic-context-mcp | None | Merged as [PR #54](https://github.com/teamupstart/shared-agentic-context-mcp/pull/54) |
| 1 | [Phase 1b · Path IDs](phase-1b-path-ids.md) | shared-agentic-context-mcp | 1 and this plan | 100 to 200 |
| 2 | [Phase 5 · Guidance authoring and migration](phase-5-content.md) | shared-agentic-context | 1b | 450 to 750 |
| 3 | [Phase 3 · Bounded guidance matching](phase-3-selection.md) | shared-agentic-context-mcp | 5, then the `v1.0.0` release | 850 to 1350, plus deletions |
| 4 | [Phase 2 · Verified release builds](phase-2-release.md) | shared-agentic-context-mcp | 3 | 350 to 600 |
| 2 to 4 | [Phase 4 · Shared Gather and setup review](phase-4-setup.md) | mission-control | 1b | 900 to 1400 |
| 5 | [Manifest update](#manifest-update) | shared-agentic-context-mcp | 3 and 4 | Under 100, mostly documentation |
| 6 | [Phase 6 · Cached dispatch and delivery](phase-6-dispatch.md) | mission-control | 2, 4 and the manifest update | 1150 to 1800 |

Phase 4 can run beside Phases 5, 3 and 2 because it needs only the Phase 1b catalog pages. All plan paths live in mission-control. Other checkouts are read-only unless the phase names them as the change owner. Each task produces one reviewable change in its owner.

### Manifest update

The task "Upstart shaper manifests and install guide for the v2 guidance selector" owns this unit. It has no phase file.

- **Change.** Update the existing `docs/mission-control/upstart-shared-context/shaper.json` in place with the opt-in setting and the catalog tool, and update the install guide. Do not add a second manifest. Keep it disabled with a placeholder URL.
- **Why it waits.** Phase 3 sets the tool inputs. Phase 4 adds the opt-in setting, and Mission Control rejects manifest keys it does not know.
- **Done when** Mission Control's manifest parser from Phase 4 accepts the file, the guide covers the preview flag, the opt-in setting, the Test action and rollback, the skill-router and repository-files manifests are unchanged, and the pull request names the final manifest fields for Phase 6.

## Why this order

Estimate **3,800 to 6,100** added or materially changed production lines still to write, excluding tests, guidance prose, deletions and generated data. This assumes reuse of the MCP store, gateway, setup channel, shaper and existing UI. The major uncertainties are safe evidence extraction, transport limits and interrupted assessment. The ranges express scope, not a work quota.

1. **1b first.** The merged reader rejects real node IDs. Every later phase reads or writes them.
2. **5 before 3.** Phase 3 deletes the only code that reads the old content, so the new content must already be published. Publishing it early is safe because pre-prod serves a copy packed in its image.
3. **3 as one change.** The reader, the matcher, the packed content and the deletion of version 1 must agree. Scheduling, probability attribution and bounded continuation also belong together.
4. **2 after 3.** Before Phase 3, a build that picks the newest release would pick v1.0.0 and fail to read it. Build credentials and rollout failures also stay separate from model scheduling.
5. **4 alongside.** Setup needs only catalog pages. This isolates repository writes from the launch path.
6. **6 last.** It joins reuse, prompt allocation and disclosure. Splitting these would permit warm and cold launches to disagree on eligibility, warnings or routed IDs.

## Contract ownership and audit

| Owner | Establishes | Consumers |
| --- | --- | --- |
| 1b | Index format, path IDs and pinned catalog pages | 5, 3, 2 and 4 |
| 5 | Author format, criteria, the build that derives IDs, and release v1.0.0 | 3 and the standards work |
| 3 | `get_guidance` in place, independent thresholds, one probability per repository miss, task scoring, coverage and bounded replies | 2 and 6 |
| 2 | Verified build, default release and all live 72-hour pins | 6 |
| 4 | The preview flag and opt-in setting, reviewed choices and description, the retired flat-facts setup step and its documentation, and sanitized evidence | 6 |
| 6 | User-local 72-hour cache, backoff, repository labels, delivery limits and rollback | Operators |

The approved design replaces folder-name matching, parent gating and the process-only cache for this integration. Setup choices win over inferences. A saved choice belongs to a folder path and never moves to another one. No server invalidation, no extra sufficiency check and no cached task verdict. Keep direct file inclusion, skill routing and other shapers independent.

The standards work follows Phase 5 as `[minor]` releases on the same index. It renames `content/` to `guidance/`, which changes no ID, and adds standards files. The server must learn to read the index's top-level `standards` section before a release contains it, because the reader rejects unknown keys and Phase 2 picks up releases by itself.

## Release and proof

Merge order does not authorize deployment. The content workflow refuses automatic breaking releases, so a person pushes the `v1.0.0` tag right after Phase 5 merges. Until then no later content change can be released. Deepak agrees to the content format and the Phase 3 tool changes before that tag, and Nigel confirms the release markers. After the tag, no new content reaches pre-prod until Phase 3 ships. Merging Phase 3 deploys it to pre-prod. The preview flag from Phase 4 covers Phases 4 and 6 and stays at `preview` when they ship. Making it default-on and then retiring it are later changes. No phase authorizes release credentials, settings changes on GitHub or production operations.

Use the same two-tree fixture throughout. Phase 3 records cold, partial and contention behavior. Phase 6 checks actual client traffic, steady use, rollback and delivery across multiple repositories. Separate stub, CI and live evidence. Jordan decided on 2026-12-21 that performance measurement does not gate shipping this feature and will be addressed later (root section 4.3). Phase 3 still records its synthetic numbers, without a pass bar, and no phase waits on them. Record observed limits for the operator without inferring an SLA or enabling unproven batching.

**Audit result.** The setup path consumes only the versioned catalog and root evidence contract. It neither edits the server nor depends on the selector. The server is tested with fixtures in Phase 1b and with real content from Phase 3. Neither parallel path writes the other’s fixtures. No task can start on an unpublished plan. This index and each phase are proposed implementation guidance subject to verification against the assigned checkout.
