import { useEffect, useMemo, useRef, useState } from "react";
import {
  announcedSkills,
  currentShaping,
  SHAPER_OUTCOME_WORDS,
  shapingDegradedReason,
  formatShapingDuration,
  shapingEntriesLabel,
  type ShapingReply,
  shapingOverlapLeftOut,
  shapingOverlapWords,
  type ShapingShaperSummary,
  type ShapingSkillSummary,
  type TaskShaping,
  type TaskSkillPrompt,
} from "@shared/shaping.ts";
import { guidanceDeliverySentence } from "@shared/guidance-matching.ts";
import type { Session } from "@shared/types.ts";
import { useFeatureFlag } from "../useFeatureFlag.ts";
import { api, fetchTaskShaping, type TaskShapingView } from "../lib/api.ts";
import type { FileSelectOptions } from "../lib/sessionFiles.ts";
import { currentRepositoryFiles, definitionMatch } from "../lib/shaping-settings.ts";
import { Overlay, OVERLAY_IDS } from "./Overlay.tsx";
import {
  DEFINITIONS_UNREADABLE_WORDS,
  DeliveredText,
  offersOpen,
  ShaperFiles,
  ShapingViewerPanel,
  ShapingViewerTabs,
  useWorktreeStatus,
  viewerTabs,
  type ViewerTabId,
} from "./ShapingViewerTabs.tsx";
import { Tooltip } from "./Tooltip.tsx";

/**
 * What task shaping added to THIS session's turn one, and whether anything was degraded.
 *
 * Every surface here reads one record: `session.task.shaping`, the task's latest launch that
 * reached a worker. It is drawn only while it names the session being drawn and carries the
 * delivery id of the task's binding - the same rule `currentShaping` applies to every task read -
 * so a redispatch, or a handover back to the same session, whose record could not be committed
 * shows nothing rather than the previous delivery's context or `degraded`.
 */

/**
 * The record this session received, or null when it received none or the record describes another
 * session or an earlier delivery to this one. It does not read the `task-shaping` flag; every caller here applies that gate itself.
 */
export function sessionShaping(session: Pick<Session, "id" | "task">): TaskShaping | null {
  const record = session.task?.shaping;
  if (!record) return null;
  // The card carries the task's binding beside the record (`TaskSummary.shapingDelivery`), and the
  // session being drawn is the one the task is bound to, so the whole rule runs here as it does on
  // a task: a record from another session, or from an earlier delivery to this one, shows nothing.
  return currentShaping({ shaping: record, sessionId: session.id, shapingDelivery: session.task?.shapingDelivery ?? null });
}

/**
 * Which launch an opened review belongs to: the record's session and time, and any scope the
 * opener adds (the session and task a header mark was drawn for). A review is open only for the
 * key it was opened under, so a redispatch, a handover or another session's record closes it by
 * construction instead of reopening on a launch nobody clicked.
 */
export function shapingLaunchKey(record: Pick<TaskShaping, "at" | "sessionId">, ...scope: Array<string | null | undefined>): string {
  return [...scope, record.sessionId ?? "", record.at].join(" ");
}

/**
 * The key a reveal is bound to: the launch whose mark was clicked, as the conversation knows it
 * (the record and its task, not the session the mark is drawn in). The mark that asks, the detail
 * that waits across a tab switch and the panel that waits on the text all build it here, so they
 * cannot disagree about which launch a click was for.
 */
export function shapingRevealKey(record: Pick<TaskShaping, "at" | "sessionId">, taskId: string): string {
  return shapingLaunchKey(record, taskId);
}

/** Whether a review opened for `openedFor` is still the one to show for the launch keyed `current`. */
export function reviewIsOpen(openedFor: string | null, current: string | null): boolean {
  return openedFor !== null && openedFor === current;
}

/**
 * Opens one exact checkout-relative path in the session's Files tab. The review's Open file is its
 * only caller, and it always asks for a read-only open.
 */
export type ShapingFileOpener = (path: string, options?: FileSelectOptions) => void;

/** Whether the session's task spans several repositories, so Open shows the primary one's copy. */
export function isMultiRepository(session: Pick<Session, "task">): boolean {
  return (session.task?.repoPrs?.length ?? 0) > 1;
}

/** Where a shaper came from, in the words Settings uses for it. */
const ORIGIN_WORDS: Record<ShapingShaperSummary["origin"], string> = {
  registered: "registered",
  discovered: "found on disk",
};

/**
 * What comparing the task's repositories came to, in words, with what was left out listed under
 * it. Draws nothing for a task with one repository, whose record carries no comparison. The card,
 * the viewer and the dry run all draw this one component, so they cannot word it differently.
 */
export function OverlapNote({ record }: { record: Pick<TaskShaping, "overlap" | "shapers"> }): React.JSX.Element | null {
  const words = shapingOverlapWords(record);
  if (!words) return null;
  const left = shapingOverlapLeftOut(record.overlap);
  return (
    <>
      <p className="task-context-note" role="note">{words}</p>
      {left.length > 0 && (
        <ul className="task-context-left-out" aria-label="Left out because not every repository chose it">
          {left.map((phrase, at) => <li key={at}>{phrase}</li>)}
        </ul>
      )}
    </>
  );
}

/**
 * What cached guidance dispatch did for each repository: where its guidance came from, how complete
 * and old it was, and every warning, from the record alone. Drawn wherever the comparison note is,
 * and nothing at all for a launch the guidance integration did not apply to.
 */
export function GuidanceNote({ record }: { record: Pick<TaskShaping, "guidance" | "at"> }): React.JSX.Element | null {
  const deliveries = record.guidance ?? [];
  if (deliveries.length === 0) return null;
  return (
    <section className="task-context-guidance" aria-label="Guidance matching">
      {deliveries.map((delivery, at) => (
        <div key={`${delivery.repository}-${at}`} className="task-context-guidance-repo">
          <p className="task-context-note" role="note">{guidanceDeliverySentence(delivery, record.at)}</p>
          {delivery.warnings.length > 0 && (
            <ul className="task-context-left-out task-context-guidance-warnings" aria-label={`Guidance warnings for ${delivery.repository}`}>
              {delivery.warnings.map((warning) => <li key={warning.code}>{warning.message}</li>)}
            </ul>
          )}
        </div>
      ))}
    </section>
  );
}

/**
 * The session header's one mark for task shaping: an amber ◬, drawn only while this session's
 * current launch was degraded, shaped like the standing-instructions mark so the header's give-way
 * ladder keeps it past its last rung. An OK launch draws nothing here: its line in the conversation
 * says what came back, and the line's "details" button opens the review.
 *
 * A click asks `reveal` to show the card in the conversation. `reveal` gets the way to open the
 * review dialog directly, to call when there is no card to show so the mark always leads
 * somewhere, and the key of the launch that was clicked (`shapingRevealKey`), so a reveal that has to wait can tell whether that launch is still the one shown.
 */
export function ShapingHeadMark({
  session,
  reveal,
  onOpenFilePath,
}: {
  session: Pick<Session, "id" | "task">;
  reveal: (openDialog: () => void, launchKey: string) => void;
  /** The exact-path opener the dialog's Open file asks, bound to this session. Absent: no Open. */
  onOpenFilePath?: ShapingFileOpener;
}): React.JSX.Element | null {
  const enabled = useFeatureFlag("task-shaping");
  const [openedFor, setOpenedFor] = useState<string | null>(null);
  const record = enabled ? sessionShaping(session) : null;
  const taskId = session.task?.id ?? null;
  // The viewer belongs to the task and launch record the operator opened it on. A session that
  // switches, releases its task or takes another one closes it, rather than reopening it later
  // on a record nobody clicked.
  const launchKey = record ? shapingLaunchKey(record, session.id, taskId) : null;
  // The key the mark is drawn for, or null while it draws nothing. The mark stays mounted while the
  // flag is off or the record is gone, so a review opened earlier is dropped the moment its launch
  // stops being the one shown, and cannot come back by itself when the same record returns.
  const shownKey = record?.state === "degraded" && taskId ? launchKey : null;
  useEffect(() => setOpenedFor(null), [shownKey]);
  const open = reviewIsOpen(openedFor, shownKey);
  if (!shownKey || !record || !taskId) return null;
  return (
    <>
      <Tooltip label={`Context degraded. ${shapingDegradedReason(record)}`}>
        <button
          type="button"
          className="shaping-head-mark"
          aria-label="Context degraded"
          onClick={(event) => {
            event.stopPropagation();
            reveal(() => setOpenedFor(shownKey), shapingRevealKey(record, taskId));
          }}
        >
          ◬
        </button>
      </Tooltip>
      {open && (
        <ShapingViewer
          taskId={taskId}
          record={record}
          onClose={() => setOpenedFor(null)}
          onOpenFilePath={onOpenFilePath}
          multiRepository={isMultiRepository(session)}
        />
      )}
    </>
  );
}

/**
 * What the viewer can say about the delivered text. `none` only when the route answered for
 * this exact launch with no text, or the record itself counts no entries and no announced
 * skills; a missing reply, or one that describes a different launch, is `unavailable`, never
 * "no context was added". A skills-only launch counts no entries but did deliver its skills
 * section, so a failed read of it is `unavailable` too.
 */
export function deliveredState(
  view: TaskShapingView | null | "loading",
  record: TaskShaping,
): { kind: "loading" } | { kind: "text"; text: string } | { kind: "none" } | { kind: "unavailable" } {
  if (view === "loading") return { kind: "loading" };
  const matches = view !== null && view.summary.sessionId === record.sessionId && view.summary.at === record.at;
  if (matches && view.text) return { kind: "text", text: view.text };
  if (matches || (record.entries === 0 && announcedSkills(record).length === 0)) return { kind: "none" };
  return { kind: "unavailable" };
}

/**
 * The config view and the folder scan, as the dialog reads them to tell whether a shaper's
 * definition is still the one a launch ran: `loading` until the one read answers, null when it
 * could not be read (a daemon with task shaping off, or unreachable).
 */
type ShapingSources = Pick<ShapingReply, "config" | "discovered"> | null | "loading";

/** The config view and the folder scan as the daemon answers now, or null when they cannot be read. */
async function readShapingSources(signal?: AbortSignal): Promise<ShapingSources> {
  try {
    const reply = await api.getShaping(signal);
    return reply.ok && reply.config ? { config: reply.config, discovered: reply.discovered ?? [] } : null;
  } catch {
    return null;
  }
}

/**
 * "Context this session received": a state line, then three tabs. Delivered text is the section
 * exactly as turn one carried it, with find and Copy text. Shapers is every shaper's outcome, and
 * for a repository-files shaper the files it reads. Skills is the routed skills, drawn only when
 * there are some. The section is shown as delivered, never split back into entries: the engine
 * owns its format, and a shaper's body may contain any heading it likes.
 *
 * A shaper's files get **Open** only while the definition configured now is the one this launch
 * ran (`definitionMatch`), and it asks `onOpenFilePath` for a read-only open, so looking at a
 * file the agent was given does not edit it. The one exception is Files' own: a file that already
 * holds unsaved edits in that window opens as it is, editable, so no edit is hidden
 * (`applyReadOnlyRequest` in `lib/sessionFiles.ts`).
 */
export function ShapingViewer({
  taskId,
  record,
  onClose,
  onOpenFilePath,
  multiRepository = false,
}: {
  taskId: string;
  record: TaskShaping;
  onClose: () => void;
  /** Opens an exact path in the session's Files tab. Absent where the surface has no Files. */
  onOpenFilePath?: ShapingFileOpener;
  /** The task spans several repositories, and Files shows the primary repository's copy. */
  multiRepository?: boolean;
}): React.JSX.Element {
  const [view, setView] = useState<TaskShapingView | null | "loading">("loading");
  useEffect(() => {
    const abort = new AbortController();
    setView("loading");
    void fetchTaskShaping(taskId, abort.signal).then((next) => {
      if (!abort.signal.aborted) setView(next);
    });
    return () => abort.abort();
  }, [taskId, record.at, record.sessionId]);
  // The config view and the folder scan, read when the dialog opens and again when Open is clicked.
  // `GET /api/shaping` is a read, and rescanning the shapers folder is what it does today; the scan
  // is what a folder shaper's definition is compared with.
  const [sources, setSources] = useState<ShapingSources>("loading");
  useEffect(() => {
    const abort = new AbortController();
    void readShapingSources(abort.signal).then((read) => {
      if (!abort.signal.aborted) setSources(read);
    });
    return () => abort.abort();
  }, []);
  const [tab, setTab] = useState<ViewerTabId>("delivered");
  const [findOpen, setFindOpen] = useState(false);
  // The route answers for the task's current session. A reply that describes another launch
  // than the one this chip was drawn from is not shown as this session's.
  const delivered = deliveredState(view, record);
  const tabs = viewerTabs(record);
  const shown = tabs.includes(tab) ? tab : "delivered";
  // Whether the review is still on screen. An Open click's definition check can outlast it, and
  // a review that was closed must not open a file, or switch the session to Files, afterwards.
  const onScreen = useRef(true);
  useEffect(() => {
    onScreen.current = true;
    return () => {
      onScreen.current = false;
    };
  }, []);
  // Set when the read made on an Open click failed: what was shown can no longer be confirmed.
  const [unconfirmed, setUnconfirmed] = useState(false);
  const files = useMemo(() => record.shapers.map((shaper) => {
    if (sources === "loading" || sources === null) return { match: "unknown" as const, files: null };
    const definitions = { config: sources.config, discovered: sources.discovered };
    return {
      match: unconfirmed ? "unknown" as const : definitionMatch(definitions, shaper),
      files: currentRepositoryFiles(definitions, shaper.id),
    };
  }), [record.shapers, sources, unconfirmed]);
  const worktree = useWorktreeStatus(record.sessionId, offersOpen(files, onOpenFilePath !== undefined));
  return (
    <Overlay
      id={OVERLAY_IDS.shapingContext}
      onClose={onClose}
      // Escape peels find off first, as in every find bar here, and the dialog on the next press.
      onEscape={() => {
        if (!findOpen) return false;
        setFindOpen(false);
        return true;
      }}
      className="modal task-context-modal"
      role="dialog"
      ariaLabel="Context this session received"
    >
      <>
        <h3>Context this session received</h3>
        <p className="settings-hint">
          Recorded when turn one reached this session. Task shaping added it after the task&apos;s
          own instructions, and it cannot relax them.
        </p>
        <p className={`task-context-state${record.state === "degraded" ? " is-degraded" : ""}`}>
          {record.state === "degraded" ? "Degraded" : "OK"}: {shapingEntriesLabel(record.entries)}, {record.bytes} bytes, in{" "}
          {formatShapingDuration(record.durationMs)}.
        </p>
        {record.truncated && (
          <p className="task-context-note" role="note">
            Truncated: some context did not fit and was cut or left out
            {record.limit ? ` (${record.limit.reason}, so the section had ${record.limit.bytes} bytes).` : "."}
          </p>
        )}
        <OverlapNote record={record} />
        <GuidanceNote record={record} />
        {/* The find bar lives on the Delivered text tab only, so leaving it ends find: an Escape on another
            tab must close the dialog, not a bar that is no longer drawn. */}
        <ShapingViewerTabs tabs={tabs} current={shown} onChoose={(next) => {
          setFindOpen(false);
          setTab(next);
        }} />
        <ShapingViewerPanel tab={shown}>
          {shown === "delivered" ? (
            delivered.kind === "loading" ? (
              <p className="task-context-empty">Loading what was delivered…</p>
            ) : delivered.kind === "text" ? (
              <DeliveredText
                text={delivered.text}
                findOpen={findOpen}
                onFindOpen={() => setFindOpen(true)}
                onFindClose={() => setFindOpen(false)}
              />
            ) : delivered.kind === "unavailable" ? (
              <p className="task-context-empty" role="note">
                The delivered text could not be loaded for this launch. The Shapers tab has its record.
              </p>
            ) : (
              <p className="task-context-empty">No context was added to turn one.</p>
            )
          ) : shown === "shapers" ? (
            <>
            {sources === null && (
              // The read that says whether each shaper's definition is still the one that ran failed,
              // so no row can show a file list or say why it has none: say so once, for the tab.
              <p className="task-context-note" role="note">{DEFINITIONS_UNREADABLE_WORDS}</p>
            )}
            <ul className="task-context-shapers" aria-label="Shapers">
              {record.shapers.map((shaper, at) => (
                <li key={shaper.id} className={`task-context-shaper is-${shaper.outcome}`} aria-label={`${shaper.label}: ${SHAPER_OUTCOME_WORDS[shaper.outcome]}`}>
                  <span className="task-context-shaper-head">
                    <strong>{shaper.label}</strong>
                    <span className="task-context-outcome">{SHAPER_OUTCOME_WORDS[shaper.outcome]}</span>
                  </span>
                  <span className="task-context-shaper-facts">
                    {shaper.stage} · {ORIGIN_WORDS[shaper.origin]} · {formatShapingDuration(shaper.durationMs)} · {shapingEntriesLabel(shaper.entries)}
                    {shaper.version ? ` · version ${shaper.version}` : ""}
                    {shaper.truncated ? " · truncated" : ""}
                  </span>
                  {shaper.sha256 && (
                    // Which definition ran: the manifest's bytes for a folder shaper, the stored entry for a registered one.
                    <span className="task-context-definition">
                      Definition{" "}
                      <Tooltip label={`sha256 ${shaper.sha256}`} focusable>
                        <code>sha256 {shaper.sha256.slice(0, 12)}</code>
                      </Tooltip>
                    </span>
                  )}
                  {shaper.reason && <span className="task-context-reason">{shaper.reason}</span>}
                  {shaper.redacted && (
                    <span className="task-context-note" role="note">A credential value was removed from this shaper&apos;s reply.</span>
                  )}
                  {files[at]!.files !== null && (
                    <ShaperFiles
                      label={shaper.label}
                      files={files[at]!.files!}
                      match={files[at]!.match}
                      worktree={worktree}
                      multiRepository={multiRepository}
                      // The file opens in the Files tab behind this dialog, so the dialog steps aside.
                      onOpen={onOpenFilePath ? (path, options) => {
                        // The definition can change while the dialog stays open, so the match shown
                        // is read again now. Only a match that still holds opens the file; any other
                        // answer redraws the list as it is, and nothing opens. A read that fails leaves
                        // the list in place with the match marked unconfirmed, and nothing opens.
                        void readShapingSources().then((fresh) => {
                          if (!onScreen.current) return;
                          setUnconfirmed(fresh === null);
                          if (fresh === null || fresh === "loading") return;
                          setSources(fresh);
                          if (definitionMatch(fresh, shaper) !== "match") return;
                          onOpenFilePath(path, options);
                          onClose();
                        });
                      } : undefined}
                    />
                  )}
                </li>
              ))}
            </ul>
            </>
          ) : (
            <RoutedSkills
              skills={record.skills ?? []}
              shapers={record.shapers}
              afterWork={view !== null && view !== "loading" && view.summary.at === record.at ? view.afterWork ?? null : null}
              loading={view === "loading"}
            />
          )}
        </ShapingViewerPanel>
        <footer className="modal-foot">
          <Tooltip label="Close">
            <button data-dialog-default type="button" className="btn" onClick={onClose}>
              Close
            </button>
          </Tooltip>
        </footer>
      </>
    </Overlay>
  );
}

const SKILL_STATE_WORDS: Record<ShapingSkillSummary["state"], string> = {
  announced: "Announced",
  superseded: "Superseded",
  unavailable: "Unavailable",
  unsupported: "Unsupported",
  dropped: "Left out",
};

const SKILL_WHEN_WORDS: Record<string, string> = {
  "task-start": "at the start",
  during: "during the work",
  "after-work": "after the work",
};

function clockTime(at: number): string {
  return new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

/** Whether, and when, an after-work skill was prompted, in one phrase. */
export function afterWorkPromptWords(prompt: TaskSkillPrompt | null, name: string, loading: boolean): string {
  if (loading) return "Checking whether it was prompted…";
  if (!prompt) return "Not prompted yet: Mission Control prompts it when the work is complete.";
  switch (prompt.state) {
    case "delivered":
      return prompt.skills.includes(name)
        ? `Prompted${prompt.deliveredAt !== null ? ` at ${clockTime(prompt.deliveredAt)}` : ""}.`
        : `Not prompted: ${prompt.reason ?? "it did not resolve when the work was complete."}`;
    case "queued":
      return "Prompt queued: it goes to the session when the current turn ends.";
    case "held":
      return "Prompt held until Foreman's wrap-up is answered.";
    case "waiting":
      return `Prompt waiting for the session to take it${prompt.reason ? `: ${prompt.reason}` : "."}`;
    case "skipped":
      return `Not prompted: ${prompt.reason ?? "no skill was left to prompt."}`;
    case "not_delivered":
      return `Not delivered: ${prompt.reason ?? "the prompt could not be sent."}`;
  }
}

/**
 * "Skills for this task" in the viewer: every routed skill with when it applies, why the router
 * chose it, which router, whether Mission Control could check it, and what became of it. An
 * after-work skill also says whether and when it was prompted.
 */
export function RoutedSkills({
  skills,
  shapers,
  afterWork,
  loading = false,
}: {
  skills: readonly ShapingSkillSummary[];
  shapers: readonly ShapingShaperSummary[];
  /** The launch's prompt row, null when none was written, or undefined for a dry run, which prompts nothing. */
  afterWork: TaskSkillPrompt | null | undefined;
  loading?: boolean;
}): React.JSX.Element {
  const routerLabel = (id: string) => shapers.find((shaper) => shaper.id === id)?.label ?? id;
  return (
    <section className="task-context-skills" aria-label="Skills for this task">
      <span className="task-context-delivered-head">Skills for this task</span>
      <ul className="task-context-shapers" aria-label="Routed skills">
        {skills.map((skill) => (
          <li
            key={skill.name}
            className={`task-context-shaper task-context-skill${skill.state === "announced" ? " is-ok" : ""}`}
            aria-label={`${skill.name}: ${SKILL_STATE_WORDS[skill.state]}`}
          >
            <span className="task-context-shaper-head">
              <strong><code>{skill.name}</code></strong>
              <span className="task-context-outcome">{SKILL_STATE_WORDS[skill.state]}</span>
            </span>
            <span className="task-context-shaper-facts">
              {Object.hasOwn(SKILL_WHEN_WORDS, skill.lifecyclePoint) ? SKILL_WHEN_WORDS[skill.lifecyclePoint] : skill.lifecyclePoint} · routed by {routerLabel(skill.shaper)} ·{" "}
              {skill.verified ? "verified in the skill catalog" : "not verified"}
              {skill.repositories.length > 0 ? ` · ${skill.repositories.join(", ")}` : ""}
            </span>
            <span className="task-context-definition">
              Reason <code>{skill.reasonId}</code>
            </span>
            {skill.reason && <span className="task-context-reason">{skill.reason}</span>}
            {skill.state === "announced" && skill.lifecyclePoint === "after-work" && afterWork !== undefined && (
              <span className="task-context-note" role="note">{afterWorkPromptWords(afterWork, skill.name, loading)}</span>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}

/** The board card's marker: present only when this session's launch was shaped and degraded. */
export function ShapingTileFlag({ session }: { session: Pick<Session, "id" | "task"> }): React.JSX.Element | null {
  const enabled = useFeatureFlag("task-shaping");
  const record = enabled ? sessionShaping(session) : null;
  if (record?.state !== "degraded") return null;
  return (
    <Tooltip label={`Context degraded. ${shapingDegradedReason(record)}`} focusable>
      <span className="tile-flag tf-shaping">context degraded</span>
    </Tooltip>
  );
}

/** The rail row's marker, glyph only: the rail has one line of room. */
export function ShapingRailMark({ session }: { session: Pick<Session, "id" | "task"> }): React.JSX.Element | null {
  const enabled = useFeatureFlag("task-shaping");
  const record = enabled ? sessionShaping(session) : null;
  if (record?.state !== "degraded") return null;
  return (
    <Tooltip label={`Context degraded. ${shapingDegradedReason(record)}`}>
      <span className="rail-shaping" role="img" aria-label="Context degraded">◬</span>
    </Tooltip>
  );
}
