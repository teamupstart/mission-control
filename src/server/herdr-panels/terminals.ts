import { muxHandle } from "@shared/pane.ts";
import type { HerdrOpenResult } from "@shared/herdr-tree.ts";
import type { Session } from "@shared/types.ts";

import type { TreeSessionShow } from "../home-dispatch/herdr-tree.ts";
import { resolveBin } from "../terminal/bin.ts";
import { defaultExec } from "../terminal/exec.ts";
import { createHerdrApp, type HerdrAppOpenSpec } from "../terminal/herdr-app.ts";
import { MULTIPLEXERS } from "../terminal/registry.ts";

// The one place the Herdr app's board reaches the terminal backends. `home-dispatch/` stays free of
// `src/server/terminal/` (guard 3 in `home-dispatch-guards.test.ts`), so its handlers take this
// seam as a dependency and a test hands them a fake.

export interface HerdrBoardTerminals {
  /** How the session can be shown in the Herdr app, or null when there is nothing to show. */
  show(session: Session): TreeSessionShow | null;
  /** Focuses a session that already lives in one of the app's terminals. */
  focus(session: Session): Promise<{ ok: true } | { ok: false; error: string }>;
  /** Opens a terminal running `spec.argv`, or focuses the one already open for the session. */
  open(spec: HerdrAppOpenSpec): Promise<HerdrOpenResult>;
}

/**
 * How a session can be shown in the Herdr app: its own terminal there, else the attach command of
 * the multiplexer it sits in, by absolute path so a terminal started without the operator's
 * interactive PATH can run it. Null for a session with nothing to show, an SDK session or an ended
 * one included.
 */
export function showSession(session: Session): TreeSessionShow | null {
  if (session.state === "exited") return null;
  const handle = muxHandle(session);
  if (!handle) return null;
  if (handle.backend === "herdr-app") return { terminal: handle.paneId };
  const mux = MULTIPLEXERS[handle.backend];
  const attach = mux.sessions?.attachArgv?.(handle.session);
  if (!attach || attach.length === 0) return null;
  return { argv: [resolveBin(mux.bin), ...attach.slice(1)] };
}

/** The real backends. The opener is built on first use, so importing this starts nothing. */
export function defaultHerdrBoardTerminals(): HerdrBoardTerminals {
  const opener = createHerdrApp(defaultExec, () => true).opener;
  return {
    show: showSession,
    async focus(session) {
      const handle = muxHandle(session);
      const focused = handle ? await MULTIPLEXERS["herdr-app"].select?.(handle) : undefined;
      return focused?.ok ? { ok: true } : { ok: false, error: focused?.error ?? "the Herdr app could not focus this terminal" };
    },
    open: (spec) => opener.open(spec),
  };
}
