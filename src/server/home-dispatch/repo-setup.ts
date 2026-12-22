import type { Handler } from "hono";
import { basename } from "node:path";
import {
  REPO_SETUP_FLAG_ID,
  HomeRepoSetupPendingRequestSchema,
  HomeRepoSetupRequestSchema,
  repoSetupReceipt,
  type HomeRepoSetupAnswer,
  type HomeRepoSetupPendingAnswer,
  type RepoSetupRefusal,
} from "@shared/repo-setup.ts";
import { disabledFeatureResponse } from "../feature-flags/index.ts";
import { parseBody } from "../http-body.ts";
import { answerRepoSetupChoice } from "../repo-setup/choice.ts";
import { readPendingRepoSetupView } from "../repo-setup/pending-view.ts";
import { repoSetupFilerDeps } from "../repo-setup/routes.ts";
import { repoSetupRegistrationBlock } from "../repo-setup/state.ts";
import { requireHomeSession } from "./sessions.ts";
import type { HomeDispatchHandler } from "./stub.ts";

// Owner: repository setup, phase 1 (`docs/repo-setup.md`). `POST /dispatch/repo-setup` answers a
// choice pressed on the Claude Code row: the repository is always the stored session's
// (`requireHomeSession`), never the body's, and the choice runs the same state change as the
// dashboard's `POST /api/repos/setup`, Start included (one filer, `fileRepoSetupTask`, stamping
// the task `home-session`). `reset` is the dashboard's alone. Behind `repo-setup` as
// well as `headless-mode`: 404 `{ feature: "repo-setup" }` while it is off.

/** `POST /dispatch/repo-setup` `{ sessionId, choice }`. */
export const repoSetupChoiceHandler: HomeDispatchHandler = (deps): Handler => async (c) => {
  const off = disabledFeatureResponse(c, REPO_SETUP_FLAG_ID);
  if (off) return off;
  const parsed = await parseBody(c, HomeRepoSetupRequestSchema);
  if (!parsed.ok) return parsed.res;
  const home = requireHomeSession(deps, parsed.data.sessionId);
  if (!home.ok) return c.json({ error: home.refusal.reason }, home.refusal.status);
  const repoRoot = home.session.repoRoot;
  if (!repoRoot) {
    const refusal: RepoSetupRefusal = {
      error: "this session is not in a git checkout",
      kind: "not-applicable",
      receipt: repoSetupReceipt({ kind: "not-applicable", repoName: basename(home.session.cwd) || home.session.cwd }),
    };
    return c.json(refusal, 409);
  }
  const result = await answerRepoSetupChoice(repoRoot, parsed.data.choice, (root) => deps.registry.emitRepoSetupChanged(root), undefined, {
    deps: repoSetupFilerDeps(deps),
    origin: { surface: "home-session", repoRoot: home.session.repoRoot, sessionId: home.session.sessionId },
  });
  if (result.status !== 200) return c.json(result.body, result.status);
  const { outcome, receipt, task } = result.body;
  const answer: HomeRepoSetupAnswer = { choice: parsed.data.choice, outcome, receipt, ...(task ? { task } : {}) };
  return c.json(answer);
};

/**
 * `POST /dispatch/repo-setup/pending` `{ sessionId }`: the one read after a registration answered
 * `repoSetupPending: true`. It waits for the view that registration left running to finish, up to
 * `REPO_SETUP_PENDING_READ_WAIT_MS` (under the mod's 10 s request deadline), and answers the block
 * only when that view finished and says `show`. A hidden view, a view still running at the cap, a result that is gone, a session whose registration was not eligible and a
 * session that is not registered all answer `{}`, so the mod cannot tell them apart. The
 * repository is the stored session's.
 */
export const repoSetupPendingHandler: HomeDispatchHandler = (deps): Handler => async (c) => {
  const off = disabledFeatureResponse(c, REPO_SETUP_FLAG_ID);
  if (off) return off;
  const parsed = await parseBody(c, HomeRepoSetupPendingRequestSchema);
  if (!parsed.ok) return parsed.res;
  // An unknown session (or one the home-session rules refuse) behaves like an ineligible one: no
  // stored result, so `{}`. Only the flag answers differently.
  const home = requireHomeSession(deps, parsed.data.sessionId);
  const repoRoot = home.ok ? home.session.repoRoot : null;
  const view = home.ok && repoRoot ? await readPendingRepoSetupView(home.session.sessionId, repoRoot) : null;
  // The read waited: the session may have registered again from another repository meanwhile, and
  // the answer is the stored session's repository as it stands now.
  const now = view ? requireHomeSession(deps, parsed.data.sessionId) : null;
  const unchanged = now?.ok === true && now.session.repoRoot === repoRoot;
  const block = view && unchanged ? repoSetupRegistrationBlock(view) : null;
  const answer: HomeRepoSetupPendingAnswer = block ? { repoSetup: block } : {};
  return c.json(answer);
};
