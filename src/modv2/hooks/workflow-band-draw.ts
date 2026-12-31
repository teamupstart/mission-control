import { plain, wrap } from "../../mod/pane/text.ts";
import { cellWidth, fitCells } from "../../mod/pane/workflow-block.ts";
import { GLYPH, HISTORY_DIVIDER, LEGEND, ROLE, SESSION_GONE_GLYPH, TAB_NAME_COLUMNS, clip, memberLabel, runMark, tabWindow, type Band, type BandTab, type Role } from "./workflow-band-model.ts";

/**
 * The workflow band as elements (`/mission-control-workflows`), in the question picker's frame: an
 * accent rule, the tabs for live sessions, open runs and dim history, the run's title and round, its stages as a numbered list with the
 * chosen one opened under its row, and a hint line with the glyphs' legend. Pure: the elements and the
 * callback come in, so the markup is tested with a recorder. Every colour is a theme key, and a glyph
 * or a word carries each meaning too. Claude Code refuses a tree whose text holds an escape, which would
 * blank the banner and launcher with it, so every string the daemon sent goes through `plain` first.
 */

/** Every element the band draws has a key under this, so its focus and keys are told from the banner's and the launcher's. */
export const WORKFLOW_BAND_KEY = "workflow-band";
export const WORKFLOW_BAND_STAGE_KEY = `${WORKFLOW_BAND_KEY}:stage:`;

/**
 * The stage the person chose by moving the ring onto its row, or null. Only the person's own move counts
 * (Tab, a click): the lit stage takes the ring by itself (`autoFocus`) and the arrows already chose their
 * stage, both as a plugin's, and neither is a choice that should pin the band to that stage.
 */
export function stageChosenByFocus(element: string | undefined, origin: { kind: string }): number | null {
  if (origin.kind !== "person" || !element?.startsWith(WORKFLOW_BAND_STAGE_KEY)) return null;
  const at = Number(element.slice(WORKFLOW_BAND_STAGE_KEY.length));
  return Number.isInteger(at) ? at : null;
}

const KEY = WORKFLOW_BAND_KEY;
const STAGE_KEY = WORKFLOW_BAND_STAGE_KEY;
/** The columns the detail lines are indented by, under the stage row's `❯ NN. ` lead. */
const INDENT = "       ";
const DEEPER = "         ";

type Element = (props: Record<string, unknown>) => unknown;
export interface WorkflowBandElements {
  Box: Element;
  Text: Element;
  Button: Element;
  /** Absent on a surface without links: the pull request's address is then printed. */
  Link?: Element;
}

export interface WorkflowBandFrame {
  columns: number;
  maxRows: number;
  /** Whether the ring is on one of the band's rows, so its own keys (`r`, Esc) answer. */
  isFocused: boolean;
  /** The band's one-press combination as a keycap, shown in its title; absent while the preview is off. */
  chord?: string;
}

/** What one drawing shows: the band for the chosen run, every run with a tab, and how the last poll went. */
export interface WorkflowBandDrawing {
  band: Band | null;
  tabs: readonly BandTab[];
  problem: string | null;
  loaded: boolean;
}

export const HINT_FOCUSED = "←/→ tabs · ↑/↓ stages · r rounds · Esc close";
export const HINT_AT_PROMPT = "←/→ tabs · ↑/↓ stages · Tab rounds · /mission-control-workflows to close";

/** Draws one band. Pure: the elements and the callback come in, so the markup is tested with a recorder. */
export function drawWorkflowBand(ui: WorkflowBandElements, frame: WorkflowBandFrame, drawing: WorkflowBandDrawing, onPickStage: (stage: number) => void): unknown {
  const { band, tabs, problem, loaded } = drawing;
  const t = (key: string, children: unknown, props: Record<string, unknown> = {}) => ui.Text({ key: `${KEY}:${key}`, ...props, children });
  const inner = Math.max(10, frame.columns - 2);

  const legend: Array<{ key: string; glyph: string; words: string; color: Role }> = LEGEND.map(({ tone, words }) => ({
    key: tone, glyph: GLYPH[tone], words: inner <= 32 && tone === "waiting" ? "waiting" : words, color: ROLE[tone],
  }));
  if (tabs.some((tab) => tab.group === "gone")) {
    legend.push({ key: "gone", glyph: SESSION_GONE_GLYPH, words: "session gone", color: "inactive" });
  }
  const legendRows: unknown[][] = [[]];
  let legendWidth = 0;
  for (const { key, glyph, words, color } of legend) {
    const label = ` ${fitCells(words, inner - cellWidth(glyph) - 1)}`;
    const width = cellWidth(glyph) + cellWidth(label);
    if (legendWidth > 0 && legendWidth + 2 + width > inner) {
      legendRows.push([]);
      legendWidth = 0;
    }
    const gap = legendWidth > 0 ? "  " : "";
    legendRows.at(-1)!.push(t(`legend:${key}:glyph`, gap + glyph, { color }), t(`legend:${key}:words`, label, { dimColor: true }));
    legendWidth += gap.length + width;
  }
  const keyHint = frame.isFocused ? HINT_FOCUSED : HINT_AT_PROMPT;
  const keys = wrap(keyHint, inner).map((line, index) => t(`hint:keys:${index}`, fitCells(line, inner), { dimColor: true }));
  const marks = legendRows.map((row, index) => t(`hint:legend:${index}`, row));
  const hint = keys.length === 1 && marks.length === 1 && cellWidth(keyHint) + 2 + legendWidth <= inner
    ? [ui.Box({ key: `${KEY}:hint`, justifyContent: "space-between", gap: 2, children: [...keys, ...marks] })]
    : [...keys, ...marks];
  // The question picker's frame: one accent rule on top, the content inset a column, and hints last.
  const framed = (body: unknown[], footerGap = true, footer = hint) => ui.Box({
    key: KEY,
    flexDirection: "column",
    children: [
      t("rule", "─".repeat(Math.max(1, frame.columns)), { color: "suggestion" }),
      ...(frame.chord ? [t("title", ` Workflows ${frame.chord}`, { bold: true })] : []),
      ui.Box({ key: `${KEY}:body`, flexDirection: "column", paddingX: 1,
        children: [...body, ...(footerGap ? [t("gap:hint", " ")] : []), ...footer] }),
    ],
  });

  if (!band) {
    const words = problem ?? (loaded ? "No live bound sessions or workflow runs to show." : "Loading workflow runs…");
    return framed([t("empty", words, problem ? { color: "error" } : { dimColor: true })]);
  }

  const { tab, round, stages, stage } = band;
  const names = tabs.map((item) => plain(item.name));
  const groupLabels: Record<BandTab["group"], string | null> = {
    session: "│ live sessions",
    open: tabs[0]?.group === "session" ? "│ open runs" : null,
    gone: null,
    history: HISTORY_DIVIDER,
  };
  const dividers = tabs.map((item, i) => tabs[i - 1]?.group === item.group ? null : groupLabels[item.group]);
  const { start, end, selectedName, showSelectedDivider, before, after } = tabWindow(names, band.index, inner, dividers);
  const strip = ui.Box({
    key: `${KEY}:tabs`,
    gap: 1,
    children: [
      t("tabs:before", before, { dimColor: true }),
      ...tabs.slice(start, end).flatMap((item, i) => {
        const at = start + i;
        const mark = runMark(item);
        const selected = at === band.index;
        const name = selected ? selectedName : fitCells(names[at]!, TAB_NAME_COLUMNS);
        const finished = item.group === "history";
        // The selected run is a filled chip; the others are padded the same, so the strip does not shift. A
        // finished run is drawn dim, glyph and name, so history never reads as live work.
        const chip = selected
          ? t(`tab:${item.id}`, ` ${mark.glyph} ${name} `, { backgroundColor: "suggestion", color: "inverseText", bold: true })
          : t(`tab:${item.id}`, [
            t(`tab:${item.id}:pad`, " "),
            t(`tab:${item.id}:glyph`, mark.glyph, finished ? { dimColor: true } : { color: mark.role }),
            t(`tab:${item.id}:name`, ` ${name} `, finished ? { dimColor: true } : {}),
          ]);
        const divider = selected && !showSelectedDivider ? null : dividers[at];
        return divider ? [t(`tabs:${item.group}`, divider, { dimColor: true }), chip] : [chip];
      }),
      t("tabs:after", after, { dimColor: true }),
    ],
  });

  const repo = plain(tab.repoRoot?.split("/").filter(Boolean).at(-1) ?? "");
  // V2 says where a run stands in its own words, such as "Reviewing round 2".
  const status = plain(tab.run?.label ?? tab.run?.status.replaceAll("_", " ") ?? "");
  const about = [
    repo,
    tab.session ? plain(tab.session.state) : null,
    status && (tab.session && !tab.run?.label ? `run ${status}` : status),
    tab.group === "gone" ? "session gone" : null,
    tab.group === "history" ? "finished" : null,
    problem ? "stale" : null,
  ].filter(Boolean);
  const title = ui.Box({
    key: `${KEY}:title`,
    justifyContent: "space-between",
    gap: 2,
    children: [
      t("title:run", [
        t("title:workflow", plain(tab.workflowName), { bold: true }),
        t("title:about", ` · ${about.join(" · ")}`, { dimColor: true }),
      ], { wrap: "truncate" }),
      // The round as the dashboard says it, and the round the run is on when this is an earlier one.
      round
        ? t("title:round", [
          t("title:round:number", `Round ${round.number}`, { bold: true }),
          t("title:round:total", ` of ${round.total}${round.number !== round.current ? ` · now on ${round.current}` : ""}`, { dimColor: true }),
        ])
        : null,
    ].filter(Boolean),
  });
  const head = [strip, t("gap:tabs", " "), title, t("gap:title", " ")];

  if (!stages || stage === null) {
    if (!round && problem) return framed([...head, t("none", problem, { color: "error" })]);
    let why = "No workflow run yet.";
    if (round) why = `Round ${round.number} runs no stages${round.inspectorOnly ? " (GitHub Inspector only)" : ""}. Tab or r for another round.`;
    else if (tab.run) why = band.detailLoaded ? "This run has no rounds yet." : "Loading this run…";
    return framed([...head, t("none", why, { dimColor: true })]);
  }

  const pr = band.pullRequest;
  const stageNames = stages.map((s) => plain(s.name));
  const nameWidth = Math.min(28, Math.max(...stageNames.map((name) => name.length)));
  const stageRow = (i: number) => {
    const column = stages[i]!;
    const lit = i === stage;
    const withPr = i === band.pullRequestStage && pr ? pr : null;
    const k = `${STAGE_KEY}${i}`;
    const statusLabel = column.statusLabel ? plain(column.statusLabel) : null;
    const prWidth = withPr ? String(withPr.number).length + 3 : 0;
    const rowNameWidth = Math.min(nameWidth, Math.max(1, inner - 9 - prWidth));
    const memberWidth = Math.max(0, inner - rowNameWidth - 11 - prWidth);
    const separateStatus = statusLabel !== null && statusLabel.length > memberWidth;
    const inlineStatus = separateStatus ? null : statusLabel;
    const summary = column.members.map(memberLabel).join(" · ");
    const summaryWidth = memberWidth - (inlineStatus ? inlineStatus.length + 3 : 0);
    const row = ui.Button({
      key: k,
      plain: true,
      label: `${i + 1}. ${stageNames[i]}${statusLabel ? `: ${statusLabel}` : ""}`,
      ...(lit ? { autoFocus: true } : {}),
      onPress: () => onPickStage(i),
      children: [
        ui.Text({ key: `${k}:lead`, color: lit ? "suggestion" : undefined, children: `${lit ? "❯" : " "} ${String(i + 1).padStart(2)}. ` }),
        ui.Text({ key: `${k}:name`, bold: lit, children: clip(stageNames[i]!, rowNameWidth).padEnd(rowNameWidth) }),
        ui.Text({ key: `${k}:glyph`, color: ROLE[column.tone], children: `  ${GLYPH[column.tone]}` }),
        ...(inlineStatus ? [ui.Text({ key: `${k}:status`, dimColor: true, children: `  ${inlineStatus}` })] : []),
        ...(summary && summaryWidth > 0 ? [ui.Text({ key: `${k}:members`, dimColor: true,
          children: `${inlineStatus ? " · " : "  "}${clip(summary, summaryWidth)}` })] : []),
      ],
    });
    const statusIndent = Math.min(6, Math.max(0, inner - (statusLabel?.length ?? 0)));
    const statusRows = separateStatus
      ? wrap(statusLabel, inner - statusIndent).map((line, index) => t(
        `stage-status:${i}:${index}`, `${" ".repeat(statusIndent)}${line}`, { dimColor: true },
      ))
      : [];
    // A Link cannot sit inside a Button, so the pull request's number stands beside its row.
    if (!withPr) return [row, ...statusRows];
    const number = `#${withPr.number}`;
    return [ui.Box({
      key: `${k}:with-pr`,
      gap: 2,
      children: [row, ui.Link ? ui.Link({ key: `${k}:pr`, href: withPr.url, children: number }) : ui.Text({ key: `${k}:pr`, children: number })],
    }), ...statusRows];
  };

  // The chosen stage opens under its row, as a picker option's description does.
  const lines: unknown[] = [];
  const headings = new Set<unknown>();
  const selected = stages[stage];
  const rows = (selected?.rows ?? []).map((row) => ({
    ...row,
    title: plain(row.title),
    meta: plain(row.meta),
    note: row.note === null ? null : plain(row.note),
    tail: row.tail.map(plain),
  }));
  const titleWidth = Math.min(30, Math.max(0, ...rows.map((row) => row.title.length)));
  for (const [index, row] of rows.entries()) {
    const k = `detail:${row.key}`;
    const glyph = GLYPH[row.tone];
    const [status = "", rest = ""] = row.meta.split(/ · (.*)/s, 2);
    const member = selected?.members[index];
    const compact = member && status && INDENT.length + cellWidth(glyph) + titleWidth + 3 + cellWidth(status) > inner;
    const name = compact ? memberLabel(member) : clip(row.title, titleWidth).padEnd(titleWidth);
    const nameRoom = inner - cellWidth(glyph) - 2 - cellWidth(status);
    const heading = t(`${k}:title`, [
      t(`${k}:glyph`, compact ? glyph : INDENT + glyph, { color: ROLE[row.tone] }),
      t(`${k}:text`, ` ${compact ? fitCells(name, Math.max(1, nameRoom)) : name}`),
      t(`${k}:meta`, compact ? ` ${status}` : `  ${row.meta}`, { dimColor: true }),
    ], { wrap: "truncate" });
    headings.add(heading);
    lines.push(heading);
    if (compact) lines.push(t(`${k}:command`, `${DEEPER}${[row.title, rest].filter(Boolean).join(" · ")}`, { dimColor: true, wrap: "truncate" }));
    if (row.note) lines.push(t(`${k}:note`, `${DEEPER}${row.note}`, { dimColor: true, wrap: "truncate" }));
    row.tail.forEach((line, i) => lines.push(t(`${k}:tail:${i}`, [
      t(`${k}:tail:${i}:bar`, `${DEEPER}│`, { color: ROLE[row.tone] }),
      t(`${k}:tail:${i}:line`, ` ${line}`, { dimColor: true }),
    ], { wrap: "truncate" })));
  }
  // The pull request's step, opened, gives the whole address: a click opens it in the browser.
  if (stage === band.pullRequestStage && pr) {
    lines.push(t("pr", [
      t("pr:number", `${DEEPER}PR #${pr.number}  `, { dimColor: true }),
      ui.Link ? ui.Link({ key: `${KEY}:pr:url`, href: pr.url, children: pr.url }) : t("pr:url", pr.url),
    ], { wrap: "truncate" }));
  }

  // Keep the keyboard hints and stage captions. Give the selected members' statuses room
  // before the glyph legend, and fill any space left with details and decorative gaps.
  const stageRows = stages.map((_, i) => stageRow(i));
  const available = frame.maxRows - 3 - (frame.chord ? 1 : 0) - stageRows.reduce((count, row) => count + row.length, 0);
  const footer = available - hint.length < headings.size ? keys : hint;
  const remaining = Math.max(0, available - footer.length);
  const gaps = Math.min(3, Math.max(0, remaining - Math.min(Math.max(2, headings.size), lines.length)));
  const room = remaining - gaps;
  const more = lines.length > room && room > Math.max(1, headings.size);
  let extras = room - headings.size - Number(more);
  const shown = room < headings.size
    ? [...headings].slice(0, room)
    : lines.filter((line) => headings.has(line) || extras-- > 0);
  if (more) shown.push(t("more", `${DEEPER}+${lines.length - shown.length} more`, { dimColor: true }));
  const list = stageRows.flatMap((row, i) => i === stage ? [...row, ...shown] : row);
  return framed([
    strip, ...(gaps > 0 ? [t("gap:tabs", " ")] : []), title, ...(gaps > 1 ? [t("gap:title", " ")] : []), ...list,
  ], gaps > 2, footer);
}
