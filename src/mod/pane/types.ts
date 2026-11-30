import type { ModHost, ModPanePlacement, ModPaneTab } from "../host.ts";
import type { PaneController } from "./controller.ts";
import type { PaneSpan } from "./roles.ts";

export type { PaneRole, PaneSpan } from "./roles.ts";

/**
 * A pane view as plain data, so tests assert it without the engine. `register.ts` turns it into
 * the engine's elements. Owner after P2: P12.
 *
 * `nodes` is the draw order, which is also the focus order: the engine's ring walks buttons and
 * inputs as they are drawn, so answer buttons sit above any text field and take focus first.
 * `lines`, `buttons` and `inputs` are the same content split by kind, for tests that ask one
 * question of one kind.
 */
export interface PaneButton {
  label: string;
  /** The engine key the focus ring finds this button by; unique in a view. Defaults to the group and label. */
  key?: string;
  /** The task a focus on this button belongs to, so a moved ring moves the open row with it. */
  owner?: string;
  /** One digit or lowercase letter; pressed only while the pane holds the keyboard. */
  hotkey?: string;
  /** `tab` and `nav` are chrome; `row` opens an item; `action` (the default) answers or decides. */
  group?: "tab" | "nav" | "row" | "action";
  /** Coloured parts drawn in place of the label, and a right-aligned part, for a row. */
  spans?: PaneSpan[];
  right?: PaneSpan[];
  /** Drawn without chrome, as the engine's `plain` Button: a tab or a quiet control. */
  plain?: true;
  dim?: boolean;
  primary?: true;
  /** The engine's focus ring starts here when the pane takes the keyboard. */
  autoFocus?: true;
  /** The row the view has open. The ring starts here, so a view with the third item open does not send focus back to the first. */
  open?: true;
  press: () => void | Promise<void>;
}

export interface PaneInput {
  key: string;
  placeholder: string;
  value: string;
  submitLabel: string;
  onInput: (value: string) => void;
  onSubmit: (value: string) => void | Promise<void>;
}

/** One line: coloured spans on the left and, optionally, spans right-aligned (a Box row, space-between). */
export interface PaneLine {
  spans: PaneSpan[];
  right?: PaneSpan[];
}

export type PaneNode =
  | { kind: "text"; line: PaneLine }
  | { kind: "button"; button: PaneButton }
  | { kind: "input"; input: PaneInput };

export interface PaneView {
  tab: ModPaneTab;
  placement: ModPanePlacement;
  /** The text lines, in draw order, as plain strings. */
  lines: string[];
  /** Every node flattened to plain text in draw order (buttons as `[label]  right`), so a test reads the whole pane. */
  text: string[];
  buttons: PaneButton[];
  inputs?: PaneInput[];
  nodes?: PaneNode[];
}

/** What a `ui.render` on the pane gives the draw: `e.props.placement` and `e.props.bodyColumns`. */
export interface PaneProps {
  placement: ModPanePlacement;
  bodyColumns: number;
  tab: ModPaneTab;
  /** The session's pane controller. Without one (the P2 skeleton) a tab draws its empty state. */
  ctl?: PaneController;
  /** The clock for ages, so a test draws the same frame twice. Default `Date.now()`. */
  now?: number;
}

export type TabRenderer = (host: PaneRenderHost, props: PaneProps) => PaneView;

/** What a renderer may be handed: any host. The controller in `props.ctl` holds the real one. */
export type PaneRenderHost = Pick<ModHost, "fetch">;

export const PANE_NOT_IMPLEMENTED = "not implemented";

export function stubTab(tab: ModPaneTab): TabRenderer {
  return (_host, props) => ({ tab, placement: props.placement, lines: [PANE_NOT_IMPLEMENTED], text: [PANE_NOT_IMPLEMENTED], buttons: [] });
}
