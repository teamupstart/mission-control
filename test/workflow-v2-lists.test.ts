import assert from "node:assert/strict";
import { test } from "node:test";
import { V2_CARD_CHOICES } from "../src/shared/workflow-v2/cards.ts";
import { V2_DOORS } from "../src/shared/workflow-v2/doors.ts";
import {
  V2_CARD_KINDS, V2_EVIDENCE_KINDS, V2_MEMBER_KINDS, V2_MESSAGE_KINDS, V2_MESSAGE_STATES, V2_RESULT_OUTCOMES,
  V2_RESULT_STATES, V2_ROUND_STARTERS, V2_RUN_RESULTS, V2_RUN_STATES, V2_TIMED_WAITS, V2_UNTIMED_WAITS,
} from "../src/shared/workflow-v2/lists.ts";

// V2 stays small by keeping these lists short. A new entry is a decision of the plan, not of a
// fix: change docs/plans/workflows-v2/phased-plan.md, section 5.2, in the same pull request.
test("Workflows V2's closed lists hold exactly what the plan names", () => {
  assert.deepEqual([...V2_RUN_STATES], ["working", "judging", "step", "asking", "finished", "stopped"]);
  assert.deepEqual([...V2_RUN_RESULTS], ["passed", "passed_with_notes", "accepted", "not_reviewed"]);
  assert.deepEqual([...V2_CARD_KINDS], ["rounds_used_up", "judge_limit", "no_judge", "command_cant_run", "no_pull_request"]);
  assert.deepEqual([...V2_CARD_CHOICES], [
    "rounds_5", "rounds_15", "accept", "stop", "switch_off", "continue", "try_again", "skip", "ask_again", "close",
  ]);
  assert.deepEqual([...V2_MESSAGE_KINDS], ["findings", "reminder", "continue", "instructions", "step", "step_reminder"]);
  assert.deepEqual([...V2_MESSAGE_STATES], ["waiting", "sending", "sent", "unsure", "preview"]);
  assert.deepEqual([...V2_TIMED_WAITS], [
    "session_work", "session_question", "session_wait", "session_blocker", "failed_turn", "conversation_too_long", "copy",
    "command", "judge", "message", "step", "github", "no_session", "card",
  ]);
  assert.deepEqual([...V2_UNTIMED_WAITS], ["manual_start", "preview_delivery", "session_paused", "session_unseen"]);
  assert.deepEqual([...V2_ROUND_STARTERS], ["session", "operator", "mission_control"]);
  assert.deepEqual([...V2_MEMBER_KINDS], ["judge", "command", "step"]);
  assert.deepEqual([...V2_RESULT_STATES], ["running", "retry", "asking", "done"]);
  assert.deepEqual([...V2_RESULT_OUTCOMES], ["passed", "failed", "skipped"]);
  assert.deepEqual([...V2_EVIDENCE_KINDS], ["image", "text", "command"]);
});

test("a closed door says what to do instead, in one or two sentences", () => {
  assert.deepEqual(Object.keys(V2_DOORS), [
    "publishCommand", "publishStep", "taskLaunch", "localPlan", "ensemble", "pullRequestWriting", "move", "sleep",
    "claudeCodeDispatch", "dashboardLists",
  ]);
  for (const sentence of Object.values(V2_DOORS)) if (sentence !== null) assert.match(sentence, /^[A-Z].*\.$/);
});
