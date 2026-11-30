import type { HomeDispatchInboxItem } from "@shared/home-dispatch.ts";
import type { ModPaneTab } from "../host.ts";
import type { ViewBuilder } from "./builder.ts";
import type { PaneProps } from "./types.ts";

/** The four tabs and their hotkeys (spec 7.22). Workflows and Residents belong to the extras preview. */
export const PANE_TABS_ORDER = [
  { tab: "needs-you", label: "i Needs you", hotkey: "i", extras: false },
  { tab: "tasks", label: "t Tasks", hotkey: "t", extras: false },
  { tab: "workflows", label: "w Workflows", hotkey: "w", extras: true },
  { tab: "residents", label: "r Residents", hotkey: "r", extras: true },
] as const satisfies readonly { tab: ModPaneTab; label: string; hotkey: string; extras: boolean }[];

/** Rows a tab may draw before it says how many more there are: the inline form has little room. */
export function rowBudget(props: PaneProps): number {
  return props.placement === "dock" ? 40 : 4;
}

export function askLabel(item: HomeDispatchInboxItem): string {
  switch (item.pending?.kind) {
    case "question":
      return "asks a question";
    case "plan":
      return "plan to approve";
    case "plan-decisions":
      return "plan decisions";
    case "diff":
      return "review";
    case "plan-review":
      return "plan review";
    case "resident-request":
      return "resident request";
    default:
      return item.state === "blocked" ? "blocked" : "waiting";
  }
}

export function addChrome(b: ViewBuilder, props: PaneProps): void {
  const ctl = props.ctl;
  // Reconcile the focused item with the latest inbox first, so the notice below is this frame's.
  ctl?.sync();
  const extras = ctl?.extras() ?? false;
  for (const tab of PANE_TABS_ORDER) {
    if (tab.extras && !extras) continue;
    const active = props.tab === tab.tab;
    b.button({
      label: tab.label,
      hotkey: tab.hotkey,
      group: "tab",
      ...(active ? { primary: true as const } : { dim: true }),
      press: () => ctl?.selectTab(tab.tab),
    });
  }
  const notice = ctl?.view().notice;
  if (notice) b.text(notice.tone === "ok" ? `✓ ${notice.text}` : `✗ ${notice.text}`, notice.tone === "ok" ? "ready" : "blocked");
}
