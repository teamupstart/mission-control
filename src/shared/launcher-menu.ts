import { HOME_DISPATCH_OFFERED_KINDS } from "./dispatch-options.ts";
import { TASK_KIND_INFO, type HarnessLaunchedTaskKind } from "./task.ts";
import type { TaskKind } from "./types.ts";

/**
 * The first menu a Claude Code session shows on a fresh start (modv2 launcher). One flat list:
 * every kind a home session can dispatch, then Just chat. The wording is plain verbs,
 * and each kind row's description ends with the kind's own name, so the dashboard vocabulary
 * still shows. The order of the kinds is `HOME_DISPATCH_OFFERED_KINDS`, never a second list.
 * See docs/plans/modv2-launcher/plan.md.
 */

/** The verb and description of each dispatchable kind. A `Record`, so a new kind does not compile without words. */
const KIND_WORDING: Readonly<Record<Exclude<HarnessLaunchedTaskKind, "chat">, { label: string; summary: string }>> = {
  ship: { label: "Ship a change", summary: "Build it and open a PR" },
  bugfix: { label: "Fix a bug", summary: "Reviewed fix, then a PR" },
  plan: { label: "Make a plan", summary: "A reviewed plan" },
  scout: { label: "Scout it out", summary: "Investigate and report" },
  document: { label: "Update the docs", summary: "Reviewed docs, then a PR" },
};

export const LAUNCHER_CHAT_LABEL = "Just chat";
export const LAUNCHER_CHAT_DESCRIPTION = "Work here in this session";

export type LauncherMenuRow =
  | { id: "chat"; label: string; description: string }
  | { id: "kind"; kind: TaskKind; label: string; description: string };

/** The menu's verb for a kind: also the title of the task chip once the kind is picked. */
export function launcherKindLabel(kind: TaskKind): string {
  return kind in KIND_WORDING ? KIND_WORDING[kind as keyof typeof KIND_WORDING].label : TASK_KIND_INFO[kind].label;
}

/** The rows in the order drawn. Row n (from 1) is picked by the digit n. */
export function launcherMenuRows(): LauncherMenuRow[] {
  return [
    ...HOME_DISPATCH_OFFERED_KINDS.filter((kind): kind is keyof typeof KIND_WORDING => kind in KIND_WORDING).map((kind) => ({
      id: "kind" as const,
      kind,
      label: KIND_WORDING[kind].label,
      description: `${KIND_WORDING[kind].summary} · ${TASK_KIND_INFO[kind].label}`,
    })),
    { id: "chat", label: LAUNCHER_CHAT_LABEL, description: LAUNCHER_CHAT_DESCRIPTION },
  ];
}
