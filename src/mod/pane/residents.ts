import type { HomeDispatchResident } from "@shared/home-dispatch.ts";
import { viewBuilder } from "./builder.ts";
import { addChrome, rowBudget } from "./chrome.ts";
import { residentKey } from "./controller.ts";
import { capped, drawRepoGroups, moreLine, partitionByRepo, repoTag, thisRepoName } from "./groups.ts";
import { span, type PaneRole } from "./roles.ts";
import { formatCost } from "./tasks.ts";
import { formatAge, plain } from "./text.ts";
import type { TabRenderer } from "./types.ts";

const LOOP: Record<HomeDispatchResident["loopState"], { glyph: string; role: PaneRole; label: string }> = {
  working: { glyph: "●", role: "running", label: "working" },
  waiting: { glyph: "◌", role: "meta", label: "waiting for wake" },
  compacting: { glyph: "●", role: "running", label: "compacting" },
  paused: { glyph: "◌", role: "meta", label: "paused" },
  ended: { glyph: "✓", role: "ready", label: "ended" },
};

/** What a resident is doing in one phrase. A resident that needs the person is `waiting on you`, with the warning glyph. */
export function residentState(r: HomeDispatchResident): { glyph: string; role: PaneRole; label: string } {
  if (r.needsYou) return { glyph: "▲", role: "waiting", label: "waiting on you" };
  return LOOP[r.loopState];
}

/** Residents (extras): each loop's state with Run now and Pause or Resume, over `GET /dispatch/residents`. */
export const renderResidentsTab: TabRenderer = (_host, props) => {
  const b = viewBuilder("residents", props.placement);
  addChrome(b, props);
  const ctl = props.ctl;
  const state = ctl?.view().residents;
  const now = props.now ?? Date.now();
  b.row([span("Residents", "strong"), span(state?.load === "ok" ? " · " + state.list.length : "", "meta")], []);
  if (!ctl || !state || state.load === "loading") {
    b.text("Reading residents...", "meta");
  } else if (state.load === "off") {
    b.text("Residents are not available from this Mission Control yet.", "meta");
  } else if (state.load === "unavailable") {
    b.text("Mission Control did not answer. Trying again.", "meta");
  } else if (state.list.length === 0) {
    b.text("No residents are running.", "meta");
  } else {
    const groups = partitionByRepo(state.list);
    // The default open resident is the first one drawn: this repository's first.
    const open = state.list.find((r) => r.runId === ctl.view().residentRun) ?? groups.here[0] ?? groups.other[0];
    drawRepoGroups(b, groups, thisRepoName(ctl.inbox(), state.list), (rows, other) => {
      // The open resident's actions take two lines, so the list shows two more than the other tabs' budget, per group.
      const shown = capped(rows, rowBudget(props) + 2);
      for (const r of shown) {
        const s = residentState(r);
        const detail = [
          other ? repoTag(r) : "",
          r.contextPercent !== null ? "ctx " + Math.round(r.contextPercent) + "%" : "",
          formatCost(r.costUsd ?? undefined),
          r.nextWakeAt ? "wakes in " + formatAge(Math.max(0, r.nextWakeAt - now)) : "",
        ]
          .filter(Boolean)
          .join(" · ");
        b.button({
          label: plain(r.name),
          key: residentKey(r.runId),
          owner: r.runId,
          group: "row",
          ...(r === open ? { open: true as const } : {}),
          plain: true,
          spans: [span(s.glyph, s.role), span(" "), span(plain(r.name), "strong"), span(" " + s.label, s.role === "waiting" ? "waiting" : "meta")],
          right: [span(detail, "meta")],
          press: () => ctl.focusResident(r.runId),
        });
        if (r === open) {
          if (r.pauseReason) b.text([span("  paused: " + plain(r.pauseReason), "meta")]);
          if (r.wakeReason) b.text([span("  wake: " + plain(r.wakeReason), "meta")]);
          b.button({ label: "n Run now", key: "act:" + r.runId + ":run-now", owner: r.runId, hotkey: "n", group: "action", press: () => ctl.residentAction(r, "run-now") });
          const paused = r.loopState === "paused";
          b.button({
            label: paused ? "p Resume" : "p Pause",
            key: "act:" + r.runId + ":" + (paused ? "resume" : "pause"),
            owner: r.runId,
            hotkey: "p",
            group: "action",
            press: () => ctl.residentAction(r, paused ? "resume" : "pause"),
          });
        }
      }
      moreLine(b, rows.length - shown.length);
    });
  }
  b.hint("↑↓ move · n run now · p pause or resume · i needs you");
  return b.build();
};
