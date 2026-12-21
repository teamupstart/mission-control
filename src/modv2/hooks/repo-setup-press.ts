import { HomeRepoSetupPendingAnswerSchema, type HomeRepoSetupPendingRequest, type HomeRepoSetupRequest, type RepoSetupRegistrationBlock } from "@shared/repo-setup.ts";
import type { DaemonFetcher } from "./daemon.ts";
import {
  readRepoSetupReply,
  rowPendingRead,
  rowPressed,
  rowRepoName,
  rowSettled,
  type RepoSetupHomeChoice,
  type RepoSetupRowState,
} from "./repo-setup-row.ts";

/**
 * The agent setup row's two daemon calls, through the v2 daemon helper for the session wired now:
 *
 * - The pending read: a registration whose setup view missed its deadline answered
 *   `repoSetupPending`, and `POST /dispatch/repo-setup/pending` is asked once for the block.
 * - A press, from the key or click to the toast's words: the choice posted to
 *   `POST /dispatch/repo-setup`, and the daemon's reply read into the row's next state and the line
 *   to toast.
 *
 * It holds no engine call, so the press runs the same way inside Claude Code (`repo-setup.ts`, which
 * shows the toast and redraws) and in a test against the real daemon routes
 * (`test/modv2-repo-setup-daemon.test.ts`). The row's state is read and written through `ports`, not
 * captured, because the person's first prompt can end the row while the post is on its way.
 */

export const REPO_SETUP_PATH = "/dispatch/repo-setup";
export const REPO_SETUP_PENDING_PATH = "/dispatch/repo-setup/pending";

/** What the posts need: the daemon helper and the session the row belongs to. */
export interface RepoSetupWiring {
  fetcher: DaemonFetcher;
  sessionId: string;
}

export interface RepoSetupPressPorts {
  getState: () => RepoSetupRowState;
  setState: (next: RepoSetupRowState) => void;
  wiring: () => RepoSetupWiring | null;
}

/**
 * The one read after a `repoSetupPending` registration: the block, if the daemon's view finished and
 * says show. Anything else (`{}`, the preview off, no answer, an answer this build cannot read) is
 * no block. Answers whether the row's state changed, so the caller redraws only then.
 */
export async function readPendingRow(ports: RepoSetupPressPorts): Promise<boolean> {
  const current = ports.wiring();
  if (current === null || ports.getState().phase !== "pending") return false;
  const body: HomeRepoSetupPendingRequest = { sessionId: current.sessionId };
  const reply = await current.fetcher.fetch(REPO_SETUP_PENDING_PATH, { method: "POST", body }).catch(() => null);
  let block: RepoSetupRegistrationBlock | null = null;
  if (reply?.status === 200) {
    try {
      const parsed = HomeRepoSetupPendingAnswerSchema.safeParse(JSON.parse(reply.text));
      block = parsed.success ? (parsed.data.repoSetup ?? null) : null;
    } catch {
      block = null;
    }
  }
  const before = ports.getState();
  const next = rowPendingRead(before, block);
  ports.setState(next);
  return next !== before;
}

/**
 * Posts `choice` and settles the row. Answers the line to toast: the daemon's receipt for an answer
 * (a refusal included), else what went wrong; or `null` when nothing was posted (no row drawn, no
 * session wired, or a choice already on its way).
 */
export async function pressRowChoice(ports: RepoSetupPressPorts, choice: RepoSetupHomeChoice): Promise<string | null> {
  const current = ports.wiring();
  const before = ports.getState();
  const repoName = rowRepoName(before);
  const pressed = rowPressed(before, choice);
  if (pressed.post === null || current === null || repoName === null) return null;
  ports.setState(pressed.state);
  const body: HomeRepoSetupRequest = { sessionId: current.sessionId, choice: pressed.post };
  const reply = await current.fetcher.fetch(REPO_SETUP_PATH, { method: "POST", body }).catch(() => null);
  const outcome = readRepoSetupReply(repoName, reply);
  ports.setState(rowSettled(ports.getState(), outcome));
  return outcome.kind === "answered" ? outcome.receipt : outcome.line;
}
