import { useContext, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { achievementsShown } from "@shared/achievements.ts";
import { ACHIEVEMENTS_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { resolveFeatureFlag, type FeatureFlagsConfig } from "@shared/feature-flags.ts";
import { VOICE_FLAG, VOICE_FORM_FILL_FLAG } from "@shared/voice.ts";
import { currentDestination, destinationLabel, type SettingResult } from "@shared/voice-form-navigation.ts";
import { achievementsForm, resolveFormTarget, settingsForm, type DeliberateSelection } from "@shared/voice-form-targets.ts";
import { settingsControls } from "../lib/settings-search.ts";
import { DEFAULT_SETTINGS_CATEGORY, type SettingsCategoryId } from "../lib/settings-registry.ts";
import { uiConfig } from "../lib/uiConfig.ts";
import { focusedDictationField } from "../lib/voice-dictation.ts";
import type { VoiceFormClient } from "../lib/voice-forms.ts";
import { parseMissionRoute, type MissionRoute } from "../workflows/useWorkflowRoute.ts";
import { FeatureFlagsContext } from "../useFeatureFlag.ts";
import { Tooltip } from "./Tooltip.tsx";

interface Notice {
  text: string;
  model?: string;
  finalOnly?: boolean;
  result?: SettingResult;
  select?(selection: DeliberateSelection): void;
  stop?(): void;
}

export function useVoiceNavigation(client: VoiceFormClient | undefined, flags: RefObject<FeatureFlagsConfig>,
  achievementsOn: boolean, navigate: (route: MissionRoute) => boolean,
  jump: (category: SettingsCategoryId, anchor: string) => void) {
  const [notice, show] = useState<Notice>();
  useLayoutEffect(() => {
    if (!client) return;
    const enabled = () => resolveFeatureFlag(VOICE_FLAG, flags.current) && resolveFeatureFlag(VOICE_FORM_FILL_FLAG, flags.current);
    return client.offerNavigation(settingsForm.id, () => {
      if (!enabled()) return;
      if (parseMissionRoute(window.location.hash).page !== "settings" && !navigate({ page: "settings", category: DEFAULT_SETTINGS_CATEGORY })) return;
      const location = window.location.hash;
      let current: SettingResult | undefined;
      let finalOnly = false;
      const stop = () => client.close();
      function cancelIfMoved() {
        if (window.location.hash !== location || focusedDictationField()) stop();
      }
      window.addEventListener("hashchange", cancelIfMoved);
      window.addEventListener("focusin", cancelIfMoved);
      function present(result: SettingResult, selection?: DeliberateSelection) {
        if (window.location.hash !== location || !enabled() || focusedDictationField()) return stop();
        const controls = settingsControls(flags.current);
        if (!result.choices.every(c => currentDestination(controls, c))) return stop();
        current = result;
        const choice = selection || result.status === "match" ? resolveFormTarget(result.choices, selection) : undefined;
        if (choice) {
          stop();
          jump(choice.category, choice.anchor);
          if (result.model) show({ text: destinationLabel(choice), model: result.model });
          return;
        }
        const text = result.status === "missing" ? "No matching setting. Say another name."
          : result.status === "narrow" ? "Many settings match. Say a category and control name."
          : (result.status === "unsure" ? "Unsure which setting. " : "") + "Pick a setting or say “Choose setting one”.";
        show({ text, model: result.model, result, finalOnly, stop,
          select: picked => { if (current === result) present(result, picked); } });
      }
      return {
        feedback(value) {
          current = undefined;
          if (!value || value.status === "manual") {
            window.removeEventListener("hashchange", cancelIfMoved);
            window.removeEventListener("focusin", cancelIfMoved);
            show(value ? { text: "Voice lookup unavailable. Use Settings search or the sidebar." } : undefined);
            return;
          }
          finalOnly = value.finalOnly;
          show({ text: value.status === "processing" ? "Finding a setting…" : "Say the name of a setting.", finalOnly, stop });
        },
        destinations: present,
        choose(index) {
          const choice = current?.choices[index];
          if (current && choice) present(current, { key: choice.key, source: "speech" });
        },
        close: () => navigate({ page: "fleet" }),
      };
    });
  }, [client, flags, navigate, jump]);

  useLayoutEffect(() => {
    if (!client || !achievementsOn) return;
    return client.offerNavigation(achievementsForm.id, () => {
      if (resolveFeatureFlag(VOICE_FLAG, flags.current) && resolveFeatureFlag(VOICE_FORM_FILL_FLAG, flags.current) &&
          achievementsShown(resolveFeatureFlag(ACHIEVEMENTS_FLAG_ID, flags.current), uiConfig().achievementsEnabled)) {
        navigate({ page: "achievements" });
      }
    });
  }, [client, flags, achievementsOn, navigate]);

  useLayoutEffect(() => {
    if (!notice || notice.stop) return;
    const timer = setTimeout(() => show(undefined), 5000);
    return () => clearTimeout(timer);
  }, [notice]);
  return client && notice ? <VoiceNavigation notice={notice} dismiss={() => show(undefined)} /> : null;
}

export function VoiceNavigation({ notice, dismiss }: { notice: Notice; dismiss: () => void }) {
  const flags = useContext(FeatureFlagsContext);
  const panel = useRef<HTMLElement>(null);
  const press = useRef<{ x: number; y: number }>(null);
  useLayoutEffect(() => {
    if (!notice.stop) return;
    if (notice.result) {
      const controls = settingsControls(flags);
      if (!notice.result.choices.every(choice => currentDestination(controls, choice))) return notice.stop();
    }
    panel.current?.scrollIntoView({ block: "nearest" });
  }, [flags, notice]);
  // oxlint-disable-next-line jsx-a11y/no-noninteractive-element-interactions, jsx-a11y/click-events-have-key-events -- The Dismiss button provides the same keyboard action for a settled result.
  return <section ref={panel} className="settings-voice" data-settled={!notice.stop || undefined} aria-label="Voice navigation"
    onPointerDown={event => { press.current = { x: event.clientX, y: event.clientY }; }}
    onClick={notice.stop ? undefined : event => {
      const from = press.current;
      if ((event.target as Element).closest("button") || (from && Math.hypot(event.clientX - from.x, event.clientY - from.y) > 4)) return;
      dismiss();
    }}>
    <div className="dispatch-voice" role="status" aria-label="Voice settings lookup" aria-atomic="true">
      <strong>{notice.text}</strong>
      {notice.finalOnly && <span>Final speech only</span>}
      {notice.model && <small>{notice.model}</small>}
      <Tooltip label={notice.stop ? "Stop listening for a setting and keep Settings open" : "Hide this lookup result"}>
        <button type="button" className="btn btn-ghost" onClick={notice.stop ?? dismiss}>
          {notice.stop ? "Stop lookup" : "Dismiss"}
        </button>
      </Tooltip>
    </div>
    {notice.result?.choices.map((choice, index) =>
      <Tooltip key={choice.key} label="Show this control without changing its value">
        <button type="button" className="btn" onClick={event => notice.select?.({
          key: choice.key, source: event.detail ? "pointer" : "keyboard",
        })}>{index + 1}. {destinationLabel(choice)}</button>
      </Tooltip>)}
  </section>;
}
