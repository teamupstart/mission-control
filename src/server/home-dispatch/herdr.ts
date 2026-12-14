import { homedir } from "node:os";

import type { Handler } from "hono";

import { HOST, PORT } from "../config.ts";
import {
  HERDR_TREE_WAIT_MS,
  HerdrBoardAnswerSchema,
  HerdrNewTaskSchema,
  HerdrOptionsRequestSchema,
  HerdrTreeQuerySchema,
  type HerdrNewTaskResult,
  type HerdrOpenResult,
  type HerdrRequestText,
} from "@shared/herdr-tree.ts";

import { briefText } from "@shared/dispatch-options.ts";
import { parseBody } from "../http-body.ts";
import { readPlanFile, readPlanRevision } from "../plans/store.ts";
import { resolveRepoRoot } from "../repos.ts";
import { defaultHerdrBoardTerminals, type HerdrBoardTerminals } from "../herdr-panels/terminals.ts";
import { reviewShapeOf } from "./approval.ts";
import { answerAsBoard } from "./answers.ts";
import { HerdrTreeFeed } from "./herdr-feed.ts";
import { checkBoardKey } from "./herdr-board-key.ts";
import { buildHerdrTree, treeResidents, type TreeFacts } from "@shared/herdr-tree-build.ts";
import { fileTask, kindRefusal, resolveRepoSelector, selectionBlock, startFiledTask, workflowPick } from "./drafts.ts";
import { buildInbox } from "./inbox.ts";
import { residentRoster } from "./residents.ts";
import { launchPick } from "./launch-choices.ts";
import { dispatchOptionsFor } from "./options.ts";
import type { HomeDispatchDeps, HomeDispatchHandler } from "./stub.ts";

// The Herdr app's panels reach Mission Control through these routes, by `mctl herdr`. They are
// behind `headless-mode`, through the group they sit in (`routes.ts`).

/** The tree as `GET /dispatch/herdr/tree` serves it, read as `mctl get tasks --all` reads the inbox. */
export function currentHerdrTree(deps: HomeDispatchDeps, terminals: HerdrBoardTerminals, seq = 0) {
  const inbox = buildInbox(deps, { caller: { surface: "cli", repoRoot: null }, sessionId: null, allRepos: true });
  return buildHerdrTree(inbox, deps.registry.sessionList(), {
    show: (session) => terminals.show(session),
    waitingSince: (reviewId) => deps.registry.getReview(reviewId)?.createdAt ?? null,
  } satisfies TreeFacts, { seq, dashboardUrl: `http://${HOST}:${PORT}/`, residents: treeResidents(residentRoster(deps)) });
}

/**
 * `GET /dispatch/herdr/tree?since=`: every session as the panels draw it.
 *
 * With `since`, the answer waits until the tree has changed from that counter, or
 * `HERDR_TREE_WAIT_MS`, so a panel sees a change at once without polling.
 */
export const herdrTreeHandler = (deps: HomeDispatchDeps, terminals: HerdrBoardTerminals = defaultHerdrBoardTerminals()): Handler => {
  const feed = new HerdrTreeFeed({
    build: () => currentHerdrTree(deps, terminals),
    subscribe: (listener) => deps.registry.subscribe(() => listener()),
  });
  return async (c) => {
    const query = HerdrTreeQuerySchema.safeParse(c.req.query());
    if (!query.success) return c.json({ error: "invalid query" }, 400);
    return c.json(await feed.read(query.data.since, HERDR_TREE_WAIT_MS));
  };
};

/**
 * `POST /dispatch/herdr/answers`: an answer from the Inbox panel. The board key
 * (`herdr-board-key.ts`) is what makes it the panels' and not an ordinary `mctl` command's, so a
 * worker running `mctl` still cannot approve; a wrong or missing key is refused before anything is
 * read. The answer is settled as the Claude Code pane's is.
 */
export const herdrAnswerHandler: HomeDispatchHandler = (deps): Handler => async (c) => {
  const parsed = await parseBody(c, HerdrBoardAnswerSchema);
  if (!parsed.ok) return parsed.res;
  if (!checkBoardKey(parsed.data.key)) {
    return c.json({ error: "this is not the Mission Control panels' key; add the panels again from Setup" }, 403);
  }
  const result = answerAsBoard(deps, parsed.data.answer);
  if ("refusal" in result) return c.json({ error: result.refusal.error }, result.refusal.status);
  return c.json(result.receipt);
};

/**
 * A managed plan revision's Markdown, the plan itself first and the rest as its manifest lists
 * them. Null when the revision cannot be read, so Read still shows the request's own body.
 */
function planText(planId: string, revision: number): string | null {
  try {
    const { manifest } = readPlanRevision(planId, revision);
    const markdown = manifest.files.filter((file) => file.name.endsWith(".md"));
    markdown.sort((a, b) => Number(b.name === "plan.md") - Number(a.name === "plan.md"));
    if (markdown.length === 0) return null;
    return markdown.map((file) => readPlanFile(planId, revision, file.name).toString("utf8").trimEnd()).join("\n\n");
  } catch {
    return null;
  }
}

/**
 * `GET /dispatch/herdr/requests/:reviewId`: a request's whole text, which the Inbox's Read shows
 * before the person approves: a managed plan's Markdown files in order, or a review's or a
 * question's body. Read only.
 */
export const herdrRequestHandler: HomeDispatchHandler = (deps): Handler => (c) => {
  const reviewId = c.req.param("reviewId") ?? "";
  const review = deps.registry.getReview(reviewId);
  if (!review) return c.json({ error: `no such request ${reviewId}` }, 404);
  const shape = reviewShapeOf(review);
  const text = shape.type === "plan" ? (planText(shape.planId, shape.revision) ?? review.body) : review.body;
  const answer: HerdrRequestText = { title: review.title, text };
  return c.json(answer);
};

/**
 * `POST /dispatch/herdr/options`: the question pages the Herdr app's New task dialog shows. The
 * same pages as a home session's `dispatch-options`, for a caller that has no session: the entry
 * is always `command` and there is no brief.
 */
export const herdrOptionsHandler: HomeDispatchHandler = (deps): Handler => async (c) => {
  const parsed = await parseBody(c, HerdrOptionsRequestSchema);
  if (!parsed.ok) return parsed.res;
  return c.json(await dispatchOptionsFor(deps, { ...parsed.data, entry: "command" }));
};

/**
 * `POST /dispatch/herdr/tasks`: file one task from the New task dialog, and start it when `when`
 * is `now`. It applies the refusals a confirmed draft does and files the same way, stamped as an
 * `mctl` task with no session. A start that fails leaves the task filed in the backlog and answers
 * 409 with its id.
 */
export const herdrNewTaskHandler: HomeDispatchHandler = (deps): Handler => async (c) => {
  const parsed = await parseBody(c, HerdrNewTaskSchema);
  if (!parsed.ok) return parsed.res;
  const body = parsed.data;
  const refused = kindRefusal(body.kind);
  if (refused) return c.json(refused.body, refused.status);
  const workflowId = workflowPick(body.workflowId);
  const blocked = selectionBlock(deps, workflowId);
  if (blocked) return c.json(blocked.body, blocked.status);
  const pick = await launchPick(body.kind, body.agent, body.model);
  if ("refusal" in pick) return c.json({ error: pick.refusal }, 400);

  let repoRoot: string | null = null;
  if (body.repo !== undefined) {
    const resolved = await resolveRepoSelector(body.repo, body.cwd ?? homedir());
    if (!resolved.ok) return c.json(resolved.body, resolved.status);
    repoRoot = resolved.repoRoot;
  } else if (body.cwd !== undefined) {
    repoRoot = await resolveRepoRoot(body.cwd);
  }
  if (repoRoot === null) return c.json({ error: "the task needs a repo" }, 400);

  const filed = await fileTask(
    deps,
    { repoRoot, kind: body.kind, workflowId, intent: briefText({ words: body.words }), agent: body.agent, model: pick.model },
    { surface: "mctl", repo: repoRoot, sessionId: null },
    body.when === "now",
  );
  if (!filed.ok) return c.json(filed.body, filed.status);
  const taskId = filed.task.id;
  if (body.when === "backlog") return c.json({ ok: true, taskId, started: false } satisfies HerdrNewTaskResult);
  const started = await startFiledTask(deps, taskId);
  if (!started.ok) return c.json({ error: started.error, taskId, started: false }, 409);
  return c.json({ ok: true, taskId, started: true } satisfies HerdrNewTaskResult);
};

/**
 * `POST /dispatch/herdr/sessions/:id/open`: show a session in the Herdr app. A session already in
 * one of its terminals is focused; one in another multiplexer gets a terminal there running its
 * attach command; one with nothing to show is refused with the way to see it.
 */
export const herdrOpenHandler = (
  deps: HomeDispatchDeps,
  terminals: HerdrBoardTerminals = defaultHerdrBoardTerminals(),
): Handler => async (c) => {
  const id = c.req.param("id") ?? "";
  const session = deps.registry.getSession(id);
  const refuse = (error: string) => c.json({ ok: false, error } satisfies HerdrOpenResult, 409);
  if (!session) return c.json({ ok: false, error: `no such session ${id}` } satisfies HerdrOpenResult, 404);
  const show = terminals.show(session);
  if (!show) return refuse("this session has no terminal to show; open it in the dashboard");
  if ("terminal" in show) {
    const focused = await terminals.focus(session);
    if (!focused.ok) return refuse(focused.error);
    return c.json({ ok: true, opened: false, terminal: show.terminal } satisfies HerdrOpenResult);
  }
  const opened = await terminals.open({
    sessionId: session.id,
    name: session.task?.title ?? session.name,
    cwd: session.cwd ?? homedir(),
    argv: [...show.argv],
  });
  return c.json(opened, opened.ok ? 200 : 409);
};
