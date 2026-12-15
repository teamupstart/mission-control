import { PLAN_APPROVAL_DECISION, PLAN_APPROVAL_OPTION } from "@shared/managed-plans.ts";
import { NEEDS_REVISION_OPTION } from "../home-dispatch/approval.ts";

/**
 * How the Inbox panel settles a request: `POST /api/reviews/:id/resolve`, the dashboard's own door,
 * with the body the dashboard's forms send (`ReviewAnswer.tsx`, `PlanDecisions.tsx`). The panel
 * reads the review first (`GET /api/reviews/:id`) for its decisions and option ids, then sends the
 * selections and the response text the agent receives.
 *
 * `formatResponse` here is the dashboard's (`src/shared/review-item.ts`) in plain JavaScript, for
 * the answers a panel can give (it never moves a question to chat). The two are held to the same
 * output by `test/herdr-panels-answer.test.ts`.
 *
 * Plain JavaScript in a raw string; no backticks and no template placeholders.
 */

const TABLES_JS = [
  `const PLAN_DECISION = ${JSON.stringify(PLAN_APPROVAL_DECISION)};`,
  `const PLAN_APPROVE = ${JSON.stringify(PLAN_APPROVAL_OPTION)};`,
  `const PLAN_REVISE = ${JSON.stringify(NEEDS_REVISION_OPTION)};`,
  "",
].join("\n");

export const ANSWER_JS = TABLES_JS + String.raw`
// ---- Settling a request, as the dashboard does

// The opening line of the response: a question asked with request_input, or a plan's decisions.
const decisionLead = (kind) => (kind === "input" ? "Answered:" : "Plan decisions submitted:");

// The response text the agent receives: one block per decision, as the dashboard writes it.
function formatResponse(decisions, answers, lead) {
  const byId = new Map(answers.map((a) => [a.decisionId, a]));
  const blocks = decisions.map((d) => {
    const answer = byId.get(d.id);
    const note = answer && answer.note ? answer.note.trim() : "";
    const other = answer && answer.other ? answer.other.trim() : "";
    const lines = ["• " + d.question];
    const labels = answer ? d.options.filter((o) => answer.selected.indexOf(o.id) >= 0).map((o) => o.label) : [];
    if (labels.length) lines.push("  → " + labels.join(", "));
    if (d.allowOther && other) lines.push("  " + (labels.length ? "Context" : "Other") + ": " + other);
    if (!labels.length && !(d.allowOther && other)) lines.push("  → (no selection)");
    if (note) lines.push("  Note: " + note);
    return lines.join("\n");
  });
  return lead + "\n\n" + blocks.join("\n\n");
}

const refusal = (error) => ({ error: error });

// The resolve body for one action on a pending review, or { error } in the person's words.
// action is the panel's: answer (fields.option and/or fields.text), approve_plan, request_changes,
// approve_review or reject_review.
function resolveBody(review, action, fields) {
  const text = typeof fields.text === "string" && fields.text.trim() !== "" ? fields.text : null;
  const decisions = Array.isArray(review.decisions) ? review.decisions : [];
  if (action === "answer") {
    if (decisions.length > 1) return refusal("This question has several parts. Answer it in Mission Control.");
    const decision = decisions[0] || null;
    if (!decision) {
      if (text === null) return refusal("Type an answer first.");
      return { action: "answer", response: text, by: "human" };
    }
    const option = typeof fields.option === "string" ? decision.options.find((o) => o.label === fields.option) : null;
    if (typeof fields.option === "string" && !option) return refusal(fields.option + " is no longer one of the options.");
    if (!option && text === null) return refusal("Pick an option or type an answer.");
    if (text !== null && !decision.allowOther) return refusal("This question takes one of its options.");
    const selection = { decisionId: decision.id, selected: option ? [option.id] : [], other: text };
    return { action: "answer", response: formatResponse(decisions, [selection], decisionLead(review.kind)), selections: [selection], by: "human" };
  }
  if (action === "approve_plan" || action === "request_changes") {
    const approving = action === "approve_plan";
    if (!approving && text === null) return refusal("Say what should change first.");
    const selection = approving
      ? { decisionId: PLAN_DECISION, selected: [PLAN_APPROVE], other: null }
      : { decisionId: PLAN_DECISION, selected: [PLAN_REVISE], other: null, note: text };
    return { action: "answer", response: formatResponse(decisions, [selection], decisionLead(review.kind)), selections: [selection], by: "human" };
  }
  if (action === "approve_review") return { action: "approve", response: text, by: "human" };
  if (action === "reject_review") return { action: "reject", response: text, by: "human" };
  return refusal("The panel can't send that answer.");
}

// Why an approval must not go ahead, or null: the daemon now names another revision of the
// request than the one the person read (the inbox's revisionHash), or it is gone from the inbox.
function staleApproval(shownHash, tree, reviewId) {
  if (!shownHash) return null;
  const needs = tree && Array.isArray(tree.needsYou) ? tree.needsYou : [];
  const now = needs.find((need) => need.request && need.request.reviewId === reviewId);
  if (!now) return "This request was answered or replaced. Look again before approving.";
  if (now.request.revisionHash !== shownHash) return "This changed since you read it. Read the new revision before approving.";
  return null;
}

// Settles one request: re-reads it, checks it is still the one shown, and resolves it.
async function settleRequest(daemon, tree, need, action, fields) {
  const reviewId = need.request.reviewId;
  if (action === "approve_plan" || action === "approve_review") {
    const stale = staleApproval(fields.revision, tree, reviewId);
    if (stale) return failedCall("other", stale);
  }
  const path = "/api/reviews/" + encodeURIComponent(reviewId);
  const read = await operatorCall(daemon, "GET", path);
  if (!read.ok) return read;
  if (read.value.status !== "pending") return failedCall("other", "This request was already answered.");
  const body = resolveBody(read.value, action, fields);
  if (body.error) return failedCall("other", body.error);
  return operatorCall(daemon, "POST", path + "/resolve", body, ANSWER_TIMEOUT_MS);
}

// ---- Reading a request in full

// The plan and revision a managed plan's dashboard link names (/?plan=<id>&revision=<n>), or null.
function planOfLink(link) {
  const m = /[?&]plan=([^&#]+)&revision=(\d+)/.exec(link || "");
  return m ? { planId: decodeURIComponent(m[1]), revision: Number(m[2]) } : null;
}

// A managed plan's Markdown files, plan.md first, the rest as its manifest lists them.
function planMarkdown(manifest) {
  const files = manifest && Array.isArray(manifest.files) ? manifest.files : [];
  const markdown = files.filter((file) => /\.md$/.test(file.name));
  return markdown.filter((f) => f.name === "plan.md").concat(markdown.filter((f) => f.name !== "plan.md"));
}

// The request's whole text, which Read shows: a managed plan's Markdown, else the review's body.
// A plan file that cannot be read falls back to the body, so Read always says something.
async function requestText(daemon, need) {
  const plan = need.request.kind === "plan" ? planOfLink(need.link) : null;
  if (plan) {
    const base = "/api/plans/" + encodeURIComponent(plan.planId) + "/" + plan.revision;
    const saved = await operatorCall(daemon, "GET", base);
    const files = saved.ok ? planMarkdown(saved.value.manifest) : [];
    const parts = [];
    for (const file of files) {
      const got = await plainGet(daemon, base + "/files/" + encodeURIComponent(file.name));
      if (got !== null) parts.push(got.replace(/\s+$/, ""));
    }
    if (parts.length > 0) return { ok: true, text: parts.join("\n\n") };
  }
  const review = await operatorCall(daemon, "GET", "/api/reviews/" + encodeURIComponent(need.request.reviewId));
  if (!review.ok) return { ok: false, error: review.error || troubleFor(review).title };
  return { ok: true, text: str(review.value.body) };
}

// A plain-text GET on /api (a plan file), or null.
async function plainGet(daemon, path) {
  if (!daemon) return null;
  try {
    const r = await exec("/bin/sh", ["-c", CURL_OPERATOR, "mission-control", "--max-time", String(CALL_TIMEOUT_MS / 1000), "--url", daemon.url + path], { timeout: CALL_TIMEOUT_MS + 2000 });
    if (r.code !== 0) return null;
    const marker = r.stdout.lastIndexOf("\n");
    return r.stdout.slice(marker + 1) === "200" ? r.stdout.slice(0, marker) : null;
  } catch (e) {
    return null;
  }
}
`;
