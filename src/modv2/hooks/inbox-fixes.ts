import { isScopedStageFix, SCOPED_STAGE_FIX_CONTRACT, type HomeDispatchFix, type HomeDispatchFixResult, type HomeDispatchInboxItem } from "@shared/home-dispatch.ts";
import { span } from "../../mod/pane/roles.ts";
import { clip, plain, wrap } from "../../mod/pane/text.ts";
import type { PaneNode } from "../../mod/pane/types.ts";
import { cardColumns } from "./inbox-card.ts";

/**
 * The fixes a blocked workflow run offers, drawn and run from the pane. Pure, like the rest of the
 * inbox view: `inbox-controller.ts` holds what the person has chosen between redraws.
 *
 * The pane draws only what the daemon offered. It never decides which fixes are allowed or which
 * count is valid: a fix is named by the identity the daemon sent (`runId`, `fixId`, `requestId`),
 * the count is clamped to the range the daemon sent, and the daemon refuses anything else.
 */

/** The fix a press is for, exactly as the inbox offered it, so a run that moved on since is refused. */
export interface FixTarget {
  taskId: string;
  runId: string;
  fixId: string;
  requestId: string;
}

/** What the person has chosen for the fixes on offer, as the controller keeps it. */
export interface FixProgress {
  /** The rounds chosen for each grant, by `requestId`; a fix with none chosen uses the daemon's suggestion. */
  counts: ReadonlyMap<string, number>;
  /** The fix (`requestId`) whose confirmation is open, if any. One at a time. */
  confirming: string | null;
  /** What was typed for the open confirmation's phrase. */
  phrase: string;
  /** The fix (`requestId`) on its way to the daemon, if any. */
  running: string | null;
}

export const NO_FIX_PROGRESS: FixProgress = { counts: new Map(), confirming: null, phrase: "", running: null };

/** What the fix controls call back into; a subset of the pane's actions. */
export interface FixActions {
  /** Raises or lowers the rounds a grant would add by one, never past the range the daemon offered. */
  fixCount: (fix: FixTarget, delta: 1 | -1) => void;
  /** Runs the fix, or opens its confirmation first when it has one. */
  fixAsk: (fix: FixTarget) => void | Promise<void>;
  /** Backs out of the open confirmation. Nothing is sent. */
  fixCancel: () => void;
  setFixPhrase: (text: string) => void;
  /** Sends the fix once any confirmation has been given; `phrase` is what was typed for one that asks. */
  fixRun: (fix: FixTarget, phrase: string | null) => void | Promise<void>;
}

/** The rounds a grant would add: the person's choice, else the daemon's suggestion, kept inside the range it offered. */
export function grantCount(fix: HomeDispatchFix, chosen: number | undefined): number {
  const grant = fix.grant;
  if (!grant) return 0;
  return Math.max(grant.min, Math.min(grant.max, chosen ?? grant.suggested));
}

interface UnavailableFix {
  reason: string;
  destination: "dashboard" | "session-client";
}

type FixAvailability = { scoped: boolean } & (
  | { requestId: string; unavailable: null }
  | { requestId: null; unavailable: UnavailableFix }
);

/** Scoped fixes must carry a supported disclosure contract, even when the daemon marks them runnable. */
export function fixAvailability(fix: HomeDispatchFix): FixAvailability {
  const scoped = isScopedStageFix(fix.id) || fix.contract !== undefined;
  if (fix.runnable && fix.requestId && (!scoped || fix.contract === SCOPED_STAGE_FIX_CONTRACT)) {
    return { scoped, requestId: fix.requestId, unavailable: null };
  }
  return { scoped, requestId: null, unavailable: scoped
    ? { destination: "session-client", reason: fix.reason ?? "Update Mission Control and the session client to choose this scoped workflow fix." }
    : { destination: "dashboard", reason: fix.reason ?? "Only the dashboard can do this one." } };
}

/** The fix as the live inbox offers it, or undefined when it is gone or is not the one the person read. */
export function offeredFix(item: HomeDispatchInboxItem | undefined, target: FixTarget): HomeDispatchFix | undefined {
  const run = item?.run;
  if (!run || run.runId !== target.runId) return undefined;
  return run.fixes?.find((fix) => fix.id === target.fixId && fixAvailability(fix).requestId === target.requestId);
}

const rounds = (n: number): string => (n === 1 ? "1 round" : `${n} rounds`);

/** The words on a grant's run button, which names the count the person chose, not the one the daemon suggested. */
export function runLabel(fix: HomeDispatchFix, count: number): string {
  return fix.grant ? `Grant ${rounds(count)}` : plain(fix.label);
}

/** The fix's own lines, wrapped to the card so a long explanation is read whole before it is run. */
function wrapped(text: string, columns: number, role: "meta" | "plain" | "strong" | "blocked"): PaneNode[] {
  return wrap(plain(text), columns).map((line) => ({ kind: "text" as const, line: { spans: [span(line, role)] } }));
}

const text = (spans: ReturnType<typeof span>[]): PaneNode => ({ kind: "text", line: { spans } });

/**
 * One blocked run's fixes under its card, the daemon's order kept (the dashboard's own first). Each
 * fix reads its label and explanation before any control; one the dashboard keeps to itself shows its
 * reason and where to do it, and no control. Nothing takes a hotkey: a fix is reached by focus and
 * sent with Enter, never by one stray key, and a letter would be shared by every card at once.
 */
export function fixNodes(item: HomeDispatchInboxItem, progress: FixProgress, paneColumns: number, actions: FixActions): PaneNode[] {
  const run = item.run;
  if (!run?.runId || !run.fixes || run.fixes.length === 0) return [];
  const columns = cardColumns(paneColumns);
  const out: PaneNode[] = [];
  for (const fix of run.fixes) {
    // A one-press move already has its full label on the button.
    const { scoped, unavailable, requestId } = fixAvailability(fix);
    if (scoped) {
      out.push(...wrapped(fix.label, columns, "strong"));
    } else if (unavailable || fix.explanation || fix.grant || fix.confirmation) {
      out.push(text([span(fix.role === "primary" ? "Fix " : "Or  ", "meta"), span(clip(plain(fix.label), columns - 4), "strong")]));
    }
    if (fix.explanation) out.push(...wrapped(fix.explanation, columns, "meta"));
    if (unavailable) {
      out.push(...wrapped(unavailable.reason, columns, "plain"));
      if (unavailable.destination === "dashboard") {
        out.push(...wrapped(fix.link ?? "Do this one in Mission Control ↗", columns, "meta"));
      }
      continue;
    }
    const target: FixTarget = { taskId: item.taskId, runId: run.runId, fixId: fix.id, requestId };
    const running = progress.running === requestId;
    const count = grantCount(fix, progress.counts.get(requestId));
    const grant = fix.grant;
    if (grant) {
      out.push(text([span(`Rounds to add: ${count}`, "plain"), span(` (${grant.min} to ${grant.max})`, "meta")]));
      out.push(
        {
          kind: "button",
          button: { key: `fix-less:${item.taskId}:${fix.id}`, label: "Fewer rounds", group: "action", ...(running || count <= grant.min ? { dim: true } : {}), press: () => actions.fixCount(target, -1) },
        },
        {
          kind: "button",
          button: { key: `fix-more:${item.taskId}:${fix.id}`, label: "More rounds", group: "action", ...(running || count >= grant.max ? { dim: true } : {}), press: () => actions.fixCount(target, 1) },
        },
      );
    }
    const { confirmation } = fix;
    if (progress.confirming === requestId && confirmation) {
      // The daemon words a grant's confirmation for its suggested count. The title here names the count
      // the request will send, and a body written for another count says so rather than contradicting it.
      const title = grant ? `Grant ${rounds(count)}` : confirmation.title;
      out.push(text([span(clip(plain(title), columns), confirmation.danger ? "blocked" : "strong")]));
      out.push(...wrapped(confirmation.body, columns, "meta"));
      if (grant) {
        out.push(text([span(`Rounds to add: ${count}`, "plain")]));
        if (count !== grant.suggested) out.push(...wrapped(`The text above was written for ${rounds(grant.suggested)}. This adds ${rounds(count)}.`, columns, "plain"));
      }
      if (confirmation.requirePhrase !== undefined) {
        out.push(...wrapped(`Type "${confirmation.requirePhrase}" to confirm.`, columns, "plain"));
        out.push({
          kind: "input",
          input: {
            key: `fix-phrase:${item.taskId}:${fix.id}`,
            placeholder: running ? "Sending…" : "Type the phrase",
            value: progress.phrase,
            submitLabel: "Confirm",
            onInput: (value) => actions.setFixPhrase(value),
            onSubmit: (value) => actions.fixRun(target, value),
          },
        });
      }
      out.push(
        {
          kind: "button",
          button: {
            key: `fix-confirm:${item.taskId}:${fix.id}`,
            label: running ? "Running…" : clip(plain(confirmation.confirmLabel), columns - 4),
            group: "action",
            primary: true,
            ...(running ? { dim: true } : {}),
            press: () => actions.fixRun(target, null),
          },
        },
        { kind: "button", button: { key: `fix-cancel:${item.taskId}:${fix.id}`, label: "Cancel", group: "action", ...(running ? { dim: true } : {}), press: () => actions.fixCancel() } },
      );
      if (confirmation.confirmHint) out.push(text([span(clip(plain(confirmation.confirmHint), columns), "meta")]));
      continue;
    }
    out.push({
      kind: "button",
      button: {
        key: `fix:${item.taskId}:${fix.id}`,
        label: running ? "Running…" : clip(runLabel(fix, count), columns - 4),
        group: "action",
        ...(fix.role === "primary" ? { primary: true as const } : {}),
        ...(running ? { dim: true } : {}),
        press: () => actions.fixAsk(target),
      },
    });
  }
  return out;
}

/**
 * Where the run stands after a fix, as the daemon reports it. A grant can hand a run back to a
 * different block (the dashboard does the same), so a run still `blocked` points at its card, which
 * shows what it offers now, rather than reading as if the fix had failed.
 */
function standing(status: HomeDispatchFixResult["status"]): string {
  switch (status) {
    case "blocked":
      return "The run is still blocked; its card shows what it offers now.";
    case "completed":
    case "cancelled":
    case "failed":
      return `The run is ${status}.`;
    default:
      return "The run is active again.";
  }
}

/** The notice after a fix ran, in words that name what changed. */
export function fixDoneText(title: string, fix: HomeDispatchFix, result: HomeDispatchFixResult): string {
  if (result.receipt) return plain(result.receipt);
  if (result.idempotent) return `"${plain(title)}": that fix had already run, so nothing more was applied. ${standing(result.status)}`;
  const what = result.rounds !== undefined ? `Added ${rounds(result.rounds)} to "${plain(title)}"` : `"${plain(title)}": ${plain(fix.label)} done`;
  return `${what}. ${standing(result.status)}`;
}

/** The notice when the run was fixed elsewhere first: the offer the pane held was old, so nothing was granted. */
export const FIX_STALE_TEXT = "This run already moved on, so nothing was granted. The card now shows where it stands.";
