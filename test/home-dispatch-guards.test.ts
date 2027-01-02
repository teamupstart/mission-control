// Guards 2 and 3 of the headless-mode plan (4.2): headless mode never touches the existing
// Focus feature. Guard 1 (a home-dispatched task keeps the dashboard's runtime) needs a started
// task, so it lives in `home-dispatch-drafts.test.ts`, where a confirmed draft starts one.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import test from "node:test";

const root = fileURLToPath(new URL("..", import.meta.url));
const {
  "POST /voice/listener/endpoint": pauseCheck,
  "POST /voice/listener/form-activity": formActivity,
  "POST /voice/listener/form-coverage": formCoverage,
  "POST /api/voice/forms": formExchange,
  "PUT /api/voice/conversation": conversation,
  "POST /api/voice/conversation/question/cancel": cancelQuestion,
  "GET /api/tours/voice-practice/preferences": practicePreferences,
  "POST /api/workflow-runs/:id/cancel-and-publish": cancelAndPublish,
  "POST /api/workflow-runs/:id/skip-stage": skipStage,
  "POST /api/workflow-runs/:id/waive-inspector": waiveInspector,
  "GET /api/worktrees/inbox-cleanup/cases": cleanupCases,
  "GET /api/worktrees/inbox-cleanup/force-choices": cleanupForceChoices,
  "GET /api/worktrees/inbox-cleanup/history": cleanupHistory,
  "GET /api/worktrees/inbox-cleanup/operations/:id": cleanupReceipt,
  "POST /api/worktrees/inbox-cleanup/cancel": cleanupCancel,
  "POST /api/worktrees/inbox-cleanup/preview": cleanupPreview,
  "POST /api/worktrees/inbox-cleanup/recheck": cleanupRecheck,
  "POST /api/worktrees/inbox-cleanup/retry": cleanupRetry,
  "POST /api/worktrees/inbox-cleanup/snooze": cleanupSnooze,
  "POST /api/worktrees/inbox-cleanup/execute": cleanupExecute,
  "POST /api/task-sources/:id/sync/resolve": bulkSyncResolve,
  "POST /mcp/work-streams/create": createWorkStream,
  "POST /mcp/work-streams/move-tasks": moveTasksToWorkStream,
  "POST /mcp/cost/report": costReport,
  "POST /api/tasks/:id/close-hibernated": closeHibernated,
  ...oracle
} = JSON.parse(readFileSync(join(root, "test/fixtures/route-surface.json"), "utf8")) as Record<string, string>;

test("guard 2: the route oracle's Focus and terminal entries are the ones `main` recorded", () => {
  // Copied from `main`'s oracle before headless mode. Changing one is a Focus change and must
  // be a deliberate edit of this table, not a side effect of regenerating the oracle.
  const recorded: Record<string, string> = {
    "GET /api/terminal-targets": "200 fields{targets}",
    "GET /api/terminals/config": "200 {\"externalSessions\":false,\"multiplexerTerminal\":{\"cmux\":null,\"herdr\":null,\"herdr-app\":null,\"tmux\":null}}",
    "POST /api/sessions/:id/focus": "404 {\"error\":\"no such session\"}",
    "PUT /api/terminals/config": "400 {\"error\":\"[\\n  {\\n    \\\"code\\\": \\\"custom\\\",\\n    \\\"path\\\": [],\\n    \\\"message\\\": \\\"empty config update\\\"\\n  }\\n]\"}",
  };
  // A voice focus ("focus Steve") shares only the word: its request routes are voice routes, gated
  // by the `voice` flag, and the digest below records them. They are not the terminal Focus feature.
  // Send /remote-control (`POST /api/sessions/:id/remote-control/terminal`) shares only the word
  // too: it types a command into a terminal session, and the digest below records it.
  const current = Object.fromEntries(Object.entries(oracle).filter(([key]) => /focus|terminal/i.test(key) && !key.includes("/dispatch/")
    && !key.includes("/api/voice/focus-requests/") && !key.includes("/remote-control/")));
  assert.deepEqual(current, recorded);
});

test("guard 2: the regenerated oracle adds /dispatch entries and changes no other entry", () => {
  const isDispatch = (key: string) => key.split(" ")[1]?.startsWith("/dispatch/") === true;
  const dispatch = Object.keys(oracle).filter(isDispatch);
  // 17 (with `GET /dispatch/sessions` and its live form `GET /dispatch/sessions/stream`), plus editable intent's GET and POST /dispatch/tasks/:taskId/intent, its
  // POST /dispatch/tasks/:taskId/intent-stop-asking and POST /dispatch/tasks/:taskId/adopt-intent, and
  // `GET /dispatch/catalog/:name` for `mctl get`, and `GET /dispatch/residents/profile-defaults` and
  // `POST /dispatch/residents/profiles` for `mctl resident create`,
  // `GET /dispatch/open-targets` and `GET /dispatch/open-acks/:nonce` for `mctl open`, and `POST /dispatch/run` and `GET /dispatch/runs/:taskId` for `mctl run`,
  // and `GET /dispatch/runs/:taskId/events` for `mctl run --watch`.
  // The two routes of `mctl complete` and `mctl kill` (`GET /dispatch/sessions/:id/end-plan` and
  // `POST /dispatch/sessions/:id/end`).
  // `GET /dispatch/residents/profiles` and `POST /dispatch/residents/profiles/:id/launch` for `mctl resident ls` and `start`.
  // `GET /dispatch/workers/:workerSessionId/launch-context` for a headless dispatcher reading a worker's launch context.
  // `GET /dispatch/launch-context` for `mctl describe` and `get_launch_context`.
  // `POST /dispatch/run-task` for the operator MCP tool `run_task`.
  // `POST /dispatch/workflow-fixes` for running a fix a blocked workflow run offers in the inbox.
  // `GET /dispatch/workflow-runs` and `GET /dispatch/workflow-runs/:id` for the workflow band above the Claude Code prompt.
  // `GET /dispatch/retros` for the retro band above the Claude Code prompt.
  // `POST /dispatch/repo-setup` for a choice pressed on the Claude Code agent setup row (`docs/repo-setup.md`),
  // and `POST /dispatch/repo-setup/pending` for the one read after a registration answered `repoSetupPending`.
  assert.equal(dispatch.length, 46);
  for (const key of dispatch) assert.match(oracle[key]!, /^404 /, `${key} is disabled in the oracle's default build`);
  // Pin the recovery routes independently so the digest still checks every pre-existing route.
  assert.equal(cancelAndPublish, '409 {"code":"feature_disabled","error":"Workflow attention is disabled."}');
  assert.equal(skipStage, '503 {"error":"Workflow manager unavailable"}');
  assert.equal(waiveInspector, '403 {"error":"Only the operator dashboard can waive an Inspector review."}');
  assert.equal(cleanupCases, '404 {"error":"Cleanup inspection is disabled"}');
  assert.equal(cleanupForceChoices, '404 {"error":"Cleanup recovery disabled"}');
  assert.equal(cleanupHistory, '404 {"error":"Cleanup recovery disabled"}');
  assert.equal(cleanupReceipt, '404 {"error":"Cleanup recovery disabled"}');
  assert.equal(cleanupCancel, '403 {"error":"forbidden"}');
  assert.equal(cleanupPreview, '403 {"error":"forbidden"}');
  assert.equal(cleanupRecheck, '403 {"error":"forbidden"}');
  assert.equal(cleanupRetry, '403 {"error":"forbidden"}');
  assert.equal(cleanupSnooze, '403 {"error":"forbidden"}');
  assert.equal(cleanupExecute, '403 {"error":"forbidden"}');
  assert.match(bulkSyncResolve ?? "", /^400 \{"error":.*invalid_value.*choice.*reviews/);
  assert.equal(createWorkStream, '401 {"error":"unauthorized"}');
  assert.equal(moveTasksToWorkStream, '401 {"error":"unauthorized"}');
  assert.equal(costReport, '401 {"error":"unauthorized"}');
  assert.match(closeHibernated ?? "", /^400 \{"error":.*invalid_value.*done.*cancelled.*status.*hibernatedAt/);
  // Pin the capture, form, conversation and practice routes so the historical digest still checks all other routes.
  const voiceDisabled = '404 {"error":"This feature is disabled.","feature":"voice"}';
  assert.equal(pauseCheck, voiceDisabled, "POST /voice/listener/endpoint");
  assert.equal(formActivity, voiceDisabled, "POST /voice/listener/form-activity");
  assert.equal(formCoverage, voiceDisabled, "POST /voice/listener/form-coverage");
  assert.equal(formExchange, voiceDisabled, "POST /api/voice/forms");
  assert.equal(conversation, voiceDisabled, "PUT /api/voice/conversation");
  assert.equal(cancelQuestion, voiceDisabled, "POST /api/voice/conversation/question/cancel");
  assert.equal(practicePreferences, '200 {"listeningMode":"always-on","playback":true}', "Voice-off practice exposes only the two saved choices");
  // The entries outside /dispatch include the 418 `main` records, plus the four flag-gated routes
  // of task shaping (the three /api/shaping routes, refreshed when one last changed, and
  // `GET /api/tasks/:id/shaping`), the three flag-gated session control request routes
  // (`POST /mcp/session-control/requests`, its `GET .../:requestId/wait`, and the dashboard's
  // `POST .../requests/:requestId/decline`), the async-input lifecycle routes
  // `POST /mcp/questions/list` and `POST /mcp/questions/:id/withdraw`, the three routes of
  // a session awaiting a background process (the flag-gated `POST /mcp/awaiting`, and
  // `POST /mcp/awaiting/clear` and the dashboard's `POST /api/sessions/:id/awaiting/clear`,
  // which stay open so a wait can always end), the four flag-gated agent report routes
  // (`POST /mcp/reports`, `POST /api/reports/:id/opened`, `POST /api/reports/:id/read` and
  // `GET /api/sessions/:id/reports`), the two flag-gated report answer routes
  // (`POST /api/reports/:id/reply` and `POST /api/reports/:id/follow-up`), the two flag-gated
  // report document routes (`GET /api/reports/:id/document` and `POST /api/reports/:id/publish`),
  // the Stuck row's flag-gated `POST /api/sessions/:id/inbox-message`, and the report lookup
  // `GET /api/reports/:id`, hashed key-sorted. Any added, removed
  // or changed non-dispatch entry changes the digest, so a route change outside /dispatch must
  // be a deliberate edit of this value, never a side effect of regenerating the oracle. Last
  // edited for task hibernation's two operator routes, `POST /api/sessions/:id/hibernate` and
  // `POST /api/tasks/:id/resume`, and for `GET /api/shipping/config` reporting
  // `codeRabbitAutoResolve: true`, CodeRabbit follow-up's new shipped default, and then for
  // task shaping's `GET /api/tasks/:id/shaping`, which answers 404 with its flag off, and then for
  // the agent report routes, which answer 404 with the `inbox` flag off, and then for the report
  // reply and follow-up routes, which answer 404 with it off too, then for
  // `GET /api/reviews/:id`, the earlier version a revised plan form links to, then for the Stuck
  // row's `POST /api/sessions/:id/inbox-message`, which answers 403 with the `inbox` flag off, and
  // then for the report document and Publish as scout routes, which answer 404 with it off, and
  // then for `GET /api/reports/:id` and `GET /api/ui/config` reporting the "What notifies you"
  // switches in `alerts`, all on. The recurring-mission MCP routes add GET/POST /mcp/schedules
  // and POST /mcp/schedules/preview, all answering 401 without a daemon token. Voice addressing's
  // eight routes (`GET` and `PUT /api/voice/config`, `POST /api/voice/mute`,
  // `POST /voice/listener/hello`, `POST /voice/shell-report`, the speech model's `POST` and
  // `DELETE /api/voice/model/download` and the input devices' `GET /api/voice/devices`) answer 404
  // with the `voice` flag off, and `POST /api/setup/install`'s refusal names the new
  // `voice-previews`, `voice-model` and `voice-microphone` ids. `GET /api/setup/checks` is
  // unchanged, and what voice adds to `GET /api/ui/config` is withheld with the flag off. Then
  // report noise controls' seven flag-gated routes (`GET /mcp/reports/guidance`, `GET` and `PUT
  // /api/reports/guidance`, `GET` and `POST /api/reports/mutes`, `DELETE
  // /api/reports/mutes/:authorKey` and `POST /api/reports/read-all`), which answer 404 with the
  // `inbox` flag off.
  // `POST /api/sessions/:id/inbox-message` then opened to the `idle-stalled` flag as well, so its
  // 403 with both flags off names both previews.
  // GET and PUT /api/agent-environment both answer 404 with the preview off.
  // The six utterance, card action and Recently heard routes answer 404 with the voice preview off,
  // as do GET /voice/listener/directive and the dashboard's PUT /api/voice/indicators.
  // The macOS Terminal backend extends enum validation for Pipeline console, Pipeline install, and Setup install.
  // The listener's verified model lookup, GET /api/voice/model, answers 404 with the voice preview off.
  // Voice also gates GET, PUT and DELETE /api/voice/decision-key and POST /api/voice/config/provider-intent.
  // PUT /api/voice/confirmation and GET /api/voice/tasks/:id/follow-up both return 404 with Voice off.
  // PUT /api/voice/open-cards also returns 404 with Voice off.
  // The five speech routes for supervision, audio, playback events, Stop and audition also return 404 with Voice off.
  // Persona repository access adds the grant update and per-run repository query audit routes.
  // GET /api/voice/mute and POST /api/voice/hotkey-recording answer 404 with the voice preview off.
  // The synthesis model adds gated POST and DELETE /api/voice/speech/model/download.
  // Form submit refusal and inbox action claim and completion return 404 with Voice off.
  // The listener reports speech onset and completion through one additional voice-gated route.
  // Session settings adds the MCP entry point, the operator access pair and the skin refresh read.
  // Foreman's guarded POST /api/sessions/:id/queue/wrapup/drain returns 404 for a missing session.
  // GET /api/inspector/config now includes localReview: false with the Local Inspector preview off.
  // Typed settings adds PATCH /api/workflows/config for field-scoped policy saves.
  // POST /voice/listener/transcript also returns 404 with the voice preview off.
  // GET /api/ui/config's default body gains `residentCardNameStyles: []` (no new route).
  // Repository Index and Task Sources views carry config revisions for conditional writes.
  // A Task Sources replacement without a revision now answers 400.
  // PATCH /api/pipelines/config accepts only the Engineer runtime.
  // GET and PUT /api/workflows/config report `autoTrustRepos: true`, the auto-trust setting's default.
  // Shaper sign-in adds POST /api/shaping/sign-in, POST /api/shaping/sign-out and
  // GET /api/shaping/sign-in/callback, which answer 404 with task-shaping off.
  // GET /api/ui/config's default body gains `callSignCardStyle: "subtitle"` (no new route).
  // Inspector review recovery adds GET and POST /api/inspector/review-allowance.
  // GET /api/ui/config's default body gains `idleBandHidden: false` (no new route).
  // Headless setup adds GET /api/headless/setup and POST /api/headless/setup/{shim,step,run}, which answer 404 with `headless-mode` off.
  // Spoken replies gates GET /api/voice/speakers and PUT /api/voice/speakers/mute.
  // Retiring 23 preview flags opened every route they gated: the report, report guidance and
  // mute routes, POST /mcp/awaiting, the session control request routes, GET and PUT
  // /api/agent-environment, POST /api/sessions/:id/hibernate and the Stuck row's
  // POST /api/sessions/:id/inbox-message no longer answer 403 or 404 with a preview off.
  // The signed spoken_reply tool adds the preview-gated POST /mcp/spoken-reply route.
  // The tray adds GET /api/report/counts and advertises its counts capability in GET /api/health.
  // Workflow config GET and PUT include the effective retention mode and its 30-day default.
  // POST /api/usage/automation accepts workflow:persona in its spend role enum.
  // POST /voice/listener/onset-check returns 404 with Voice off.
  // Managed session history adds the list, end, and resume routes.
  // GET /api/health reports `liveRun: "unbounded"` when no live duration is configured.
  // Storage adds GET /api/storage/reconciles for the local walk history.
  // Recovery diffs add POST /api/recovery-items/:id/restore, which refuses a request that is not
  // a trusted loopback JSON request with 403 before reading its body.
  // Workflow decisions add the session decision-history read and the operator recording route.
  // Inbox rules add GET and POST /api/attention/snoozes and DELETE /api/attention/snoozes/:itemId,
  // which answer 404 with `inbox-title-bar` off, and GET /api/ui/config's default body gains
  // `inbox.categories` (all on) and `inboxCategoriesSeeded: false`. Guarded checkout return adds
  // POST /api/managed-episodes/:id/return, which refuses a request that is not a trusted loopback
  // JSON request with 403.
  // The daemon's Inbox figures advertise `inbox-figures` in GET /api/health (no new route).
  // POST /api/setup/install's invalid-input response lists the Factory Droid CLI and key check IDs.
  // The heard log adds DELETE /api/voice/heard/log, which answers 404 with Voice off.
  // Achievements add GET /api/achievements, which answers 404 with `achievements` off, and
  // GET /api/ui/config's default body gains `achievementsEnabled: true` and `achievementsChime: true`.
  // The tour window adds POST /api/achievements/tour, which answers 404 with `achievements` off.
  // Celebrations add POST /api/achievements/batches/:id/ack and POST /api/achievements/digest/ack,
  // which answer 404 with `achievements` off.
  // Gemini Phase 1 adds `gemini` defaults to GET /api/foreman/config, GET /api/harnesses/advisor,
  // and GET /api/harnesses/config, and lists `gemini-cli` in POST /api/setup/install's schema error.
  // Gemini Phase 2 makes the embedded runtime Gemini's default: GET /api/harnesses/config's
  // default body reports `sessionRuntime.gemini: "sdk"` (no new route).
  // Gemini Phase 4 adds `geminiTransport` to GET /api/llm/config and GET /api/llm/status, an
  // `available` flag and the Gemini row to the status's `runners`, and lists `gemini` in
  // POST /api/foreman/planner/health's runner enum error (no new route).
  // Voice focus adds POST /api/voice/focus-requests/:id/claim and /complete, which answer 404 with Voice off.
  // Gemini Phase 3 lists `gemini-mcp-trust` in POST /api/setup/install's and
  // POST /api/setup/service's schema errors (no new route).
  // Leftover checkouts add GET /api/worktrees/leftovers, which answers 404 with
  // `leftover-checkouts` off.
  // The outcome ledger adds GET /api/outcomes, GET /api/outcomes/:id and GET /api/lessons, which
  // answer 404 with `outcome-ledger` off.
  // Retro reporting adds POST /mcp/retros/outcome, which answers 404 with `outcome-ledger` off.
  // `mctl trust` adds POST /api/workflows/trust, which answers 401 without the daemon token.
  // Recurring missions add GET /api/schedules/archived, POST /api/schedules/:id/{unarchive,delete}
  // and the MCP-token aliases POST /mcp/schedules/:id/{set-enabled,archive}.
  // Voice practice adds POST /api/tours/voice-practice/start and POST /api/voice/practice/utterance,
  // which answer 404 with Voice off, and POST /api/tours/voice-practice/stop, which is not gated;
  // GET /api/ui/config's default body lists `voice-practice` in `announcedTours`.
  // Gemini on Antigravity Phase 1 lists `agy-cli` and `agy-auth` in POST /api/setup/install's
  // schema error (no new route).
  // Gemini Antigravity MCP trust appends `agy-mcp-trust` to POST /api/setup/install's and
  // POST /api/setup/service's schema errors (no new route; gated by `gemini-integration`).
  // The listener's open-dictation and discarded-hold reports add POST /voice/listener/dictation and
  // POST /voice/listener/dropped, which answer 404 with Voice off.
  // Editable intent adds GET and PUT /api/sessions/:id/intent and PUT
  // /api/tasks/:id/intent-stop-asking, which answer 404 with `editable-intent` off, and the session
  // tools' POST /mcp/intent/read and POST /mcp/intent/propose, which answer 401 without a token.
  // Its fleet-wide list adds GET /api/intent-changes, which answers 404 with `editable-intent` off.
  // Held spoken replies add GET and DELETE /api/voice/held and POST /api/voice/held/{play,stop,read},
  // which answer 404 with Voice off.
  // Voice replies in the inbox add GET /api/voice/replies, GET and POST /api/voice/replies/:id/play,
  // POST /api/voice/replies/:id/read, GET and POST /api/voice/replies/mutes and
  // DELETE /api/voice/replies/mutes/:sourceKey, which answer 404 with Voice off, and
  // GET /api/ui/config's default body adds the `replies` inbox category, on. Answering a Reply adds
  // POST /api/voice/replies/:id/reply and POST /api/voice/replies/:id/follow-up, which answer 404
  // with Voice off.
  // Reserved practice call signs add POST /api/tasks/:id/call-sign/replace, the operator's New call
  // sign for a task that kept Echo or Nova from before, which answers 404 for no such task.
  // Editable intent phase 3 adds POST /api/workflow-runs/:id/adopt-intent, which answers 404 with it off.
  // Foreman's mismatch card adds GET and POST /api/sessions/:id/intent/mismatch, which answer 404
  // with `editable-intent` off, and POST /api/usage/automation accepts foreman:intent-draft.
  // Copilot's docs lookup adds POST /mcp/copilot/docs/search and POST /mcp/copilot/docs/read,
  // which answer 404 with `copilot` off.
  // The bundled setup skill adds a `setup` entry to GET /api/skills's skill list (no new route).
  // Copilot as a system resident adds GET, PUT and DELETE /api/residents/profiles/:id/overrides
  // and GET /api/copilot/status, which answer 503 with no resident service or supervisor.
  // The Copilot console adds POST /api/copilot/restart, which answers 503 with no supervisor, and
  // copilot_show's POST /mcp/copilot/show and POST /api/copilot/show/:requestId, which answer 404
  // with `copilot` off; GET /api/ui/config's default body adds the console's `copilot` layout.
  // Copilot's memory adds GET /api/copilot/learner, POST /api/copilot/feature-use, POST
  // /api/copilot/learner/forget, POST /api/copilot/tips/:ruleId and the MCP routes POST
  // /mcp/copilot/learning, POST /mcp/copilot/learning/read and POST /mcp/copilot/progress, which
  // answer 404 with `copilot` off.
  // Copilot acting adds POST /mcp/copilot/settings (update_copilot_settings), which answers 404
  // with `copilot` off, and POST /mcp/schedules/:id/update (update_schedule), which answers 401
  // without the machine token.
  // Session-scoped skills adds `globalInstall` and `delivery` to GET /api/skills.
  // With Phase 5 the default response lists per-session delivery for Claude, Codex and Pi.
  // GET /api/task-sources/config's default body gains `repositories: []`, what each source's blank
  // Repository field resolves to, for the editor's hint (no new route).
  // Antigravity retires the Gemini MCP trust service from POST /api/setup/service.
  // Pull Request writing adds the operator settings pair and the signed writing and staging tools.
  // The listener's POST /voice/listener/inbox-rewrite answers 404 with Voice off.
  // GET /api/ui/config adds operatorName and the one-time upgrade marker namePromptSeen.
  // PUT /api/ui/name-prompt accepts an answer only while onboarding is pending.
  // POST /api/whats-new/:id/ack refuses unknown cards.
  // Trusted folders adds GET, POST and DELETE /api/trust/folders, which answer 404 with
  // `trusted-folders` off.
  // The Dispatch trust card adds GET and POST /api/trust/repositories, which answer 404 with
  // `trusted-folders` off.
  // The Trust pane's grant changes add POST /api/trust/grants, which answers 404 with
  // `trusted-folders` off.
  // Trust's Mark seen adds POST /api/trust/folders/arrivals/seen, which answers 404 with
  // `trusted-folders` off.
  // The Trusted folders Setup offer adds GET and POST /api/trust/folders/offer, which answer 404
  // with `trusted-folders` off.
  // The background service adds GET /api/service, whose body is host-dependent (fields only), and the
  // POST /api/service/{install,restart,uninstall} routes, which refuse a non-loopback request with 403.
  // Automatic worktree cleanup adds GET /api/worktrees/automatic-cleanup/held, which answers 404
  // with `automatic-worktree-cleanup` off, and POST /api/worktrees/automatic-cleanup/{run,held/:id/restore},
  // which refuse a request that is not a trusted loopback JSON request with 403.
  // Backlog delete source closure adds GET /api/tasks/:id/source-close,
  // POST /api/tasks/:id/delete-with-source-close, and DELETE /api/tasks/:id/source-close, which
  // answer 404 with `backlog-delete-close-source` off.
  // POST /api/whats-new/:id/ack refuses unknown cards; POST /api/whats-new/ack validates batch ids.
  // The voice shell's holders-only message adds POST /voice/shell-holders, which answers 404 with Voice off.
  // The repository clone preview adds GET and PUT /api/repos/clone/config, POST /api/repos/clone/resolve,
  // POST /api/repos/clone, GET /api/repos/clones and POST /api/repos/clones/:id/cancel, which answer 404
  // with `repository-clone` off. `mctl clone` adds POST /api/repos/clone/requests/:requestId/cancel,
  // which cancels by the request id a start carried and answers 404 with `repository-clone` off.
  // The GitHub group in the Repo picker adds GET /api/github/repositories, which answers 404 with
  // `repository-clone` off.
  // Independent voice surface placement adds PUT /api/voice/placements, which answers 404 while
  // `voice` or `voice-surface-placement` is off.
  // Focused Inbox Phase 2 adds DELETE /api/voice/replies/failures/:id, which answers 404 with Voice off.
  // Focused Inbox Phase 3 adds POST /api/voice/replies/read-batch, which answers 404 with Voice off.
  // Focused Inbox Phase 4 adds POST /api/reports/:id/read-with-reply, which answers 404 with `focused-inbox` off.
  const others = Object.entries(oracle).filter(([key]) => !isDispatch(key)).sort(([a], [b]) => (a < b ? -1 : 1));
  // Sitrep history adds GET /api/tasks/sessionless-failures, which answers 404 with its preview off.
  // The unstarted-workflow safety net adds POST /api/sessions/:id/workflow-unstarted/submit and
  // /accept-and-start, which answer 404 with its preview off, and `workflow-unstarted` joins the
  // snooze rules POST /api/attention/snoozes validates. Its automatic start adds GET
  // /api/workflow-unstarted and POST /api/sessions/:id/workflow-unstarted/hold and /claim, which
  // answer 404 with the preview off, and `autoSubmitUnstartedWorkflows` joins GET /api/foreman/config.
  // Agent setup for a repository adds GET and POST /api/repos/setup and GET /api/repos/setup/never,
  // which answer 404 with `repo-setup` off.
  // Actionable worktree cleanup Phase 2 adds POST /api/worktrees/inbox-cleanup, which refuses a
  // request that is not a trusted loopback JSON request with 403.
  // Remote Control adds POST /api/sessions/:id/remote-control and /remote-control/terminal, which
  // answer 404 with `remote-control` off (and 403 without the dashboard's own origin once it is on).
  // Inbox worktree cleanup Q&A (Phase 3) adds POST /api/worktrees/inbox-cleanup/question, which
  // refuses a non-loopback request with 403, and adds the `worktree-cleanup-qa` job to GET /api/llm/status.
  // The Remote Control phone inbox (Phase 5) adds POST /mcp/remote-inbox/list and /answer, which
  // answer 401 without the MCP token.
  // Workflow publication retires POST /mcp/pull-request-draft.
  // Work streams Phase 3 adds POST /mcp/work-streams/list, which answers 401 without the MCP token.
  // Expiring removed worktrees' ignored files adds GET /api/worktrees/automatic-cleanup/ignored-evidence,
  // which answers 404 with `worktree-evidence-cleanup` off, and POST .../acknowledge-legacy-evidence,
  // which refuses a request that is not a trusted loopback JSON request with 403.
  // The cost dashboard adds GET /api/cost/overview, /insights, /spending, /breakdown, /prs, /status and /dashboard,
  // and PUT /api/cost/dashboard, which answer 404 with `cost-dashboard` off.
  // Generic system alerts Phase 1 adds POST /api/system-notifications/:id/{acknowledge,fix,retry},
  // which answer 404 with `system-notifications` off, and `system-alert` joins ATTENTION_SNOOZE_RULES.
  // Copilot daemon environment adds POST /mcp/copilot/environment, which answers 401 without the MCP token.
  // Workflows V2 adds POST /mcp/submit-work, which answers 401 without the MCP token, GET
  // /api/workflows-v2/runs/:id and /runs/:id/files/:key, which answer 503 without its engine, and POST
  // /api/workflows-v2/bindings/:id/start and /runs/:id/{submit,stop,skip-step,rounds,members,feedback}, which
  // validate their bodies.
  // Copying a V1 workflow to V2 adds POST /api/workflows/:id/copy-to-v2, and V2 next to V1 in Settings
  // adds GET /api/workflows/engines. Both answer 503 with no workflow manager. GET and PUT
  // /api/workflows/config report `builtinDefaults`, the workflows new tasks follow, V1's by default.
  // Sharing V2 workflows adds GET /api/workflows/:id/share, which answers 503 without its managers, and
  // POST /api/workflows/import and /import/preview, which validate their bodies.
  // Plugins Phase 1 adds GET and POST /api/plugins, POST /api/plugins/:id/approve, PUT /api/plugins/:id/enabled,
  // DELETE /api/plugins/:id and POST /mcp/plugins, which answer 404 with `plugins` off.
  // Phase 2 adds GET /api/plugins/:id/files/:fingerprint/*, GET /api/plugins/sdk/v1/* and GET, PUT and DELETE
  // /api/plugins/:id/storage/:key, which answer the same.
  // Phase 3 adds GET /api/plugins/:id/folder and POST /load, /check and /back beside it, the same again.
  // Phase 4 adds POST /api/plugins/:id/operations and GET /api/plugins/:id/activity, which answer the same.
  // Phase 5 adds PUT /api/plugins/screens, likewise.
  assert.equal(others.length, 699);
  // `mctl open` adds POST /api/open-ack, the desktop window's acknowledgement of a followed link; it
  // answers 404 with headless mode off.
  // `mctl complete` adds POST /api/sessions/:id/complete-and-close, the one operation behind the Complete
  // dialog's confirm button, which answers 404 for an unknown session.
  // The automation spend validator now lists voice:form-fill among its accepted roles.
  // GET /api/health reports the daemon's live-run state (unbounded by default).
  // `copilot` and `achievements` are on by default, so their routes answer in the default build
  // instead of 404 (no route added or removed).
  // The oracle pins Voice off for stable listener state. GET /api/feature-flags reflects that
  // override. The default-on spoken replies flag exposes the two speaker routes and /mcp/spoken-reply.
  // `trusted-folders` is on by default too, so the trust routes answer in the default build
  // instead of 404, beside the two offer routes it adds.
  // GET /api/health now advertises workflow-evidence-replacements-v1 for explicit proof replacement.
  // Editable intent now reaches the seven dashboard handlers by default, including the Foreman-only mismatch routes.
  // What's new bulk dismissal adds POST /api/whats-new/ack, which validates its batch ids array.
  // Factory registration adds its default fields to GET /api/harnesses/config and the explicit
  // null advisor to GET /api/harnesses/advisor.
  // Focused Inbox adds the preview flag to GET /api/feature-flags and `inbox.writtenDetail` to GET /api/ui/config.
  // Focused Inbox Phase 2 adds DELETE /api/voice/replies/failures/:id (404 with Voice off).
  // Focused Inbox Phase 3 adds POST /api/voice/replies/read-batch (404 with Voice off).
  // Focused Inbox Phase 4 adds POST /api/reports/:id/read-with-reply (404 with focused-inbox off).
  // Disabling the Line by default sets `lineHidden: true` and adds `lineHiddenDefaultApplied: true` in GET /api/ui/config.
  // Promoting storage-ledger, inbox-direct-answers, relayed-goal-amendments, automatic-worktree-cleanup,
  // gemini-integration, display-settings-hub, pull-request-writing, and resident-loop-settings to default-on
  // updates GET /api/feature-flags and the newly default-on routes in the oracle (including GET /api/setup/checks
  // flagsKey after repository-clone joined SETUP_FLAG_INPUTS).
  // The Sign-ins Setup family follows `task-shaping` and `shaper-sign-in`, so both join
  // SETUP_FLAG_INPUTS and GET /api/setup/checks' `flagsKey` gains two characters; GET /api/ui/config's
  // default body gains `shapingSignInReminders: {}` (no new route).
  // The workflow library MCP tool adds POST /mcp/workflow-library, which answers 401 without the token.
  // `repository-clone` is on by default, so its clone, listing and cancel routes answer in the default
  // build instead of 404 (no route added or removed). The oracle runs against a signed-out fake `gh`.
  // GET /api/instructions includes the saved resident instructions in the shared document.
  // Actionable worktree cleanup Phase 2 adds POST /api/worktrees/inbox-cleanup (403 without trusted loopback JSON).
  // Remote Control's two session routes answer 404 with `remote-control` off.
  // Workflow attention adds the 15-minute default for inbox.workflowRuns.stallMinutes to GET /api/ui/config.
  // Inbox worktree cleanup Q&A (Phase 3) adds POST /api/worktrees/inbox-cleanup/question (403 off-loopback)
  // and registers `worktree-cleanup-qa` in GET /api/llm/status under `automatic-worktree-cleanup`.
  // Workflow cards add workflowRuns to GET /api/ui/config and workflow-run to POST /api/attention/snoozes.
  // Dismissing worktree cleanup for a period adds `worktree-cleanup` to the rules POST /api/attention/snoozes lists.
  // Actionable worktree cleanup Phase 4 adds `inbox.categories.worktreeCleanup` (default true) to GET /api/ui/config.
  // The Remote Control phone inbox adds POST /mcp/remote-inbox/list and /answer (401 without the token).
  // Focused Inbox Phase 5 adds `inbox.automaticSummaries: true` to GET /api/ui/config.
  // GET /api/ui/config includes the off default for inbox.workflowRuns.alerts.
  // GET /api/health advertises workflow-text-withdrawals-v1.
  // GET /api/reports/guidance ships the updated default for requested updates and scouts.
  // Herdr Desktop adds `herdr-app` to the multiplexer enums (managed-episode resume, pipeline console and
  // install) and Setup install, `herdr-app-open` to Setup service, and one `flagsKey` character to GET /api/setup/checks.
  // Hiding mode and detailMode by default updates hiddenDisplayItems and hiddenDisplayItemsSeed (4) in GET /api/ui/config.
  // GET /api/health advertises inbox-scout-reports-v1 for direct scout submissions to Inbox.
  // GET /api/inspector/status includes localReviewCapability for Local Inspector readiness.
  // Work streams Phase 3 adds POST /mcp/work-streams/list (401 without the MCP token).
  // The Pi row in GET /api/setup/checks names "the Pi SDK runtime" instead of "Pi's Agent SDK runtime".
  // The check concurrency setting adds `checkConcurrency: 2` to GET and PUT /api/workflows/config.
  // GET /api/health reports `workflowDecisionChannel`, whether the daemon can ask the desktop shell to
  // confirm a workflow decision (false here: the oracle's process was not started by the app).
  // Guidance matching's setup tools add POST /mcp/guidance-setup/read and /save (401 without the MCP token).
  // Focused Inbox is default-on: GET /api/reports/guidance adds `style` and `writtenDetail`, GET
  // /api/llm/status lists `inbox-summary`, and POST /api/reports/:id/read-with-reply answers in the
  // default build instead of 404.
  // Updating Claude's cheap-tier default from claude-haiku-4-5 to claude-haiku-5-5 updates the
  // default model reported in GET /api/foreman/status (triage) and GET /api/llm/status.
  // Recording background jobs adds the eight `job:*` roles to the accepted roles POST /api/usage/automation
  // lists in its 400 body (no new route).
  // The cost dashboard's eight routes answer 404 with their preview off, and resizing the
  // session rail adds `sessionRailWidth: null` to GET /api/ui/config.
  // Generic system alerts Phase 1 adds POST /api/system-notifications/:id/{acknowledge,fix,retry}
  // (404 with `system-notifications` off) and adds `system-alert` to POST /api/attention/snoozes' rules.
  // Phase 2 adds `inbox.categories.systemAlerts: true` and `alerts.notify.systemAlerts: false` to GET /api/ui/config.
  // The Scouts reader layout adds `scoutHeaderCollapsed: false` and `scoutPromptHeight: null` to
  // GET /api/ui/config.
  // Raising the default workflow stall threshold from 15 to 30 minutes updates
  // `inbox.workflowRuns.stallMinutes` to 30 and adds `workflowStallDefaultApplied: true` in GET /api/ui/config.
  // Copilot daemon environment adds POST /mcp/copilot/environment (401 without the MCP token).
  // Promoting eleven preview flags to default-on enables GET/DELETE /api/tasks/:id/source-close,
  // POST /api/tasks/:id/delete-with-source-close, POST /api/task-sources/:id/sync/resolve, and
  // adds `brief` to GET /api/reports/guidance in the default build.
  // The headless shortcuts add GET and PUT /api/headless/keybindings, which answer 404 with headless mode off.
  // Plugins Phase 5 adds PUT /api/plugins/screens, which answers 404 with `plugins` off.
  assert.equal(createHash("sha256").update(JSON.stringify(others)).digest("hex"),
    "6089c286dd2d8c6cadab0e635a539093ee8db5a59ccb6aa26ac59196b0c8f384");
});

function sourceFiles(dir: string): string[] {
  const full = join(root, dir);
  if (!existsSync(full)) return []; // src/mod and src/cli arrive in later phases
  const out: string[] = [];
  for (const entry of readdirSync(full)) {
    const path = join(full, entry);
    if (statSync(path).isDirectory()) out.push(...sourceFiles(relative(root, path)));
    else if (/\.(?:ts|tsx|mts|mjs|js)$/.test(entry)) out.push(path);
  }
  return out;
}

/**
 * `source` with comments blanked, so a comment between import tokens, or a commented-out import,
 * cannot hide or fake one. String literals are copied through untouched, so a `"/*"` in one string
 * and a `"*\/"` in a later one cannot swallow the import between them. Regex literals are not
 * parsed; none of the guarded files needs one before its imports.
 */
function withoutComments(source: string): string {
  let out = "";
  for (let i = 0; i < source.length;) {
    const c = source[i]!;
    const next = source[i + 1];
    if (c === "/" && next === "*") {
      const end = source.indexOf("*/", i + 2);
      i = end < 0 ? source.length : end + 2;
      out += " ";
    } else if (c === "/" && next === "/") {
      while (i < source.length && source[i] !== "\n") i++;
    } else if (c === '"' || c === "'" || c === "`") {
      const start = i++;
      while (i < source.length && source[i] !== c) i += source[i] === "\\" ? 2 : 1;
      i++;
      out += source.slice(start, i);
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

/** Every module specifier a file imports, re-exports or dynamically imports. */
function specifiers(source: string): string[] {
  return [...withoutComments(source).matchAll(/(?:from\s*|import\s*\(\s*|import\s+)["']([^"']+)["']/g)].map((match) => match[1]!);
}

const GUARDED = ["src/mod", "src/cli", "src/server/home-dispatch"];

/** The terminal-import rule: every specifier in `source` that reaches a `terminal` directory. */
export function terminalViolations(source: string): string[] {
  return specifiers(source).filter((specifier) => /(?:^|\/)terminal(?:\/|$)/.test(specifier));
}

/** The actions.ts rule: what `source`, living at `rel`, imports from actions.ts that it may not. */
export function actionsViolations(rel: string, source: string): string[] {
  const out: string[] = [];
  source = withoutComments(source);
  const imports = [...source.matchAll(/import\s+(type\s+)?([^;]*?)\s+from\s+["']([^"']*\/actions\.ts)["']/gs)];
  const reExports = [...source.matchAll(/export\s+[^;]*?from\s+["']([^"']*\/actions\.ts)["']/gs)];
  const dynamic = [...source.matchAll(/import\s*\(\s*["'][^"']*\/actions\.ts["']\s*\)/g)];
  if (reExports.length + dynamic.length > 0) out.push("re-export or dynamic import of actions.ts");
  for (const [, typeOnly, clause] of imports) {
    if (typeOnly) continue;
    if (rel !== "src/server/home-dispatch/chat.ts") out.push(`${rel} imports actions.ts`);
    else if (!/^\{\s*sendText\s*\}$/.test(clause!)) out.push(`imports more than sendText: ${clause}`);
  }
  return out;
}

test("guard 3: nothing headless imports src/server/terminal/", () => {
  for (const file of GUARDED.flatMap(sourceFiles)) {
    assert.deepEqual(terminalViolations(readFileSync(file, "utf8")), [], relative(root, file));
  }
});

test("guard 3: only chat.ts imports from actions.ts, and only sendText", () => {
  for (const file of GUARDED.flatMap(sourceFiles)) {
    assert.deepEqual(actionsViolations(relative(root, file), readFileSync(file, "utf8")), [], relative(root, file));
  }
});

test("guard 3 rejects a violating file and accepts the allowed import", () => {
  const chat = "src/server/home-dispatch/chat.ts";
  assert.deepEqual(terminalViolations(`import { x } from "../terminal/tmux.ts";`), ["../terminal/tmux.ts"]);
  assert.deepEqual(terminalViolations(`await import("../../server/terminal/herdr.ts");`), ["../../server/terminal/herdr.ts"]);
  assert.deepEqual(terminalViolations(`import { z } from "zod";`), []);
  assert.deepEqual(actionsViolations(chat, `import { sendText } from "../actions.ts";`), []);
  assert.equal(actionsViolations(chat, `import { sendText, focus } from "../actions.ts";`).length, 1, "focus beside sendText");
  assert.equal(actionsViolations(chat, `import { raiseThrough } from "../actions.ts";`).length, 1);
  assert.equal(actionsViolations("src/server/home-dispatch/inbox.ts", `import { sendText } from "../actions.ts";`).length, 1, "only chat.ts may import it");
  assert.equal(actionsViolations(chat, `export { focus } from "../actions.ts";`).length, 1, "re-export");
  assert.equal(actionsViolations(chat, `const a = await import("../actions.ts");`).length, 1, "dynamic import");
  assert.deepEqual(actionsViolations("src/mod/x.ts", `import type { Action } from "../actions.ts";`), [], "type-only imports are erased");
  // A comment between the tokens neither hides a violation nor invents one.
  assert.equal(actionsViolations("src/server/home-dispatch/inbox.ts", `import { focus } from /* rationale */ "../actions.ts";`).length, 1, "comment before the specifier");
  assert.equal(actionsViolations(chat, `import { sendText, focus } /* why */ from "../actions.ts";`).length, 1, "comment before from");
  assert.deepEqual(terminalViolations(`import { x } from /* rationale */ "../terminal/tmux.ts";`), ["../terminal/tmux.ts"], "terminal import with a comment");
  assert.deepEqual(terminalViolations(`// import { x } from "../terminal/tmux.ts";`), [], "commented-out import");
  assert.deepEqual(actionsViolations("src/mod/x.ts", `/* import { focus } from "../actions.ts"; */`), [], "block-commented import");
  // Comment markers inside strings do not hide the import between them.
  const quoted = 'const start = "/*";\nimport { focus } from "../actions.ts";\nconst end = "*/";\n';
  assert.equal(actionsViolations("src/mod/x.ts", quoted).length, 1, "import between strings holding comment markers");
  assert.deepEqual(terminalViolations('const a = "/*";\nimport { x } from "../terminal/tmux.ts";\nconst b = "*/";\n'), ["../terminal/tmux.ts"]);
});
