import { ACHIEVEMENTS_FLAG_ID, FEATURE_FLAGS } from "@shared/feature-flag-registry.ts";
import type { FeatureFlagDefinition } from "@shared/feature-flags.ts";
import type { SettingsCategoryId } from "@shared/settings-registry.ts";
import { hearChime } from "../lib/chime.ts";
import { updateUiConfig, useUiConfig } from "../lib/uiConfig.ts";
import { Tooltip } from "./Tooltip.tsx";

/**
 * The off switch is drawn once achievements are on by default. During the preview the flag in
 * Settings > Feature flags is their on and off switch, and a note here points at it instead, so
 * promoting the flag shows the switch with no change to this panel.
 */
export function achievementsSwitchShown(): boolean {
  return (FEATURE_FLAGS as readonly FeatureFlagDefinition[]).find((flag) => flag.id === ACHIEVEMENTS_FLAG_ID)?.stage === "default-on";
}

/**
 * Settings > Achievements, under the `achievements` preview: whether they are shown (after the
 * preview), whether an unlock plays a chime, and where the page is.
 *
 * Both settings are daemon-backed `UiConfig` keys with shipped defaults, so every control is
 * present on the first paint. Nothing on this panel records a telemetry event.
 */
export function AchievementsSettingsPanel({
  onNavigate,
}: {
  /** Opens another category, flashing one of its controls: here, the Feature flags row. */
  onNavigate: (category: SettingsCategoryId, anchor?: string) => void;
}): React.JSX.Element {
  const { achievementsEnabled, achievementsChime } = useUiConfig();
  return (
    <section className="settings-section achievements-settings" aria-label="Achievements">
      <p className="settings-hint settings-blurb">
        Goals to reach by using Mission Control, and your level from 0 to 4. Achievement data stays
        on this machine and is never sent through telemetry. Agents are never told about
        achievements.
      </p>

      <div className="settings-section-head"><h4>Achievements</h4></div>
      {achievementsSwitchShown() ? (
        <label className={`settings-toggle${achievementsEnabled ? " is-on" : ""}`} data-anchor="achievements/show">
          <Tooltip label={achievementsEnabled ? "Hide achievements; progress is still tracked" : "Show achievements again"}>
            <input
              type="checkbox"
              checked={achievementsEnabled}
              aria-label="Show achievements"
              aria-describedby="achievements-show-desc"
              onChange={(event) => { void updateUiConfig({ achievementsEnabled: event.target.checked }); }}
            />
          </Tooltip>
          <span className="settings-toggle-text">
            <span className="settings-toggle-label">Show achievements</span>
            <span className="settings-toggle-desc" id="achievements-show-desc">
              The achievements page, its links and every celebration. Turned off, they all
              disappear, but progress is still tracked quietly on this machine. Turn them back on
              and anything you earned meanwhile arrives in one summary.
            </span>
          </span>
        </label>
      ) : (
        <div className="achievements-settings-note" data-anchor="achievements/show">
          <b>Achievements is a preview.</b> While it is a preview, the Achievements flag in{" "}
          <Tooltip label="Open the Achievements flag in Settings › Feature flags">
            <button
              type="button"
              className="settings-link"
              onClick={() => onNavigate("feature-flags", `feature-flags/${ACHIEVEMENTS_FLAG_ID}`)}
            >
              Feature flags
            </button>
          </Tooltip>{" "}
          is its on and off switch. An off switch appears here once achievements are on by default.
        </div>
      )}

      <div className="settings-section-head"><h4>Sound</h4></div>
      <div className={`settings-toggle achievements-chime-row${achievementsChime ? " is-on" : ""}`} data-anchor="achievements/chime">
        <label className="achievements-chime-label">
          <Tooltip label={achievementsChime ? "Unlock quietly, with no chime" : "Play a chime when you unlock something"}>
            <input
              type="checkbox"
              checked={achievementsChime}
              aria-label="Play a chime when you unlock something"
              aria-describedby="achievements-chime-desc"
              onChange={(event) => { void updateUiConfig({ achievementsChime: event.target.checked }); }}
            />
          </Tooltip>
          <span className="settings-toggle-text">
            <span className="settings-toggle-label">Play a chime when you unlock something</span>
            <span className="settings-toggle-desc" id="achievements-chime-desc">
              A short two-note chime that sounds different from the voice routing chime. Like
              every celebration, it waits until a spoken reply has finished and push-to-talk is
              released.
            </span>
          </span>
        </label>
        <Tooltip label="Play the unlock chime once">
          <button type="button" className="btn btn-sm" onClick={() => hearChime("achievement")}>
            <span aria-hidden>♪ </span>Hear it
          </button>
        </Tooltip>
      </div>

      <div className="settings-section-head"><h4>Where to find them</h4></div>
      <div className="achievements-settings-note" data-anchor="achievements/where">
        Open the achievements page from the <b>✦ glyph in the title bar</b>, or search the palette
        for <kbd>achievements</kbd>.{" "}
        <Tooltip label="Open your achievements page">
          <a className="settings-link" href="#/achievements">Open your track</a>
        </Tooltip>
      </div>
    </section>
  );
}
