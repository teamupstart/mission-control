import { useEffect, useRef, useState, type ReactNode } from "react";
import { ArrowLeft, ArrowRight, type LucideIcon } from "lucide-react";
import { Icon } from "./Icon.tsx";
import { Tooltip } from "./Tooltip.tsx";

/** One current value, shown on a hub card. */
export interface SummaryPill {
  text: string;
  swatch?: string;
}

export interface SettingsHubSection<Id extends string = string> {
  readonly id: Id;
  readonly label: string;
  readonly icon: LucideIcon;
  readonly description: string;
}

/**
 * One settings category as an overview of cards, each opening its own page. Settings > Display
 * and Settings > Inbox are drawn with it.
 *
 * The overview shows every section's current values as pills. Opening a card replaces the overview
 * with that section, an `All <name>` button back and a tab per sibling section. Only the open
 * section's controls are mounted.
 *
 * Deep links (`⌘K` search, voice navigation, Copilot links) arrive as `jumpAnchor` and
 * `jumpRequestId`. The owning section opens during render, so `SettingsPage`'s flash observer finds
 * the target `[data-anchor]` at once. An anchor no section owns leaves the view as it is, and an
 * open section that stops being offered (its flag went off) falls back to the overview.
 */
export function SettingsHub<Id extends string>({
  name,
  idPrefix,
  intro,
  sections,
  summaries,
  sectionForAnchor,
  jumpAnchor = null,
  jumpRequestId = null,
  renderNotice,
  renderSection,
}: {
  /** The category's label, as in "All Display" and "Display sections". */
  name: string;
  /** Prefix of every DOM id the hub writes, unique per category. */
  idPrefix: string;
  intro: ReactNode;
  sections: readonly SettingsHubSection<Id>[];
  summaries: Readonly<Record<Id, readonly SummaryPill[]>>;
  sectionForAnchor: (anchor: string) => Id | null;
  jumpAnchor?: string | null;
  jumpRequestId?: number | null;
  /** Drawn above the cards or the open section. Null is the overview. */
  renderNotice?: (active: Id | null) => ReactNode;
  renderSection: (id: Id) => ReactNode;
}): React.JSX.Element {
  const [chosenSection, setChosenSection] = useState<Id | null>(() =>
    jumpAnchor ? sectionForAnchor(jumpAnchor) : null,
  );
  const [seenJumpId, setSeenJumpId] = useState<number | null>(() =>
    jumpAnchor ? jumpRequestId : null,
  );
  if (jumpAnchor && jumpRequestId !== seenJumpId) {
    const target = sectionForAnchor(jumpAnchor);
    setSeenJumpId(jumpRequestId);
    if (target) setChosenSection(target);
  }
  const activeSection = sections.some((section) => section.id === chosenSection) ? chosenSection : null;

  const cardRefs = useRef(new Map<Id, HTMLButtonElement>());
  const tabRefs = useRef(new Map<Id, HTMLButtonElement>());
  const focusReturnTo = useRef<Id | null>(null);
  const focusActiveTab = useRef(false);

  useEffect(() => {
    if (activeSection === null && focusReturnTo.current) {
      const target = focusReturnTo.current;
      focusReturnTo.current = null;
      cardRefs.current.get(target)?.focus();
      return;
    }
    if (activeSection !== null && focusActiveTab.current) {
      focusActiveTab.current = false;
      tabRefs.current.get(activeSection)?.focus();
    }
  }, [activeSection]);

  function openSection(id: Id, moveFocus = false): void {
    focusActiveTab.current = moveFocus;
    setChosenSection(id);
  }

  function returnToHub(): void {
    focusReturnTo.current = activeSection;
    setChosenSection(null);
  }

  function onSiblingKeyDown(e: React.KeyboardEvent<HTMLButtonElement>): void {
    if (!activeSection) return;
    const count = sections.length;
    const index = sections.findIndex((section) => section.id === activeSection);
    let next: number;
    switch (e.key) {
      case "ArrowLeft":
      case "ArrowUp":
        next = index <= 0 ? count - 1 : index - 1;
        break;
      case "ArrowRight":
      case "ArrowDown":
        next = index >= count - 1 ? 0 : index + 1;
        break;
      case "Home":
        next = 0;
        break;
      case "End":
        next = count - 1;
        break;
      default:
        return;
    }
    e.preventDefault();
    e.stopPropagation();
    openSection(sections[next]!.id, true);
  }

  if (activeSection === null) {
    return (
      <div className="display-hub" role="region" aria-label={`${name} sections`}>
        <p className="settings-hint display-hub-intro">{intro}</p>
        {renderNotice?.(null)}
        <div className="display-hub-grid">
          {sections.map((section) => {
            const descId = `${idPrefix}-hub-desc-${section.id}`;
            const sectionPills = summaries[section.id];
            const describedBy = [
              descId,
              ...sectionPills.map((_, index) => `${idPrefix}-hub-pill-${section.id}-${index}`),
            ].join(" ");
            return (
              <Tooltip key={section.id} label={`Open ${section.label} settings`}>
                <button
                  type="button"
                  className="display-hub-card"
                  aria-label={section.label}
                  aria-describedby={describedBy}
                  ref={(el) => {
                    if (el) cardRefs.current.set(section.id, el);
                    else cardRefs.current.delete(section.id);
                  }}
                  onClick={() => openSection(section.id, true)}
                >
                  <div className="display-hub-card-top">
                    <div className="display-hub-card-copy">
                      <h3>{section.label}</h3>
                      <p id={descId}>{section.description}</p>
                    </div>
                    <span className="display-hub-card-icon" aria-hidden="true">
                      <Icon icon={section.icon} size="md" />
                    </span>
                  </div>
                  <div className="display-hub-card-foot">
                    <div className="display-hub-pills">
                      {sectionPills.map((pill, index) => (
                        <span
                          key={pill.text}
                          id={`${idPrefix}-hub-pill-${section.id}-${index}`}
                          className="display-hub-pill"
                        >
                          {pill.swatch && (
                            <span
                              className="display-hub-swatch"
                              style={{ backgroundColor: pill.swatch }}
                              aria-hidden="true"
                            />
                          )}
                          {pill.text}
                        </span>
                      ))}
                    </div>
                    <span className="display-hub-open" aria-hidden="true">
                      Open <Icon icon={ArrowRight} size="sm" />
                    </span>
                  </div>
                </button>
              </Tooltip>
            );
          })}
        </div>
      </div>
    );
  }

  return (
    <div className="display-drill">
      <div className="display-drill-bar">
        <Tooltip label={`Back to ${name} overview`}>
          <button
            type="button"
            className="display-back-btn"
            onClick={returnToHub}
          >
            <Icon icon={ArrowLeft} size="sm" /> All {name}
          </button>
        </Tooltip>
        <div
          className="display-sibling-nav"
          role="tablist"
          aria-label={`${name} sections`}
        >
          {sections.map((section) => {
            const active = section.id === activeSection;
            return (
              <Tooltip key={section.id} label={section.description}>
                <button
                  id={`${idPrefix}-tab-${section.id}`}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  aria-controls={`${idPrefix}-panel-${section.id}`}
                  tabIndex={active ? 0 : -1}
                  className={`display-sibling-tab${active ? " is-active" : ""}`}
                  ref={(el) => {
                    if (el) tabRefs.current.set(section.id, el);
                    else tabRefs.current.delete(section.id);
                  }}
                  onClick={() => openSection(section.id)}
                  onKeyDown={onSiblingKeyDown}
                >
                  {section.label}
                </button>
              </Tooltip>
            );
          })}
        </div>
      </div>
      {renderNotice?.(activeSection)}
      {sections.map((section) => {
        const active = section.id === activeSection;
        return (
          <div
            key={section.id}
            className="display-subpanel"
            role="tabpanel"
            id={`${idPrefix}-panel-${section.id}`}
            aria-labelledby={`${idPrefix}-tab-${section.id}`}
            hidden={!active}
          >
            {active ? renderSection(section.id) : null}
          </div>
        );
      })}
    </div>
  );
}
