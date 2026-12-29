import { createElement, type ComponentProps } from "react";
import { VOICE_FLAG } from "../../src/shared/voice.ts";
import { useFeatureFlag } from "../../src/web/useFeatureFlag.ts";
import { tourCatalog } from "../../src/web/tour/catalog.ts";
import { availableTourEntries } from "../../src/web/tour/entries.ts";
import { SettingsPage } from "../../src/web/components/SettingsPage.tsx";
import { costView } from "../../src/web/lib/cost-view.ts";
import { useVoiceConfig } from "../../src/web/useVoiceConfig.ts";

type Props = ComponentProps<typeof SettingsPage>;

export function SettingsPageFixture(props: Omit<Props, "voiceConfig" | "tours" | "costView" | "onCostView"> & Partial<Pick<Props, "costView">>) {
  const tours = tourCatalog(availableTourEntries({ voice: useFeatureFlag(VOICE_FLAG) }));
  return createElement(SettingsPage, { costView: costView(), onCostView: () => {}, ...props, tours, voiceConfig: useVoiceConfig(false) });
}
