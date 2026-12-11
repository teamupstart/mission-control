/**
 * Bug reports that Foreman's review-artifact classifier must not retire for a ship or bugfix
 * task. Shared by the eligibility table and the prompted-wrapup decision tests, so both
 * completion checks are held to the same text.
 */

/**
 * The verbatim intent of the ship task "Persona review calls on claude-sonnet-5 fail with
 * error_max_turns ...", which finished with about ten changed source files and was retired as
 * "a review artifact rather than a shippable change". `DIRECT_REVIEW_REQUEST` matched its
 * Impact section's line-initial "Review rounds on large changes stop...", and the report names
 * no fix or implement verb for the shipping check to find.
 */
export const PERSONA_REVIEW_BUG_INTENT = [
  "GitHub issue #1966: Persona review calls on claude-sonnet-5 fail with \"error_max_turns ... Reached maximum number of turns (1)\" and are treated as infrastructure failures that exhaust the run",
  "https://github.com/teamupstart/mission-control/issues/1966",
  "",
  "## Details",
  "",
  "## Failed user action",
  "A workflow review round (built-in No-Mistakes Review, persona review step) should return a verdict for every persona. Instead, some persona calls fail, the round retries once, and then the run stops with `persona_infrastructure_exhausted` until someone sends a manual infrastructure retry.",
  "",
  "## Expected",
  "A persona review call returns a verdict. If it cannot, the failure is reported with a cause the operator can act on. A model-behaviour failure (the model used its single allowed turn without producing the verdict) is not presented as an infrastructure outage, and the run is not stopped by it.",
  "",
  "## Observed",
  "In one run, two personas exhausted their attempts, and the saved node-attempt record for both carries the same text:",
  "",
  "`<Persona name> failed: Error: Claude Agent SDK error_max_turns (max_turns): Reached maximum number of turns (1)`",
  "",
  "- 17:47Z: the Slop Filter persona, 1 attempt recorded, event `persona_infrastructure_exhausted`.",
  "- 19:47Z: the Code Risk Reviewer persona, same text, same event.",
  "",
  "In the same run, 8 of 49 model calls failed, all `persona_review` on `claude-sonnet-5` with error code `persona_infrastructure`, zero output bytes, 40-113 s each (input about 345 KB). The failures came from six different personas (slop filter, code risk, code design, documentation, intent conformance, test coverage), so it is not one persona's prompt. A manual infrastructure retry (sent by an automation, request id starting `shepherd-retry-`) restarted the first stoppage 15 minutes later.",
  "",
  "Daemon log counts for `claude-sonnet-5` model calls (one install):",
  "- 2026-12-02: 115 ok, 6 failed (2 `persona_infrastructure`, 4 `persona_parse`).",
  "- 2026-12-03 up to 20:10Z: 120 ok, 21 failed (15 `persona_infrastructure`, 6 `persona_parse`), about 11% of the day's calls.",
  "- The same SDK text also appeared once in a goal runner retry (`transport attempt 1/3 failed ... error_max_turns ... (1)`).",
  "",
  "I only know the error text for the two calls that exhausted their node; for the retried calls the text is not stored in the run record, so I cannot say all 15 had this cause.",
  "",
  "## Impact",
  "Review rounds on large changes stop on a persona failure about 11% of the time on this install, which costs the operator an extra manual retry and a round or more of waiting. The label \"infrastructure\" sends the operator looking at provider or network health when the cause is the call's own turn limit. The retry reuses the same call, which only helps when the model happens to behave differently.",
  "",
  "## Smallest sequence a maintainer can verify",
  "1. Run the built-in review workflow on a change with a large diff (the failing calls had about 345 KB of input) with `claude-sonnet-5` as the persona model.",
  "2. Let all personas run; look at the run's node attempts for `error_max_turns ... (1)` and at the run events for `persona_infrastructure_exhausted`.",
  "3. Count failed `persona_review` calls with error code `persona_infrastructure` against successful ones in the daemon log.",
  "",
  "I have not reproduced this outside the one install.",
  "",
  "## Suspected cause (hypothesis)",
  "The persona runner starts the Claude Agent SDK with a one-turn limit. When the model attempts any extra turn (for example a tool call, or an extended reply that ends in one), the SDK returns `error_max_turns`, and the failure classifier maps that to `persona_infrastructure`. Possible fixes: forbid tools in the persona call so the model cannot spend its turn on them, raise the limit, or classify `error_max_turns` as its own failure (with the text shown in the run) instead of an infrastructure outage.",
  "",
  "## Environment",
  "",
  "- Mission Control: 2.3.0",
  "- Platform: macOS / arm64",
  "- Client: electron",
  "",
  "<!-- mission-control-product-report:v1 -->",
].join("\n");

/** A symptoms-only report whose sentences open with Review, Compare and Study. */
export const SYMPTOMS_ONLY_BUG_INTENT = [
  "The Sessions rail shows a stale cost after a session resumes.",
  "Review rounds that resume a parked session report the cost from before the pause.",
  "Compare the rail's figure with the session detail: the detail is current, the rail is not.",
  "Study of the last week's logs shows the mismatch on every resumed session.",
].join("\n");
