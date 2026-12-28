import { Ellipsis } from "lucide-react";
import { Icon } from "../Icon.tsx";
import { SessionToolbarMenu } from "../SessionToolbarMenu.tsx";
import { Tooltip } from "../Tooltip.tsx";

export interface MenuAction {
  label: string;
  /** What it does and how far it reaches, under the label. */
  note?: string;
  tooltip: string;
  danger?: boolean;
  disabled?: boolean;
  /** `source` is the menu's own button, which is where focus returns after a dialog closes. */
  run: (source: HTMLButtonElement) => void;
}

/** The less common actions of a repository or a worktree, each with its consequence spelled out. */
export function ActionMenu({ label, title, actions }: { label: string; title: string; actions: readonly MenuAction[] }): React.JSX.Element {
  return (
    <SessionToolbarMenu bare label={label} title={title} className="btn btn-ghost btn-sm wtv-menu-btn" icon={<Icon icon={Ellipsis} />}>
      {(close) => actions.map((action) => (
        <Tooltip key={action.label} label={action.tooltip}>
          <button type="button" role="menuitem" className={`session-toolbar-option wtv-menu-item${action.danger ? " is-danger" : ""}`}
            aria-label={action.label} disabled={action.disabled}
            onClick={() => {
              // Closing puts focus back on the menu's button, so that is the element to return to.
              close();
              action.run(document.activeElement as HTMLButtonElement);
            }}>
            <span>{action.label}{action.note && <small>{action.note}</small>}</span>
          </button>
        </Tooltip>
      ))}
    </SessionToolbarMenu>
  );
}
