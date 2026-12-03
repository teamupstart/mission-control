import { agentNamePair } from "@shared/display-name.ts";
import type { HomeDispatchInboxItem } from "@shared/home-dispatch.ts";
import { clip, plain } from "./text.ts";
import { span, type PaneSpan } from "./roles.ts";

/**
 * How the pane names a worker: the task's title in bold, then the call sign the person says to
 * address it, quoted (`agentNamePair`, the one rule every surface uses). A task id is never shown:
 * the person cannot act on one.
 */
export function nameSpans(item: Pick<HomeDispatchInboxItem, "title" | "callSign">, columns: number): PaneSpan[] {
  const pair = agentNamePair({ callSign: item.callSign ?? null, taskTitle: plain(item.title) });
  const sign = pair.spoken ? ` "${plain(pair.spoken)}"` : "";
  return [span(clip(pair.display.name, Math.max(8, columns - sign.length)), "strong"), ...(sign ? [span(sign, "meta")] : [])];
}

/** The same name as one plain string, for a button's accessible label. */
export function nameText(item: Pick<HomeDispatchInboxItem, "title" | "callSign">, columns: number): string {
  return nameSpans(item, columns).map((s) => s.text).join("");
}
