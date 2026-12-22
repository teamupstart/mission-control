import { atom, read, update } from "claude-code";
import type { EngineInterface, RenderElement } from "claude-code";
import type { HomeSessionRegistrationAnswer } from "@shared/home-dispatch.ts";
import { pressRowChoice, readPendingRow, type RepoSetupPressPorts, type RepoSetupWiring } from "./repo-setup-press.ts";
import { drawRepoSetupRow, type RepoSetupRowElements } from "./repo-setup-row-draw.ts";
import {
  ROW_NONE,
  rowEnded,
  rowOnRender,
  rowRegistered,
  type RepoSetupHomeChoice,
  type RepoSetupRowState,
} from "./repo-setup-row.ts";

/**
 * The agent setup row's wiring: the state in `repo-setup-row.ts` driven by registration answers,
 * renders, prompts and presses, its choices posted to `POST /dispatch/repo-setup` through the v2
 * daemon helper, and each answer's receipt toasted. `register.ts` calls these from its hooks.
 *
 * The row's state is the process's, never the session's: a `/clear` or a resume wires a new
 * session id, and the row must not come back for it. Only the fetcher and the session id the posts
 * carry are replaced with the wiring.
 *
 * Every function handed `$` is declared at the top of the module, as the engine requires.
 */

/** Bumped on every change, so the band redraws. */
const repoSetupAtom = atom({ plugin: "mission-controller", key: "repo-setup" } as const, 0, { shape: "repo-setup-1" });

/** The row's one life in this process. Module variables start over only on a hot reload. */
let state: RepoSetupRowState = ROW_NONE;

let wiring: RepoSetupWiring | null = null;

/** The press flow's view of this module's state (`repo-setup-press.ts`). */
const ports: RepoSetupPressPorts = {
  getState: () => state,
  setState: (next) => { state = next; },
  wiring: () => wiring,
};

function redraw($: EngineInterface): Promise<unknown> {
  return update($, repoSetupAtom, (n) => n + 1);
}

/** Wires the posts to the session bound now. The row's state is left as it is. */
export function startRepoSetup(next: RepoSetupWiring): void {
  wiring = next;
}

/**
 * Every registration answer passes here; only the first block in the process counts. An answer that
 * says `repoSetupPending` starts the one pending read, left running so the rest of the registration's
 * wiring is not held up; the row draws when it answers with a block.
 */
export async function repoSetupRegistered($: EngineInterface, answer: HomeSessionRegistrationAnswer): Promise<void> {
  if (!wiring || answer.sessionId !== wiring.sessionId) return;
  const next = rowRegistered(state, answer);
  if (next === state) return;
  state = next;
  if (state.phase === "pending") void readPending($);
  await redraw($);
}

/** The pending read, once; a redraw when it changed the row (drawn, or gone with no block). */
async function readPending($: EngineInterface): Promise<void> {
  if (await readPendingRow(ports)) await redraw($);
}

/**
 * The first prompt, or a conversation swapped under the row (`/clear`, a resume, a branch): the
 * row leaves for the rest of the process.
 */
export async function repoSetupEnded($: EngineInterface): Promise<void> {
  const before = state.phase;
  state = rowEnded(state);
  if (before !== "gone") await redraw($);
}

/** The row's tree for this render, or `null`. `dialogOpen` is the launcher's start dialog. */
export async function renderRepoSetupRow($: EngineInterface, ui: RepoSetupRowElements, view: { dialogOpen: boolean; columns: number }): Promise<RenderElement | null> {
  await read($, repoSetupAtom);
  const drawn = rowOnRender(state, view);
  state = drawn.state;
  if (drawn.row === null) return null;
  return drawRepoSetupRow(ui, drawn.row, (choice) => void pressRepoSetup($, choice)) as RenderElement;
}

/**
 * A key or a click on the row: the choice is posted, and the daemon's receipt toasted. An answer,
 * a refusal included, ends the row; a post that got no answer toasts what went wrong and leaves
 * the row for another press.
 */
export async function pressRepoSetup($: EngineInterface, choice: RepoSetupHomeChoice): Promise<void> {
  const toast = await pressRowChoice(ports, choice);
  if (toast === null) return;
  $.ui.toast(toast);
  await redraw($);
}
