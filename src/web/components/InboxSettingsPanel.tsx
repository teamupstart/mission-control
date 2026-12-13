import { INBOX_CATEGORIES } from "@shared/inbox/categories.ts";
import { INBOX_CATEGORY_COPY } from "@shared/settings-controls.ts";
import { useInboxCategories } from "../lib/inbox-categories.ts";
import { useContext } from "react";
import { resolveFeatureFlag } from "@shared/feature-flags.ts";
import { FeatureFlagsContext } from "../useFeatureFlag.ts";
import { Tooltip } from "./Tooltip.tsx";

/**
 * Settings → Inbox, under the `inbox-title-bar` preview: which kinds of row reach the inbox.
 *
 * One checkbox per category, every one on by default. A category that is off removes its rows
 * from the list, the tabs and the counts, and resolves nothing: the session, question or report
 * behind a row is untouched, so turning the category on again shows the same rows. The Reports
 * category replaces the alert bar's "Agent reports are listed in the inbox" switch, and its first
 * value was copied from that switch.
 *
 * No props and no effects: `useUiConfig()` is synchronous with shipped defaults, so the anchors
 * and the controls render on the first paint.
 */
export function InboxSettingsPanel(): React.JSX.Element {
  const [categories, setCategory] = useInboxCategories();
  // A category that belongs to a preview is drawn only while that preview is on.
  const flags = useContext(FeatureFlagsContext);
  return (
    <section className="settings-section" aria-label="Inbox">
      <p className="settings-hint settings-blurb">
        Which kinds of row reach the inbox. A category that is off leaves the list and the counts,
        and nothing is answered, resolved or marked read. Stored for this machine.
      </p>
      <div className="settings-section-head">
        <div>
          <h4>Inbox categories</h4>
        </div>
      </div>
      {INBOX_CATEGORIES.filter((category) => {
        const flag = INBOX_CATEGORY_COPY[category].featureFlag;
        return !flag || resolveFeatureFlag(flag, flags);
      }).map((category) => {
        const copy = INBOX_CATEGORY_COPY[category];
        const on = categories[category];
        const descId = `inbox-category-${category}-desc`;
        return (
          <label
            key={category}
            className={`settings-toggle${on ? " is-on" : ""}`}
            data-anchor={`inbox/${category}`}
          >
            <Tooltip label={on ? `Leave ${copy.label.toLowerCase()} out of the inbox` : `List ${copy.label.toLowerCase()} in the inbox`}>
              <input
                type="checkbox"
                checked={on}
                aria-label={copy.label}
                aria-describedby={descId}
                onChange={(event) => setCategory(category, event.target.checked)}
              />
            </Tooltip>
            <span className="settings-toggle-text">
              <span className="settings-toggle-label">{copy.label}</span>
              <span className="settings-toggle-desc" id={descId}>{copy.description}</span>
            </span>
          </label>
        );
      })}
    </section>
  );
}
