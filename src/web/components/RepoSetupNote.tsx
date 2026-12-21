import { useCallback, useEffect, useRef, useState } from "react";
import {
  REPO_SETUP_FLAG_ID,
  repoSetupCopy,
  repoSetupReceipt,
  type RepoSetupChoice,
  type RepoSetupReason,
  type RepoSetupView,
} from "@shared/repo-setup.ts";
import { chooseRepoSetup, fetchRepoSetup } from "../lib/api.ts";
import { repoSetupRevision, subscribeRepoSetupChanged } from "../lib/repo-setup-signal.ts";
import { useFeatureFlag } from "../useFeatureFlag.ts";
import { missionRouteHash } from "../workflows/useWorkflowRoute.ts";
import { Tooltip } from "./Tooltip.tsx";
import { useClickToDismiss } from "./VoiceCardView.tsx";

/** Long enough to outlast typing in the repository field, short enough to follow a pick at once. */
const READ_DEBOUNCE_MS = 250;

/** What a receipt links to: the setup task it names, or the pull request that blocked the start. */
export type RepoSetupReceiptLink =
  | { kind: "task"; id: string; title: string }
  | { kind: "pull-request"; url: string };

/** The one sentence a choice ended with, and the link it carries, if any. */
export interface RepoSetupReceiptView {
  text: string;
  link: RepoSetupReceiptLink | null;
}

/** Only a web address is ever drawn as a link: the daemon read it from `gh`, and a link is a door. */
function webUrl(value: string | undefined): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:" ? url.href : null;
  } catch {
    return null;
  }
}

/**
 * The agent setup note in the new-task form (`docs/repo-setup.md`, "In the dashboard").
 *
 * For every attached repository whose setup view says `prompt.show`, one row: the shared words
 * (`repoSetupCopy`) naming the repository and what is missing, then **Start agent setup**,
 * **Not now** and **Never for this repository**. Start files a SEPARATE setup task, so nothing
 * here reads or writes the form's own fields or its Submit.
 *
 * It never decides whether to show: the daemon's view does, and the row only draws it. The row
 * keeps no "already shown in this window" memory, so a later visit shows it again for as long as
 * the view calls for it: setup needed, and no Not now, Never or open setup task hiding it. Setup
 * files committed meanwhile end it with no choice made. With the `repo-setup` preview off nothing
 * renders and nothing is fetched.
 */
export function RepoSetupNote({
  repoRoots,
  onNavigate,
}: {
  /** EVERY attached repository, as `StandingInstructionsNote` takes them. */
  repoRoots: readonly string[];
  /** Called when a receipt's Open link is followed, so the form can get out of the way. */
  onNavigate?: () => void;
}): React.JSX.Element | null {
  const enabled = useFeatureFlag(REPO_SETUP_FLAG_ID);
  if (!enabled) return null;
  return <RepoSetupRows repoRoots={repoRoots} onNavigate={onNavigate} />;
}

function RepoSetupRows({ repoRoots, onNavigate }: { repoRoots: readonly string[]; onNavigate?: () => void }): React.JSX.Element | null {
  const roots = [...new Set(repoRoots.map((root) => root.trim()).filter(Boolean))];
  if (roots.length === 0) return null;
  return (
    <>
      {roots.map((root) => <RepoSetupRow key={root} repoRoot={root} onNavigate={onNavigate} />)}
    </>
  );
}

/** One repository's note. Keyed by its path, so a different repository is a different row. */
function RepoSetupRow({ repoRoot, onNavigate }: { repoRoot: string; onNavigate?: () => void }): React.JSX.Element | null {
  const [view, setView] = useState<RepoSetupView | null>(null);
  /**
   * `outcomeUnknown` marks a Start whose answer never arrived (a dropped connection or the
   * deadline): the daemon may have filed the task all the same, so the next read settles it.
   */
  const [receipt, setReceipt] = useState<(RepoSetupReceiptView & { outcomeUnknown?: boolean }) | null>(null);
  const [busy, setBusy] = useState<RepoSetupChoice | null>(null);
  /**
   * The read generation. Anything that makes a held answer out of date (a `repo_setup_changed`, a
   * recorded choice, a refusal) bumps it. A read that returns with an older generation is dropped,
   * so a slow answer never undoes a fresher one, and the `generation` state re-runs the read.
   */
  const generationRef = useRef(0);
  const [generation, setGeneration] = useState(0);
  const immediate = useRef(false);
  /** The repository's main checkout root, as the daemon names it in `repo_setup_changed`. */
  const eventKey = useRef<string | null>(null);
  const seenRevision = useRef(0);
  const reread = useCallback(() => {
    immediate.current = true;
    generationRef.current += 1;
    setGeneration(generationRef.current);
  }, []);

  useEffect(() => {
    const abort = new AbortController();
    const started = generationRef.current;
    // The first read follows the repository field, which is typed into, so it is debounced; a read
    // an event or an answer asked for is not waiting on anyone's typing.
    const delay = immediate.current ? 0 : READ_DEBOUNCE_MS;
    immediate.current = false;
    const timer = setTimeout(() => {
      void fetchRepoSetup(repoRoot, abort.signal).then((next) => {
        if (abort.signal.aborted || generationRef.current !== started || !next) return;
        eventKey.current = next.repoRoot;
        seenRevision.current = repoSetupRevision(next.repoRoot);
        setView(next);
      });
    }, delay);
    return () => {
      clearTimeout(timer);
      abort.abort();
    };
  }, [repoRoot, generation]);

  // The event names the main checkout. Until a read has said which that is, any event may be
  // this repository's, so it counts; after, only one that moved this repository's own revision.
  useEffect(() => subscribeRepoSetupChanged(() => {
    const own = eventKey.current;
    if (own !== null) {
      const revision = repoSetupRevision(own);
      if (revision === seenRevision.current) return;
      seenRevision.current = revision;
    }
    reread();
  }), [reread]);

  // A Start with no answer is settled by the view: a setup task that exists is the one this Start
  // filed (or one another form did first), so say so with its Open link rather than "did not go
  // through". With none, the unavailable receipt stands.
  useEffect(() => {
    const task = view?.prompt.setupTask;
    if (!receipt?.outcomeUnknown || !view || !task) return;
    setReceipt({
      text: repoSetupReceipt({ kind: "existing", repoName: view.repoName, task: { id: task.id, title: task.title } }),
      link: { kind: "task", id: task.id, title: task.title },
    });
  }, [receipt, view]);

  const choose = async (choice: RepoSetupChoice) => {
    if (busy || !view) return;
    setBusy(choice);
    const result = await chooseRepoSetup(view.repoRoot, view.repoName, choice);
    setBusy(null);
    if (result.ok) {
      const { answer } = result;
      // The answer's view is fresher than any read in flight, so those are dropped.
      generationRef.current += 1;
      setView(answer.view);
      // Not now and Never end the row through the view. Start's answer is the shared receipt,
      // with an Open link for any task it names: started, held in the backlog, or existing.
      if (choice === "start") {
        setReceipt({ text: answer.receipt, link: answer.task ? { kind: "task", ...answer.task } : null });
      }
      reread();
      return;
    }
    const refusal = result.refusal;
    const url = refusal?.kind === "open-pr" ? webUrl(refusal.url) : null;
    setReceipt({
      text: result.receipt,
      link: url ? { kind: "pull-request", url } : null,
      ...(choice === "start" && refusal === null ? { outcomeUnknown: true } : {}),
    });
    // A refusal may mean the view moved on (the files were committed, a pull request opened).
    reread();
  };

  if (receipt) {
    return (
      <RepoSetupReceiptBlock
        receipt={receipt}
        onDismiss={() => setReceipt(null)}
        onNavigate={onNavigate}
      />
    );
  }

  if (!view || view.check.state !== "needed" || !view.prompt.show) return null;
  return <RepoSetupChoices repoName={view.repoName} reasons={view.check.reasons} busy={busy !== null} onChoose={(choice) => void choose(choice)} />;
}

/** The row itself: the shared words and the three choices. Pure, so its markup can be asserted. */
export function RepoSetupChoices({
  repoName,
  reasons,
  busy,
  onChoose,
}: {
  repoName: string;
  reasons: readonly RepoSetupReason[];
  busy: boolean;
  onChoose: (choice: RepoSetupChoice) => void;
}): React.JSX.Element {
  const copy = repoSetupCopy({ repoName, reasons });
  return (
    <div className="dispatch-wait-note rs-note" role="group" aria-label={`Agent setup for ${repoName}`}>
      <p className="rs-line">
        <span aria-hidden>&#9881;</span>
        <span>{copy.line}</span>
      </p>
      <div className="rs-actions">
        <Tooltip label="File a separate setup task for this repository. Your own task is not changed">
          <button type="button" className="btn btn-primary" disabled={busy} onClick={() => onChoose("start")}>
            {copy.start}
          </button>
        </Tooltip>
        <Tooltip label={copy.laterHint}>
          <button type="button" className="btn" disabled={busy} onClick={() => onChoose("later")}>
            {copy.later}
          </button>
        </Tooltip>
        <Tooltip label="Stop suggesting agent setup for this repository. Settings > Dispatch lists it, with Ask again">
          <button type="button" className="btn btn-ghost" disabled={busy} onClick={() => onChoose("never")}>
            {copy.never}
          </button>
        </Tooltip>
      </div>
    </div>
  );
}

/**
 * A receipt, the outcome that has already happened. Decided by what the surface drew, never by a
 * list of kinds: a receipt with an Open or pull request link still offers something, so a click
 * leaves it be and the link opens its target; one with no link is a status notice, which hides on
 * a click (not a drag that selects its words) or through its Dismiss button.
 */
export function RepoSetupReceiptBlock({
  receipt,
  onDismiss,
  onNavigate,
}: {
  receipt: RepoSetupReceiptView;
  onDismiss: () => void;
  onNavigate?: () => void;
}): React.JSX.Element {
  const { link } = receipt;
  const bindClickToDismiss = useClickToDismiss();
  const handlers = bindClickToDismiss(link ? undefined : onDismiss);
  return (
    <div className="dispatch-wait-note rs-note rs-receipt" role="status" {...handlers}>
      <p className="rs-line">
        <span aria-hidden>&#10003;</span>
        <span>{receipt.text}</span>
      </p>
      <div className="rs-actions">
        {link?.kind === "task" && (
          <Tooltip label="Open the setup task">
            <a className="settings-link rs-open" href={missionRouteHash({ page: "fleet", task: link.id })}
              aria-label={`Open the setup task: ${link.title}`} onClick={() => onNavigate?.()}>
              Open
            </a>
          </Tooltip>
        )}
        {link?.kind === "pull-request" && (
          <Tooltip label="Open the earlier setup pull request on GitHub">
            <a className="settings-link rs-open" href={link.url} target="_blank" rel="noopener noreferrer">
              Open pull request
            </a>
          </Tooltip>
        )}
        {!link && (
          <Tooltip label="Hide this message">
            <button type="button" className="btn btn-ghost" onClick={onDismiss}>Dismiss</button>
          </Tooltip>
        )}
      </div>
    </div>
  );
}
