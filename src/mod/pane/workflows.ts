import type { HomeDispatchInboxItem } from "@shared/home-dispatch.ts";
import { viewBuilder } from "./builder.ts";
import { addChrome, rowBudget } from "./chrome.ts";
import { capped, drawRepoGroups, moreLine, partitionByRepo, repoTag, thisRepoName } from "./groups.ts";
import { nameSpans } from "./names.ts";
import { stageLines } from "./stages.ts";
import { span, type PaneRole, type PaneSpan } from "./roles.ts";
import { clip, formatAge, plain, wrap } from "./text.ts";
import type { TabRenderer } from "./types.ts";

const CHECK: Record<"passed" | "running" | "failed" | "pending", { glyph: string; role: PaneRole }> = {
  passed: { glyph: "✓", role: "ready" },
  running: { glyph: "●", role: "running" },
  failed: { glyph: "✗", role: "blocked" },
  pending: { glyph: "◌", role: "meta" },
};

type Run = NonNullable<HomeDispatchInboxItem["run"]>;

const REVIEWER: Record<Run["reviewers"][number]["state"], { glyph: string; role: PaneRole }> = {
  queued: CHECK.pending,
  running: CHECK.running,
  retrying: CHECK.running,
  passed: CHECK.passed,
  failed: CHECK.failed,
};

const HINT = "i needs you · t tasks · r residents";

/** Workflows (extras): each run's stage rail, checks, reviewers and any blocked reason, from the inbox's `run` field. */
export const renderWorkflowsTab: TabRenderer = (_host, props) => {
  const b = viewBuilder("workflows", props.placement);
  addChrome(b, props);
  const inbox = props.ctl?.inbox() ?? null;
  const cols = props.bodyColumns;
  const now = props.now ?? Date.now();
  if (!inbox) {
    b.text("Workflows", "strong");
    b.text("Waiting for Mission Control.", "meta");
    b.hint(HINT);
    return b.build();
  }
  const runs = inbox.items.filter((i): i is HomeDispatchInboxItem & { run: Run } => i.run !== undefined);
  b.row([span("Workflows", "strong"), span(" · " + runs.length, "meta")], []);
  if (runs.length === 0) {
    b.text("No workflow is running.", "meta");
    b.hint(HINT);
    return b.build();
  }
  const budget = rowBudget(props);
  drawRepoGroups(b, partitionByRepo(runs), thisRepoName(props.ctl, runs), (rows, other) => {
    const shown = capped(rows, budget);
    for (const item of shown) {
      const run = item.run;
      const blocked = run.blockedReason !== null || item.state === "blocked";
      const status: PaneSpan = span((other ? repoTag(item) + " · " : "") + plain(run.status), blocked ? "blocked" : "meta");
      b.row([span(plain(run.slug) + " v" + run.version, "workflow"), span("  "), ...nameSpans(item, cols - 30)], [status]);
      for (const line of stageLines(item, cols)) b.text(line);
      if (run.checks.length > 0) {
        const parts: PaneSpan[] = [span("  ")];
        run.checks.forEach((check, i) => {
          const c = CHECK[check.state];
          if (i > 0) parts.push(span("  ", "meta"));
          parts.push(span(clip(plain(check.name), 24)), span(" " + c.glyph, c.role));
        });
        b.text(parts);
      }
      for (const reviewer of run.reviewers) {
        const r = REVIEWER[reviewer.state];
        const when = reviewer.endedAt ?? reviewer.startedAt;
        b.row(
          [span("  "), span(r.glyph, r.role), span(" " + plain(reviewer.name)), span(reviewer.model ? " · " + plain(reviewer.model) : "", "meta")],
          [span(reviewer.state + (when ? " · " + formatAge(now - when) : ""), "meta")],
        );
        if (reviewer.failure?.fix) b.text([span("    " + clip(plain(reviewer.failure.fix), cols - 6), "blocked")]);
      }
      if (run.blockedReason) for (const line of wrap(run.blockedReason, cols - 4)) b.text([span("  ✗ " + line, "blocked")]);
    }
    moreLine(b, rows.length - shown.length);
  });
  b.hint(HINT);
  return b.build();
};
