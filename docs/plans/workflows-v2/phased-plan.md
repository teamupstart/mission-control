# Workflows V2: phases

This is the index for building [Workflows V2](plan.md). The plan says what V2 does and why. This file says which phase builds what, in which order, and what the phases must agree on. Each phase is one task and one pull request in this repository, and has its own file.

## 1. Where this comes from

- **Source:** [plan.md](plan.md), with your 32 answers in its section 20.
- **Your answers about this split:** create a phased plan, write the phases for making V2 the default and deleting V1 now, and hold those tasks in the backlog.
- **Facts** were read from the code on December 29, 2026, not tested by running it, and checked again on `main` at `3b7c28885`. Files are named by path and symbol, not line number, because this code changes daily.

## 2. What the code showed

These came up while checking the plan against the code. The plan's section 18 lists the corrections to the plan itself. These are the rest.

| What I found | How it is settled | Phase |
|---|---|---:|
| Refusing Foreman's completion claim makes it repeat a paid model check every few seconds, and would strand tasks you unbound on purpose | Foreman stops before the model check for V2 sessions. A task whose V2 workflow never got bound gets one Ship it? card | 1, 2 |
| Workflow names are unique across the whole Library, so a V2 copy couldn't keep its name | Names are compared within one engine, archived ones included | 1 |
| Inbox cards have no number field, can be hidden while a run waits, close with their session, and type their answer into it | V2's cards offer fixed amounts, can't be dismissed, stay open, and answer the run | 2 |
| The Board and session panels load V1's run details, and a finished V2 run would open on V1's page | They link to a small V2 page from phase 2 on | 2, 7 |
| Every picker would list V2 workflows, unlabeled, as soon as one exists | The dashboard doesn't get them until phase 7 | 2, 7 |
| The pull request skill reports a blocker when it is refused | V2 always answers it | 2, 5 |
| Claude Code dispatch and `mctl` find workflows by name, so a V1 and V2 pair would clash | V2 names get "(V2)" there | 6 |

## 3. Size, and why twelve phases

My estimate is about 20,000 to 26,500 lines without tests, and about 108,000 lines deleted at the end. That counts new code, changed callers and code that moves. It is too much for one task, so the question is where to cut.

| Phase | Lines without tests | Why it isn't part of its neighbor |
|---:|---:|---|
| 1 | 1,600 to 2,200 | It touches about 25 parts of the app and changes nothing. Mixed with a new engine, a slip in V1 would be hard to see |
| 2 | 3,500 to 4,500 | The smallest slice that does something: submit, review, repair, pass |
| 3 | 2,000 to 3,000 | Everything that makes a run recover alone. It needs a working loop to test against, and a review of its own |
| 4 | 1,500 to 2,000 | Commands and their processes. Nothing in phase 5 or 7 needs them |
| 5 | 2,000 to 2,500 | Lets tasks use V2, up to the pull request |
| 6 | about 1,200 | Ten small, unrelated integrations. Next to phase 5 they would hide its risky part |
| 7 | 3,000 to 4,000 | Screens only. Can be built beside 4, 5 and 6 |
| 8 | 1,200 to 1,500 | The built-in workflows need Commands, steps and screens first |
| 9 | 1,500 to 2,000 | Sharing works alone and can go in any time after 7 |
| 10 to 12 | 150 to 300, 500 to 800, and 1,500 to 2,500 besides the deletion | Each waits for its own go-ahead, and the [flag rules](../../feature-flags.md#three-pull-requests-per-flag) need a release with V2 on by default before the flag can go |

## 4. Phases and order

| # | Phase | Needs | You get | Task |
|---:|---|---|---|---|
| 1 | [Shared ground](phase-1-shared-ground.md) | Planning pull request | Nothing visible. Every caller asks one router | Ready |
| 2 | [One loop, end to end](phase-2-one-loop.md) | 1 | With the flag on, you can bind a V2 workflow to a running session through the API and have it reviewed, repaired and passed | Ready |
| 3 | [It runs itself](phase-3-runs-itself.md) | 2 | Quiet sessions, provider outages, restarts and lost messages no longer need you | Ready |
| 4 | [Commands and Local Inspector](phase-4-commands.md) | 3 | Tests, lint, CodeRabbit and Local Inspector in V2 workflows | Ready |
| 5 | [Steps, pull requests and tasks](phase-5-steps-and-tasks.md) | 3 | A task goes from dispatch to an open pull request on V2 | Ready |
| 6 | [The rest of Mission Control](phase-6-integrations.md) | 5 | Local plans, ensembles, missions, hibernation, Claude Code and agent tools work with V2 | Ready |
| 7 | [Screens](phase-7-screens.md) | 3 | V2 in the Library, builder, pickers and Runs | Ready |
| 8 | [Built-ins and the default switch](phase-8-builtins-and-default.md) | 4, 6, 7 | All six built-in workflows, Copy to V2, and the switch. V2 is ready for daily use | Ready |
| 9 | [Sharing](phase-9-sharing.md) | 7 | Export and import | Ready |
| 10 | [Default for everyone](phase-10-default-for-everyone.md) | 8, 9 | V2 is on by default, with a way back | Held |
| 11 | [Move everyone over](phase-11-move-over.md) | 10 | Every V1 workflow copied, no new V1 runs | Held |
| 12 | [Delete V1](phase-12-delete-v1.md) | 11 | One engine | Held |

```mermaid
flowchart LR
  P[Planning PR] --> 1 --> 2 --> 3
  3 --> 4 & 5 & 7
  5 --> 6
  4 & 6 & 7 --> 8
  7 --> 9
  8 & 9 --> 10 --> 11 --> 12
```

- **Can run at the same time:** 4, 5 and 7. After that, 6 with 4 and 7, and 9 with 4, 5, 6 and 8. They can merge in any order.
- **Ready** means backlog autopilot may start the task once everything it needs has merged. **Held** means autopilot is off for it: it waits until you start it or switch autopilot back on.
- Tasks with anything on screen run on Claude Opus 5.6. That is all of them except 1.
- Merge often. The longer a phase stays open, the more V1 has moved under it.

## 5. Contracts

Later phases may add to these. They don't rename or remove anything without updating this file and every phase that uses it.

### 5.1 The port

Both engines implement it. Phase 1 writes it with V1's adapter, and phase 2 writes V2's side, all of it.

```ts
// src/server/workflow-engines/port.ts
interface WorkflowEnginePort {
  readonly engine: "v1" | "v2";
  start(): void;
  stop(): Promise<void>;
  hasInFlightWork(): boolean;

  // by workflow
  facts(workflowId: string): WorkflowFacts | null;
  launchBlock(workflowId: string, launch?: WorkflowLaunchTarget): WorkflowLaunchBlock | null;

  // by binding
  bind(input: CreateWorkflowBinding): WorkflowRuntimeMutation<WorkflowBinding>;
  updateBinding(id: string, input: UpdateWorkflowBinding): WorkflowRuntimeMutation<WorkflowBinding>;
  unbind(id: string): WorkflowRuntimeMutation<WorkflowBinding>;
  bindings(): WorkflowBinding[];
  bindingSummaries(): WorkflowBindingSummary[];
  checkout(bindingId: string): string | null;

  // by conversation
  ownership(noteKey: string): WorkflowOwnership | null;
  planOwner(of: { sessionId: string } | { taskId: string }): PlanPublicationContext;
  assignmentBlock(workflowId: string | null, session: Session): string | null;
  claimCompletion(sessionId: string, claim: WorkflowCompletionClaim): Promise<WorkflowCompletionClaimResult>;
  stageEvidence(sessionId: string, input: SubmitWorkflowEvidence): Promise<WorkflowStagedEvidenceList>;
  registeredEvidence(sessionId: string): Promise<WorkflowSessionEvidenceList | null>;
  ownsLastPrompt(prompt: DeliveredPromptRef): boolean;
  reset(noteKey: string, mode: "check" | "apply"): string | null;
  readonly move: WorkflowMovePort;
  readonly pullRequests: WorkflowPullRequestPort;

  // by run or pull request
  runs(filter?: { noteKey?: string; sessionId?: string }): WorkflowRunSummary[];
  submittedSessions(): { sessionId: string; submittedAt: number }[];
  repeatOffenders(): WorkflowRunRepeatOffender[];   // for away alerts
  cancel(runId: string, requestId: string): WorkflowRuntimeMutation<WorkflowRunSummary>;
  mergeGate(prKey: string): Promise<WorkflowGateStanding>;
}

interface WorkflowFacts {
  engine: "v1" | "v2"; name: string; versionId: string | null; archived: boolean;
  acceptsEvidence: boolean; opensPullRequest: boolean; needsLiveDelivery: boolean;
}
interface WorkflowOwnership {
  engine: "v1" | "v2"; bindingId: string; workflowId: string; workflowVersionId: string;
  triggerMode: WorkflowTriggerMode; state: "active" | "paused" | "orphaned";
  acceptsEvidence: boolean;
  ownSkillIds: string[];   // skills the workflow's own steps run
}
/** Continue in terminal, and waking a hibernated session. */
interface WorkflowMovePort {
  pinned(noteKey: string): PinnedBinding[];
  unchanged(noteKey: string, pinned: PinnedBinding[]): boolean;
  messageInFlight(noteKey: string): boolean;
  beforeMove(noteKey: string): Promise<void>;
  /** Runs in the caller's transaction. Returns what to publish after it commits. */
  move(from: ConversationRef, to: Session, pinned?: PinnedBinding[]): () => void;
  abandon(pinned: PinnedBinding[]): void;
}
/** Behind get_pull_request_writing, the policy route and the edit hook. V1 forwards to today's code. */
interface WorkflowPullRequestPort {
  read(session: Session, input: PullRequestWritingRead): Promise<PullRequestWritingReadResult>;
  createProblem(session: Session, repoSlot: string, version?: string): string | null;
  editProblem(session: Session, edit: PullRequestEdit): Promise<string | null>;
}
type WorkflowLaunchTarget = { agent: AgentType; repoRoot: string | null };
type ConversationRef = { sessionId: string; noteKey: string };
type PinnedBinding = { engine: "v1" | "v2"; bindingId: string; revision: string };
type DeliveredPromptRef = { runId: string; sessionId: string; episodeId: string; promptedAt: number; promptRevision: number | null };
```

Types not shown here exist today, or take the shape of the route or function they stand for. `triggerMode` keeps V1's stored values: `foreman_complete` means automatic start, although V2 doesn't use Foreman.

**Who answers.** A workflow id goes to that workflow's engine, and a run or binding id to the engine that has it. A question about a conversation goes to the engine that owns it, else to the engine of the workflow its task names, else to V1. Lists are joined, and for a merge either engine saying "wait" is enough.

### 5.2 The closed lists

Phase 2 declares all of them in `src/shared/workflow-v2/lists.ts`, including the entries later phases use, and a test holds each list.

| List | Entries | First used in |
|---|---|---|
| States | `working`, `judging`, `step`, `asking`, `finished`, `stopped` | 2, `step` in 5 |
| Results | `passed`, `passed_with_notes`, `accepted`, `not_reviewed` | 2, `not_reviewed` in 3 |
| Cards | `rounds_used_up`, `judge_limit`, `no_judge`, `command_cant_run`, `no_pull_request` | 2, 2, 3, 4, 5 |
| Messages | `findings`, `reminder`, `continue`, `instructions`, `step`, `step_reminder` | 2, 3, 3, 5, 5, 5 |
| Waits | One for each row of the plan's section 5, and its four waits without a timer | 2 to 5 |

### 5.3 Stage members

`decide` starts whatever is due and reads what comes back. It knows nothing about judges, Commands or steps. Phase 2 writes the interface, the judge, and `decide` for all outcomes below, tested with fake members. Phases 4 and 5 add files under `members/` and don't edit `decide`.

```ts
// src/server/workflows-v2/members/member.ts
interface StageMember {
  readonly kind: "judge" | "command" | "step";
  /** Returns at once. The outcome is written to the member's row in workflow2_results. */
  start(row: ResultRow, round: RoundContext): void;
  /** Runs on every sweep while the row is open, and once after a restart. */
  check(row: ResultRow, round: RoundContext): void;
  cancel(row: ResultRow): Promise<void>;
}
type MemberOutcome =
  | { is: "passed"; note?: string }
  | { is: "failed"; summary: string; findings: Finding[] }
  | { is: "skipped"; note: string; tell?: "no_pull_request" }   // tell: also file this card
  | { is: "retry"; at: number; error: string }
  | { is: "ask"; card: "command_cant_run"; reason: string };
```

### 5.4 Run details

`GET /api/workflows-v2/runs/:id` returns one object, `WorkflowV2RunDetails` in `src/shared/workflow-v2/details.ts`. Phase 2 declares every field. A field is empty until its phase fills it. Screens ask the daemon for nothing else, except evidence files, a round's diff and a Command's full output, which come from phase 2's `GET /api/workflows-v2/runs/:id/files/:key`.

| Field | Holds |
|---|---|
| `summary` | V1's `WorkflowRunSummary` with `engine: "v2"` |
| `state`, `result`, `sentence`, `waiting` | The state, its result, one plain sentence, and what the run waits for with the time that ends it |
| `stages` | The workflow's stages with each member's latest result, judge limit and on or off |
| `rounds` | For each round: who started it, summary, request, the copy and base per repository, and every result |
| `findings`, `evidence`, `messages`, `notes`, `pullRequests`, `events` | What the run page lists |
| `card` | The open card, if there is one |
| `actions` | The buttons that work right now. A screen draws a button only when the daemon lists it, so a button and its behavior can come from different phases |

### 5.5 Doors that open one phase at a time

Until its phase merges, each door answers in one plain sentence and changes nothing. Each is one line in `src/shared/workflow-v2/doors.ts`, which the server and the pickers both read.

| Door | Closed by | Opened by |
|---|---:|---:|
| Publishing a V2 workflow that contains a Command | 2 | 4 |
| Publishing a V2 workflow that contains a step | 2 | 5 |
| Giving a task a V2 workflow (`launchBlock`). Binding a running session by hand works from phase 2 | 2 | 5 |
| The same for local plans and ensembles | 5 | 6 |
| Pull request writing. Until then a V2 session gets the answer of one without a workflow | 2 | 5 |
| Continue in terminal, and sleep, for a session V2 owns | 2 | 6 |
| V2 workflows in Claude Code dispatch and `mctl` | 2 | 6 |
| V2 workflows in the dashboard's lists. The Registry leaves them out | 2 | 7 |

### 5.6 Names

| Thing | Name |
|---|---|
| Folders | `src/server/workflows-v2/`, `src/shared/workflow-v2/`, `src/web/workflows-v2/`, `src/server/workflow-engines/` |
| Flag | `workflows-v2`, a preview that Enable all doesn't turn on |
| Tables and routes | As in the plan's section 11 |
| Ids of V2 bindings and runs | `v2-<uuid>`, so a link alone says which engine it belongs to |
| Copies in Git | `refs/mission-control/workflows-v2/` |
| Built-in workflow ids | `builtin-workflow-v2:<name>`, versions `@<n>` |
| Where only text fits (native pickers, Claude Code, `mctl`) | "Name (V2)", from `workflowDisplayName` in `src/shared/workflow-v2/label.ts`. Phase 2 writes it |
| All of V2's waiting times | `src/server/workflows-v2/times.ts`. One environment variable, `MISSION_WORKFLOWS_V2_TIME_SCALE`, shortens them all for browser tests |

### 5.7 Rules for every phase

- **The flag** gates creating, copying, importing and picking V2 workflows. It never gates a run that exists. Each phase tests its part with the flag off and on.
- **Judge prompts** carry each Persona's guidance word for word and accept V1's verdict JSON, so the fake Claude in `e2e/fixtures/` keeps working.
- **Database changes** stay in phases 1 and 2, so 4 to 9 can merge in any order. Phase 2 creates every column they need. If one is still missing, add it with `addColumn` and the next schema version.
- **Commands to run:** the tests you touched, `npm run typecheck`, `npm run lint`, `npm run konsistent`, and `npm run build` with `npm run smoke` when the build changes. Named browser specs run locally after a build. The full suites run in CI.
- **Trying it for real** means a build of the branch with its own `MISSION_HOME` and `MISSION_PORT`. Never restart or change the Mission Control that runs your session.
- **Docs** change in the phase that changes the behavior. `docs/workflows-v2.md` starts in phase 2.

## 6. Who builds what

Every part of the plan has one phase that builds it.

| Plan section | Phase |
|---|---|
| 2 Rules | The closed lists: 2. The rest binds every phase |
| 3.1 States, `decide`, restarts | 2 |
| 3.2 Starting a round | `submit_work`, evidence, manual start, preview delivery: 2. Quiet sessions, the reminder, submitting for a session, failed turns: 3. Launch text, Gather evidence: 5 |
| 3.3 The copy | 2. When it fails: 3 |
| 3.4 Commands, CodeRabbit | 4 |
| 3.5 Judges | 2. Retries, outages, the switch to Codex: 3. Local Inspector: 4 |
| 3.6 Findings | 2. Sending again: 3 |
| 3.7 Limits, accepting the work | 2 |
| 3.8 Steps, the pull request | 5 |
| 3.9 Finishing | Results, Review again: 2. Replaced sessions, 24 hours: 3. Open pull request, early merge: 5 |
| 4 Cards, 6 Messages | As in section 5.2. Foreman keeping quiet: 2 |
| 5 Waits | A session, a judge, a copy, a message, no session: 3. A Command: 4. A step, GitHub: 5 |
| 7 Settings | What a run uses: 2, for Commands 4. The builder: 7. The default switch: 8 |
| 8 Sharing | 9 |
| 9 Screens | The small run page: 2. Its Command part: 4. Its step part: 5. Copy to V2, Settings: 8. Export, Import: 9. Everything else: 7 |
| 10.1, 10.2 One Library, one place to ask | 1. V2's side of the port: 2. Pull request writing: 5. Moving a session: 6 |
| 10.3 The rest of Mission Control | Foreman, auto-merge, reset, cleanup, shutdown, the task's request, model cost: 2. The two Command tools: 4. Task completion, which evidence tool applies: 5. Settings backups: the format 1, a full restore 8. Everything else: 6 |
| 10.4 Keeping V2 small | 2 |
| 11 Data | `engine` and `copied_from`: 1. The seven tables: 2 |
| 12 Built-ins, flag, default | The flag: 2. Everything else: 8 |
| 14 Testing | Each phase tests its own work. Random order and the replay file: 3, with 4 and 5 adding their causes and 8 closing the file. Comparing verdicts: 8 |
| 15 Default, moving over, deleting V1 | 10, 11, 12 |
| 17 Open questions | SQL views: 1. Copy speed, judges opening files: 2. Usage limits in a terminal: 3. CodeRabbit: 4. Personas: 8 |

Your 32 answers have their phase in the last column of the plan's section 20. Where it names more than one, the split is the one above.

## 7. The final check

Phase 8 is the last one before daily use. It checks everything together once, with real agents:

1. A task of each kind goes from dispatch to its end on V2 without a click: an open pull request, or a published local plan. One of them changes two repositories.
2. Meanwhile, merge `main`, amend a commit, delete an evidence file, and stop the daemon during a judge, a Command and a step. Every run still finishes.
3. One run uses up its rounds. Its card works, and no pull request appears before it is answered.
4. A V1 workflow runs as before.

This spends real model calls, so phase 8 asks in the inbox first. Phases 9 to 12 each repeat the part they change: an imported workflow, a new install, an upgraded copy of this machine's database, and that copy without V1.

## 8. Audit

Checked after each phase was written, and again over all twelve.

- Every section of the plan and each of your answers has a phase (section 6).
- Only phases 1, 2 and 12 change the database schema.
- Phases that can be open together meet only where each adds its own piece: files in `members/`, sections of the run page, rows of the replay file, lines in the publish check, buttons in the Library, and parts of `docs/workflows-v2.md`.
- Names, columns, cards and messages are declared once, in section 5 or in phase 2. Later phases only use them.
- After every merge Mission Control works. A door that isn't open yet says so (section 5.5), and V1 runs as before.
- Section 10 of each phase file says what changed while it was written, and why.
