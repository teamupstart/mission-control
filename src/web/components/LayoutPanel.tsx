import { useId, useState } from "react";
import {
  NO_UI_PLUGIN_SCREENS, type SetUiPluginScreens, type UiPluginScreenChoice, type UiPluginScreens, type UiPluginView,
} from "@shared/ui-plugins.ts";
import { api } from "../lib/api.ts";
import { LAYOUTS, type LayoutMode } from "../lib/layout.ts";
import { updateUiConfig, useUiConfig } from "../lib/uiConfig.ts";
import { NO_UI_PLUGINS } from "../lib/ui-plugins.ts";
import { pluginPages, type PluginPage } from "../ui-plugins/pages.ts";
import { Tooltip } from "./Tooltip.tsx";

/**
 * The layout's shape, drawn rather than described: a rail plus pane, or columns of
 * descending height. Faster to tell apart than the words are, and it
 * survives the descriptions being skipped, which they will be.
 */
function LayoutGlyph({ mode }: { mode: LayoutMode }): React.JSX.Element {
  const rects: [number, number, number, number][] = mode === "console"
      ? [
          [0, 0, 5, 4],
          [0, 4.7, 5, 4],
          [0, 9.4, 5, 3.6],
          [6.2, 0, 9.3, 13],
        ]
      : [
          [0, 0, 3.3, 13],
          [4.1, 0, 3.3, 9],
          [8.2, 0, 3.3, 6],
          [12.3, 0, 3.3, 4],
        ];
  return (
    <svg className="layout-glyph" viewBox="0 0 15.6 13" width="16" height="13" aria-hidden focusable="false">
      {rects.map(([x, y, w, h], i) => (
        <rect key={i} x={x} y={y} width={w} height={h} rx="1.5" fill="currentColor" />
      ))}
    </svg>
  );
}

const choiceOf = ({ pluginId, screen }: PluginPage): UiPluginScreenChoice => ({ pluginId, screen: screen.id });
const screenKey = ({ pluginId, screen }: PluginPage): string => `${pluginId}/${screen.id}`;
const isChoice = ({ pluginId, screen }: PluginPage, choice: UiPluginScreenChoice | null): boolean =>
  choice?.pluginId === pluginId && choice.screen === screen.id;
const pluginDescription = ({ pluginName }: PluginPage, what: string): string =>
  `A ${what} from the plugin ${pluginName}. If it stops working, the built-in one takes its place.`;

/** One answer of a picker: a radio button, its name and what it means. */
function LayoutOption({ name, value, label, description, glyph, checked, onChoose }: {
  name: string;
  value: string;
  label: string;
  description: string;
  glyph?: LayoutMode;
  checked: boolean;
  onChoose: () => void;
}): React.JSX.Element {
  const descId = useId();
  return (
    <label className={`layout-option${checked ? " is-on" : ""}`}>
      <Tooltip label={description}>
        <input
          type="radio"
          name={name}
          value={value}
          checked={checked}
          aria-label={label}
          aria-describedby={descId}
          onChange={onChoose}
        />
      </Tooltip>
      <span className="layout-option-text">
        <span className="layout-option-label">
          {glyph && <LayoutGlyph mode={glyph} />}
          {label}
        </span>
        <span className="layout-option-desc" id={descId}>{description}</span>
      </span>
    </label>
  );
}

/**
 * A saved screen its plugin cannot show now. The built-in one is in use and already marked, so
 * choosing it again does nothing: this is the way to let go of the saved one.
 */
function UnavailableChoice({ what, choice, plugins, onClear }: {
  what: string;
  choice: UiPluginScreenChoice;
  plugins: readonly UiPluginView[];
  onClear: () => void;
}): React.JSX.Element {
  const name = plugins.find(({ id }) => id === choice.pluginId)?.name;
  return (
    <p className="settings-hint">
      Your chosen {what} is from {name ? `the plugin ${name}` : "a plugin"}, which cannot show it now. It comes back when
      the plugin can.{" "}
      <Tooltip label={`Let go of the plugin's ${what}, so it does not come back with the plugin`}>
        <button type="button" className="btn btn-sm" onClick={onClear}>Use the built-in {what}</button>
      </Tooltip>
    </p>
  );
}

/**
 * Which shape the dashboard takes: the split-pane Console or the state Board. The same
 * sessions and actions are available either way; only the
 * arrangement changes - so this is a preference about this screen, persisted per machine
 * through the daemon's UI configuration.
 *
 * A radio group, not a segmented control: these are two exclusive answers to one
 * question, and the description is the point. The labels alone don't say what you'd
 * be trading, and this is the rare setting where the wrong pick isn't obviously
 * wrong - it just quietly doesn't suit how you work. Applies live behind the settings
 * page, which is the fastest way to find that out.
 */
export function LayoutPanel({
  layout,
  onLayoutChange,
  uiPlugins = NO_UI_PLUGINS,
  uiPluginScreens = NO_UI_PLUGIN_SCREENS,
}: {
  layout: LayoutMode;
  onLayoutChange: (mode: LayoutMode) => void;
  /** Empty while the `plugins` flag is off, and then nothing here mentions them. */
  uiPlugins?: readonly UiPluginView[];
  uiPluginScreens?: UiPluginScreens;
}): React.JSX.Element {
  const { groupBoardByRepo: groupByRepo, boardSidebarAllSessions } = useUiConfig();
  const [error, setError] = useState<string | null>(null);
  const boards = pluginPages(uiPlugins, "board");
  const windows = pluginPages(uiPlugins, "session-view");
  // A chosen screen whose plugin cannot run now is not offered, and the built-in one is in use.
  const boardInUse = boards.find((page) => isChoice(page, uiPluginScreens.board));
  const windowInUse = windows.find((page) => isChoice(page, uiPluginScreens.sessionView));
  const boardMissing = boardInUse ? null : uiPluginScreens.board;
  const windowMissing = windowInUse ? null : uiPluginScreens.sessionView;
  const save = async (change: SetUiPluginScreens): Promise<boolean> => {
    setError(null);
    const reply = await api.setUiPluginScreens(change);
    if (!reply.ok) setError(reply.error ?? "Your choice could not be saved.");
    return reply.ok;
  };
  // Here and not where the layout is stored, so a tour or an agent setting the layout leaves the
  // chosen plugin board for when it is Board again.
  const chooseLayout = (mode: LayoutMode): void => {
    if (uiPluginScreens.board) void save({ board: null });
    onLayoutChange(mode);
  };
  const chooseBoard = async (page: PluginPage): Promise<void> => {
    if (await save({ board: choiceOf(page) })) onLayoutChange("board");
  };
  return (
    <section className="settings-section">
      <div className="settings-section-head">
        <h3>Layout</h3>
      </div>
      <div
        className="layout-picker"
        role="radiogroup"
        aria-label="Dashboard layout"
        data-anchor="display/layout"
      >
        {LAYOUTS.map((l) => (
          <LayoutOption key={l.id} name="layout" value={l.id} label={l.label} description={l.description} glyph={l.id}
            checked={layout === l.id && !(l.id === "board" && boardInUse)} onChoose={() => chooseLayout(l.id)} />
        ))}
        {boards.map((page) => (
          <LayoutOption key={screenKey(page)} name="layout" value={screenKey(page)} label={page.screen.title}
            description={pluginDescription(page, "board")} glyph="board"
            checked={layout === "board" && page === boardInUse} onChoose={() => void chooseBoard(page)} />
        ))}
      </div>
      {boardMissing && <UnavailableChoice what="board" choice={boardMissing} plugins={uiPlugins}
        onClear={() => void save({ board: null })} />}
      <p className="settings-hint">
        Every layout reaches the same sessions and actions, so only their arrangement changes.
        Console opens the selected session's detail as you move. Board keeps selection and detail
        apart: the arrow keys move a cursor over tiles and <kbd>Enter</kbd> opens the selected one.
      </p>

      {(windows.length > 0 || windowMissing) && (
        <>
          <h4 className="settings-subhead">Conversation window</h4>
          <div className="layout-picker" role="radiogroup" aria-label="Conversation window">
            <LayoutOption name="conversation-window" value="built-in" label="Built-in"
              description="Mission Control's own, with the conversation, work queue, workflows, diff and files of the open session."
              checked={windowInUse === undefined} onChoose={() => void save({ sessionView: null })} />
            {windows.map((page) => (
              <LayoutOption key={screenKey(page)} name="conversation-window" value={screenKey(page)} label={page.screen.title}
                description={pluginDescription(page, "conversation window")}
                checked={page === windowInUse} onChoose={() => void save({ sessionView: choiceOf(page) })} />
            ))}
          </div>
          {windowMissing && <UnavailableChoice what="conversation window" choice={windowMissing} plugins={uiPlugins}
            onClear={() => void save({ sessionView: null })} />}
          <p className="settings-hint">
            This is the window a session opens in, from Console and from every board. Diff, files and the message
            box are in the built-in one, which opens when you use a shortcut or a link to one of them.
          </p>
        </>
      )}
      {error && <p className="settings-error" role="alert">{error}</p>}

      {/* In THIS panel and not in Session display, and the line is worth stating: that panel's
          subject is which facts a card draws, and its preview is a single tile. This is how a
          column is ARRANGED, which is not a property of any card and which a one-tile preview
          could not show. Layout already owns arrangement, so it owns this.

          Reads and writes the shared store directly rather than taking props, exactly as
          `BoardCardPanel` does: `useUiConfig()` is synchronous with shipped defaults, so the
          control is present and correct on the first paint and the static render harness in
          `test/settings-search.test.ts` can hand this nothing. */}
      <h4 className="settings-subhead" data-anchor="display/board-grouping">
        Grouping
      </h4>
      <label className={`settings-toggle${groupByRepo ? " is-on" : ""}`}>
        <Tooltip
          label={
            groupByRepo
              ? "Stop grouping the fleet by repository"
              : "Group the fleet by repository again"
          }
        >
          {/* Named explicitly for the reason the Board card checkboxes are: a checkbox inside a
              `<label>` takes the label's WHOLE text as its accessible name, and the description
              below is a paragraph. Without this the control announces the paragraph and
              `getByRole("checkbox", { name })` cannot address it. */}
          <input
            type="checkbox"
            aria-label="Group by repository"
            checked={groupByRepo}
            onChange={(e) => void updateUiConfig({ groupBoardByRepo: e.target.checked })}
          />
        </Tooltip>
        <span className="settings-toggle-text">
          <span className="settings-toggle-label">Group by repository</span>
          <span className="settings-toggle-desc">
            Collect the cards in each Board column - and the rows in the Console rail - by the
            repository their session belongs to, under a coloured heading naming it. A linked
            worktree groups with the repository it was cut from, so two checkouts of one project
            read as one project. Sessions outside a repository stay loose at the foot of the
            column. Unchecking this returns every column to one flat, tone-ordered list; a
            workflow run's own frame is unaffected either way.
          </span>
        </span>
      </label>
      <p className="settings-hint">
        A repository's sessions still sit in the column their own state puts them in, so a
        repository with work in two states is grouped in both and each heading says which part
        you are looking at. Headings fold away for as long as you are looking at the board; that
        is a gesture rather than a setting, so it is not remembered.
      </p>

      {layout === "board" && (
        <>
          <h4 className="settings-subhead">Board view settings</h4>
          <label className={`settings-toggle${boardSidebarAllSessions ? " is-on" : ""}`}>
            <Tooltip label={boardSidebarAllSessions
              ? "Show only the selected session's state group"
              : "Show sessions from every state in the Board sidebar"}>
              <input
                type="checkbox"
                aria-label="Show all sessions in sidebar"
                checked={boardSidebarAllSessions}
                onChange={(e) => void updateUiConfig({ boardSidebarAllSessions: e.target.checked })}
              />
            </Tooltip>
            <span className="settings-toggle-text">
              <span className="settings-toggle-label">Show all sessions in sidebar</span>
              <span className="settings-toggle-desc">
                When a session is open, show sessions from every state grouped in the sidebar.
                Backlog tasks stay on the board. Turn this off to show only the selected
                session's state group.
              </span>
            </span>
          </label>
        </>
      )}
    </section>
  );
}
