import type { HomeDispatchInboxItem } from "@shared/home-dispatch.ts";
import { viewBuilder } from "./builder.ts";
import { addChrome, rowBudget } from "./chrome.ts";
import { capped, drawRepoGroups, moreLine, partitionByRepo, repoTag, thisRepoName } from "./groups.ts";
import { nameSpans } from "./names.ts";
import { stageLines } from "./stages.ts";
import { span, STATE_GLYPH, type PaneSpan } from "./roles.ts";
import { clip, formatAge, plain, wrap } from "./text.ts";
import type { TabRenderer } from "./types.ts";

function resultOf(item: HomeDispatchInboxItem): string {
  if (item.pr) return `PR #${item.pr.number} ${plain(item.pr.url)}${item.pr.checks ? ` · checks ${item.pr.checks}` : ""}`;
  if (item.pending?.summary) return plain(item.pending.summary);
  return "Finished with no pull request.";
}

export const formatCost = (usd: number | undefined): string => (usd === undefined ? "" : usd < 0.005 ? "<$0.01" : `$${usd.toFixed(2)}`);

/** `●●◌◌ 2/4 slots`: filled slots in the running colour, free ones quiet. */
export function slotMeter(used: number, ceiling: number): PaneSpan[] {
  const total = Math.min(Math.max(ceiling, 0), 12);
  const filled = Math.min(used, total);
  return [
    span("●".repeat(filled), "running"),
    span("◌".repeat(total - filled), "meta"),
    span(` ${used}/${ceiling} slots`, "meta"),
  ];
}

export const renderTasksTab: TabRenderer = (_host, props) => {
  const b = viewBuilder("tasks", props.placement);
  addChrome(b, props);
  const inbox = props.ctl?.inbox() ?? null;
  const cols = props.bodyColumns;
  const now = props.now ?? Date.now();
  if (!inbox) {
    b.text("Tasks", "strong");
    b.text("Waiting for Mission Control.", "meta");
    b.hint("i needs you");
    return b.build();
  }
  b.row([span("Tasks", "strong")], slotMeter(inbox.slots.used, inbox.slots.ceiling));
  const running = inbox.items.filter((i) => i.state === "running").sort((a, c) => c.changedAt - a.changedAt);
  const ready = inbox.items.filter((i) => i.state === "ready").sort((a, c) => c.changedAt - a.changedAt);
  const queued = inbox.counts.queued ?? 0;
  const shelved = inbox.counts.shelved ?? 0;
  if (running.length + ready.length + queued + shelved === 0) {
    b.text("No running, ready or queued tasks.", "meta");
    b.hint("i needs you");
    return b.build();
  }
  const perGroup = rowBudget(props);
  const shownTasks = [...running, ...ready];
  drawRepoGroups(b, partitionByRepo(shownTasks), thisRepoName(props.ctl, shownTasks), (rows, other) => {
    // The cap is per group and shared by its RUNNING and READY sections, so a long other-repos list cannot push this repo's rows out.
    let budget = perGroup;
    const section = (label: string, role: "running" | "ready", items: HomeDispatchInboxItem[]): void => {
      if (items.length === 0) return;
      b.row([span(label, role), span(` ${items.length}`, "meta")], []);
      // A section that finds the budget already spent shows its header and count and folds its rows into "+N more".
      const list = capped(items, budget);
      budget -= list.length;
      const g = STATE_GLYPH[role];
      for (const item of list) {
        const age = role === "running" && item.elapsedMs !== undefined ? formatAge(item.elapsedMs) : formatAge(now - item.changedAt);
        const meta = [other ? repoTag(item) : "", formatCost(item.costUsd), age].filter(Boolean).join(" · ");
        b.row([span(g.glyph, g.role), span(" "), ...nameSpans(item, cols - meta.length - 8)], [span(meta, "meta")]);
        for (const line of stageLines(item, cols)) b.text(line);
        if (item.shaping) b.text([span(`  Shaping (${plain(item.shaping.state)}): ${clip(plain(item.shaping.summary), cols - 20)}`, "meta")]);
        if (role === "ready") for (const line of wrap(resultOf(item), cols - 2)) b.text([span(`  ${line}`)]);
      }
    };
    section("RUNNING", "running", rows.filter((i) => i.state === "running"));
    section("READY", "ready", rows.filter((i) => i.state === "ready"));
    moreLine(b, rows.length - perGroup);
  });
  if (queued + shelved > 0) {
    const q = STATE_GLYPH.queued;
    b.text([span(q.glyph, q.role), span(` queued ${queued} · shelved ${shelved}`, "meta")]);
  }
  b.hint("i needs you · w workflows · r residents");
  return b.build();
};
