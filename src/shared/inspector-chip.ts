import type { Session } from "./types.ts";

// What the Inspector says about a session's pull request, as one value. Shared so the dashboard's
// chip and the retro offer rule (`retro-offer-rule.ts`) read "clean" from the same function; a
// second spelling of the rule is how an offer ends up disagreeing with the chip beside it.

export type InspectorTone = "insp-failed" | "insp-queued" | "insp-clean" | "insp-findings";

export interface InspectorChipView {
  mark: string;
  /**
   * A union rather than a string, because the rail FILTERS on it. These double as CSS
   * class names, so a rename that updated the helper and `styles.css` would silently
   * turn the rail's suppression off with no type error anywhere.
   */
  tone: InspectorTone;
  /**
   * Reviewed but posted nothing. Its own field rather than prose folded into `title`,
   * so every surface can render the distinction instead of only the one that happens to
   * check `mode` itself. This is the difference the feature's safety story rests on: a
   * bare `⌕ 3` must not read the same whether those three findings are public review
   * comments or were merely recorded.
   */
  dry: boolean;
  title: string;
}

export function inspectorChipView(inspector: Session["inspector"]): InspectorChipView | null {
  if (!inspector) return null;
  const dry = inspector.mode === "dry-run";
  const suffix = dry ? " (dry run - nothing was posted)" : "";
  if (inspector.failed) {
    return {
      mark: "!",
      tone: "insp-failed",
      dry,
      title: `GitHub Inspector: the last review of this pull request did not complete${suffix}`,
    };
  }
  // A head the Local Inspector passed before the pull request opened. Ahead of the round
  // count, because no GitHub round ever runs for it: "not looked at yet" would be wrong.
  const local = inspector.localReviewHeadSha;
  if (local && local === inspector.observedHeadSha && inspector.open === 0) {
    return {
      mark: "✓",
      tone: "insp-clean",
      dry,
      title: `GitHub Inspector: reviewed locally before the pull request opened, at ${local.slice(0, 8)}. `
        + "No GitHub review ran and nothing was posted. Workflow completion is separate.",
    };
  }
  if (inspector.round === 0) {
    // Glyph alone. "Adopted, not looked at yet" is the least urgent thing this chip can
    // say, and it should not cost a single character more than its own presence.
    return {
      mark: "",
      tone: "insp-queued",
      dry,
      title: `GitHub Inspector: adopted for review, not looked at yet${suffix}`,
    };
  }
  if (inspector.open === 0) {
    const head = inspector.reviewedHeadSha;
    const current = !!head && head === inspector.observedHeadSha;
    const published = current && inspector.cleanReviewHeadSha === head;
    const passed = current && (published || dry);
    const conclusion = !current ? "Waiting for the current PR commit to be reviewed."
      : dry ? "" : published ? "Final clean review published." : "Final clean review pending.";
    return {
      mark: passed ? "✓" : "…",
      tone: passed ? "insp-clean" : "insp-queued",
      dry,
      title: `GitHub Inspector: no open findings${head ? ` at ${head.slice(0, 8)}` : ""}${suffix}. ${conclusion ? `${conclusion} ` : ""}Workflow completion is separate.`,
    };
  }
  return {
    mark: `${inspector.open}`,
    tone: "insp-findings",
    dry,
    title:
      `GitHub Inspector: ${inspector.open} open finding${inspector.open === 1 ? "" : "s"} ` +
      `after ${inspector.round} round${inspector.round === 1 ? "" : "s"}${suffix}`,
  };
}
