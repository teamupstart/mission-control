# Achievements

Achievements give Mission Control users goals to reach by using the app. Each unlock gets a short congratulation, and the achievements together raise the user's Mission Control level from 0 to 4.

- **Source spec:** the Claude Doc "Feature request: Achievements" (rev 14, read 2026-12-05), imported here as the source of truth. Its adopted decisions are requirements; where the operator amended one during the grill rounds below, the amendment wins and is marked.
- **UI:** the approved UI component plan, `docs/plans/achievements-ui/plan.md` (managed plan `achievements-ui`, revision 2), with direction **C, Career track**. Its chosen mockup is `/Users/jordanmance/.mission-control/worktree-pools/mission-control-b5174d00f600a624/35/mission-control/docs/mockups/achievements/career-track.html` (git-ignored; it exists only there). No requirement depends on it: this plan and the UI plan are the specification, and the screenshots attached to pull request #2025 are the durable visual reference.
- **Repository read at:** `main` at `c577157b3` plus the two achievements-ui plan commits, 2026-12-05.
- **Phasing:** this plan owns all phasing, backend and UI together (UI plan decision 14). The phases live beside this file.

The set does two jobs:

- **Discovery.** A visible locked achievement tells a user that a feature exists and how to try it.
- **Progress.** Ladders and levels reward real outcomes, such as merged pull requests and wider use of agents.

## Scope

In scope: the catalogue, the unlock rules, the levels, tracking and backfill, the rules for when a celebration may play, and every UI surface in the achievements-ui plan.

Out of scope:

- Sharing a level or achievement outside the app, now or later.
- User-made or plugin achievements.
- Streaks and other time-based achievements.
- Promoting the Achievements flag to default-on and later retiring it. Those are the normal flag lifecycle pull requests that follow this plan. This plan builds the off switch's setting so promotion only changes the flag's stage and shows the switch.

## Decisions

### Adopted in the source spec (settled by voice on 2026-12-05)

| Area | Decision |
| --- | --- |
| Catalogue source | A fixed built-in catalogue ships with the app and grows in later releases. No user-made or plugin achievements. |
| Groups | Four: first-time per task kind, discovery, ladders, craft. |
| Shipping a PR | A pull request opened from a Mission Control session that merges. Unmerged PRs and work merged outside Mission Control do not count. |
| Ladders | Count-based achievements are tiered ladders. Each tier is its own unlock with its own congratulations. |
| Ladder subjects | PRs shipped, tasks completed, plans approved, questions answered, ensembles run, and different repositories shipped to. Never tokens spent or lines of code. |
| Craft group | Rewards good practice. Nothing that discourages agents from asking questions. |
| Streaks | None. No time-based achievements. |
| Visibility | No secret achievements. Every locked achievement shows exactly how to unlock it. |
| Preview-flagged features | An achievement for a feature behind a preview flag appears only while that flag is on (amended for Voice, see R2). |
| Past history | Counts when achievements are turned on. Anything derivable from existing records unlocks quietly, with one summary instead of a flood of congratulations. |
| Automation | **Amended (R2, option B).** Outcome achievements count however they came about. Dispatches count whoever made them. "You did it" applies only where an existing record already names who acted. |
| Demo mode and tours | Nothing done in demo mode or inside a guided tour unlocks or counts. One achievement exists for finishing any tour. |
| Permanence | Unlocks are never revoked, even if a PR is reverted or history is cleaned up. |
| Privacy | Achievement data stays on the machine and is kept out of Mission Control's telemetry. |
| Agents | **Amended (R2).** Agents see nothing about achievements in prompts, tools, skills or instructions. The one exception is the `mission_settings` listing of the Achievements flag and its setting rows: the off switch, the chime, and the glyph's title-bar visibility row that every optional title-bar item publishes. |
| Delivery | Celebrations stay inside the app, with no macOS notification. During Away mode they wait and appear in the return digest. |
| Voice | A celebration never overlaps a spoken voice response or an active push-to-talk. It waits until both are clear. |
| Sound | An unlock plays its own short chime, distinct from the voice routing chime. A setting turns it off. |
| Levels | A Mission Control level from 0 to 4, based on Steve Yegge's original eight levels. A level is earned by specific achievements, not by a count of unlocks. |
| Level-up | A bigger celebration than an ordinary unlock, under the same in-app and voice rules. |
| Flag and off switch | Ships behind its own preview flag. Once default-on, a setting turns achievements off completely while tracking continues quietly. |

### Settled in this task's grill rounds and first review (2026-12-05 and 2026-12-06)

| # | Question | Operator's answer |
| --- | --- | --- |
| R1 | Sharing | No sharing in v1. "No sharing ever, there is no intent to share." |
| R1 | Level names | Keep Newcomer, Solo, Squad, Fleet, Orchestrator. |
| R1 + chat | Level gates | Rewritten by the operator; see Levels below. |
| R1 | Three at once / Ten at once | Every working session counts, however it was dispatched. |
| R1 + chat | Ladder thresholds | Accept the draft tiers, with PRs shipped extended: 1, 10, 50, 100, 250, 500, 1,000, 2,500, 5,000. |
| R1 | Tier 1 overlaps | Separate unlocks with separate rules; when both unlock from one event they arrive as one celebration. |
| R1 | Craft as ladders | One-off in v1; ladders may come later. Five more craft achievements were picked in R2. |
| R1 | Phase tasks and autopilot | Enable every phase task for backlog autopilot. |
| R1 | Phase task effort | High. Every phase task uses agent `claude`, model `claude-opus-5-5`. |
| R2 + chat | Hands-on attribution | Option B: every dispatch counts; keep "you did it" only where a record already names the actor (Answered, Reviewer, Read the report, Line by line); Call sign counts only a call sign you set yourself. No new system-wide actor stamp. |
| R2 | Missing or pruned history | Count those achievements only from the day achievements turn on, and have the backfill summary say so. |
| R2 | Voice achievements while Voice is off | Show them untagged; the how-to text says to turn on Voice first. No level depends on them. |
| R2 | `mission_settings` | Allow the flag and setting rows there; keep everything else hidden from agents. |
| R2 | Extra craft | Stack landed, Plan to production, Lesson learned, Back to green, Not a nit. |
| Chat | Level 2 recurring mission | One you created counts; it need not have run. |
| Chat | Level 4 timing | Ten working sessions, a session holding a control grant, and a running resident, all at the same moment. The running resident need not be your custom one. |
| Chat | Standing orders | Moves from level 4 to level 3. |
| Chat | Backfill and the level cap | Accepted: concurrency counts only live, so backfill alone reaches level 1 at most. "There is no need for a summary" explaining the cap. |
| R3 | Reading of "no need for a summary" (first review, 2026-12-06) | Keep the one-time backfill summary and its line about what counts from today; do not explain the level cap. |
| R3 | After this plan is finalized | Create phased implementation plan. |

### UI decisions (binding, from the achievements-ui plan)

Direction C, Career track, opened from a ✦ glyph in the title bar's tools cluster. The glyph carries no level, count or dot and is an optional title-bar item with its own checkbox in Settings > Display > Title bar. The page is `#/achievements`; a View link carries the item (`#/achievements?item=line-by-line`) so the item glows once. Settings live in a new Achievements category. A level-up may be a centred dismissible dialog; an ordinary unlock is a ribbon that never interrupts. Unlocks arriving together are one celebration led by the biggest (level, then tier, then one-off). Nothing celebrates during Away mode; unlocks become lines in the "While you were away" card. Emblems are monochrome glyphs drawn from skin tokens. Copy is plain and warm. The level display shows only Yegge's levels 5 to 8. While the Achievements flag is off nothing renders: no glyph, route, Settings category, palette entry or celebration. All five skins are verified. Every UI surface gets a Playwright spec.

## Levels

Level 0 is everyone's start. Levels 1 to 4 line up with Yegge's levels 5 to 8, the four about coding agents. A level is earned when **every** gating achievement for it is unlocked, and levels are earned in order.

| Level | Name | Yegge | Gating achievements |
| --- | --- | --- | --- |
| 0 | Newcomer | Below level 5 | None. Everyone starts here. |
| 1 | Solo | 5: one CLI agent, YOLO | First ship |
| 2 | Squad | 6: about 3 to 5 agents in parallel | Three at once, PRs shipped tier 50, On the calendar |
| 3 | Fleet | 7: 10 or more agents, managed by hand | Ten at once, PRs shipped tier 250, Standing orders |
| 4 | Orchestrator | 8: building your own orchestrator | Command deck, Your own resident, Workflow author |

No gate depends on a preview flag: recurring missions, residents, workflows and session control have no flag on current `main` (session control's flag is retired, so it is always on).

## Catalogue

39 one-off achievements and 6 ladders with 36 tiers, 75 unlocks in all. "Start" says whether an achievement can unlock from existing records when achievements are first turned on (**Backfill**), or counts only from that day (**Live**).

### First time per task kind (8)

Outcome rules: automation-dispatched tasks count.

| Achievement | Unlocks when | Start | Notes |
| --- | --- | --- | --- |
| First ship | A pull request from a ship task merges. | Backfill | Gates level 1. |
| First fix | A pull request from a bugfix task merges. | Backfill | |
| First plan | A plan task's plan is approved. | Backfill | |
| First scout | A scout task finishes with its report in the archive. | Backfill | |
| First chat | A chat task is completed. | Backfill | |
| First document | A pull request from a document task merges. | Backfill | |
| First resident | A resident is launched from a resident profile. | Backfill | |
| First pipeline | A pipeline task finishes. | Backfill | Shown only while the pipeline integration is offered (`CONDUCTOR_INTEGRATION_ENABLED`, currently off, so hidden). |

### Discovery (23)

Each teaches one feature; its locked text says how to try it.

| Achievement | Unlocks when | Start | Notes |
| --- | --- | --- | --- |
| Tour guide | You finish any guided tour (its last step, not Exit). | Live | Actions inside a tour count for nothing else. |
| Three at once | Three sessions are working at the same moment. | Live | Gates level 2. Any dispatcher. |
| Ten at once | Ten sessions are working at the same moment. | Live | Gates level 3. Any dispatcher. |
| Command deck | At one moment: ten sessions working, a session holding an approved control grant over other sessions, and a resident session running. | Live | Gates level 4. New. |
| Shelved for later | A task that waited in the backlog is later dispatched. | Live | Any dispatcher. |
| Bring your own work | A task source files its first backlog item. | Backfill | |
| Reviewer | You approve or request changes on a diff or plan an agent pushed for review. | Backfill | Only reviews the record says you resolved. |
| Answered | You answer an agent's question card. | Backfill | Foreman's answers do not count. |
| Read the report | You mark an agent report read, or reply to it. | Backfill | |
| Unstuck | You act on a Stuck row in the inbox. | Live | |
| Call sign | You give a session a call sign yourself. | Live | Not the one given automatically at dispatch. Untagged; while Voice is off its how-to says to turn Voice on. |
| Speak up | A message you spoke is routed to an agent. | Backfill | Untagged; Voice note as above. |
| Line by line | You send a line comment from the files viewer. | Live | |
| Second opinion | You send one of Foreman's drafted answers. | Live | |
| Workflow author | You publish a workflow you made, and a run of it completes. | Backfill | Gates level 4. Completed runs older than 30 days are pruned, so only recent runs backfill. |
| Ensemble conductor | An ensemble run completes. | Backfill | |
| On the calendar | You create a recurring mission. | Backfill | Gates level 2. New. |
| Standing orders | A recurring mission or backlog autopilot dispatches a task whose pull request merges. | Backfill (recurring missions); Live (autopilot) | Gates level 3. |
| Your own resident | You create a resident profile of your own (not a built-in one). | Backfill | Gates level 4. New. |
| Trusted hands | A repository you trusted for YOLO merges a pull request by YOLO. | Backfill | |
| Away and back | You return from Away mode and open the digest. | Live | |
| Equipped | A skill is switched on in Settings. | Live | |
| Archivist | You publish an inbox report as a scout. | Backfill | |

### Ladders (6 ladders, 36 tiers)

Outcome rules: automation counts. Every tier is its own unlock. All ladders backfill.

| Ladder | Counts | Tiers |
| --- | --- | --- |
| PRs shipped | Merged pull requests opened from Mission Control sessions | 1, 10, 50, 100, 250, 500, 1,000, 2,500, 5,000 |
| Tasks completed | Tasks of any kind that reach done | 1, 10, 50, 100, 500, 1,000 |
| Plans approved | Plans you approved | 1, 10, 50, 100, 500 |
| Questions answered | Question cards answered, by hand, voice or Foreman | 1, 10, 50, 100, 500, 1,000 |
| Ensembles run | Ensemble runs that complete | 1, 5, 10, 25, 50 |
| Repositories shipped to | Different repositories with at least one shipped PR | 1, 3, 5, 10, 25 |

### Craft (8)

One-off achievements that reward good practice. None penalises an agent for asking.

| Achievement | Unlocks when | Start |
| --- | --- | --- |
| Clean bill | The GitHub Inspector passes a pull request on its first review. | Live |
| Green first time | CI passes on a pull request's first push. | Live |
| Right first time | A plan is approved with no revisions. | Backfill |
| Stack landed | Every pull request in a stacked chain merges. | Backfill |
| Plan to production | Every phase task of a phased plan merges. | Backfill |
| Lesson learned | You approve a memory from a retro. | Live |
| Back to green | CI fails on a pull request, the agent fixes it, and it merges. | Live |
| Not a nit | The Inspector finishes reviewing a pull request without raising a single comment. | Live |

## Tracking and celebration rules

The daemon owns tracking as the only SQLite writer. It evaluates unlocks from records and events it already has, plus a few new signals listed below.

**What counts**

- **Outcomes** (first-time, ladders, craft, Standing orders, Trusted hands, Ensemble conductor) count however they came about.
- **"You did it"** applies only where a record names the actor: a review resolved by you (not Foreman), a report you read, a line comment you wrote, a call sign you set. Everything else counts whoever acted.
- **Excluded contexts.** A demo daemon (started with `MISSION_DEMO_SCENARIO_DIR`) tracks nothing. A tour's own work, labelled `tour-demo`, never counts. While the browser reports a guided tour in progress, no hands-on achievement unlocks except Tour guide, and no celebration plays in any dashboard window. Ladders and outcomes of the operator's real work still count meanwhile, because that work was not done inside the tour.
- **Gated features.** An achievement whose feature is behind a preview flag, or an integration that is not offered, is hidden while unavailable, and no level depends on it. Progress made meanwhile still counts when it appears. Voice achievements are the exception: always shown, untagged.
- **Permanence.** An unlock is never revoked. A reverted PR, a deleted task or pruned history leaves it in place.

**Turning it on**

- **Backfill.** When the Achievements flag is first on, every Backfill achievement and ladder tier derivable from existing records unlocks at once, quietly. The operator gets one summary, such as "You've already earned 21 achievements and reached level 1, Solo", naming the achievements that count only from today. It does not explain the level cap. An achievement source added in a later release backfills the same way the first time it runs, with its own summary; a backfill that finds nothing shows none.
- **Live only.** The Live achievements above start counting from enable.
- **Off switch.** After the preview, a setting turns achievements off. Tracking carries on quietly; turning them back on shows unlocks earned meanwhile in one summary.

**Celebrating**

- **In the app only.** No macOS notification, ever.
- **Never over voice.** A celebration waits while a spoken reply is playing (`voice_state` speech job `speaking`) or push-to-talk is held (`mode === "push-to-talk"`), then plays when both are clear.
- **Away mode.** Unlocks wait and appear as lines in the "While you were away" card; a level reached is the highlighted lead line. No celebration follows.
- **Chime.** Each celebration plays one short chime distinct from the voice routing chime, with a setting to turn it off.
- **Level-up.** A centred dismissible dialog. Several unlocks arriving together are one celebration led by the biggest: a level, then a tier, then a one-off.

**Privacy and agents**

- Achievement data lives in the local state database and is never sent through telemetry: no telemetry catalog entry, no experience ingress call caused by an achievements surface (the page, its Settings category and its palette row are exempt from the visit and action records every other surface sends), and every new mutating route listed in the telemetry action exclusions.
- No agent prompt, standing instruction, MCP tool or skill mentions achievements. The `mission_settings` listing of the flag and its setting rows (off switch, chime, glyph visibility) is the operator-approved exception.

## What current `main` provides

Verified on 2026-12-05 against the repository; the phase files cite exact files and lines.

- **Merged PRs** are durable per task and repository (`task_work_episode_bindings`, `historical_task_work_episode_bindings`, `work_episode_prs`, `work_episode_sibling_prs`), joined to `tasks.kind`. Deleting a task removes its rows, which permanence tolerates.
- **Who acted** is recorded only in places: `reviews.resolved_by`, `reports.read_by`, `file_comment_messages.author`, `operator_request_deliveries.channel`, `foreman_episodes.sent_by`. Dispatch, completion and call signs carry no actor; Foreman calls the same routes as the dashboard. Option B needs no new actor stamp; Call sign needs only the route that sets an explicit call sign to report it.
- **Pruned or absent history:** workflow runs (30 days), Foreman episodes (30 days), file comments (24 hours after their session ends), Stuck-row actions, Away returns, skill toggles, tour completion (browser state only), CI results (never stored), Inspector review history (current state only), and session working intervals (embedded sessions are not logged).
- **Live state:** session `working` state and changes flow through the registry's `session_upsert` events; control grants are live per session in `src/server/session-control.ts`; resident runs are in `resident_runs`.
- **Demo mode** is a separate daemon with its own state home, detectable only through `MISSION_DEMO_SCENARIO_DIR`. Tour work carries the `tour-demo` label; whether a tour is running is known only to the browser (`activeTour` in `src/web/App.tsx`).
- **Voice hold signals** are daemon state pushed as `voice_state`: the speech job's `speaking` state and `mode === "push-to-talk"`. `pushToTalkSession` means push-to-talk is configured, not held; the UI plan's note is corrected here.
- **Away digest** is built in the daemon (`src/server/away/watcher.ts`, `src/shared/away-buffer.ts`) and its lines are plain strings, so a highlighted lead line and an "Open achievements" link need a structured line.
- **Voice** is still behind the `voice` preview flag; the Inbox features are always on; the pipeline integration is the compile-time constant `CONDUCTOR_INTEGRATION_ENABLED = false`.
- **Repository contracts:** a preview flag in `src/shared/feature-flag-registry.ts` and `docs/feature-flags.md`; the setting onboarding contract in `CONTRIBUTING.md` (control entry, owner descriptor, `docs/session-settings-inventory.md`); new tables created in `migrate()` in `src/server/db.ts` with a schema version bump; `ServerEvent` in `src/shared/types.ts` handled exhaustively in `src/web/useEventStream.ts`; mutating routes listed in `src/shared/telemetry-sources/action-exclusions.ts`.

## How it flows

```mermaid
flowchart LR
  R["Existing records<br/>tasks, PRs, reviews, reports, runs"] --> T["Achievement tracker<br/>(daemon)"]
  E["Live events<br/>session_upsert, merges, reviews, CI, control grants"] --> T
  B["Browser signals<br/>tour running, tour finished"] --> T
  T --> S[("achievements tables")]
  T -->|"achievements event"| Q["Celebration queue<br/>(browser)"]
  T -->|"away: digest lines"| A["While you were away card"]
  V["voice_state<br/>speaking, push-to-talk"] --> Q
  Q --> U["Ribbon / Level-up / Summary"]
  S --> P["#/achievements page"]
```

The daemon decides what unlocked and when; the browser decides only when a celebration may play, holding it for voice. During Away mode the daemon sends unlocks to the digest instead, so no celebration is queued.

## Phasing

The operator chose a phased implementation on the first review. `phased-plan.md` beside this file holds the sizing, the dependency graph, the cross-phase contracts and the phase-to-task map; each `phase-<n>-<slug>.md` is one implementation and merge unit.
