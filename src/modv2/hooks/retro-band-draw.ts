import type { HomeDispatchRetroBand, HomeDispatchRetroBandRetro, HomeDispatchRetroBandTask } from "@shared/home-dispatch-retro-band.ts";
import { plain } from "../../mod/pane/text.ts";
import {
  ANY_TAB,
  GLYPH,
  STEPS,
  anyBlocked,
  anyTasks,
  clip,
  decidedCount,
  elapsed,
  heldFor,
  listAt,
  markOf,
  memoriesOf,
  selectedId,
  tabsOf,
  textOf,
  type Decision,
  type Memory,
  type RetroBandChoice,
  type Role,
  type StartNote,
} from "./retro-band-model.ts";

/**
 * The retro band as elements (`/mission-control-retros`), in the workflow band's frame: an accent rule,
 * the retros as tabs, the selected retro's title and its loop as a track, then what that stage needs, and
 * a hint line. A review is a list: Enter opens a memory in the reader pane beside the chat
 * (`retro-reader-draw.ts`), where it is read and decided. Pure: the elements and the actions come in, so
 * the markup is tested with a recorder. Every colour is a theme key, and a glyph or a word carries each
 * meaning too. Claude Code refuses a tree whose text holds an escape, so every string the daemon sent goes
 * through `plain` first (the model does it for a memory's words).
 */

/** Every element the band draws has a key under this, so its focus and keys are told from the banner's and the launcher's. */
export const RETRO_BAND_KEY = "retro-band";
export const RETRO_MEMORY_KEY = `${RETRO_BAND_KEY}:memory:`;
const KEY = RETRO_BAND_KEY;

type Element = (props: Record<string, unknown>) => unknown;
export interface RetroBandElements {
  Box: Element;
  Text: Element;
  Button: Element;
  Input: Element;
  /** Absent on a surface without links: the pull request's address is then printed. */
  Link?: Element;
}

export interface RetroBandActions {
  pickTab: (id: string) => void;
  read: (retroId: string, memoryId: string) => void;
  submit: (retroId: string) => void;
  dismiss: (retroId: string) => void;
  start: (retroId: string) => void;
  filter: (text: string) => void;
  startAny: (taskId: string) => void;
  /** Closes a note under a retro, or the one that says its text was typed and not submitted. */
  clearNote: (id: string) => void;
}

export interface RetroBandFrame {
  columns: number;
  /** Whether the ring is on one of the band's rows, so its own keys (Esc) answer. */
  isFocused: boolean;
  /** The memory open in the reader pane, as `<retroId>:<memoryId>`, marked on its row. */
  reading: string | null;
  now: number;
  /** The band's one-press combination as a keycap, shown in its title; absent while the preview is off. */
  chord?: string;
}

/** What one drawing shows: the retros, what the person chose, and how the last poll went. */
export interface RetroBandDrawing {
  band: HomeDispatchRetroBand;
  choice: RetroBandChoice;
  notes: Readonly<Record<string, StartNote>>;
  problem: string | null;
  loaded: boolean;
}

export const HINT_CLOSE_FOCUSED = "esc close";
export const HINT_CLOSE_AT_PROMPT = "/mission-control-retros to close";

/** Text reads best at a line length people can follow. */
const READ_WIDTH = 84;

/** A decision as the pill names it while it is held, and once it is final. */
export const PILL: Record<Decision, { now: string; final: string; role: Role }> = {
  commit: { now: "Commit", final: "Committed", role: "success" },
  skip: { now: "Skip", final: "Skipped", role: "inactive" },
  rewrite: { now: "Rewrite", final: "Rewritten", role: "suggestion" },
};

/** The decision as a filled chip: its word carries the meaning, the colour only helps. */
export function drawPill(ui: Pick<RetroBandElements, "Text">, key: string, decision: Decision, final = false): unknown {
  const pill = PILL[decision];
  return ui.Text({ key, backgroundColor: pill.role, color: "inverseText", bold: true, children: ` ${final ? pill.final : pill.now} ` });
}

/** The hint line for a stage. */
export function hintFor(retro: HomeDispatchRetroBandRetro | null, frame: Pick<RetroBandFrame, "isFocused">, startable: boolean): string {
  const close = frame.isFocused ? HINT_CLOSE_FOCUSED : HINT_CLOSE_AT_PROMPT;
  if (!retro) return `↑↓ choose · ⏎ start a retro · ←→ retro · ${close}`;
  if (retro.stage === "review") return `↑↓ choose · ⏎ read beside the chat · ←→ retro · ${close}`;
  if (retro.stage === "offered" && startable) return `⏎ start retro · ←→ retro · ${close}`;
  return `←→ retro · ${close}`;
}

export function drawRetroBand(ui: RetroBandElements, frame: RetroBandFrame, drawing: RetroBandDrawing, actions: RetroBandActions): unknown {
  const { band, choice, notes, problem, loaded } = drawing;
  const t = (key: string, children: unknown, props: Record<string, unknown> = {}) => ui.Text({ key: `${KEY}:${key}`, ...props, children });
  const inner = Math.max(24, frame.columns - 2);
  const legend = [
    ["needs", GLYPH.needs, "warning", " needs you  "],
    ["running", GLYPH.running, "claude", " running  "],
    ["offered", GLYPH.offered, "suggestion", " worth running  "],
    ["done", GLYPH.done, "success", " done"],
  ] as const;
  const framed = (body: unknown[], hint: string) => ui.Box({
    key: KEY,
    flexDirection: "column",
    children: [
      t("rule", "─".repeat(Math.max(1, frame.columns)), { color: "suggestion" }),
      ...(frame.chord ? [t("title", ` Retro ${frame.chord}`, { bold: true })] : []),
      ui.Box({
        key: `${KEY}:body`,
        flexDirection: "column",
        paddingX: 1,
        children: [
          ...body,
          t("gap:hint", " "),
          ui.Box({
            key: `${KEY}:hint`,
            justifyContent: "space-between",
            flexWrap: "wrap",
            columnGap: 2,
            children: [
              t("hint:keys", hint, { dimColor: true }),
              t("legend", legend.flatMap(([name, glyph, role, words]) => [
                t(`legend:${name}:glyph`, glyph, { color: role }),
                t(`legend:${name}:words`, words, { dimColor: true }),
              ])),
            ],
          }),
        ],
      }),
    ],
  });

  const retro = selectedRetroOf(choice, band);
  const id = selectedId(choice, band);
  const tabs = drawTabs(ui, band, id, actions);
  if (!loaded && band.retros.length === 0 && band.history.length === 0 && band.others.length === 0) {
    const words = problem === null ? "Loading retros…" : plain(problem);
    return framed([tabs, t("gap:tabs", " "), t("empty", words, problem ? { color: "error" } : { dimColor: true })], hintFor(null, frame, false));
  }
  const body = retro ? drawRetro(ui, inner, frame, drawing, retro, actions) : drawAnyTask(ui, inner, drawing, actions);
  const note = problem ? [t("problem", `${plain(problem)} What is drawn may be out of date.`, { color: "error" })] : [];
  const startable = retro !== null && retro.stage === "offered" && notes[retro.id]?.sticky !== true;
  return framed([tabs, t("gap:tabs", " "), body, ...note], hintFor(retro, frame, startable));
}

function selectedRetroOf(choice: RetroBandChoice, band: HomeDispatchRetroBand): HomeDispatchRetroBandRetro | null {
  const id = selectedId(choice, band);
  return [...band.retros, ...band.history].find((retro) => retro.id === id) ?? null;
}

function drawTabs(ui: RetroBandElements, band: HomeDispatchRetroBand, id: string, actions: RetroBandActions): unknown {
  const { active, history } = tabsOf(band);
  const tab = (retro: HomeDispatchRetroBandRetro, isHistory: boolean) => {
    const mark = markOf(retro.stage);
    const name = clip(plain(retro.title), 22);
    const k = `${KEY}:tab:${retro.id}`;
    return ui.Button({
      key: k,
      plain: true,
      label: plain(retro.title),
      onPress: () => actions.pickTab(retro.id),
      children: retro.id === id
        ? ui.Text({ key: `${k}:chip`, backgroundColor: "suggestion", color: "inverseText", bold: true, children: ` ${mark.glyph} ${name} ` })
        : ui.Text({
          key: `${k}:plain`,
          children: [
            ui.Text({ key: `${k}:glyph`, ...(isHistory ? { dimColor: true } : { color: mark.role }), children: ` ${mark.glyph}` }),
            ui.Text({ key: `${k}:name`, dimColor: isHistory, children: ` ${name} ` }),
          ],
        }),
    });
  };
  return ui.Box({
    key: `${KEY}:tabs`,
    gap: 1,
    flexWrap: "wrap",
    children: [
      ...active.map((retro) => tab(retro, false)),
      ...(history.length > 0 ? [ui.Text({ key: `${KEY}:divider`, dimColor: true, children: "│ history" })] : []),
      ...history.map((retro) => tab(retro, true)),
      ui.Button({
        key: `${KEY}:tab:${ANY_TAB}`,
        plain: true,
        label: "Any task",
        onPress: () => actions.pickTab(ANY_TAB),
        children: id === ANY_TAB
          ? ui.Text({ key: `${KEY}:tab:any:chip`, backgroundColor: "suggestion", color: "inverseText", bold: true, children: " + Any task " })
          : ui.Text({ key: `${KEY}:tab:any:plain`, dimColor: true, children: " + Any task " }),
      }),
    ],
  });
}

/** The loop as a connected track: done steps joined in green, the current one ringed, the rest dim. */
function drawTrack(ui: RetroBandElements, retro: HomeDispatchRetroBandRetro, now: number): unknown {
  const at = STEPS.findIndex((step) => step.stage === retro.stage);
  return ui.Text({
    key: `${KEY}:track`,
    wrap: "truncate",
    children: STEPS.map((step, i) => {
      const isDone = retro.stage === "done" || i < at;
      const isNow = i === at && retro.stage !== "done";
      const needsYou = isNow && retro.stage === "review";
      const glyph = isDone ? GLYPH.needs : isNow ? GLYPH.now : GLYPH.none;
      const role: Role = isDone ? "success" : needsYou ? "warning" : isNow ? "claude" : "inactive";
      const time = isNow && !needsYou ? ` ${elapsed(now - retro.stageAt)}` : "";
      const joined = retro.stage === "done" || i <= at;
      const k = `${KEY}:step:${step.stage}`;
      return ui.Text({
        key: k,
        children: [
          ...(i > 0 ? [ui.Text({ key: `${k}:join`, color: joined ? "success" : "inactive", dimColor: !joined, children: joined ? " ━━━ " : " ─── " })] : []),
          ui.Text({ key: `${k}:glyph`, color: role, children: glyph }),
          ui.Text({ key: `${k}:words`, bold: isNow, ...(needsYou ? { color: "warning" } : {}), dimColor: !isNow && !isDone, children: ` ${step.words}${time}` }),
        ],
      });
    }),
  });
}

function drawRetro(ui: RetroBandElements, inner: number, frame: RetroBandFrame, drawing: RetroBandDrawing, retro: HomeDispatchRetroBandRetro, actions: RetroBandActions): unknown {
  const t = (key: string, children: unknown, props: Record<string, unknown> = {}) => ui.Text({ key: `${KEY}:${key}`, ...props, children });
  const note = drawing.notes[retro.id];
  return ui.Box({
    key: `${KEY}:retro:${retro.id}`,
    flexDirection: "column",
    children: [
      t("heading", [t("heading:title", plain(retro.title), { bold: true }), t("heading:worker", `  ${plain(retro.worker)}${retro.repoName ? ` · ${plain(retro.repoName)}` : ""}`, { dimColor: true })], { wrap: "truncate" }),
      ...(retro.stage === "offered" ? [] : [t("gap:track", " "), drawTrack(ui, retro, frame.now)]),
      t("gap:body", " "),
      stageBody(ui, inner, frame, drawing, retro, actions),
      ...(note && !note.sticky ? [drawNote(ui, retro.id, note, actions)] : []),
    ],
  });
}

/** The text is in the worker's prompt box and was not submitted: starting again would type it twice, so the text is shown and no Start is offered. */
function drawPasted(ui: RetroBandElements, id: string, note: StartNote, actions: RetroBandActions): unknown[] {
  const t = (key: string, children: unknown, props: Record<string, unknown> = {}) => ui.Text({ key: `${KEY}:${key}`, ...props, children });
  return [
    t(`pasted:${id}`, `   ${plain(note.text)}`, { color: "error" }),
    ui.Button({ key: `${KEY}:submitted:${id}`, plain: true, label: "I've submitted it", onPress: () => actions.clearNote(id), children: [t(`submitted:glyph:${id}`, "❯ ", { color: "suggestion" }), t(`submitted:words:${id}`, "I've submitted it", { bold: true })] }),
  ];
}

/** A settled result line under a retro: one plain button, so a click closes it and its Dismiss label is the keyboard's way to the same. */
function drawNote(ui: RetroBandElements, id: string, note: StartNote, actions: RetroBandActions): unknown {
  const k = `${KEY}:note:${id}`;
  return ui.Button({
    key: k,
    plain: true,
    label: "Dismiss",
    onPress: () => actions.clearNote(id),
    children: [
      ui.Text({ key: `${k}:text`, color: note.tone === "error" ? "error" : "success", children: `${note.tone === "error" ? "✗" : "✓"} ${plain(note.text)}` }),
      ui.Text({ key: `${k}:dismiss`, dimColor: true, children: "  Dismiss" }),
    ],
  });
}

/** What Start does, in words, from what the daemon says it will do. */
function startsHow(startsAs: HomeDispatchRetroBandRetro["startsAs"], worker: string): string {
  switch (startsAs) {
    case "session": return `   ${worker} cannot be typed into, so starting opens a new retro session right away.`;
    case "followUp": return `   ${worker}'s pull request merged, so starting runs the retro as a follow-up task of its own.`;
    case "backlog": return "   The retro is filed in the backlog and has not started. Starting runs it now.";
    case "typed":
    case null: return `   ${worker} is live, so the retro is typed into its session.`;
  }
}

const because = (retro: HomeDispatchRetroBandRetro): string => {
  const words = retro.because.map(plain).filter((reason) => reason !== "");
  return words.length > 0 ? words.join(" · ") : "its work is done";
};

function stageBody(ui: RetroBandElements, inner: number, frame: RetroBandFrame, drawing: RetroBandDrawing, retro: HomeDispatchRetroBandRetro, actions: RetroBandActions): unknown {
  const t = (key: string, children: unknown, props: Record<string, unknown> = {}) => ui.Text({ key: `${KEY}:${key}`, ...props, children });
  const worker = plain(retro.worker);
  switch (retro.stage) {
    case "offered": {
      const note = drawing.notes[retro.id];
      const how = startsHow(retro.startsAs, worker);
      const sticky = note?.sticky === true;
      return ui.Box({
        key: `${KEY}:offer`,
        flexDirection: "column",
        children: [
          t("offer:why", [t("offer:glyph", `${GLYPH.offered}  A retro is worth running`, { color: "suggestion" }), t("offer:because", `  ${because(retro)}`, { dimColor: true })]),
          ...(sticky
            ? drawPasted(ui, retro.id, note, actions)
            : [
              t("offer:how", how, { dimColor: true }),
              t("gap:offer", " "),
              ui.Button({ key: `${KEY}:start:${retro.id}`, plain: true, label: "Start retro", onPress: () => actions.start(retro.id), children: [t("start:glyph", "❯ ", { color: "suggestion" }), t("start:words", "Start retro", { bold: true }), t("start:key", "   ⏎", { dimColor: true })] }),
            ]),
        ],
      });
    }
    case "started":
      return t("wait", `The retro reached ${worker}. Drafting starts when it picks the retro up.`, { dimColor: true });
    case "drafting":
      return ui.Box({
        key: `${KEY}:wait`,
        flexDirection: "column",
        children: [t("wait:1", `${worker} is reading its own transcript and choosing the memories worth keeping.`, { dimColor: true }), t("wait:2", "They open here for your review when they are ready.", { dimColor: true })],
      });
    case "review":
      return drawList(ui, inner, frame, drawing, retro, actions);
    case "committing": {
      const memories = retro.review ? memoriesOf(retro.review.form, heldFor(drawing.choice, retro)) : [];
      const kept = memories.filter((m) => m.answer && m.answer.decision !== "skip").length;
      return t("wait", kept > 0 ? `${worker} is writing ${kept} ${kept === 1 ? "memory" : "memories"} and committing them.` : `${worker} is committing the memories you approved.`, { dimColor: true });
    }
    case "done":
      return drawDone(ui, inner, retro);
  }
}

/** The review meter: one cell per memory, filled as each is decided. */
function drawMeter(ui: RetroBandElements, memories: readonly Memory[]): unknown {
  const n = memories.length;
  const d = decidedCount(memories);
  return ui.Text({
    key: `${KEY}:meter`,
    children: [
      ui.Text({ key: `${KEY}:meter:filled`, color: d === n ? "success" : "warning", children: "▰".repeat(d) }),
      ui.Text({ key: `${KEY}:meter:empty`, dimColor: true, children: "▱".repeat(n - d) }),
      ui.Text({ key: `${KEY}:meter:count`, bold: true, children: `  ${d} of ${n} decided` }),
      ui.Text({ key: `${KEY}:meter:note`, dimColor: true, children: d === n ? "  ·  ready to submit" : "  ·  nothing is written that you do not approve" }),
    ],
  });
}

/** One dim line of what the memory would write, for the row under the cursor. */
const peekOf = (memory: Memory, columns: number): string => clip(textOf(memory).replace(/[`*#]/g, "").replace(/\s*\n+\s*/g, " "), columns);

function drawList(ui: RetroBandElements, inner: number, frame: RetroBandFrame, drawing: RetroBandDrawing, retro: HomeDispatchRetroBandRetro, actions: RetroBandActions): unknown {
  const t = (key: string, children: unknown, props: Record<string, unknown> = {}) => ui.Text({ key: `${KEY}:${key}`, ...props, children });
  if (!retro.review) return t("review:none", "The review is not readable here. Answer it in the dashboard.", { dimColor: true });
  const memories = memoriesOf(retro.review.form, heldFor(drawing.choice, retro));
  const at = listAt(drawing.choice, retro, memories.length);
  const n = memories.length;
  const width = Math.min(READ_WIDTH, inner);
  const titleWidth = Math.max(16, Math.min(56, width - 18));
  const ready = decidedCount(memories) === n;
  const left = n - decidedCount(memories);

  const row = (memory: Memory, i: number) => {
    const lit = i === at;
    const reading = frame.reading === `${retro.id}:${memory.id}`;
    const k = `${RETRO_MEMORY_KEY}${retro.id}:${i}`;
    return ui.Box({
      key: `${k}:box`,
      flexDirection: "column",
      children: [
        ui.Button({
          key: k,
          plain: true,
          label: `${i + 1}. ${memory.title}`,
          onPress: () => actions.read(retro.id, memory.id),
          children: [
            ui.Text({ key: `${k}:cursor`, color: lit ? "suggestion" : undefined, children: lit ? "❯ " : "  " }),
            ui.Text({ key: `${k}:number`, dimColor: !lit, children: `${i + 1}  ` }),
            ui.Text({ key: `${k}:title`, bold: lit, children: clip(memory.title, titleWidth).padEnd(titleWidth) }),
            ui.Text({ key: `${k}:gap`, children: "  " }),
            memory.answer && (memory.answer.decision !== "rewrite" || memory.answer.text) ? drawPill(ui, `${k}:pill`, memory.answer.decision) : ui.Text({ key: `${k}:none`, dimColor: true, children: "  ·  " }),
            ...(reading ? [ui.Text({ key: `${k}:reading`, color: "suggestion", children: "  ▸ reading" })] : []),
          ],
        }),
        ...(lit && !reading ? [ui.Text({ key: `${k}:peek`, dimColor: true, wrap: "truncate", children: `     ${peekOf(memory, titleWidth)}   ⏎ read` })] : []),
      ],
    });
  };

  const submitAt = at === n;
  const dismissAt = at === n + 1;
  return ui.Box({
    key: `${KEY}:list`,
    flexDirection: "column",
    children: [
      drawMeter(ui, memories),
      t("list:gap", " "),
      ...memories.map(row),
      t("list:gap2", " "),
      ui.Button({
        key: `${KEY}:submit`,
        plain: true,
        label: "Submit answers",
        onPress: () => (ready ? actions.submit(retro.id) : undefined),
        children: [
          ui.Text({ key: `${KEY}:submit:cursor`, color: submitAt ? "suggestion" : undefined, children: submitAt ? "❯ " : "  " }),
          ready
            ? ui.Text({ key: `${KEY}:submit:ready`, bold: true, color: "success", children: `Submit ${n} ${n === 1 ? "answer" : "answers"}` })
            : ui.Text({ key: `${KEY}:submit:waiting`, dimColor: true, children: `Submit  ·  ${left} left to decide` }),
        ],
      }),
      ui.Button({
        key: `${KEY}:dismiss`,
        plain: true,
        label: "Dismiss review",
        onPress: () => actions.dismiss(retro.id),
        children: [
          ui.Text({ key: `${KEY}:dismiss:cursor`, color: dismissAt ? "suggestion" : undefined, children: dismissAt ? "❯ " : "  " }),
          ui.Text({ key: `${KEY}:dismiss:words`, dimColor: !dismissAt, children: "Dismiss review" }),
          ui.Text({ key: `${KEY}:dismiss:note`, dimColor: true, children: "  ·  writes nothing" }),
        ],
      }),
    ],
  });
}

function drawDone(ui: RetroBandElements, inner: number, retro: HomeDispatchRetroBandRetro): unknown {
  const t = (key: string, children: unknown, props: Record<string, unknown> = {}) => ui.Text({ key: `${KEY}:${key}`, ...props, children });
  const done = retro.done;
  const width = Math.min(READ_WIDTH, inner);
  const titleWidth = Math.max(16, Math.min(48, width - 40));
  if (!done) return t("done:unknown", "This retro has finished.", { dimColor: true });
  const landed = done.landed;
  const where = (() => {
    if (!landed) return null;
    const pr = landed.pullRequest;
    const branch = landed.branch ? plain(landed.branch) : null;
    const lead = landed.followUp ? "Follow-up PR" : "Committed on the work PR";
    return { lead, branch, pr };
  })();
  return ui.Box({
    key: `${KEY}:done`,
    flexDirection: "column",
    children: [
      ...done.memories.map((memory, i) => {
        const kept = memory.decision !== "skip";
        const k = `done:${memory.id}`;
        return t(k, [
          t(`${k}:number`, `  ${i + 1}  `, { dimColor: true }),
          t(`${k}:title`, clip(plain(memory.title), titleWidth).padEnd(titleWidth)),
          t(`${k}:gap`, "  "),
          // A kept memory with no file was never confirmed as written: it does not read as committed.
          kept && !memory.file
            ? ui.Text({ key: `${KEY}:${k}:pill`, backgroundColor: "inactive", color: "inverseText", bold: true, children: " Not confirmed " })
            : drawPill(ui, `${KEY}:${k}:pill`, memory.decision, true),
          ...(kept && memory.file ? [t(`${k}:file`, `  ${plain(memory.file)}`, { color: "permission" })] : []),
        ], { wrap: "truncate" });
      }),
      ...(done.memories.length === 0 ? [t("done:none", "  The retro proposed no memories.", { dimColor: true })] : []),
      t("done:gap", " "),
      where
        ? t("done:landed", [
          t("done:landed:glyph", `${GLYPH.done}  `, { color: "success" }),
          t("done:landed:lead", where.lead, { bold: true }),
          ...(where.branch ? [t("done:landed:branch", ` · ${where.branch}`, { dimColor: true })] : []),
          ...(where.pr ? [t("done:landed:gap", "  "), ui.Link ? ui.Link({ key: `${KEY}:done:landed:pr`, href: plain(where.pr.url), children: `#${where.pr.number}` }) : t("done:landed:pr", plain(where.pr.url))] : []),
        ], { wrap: "truncate" })
        : t("done:nothing", [
          t("done:nothing:glyph", `${GLYPH.none}  ${done.memories.some((memory) => memory.decision !== "skip") ? "Not confirmed as written" : "No memory changes"}  ·  `, { dimColor: true }),
          t("done:nothing:why", plain(done.nothing ?? "none were approved")),
        ], { wrap: "truncate" }),
    ],
  });
}

function drawAnyTask(ui: RetroBandElements, inner: number, drawing: RetroBandDrawing, actions: RetroBandActions): unknown {
  const t = (key: string, children: unknown, props: Record<string, unknown> = {}) => ui.Text({ key: `${KEY}:${key}`, ...props, children });
  const { band, choice } = drawing;
  const shown = anyTasks(band, choice.filter);
  const at = Math.min(choice.anyAt, Math.max(0, shown.length - 1));
  const width = Math.min(READ_WIDTH, inner);
  const nameWidth = Math.max(16, Math.min(40, width - 30));
  const row = (task: HomeDispatchRetroBandTask, i: number) => {
    const lit = i === at;
    const k = `${KEY}:any:${task.taskId}`;
    const why = anyBlocked(task, drawing.notes);
    const blocked = why !== null;
    return ui.Button({
      key: k,
      plain: true,
      label: `Start a retro for ${plain(task.title)}`,
      onPress: () => (blocked ? undefined : actions.startAny(task.taskId)),
      children: [
        ui.Text({ key: `${k}:cursor`, color: lit ? "suggestion" : undefined, children: lit ? "❯ " : "  " }),
        ui.Text({ key: `${k}:title`, bold: lit, dimColor: blocked, children: clip(plain(task.title), nameWidth).padEnd(nameWidth) }),
        ui.Text({ key: `${k}:about`, dimColor: true, children: `  ${plain(task.worker)}${task.repoName ? ` · ${plain(task.repoName)}` : ""}` }),
        // The reason it cannot be picked is said on its row, in words, not only by its dim colour.
        ...(blocked ? [ui.Text({ key: `${k}:why`, dimColor: true, children: `   cannot be picked: ${plain(why)}` })] : lit ? [ui.Text({ key: `${k}:start`, dimColor: true, children: "   ⏎ start" })] : []),
      ],
    });
  };
  const notes = Object.entries(drawing.notes).filter(([id]) => band.others.some((task) => task.taskId === id));
  return ui.Box({
    key: `${KEY}:any`,
    flexDirection: "column",
    children: [
      t("any:title", "Run a retro for any finished task", { bold: true }),
      t("any:about", "For a task nobody offered. Offered ones are already tabs above.", { dimColor: true }),
      t("any:gap", " "),
      ui.Input({ key: `${KEY}:filter`, label: "Filter  ", placeholder: "type part of a title", value: choice.filter, submitLabel: "filter", onInput: (text: string) => actions.filter(text), onSubmit: (text: string) => actions.filter(text) }),
      t("any:gap2", " "),
      ...(shown.length === 0 ? [t("any:none", band.others.length === 0 ? "  No other finished task is recent enough." : "  No finished task matches.", { dimColor: true })] : []),
      ...shown.map(row),
      ...notes.flatMap(([id, note]) => (note.sticky ? drawPasted(ui, id, note, actions) : [drawNote(ui, id, note, actions)])),
    ],
  });
}

/**
 * The element the focus ring belongs on for the choice made: the list cursor's row, the Start button,
 * or the `+ Any task` row. A key moves the cursor, and Enter on a focused Button presses that Button, so
 * the ring follows the cursor or Enter would press the row it left.
 */
export function focusKeyFor(choice: RetroBandChoice, band: HomeDispatchRetroBand, notes: Readonly<Record<string, StartNote>> = {}): string | null {
  const id = selectedId(choice, band);
  const retro = [...band.retros, ...band.history].find((candidate) => candidate.id === id);
  if (!retro) {
    const tasks = anyTasks(band, choice.filter);
    const task = tasks[Math.min(choice.anyAt, Math.max(0, tasks.length - 1))];
    if (task && notes[task.taskId]?.sticky === true) return `${KEY}:submitted:${task.taskId}`;
    return task ? `${KEY}:any:${task.taskId}` : `${KEY}:filter`;
  }
  if (retro.stage === "offered") return notes[retro.id]?.sticky === true ? `${KEY}:submitted:${retro.id}` : `${KEY}:start:${retro.id}`;
  if (retro.stage !== "review" || !retro.review) return `${KEY}:tab:${retro.id}`;
  const memories = memoriesOf(retro.review.form, heldFor(choice, retro));
  const at = listAt(choice, retro, memories.length);
  if (at < memories.length) return `${RETRO_MEMORY_KEY}${retro.id}:${at}`;
  return at === memories.length ? `${KEY}:submit` : `${KEY}:dismiss`;
}
